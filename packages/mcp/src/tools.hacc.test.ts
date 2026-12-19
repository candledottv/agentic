import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { HACC_PRODUCTION_KEY_MESSAGE } from "./hacc-tools"
import type { FetchLike } from "./orchestrate"
import { HACC_TOOL_NAMES, registerToolSubset, resolveToolAllowlist, TOOL_NAMES } from "./tools"

const KEY = "cndl_live_mcp_hacc_fixture"
const SOL_WALLET = "So11111111111111111111111111111111111111112"
const HOOD_WALLET = "0x1111111111111111111111111111111111111111"
const PIT_WALLET_BODY = `{"as_of":"2026-11-01T00:00:00.000Z","wallet_id":7,"chain":"solana","address":"${SOL_WALLET}","snapshot":{"as_of":"2026-10-31T00:00:00.000Z","basis":"live"},"attributes":{"win_rate_lb_30d":0.61,"realized_pnl_usd_30d":1250.5,"groups":["kol"]},"slices":["win_rate_lb_30d:q90"],"history":{"snapshots":{"first_cut":"2026-09-01T00:00:00.000Z","last_cut":"2026-12-06T00:00:00.000Z","rebuilt_cuts":30},"watch_level_history_from":"2026-10-01T00:00:00.000Z","group_history_from":"2026-10-15T00:00:00.000Z"}}`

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
  test("all six tools are in TOOL_NAMES and the default allowlist; all but candle_slices are read-only", async () => {
    expect([...HACC_TOOL_NAMES]).toEqual([
      "candle_signals",
      "candle_signal_catalog",
      "candle_preflight",
      "candle_market_intel",
      "candle_lab_export",
      "candle_slices",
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
      expect(tool.annotations?.readOnlyHint).toBe(tool.name !== "candle_slices")
      expect(tool.annotations?.destructiveHint).toBe(tool.name === "candle_slices")
    }
  })
})

