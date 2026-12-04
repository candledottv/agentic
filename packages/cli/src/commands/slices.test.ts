import { describe, expect, test } from "bun:test"
import type { CommandContext, Deps } from "../deps"
import {
  createCapture,
  createFakeStore,
  createRoutedFetch,
  createTestDeps,
  jsonResponse,
  type RouteHandler,
} from "../test-support"
import { labExport } from "./lab"
import { signalsHealth, signalsStream } from "./signals"
import { groupsList, slicesBacktest, slicesCreate, slicesScore, slicesStream } from "./slices"

const KEY = "cndl_live_slices_cli_fixture"

function setup(routes: Record<string, RouteHandler | RouteHandler[]>, overrides: Partial<Deps> = {}, json = false) {
  const network = createRoutedFetch(routes)
  const stdout = createCapture()
  const stderr = createCapture()
  const written = new Map<string, string>()
  const deps = createTestDeps({
    fetch: network.fetch,
    stdout,
    stderr,
    store: createFakeStore({ api_key: KEY }),
    sleep: async () => {},
    writeFile: async (path, content) => {
      written.set(path, content)
    },
    ...overrides,
  })
  const ctx: CommandContext = { deps, json, apiUrl: "https://candle.example", verifyAccount: true }
  return { ctx, stdout, stderr, written, ...network }
}

const bodyOf = (init: RequestInit) => JSON.parse(String(init.body))
const sse = (payload: string) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(payload))
        c.close()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )

describe("candle slices", () => {
  test("create sends a predicate as typed JSON and prints members and coverage", async () => {
    const t = setup({
      "/v1/slices": () =>
        jsonResponse(201, {
          slice: { id: 12, name: "lb60", chain: "solana", kind: "predicate", group_id: null },
          members_now: 431,
          report: {
            members: 431,
            known_members: 430,
            mean_coverage: 0.91,
            coverage: [{ day: "2026-12-03", share: 0.9 }],
          },
        }),
    })
    const where = '["and",[">=","win_rate_lb_30d",0.6],[">=","round_trips_30d",20]]'
    expect(await slicesCreate(["--name", "lb60", "--chain", "solana", "--where", where], t.ctx)).toBe(0)
    expect(bodyOf(t.calls[0]?.init ?? {})).toEqual({ name: "lb60", chain: "solana", where: JSON.parse(where) })
    expect(t.stdout.text).toContain("431")
    expect(t.stdout.text).toContain("91.0%")
  })

  test("create takes exactly one member source and a JSON predicate, before any request", async () => {
    const t = setup({})
    for (const argv of [
      ["--name", "x", "--chain", "solana"],
      ["--name", "x", "--chain", "solana", "--wallets", "a", "--where", '["known","x"]'],
      ["--name", "x", "--chain", "solana", "--where", "win_rate > 0.6"],
      ["--name", "x", "--chain", "base", "--wallets", "a"],
    ])
      expect(await slicesCreate(argv, t.ctx)).toBe(2)
    expect(t.calls).toHaveLength(0)
  })

  test("backtest queues the replay, waits for it, and prints the slice's coverage over the window", async () => {
    const t = setup({
      "/v1/slices/12/backtest": () =>
        jsonResponse(202, { job_id: 41, slice_id: 12, poll: "/v1/strategy-lab/replay/41" }),
      "/v1/strategy-lab/replay/41": [
        () => jsonResponse(200, { job_id: 41, status: "running" }),
        () =>
          jsonResponse(200, {
            job_id: 41,
            status: "done",
            result: {
              trade_count: 9,
              slices: [{ id: 12, members: 431, known_members: 430, mean_coverage: 0.87, coverage: [] }],
            },
          }),
      ],
    })
    const argv = ["12", "--from", "2026-11-27T00:00:00Z", "--to", "2026-12-04T00:00:00Z"]
    expect(
      await slicesBacktest([...argv, "--take-profit-pct", "100", "--max-hold-hours", "24", "--fee-bps", "50"], t.ctx),
    ).toBe(0)
    expect(bodyOf(t.calls[0]?.init ?? {})).toEqual({
      from: "2026-11-27T00:00:00Z",
      to: "2026-12-04T00:00:00Z",
      exit: { take_profit_pct: 100, max_hold_hours: 24 },
      cost: { fee_bps_per_side: 50 },
    })
    expect(t.stdout.text).toContain("Slice 12 coverage over the backtest")
    expect(t.stdout.text).toContain("87.0%")
  })

  test("a backtest needs its exit as flags or JSON, not both and not neither", async () => {
    const t = setup({})
    const argv = ["12", "--from", "2026-11-27T00:00:00Z", "--to", "2026-12-04T00:00:00Z"]
    expect(await slicesBacktest(argv, t.ctx)).toBe(2)
    expect(await slicesBacktest([...argv, "--max-hold-hours", "24", "--exit", '{"max_hold_hours":24}'], t.ctx)).toBe(2)
    expect(t.calls).toHaveLength(0)
  })

  test("score prints the trial count the read adds; a read before the cube runs is hacc's 409, naming the route", async () => {
    const ok = setup({
      "/v1/slices/12/scorecard": () =>
        jsonResponse(200, {
          slice_id: 12,
          read_id: "r1",
          round: { round: 2970, discovery: {}, confirmation: {} },
          rows_read: 5,
          trials: { cube: 36909, slice_reads_before: 2, this_read: 48, total: 36959 },
          cells: [],
        }),
    })
    expect(await slicesScore(["12"], ok.ctx)).toBe(0)
    expect(ok.stdout.text).toContain("36959 (cube 36909, earlier slice reads 2, this read 48)")
    const early = setup({
      "/v1/slices/12/scorecard": () =>
        jsonResponse(409, { error: "the scorecard cube has not run for round 2971 yet" }),
    })
    expect(await slicesScore(["12"], early.ctx)).toBe(1)
    expect(early.stderr.text).toContain("(POST /v1/slices/12/scorecard)")
  })

  test("stream refuses a slice that is not live", async () => {
    const t = setup({ "/v1/slices/12": () => jsonResponse(200, { slice: { id: 12, group_id: null } }) })
    expect(await slicesStream(["12"], t.ctx)).toBe(1)
    expect(t.stderr.text).toContain("Slice 12 is not live")
  })
})

