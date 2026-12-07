/**
 * hacc help says what the hacc commands accept.
 *
 * CLI 0.13.71 printed "1 to 1000" for `groups list --limit` and `signals scorecard --limit` and "1
 * to 5000" for launch marks while the validators enforced 200, and gave no range at all for most
 * intel limits. Every numeric hacc flag now has one entry in `HACC_FLAGS`, which both the command
 * and the help read. This file holds the two ends together by behavior, not by reading source:
 *
 * - every entry's boundaries run through the real command handler: the edges it names are sent to
 *   hacc, one step past either edge is refused as a usage error before any request;
 * - every numeric flag a hacc topic documents, on every hacc subcommand, is either an entry or
 *   refused outright, so a command cannot accept a number the table does not describe;
 * - each entry's range text is on its flag's help line, and every hacc example passes validation.
 */

import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import type { CommandContext } from "./deps"
import { HACC_FLAGS, type HaccFlagRule, haccRuleText } from "./hacc-flags"
import { HELP, type Topic } from "./help"
import { HACC_COMMANDS, ROUTED_SUBCOMMANDS, routedHandler } from "./index"
import { tempDirs } from "./temp-dirs.test-support"
import { createCapture, createFakeStore, createTestDeps } from "./test-support"

const tempDir = tempDirs()

const KEY = "cndl_live_help_drift_fixture"
const FROM = "2026-12-01T00:00:00Z"
const TO = "2026-12-02T00:00:00Z"
const MINT = "So11111111111111111111111111111111111111112"

/**
 * The arguments that take each hacc invocation to its first request. Every routed hacc subcommand
 * has at least one; a mode flag that changes which ranges apply (`lab export --alpha`) is its own.
 */
const BASE: Record<string, string[]> = {
  "lab status": [],
  "lab replay": ["--definition", "def.json", "--from", FROM, "--to", TO, "--no-wait"],
  "lab runners": [],
  "lab edges": [],
  "lab export --ledger": ["--ledger"],
  "lab export --alpha": ["--alpha"],
  "lab export --launch-marks": ["--launch-marks"],
  "signals health": [],
  "signals scorecard": [],
  "signals records": [],
  "signals record": ["pattern", "1"],
  "signals list": [],
  "signals risk": [],
  "signals scores": [],
  "signals trade-calls": [],
  "signals catalog": [],
  "signals stream": ["--max-events", "1"],
  "slices create": ["--name", "s", "--chain", "solana", "--wallets", MINT],
  "slices list": [],
  "slices get": ["12"],
  "slices coverage": ["12"],
  "slices score": ["12"],
  "slices backtest": [
    "12",
    "--from",
    FROM,
    "--to",
    TO,
    "--take-profit-pct",
    "100",
    "--stop-loss-pct",
    "40",
    "--max-hold-hours",
    "24",
    "--no-wait",
  ],
  "slices live": ["12"],
  "slices stream": ["12", "--max-events", "1"],
  "slices delete": ["12"],
  "groups list": [],
  "groups get": ["57107"],
  "groups mine": [],
  "pit attributes": [],
  "pit wallet": [MINT],
  preflight: ["solana", MINT],
  "intel prices": ["solana", MINT],
  "intel tokens": ["solana", MINT],
  "intel dev-trades": [MINT],
  "intel risk": [MINT],
  "intel trade-fee": [MINT],
  "intel clusters": [],
  "intel leaderboard": [],
  "intel token-pnl": [MINT, MINT],
  "intel regime": [],
  "intel regime --history": ["--history"],
  "intel meta-clusters": [],
  "intel hood-equities": [],
  "intel hood-flows": [],
  "intel hood-venues": [],
  "intel hood-payer-bursts": [],
  "intel launch-marks": [],
  "intel holder-quality": [MINT],
}

/** Opaque cursors: the server's own ids, passed through as text, with no range to state. */
const CURSORS = new Set(["--after-id"])

interface Probe {
  code: number
  requests: number
}

async function probe(tokens: string[]): Promise<Probe> {
  const routed = routedHandler(tokens)
  if (!routed) throw new Error(`${tokens.join(" ")} does not route`)
  let requests = 0
  const deps = createTestDeps({
    fetch: (async () => {
      requests++
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }) as unknown as typeof fetch,
    stdout: createCapture(),
    stderr: createCapture(),
    store: createFakeStore({ api_key: KEY }),
    readFile: async () => "{}",
    writeFile: async () => {},
  })
  const ctx: CommandContext = { deps, json: true, apiUrl: "https://candle.example", verifyAccount: false }
  const code = await routed.handler(routed.args, ctx)
  return { code, requests }
}

/** The base invocation with `flag` set to `value`, replacing a value the base already gives it. */
function withFlag(prefix: string, flag: string, value: string): string[] {
  const base = BASE[prefix]
  if (!base) throw new Error(`no BASE invocation for ${prefix}`)
  const args = [...base]
  const at = args.indexOf(flag)
  if (at >= 0) args[at + 1] = value
  else args.push(flag, value)
  const words = prefix.split(" ").filter((w) => !w.startsWith("--"))
  return [...words, ...args]
}

