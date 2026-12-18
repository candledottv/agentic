import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { buildLpRequest, executeLpTool, LP_TOOL_NAMES } from "./lp-tools"
import type { FetchLike } from "./orchestrate"
import { registerToolSubset, TOOL_NAMES } from "./tools"

const cfg = { apiUrl: "https://api.test", apiKey: "cndl_live_lp" }
const MINT = "So11111111111111111111111111111111111111112"
const POOL = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"
const POSITION = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"

describe("LP MCP tools", () => {
  test("LP_TOOL_NAMES are all registered in TOOL_NAMES", () => {
    expect([...LP_TOOL_NAMES]).toEqual([
      "candle_lp_pools",
      "candle_lp_positions",
      "candle_lp_add",
      "candle_lp_remove",
      "candle_lp_claim",
      "candle_lp_operation",
    ])
    for (const name of LP_TOOL_NAMES) {
      expect(TOOL_NAMES as readonly string[]).toContain(name)
    }
  })

  test("buildLpRequest maps every LP tool to the exact agent-lp route and body", () => {
    const pools = buildLpRequest("candle_lp_pools", { token: MINT, page: 2 }, cfg)
    expect(pools.url).toBe(`https://api.test/api/v1/agent/lp/pools/${MINT}?page=2`)
    expect(pools.init.method).toBe("GET")

    const posDefault = buildLpRequest("candle_lp_positions", {}, cfg)
    expect(posDefault.url).toBe("https://api.test/api/v1/agent/lp/positions?wallet=embedded")

    const posTee = buildLpRequest("candle_lp_positions", { linkedWalletId: "lw_tee_1" }, cfg)
    expect(posTee.url).toBe("https://api.test/api/v1/agent/lp/positions?linkedWalletId=lw_tee_1")

    expect(() =>
      buildLpRequest("candle_lp_positions", { wallet: "embedded", linkedWalletId: "lw_tee_1" }, cfg),
    ).toThrow(/exactly one/i)

    const add = buildLpRequest(
      "candle_lp_add",
      { pool: POOL, token: MINT, amountRaw: "1000000", position: POSITION, slippageBps: 50, clientTradeId: "lp-1" },
      cfg,
    )
    expect(add.url).toBe("https://api.test/api/v1/agent/lp/add")
    expect(add.init.method).toBe("POST")
    expect(JSON.parse(String(add.init.body))).toEqual({
      clientTradeId: "lp-1",
      pool: POOL,
      token: MINT,
      amountRaw: "1000000",
      position: POSITION,
      slippageBps: 50,
    })

    const remove = buildLpRequest(
      "candle_lp_remove",
      { position: POSITION, percent: 50.25, slippageBps: 100, clientTradeId: "lp-2" },
      cfg,
    )
    expect(remove.url).toBe("https://api.test/api/v1/agent/lp/remove")
    expect(JSON.parse(String(remove.init.body))).toEqual({
      clientTradeId: "lp-2",
      position: POSITION,
      percent: 50.25,
      slippageBps: 100,
    })

    const claim = buildLpRequest("candle_lp_claim", { position: POSITION, clientTradeId: "lp-3" }, cfg)
    expect(claim.url).toBe("https://api.test/api/v1/agent/lp/claim")
    expect(JSON.parse(String(claim.init.body))).toEqual({
      clientTradeId: "lp-3",
      position: POSITION,
    })

    const op = buildLpRequest("candle_lp_operation", { clientTradeId: "lp/3" }, cfg)
    expect(op.url).toBe("https://api.test/api/v1/agent/lp/operations/lp%2F3")
    expect(op.init.method).toBe("GET")
  })

  test("write tools auto-generate and echo clientTradeId on success, error, and transport failure", async () => {
    const sent: Array<{ url: string; body: Record<string, unknown> }> = []
    const okFetch: FetchLike = async (url, init) => {
      sent.push({ url, body: JSON.parse(String(init?.body)) })
      return Response.json({ success: false, error: { code: "LP_UNCONFIRMED" } }, { status: 409 })
    }
    const errRes = await executeLpTool("candle_lp_claim", { position: POSITION }, cfg, okFetch)
    expect(errRes.isError).toBe(true)
    const parsed = JSON.parse(errRes.text)
    expect(typeof parsed.clientTradeId).toBe("string")
    expect(parsed.clientTradeId).toBe(sent[0]?.body.clientTradeId)

    const throwFetch: FetchLike = async () => {
      throw new Error("socket hang up")
    }
    const netRes = await executeLpTool(
      "candle_lp_add",
      { pool: POOL, token: MINT, amountRaw: "1000", clientTradeId: "lp-net-1" },
      cfg,
      throwFetch,
    )
    expect(netRes.isError).toBe(true)
    expect(JSON.parse(netRes.text)).toMatchObject({
      clientTradeId: "lp-net-1",
      error: { code: "MCP_TRANSPORT" },
    })
  })

  test("missing API key is refused without calling fetch", async () => {
    let called = false
    const doFetch: FetchLike = async () => {
      called = true
      return Response.json({ success: true })
    }
    for (const name of LP_TOOL_NAMES) {
      const res = await executeLpTool(name, { token: MINT, clientTradeId: "id" }, { apiUrl: cfg.apiUrl }, doFetch)
      expect(res.isError).toBe(true)
      expect(res.text).toContain("CANDLE_AGENT_API_KEY")
    }
    expect(called).toBe(false)
  })

  test("embeddedLpOnly: true omits and strictly rejects linkedWalletId over MCP and forces wallet=embedded", async () => {
    const requests: Array<{ url: string; method: string; body?: string }> = []
    const server = new McpServer({ name: "test-lp-hosted", version: "0.0.1" })
    registerToolSubset(server, {
      tools: LP_TOOL_NAMES,
      embeddedLpOnly: true,
      getConfig: () => cfg,
      fetch: async (url, init) => {
        requests.push({
          url,
          method: init?.method ?? "GET",
          ...(init?.body ? { body: String(init.body) } : {}),
        })
        return Response.json({ success: true })
      },
    })

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "test-client", version: "1.0.0" })
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const listed = (await client.listTools()).tools
      expect(listed.map((t) => t.name).sort()).toEqual([...LP_TOOL_NAMES].sort())

      const positionsTool = listed.find((t) => t.name === "candle_lp_positions")
      const posProps = Object.keys(
        (positionsTool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
      )
      expect(posProps).toEqual([])
      expect((positionsTool?.inputSchema as { additionalProperties?: unknown }).additionalProperties).toBe(false)

      // Calling with linkedWalletId is rejected without hitting fetch.
      const refusedPos = await client.callTool({
        name: "candle_lp_positions",
        arguments: { linkedWalletId: "lw_tee_1" },
      })
      expect(refusedPos.isError).toBe(true)

      const refusedAdd = await client.callTool({
        name: "candle_lp_add",
        arguments: { pool: POOL, token: MINT, amountRaw: "1000", linkedWalletId: "lw_tee_1" },
      })
      expect(refusedAdd.isError).toBe(true)
      expect(requests).toHaveLength(0)

      // Valid embedded calls succeed and always hit wallet=embedded.
      const okPos = await client.callTool({ name: "candle_lp_positions", arguments: {} })
      expect(okPos.isError).toBeFalsy()
      expect(requests[0]).toEqual({
        url: "https://api.test/api/v1/agent/lp/positions?wallet=embedded",
        method: "GET",
      })

      const okAdd = await client.callTool({
        name: "candle_lp_add",
        arguments: { pool: POOL, token: MINT, amountRaw: "1000", clientTradeId: "lp-emb-1" },
      })
      expect(okAdd.isError).toBeFalsy()
      expect(requests[1]).toEqual({
        url: "https://api.test/api/v1/agent/lp/add",
        method: "POST",
        body: JSON.stringify({
          clientTradeId: "lp-emb-1",
          pool: POOL,
          token: MINT,
          amountRaw: "1000",
          slippageBps: 100,
        }),
      })
    } finally {
      await client.close()
      await server.close()
    }

    // Defense in depth: direct executeLpTool call also rejects linkedWalletId / non-embedded wallet.
    let directCalls = 0
    const directFetch: FetchLike = async () => {
      directCalls += 1
      return Response.json({ success: true })
    }
    for (const args of [{ linkedWalletId: "lw_tee_1" }, { wallet: "tee" }]) {
      const res = await executeLpTool("candle_lp_positions", args, cfg, directFetch, { embeddedLpOnly: true })
      expect(res.isError).toBe(true)
      expect(res.text).toContain("VALIDATION_FAILED")
    }
    for (const tool of ["candle_lp_add", "candle_lp_remove", "candle_lp_claim"] as const) {
      const res = await executeLpTool(
        tool,
        { pool: POOL, token: MINT, amountRaw: "1000", position: POSITION, linkedWalletId: "lw_tee_1" },
        cfg,
        directFetch,
        { embeddedLpOnly: true },
      )
      expect(res.isError).toBe(true)
      expect(res.text).toContain("VALIDATION_FAILED")
    }
    expect(directCalls).toBe(0)
  })
})
