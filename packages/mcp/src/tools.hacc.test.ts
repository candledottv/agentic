import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { HACC_PRODUCTION_KEY_MESSAGE } from "./hacc-tools"
import type { FetchLike } from "./orchestrate"
import { HACC_TOOL_NAMES, registerToolSubset, resolveToolAllowlist, TOOL_NAMES } from "./tools"

const KEY = "cndl_live_mcp_hacc_fixture"

async function connect(opts: { apiKey?: string; env?: Record<string, string | undefined>; fetch?: FetchLike } = {}) {
  const calls: Array<{ url: string; method: string; auth: string | null; body?: unknown }> = []
  const doFetch: FetchLike =
    opts.fetch ??
    (async (url, init) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        auth: new Headers(init?.headers).get("authorization"),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      })
      if (url.includes("/v1/strategy-lab/alpha-export")) {
        return new Response('{"key":"pattern:1","chain":"solana"}\n{"key":"pattern:2","chain":"hood"}\n', {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        })
      }
      return Response.json({ ok: true, url })
    })

  const server = new McpServer({ name: "test-hacc", version: "0.0.0" })
  registerToolSubset(server, {
    tools: HACC_TOOL_NAMES,
    getConfig: () => ({
      apiUrl: "https://api.candle.example",
      ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : { apiKey: KEY }),
    }),
    env: opts.env ?? {},
    fetch: doFetch,
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-client", version: "0.0.0" })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])

  return {
    calls,
    async list() {
      const { tools } = await client.listTools()
      return tools
    },
    async call(name: string, args: Record<string, unknown> = {}) {
      const res = await client.callTool({ name, arguments: args })
      const text = (res.content as Array<{ text?: string }>)[0]?.text ?? ""
      return {
        isError: res.isError === true,
        text,
        body: (() => {
          try {
            return JSON.parse(text) as Record<string, unknown>
          } catch {
            return {}
          }
        })(),
      }
    },
  }
}

describe("Wave 2 PR 4 MCP hacc tools: registration and schemas", () => {
  test("all five tools are in TOOL_NAMES, default allowlist, read-only and listed over MCP", async () => {
    expect([...HACC_TOOL_NAMES]).toEqual([
      "candle_signals",
      "candle_signal_catalog",
      "candle_preflight",
      "candle_market_intel",
      "candle_lab_export",
    ])
    const allow = resolveToolAllowlist({})
    for (const name of HACC_TOOL_NAMES) {
      expect(TOOL_NAMES as readonly string[]).toContain(name)
      expect(allow.has(name)).toBe(true)
    }

    const t = await connect()
    const listed = await t.list()
    expect(listed.map((tool) => tool.name).sort()).toEqual([...HACC_TOOL_NAMES].sort())
    for (const tool of listed) {
      expect(tool.annotations?.readOnlyHint).toBe(true)
      expect(tool.annotations?.destructiveHint).toBe(false)
    }
  })
})

