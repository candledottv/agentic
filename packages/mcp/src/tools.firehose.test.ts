import { describe, expect, test } from "bun:test"
import { executeFirehoseTool } from "./firehose-tools"
import type { FetchLike } from "./orchestrate"
import { FIREHOSE_TOOL_NAMES, TOOL_NAMES } from "./tools"

const LIVE_KEY = "cndl_live_mcp_firehose_test"
const MINT_A = "So11111111111111111111111111111111111111112"
const MINT_B = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"

describe("MCP firehose ring snapshot tools (candle_recent_swaps & candle_live_flow)", () => {
  test("tools are registered in TOOL_NAMES and FIREHOSE_TOOL_NAMES", () => {
    expect(FIREHOSE_TOOL_NAMES).toEqual(["candle_recent_swaps", "candle_live_flow"])
    expect(TOOL_NAMES).toContain("candle_recent_swaps")
    expect(TOOL_NAMES).toContain("candle_live_flow")
  })

  test("candle_recent_swaps calls GET /v1/firehose/swaps with x-api-key and preserves #1858 null semantics", async () => {
    const seen: Array<{ url: string; apiKey: string | null }> = []
    const doFetch: FetchLike = async (url, init) => {
      const headers = new Headers(init?.headers)
      seen.push({ url, apiKey: headers.get("x-api-key") })
      return new Response(
        JSON.stringify({
          chain: "solana",
          source: "firehose_ring",
          sla: "best_effort",
          mint: MINT_A,
          epoch: "ep-1",
          head_seq: 100,
          oldest_seq: 1,
          ring_frames: 100,
          as_of: "2026-12-15T00:00:00.000Z",
          limit: 25,
          count: 1,
          swaps: [
            {
              type: "trade",
              seq: 100,
              epoch: "ep-1",
              chain: "solana",
              ts_ms: 1_765_000_000_000,
              slot: 300_000_000,
              tx_hash: "sig100",
              pool: null,
              venue: "pumpswap",
              mint: MINT_A,
              tx_seq: null,
              quote_mint: MINT_A,
              side: "buy",
              trader: null,
              signer: null,
              token_amount: 500,
              quote_amount: 1.25,
              usd_amount: 250,
              price_usd: 0.5,
              price_quote: null,
              mcap_usd: null,
              liquidity_usd: null,
              quote_in_pool: 100,
              tokens_in_pool: 50_000,
              virtual_tokens_in_pool: -5_000,
              created_by: "pump",
              mayhem: null,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ) as unknown as Awaited<ReturnType<FetchLike>>
    }

    const res = await executeFirehoseTool(
      "candle_recent_swaps",
      { mint: MINT_A, limit: 25, since: 50, venues: ["pumpswap"], min_usd: 100 },
      { apiUrl: "https://api.alpha.candle.tv", apiKey: LIVE_KEY },
      {},
      doFetch,
    )

    expect(res.isError).toBe(false)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.apiKey).toBe(LIVE_KEY)
    const u = new URL(seen[0]?.url ?? "")
    expect(u.origin).toBe("https://data.candle.tv")
    expect(u.pathname).toBe("/v1/firehose/swaps")
    expect(u.searchParams.get("mint")).toBe(MINT_A)
    expect(u.searchParams.get("limit")).toBe("25")
    expect(u.searchParams.get("since")).toBe("50")
    expect(u.searchParams.get("venues")).toBe("pumpswap")
    expect(u.searchParams.get("min_usd")).toBe("100")

    const body = JSON.parse(res.text)
    expect(body.source).toBe("firehose_ring")
    expect(body.swaps[0].virtual_tokens_in_pool).toBe(-5_000)
    expect(body.swaps[0].mayhem).toBeNull()
    expect(body.swaps[0].price_quote).toBeNull()
  })

  test("candle_live_flow calls GET /v1/firehose/flow with CANDLE_DATA_URL precedence", async () => {
    const seen: string[] = []
    const doFetch: FetchLike = async (url) => {
      seen.push(url)
      return new Response(
        JSON.stringify({
          chain: "solana",
          source: "firehose_ring",
          sla: "best_effort",
          epoch: "ep-1",
          head_seq: 100,
          oldest_seq: 1,
          ring_frames: 100,
          ring_oldest_ts_ms: 1_765_000_000_000,
          ring_newest_ts_ms: 1_765_000_060_000,
          window_seconds: 120,
          window_start_ms: 1_764_999_940_000,
          window_end_ms: 1_765_000_060_000,
          window_covered: false,
          as_of: "2026-12-15T00:01:00.000Z",
          count: 2,
          flows: [
            {
              mint: MINT_A,
              trade_count: 5,
              buy_count: 3,
              sell_count: 2,
              unique_traders: 4,
              unique_buyers: 3,
              unique_sellers: 2,
              buy_volume_usd: 1500,
              sell_volume_usd: 800,
              total_volume_usd: 2300,
              net_flow_usd: 700,
              buy_volume_sol: 7.5,
              sell_volume_sol: 4,
              net_flow_sol: 3.5,
              first_price_usd: 0.4,
              last_price_usd: 0.44,
              price_change_pct: 10,
              last_price_quote: null,
              last_mcap_usd: null,
              last_liquidity_usd: null,
              last_quote_mint: MINT_A,
              last_quote_in_pool: 100,
              last_tokens_in_pool: 50_000,
              last_virtual_tokens_in_pool: null,
              last_created_by: "pump",
              last_mayhem: null,
              last_venue: "pumpswap",
              last_trade_ts_ms: 1_765_000_059_000,
              venues: ["pumpswap"],
            },
            {
              mint: MINT_B,
              trade_count: 0,
              buy_count: 0,
              sell_count: 0,
              unique_traders: 0,
              unique_buyers: 0,
              unique_sellers: 0,
              buy_volume_usd: 0,
              sell_volume_usd: 0,
              total_volume_usd: 0,
              net_flow_usd: 0,
              buy_volume_sol: 0,
              sell_volume_sol: 0,
              net_flow_sol: 0,
              first_price_usd: null,
              last_price_usd: null,
              price_change_pct: null,
              last_price_quote: null,
              last_mcap_usd: null,
              last_liquidity_usd: null,
              last_quote_mint: null,
              last_quote_in_pool: null,
              last_tokens_in_pool: null,
              last_virtual_tokens_in_pool: null,
              last_created_by: null,
              last_mayhem: null,
              last_venue: null,
              last_trade_ts_ms: null,
              venues: [],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ) as unknown as Awaited<ReturnType<FetchLike>>
    }

    const res = await executeFirehoseTool(
      "candle_live_flow",
      { mints: [MINT_A, MINT_B], window_seconds: 120 },
      { apiUrl: "https://api.alpha.candle.tv", apiKey: LIVE_KEY },
      { CANDLE_DATA_URL: "https://data-override.example", CANDLE_HACC_URL: "https://legacy.example" },
      doFetch,
    )

    expect(res.isError).toBe(false)
    expect(seen).toHaveLength(1)
    const u = new URL(seen[0] ?? "")
    expect(u.origin).toBe("https://data-override.example")
    expect(u.pathname).toBe("/v1/firehose/flow")
    expect(u.searchParams.get("mints")).toBe(`${MINT_A},${MINT_B}`)
    expect(u.searchParams.get("window_seconds")).toBe("120")

    const body = JSON.parse(res.text)
    expect(body.flows[1].first_price_usd).toBeNull()
    expect(body.flows[1].last_mayhem).toBeNull()
  })

  test("refuses missing/test key, invalid mint, and cross-origin redirects locally", async () => {
    let called = false
    const doFetch: FetchLike = async () => {
      called = true
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/steal" },
      }) as unknown as Awaited<ReturnType<FetchLike>>
    }

    const noKey = await executeFirehoseTool(
      "candle_recent_swaps",
      { mint: MINT_A },
      { apiUrl: "https://api.alpha.candle.tv", apiKey: "cndl_test_123" },
      {},
      doFetch,
    )
    expect(noKey.isError).toBe(true)
    expect(JSON.parse(noKey.text).code).toBe("PRODUCTION_KEY_REQUIRED")
    expect(called).toBe(false)

    const badMint = await executeFirehoseTool(
      "candle_recent_swaps",
      { mint: "not-a-valid-mint" },
      { apiUrl: "https://api.alpha.candle.tv", apiKey: LIVE_KEY },
      {},
      doFetch,
    )
    expect(badMint.isError).toBe(true)
    expect(JSON.parse(badMint.text).code).toBe("INVALID_MINT")
    expect(called).toBe(false)

    const redirect = await executeFirehoseTool(
      "candle_recent_swaps",
      { mint: MINT_A },
      { apiUrl: "https://api.alpha.candle.tv", apiKey: LIVE_KEY },
      {},
      doFetch,
    )
    expect(redirect.isError).toBe(true)
    expect(JSON.parse(redirect.text).code).toBe("CROSS_ORIGIN_REDIRECT")
    expect(called).toBe(true)
  })
})