describe("MCP hacc tools: signal truth, slices, groups, regime history and launch marks", () => {
  test("each new mode and action maps to its route", async () => {
    const t = await connect()
    const calls: Array<[string, Record<string, unknown>]> = [
      ["candle_signals", { mode: "health" }],
      ["candle_signals", { mode: "scorecard", pattern: "confluence", horizon: "1h", cell_status: "proven", limit: 5 }],
      ["candle_signals", { mode: "scorecard", measure: "veto", veto: "farm_ring_detected:older", limit: 3 }],
      ["candle_signals", { mode: "risk", exclude_flags: ["burst"] }],
      ["candle_signals", { rank_by: "wallets_effective", limit: 3 }],
      ["candle_market_intel", { kind: "regime_history", chain: "hood", limit: 2 }],
      ["candle_market_intel", { kind: "groups", q: "kol" }],
      ["candle_market_intel", { kind: "group", group_id: 9 }],
      ["candle_slices", { action: "create", name: "lb60", chain: "solana", where: [">=", "win_rate_lb_30d", 0.6] }],
      ["candle_slices", { action: "scorecard", id: 7 }],
      [
        "candle_slices",
        {
          action: "backtest",
          id: 7,
          from: "2026-11-27T00:00:00Z",
          to: "2026-12-04T00:00:00Z",
          exit: { max_hold_hours: 24 },
          fee_bps_per_side: 50,
        },
      ],
      ["candle_slices", { action: "coverage", id: 7, from: "2026-11-27T00:00:00Z" }],
      ["candle_slices", { action: "live", id: 7, group_name: "lb60" }],
      ["candle_slices", { action: "delete", id: 7 }],
      ["candle_market_intel", { kind: "my_groups" }],
      ["candle_market_intel", { kind: "pit_attributes" }],
      ["candle_market_intel", { kind: "pit_wallet", wallet: HOOD_WALLET, chain: "hood", at: "2026-11-01T12:00:00Z" }],
      ["candle_market_intel", { kind: "pit_wallet", wallet: SOL_WALLET, at: "2026-11-01" }],
      ["candle_signals", { mode: "scorecard", rule_id: 10, cell_status: "retired" }],
    ]
    for (const [name, args] of calls) expect((await t.call(name, args)).isError).toBe(false)
    expect(t.calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([
      "GET /v1/signals/health",
      "GET /v1/signals/scorecard?pattern=confluence&horizon=1h&status=proven&limit=5",
      "GET /v1/signals/scorecard?measure=veto&veto=farm_ring_detected%3Aolder&limit=3",
      "GET /v1/signals/risk?exclude_flags=burst",
      "GET /v1/signals?group_by=token&rank_by=wallets_effective&limit=3",
      "GET /v1/market/regime/history?chain=hood&limit=2",
      "GET /v1/groups?q=kol&limit=50",
      "GET /v1/groups/9",
      "POST /v1/slices",
      "POST /v1/slices/7/scorecard",
      "POST /v1/slices/7/backtest",
      "GET /v1/slices/7/coverage?from=2026-11-27T00%3A00%3A00Z",
      "POST /v1/slices/7/live",
      "DELETE /v1/slices/7",
      "GET /v1/me/groups",
      "GET /v1/pit/attributes",
      `GET /v1/pit/wallets/${HOOD_WALLET}?chain=hood&as_of=2026-11-01T12%3A00%3A00Z`,
      `GET /v1/pit/wallets/${SOL_WALLET}?as_of=2026-11-01`,
      "GET /v1/signals/scorecard?rule_id=10&status=retired",
    ])
    expect(t.calls[10]?.body).toEqual({
      from: "2026-11-27T00:00:00Z",
      to: "2026-12-04T00:00:00Z",
      exit: { max_hold_hours: 24 },
      cost: { fee_bps_per_side: 50 },
    })
  })

  test("count, sizing and the ledger filters reach hacc as typed; a plan past its allowance gets 429 and no payment header", async () => {
    const t = await connect()
    const where = [">=", "first20_reached_5x_30d", 3]
    for (const [name, args] of [
      ["candle_slices", { action: "count", chain: "solana", where, at: "2026-12-07T20:00:00Z" }],
      [
        "candle_slices",
        {
          action: "backtest",
          id: 7,
          from: "2026-11-27T00:00:00Z",
          to: "2026-12-04T00:00:00Z",
          exit: { max_hold_hours: 24 },
          sizing: { max_concurrent: 50 },
        },
      ],
      [
        "candle_lab_export",
        { wallet_ids: [7, 9], addresses: [SOL_WALLET], group: "kol", slice_id: 20, min_max_x: 2, limit: 5 },
      ],
    ] as const)
      expect((await t.call(name, args)).isError).toBe(false)
    expect(t.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /v1/slices/count",
      "POST /v1/slices/7/backtest",
      "GET /v1/strategy-lab/ledger-export",
    ])
    expect(t.calls[0]?.body).toEqual({ chain: "solana", where, at: "2026-12-07T20:00:00Z" })
    expect((t.calls[1]?.body as { sizing?: unknown }).sizing).toEqual({ max_concurrent: 50 })
    const query = new URL(t.calls[2]?.url ?? "").searchParams
    expect([...query.keys()].sort()).toEqual(["addresses", "group", "limit", "min_max_x", "slice_id", "wallet_ids"])
    expect(query.get("min_max_x")).toBe("2")

    const quota = {
      error: "daily export quota reached (200 of 200 today); resets at 00:00 UTC",
      code: "lab_quota",
      allowance: "exports",
      cap: 200,
      used: 200,
      resets_at: "2026-12-08T00:00:00.000Z",
    }
    const sent: Headers[] = []
    const capped = await connect({
      fetch: async (_url, init) => {
        sent.push(new Headers(init?.headers))
        return Response.json(quota, { status: 429 })
      },
    })
    const refused = await capped.call("candle_lab_export", { min_max_x: 2 })
    expect(refused.isError).toBe(true)
    expect(refused.body.status).toBe(429)
    expect(refused.body.body).toEqual(quota)
    expect(sent.map((h) => [h.get("x-hacc-pay"), h.get("x-payment")])).toEqual([[null, null]])
  })

  test("ledger filters on an alpha or launch marks export, and a count without chain or members, are refused before any request", async () => {
    const t = await connect()
    expect((await t.call("candle_lab_export", { mode: "alpha", group: "kol" })).body.code).toBe("INVALID_ARGUMENTS")
    expect((await t.call("candle_lab_export", { mode: "launch_marks", min_max_x: 2 })).body.code).toBe(
      "INVALID_ARGUMENTS",
    )
    for (const args of [
      { action: "count", where: [">=", "x", 1] },
      { action: "count", chain: "solana" },
      { action: "count", chain: "solana", wallets: [SOL_WALLET], where: [">=", "x", 1] },
    ])
      expect((await t.call("candle_slices", args)).body.code).toBe("INVALID_ARGUMENTS")
    expect(t.calls).toHaveLength(0)
  })

  test("a slice action without what it needs is refused before any request", async () => {
    const t = await connect()
    for (const args of [
      { action: "get" },
      { action: "create", name: "x", chain: "solana" },
      { action: "backtest", id: 7, from: "2026-11-27T00:00:00Z" },
    ])
      expect((await t.call("candle_slices", args)).body.code).toBe("INVALID_ARGUMENTS")
    expect(t.calls).toHaveLength(0)
  })

  test("a pit_wallet read without a wallet, with a short address or a moment that is not ISO is refused before any request", async () => {
    const t = await connect()
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ kind: "pit_wallet" }, "INVALID_ARGUMENTS"],
      [{ kind: "pit_wallet", wallet: "0x1234" }, "INVALID_ADDRESS"],
      [{ kind: "pit_wallet", wallet: SOL_WALLET, at: "last tuesday" }, "INVALID_AT"],
      [{ kind: "pit_wallet", wallet: SOL_WALLET, at: "2026-13-01" }, "INVALID_AT"],
    ]
    for (const [args, code] of cases)
      expect([args, (await t.call("candle_market_intel", args)).body.code]).toEqual([args, code])
    expect(t.calls).toHaveLength(0)
  })

  test("pit_wallet, pit_attributes and my_groups return the route's body unchanged", async () => {
    const attributes = '{"attributes":[{"name":"win_rate_lb_30d","type":"number"}],"slices":{"quantiles":[0.9]}}'
    const mine = '{"groups":[{"id":4,"name":"lb60","wallets":[{"wallet_id":1,"chain":"solana","address":"a"}]}]}'
    const bodies: Record<string, string> = {
      [`/v1/pit/wallets/${SOL_WALLET}`]: PIT_WALLET_BODY,
      "/v1/pit/attributes": attributes,
      "/v1/me/groups": mine,
    }
    const t = await connect({
      fetch: async (url) => new Response(bodies[new URL(url).pathname] ?? "{}", { status: 200 }),
    })
    expect((await t.call("candle_market_intel", { kind: "pit_wallet", wallet: SOL_WALLET })).text).toBe(PIT_WALLET_BODY)
    expect((await t.call("candle_market_intel", { kind: "pit_attributes" })).text).toBe(attributes)
    expect((await t.call("candle_market_intel", { kind: "my_groups" })).text).toBe(mine)
  })
})

