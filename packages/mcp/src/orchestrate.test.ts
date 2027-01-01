import { describe, expect, test } from "bun:test"
import { executeLaunchAndSeed, executeSweep, executeTrade, executionStatus, type FetchLike } from "./orchestrate"
import { __resetUpdateNoticeForTest, noteVersionHeaders } from "./update-notice"

const legacyTrade = executeTrade

const CFG = { apiUrl: "https://api.test", apiKey: "cndl_live_k" }

interface Call {
  url: string
  init?: RequestInit
}

/** URL-prefix-routed fake fetch recording every call. */
function fakeFetch(routes: Record<string, { status?: number; body: unknown }>): { calls: Call[]; fetch: FetchLike } {
  const calls: Call[] = []
  const doFetch: FetchLike = async (url, init) => {
    calls.push({ url, init })
    const hit = Object.entries(routes).find(([prefix]) => url.startsWith(prefix))
    if (!hit) throw new Error(`unrouted url in test: ${url}`)
    const { status = 200, body } = hit[1]
    return { ok: status < 400, status, text: async () => JSON.stringify(body) }
  }
  return { calls, fetch: doFetch }
}

const EXECUTED = {
  success: true,
  status: "executed",
  clientTradeId: "will-be-overwritten-by-echo-check",
  chain: "solana",
  signature: "Sig111",
  fee: { bps: 100, feeRaw: "1000", treasury: "T" },
  amounts: { amountRaw: "500000000", expectedOutRaw: "123", minOutRaw: "120", quoteAsset: "sol" },
}

/** A SOL-quoted Candle market: token decimals 6, quote (SOL) decimals 9. */
const SOL_MARKET = { body: { success: true, market: { decimals: 6, quoteDecimals: 9 } } }