function edges(rule: HaccFlagRule): { accepted: string[]; refused: string[] } {
  if (rule.kind === "choice") {
    const sorted = [...rule.values].sort((a, b) => a - b)
    const gaps = sorted
      .slice(1)
      .flatMap((v, i) => (v - (sorted[i] as number) > 1 ? [String((sorted[i] as number) + 1)] : []))
    return {
      accepted: sorted.map(String),
      refused: [String((sorted[0] as number) - 1), String((sorted.at(-1) as number) + 1), ...gaps],
    }
  }
  if (rule.kind === "real") {
    const bottom = rule.above ? [String(rule.min)] : [String(rule.min - 0.001)]
    return {
      accepted: [rule.above ? String(rule.min + 0.001) : String(rule.min), String(rule.max)],
      refused: [...bottom, String(rule.max + Math.max(0.001, rule.max * 0.001))],
    }
  }
  return {
    accepted: [String(rule.min), String(rule.max)],
    refused: [
      String(rule.min - 1),
      rule.max === Number.MAX_SAFE_INTEGER ? "9007199254740992" : String(rule.max + 1),
      `${rule.min}.5`,
    ],
  }
}

const entries = Object.entries(HACC_FLAGS) as Array<[string, HaccFlagRule]>
const prefixOf = (key: string) => key.split(" ").slice(0, -1).join(" ")
const flagOf = (key: string) => key.split(" ").at(-1) as string

/** The numeric flags a topic documents: a flag row or an inline `--flag n` taking a number or id. */
function numericFlags(topic: Topic): string[] {
  const found = new Set<string>()
  for (const row of topic.flags ?? []) {
    const m = row.invocation.match(/^(--[a-z0-9-]+) <(n|id)>$/)
    if (m?.[1] && !CURSORS.has(m[1])) found.add(m[1])
  }
  for (const row of topic.rows) {
    for (const m of row.invocation.matchAll(/(--[a-z0-9-]+) (n|[0-9|]+)\b/g)) if (m[1]) found.add(m[1])
  }
  return [...found].sort()
}

describe("hacc help and the hacc validators agree", () => {
  test("every routed hacc subcommand has a base invocation, and every entry's invocation is one", () => {
    for (const word of HACC_COMMANDS) {
      const subs = ROUTED_SUBCOMMANDS[word] ?? [""]
      for (const sub of subs) {
        const prefix = sub ? `${word} ${sub}` : word
        expect([prefix, Object.keys(BASE).some((p) => p === prefix || p.startsWith(`${prefix} --`))]).toEqual([
          prefix,
          true,
        ])
      }
    }
    for (const [key] of entries) expect([key, BASE[prefixOf(key)] !== undefined]).toEqual([key, true])
  })

  test("each base invocation reaches hacc", async () => {
    for (const prefix of Object.keys(BASE)) {
      const words = prefix.split(" ").filter((w) => !w.startsWith("--"))
      const result = await probe([...words, ...(BASE[prefix] ?? [])])
      expect([prefix, result.requests > 0]).toEqual([prefix, true])
    }
  })

  test("every entry's edges are sent and one step past either edge is refused before any request", async () => {
    for (const [key, rule] of entries) {
      const { accepted, refused } = edges(rule)
      for (const value of accepted) {
        const result = await probe(withFlag(prefixOf(key), flagOf(key), value))
        expect([key, value, result.code !== 2 && result.requests > 0]).toEqual([key, value, true])
      }
      for (const value of refused) {
        const result = await probe(withFlag(prefixOf(key), flagOf(key), value))
        expect([key, value, result]).toEqual([key, value, { code: 2, requests: 0 }])
      }
    }
  })

  test("a numeric flag a hacc subcommand accepts is in the table", async () => {
    for (const word of HACC_COMMANDS) {
      const flags = numericFlags(HELP[word] as Topic)
      const prefixes = Object.keys(BASE).filter((p) => p === word || p.startsWith(`${word} `))
      for (const prefix of prefixes) {
        for (const flag of flags) {
          if (Object.hasOwn(HACC_FLAGS, `${prefix} ${flag}`)) continue
          if (BASE[prefix]?.includes(flag)) continue
          for (const value of ["1", "7", "60", "0.5"]) {
            const result = await probe(withFlag(prefix, flag, value))
            expect([prefix, flag, value, result.code === 2 && result.requests === 0]).toEqual([
              prefix,
              flag,
              value,
              true,
            ])
          }
        }
      }
    }
  })

  test("each entry's range is printed on its flag's help line", () => {
    for (const [key, rule] of entries) {
      const word = key.split(" ")[0] as string
      const row = (HELP[word] as Topic).flags?.find((r) => r.invocation.split(" ")[0] === flagOf(key))
      expect([key, row?.description.includes(haccRuleText(rule))]).toEqual([key, true])
    }
  })

  test("every documented numeric flag has a help line and at least one entry", () => {
    for (const word of HACC_COMMANDS) {
      const topic = HELP[word] as Topic
      for (const flag of numericFlags(topic)) {
        expect([word, flag, topic.flags?.some((r) => r.invocation.split(" ")[0] === flag)]).toEqual([word, flag, true])
        expect([word, flag, entries.some(([key]) => key.startsWith(`${word} `) && flagOf(key) === flag)]).toEqual([
          word,
          flag,
          true,
        ])
      }
    }
  })

  test("every hacc example passes validation", async () => {
    for (const word of HACC_COMMANDS) {
      for (const example of (HELP[word] as Topic).examples) {
        const tokens = [...example.matchAll(/'([^']*)'|(\S+)/g)].map((m) =>
          (m[1] ?? m[2] ?? "").replace(/<[^>]+>/g, MINT),
        )
        expect(tokens[0]).toBe("candle")
        // lab export writes a parquet file itself, not through deps: keep it out of the checkout.
        const out = tokens.indexOf("--out")
        if (out >= 0) tokens[out + 1] = join(tempDir("candle-help-drift-"), "out")
        const result = await probe(tokens.slice(1).filter((t) => t !== "--json"))
        expect([example, result.code !== 2 && result.requests > 0]).toEqual([example, true])
      }
    }
  })
})