describe("MCP hacc tools: the first-buyer tape and the datasets manifest", () => {
  const SHA = "ab".repeat(32)
  const MANIFEST = `{"plan":"pro","window_days":30,"today":"2026-12-08","oldest_day":"2026-11-08","newest_settled_day":"2026-12-06","issues_per_file_per_day":3,"export_pages_spent":0,"note":"Settled history only.","datasets":[{"dataset":"first_buyers","schema_version":"first_buyers.1","source":{"route":"GET /v1/pit/first-buyers","schemaVersion":"first_buyers"},"event_column":"bought_at","chains":["solana","hood"],"columns":[{"name":"bought_at","type":"TIMESTAMP","nullable":false,"known_at":"bought_at","feature":true}],"files":[{"chain":"hood","day":"2026-12-06","schema_version":"first_buyers.1","rows":12,"bytes":2048,"sha256":"${SHA}","published_at":"2026-12-08T00:40:00.000Z","url":"/v1/datasets/first_buyers/hood/2026-12-06?schema_version=first_buyers.1"}]}]}`
  const TAPE = `{"chain":"solana","as_of":"2026-12-09T00:00:00.000Z","wallet":"${SOL_WALLET}","since":"2026-11-09T00:00:00.000Z","entries":[],"next_cursor":null,"tape":{"retention_days":90,"from":"2026-12-04T00:00:00.000Z"}}`

  function connectTo(bodies: Record<string, string>) {
    return connect({
      fetch: async (url) => {
        const path = new URL(url).pathname
        if (!(path in bodies)) return new Response("PAR1\u0000bytes", { status: 200 })
        return new Response(bodies[path], { status: 200, headers: { "content-type": "application/json" } })
      },
    })
  }

  test("first_buyers and mode datasets map to their routes and return each body unchanged", async () => {
    const sent: string[] = []
    const t = await connect({
      fetch: async (url) => {
        const u = new URL(url)
        sent.push(`${u.pathname}${u.search}`)
        return new Response(u.pathname === "/v1/datasets" ? MANIFEST : TAPE, { status: 200 })
      },
    })
    const tape = await t.call("candle_market_intel", {
      kind: "first_buyers",
      wallet: HOOD_WALLET,
      chain: "solana",
      at: "2026-12-09",
      since: "2026-11-09",
      limit: 200,
      cursor: "eyJ3IjoxfQ",
    })
    expect([tape.isError, tape.text]).toEqual([false, TAPE])
    expect((await t.call("candle_market_intel", { kind: "first_buyers", mint: SOL_WALLET })).text).toBe(TAPE)
    const listed = await t.call("candle_lab_export", { mode: "datasets", dataset: "first_buyers", chain: "hood" })
    expect([listed.isError, listed.text]).toEqual([false, MANIFEST])
    expect((await t.call("candle_lab_export", { mode: "datasets" })).text).toBe(MANIFEST)
    expect(sent).toEqual([
      `/v1/pit/first-buyers?wallet=${HOOD_WALLET}&chain=solana&as_of=2026-12-09&since=2026-11-09&limit=200&cursor=eyJ3IjoxfQ`,
      `/v1/pit/first-buyers?mint=${SOL_WALLET}`,
      "/v1/datasets?dataset=first_buyers&chain=hood",
      "/v1/datasets",
    ])
  })

  test("the datasets mode never asks for a day file and never returns a file's bytes", async () => {
    const t = await connectTo({ "/v1/datasets": MANIFEST })
    const results = [
      await t.call("candle_lab_export", { mode: "datasets" }),
      await t.call("candle_lab_export", { mode: "datasets", dataset: "ledger", chain: "solana" }),
    ]
    for (const r of results) {
      expect(r.text).not.toContain("PAR1")
      expect(Object.keys(r.body)).toContain("datasets")
    }
    const tools = await t.list()
    const exportTool = tools.find((tool) => tool.name === "candle_lab_export")
    const taken = Object.keys((exportTool?.inputSchema as { properties: object }).properties)
    expect(taken.filter((name) => ["day", "hour", "path", "out", "bytes"].includes(name))).toEqual([])
  })

  test("a first_buyers read or a datasets listing hacc would refuse is refused before any request", async () => {
    const t = await connect()
    const intel: Array<[Record<string, unknown>, string]> = [
      [{ kind: "first_buyers" }, "INVALID_ARGUMENTS"],
      [{ kind: "first_buyers", mint: SOL_WALLET, wallet: HOOD_WALLET }, "INVALID_ARGUMENTS"],
      [{ kind: "first_buyers", mint: SOL_WALLET, since: "2026-11-01" }, "INVALID_FIRST_BUYERS"],
      [{ kind: "first_buyers", mint: SOL_WALLET, cursor: "abc" }, "INVALID_FIRST_BUYERS"],
      [{ kind: "first_buyers", wallet: "0x1234" }, "INVALID_ADDRESS"],
      [{ kind: "first_buyers", wallet: SOL_WALLET, at: "yesterday" }, "INVALID_AT"],
      [{ kind: "regime_history", since: "2026-11-01" }, "INVALID_ARGUMENTS"],
    ]
    for (const [args, code] of intel)
      expect([args, (await t.call("candle_market_intel", args)).body.code]).toEqual([args, code])
    for (const args of [
      { mode: "datasets", days: 30 },
      { mode: "datasets", limit: 10 },
      { mode: "datasets", group: "kol" },
      { mode: "ledger", dataset: "ledger" },
      { dataset: "alpha" },
      { mode: "alpha", from_day: "2026-12-11" },
      { mode: "datasets", dataset: "flow_trades", period: "day" },
      { mode: "datasets", dataset: "ledger", period: "hour" },
      { mode: "datasets", from_day: "2026-12-11" },
      { mode: "datasets", period: "hour", days: 2 },
    ])
      expect([args, (await t.call("candle_lab_export", args)).body.code]).toEqual([args, "INVALID_ARGUMENTS"])
    const bad = await t.call("candle_lab_export", { mode: "datasets", dataset: "clusters" })
    expect(bad.isError).toBe(true)
    expect(t.calls).toHaveLength(0)
  })
})

