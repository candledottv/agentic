/**
 * The CLI never pays hacc, and asks for an offer only when told to.
 *
 * Every hacc invocation runs through its real handler against a seeded hacc that answers each
 * request with a 200, a 202, the plan's 429 `lab_quota`, a 402 x402 offer, a 401 or a 500. Held on
 * every request of every seed:
 *
 * - without `--pay x402` no request carries `X-Hacc-Pay`, and no request ever carries a payment
 *   (`X-PAYMENT`, `PAYMENT-SIGNATURE`), with or without it;
 * - with `--pay x402` only hacc requests carry `X-Hacc-Pay: x402`, never a Candle API request;
 * - a hacc 402 never ends in success, nothing opens the vault and nothing is written to the spend log;
 * - `--pay` takes only `x402`, and a command hacc does not price refuses it, before any request.
 *
 * A failing seed replays exactly: the answers are fixed by the seed and the request's order.
 */

import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { CANDLE_DATA_DEFAULT_URL } from "../../sdk/src/hacc"
import type { CommandContext } from "./deps"
import { BASE } from "./hacc-invocations.test-support"
import { routedHandler } from "./index"
import { tempDirs } from "./temp-dirs.test-support"
import { createCapture, createFakeStore, createTestDeps } from "./test-support"
import { spendPaths } from "./x402/spend-log"

const tempDir = tempDirs()

const KEY = "cndl_live_pay_dst_fixture"
const SEEDS = 60
const REQUEST_BUDGET = 12
const HACC_HOST = new URL(CANDLE_DATA_DEFAULT_URL).host
const PRICED = new Set(["lab replay", "lab export --ledger", "slices backtest", "preflight"])
const PAYMENT_HEADERS = ["x-payment", "payment-signature", "x-payment-signature"]

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })

const offer = {
  x402Version: 2,
  accepts: [
    {
      scheme: "exact",
      network: "solana",
      maxAmountRequired: "50000",
      asset: "USDC",
      payTo: "hacc-treasury",
      description: "one ledger export page",
    },
  ],
}

/** One seeded hacc answer. */
function answer(rand: () => number): Response {
  const r = rand()
  if (r < 0.3) return json(200, {})
  if (r < 0.4) return json(202, { job_id: 7, slice_id: 12, sizing: { max_concurrent: 5, usd_per_trade: 100 } })
  if (r < 0.62)
    return json(429, {
      error: "daily export quota reached (200 of 200 today); resets at 00:00 UTC",
      code: "lab_quota",
      allowance: "exports",
      quota: 200,
      cap: 200,
      used: 200,
      resets_at: "2026-12-08T00:00:00.000Z",
    })
  if (r < 0.86) return json(402, offer, { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(offer)).toString("base64") })
  if (r < 0.93) return json(401, { error: "unauthorized" })
  return json(500, { error: "boom" })
}

interface Sent {
  host: string
  headers: Headers
  status: number
}

interface Run {
  code: number
  sent: Sent[]
  vaultReads: number
  spendLog: boolean
}

async function runSeeded(tokens: string[], seed: number): Promise<Run> {
  const routed = routedHandler(tokens)
  if (!routed) throw new Error(`${tokens.join(" ")} does not route`)
  const rand = mulberry32(seed)
  const sent: Sent[] = []
  const home = tempDir("candle-pay-dst-")
  let vaultReads = 0
  const secrets = createFakeStore()
  const deps = createTestDeps({
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : null
      const url = new URL(request ? request.url : input.toString())
      const headers = new Headers(request ? request.headers : init?.headers)
      if (sent.length >= REQUEST_BUDGET) throw new Error(`more than ${REQUEST_BUDGET} requests`)
      const response = answer(rand)
      sent.push({ host: url.host, headers, status: response.status })
      return response
    }) as unknown as typeof fetch,
    stdout: createCapture(),
    stderr: createCapture(),
    store: createFakeStore({ api_key: KEY }),
    secretsStore: {
      get: async (ref) => {
        vaultReads++
        return secrets.get(ref)
      },
      set: secrets.set,
      delete: secrets.delete,
    },
    homedir: () => home,
    readFile: async () => "{}",
    writeFile: async () => {},
  })
  const ctx: CommandContext = { deps, json: seed % 2 === 0, apiUrl: "https://candle.example", verifyAccount: false }
  const code = await routed.handler(routed.args, ctx)
  return { code, sent, vaultReads, spendLog: existsSync(spendPaths({}, home).dir) }
}

const invocations = Object.entries(BASE).map(([prefix, args]) => {
  const words = prefix.split(" ").filter((w) => !w.startsWith("--"))
  return { prefix, tokens: [...words, ...args] }
})

describe("hacc payment is opt-in and never settled by the CLI", () => {
  test("every hacc invocation keeps the invariants on every seeded answer", async () => {
    for (const { prefix, tokens } of invocations) {
      const modes = PRICED.has(prefix) ? [false, true] : [false]
      for (const pay of modes)
        for (let seed = 1; seed <= SEEDS; seed++) {
          const argv = pay ? [...tokens, "--pay", "x402"] : tokens
          const run = await runSeeded(argv, seed)
          const where = { prefix, pay, seed }
          for (const request of run.sent) {
            for (const name of PAYMENT_HEADERS)
              expect([where, name, request.headers.get(name)]).toEqual([where, name, null])
            const asked = request.headers.get("x-hacc-pay")
            expect([where, request.host, asked]).toEqual([
              where,
              request.host,
              pay && request.host === HACC_HOST ? "x402" : null,
            ])
          }
          if (run.sent.some((r) => r.host === HACC_HOST && r.status === 402))
            expect([where, run.code === 0]).toEqual([where, false])
          expect([where, run.vaultReads, run.spendLog]).toEqual([where, 0, false])
        }
    }
  })

  test("--pay takes only x402, and a command hacc does not price refuses it, before any request", async () => {
    for (const { prefix, tokens } of invocations) {
      const values = PRICED.has(prefix) ? ["card", "X402", ""] : ["x402"]
      for (const value of values) {
        const run = await runSeeded([...tokens, "--pay", value], 1)
        expect([prefix, value, run.code, run.sent.length]).toEqual([prefix, value, 2, 0])
      }
    }
  })
})
