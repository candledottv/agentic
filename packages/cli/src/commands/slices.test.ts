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
import {
  groupsGet,
  groupsList,
  slicesBacktest,
  slicesCount,
  slicesCreate,
  slicesLive,
  slicesScore,
  slicesStream,
} from "./slices"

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
  test("create sends a predicate as typed JSON and prints members, untracked and where coverage is", async () => {
    const t = setup({
      "/v1/slices": () =>
        jsonResponse(201, {
          slice: { id: 12, name: "lb60", chain: "solana", kind: "predicate", group_id: null },
          members_now: 431,
          untracked_now: 7,
          coverage: "/v1/slices/12/coverage",
        }),
    })
    const where = '["and",[">=","win_rate_lb_30d",0.6],[">=","round_trips_30d",20]]'
    expect(await slicesCreate(["--name", "lb60", "--chain", "solana", "--where", where], t.ctx)).toBe(0)
    expect(bodyOf(t.calls[0]?.init ?? {})).toEqual({ name: "lb60", chain: "solana", where: JSON.parse(where) })
    for (const part of ["431", "Untracked now", "7", "candle slices coverage 12"]) expect(t.stdout.text).toContain(part)
  })

  test("count is a dry run: same member sources as create, an optional at, and the cap said plainly", async () => {
    const answer = {
      chain: "solana",
      as_of: "2026-12-07T20:00:00.000Z",
      members: 2806,
      untracked: 0,
      slice_wallet_cap: 1000,
      population: "tracked",
    }
    const t = setup({ "/v1/slices/count": () => jsonResponse(200, answer) })
    const where = '[">=","first20_reached_5x_30d",3]'
    expect(await slicesCount(["--chain", "solana", "--where", where, "--at", "2026-12-07T20:00:00Z"], t.ctx)).toBe(0)
    expect(bodyOf(t.calls[0]?.init ?? {})).toEqual({
      chain: "solana",
      where: JSON.parse(where),
      at: "2026-12-07T20:00:00Z",
    })
    for (const part of ["2,806", "1,000", "a create would be refused"]) expect(t.stdout.text).toContain(part)
    const refused = setup({})
    for (const argv of [
      ["--chain", "solana"],
      ["--chain", "solana", "--where", where, "--wallets", "a"],
      ["--chain", "solana", "--where", where, "--at", "yesterday"],
      ["--chain", "base", "--where", where],
    ])
      expect(await slicesCount(argv, refused.ctx)).toBe(2)
    expect(refused.calls).toHaveLength(0)
  })

  test("live names each refused member and why", async () => {
    const t = setup({
      "/v1/slices/20/live": () =>
        jsonResponse(200, {
          slice_id: 20,
          group_id: 88,
          group_name: "first20 5x",
          as_of: "2026-12-07T20:00:00.000Z",
          members: 412,
          untracked: 0,
          follows: { live: 407, paused: 0, already: 407, not_followed: 0, refused: 2 },
          refused: [
            { address: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", reason: "known_infra" },
            { address: "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", reason: "exchange" },
          ],
        }),
    })
    expect(await slicesLive(["20"], t.ctx)).toBe(0)
    for (const part of ["first20 5x (88)", "Not followed, as no trader", "known_infra", "exchange", "JUP6Lkb"])
      expect(t.stdout.text).toContain(part)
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

  test("backtest sends either sizing field alone and prints the sizing the replay runs with", async () => {
    const t = setup({
      "/v1/slices/12/backtest": () =>
        jsonResponse(202, {
          job_id: 43,
          slice_id: 12,
          sizing: { max_concurrent: 50, usd_per_trade: 100 },
          poll: "/v1/strategy-lab/replay/43",
        }),
    })
    const argv = ["12", "--from", "2026-11-27T00:00:00Z", "--to", "2026-12-04T00:00:00Z", "--max-hold-hours", "24"]
    expect(await slicesBacktest([...argv, "--max-concurrent", "50", "--no-wait"], t.ctx)).toBe(0)
    const posted = t.calls.filter((c) => c.url.endsWith("/v1/slices/12/backtest"))
    expect(bodyOf(posted[0]?.init ?? {}).sizing).toEqual({ max_concurrent: 50 })
    expect(t.stdout.text).toContain("50 open at once, $100 a trade")
    for (const bad of [
      ["--max-concurrent", "0"],
      ["--max-concurrent", "2.5"],
      ["--usd-per-trade", "0"],
      ["--pay", "card"],
    ])
      expect(await slicesBacktest([...argv, ...bad], t.ctx)).toBe(2)
    expect(t.calls.filter((c) => c.url.endsWith("/v1/slices/12/backtest"))).toHaveLength(1)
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

  // GET /v1/groups/534856 as hacc answered on 2026-12-11.
  const recordedGroup = {
    group: {
      id: 534856,
      name: "low-signal",
      description: "Wallets whose signals measure below the book: 50 or more priced and a 5x lift range under 1.",
      created_at: "2026-12-11T21:48:29.228Z",
      visibility: "max",
      kind: "descriptive",
      asset_id: null,
      owner_candle_user_id: null,
      visibility_set_by: null,
      visibility_set_at: null,
    },
    stats: { total: 90, chains: { solana: 90, hood: 0 }, watch_levels: { none: 13, tracked: 31, realtime: 0 } },
  }
  const getGroup = async (body: unknown, json = false) => {
    const t = setup({ "/v1/groups/534856": () => jsonResponse(200, body) }, {}, json)
    expect(await groupsGet(["534856"], t.ctx)).toBe(0)
    return t.stdout.text
  }
  const walletsLine = (text: string) => /^\s+Wallets\s+(\S+)$/m.exec(text)?.[1]

  test("groups get prints the count --json carries, and never a 0 hacc did not send", async () => {
    const json = JSON.parse(await getGroup(recordedGroup, true))
    expect(json).toEqual(recordedGroup)
    expect(walletsLine(await getGroup(recordedGroup))).toBe(String(json.stats.total))

    const { stats: _, ...bare } = recordedGroup
    expect(walletsLine(await getGroup({ group: { ...bare.group, wallet_count: 7 } }))).toBe("7")
    expect(walletsLine(await getGroup({ ...bare, wallets: ["a", "b"] }))).toBe("2")
    expect(walletsLine(await getGroup(bare))).toBe("-")
    expect(walletsLine(await getGroup({ ...recordedGroup, stats: { total: 0 } }))).toBe("0")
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
