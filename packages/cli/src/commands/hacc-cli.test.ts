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
import {
  intelClusters,
  intelDevTrades,
  intelHolderQuality,
  intelHoodEquities,
  intelHoodFlows,
  intelHoodPayerBursts,
  intelHoodVenues,
  intelLaunchMarks,
  intelLeaderboard,
  intelMetaClusters,
  intelPrices,
  intelRegime,
  intelRisk,
  intelTokenPnl,
  intelTokens,
  intelTradeFee,
} from "./intel"
import { labExport, labStatus } from "./lab"
import { preflight } from "./preflight"
import {
  signalsCatalog,
  signalsList,
  signalsRisk,
  signalsScorecard,
  signalsScores,
  signalsStream,
  signalsTradeCalls,
} from "./signals"

const KEY = "cndl_live_wave2_cli_fixture"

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
    writeFile: async (path, content) => {
      written.set(path, content)
    },
    ...overrides,
  })
  const ctx: CommandContext = { deps, json, apiUrl: "https://candle.example", verifyAccount: true }
  return { ctx, stdout, stderr, written, ...network }
}

function sseResponse(payload: string): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(payload))
        controller.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )
}

describe("candle signals list|catalog|stream", () => {
  test("list forwards filter flags and renders table or JSON", async () => {
    const body = {
      signals: [
        { id: 77, chain: "solana", pattern: "confluence", symbol: "BONK", asset_address: "MintA", score_1h: 0.72 },
      ],
    }
    for (const json of [false, true]) {
      const t = setup({ "/v1/signals": () => jsonResponse(200, body) }, {}, json)
      expect(
        await signalsList(
          ["--chain", "solana", "--pattern", "confluence", "--group", "smart", "--min-score", "0.6", "--limit", "10"],
          t.ctx,
        ),
      ).toBe(0)
      const url = new URL(t.calls[0]?.url ?? "")
      expect(url.searchParams.get("chain")).toBe("solana")
      expect(url.searchParams.get("pattern")).toBe("confluence")
      expect(url.searchParams.get("group")).toBe("smart")
      expect(url.searchParams.get("min_score_1h")).toBe("0.6")
      expect(url.searchParams.get("limit")).toBe("10")
      if (json) expect(JSON.parse(t.stdout.text)).toEqual(body)
      else expect(t.stdout.text).toContain("confluence")
    }
  })

  test("catalog queries /v1/signals/catalog and stream handles SSE signal + gap + --me + --max-events", async () => {
    const cat = setup(
      { "/v1/signals/catalog": () => jsonResponse(200, { catalog: [{ pattern: "confluence", kind: "signal" }] }) },
      {},
      true,
    )
    expect(await signalsCatalog(["--pattern", "confluence"], cat.ctx)).toBe(0)
    expect(JSON.parse(cat.stdout.text).catalog[0].pattern).toBe("confluence")

    const stream = setup(
      {
        "/v1/me/signals/events": () =>
          sseResponse(
            'id: 10\nevent: signal\ndata: {"id":10,"chain":"solana","pattern":"exit_confluence","symbol":"AAA"}\n\n' +
              'id: 15\nevent: gap\ndata: {"from_id":11,"to_id":15,"dropped":4,"reason":"slow"}\n\n' +
              'id: 16\nevent: signal\ndata: {"id":16,"chain":"solana","pattern":"exit_confluence","symbol":"BBB"}\n\n',
          ),
      },
      {},
      true,
    )
    expect(
      await signalsStream(
        [
          "--chain",
          "solana",
          "--pattern",
          "exit_confluence,dev_dumped",
          "--exclude-flags",
          "serial_farm,hood_payer_burst",
          "--after-id",
          "9",
          "--me",
          "--max-events",
          "2",
        ],
        stream.ctx,
      ),
    ).toBe(0)
    const lines = stream.stdout.text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ type: "signal", id: "10" })
    expect(lines[1]).toMatchObject({ type: "gap", id: "15", dropped: 4 })
    const url = new URL(stream.calls[0]?.url ?? "")
    expect(url.pathname).toBe("/v1/me/signals/events")
    expect(url.searchParams.get("pattern")).toBe("exit_confluence,dev_dumped")
    expect(url.searchParams.get("exclude_flags")).toBe("serial_farm,hood_payer_burst")
    expect(url.searchParams.get("after_id")).toBe("9")
  })

  test("signals risk, scores, trade-calls, and list Wave 3 patterns + --exclude-flags hit exact endpoints", async () => {
    const t = setup(
      {
        "/v1/signals": () =>
          jsonResponse(200, {
            signals: [{ id: 88, chain: "solana", pattern: "smart_accumulation_silent", symbol: "AAA" }],
          }),
        "/v1/signals/risk": () =>
          jsonResponse(200, {
            signals: [{ id: 89, chain: "solana", pattern: "dev_dumped", severity: "critical", symbol: "RUG" }],
          }),
        "/v1/signals/scores": () =>
          jsonResponse(200, {
            calibration: { model_version: "v2", window_days: 14, sample_size: 100, p80: 0.72, p95: 0.89 },
            scores: [
              {
                signal_id: 88,
                chain: "solana",
                pattern: "confluence",
                symbol: "AAA",
                score_1h: 0.81,
                quintile_1h: 5,
                percentile_1h: 0.92,
              },
            ],
          }),
        "/v1/trade-signals": () =>
          jsonResponse(200, {
            signals: [
              {
                id: 12,
                chain: "solana",
                side: "buy",
                status: "open",
                symbol: "SOLX",
                confidence: "0.84",
                source_agent: "signal-analyst",
              },
            ],
          }),
      },
      {},
      false,
    )

    expect(
      await signalsList(
        [
          "--chain",
          "solana",
          "--pattern",
          "smart_accumulation_silent",
          "--exclude-flags",
          "serial_farm",
          "--after-id",
          "80",
        ],
        t.ctx,
      ),
    ).toBe(0)
    expect(
      await signalsRisk(
        ["--chain", "solana", "--pattern", "dev_dumped", "--severity", "critical", "--after-id", "50", "--limit", "10"],
        t.ctx,
      ),
    ).toBe(0)
    expect(
      await signalsScores(
        ["--chain", "solana", "--pattern", "confluence", "--min-score", "0.7", "--limit", "15"],
        t.ctx,
      ),
    ).toBe(0)
    expect(
      await signalsTradeCalls(["--chain", "solana", "--status", "open", "--side", "buy", "--limit", "5"], t.ctx),
    ).toBe(0)

    expect(t.unmatched).toEqual([])
    expect(t.calls.map((c) => `${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([
      "/v1/signals?chain=solana&pattern=smart_accumulation_silent&exclude_flags=serial_farm&after_id=80",
      "/v1/signals/risk?chain=solana&pattern=dev_dumped&severity=critical&after_id=50&limit=10",
      "/v1/signals/scores?chain=solana&pattern=confluence&min_score_1h=0.7&limit=15",
      "/v1/trade-signals?status=open&side=buy&chain=solana&limit=5",
    ])
    expect(t.stdout.text).toContain("dev_dumped")
    expect(t.stdout.text).toContain("SOLX")

    const bad = setup({}, {}, true)
    expect(await signalsRisk(["--pattern", "confluence"], bad.ctx)).toBe(2)
    expect(await signalsList(["--exclude-flags", "bogus"], bad.ctx)).toBe(2)
    expect(await signalsTradeCalls(["--status", "bogus"], bad.ctx)).toBe(2)
    expect(bad.calls).toHaveLength(0)
  })

  const WIDE_ROW = {
    id: 9001,
    chain: "solana",
    pattern: "confluence",
    symbol: "WIDE",
    asset_address: "So11111111111111111111111111111111111111112",
    mcap_at_signal_usd: 125_000,
    cluster_id: 42,
    cluster_size: 7,
    score_1h: 0.81,
    created_at: "2026-12-09T17:00:00Z",
    context: {
      mcap_usd: 125_000,
      liquidity_usd: 30_000,
      born_at: "2026-12-09T16:48:00Z",
      born_source: "launch",
      age_minutes: 12,
      flags: ["dev_dumped"],
      unknown: ["sell_refused", "wallet"],
      wallet: { rank: null, eligible: null, early_wins: null },
    },
  }

  test("a piped list has no width limit and keeps every column; a terminal list still fits its width", async () => {
    const headers = ["Chain", "Mcap", "Cluster", "Flags"]
    const piped = setup({ "/v1/signals": () => jsonResponse(200, { signals: [WIDE_ROW] }) }, { columns: {} })
    expect(await signalsList([], piped.ctx)).toBe(0)
    for (const header of headers) expect(piped.stdout.text).toContain(header)
    expect(piped.stdout.text).toContain("dev_dumped,?sell_refused")
    expect(piped.stdout.text).toContain("42 (7)")

    const narrow = setup(
      { "/v1/signals": () => jsonResponse(200, { signals: [WIDE_ROW] }) },
      { columns: { stdout: 120 } },
    )
    expect(await signalsList([], narrow.ctx)).toBe(0)
    expect(narrow.stdout.text).toContain("Score 1h")
    expect(narrow.stdout.text).not.toContain("Flags")
    expect(Math.max(...narrow.stdout.text.split("\n").map((line) => line.length))).toBeLessThanOrEqual(120)
  })

  test("a human stream line carries the row's context; a row without context prints none of it", async () => {
    const t = setup({
      "/v1/signals/events": () =>
        sseResponse(
          `id: 9001\nevent: signal\ndata: ${JSON.stringify(WIDE_ROW)}\n\n` +
            'id: 9002\nevent: signal\ndata: {"id":9002,"chain":"solana","pattern":"confluence"}\n\n',
        ),
    })
    expect(
      await signalsStream(
        ["--min-mcap", "50000", "--max-mcap", "2000000", "--min-age", "0", "--max-age", "30", "--max-events", "2"],
        t.ctx,
      ),
    ).toBe(0)
    const url = new URL(t.calls[0]?.url ?? "")
    expect(url.searchParams.get("min_mcap_usd")).toBe("50000")
    expect(url.searchParams.get("max_age_minutes")).toBe("30")
    const [withContext, without] = t.stdout.text.trim().split("\n")
    expect(withContext).toContain(" mcap=$125,000.00 age=12m born=launch flags=dev_dumped,?sell_refused rank=-")
    expect(without).not.toContain("flags=")

    const bad = setup({})
    expect(await signalsStream(["--max-mcap", "0"], bad.ctx)).toBe(2)
    expect(await signalsList(["--slice", "0"], bad.ctx)).toBe(2)
    expect(bad.calls).toHaveLength(0)
  })
})

describe("candle preflight", () => {
  test("single preflight and --batch CSV work, and > 50 items fail with exit 2 before network", async () => {
    const single = setup(
      {
        "/v1/preflight/solana/MintA": () =>
          jsonResponse(200, {
            chain: "solana",
            mint: "MintA",
            price_usd: 0.012,
            quote: { round_trip_impact_pct: 1.8, sellable: true },
            freshness_ms: 120,
          }),
      },
      {},
      false,
    )
    expect(await preflight(["solana", "MintA", "--usd", "500", "--fresh"], single.ctx)).toBe(0)
    const singleUrl = new URL(single.calls[0]?.url ?? "")
    expect(singleUrl.searchParams.get("usd")).toBe("500")
    expect(singleUrl.searchParams.get("fresh")).toBe("true")
    expect(single.stdout.text).toContain("MintA")

    const batch = setup(
      {
        "/v1/preflight/batch": () =>
          jsonResponse(200, {
            results: [
              { chain: "solana", mint: "MintA" },
              { chain: "hood", mint: "0x123" },
            ],
          }),
      },
      {},
      true,
    )
    expect(await preflight(["--batch", "solana:MintA,hood:0x123", "--usd", "250"], batch.ctx)).toBe(0)
    expect(JSON.parse(String(batch.calls[0]?.init.body))).toEqual({
      items: [
        { chain: "solana", mint: "MintA", usd: 250 },
        { chain: "hood", mint: "0x123", usd: 250 },
      ],
    })

    const tooMany = Array.from({ length: 51 }, (_, i) => `solana:Mint${i}`).join(",")
    const refused = setup({}, {}, true)
    expect(await preflight(["--batch", tooMany], refused.ctx)).toBe(2)
    expect(refused.calls).toHaveLength(0)
  })
})

describe("candle lab export", () => {
  test("supports filtered --ledger export and streaming --alpha NDJSON export with --out", async () => {
    const ledger = setup(
      {
        "/v1/strategy-lab/ledger-export": () =>
          jsonResponse(200, { days: 14, rows: [{ key: "pattern:1" }], truncated: false }),
      },
      {},
      true,
    )
    expect(
      await labExport(
        [
          "--ledger",
          "--days",
          "14",
          "--chain",
          "solana",
          "--pattern",
          "confluence",
          "--source-kind",
          "pattern",
          "--min-score",
          "0.65",
        ],
        ledger.ctx,
      ),
    ).toBe(0)
    const ledgerUrl = new URL(ledger.calls[0]?.url ?? "")
    expect(ledgerUrl.searchParams.get("chain")).toBe("solana")
    expect(ledgerUrl.searchParams.get("pattern")).toBe("confluence")
    expect(ledgerUrl.searchParams.get("source_kind")).toBe("pattern")
    expect(ledgerUrl.searchParams.get("min_score_1h")).toBe("0.65")

    const alpha = setup(
      {
        "/v1/strategy-lab/alpha-export": () =>
          new Response('{"key":"pattern:1"}\n{"key":"pattern:2"}\n', {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          }),
      },
      {},
      true,
    )
    expect(
      await labExport(["--alpha", "--days", "90", "--format", "ndjson", "--out", "/tmp/alpha.ndjson"], alpha.ctx),
    ).toBe(0)
    expect(alpha.written.get("/tmp/alpha.ndjson")).toContain('"pattern:2"')
    expect(JSON.parse(alpha.stdout.text)).toMatchObject({ ok: true, mode: "alpha", format: "ndjson", rows: 2 })

    const parquetNoOut = setup({}, {}, true)
    expect(await labExport(["--alpha", "--format", "parquet"], parquetNoOut.ctx)).toBe(2)
    expect(parquetNoOut.calls).toHaveLength(0)
  })
})

describe("candle intel subcommands", () => {
  test("all eight intel subcommands hit their exact hacc endpoints and enforce batch-50 limits", async () => {
    const t = setup(
      {
        "/v1/market/prices": () => jsonResponse(200, { prices: { MintA: 0.5 } }),
        "/v1/tokens/batch": () => jsonResponse(200, { tokens: [{ address: "MintA", symbol: "AAA" }] }),
        "/v1/tokens/MintA/developer-trades": () => jsonResponse(200, { trades: [] }),
        "/v1/tokens/MintA/risk-report": () => jsonResponse(200, { mint: "MintA", score: 12 }),
        "/v1/tokens/MintA/trade-fee": () => jsonResponse(200, { mint: "MintA", buy_bps: 100, sell_bps: 100 }),
        "/v1/discovery/clusters": () => jsonResponse(200, { clusters: [] }),
        "/v1/leaderboard/pnl": () => jsonResponse(200, { wallets: [] }),
        "/v1/market/token/MintA/wallet-pnl": () => jsonResponse(200, { wallets: [] }),
        "/v1/market/regime": () =>
          jsonResponse(200, {
            chain: "solana",
            regime_label: "risk_on",
            windows: { "1h": { launch_rate_per_hour: 42 }, "24h": { launch_rate_per_hour: 38 } },
            native: { symbol: "SOL", price_usd: 180 },
            health: { ingest_ok: true, freshness_ms: 400 },
          }),
        "/v1/launches/meta-clusters": () =>
          jsonResponse(200, {
            clusters: [
              {
                label: "ai agents",
                window: "1h",
                launch_count: 5,
                chains: ["solana"],
                total_volume_usd: 120000,
                pvp_leader_flipped: false,
              },
            ],
          }),
        "/v1/hood/equities/spreads": () =>
          jsonResponse(200, {
            equities: [
              {
                ticker: "NVDA",
                on_chain_price_usd: 141.2,
                reference_price_usd: 140.0,
                spread_bps: 86,
                direction: "premium",
                session: "after_hours",
                dislocation_flag: true,
              },
            ],
          }),
        "/v1/hood/cross-chain-flows": () =>
          jsonResponse(200, {
            tokens: [
              {
                symbol: "HOODX",
                token: "0xabc",
                sol_to_hood_inflow_usd: 50000,
                hood_to_sol_outflow_usd: 10000,
                net_inflow_usd: 40000,
                fill_count: 14,
                payer_burst_flagged: false,
              },
            ],
          }),
        "/v1/hood/venue-mix": () =>
          jsonResponse(200, {
            venues: [
              {
                venue: "candle",
                launch_count: 18,
                graduated_count: 4,
                total_liquidity_usd: 250000,
                high_risk_hook_count: 0,
              },
            ],
          }),
        "/v1/hood/payer-burst-days": () =>
          jsonResponse(200, {
            days: [
              {
                day: "2026-12-01",
                asset: "0xabc",
                state: "burst",
                wallets: 19,
                buys: 42,
                payer_share: 0.91,
                usd: 8400,
              },
            ],
          }),
        "/v1/launches/marks": () =>
          jsonResponse(200, {
            marks: [
              {
                mint: "MintA",
                offset_s: 300,
                price_usd: 0.002,
                market_cap_usd: 200000,
                trade_count: 80,
                buy_sell_ratio: 1.4,
                coverage: "full",
              },
            ],
          }),
        "/v1/tokens/MintA/launch-marks": () =>
          jsonResponse(200, {
            mint: "MintA",
            marks: [
              {
                mint: "MintA",
                offset_s: 60,
                price_usd: 0.001,
                market_cap_usd: 100000,
                trade_count: 25,
                buy_sell_ratio: 2.1,
                coverage: "full",
              },
            ],
          }),
        "/v1/tokens/MintA/holder-quality": () =>
          jsonResponse(200, {
            mint: "MintA",
            chain: "solana",
            venue: "fomo",
            available: true,
            calibration_status: "calibrated",
            holder_band: { band: "high", as_of: "2026-12-01T00:00:00Z" },
            cluster_buyers: 45,
          }),
      },
      {},
      true,
    )

    expect(await intelPrices(["solana", "MintA,MintB"], t.ctx)).toBe(0)
    expect(await intelTokens(["solana", "MintA,MintB"], t.ctx)).toBe(0)
    expect(await intelDevTrades(["MintA", "--limit", "5"], t.ctx)).toBe(0)
    expect(await intelRisk(["MintA", "--fresh"], t.ctx)).toBe(0)
    expect(await intelTradeFee(["MintA"], t.ctx)).toBe(0)
    expect(await intelClusters(["--chain", "solana", "--min-size", "3"], t.ctx)).toBe(0)
    expect(await intelLeaderboard(["--chain", "hood", "--days", "14", "--sort", "win_rate_lb"], t.ctx)).toBe(0)
    expect(await intelTokenPnl(["MintA", "W1,W2", "--chain", "solana"], t.ctx)).toBe(0)
    expect(await intelRegime(["--chain", "solana"], t.ctx)).toBe(0)
    expect(await intelMetaClusters(["--chain", "solana", "--window", "1h", "--limit", "10"], t.ctx)).toBe(0)
    expect(
      await intelHoodEquities(["--symbol", "NVDA", "--dislocated-only", "--hours", "24", "--include-history"], t.ctx),
    ).toBe(0)
    expect(await intelHoodFlows(["--hours", "24", "--include-payer-burst", "--limit", "20"], t.ctx)).toBe(0)
    expect(await intelHoodVenues(["--hours", "48", "--venue", "candle"], t.ctx)).toBe(0)
    expect(await intelHoodPayerBursts(["--state", "burst", "--days", "7"], t.ctx)).toBe(0)
    expect(await intelLaunchMarks(["MintA"], t.ctx)).toBe(0)
    expect(await intelLaunchMarks(["--offset-s", "300", "--coverage", "full", "--limit", "10"], t.ctx)).toBe(0)
    expect(await intelHolderQuality(["MintA"], t.ctx)).toBe(0)
    expect(t.unmatched).toEqual([])
    expect(t.calls).toHaveLength(17)

    const tooMany = Array.from({ length: 51 }, (_, i) => `A${i}`).join(",")
    const refused = setup({}, {}, true)
    expect(await intelPrices(["solana", tooMany], refused.ctx)).toBe(2)
    expect(await intelTokens(["solana", tooMany], refused.ctx)).toBe(2)
    expect(await intelTokenPnl(["MintA", tooMany], refused.ctx)).toBe(2)
    expect(await intelLeaderboard(["--days", "5"], refused.ctx)).toBe(2)
    expect(await intelMetaClusters(["--window", "12h"], refused.ctx)).toBe(2)
    expect(await intelLaunchMarks(["--offset-s", "120"], refused.ctx)).toBe(2)
    expect(await intelHoodFlows(["--exclude-payer-burst", "--include-payer-burst"], refused.ctx)).toBe(2)
    expect(refused.calls).toHaveLength(0)
  })

  test("CANDLE_DATA_URL overrides CANDLE_HACC_URL and HACC_API_URL across signals, lab, and signal records", async () => {
    const t = setup(
      {
        "/v1/signals": () => jsonResponse(200, { signals: [] }),
        "/v1/strategy-lab/status": () =>
          jsonResponse(200, {
            plan: "pro",
            allowed: true,
            replays: { cap: 5, used: 0, resets_at: "2026-12-16T00:00:00Z" },
            active_job_id: null,
          }),
        "/v1/public/scorecard": () =>
          jsonResponse(200, { date: "2026-12-15", measure: "Measured record, not a forecast." }),
      },
      {
        env: {
          CANDLE_DATA_URL: "https://data-cli.example",
          CANDLE_HACC_URL: "https://hacc-cli.example",
          HACC_API_URL: "https://legacy-cli.example",
        },
      },
      true,
    )
    expect(await signalsList([], t.ctx)).toBe(0)
    expect(await labStatus([], t.ctx)).toBe(0)
    expect(await signalsScorecard(["--daily"], t.ctx)).toBe(0)
    expect(t.calls.map((c) => new URL(c.url).origin)).toEqual([
      "https://data-cli.example",
      "https://data-cli.example",
      "https://data-cli.example",
    ])
  })
})
