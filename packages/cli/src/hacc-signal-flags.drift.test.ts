/**
 * The CLI's signal flags cover the SDK's list and stream options.
 *
 * Until CLI 0.13.80 `signals list` took 12 of the SDK's 25 list parameters (no market-cap or age
 * filter) and `signals stream` had no `--event-kind`, `--quality` or reconnect, so an agent on the
 * CLI could not ask what an SDK caller could. The flag tables in signals.ts are typed over the
 * SDK's own name lists, so a parameter the SDK gains does not compile until it has a flag; this file
 * holds the rest by behavior:
 *
 * - every list parameter's flag reaches hacc as that query parameter, with the value given;
 * - every stream filter's flag reaches the stream as that query parameter, and every stream
 *   control does what it names;
 * - the signals help documents every one of those flags.
 */

import { describe, expect, test } from "bun:test"
import type {
  HACC_SIGNALS_LIST_PARAMS,
  HACC_SIGNALS_STREAM_CONTROLS,
  HACC_SIGNALS_STREAM_FILTERS,
} from "../../sdk/src/hacc"
import { SIGNALS_LIST_FLAGS, SIGNALS_STREAM_FLAGS } from "./commands/signals"
import type { CommandContext } from "./deps"
import { HELP, type Topic } from "./help"
import { routedHandler } from "./index"
import { createCapture, createFakeStore, createTestDeps } from "./test-support"

const KEY = "cndl_live_signal_flags_fixture"
const MINT = "So11111111111111111111111111111111111111112"
const AT = "2026-12-01T00:00:00Z"

type ListParam = (typeof HACC_SIGNALS_LIST_PARAMS)[number]
type StreamFilter = (typeof HACC_SIGNALS_STREAM_FILTERS)[number]
type StreamControl = (typeof HACC_SIGNALS_STREAM_CONTROLS)[number]

/** A CLI value for each list parameter (null for a boolean flag) and the query value hacc gets. */
const LIST_SAMPLES: Record<ListParam, [string | null, string]> = {
  chain: ["solana", "solana"],
  pattern: ["confluence", "confluence"],
  group: ["early", "early"],
  slice: ["7", "7"],
  asset: [MINT, MINT],
  min_score_1h: ["0.5", "0.5"],
  exclude_flags: ["serial_farm,lp_draining", "serial_farm,lp_draining"],
  event_kind: ["swap,transfer", "swap,transfer"],
  after_id: ["10", "10"],
  since: [AT, AT],
  until: [AT, AT],
  after: [AT, AT],
  order: ["asc", "asc"],
  group_by: ["token", "token"],
  rank_by: ["wallets_effective", "wallets_effective"],
  quality: ["all", "all"],
  limit: ["5", "5"],
  offset: ["3", "3"],
  min_mcap_usd: ["50000", "50000"],
  max_mcap_usd: ["900000", "900000"],
  min_age_minutes: ["1", "1"],
  max_age_minutes: ["60", "60"],
  age: ["1-24h", "1-24h"],
  venues: ["pump", "pump"],
  exclude_venues: ["pump", "pump"],
  with_scores: [null, "true"],
  collapse: ["cluster", "cluster"],
}

const STREAM_SAMPLES: Record<StreamFilter, [string, string]> = {
  chain: ["hood", "hood"],
  pattern: ["confluence,deployer", "confluence,deployer"],
  group: ["early", "early"],
  asset: [MINT, MINT],
  min_score_1h: ["0.25", "0.25"],
  exclude_flags: ["dev_dumped", "dev_dumped"],
  event_kind: ["deploy", "deploy"],
  quality: ["curated", "curated"],
  min_mcap_usd: ["25000", "25000"],
  max_mcap_usd: ["2000000", "2000000"],
  min_age_minutes: ["0", "0"],
  max_age_minutes: ["30", "30"],
  after_id: ["42", "42"],
}

const sse = (ids: number[]) =>
  ids.map((id) => `id: ${id}\nevent: signal\ndata: ${JSON.stringify({ id, pattern: "confluence" })}\n\n`).join("")

interface Run {
  code: number
  urls: URL[]
  stdout: string
}

