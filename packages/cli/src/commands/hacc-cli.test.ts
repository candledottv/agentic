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
  intelLeaderboard,
  intelPrices,
  intelRisk,
  intelTokenPnl,
  intelTokens,
  intelTradeFee,
} from "./intel"
import { labExport } from "./lab"
import { preflight } from "./preflight"
import { signalsCatalog, signalsList, signalsStream } from "./signals"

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
        "/v1/me/signals/stream": () =>
          sseResponse(
            'id: 10\nevent: signal\ndata: {"id":10,"chain":"solana","pattern":"confluence","symbol":"AAA"}\n\n' +
              'id: 15\nevent: gap\ndata: {"from_id":11,"to_id":15,"dropped":4,"reason":"slow"}\n\n' +
              'id: 16\nevent: signal\ndata: {"id":16,"chain":"solana","pattern":"confluence","symbol":"BBB"}\n\n',
          ),
      },
      {},
      true,
    )
    expect(
      await signalsStream(
        ["--chain", "solana", "--pattern", "confluence", "--after-id", "9", "--me", "--max-events", "2"],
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
    expect(url.pathname).toBe("/v1/me/signals/stream")
    expect(url.searchParams.get("after_id")).toBe("9")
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
        "/v1/strategy-lab/wallet-pnl": () => jsonResponse(200, { wallets: [] }),
        "/v1/market/token/MintA/wallet-pnl": () => jsonResponse(200, { wallets: [] }),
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
    expect(await intelLeaderboard(["--chain", "hood", "--days", "14"], t.ctx)).toBe(0)
    expect(await intelTokenPnl(["MintA", "W1,W2", "--chain", "solana"], t.ctx)).toBe(0)
    expect(t.unmatched).toEqual([])
    expect(t.calls).toHaveLength(8)

    const tooMany = Array.from({ length: 51 }, (_, i) => `A${i}`).join(",")
    const refused = setup({}, {}, true)
    expect(await intelPrices(["solana", tooMany], refused.ctx)).toBe(2)
    expect(await intelTokens(["solana", tooMany], refused.ctx)).toBe(2)
    expect(await intelTokenPnl(["MintA", tooMany], refused.ctx)).toBe(2)
    expect(refused.calls).toHaveLength(0)
  })
})