describe("executeTrade: buys", () => {
  test("a buy reads the market and converts against the TOKEN'S quote decimals", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": SOL_MARKET,
      "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
    })
    const result = await legacyTrade(
      { mint: "M1nt1111111111111111111111111111", side: "buy", amount: "0.5", clientTradeId: "t-1" },
      CFG,
      fetch,
    )
    expect(calls.length).toBe(2)
    expect(calls[0]?.url).toBe("https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111")
    const body = JSON.parse(String(calls[1]?.init?.body))
    expect(body).toMatchObject({
      clientTradeId: "t-1",
      mint: "M1nt1111111111111111111111111111",
      side: "buy",
      amountRaw: "500000000",
      amountDecimals: 9,
      payer: { type: "main" },
    })
    const parsed = JSON.parse(result.text)
    expect(parsed.clientTradeId).toBe("t-1")
    expect(parsed.resolved).toMatchObject({ amountRaw: "500000000", decimals: 9, amountDecimal: "0.5" })
  })

  test('route: "fast" reaches the build, and an omitted route sends none', async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": SOL_MARKET,
      "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
    })
    const buy = { mint: "M1nt1111111111111111111111111111", side: "buy" as const, amount: "0.5" }
    await legacyTrade({ ...buy, clientTradeId: "t-fast", route: "fast" }, CFG, fetch)
    await legacyTrade({ ...buy, clientTradeId: "t-raced" }, CFG, fetch)
    const builds = calls.filter((call) => call.url.endsWith("/trade/agent/build"))
    const [fast, raced] = builds.map((call) => JSON.parse(String(call.init?.body)))
    expect(fast.route).toBe("fast")
    expect("route" in raced).toBe(false)
  })

  test("REGRESSION: a USDC-quoted token converts at 6 decimals, not the sol default's 9", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/UsdcTok1111111111111111111111111": {
        body: { success: true, market: { decimals: 6, quoteDecimals: 6 } },
      },
      "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
    })
    const result = await legacyTrade(
      { mint: "UsdcTok1111111111111111111111111", side: "buy", amount: "100", clientTradeId: "t-usdc" },
      CFG,
      fetch,
    )
    const body = JSON.parse(String(calls[1]?.init?.body))
    expect(body.amountRaw).toBe("100000000")
    expect(body.amountRaw).not.toBe("100000000000")
    expect(JSON.parse(result.text).resolved.decimals).toBe(6)
  })

  test("the caller's quoteAsset rides along to the API but drives no decimals the market does not list", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": SOL_MARKET,
      "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
    })
    await legacyTrade(
      {
        mint: "M1nt1111111111111111111111111111",
        side: "buy",
        amount: "1000",
        quoteAsset: "usdc",
        clientTradeId: "t-2",
      },
      CFG,
      fetch,
    )
    const body = JSON.parse(String(calls[1]?.init?.body))
    // The market says SOL (9), so 1000 is 1000 SOL, NOT 1000 USDC at 6 decimals.
    expect(body.amountRaw).toBe("1000000000000")
    expect(body.quoteAsset).toBe("usdc")
  })

  test("CNDL asked in usdc is sized in USDC, which its market lists after its own SOL pair", async () => {
    const cndl = "CndL111111111111111111111111111111"
    const market = {
      body: {
        success: true,
        market: { decimals: 6, quoteDecimals: 9, quoteAsset: "sol", quoteAssets: ["sol", "usdc"] },
      },
    }
    const sizes: Record<string, { amountRaw: string; amountDecimals: number }> = {}
    for (const quoteAsset of ["usdc", "sol", "cndl"]) {
      const { calls, fetch } = fakeFetch({
        [`https://api.test/api/v1/markets/solana/${cndl}`]: market,
        "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
      })
      await legacyTrade(
        { mint: cndl, side: "buy", amount: "5", quoteAsset, clientTradeId: `t-${quoteAsset}` },
        CFG,
        fetch,
      )
      const body = JSON.parse(String(calls[1]?.init?.body))
      expect(body.quoteAsset).toBe(quoteAsset)
      sizes[quoteAsset] = { amountRaw: body.amountRaw, amountDecimals: body.amountDecimals }
    }
    expect(sizes).toEqual({
      usdc: { amountRaw: "5000000", amountDecimals: 6 },
      sol: { amountRaw: "5000000000", amountDecimals: 9 },
      cndl: { amountRaw: "5000000000", amountDecimals: 9 },
    })
  })

  test("a mint with no Candle market falls back to the caller's quoteAsset, the way the API does", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/JupTok11111111111111111111111111": {
        status: 404,
        body: { success: false, error: { code: "MARKET_NOT_FOUND", message: "no market" } },
      },
      "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
    })
    const result = await legacyTrade(
      {
        mint: "JupTok11111111111111111111111111",
        side: "buy",
        amount: "250",
        quoteAsset: "usdc",
        clientTradeId: "t-jup",
      },
      CFG,
      fetch,
    )
    expect(calls.length).toBe(2)
    expect(JSON.parse(String(calls[1]?.init?.body)).amountRaw).toBe("250000000")
    expect(result.isError).toBeUndefined()
  })

  test("a market that reports no quoteDecimals leaves the buy's conversion to the API", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": {
        body: { success: true, market: { decimals: 6 } },
      },
      "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
    })
    const result = await legacyTrade(
      { mint: "M1nt1111111111111111111111111111", side: "buy", amount: "1", clientTradeId: "t-no-quote-decimals" },
      CFG,
      fetch,
    )
    expect(calls.length).toBe(2)
    const body = JSON.parse(String(calls[1]?.init?.body))
    expect(body.amountDecimal).toBe("1")
    expect(body.amountRaw).toBeUndefined()
    expect(body.amountDecimals).toBeUndefined()
    expect(JSON.parse(result.text)).toMatchObject({
      clientTradeId: "t-no-quote-decimals",
      resolved: { amountDecimal: "1" },
    })
  })

  test("clientTradeId is auto-generated when omitted and echoed back", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": SOL_MARKET,
      "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
    })
    const result = await legacyTrade(
      { mint: "M1nt1111111111111111111111111111", side: "buy", amount: "0.5" },
      CFG,
      fetch,
    )
    const sent = JSON.parse(String(calls[1]?.init?.body)).clientTradeId
    expect(typeof sent).toBe("string")
    expect(sent.length).toBeGreaterThan(0)
    expect(JSON.parse(result.text).clientTradeId).toBe(sent)
  })

  test("percent on a buy is rejected before any request", async () => {
    const { calls, fetch } = fakeFetch({})
    const result = await executeTrade(
      { mint: "M1nt1111111111111111111111111111", side: "buy", percent: 50, clientTradeId: "t-percent-buy" },
      CFG,
      fetch,
    )
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/percent/)
    expect(calls.length).toBe(0)
    expect(JSON.parse(result.text).clientTradeId).toBe("t-percent-buy")
  })

  test("an unknown quoteAsset on the arbitrary-mint path is rejected, with the id still echoed", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/JupTok11111111111111111111111111": {
        status: 404,
        body: { success: false, error: { code: "MARKET_NOT_FOUND", message: "no market" } },
      },
    })
    const result = await legacyTrade(
      {
        mint: "JupTok11111111111111111111111111",
        side: "buy",
        amount: "1",
        quoteAsset: "doge",
        clientTradeId: "t-bad-quote",
      },
      CFG,
      fetch,
    )
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/quoteAsset/)
    expect(calls.length).toBe(1)
    expect(JSON.parse(result.text).clientTradeId).toBe("t-bad-quote")
  })

  test("a malformed amount fails conversion and is caught, with the id still echoed", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": SOL_MARKET,
    })
    const result = await executeTrade(
      { mint: "M1nt1111111111111111111111111111", side: "buy", amount: "not-a-number", clientTradeId: "t-bad-amount" },
      CFG,
      fetch,
    )
    expect(result.isError).toBe(true)
    expect(calls.length).toBe(1)
    expect(JSON.parse(result.text).clientTradeId).toBe("t-bad-amount")
  })
})