async function run(argv: string[], answer: (url: URL, n: number) => Response): Promise<Run> {
  const urls: URL[] = []
  const stdout = createCapture()
  const deps = createTestDeps({
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString())
      urls.push(url)
      return answer(url, urls.length)
    }) as unknown as typeof fetch,
    stdout,
    stderr: createCapture(),
    store: createFakeStore({ api_key: KEY }),
    readFile: async () => "{}",
    writeFile: async () => {},
  })
  const routed = routedHandler(argv)
  if (!routed) throw new Error(`${argv.join(" ")} does not route`)
  const ctx: CommandContext = { deps, json: true, apiUrl: "https://candle.example", verifyAccount: false }
  return { code: await routed.handler(routed.args, ctx), urls, stdout: stdout.text }
}

const json = () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
const stream = (ids: number[]) => () =>
  new Response(sse(ids), { status: 200, headers: { "content-type": "text/event-stream" } })

const documented = (flag: string) =>
  (HELP.signals as Topic).flags?.some((row) => row.invocation === flag || row.invocation.startsWith(`${flag} `))

describe("the CLI's signal flags cover the SDK's list and stream options", () => {
  test("every list parameter's flag reaches GET /v1/signals as that parameter", async () => {
    for (const [param, [value, query]] of Object.entries(LIST_SAMPLES) as Array<[ListParam, [string | null, string]]>) {
      const flag = SIGNALS_LIST_FLAGS[param]
      const result = await run(["signals", "list", flag, ...(value === null ? [] : [value])], json)
      const url = result.urls[0]
      expect([param, flag, result.code, url?.pathname, url?.searchParams.get(param)]).toEqual([
        param,
        flag,
        0,
        "/v1/signals",
        query,
      ])
      expect([param, flag, documented(flag)]).toEqual([param, flag, true])
    }
  })

  test("every stream filter's flag reaches the stream as that parameter", async () => {
    for (const [filter, [value, query]] of Object.entries(STREAM_SAMPLES) as Array<[StreamFilter, [string, string]]>) {
      const flag = SIGNALS_STREAM_FLAGS[filter]
      const result = await run(["signals", "stream", flag, value, "--max-events", "1"], stream([43]))
      const url = result.urls[0]
      expect([filter, flag, result.code, url?.pathname, url?.searchParams.get(filter)]).toEqual([
        filter,
        flag,
        0,
        "/v1/signals/events",
        query,
      ])
      expect([filter, flag, documented(flag)]).toEqual([filter, flag, true])
    }
  })

  test("every stream control does what it names", async () => {
    const F = SIGNALS_STREAM_FLAGS
    const checks: Record<StreamControl, () => Promise<void>> = {
      transport: async () => {
        const result = await run(["signals", "stream", F.transport, "sse", "--max-events", "1"], stream([1]))
        expect([result.code, result.urls.map((u) => u.pathname)]).toEqual([0, ["/v1/signals/events"]])
      },
      me: async () => {
        const result = await run(["signals", "stream", F.me, "--max-events", "1"], stream([1]))
        expect([result.code, result.urls.map((u) => u.pathname)]).toEqual([0, ["/v1/me/signals/events"]])
      },
      maxEvents: async () => {
        const result = await run(["signals", "stream", F.maxEvents, "2"], stream([1, 2, 3]))
        expect([result.code, result.stdout.trim().split("\n").length]).toEqual([0, 2])
      },
      reconnect: async () => {
        const result = await run(["signals", "stream", F.reconnect, "--max-events", "2"], (_url, n) => stream([n])())
        expect([result.code, result.urls.map((u) => u.searchParams.get("after_id"))]).toEqual([0, [null, "1"]])
      },
      maxReconnects: async () => {
        const result = await run(["signals", "stream", F.maxReconnects, "1"], stream([]))
        expect([result.code, result.urls.length]).toEqual([0, 2])
      },
    }
    for (const [control, check] of Object.entries(checks) as Array<[StreamControl, () => Promise<void>]>) {
      await check()
      expect([control, documented(F[control])]).toEqual([control, true])
    }
  })
})
