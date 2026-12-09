/**
 * `candle signals stream --reconnect` prints every signal exactly once, in order, across the ends
 * a live stream meets: hacc ends the stream on every deploy, a connection drops mid-body, a
 * reconnect meets a 502, a 429 or no network, and a resumed stream may send a signal again.
 *
 * A seeded hacc serves signals 1..N over SSE. The first two connections always end mid-run; the
 * rest end, fail or overlap by seed. Held on every seed:
 *
 * - with --reconnect, stdout is exactly signals 1..N, one JSON line each, in order, and exit 0;
 * - every reconnect resumes from the last id printed, as after_id and Last-Event-ID both;
 * - no request asks hacc for an offer or carries a payment;
 * - without --reconnect the command exits 0 when the first stream ends, after one request,
 *   having printed what that stream carried, as it always has.
 *
 * A failing seed replays exactly: the server's answers are fixed by the seed and the request's order.
 */

import { describe, expect, test } from "bun:test"
import type { CommandContext } from "./deps"
import { routedHandler } from "./index"
import { createCapture, createFakeStore, createTestDeps } from "./test-support"

const KEY = "cndl_live_stream_dst_fixture"
const SEEDS = 200
const PAYMENT_HEADERS = ["x-hacc-pay", "x-payment", "payment-signature", "x-payment-signature"]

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

const frame = (id: number) =>
  `id: ${id}\nevent: signal\ndata: ${JSON.stringify({ id, pattern: "confluence", asset_chain: "solana", cluster_id: id % 7, cluster_size: 2 })}\n\n`

/** An SSE body of these frames that ends, or errors after them as a dropped connection does. */
function body(frames: string[], drop: boolean): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const chunks = [": keepalive\n\n", ...frames]
  let next = 0
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[next++]
      if (chunk !== undefined) controller.enqueue(encoder.encode(chunk))
      else if (drop) controller.error(new TypeError("connection reset"))
      else controller.close()
    },
  })
}

interface Sent {
  afterId: string | null
  lastEventId: string | null
  printedBefore: number | undefined
  headers: Headers
}

interface Run {
  code: number
  printed: number[]
  other: string[]
  sent: Sent[]
}

function lastPrinted(stdout: string): number | undefined {
  const lines = stdout.split("\n").filter(Boolean)
  const last = lines.at(-1)
  return last === undefined ? undefined : Number(JSON.parse(last).id)
}

async function runSeeded(seed: number, reconnect: boolean): Promise<Run & { n: number; firstCut: number }> {
  const rand = mulberry32(seed)
  const n = 4 + Math.floor(rand() * 30)
  const cuts = [1 + Math.floor(rand() * (n / 2 - 1)), 1 + Math.floor(rand() * (n / 2 - 1))]
  const stdout = createCapture()
  const stderr = createCapture()
  const sent: Sent[] = []
  const deps = createTestDeps({
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers)
      if (sent.length > 200) throw new Error("more than 200 requests")
      const attempt = sent.length
      sent.push({
        afterId: url.searchParams.get("after_id"),
        lastEventId: headers.get("last-event-id"),
        printedBefore: lastPrinted(stdout.text),
        headers,
      })
      const after = Number(url.searchParams.get("after_id") ?? 0)
      const forced = attempt < cuts.length
      if (!forced) {
        const r = rand()
        if (r < 0.1)
          return new Response(JSON.stringify({ error: "bad gateway" }), {
            status: 502,
            headers: { "content-type": "application/json" },
          })
        if (r < 0.15)
          return new Response(JSON.stringify({ error: "too many streams", code: "stream_limit" }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "5" },
          })
        if (r < 0.2) throw new TypeError("fetch failed")
      }
      const overlap = after > 0 && !forced && rand() < 0.3 ? 1 : 0
      const start = after + 1 - overlap
      const remaining = n - start + 1
      const take = forced ? (cuts[attempt] as number) : 1 + Math.floor(rand() * Math.max(1, remaining))
      const ids = Array.from({ length: Math.max(0, Math.min(take, remaining)) }, (_, i) => start + i)
      const drop = !forced && rand() < 0.3
      return new Response(body(ids.map(frame), drop), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }) as unknown as typeof fetch,
    stdout,
    stderr,
    store: createFakeStore({ api_key: KEY }),
    readFile: async () => "{}",
    writeFile: async () => {},
  })
  const argv = ["signals", "stream", "--max-events", String(n), ...(reconnect ? ["--reconnect"] : [])]
  const routed = routedHandler(argv)
  if (!routed) throw new Error("signals stream does not route")
  const ctx: CommandContext = { deps, json: true, apiUrl: "https://candle.example", verifyAccount: false }
  const code = await routed.handler(routed.args, ctx)
  const events = stdout.text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; id?: string })
  return {
    code,
    n,
    firstCut: cuts[0] as number,
    printed: events.filter((e) => e.type === "signal").map((e) => Number(e.id)),
    other: events.filter((e) => e.type !== "signal").map((e) => e.type),
    sent,
  }
}

describe("signals stream --reconnect prints every signal once, in order, across ended streams", () => {
  test("with --reconnect: signals 1..N exactly once, each reconnect after the last id printed", async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const run = await runSeeded(seed, true)
      const ids = Array.from({ length: run.n }, (_, i) => i + 1)
      expect([seed, run.code, run.printed, run.other]).toEqual([seed, 0, ids, []])
      expect([seed, run.sent.length > 2]).toEqual([seed, true])
      for (const [i, request] of run.sent.entries()) {
        const expected = request.printedBefore === undefined ? null : String(request.printedBefore)
        expect([seed, i, request.afterId, request.lastEventId]).toEqual([seed, i, expected, expected])
        for (const name of PAYMENT_HEADERS)
          expect([seed, i, name, request.headers.get(name)]).toEqual([seed, i, name, null])
      }
    }
  })

  test("without --reconnect: the command ends with the first stream, after one request", async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const run = await runSeeded(seed, false)
      const ids = Array.from({ length: run.firstCut }, (_, i) => i + 1)
      expect([seed, run.code, run.printed, run.sent.length]).toEqual([seed, 0, ids, 1])
    }
  })

  test("--max-reconnects gives up after that many failed reconnects in a row, with the failure", async () => {
    let requests = 0
    const stdout = createCapture()
    const stderr = createCapture()
    const deps = createTestDeps({
      fetch: (async () => {
        requests++
        return new Response(JSON.stringify({ error: "bad gateway" }), {
          status: 502,
          headers: { "content-type": "application/json" },
        })
      }) as unknown as typeof fetch,
      stdout,
      stderr,
      store: createFakeStore({ api_key: KEY }),
      readFile: async () => "{}",
      writeFile: async () => {},
    })
    const routed = routedHandler(["signals", "stream", "--max-reconnects", "2"])
    if (!routed) throw new Error("signals stream does not route")
    const ctx: CommandContext = { deps, json: false, apiUrl: "https://candle.example", verifyAccount: false }
    const code = await routed.handler(routed.args, ctx)
    expect([code, requests, stdout.text]).toEqual([1, 3, ""])
    expect(stderr.text.match(/^\[reconnect\] /gm)?.length).toBe(2)
  })
})