describe("executeTrade: deferExecution (BE-2657)", () => {
  test("deferExecution: true reaches /build, and a live trade carries no such key", async () => {
    for (const [defer, expected] of [
      [true, true],
      [undefined, false],
    ] as const) {
      const { calls, fetch } = fakeFetch({
        "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": SOL_MARKET,
        "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
      })
      await legacyTrade(
        {
          mint: "M1nt1111111111111111111111111111",
          side: "buy",
          amount: "0.5",
          clientTradeId: "d-1",
          ...(defer ? { deferExecution: defer } : {}),
        },
        CFG,
        fetch,
      )
      const raw = String(calls[1]?.init?.body)
      expect(raw.includes("deferExecution")).toBe(expected)
      if (expected) expect(JSON.parse(raw).deferExecution).toBe(true)
    }
  })

  test("accepts the string and number forms a client may send", async () => {
    for (const value of ["true", 1, "1"]) {
      const { calls, fetch } = fakeFetch({
        "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": SOL_MARKET,
        "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
      })
      await legacyTrade(
        {
          mint: "M1nt1111111111111111111111111111",
          side: "buy",
          amount: "0.5",
          clientTradeId: "d-2",
          deferExecution: value,
        },
        CFG,
        fetch,
      )
      expect(JSON.parse(String(calls[1]?.init?.body)).deferExecution).toBe(true)
    }
  })
})

describe("executeTrade: paper is retired", () => {
  const BUY = { mint: "M1nt1111111111111111111111111111", side: "buy" as const, amount: "0.5", clientTradeId: "p-1" }

  test("every value but an explicit no is refused before any request", async () => {
    for (const paper of [true, "true", "TRUE", 1, "1", 2, "yes", "", null, {}, [], { on: false }]) {
      const { calls, fetch } = fakeFetch({})
      const result = await executeTrade({ ...BUY, paper }, CFG, fetch)
      expect([paper, result.isError, JSON.parse(result.text).error.code]).toEqual([paper, true, "PAPER_RETIRED"])
      expect(calls.length).toBe(0)
    }
  })

  test("an explicit no trades live, and the body never carries paper", async () => {
    for (const paper of [undefined, false, "false", 0, "0"]) {
      const { calls, fetch } = fakeFetch({
        "https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111": SOL_MARKET,
        "https://api.test/api/v1/trade/agent/build": { body: EXECUTED },
      })
      await legacyTrade({ ...BUY, ...(paper === undefined ? {} : { paper }) }, CFG, fetch)
      const raw = String(calls[1]?.init?.body)
      expect(raw).not.toContain("paper")
    }
  })

  test("an amount sell of a mint with no market answers MARKET_NOT_FOUND and reads nothing else", async () => {
    const { calls, fetch } = fakeFetch({
      "https://api.test/api/v1/markets/solana/ExtMint1111111111111111111111111": {
        status: 404,
        body: { success: false, error: { code: "MARKET_NOT_FOUND", message: "No solana market" } },
      },
    })
    const result = await executeTrade(
      { mint: "ExtMint1111111111111111111111111", side: "sell", amount: "5", clientTradeId: "live-404" },
      CFG,
      fetch,
    )
    expect(JSON.parse(result.text).api.error.code).toBe("MARKET_NOT_FOUND")
    expect(calls.map((c) => c.url)).toEqual(["https://api.test/api/v1/markets/solana/ExtMint1111111111111111111111111"])
  })
})