describe("Wave 2 PR 4 MCP hacc tools: execution and validation", () => {
  test("refuses missing key, test key and non-HTTPS CANDLE_HACC_URL before network", async () => {
    for (const badKey of ["", "cndl_test_nope"]) {
      const t = await connect({ apiKey: badKey })
      for (const name of HACC_TOOL_NAMES) {
        const args =
          name === "candle_market_intel" ? { kind: "clusters" } : name === "candle_slices" ? { action: "list" } : {}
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
      "GET /v1/leaderboard/pnl?chain=hood&days=14",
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

  test("Wave 2 + Wave 3 candle_signals modes and candle_market_intel datasets map verbatim to wallet-track routes", async () => {
    const t = await connect({ env: { CANDLE_HACC_URL: "https://hacc.example" } })

    expect(
      (
        await t.call("candle_signals", {
          mode: "list",
          chain: "solana",
          pattern: "exit_confluence",
          exclude_flags: ["serial_farm", "hood_payer_burst"],
          after_id: 100,
        })
      ).isError,
    ).toBe(false)
    expect(
      (
        await t.call("candle_signals", {
          mode: "risk",
          chain: "solana",
          pattern: "dev_dumped",
          severity: "critical",
          after_id: 200,
          limit: 20,
        })
      ).isError,
    ).toBe(false)
    expect(
      (
        await t.call("candle_signals", {
          mode: "scores",
          chain: "solana",
          pattern: "smart_accumulation_silent",
          min_score_1h: 0.75,
          signal_id: 42,
        })
      ).isError,
    ).toBe(false)
    expect(
      (
        await t.call("candle_signals", {
          mode: "trade_signals",
          chain: "solana",
          status: "open",
          side: "buy",
          source_agent: "signal-analyst",
          limit: 10,
        })
      ).isError,
    ).toBe(false)

    expect((await t.call("candle_market_intel", { kind: "regime", chain: "hood" })).isError).toBe(false)
    expect(
      (
        await t.call("candle_market_intel", {
          kind: "meta_clusters",
          chain: "solana",
          window: "1h",
          min_size: 3,
          limit: 15,
        })
      ).isError,
    ).toBe(false)
    expect(
      (
        await t.call("candle_market_intel", {
          kind: "hood_equities",
          symbol: "NVDA",
          dislocated_only: true,
          hours: 24,
          include_history: true,
        })
      ).isError,
    ).toBe(false)
    expect(
      (
        await t.call("candle_market_intel", {
          kind: "hood_flows",
          hours: 48,
          exclude_payer_burst: false,
          limit: 20,
        })
      ).isError,
    ).toBe(false)
    expect(
      (await t.call("candle_market_intel", { kind: "hood_venues", hours: 24, venue: "candle", limit: 25 })).isError,
    ).toBe(false)
    expect((await t.call("candle_market_intel", { kind: "hood_payer_bursts", state: "burst", days: 7 })).isError).toBe(
      false,
    )
    expect((await t.call("candle_market_intel", { kind: "launch_marks", mint: "MintA" })).isError).toBe(false)
    expect(
      (await t.call("candle_market_intel", { kind: "launch_marks", offset_s: 300, coverage: "full", limit: 10 }))
        .isError,
    ).toBe(false)
    expect((await t.call("candle_market_intel", { kind: "holder_quality", mint: "MintA" })).isError).toBe(false)

    expect(t.calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([
      "GET /v1/signals?chain=solana&pattern=exit_confluence&exclude_flags=serial_farm%2Chood_payer_burst&after_id=100",
      "GET /v1/signals/risk?chain=solana&pattern=dev_dumped&severity=critical&after_id=200&limit=20",
      "GET /v1/signals/scores?chain=solana&pattern=smart_accumulation_silent&min_score_1h=0.75&signal_id=42",
      "GET /v1/trade-signals?status=open&side=buy&source_agent=signal-analyst&chain=solana&limit=10",
      "GET /v1/market/regime?chain=hood",
      "GET /v1/launches/meta-clusters?chain=solana&window=1h&min_cluster_size=3&limit=15",
      "GET /v1/hood/equities/spreads?symbol=NVDA&dislocated_only=true&hours=24&include_history=true",
      "GET /v1/hood/cross-chain-flows?hours=48&exclude_payer_burst=false&limit=20",
      "GET /v1/hood/venue-mix?hours=24&venue=candle&limit=25",
      "GET /v1/hood/payer-burst-days?state=burst&days=7",
      "GET /v1/tokens/MintA/launch-marks",
      "GET /v1/launches/marks?offset_s=300&coverage=full&limit=10",
      "GET /v1/tokens/MintA/holder-quality",
    ])

    const badRisk = await t.call("candle_signals", { mode: "risk", pattern: "confluence" })
    expect(badRisk.isError).toBe(true)
    expect(badRisk.body.code).toBe("INVALID_PATTERN")

    const badHq = await t.call("candle_market_intel", { kind: "holder_quality" })
    expect(badHq.isError).toBe(true)
    expect(badHq.body.code).toBe("INVALID_ARGUMENTS")
  })
})

describe("MCP hacc tools: runner scores, wallet clusters, list filters and scale_out", () => {
  test("each runner and cluster kind and every new list filter maps to its route", async () => {
    const t = await connect()
    const calls: Array<[string, Record<string, unknown>]> = [
      [
        "candle_signals",
        {
          collapse: "cluster",
          min_mcap_usd: 50000,
          max_age_minutes: 60,
          event_kind: ["swap"],
          venues: ["pump"],
          with_scores: true,
          offset: 20,
        },
      ],
      ["candle_market_intel", { kind: "wallet_clusters", wallet: SOL_WALLET, as_of: "2026-12-08" }],
      ["candle_market_intel", { kind: "runner_scores", limit: 500 }],
      ["candle_market_intel", { kind: "runner_wallet", wallet: SOL_WALLET, from_day: "2026-11-09" }],
      ["candle_market_intel", { kind: "runner_recall", set: "low_start_5x" }],
      ["candle_market_intel", { kind: "runner_rerank", list: "top_100", to_day: "2026-11-30" }],
    ]
    for (const [name, args] of calls) expect([args, (await t.call(name, args)).isError]).toEqual([args, false])
    expect(t.calls.map((c) => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([
      "GET /v1/signals?event_kind=swap&offset=20&min_mcap_usd=50000&max_age_minutes=60&venues=pump&with_scores=true&collapse=cluster",
      `GET /v1/wallet-clusters?as_of=2026-12-08&wallet=${SOL_WALLET}`,
      "GET /v1/runner-scores?limit=500",
      `GET /v1/runner-scores/wallets/${SOL_WALLET}?from=2026-11-09`,
      "GET /v1/runner-scores/recall?set=low_start_5x",
      "GET /v1/runner-scores/rerank?to=2026-11-30&list=top_100",
    ])
  })

  test("a collapse with rank_by, a runner_wallet without a wallet, an over-long runner window and a scale_out hacc would refuse are refused before any request", async () => {
    const t = await connect()
    const backtest = { action: "backtest", id: 7, from: "2026-11-27T00:00:00Z", to: "2026-12-04T00:00:00Z" }
    const refused: Array<[string, Record<string, unknown>, string]> = [
      ["candle_signals", { collapse: "cluster", rank_by: "wallets_effective" }, "INVALID_COLLAPSE"],
      ["candle_market_intel", { kind: "runner_wallet" }, "INVALID_ARGUMENTS"],
      [
        "candle_market_intel",
        { kind: "runner_rerank", from_day: "2026-01-01", to_day: "2026-12-01" },
        "INVALID_WINDOW",
      ],
      [
        "candle_slices",
        {
          ...backtest,
          exit: {
            max_hold_hours: 24,
            scale_out: [
              { at_multiple: 2, fraction: 0.6 },
              { at_multiple: 3, fraction: 0.4 },
            ],
          },
        },
        "INVALID_SCALE_OUT",
      ],
      [
        "candle_slices",
        { ...backtest, exit: { take_profit_pct: 100, scale_out: [{ at_multiple: 2, fraction: 0.5 }] } },
        "INVALID_SCALE_OUT",
      ],
    ]
    for (const [name, args, code] of refused) {
      const result = await t.call(name, args)
      expect([args, result.isError, result.body.code]).toEqual([args, true, code])
    }
    expect(t.calls).toEqual([])
  })
})

describe("MCP hacc tools: runner hours", () => {
  test("runner_hours and runner_hour_tokens map to their routes, send the hours joined, and return the body unchanged", async () => {
    const BODY = `{"total":577,"held_2x":36,"held_5x":15,"held_10x":4,"next_offset":null,"tokens":[{"best_multiple":null}]}`
    const sent: string[] = []
    const t = await connect({
      fetch: async (url) => {
        const u = new URL(url)
        sent.push(decodeURIComponent(`${u.pathname}${u.search}`))
        return new Response(BODY, { status: 200 })
      },
    })
    const calls: Array<[Record<string, unknown>, string]> = [
      [{ kind: "runner_hours" }, "/v1/market/runner-hours"],
      [{ kind: "runner_hours", weeks: 12 }, "/v1/market/runner-hours?weeks=12"],
      [
        { kind: "runner_hour_tokens", hour_starts: ["2026-12-02T21:00:00Z", "2026-12-02T22:00:00Z"] },
        "/v1/market/runner-hours/tokens?hours=2026-12-02T21:00:00Z,2026-12-02T22:00:00Z",
      ],
      [
        { kind: "runner_hour_tokens", hour_starts: ["2026-12-02T22:00:00Z"], limit: 200, offset: 400 },
        "/v1/market/runner-hours/tokens?hours=2026-12-02T22:00:00Z&limit=200&offset=400",
      ],
    ]
    for (const [args] of calls) {
      const result = await t.call("candle_market_intel", args)
      expect([args, result.isError, result.text]).toEqual([args, false, BODY])
    }
    expect(sent).toEqual(calls.map(([, route]) => route))
  })

  test("runner_hour_tokens without hour_starts is refused, and Candle Data's own refusal comes back as its text", async () => {
    const t = await connect({
      fetch: async () =>
        Response.json({ error: "each hour is a UTC hour start such as 2026-12-17T20:00:00Z" }, { status: 400 }),
    })
    expect((await t.call("candle_market_intel", { kind: "runner_hour_tokens" })).body.code).toBe("INVALID_ARGUMENTS")
    const refused = await t.call("candle_market_intel", {
      kind: "runner_hour_tokens",
      hour_starts: ["2026-12-02T22:30:00Z"],
    })
    expect([refused.isError, refused.text]).toEqual([true, expect.stringContaining("each hour is a UTC hour start")])
  })
})

describe("MCP hacc tools: the SOL census and the flow tape's hour files", () => {
  test("each flow kind and the hour listing map to their routes and return the body unchanged", async () => {
    const BODY = `{"provisional":true,"rows":[{"age_s":null}],"datasets":[{"dataset":"flow_pools","files":[]}]}`
    const sent: string[] = []
    const t = await connect({
      fetch: async (url) => {
        const u = new URL(url)
        sent.push(`${u.pathname}${u.search}`)
        return new Response(BODY, { status: 200 })
      },
    })
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    const calls: Array<[string, Record<string, unknown>, string]> = [
      ["candle_market_intel", { kind: "flow_census" }, "/v1/flow/census"],
      [
        "candle_market_intel",
        { kind: "flow_census", period: "hour", start: "2026-12-11T16", limit: 1000, chain: "solana" },
        "/v1/flow/census?period=hour&start=2026-12-11T16&limit=1000&chain=solana",
      ],
      ["candle_market_intel", { kind: "flow_token", mint: SOL_WALLET }, `/v1/flow/token/${SOL_WALLET}`],
      [
        "candle_market_intel",
        { kind: "flow_token", mint: SOL_WALLET, from_day: "2026-12-10", to_day: "2026-12-11" },
        `/v1/flow/token/${SOL_WALLET}?from=2026-12-10&to=2026-12-11`,
      ],
      ["candle_market_intel", { kind: "flow_recall", from_day: "2026-12-05" }, "/v1/flow/recall?from=2026-12-05"],
      [
        "candle_lab_export",
        { mode: "datasets", dataset: "flow_pools" },
        `/v1/datasets?period=hour&dataset=flow_pools&from=${yesterday}`,
      ],
      [
        "candle_lab_export",
        { mode: "datasets", period: "hour", from_day: "2026-12-01", to_day: "2026-12-02" },
        "/v1/datasets?period=hour&from=2026-12-01&to=2026-12-02",
      ],
      [
        "candle_lab_export",
        { mode: "datasets", period: "hour", to_day: "2026-12-02" },
        "/v1/datasets?period=hour&from=2026-12-02&to=2026-12-02",
      ],
    ]
    for (const [name, args] of calls) {
      const result = await t.call(name, args)
      expect([args, result.isError, result.text]).toEqual([args, false, BODY])
    }
    expect(sent).toEqual(calls.map(([, , route]) => route))
  })

  test("a flow read hacc would refuse is refused before any request", async () => {
    const t = await connect()
    for (const [args, code] of [
      [{ kind: "flow_token" }, "INVALID_ARGUMENTS"],
      [{ kind: "flow_token", mint: HOOD_WALLET }, "INVALID_ADDRESS"],
      [{ kind: "flow_token", mint: SOL_WALLET, from_day: "2026-10-01", to_day: "2026-12-11" }, "INVALID_WINDOW"],
      [{ kind: "flow_recall", from_day: "2026-01-01", to_day: "2026-12-11" }, "INVALID_WINDOW"],
      [{ kind: "flow_census", chain: "hood" }, "INVALID_CHAIN"],
      [{ kind: "flow_census", period: "hour", start: "2026-12-11" }, "INVALID_HOUR"],
      [{ kind: "flow_census", start: "2026-12-11T16" }, "INVALID_DAY"],
    ] as Array<[Record<string, unknown>, string]>)
      expect([args, (await t.call("candle_market_intel", args)).body.code]).toEqual([args, code])
    expect(t.calls).toEqual([])
  })
})