describe("Wave 2 PR 4 MCP hacc tools: execution and validation", () => {
  test("refuses missing key, test key and non-HTTPS CANDLE_HACC_URL before network", async () => {
    for (const badKey of ["", "cndl_test_nope"]) {
      const t = await connect({ apiKey: badKey })
      for (const name of HACC_TOOL_NAMES) {
        const args = name === "candle_market_intel" ? { kind: "clusters" } : {}
        const r = await t.call(name, args)
        expect(r.isError).toBe(true)
        expect(r.body.code).toBe("HACC_PRODUCTION_KEY_REQUIRED")
        expect(r.body.error).toBe(HACC_PRODUCTION_KEY_MESSAGE)
      }
      expect(t.calls).toHaveLength(0)
    }

    const insecure = await connect({ env: { CANDLE_HACC_URL: "http://api.hacc.fun" } })
    const r = await insecure.call("candle_signals", {})
    expect(r.isError).toBe(true)
    expect(r.body.code).toBe("HACC_URL_INVALID")
    expect(insecure.calls).toHaveLength(0)
  })

  test("candle_signals, candle_signal_catalog, candle_preflight (single + batch), candle_market_intel and candle_lab_export map to exact routes", async () => {
    const t = await connect({ env: { CANDLE_HACC_URL: "https://hacc.example/" } })

    const s = await t.call("candle_signals", {
      chain: "solana",
      pattern: "confluence",
      min_score_1h: 0.7,
      after_id: 50,
      limit: 10,
    })
    expect(s.isError).toBe(false)

    const cat = await t.call("candle_signal_catalog", { pattern: "confluence" })
    expect(cat.isError).toBe(false)

    const pfSingle = await t.call("candle_preflight", { chain: "solana", mint: "MintA", usd: 500, fresh: true })
    expect(pfSingle.isError).toBe(false)

    const pfBatch = await t.call("candle_preflight", {
      items: [
        { chain: "solana", mint: "MintA" },
        { chain: "hood", mint: "0xabc", usd: 100 },
      ],
      usd: 500,
    })
    expect(pfBatch.isError).toBe(false)

    const intelPrices = await t.call("candle_market_intel", {
      kind: "prices",
      chain: "solana",
      addresses: ["MintA", "MintB"],
    })
    expect(intelPrices.isError).toBe(false)

    const intelBatch = await t.call("candle_market_intel", { kind: "tokens_batch", chain: "hood", addresses: ["0x1"] })
    expect(intelBatch.isError).toBe(false)

    const intelDev = await t.call("candle_market_intel", { kind: "developer_trades", mint: "MintA", limit: 5 })
    expect(intelDev.isError).toBe(false)

    const intelRisk = await t.call("candle_market_intel", { kind: "risk_report", mint: "MintA", fresh: true })
    expect(intelRisk.isError).toBe(false)

    const intelFee = await t.call("candle_market_intel", { kind: "trade_fee", mint: "MintA" })
    expect(intelFee.isError).toBe(false)

    const intelClusters = await t.call("candle_market_intel", { kind: "clusters", chain: "solana", min_size: 3 })
    expect(intelClusters.isError).toBe(false)

    const intelBoard = await t.call("candle_market_intel", { kind: "leaderboard_pnl", chain: "hood", days: 14 })
    expect(intelBoard.isError).toBe(false)

    const intelTokenPnl = await t.call("candle_market_intel", {
      kind: "token_pnl",
      mint: "MintA",
      wallets: ["W1", "W2"],
    })
    expect(intelTokenPnl.isError).toBe(false)

    const ledger = await t.call("candle_lab_export", {
      mode: "ledger",
      days: 14,
      chain: "solana",
      pattern: "confluence",
      min_score_1h: 0.6,
    })
    expect(ledger.isError).toBe(false)

    const alpha = await t.call("candle_lab_export", { mode: "alpha", days: 90, chain: "solana", limit: 10 })
    expect(alpha.isError).toBe(false)
    expect(alpha.body).toEqual({
      mode: "alpha",
      count: 2,
      truncated: false,
      rows: [
        { key: "pattern:1", chain: "solana" },
        { key: "pattern:2", chain: "hood" },
      ],
    })

    expect(t.calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([
      "GET /v1/signals?chain=solana&pattern=confluence&min_score_1h=0.7&after_id=50&limit=10",
      "GET /v1/signals/catalog?pattern=confluence",
      "GET /v1/preflight/solana/MintA?usd=500&fresh=true",
      "POST /v1/preflight/batch",
      "GET /v1/market/prices?chain=solana&addresses=MintA%2CMintB",
      "POST /v1/tokens/batch",
      "GET /v1/tokens/MintA/developer-trades?limit=5",
      "GET /v1/tokens/MintA/risk-report?fresh=true",
      "GET /v1/tokens/MintA/trade-fee",
      "GET /v1/discovery/clusters?chain=solana&min_size=3",
      "GET /v1/strategy-lab/wallet-pnl?chain=hood&days=14",
      "GET /v1/market/token/MintA/wallet-pnl?wallets=W1%2CW2",
      "GET /v1/strategy-lab/ledger-export?days=14&chain=solana&pattern=confluence&min_score_1h=0.6",
      "GET /v1/strategy-lab/alpha-export?days=90&format=ndjson&chain=solana&limit=10",
    ])
    for (const c of t.calls) expect(c.auth).toBe(`Bearer ${KEY}`)
  })

  test("relays HTTP 402 x402 offers cleanly as structured tool errors and rejects > 50 batch sizes", async () => {
    const offerHeader = Buffer.from(JSON.stringify({ x402Version: 2, amount: "10000" })).toString("base64")
    const t = await connect({
      fetch: async () =>
        new Response(JSON.stringify({ code: "x402_required", error: "Pay 0.01 USDC" }), {
          status: 402,
          headers: { "content-type": "application/json", "payment-required": offerHeader },
        }),
    })
    const res = await t.call("candle_preflight", { chain: "solana", mint: "MintA" })
    expect(res.isError).toBe(true)
    expect(res.body.status).toBe(402)
    expect(res.body.code).toBe("x402_required")
    expect(res.body.offer).toEqual({ x402Version: 2, amount: "10000" })

    const fiftyOne = Array.from({ length: 51 }, (_, i) => ({ chain: "solana", mint: `M${i}` }))
    const badBatch = await t.call("candle_preflight", { items: fiftyOne })
    expect(badBatch.isError).toBe(true)
  })
})