describe("candle groups, signals health, score frames and launch marks", () => {
  test("groups list asks for 50 rows unless told otherwise", async () => {
    const t = setup({ "/v1/groups": () => jsonResponse(200, { groups: [{ id: 1, name: "kol" }] }) })
    expect(await groupsList([], t.ctx)).toBe(0)
    expect(new URL(t.calls[0]?.url ?? "").searchParams.get("limit")).toBe("50")
  })

  test("signals health prints the red invariants", async () => {
    const t = setup({
      "/v1/signals/health": () =>
        jsonResponse(200, {
          ok: false,
          invariants: [{}, {}],
          failures: [{ invariant: "risk_rows_per_mint", scope: "dev_dumped:solana", value: 2.2, threshold: 1.5 }],
          patterns: [],
        }),
    })
    expect(await signalsHealth([], t.ctx)).toBe(0)
    expect(t.stdout.text).toContain("1 of 2")
    expect(t.stdout.text).toContain("dev_dumped:solana")
  })

  test("the stream prints score frames as their own line", async () => {
    const t = setup({
      "/v1/signals/events": () =>
        sse('event: score\ndata: {"type":"score","signal_id":3,"score_1h":0.71,"score_24h":null}\n\n'),
    })
    expect(await signalsStream(["--max-events", "1"], t.ctx)).toBe(0)
    expect(t.stdout.text).toBe("[score] signal=3 score_1h=0.71 score_24h=-\n")
  })

  test("lab export --launch-marks writes NDJSON and prints the next cursor", async () => {
    const t = setup({
      "/v1/strategy-lab/launch-marks-export": () =>
        new Response('{"mint":"m1"}\n{"mint":"m2"}\n', {
          headers: {
            "x-launch-marks-export-schema-version": "launch_marks_export_v1",
            "x-launch-marks-export-truncated": "true",
            "x-launch-marks-export-next-after-at": "2026-12-01T00:05:00Z",
            "x-launch-marks-export-next-after-mint": "m2",
          },
        }),
    })
    expect(await labExport(["--launch-marks", "--limit", "2", "--out", "marks.ndjson"], t.ctx)).toBe(0)
    expect(t.written.get("marks.ndjson")).toBe('{"mint":"m1"}\n{"mint":"m2"}\n')
    expect(t.stdout.text.replace(/\s+/g, " ")).toContain(
      "--launch-marks --limit 2 --after-at 2026-12-01T00:05:00Z --after-mint m2",
    )
    expect(await labExport(["--launch-marks", "--after-at", "2026-12-01T00:05:00Z"], t.ctx)).toBe(2)
    expect(await labExport(["--launch-marks", "--days", "3"], t.ctx)).toBe(2)
    expect(await labExport(["--launch-marks", "--limit", "201"], t.ctx)).toBe(2)
    expect(await labExport(["--alpha", "--limit", "201"], t.ctx)).toBe(2)
  })
})
