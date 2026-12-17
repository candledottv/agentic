import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { STANDALONE_AUTH_TOOL_NAMES } from "./auth-tools"
import { createCandleMcpServer, runStdioServer } from "./server"
import { SERVER_VERSION } from "./version"

const API_URL = "https://api.test"
const SECRET_API_KEY = "cndl_live_MCP_SESSION_SECRET_KEY_VALUE"
const SECRET_DEVICE_TOKEN = "cndl_dvc_MCP_SESSION_SECRET_DEVICE_TOKEN"
const SECRET_DEVICE_CODE = "dc_mcp_secret_opaque_code"

async function connectClient(server: ReturnType<typeof createCandleMcpServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "test-client", version: "0.0.1" })
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return {
    client,
    async close() {
      await Promise.all([client.close(), server.close()])
    },
  }
}

describe("standalone local stdio MCP session auth tools", () => {
  test("registered ONLY when standalone: true, keyless, and no explicit CANDLE_MCP_TOOLS filter", async () => {
    // 1. Standalone + keyless -> registered
    const standaloneKeyless = createCandleMcpServer({ CANDLE_API_URL: API_URL }, undefined, { standalone: true })
    const c1 = await connectClient(standaloneKeyless)
    try {
      const names = (await c1.client.listTools()).tools.map((t) => t.name)
      expect(names).toContain("candle_auth_start")
      expect(names).toContain("candle_auth_complete")
    } finally {
      await c1.close()
    }

    // 2. Non-standalone (candle mcp / candle mcp --read-only) + keyless -> NOT registered
    const embeddedKeyless = createCandleMcpServer({ CANDLE_API_URL: API_URL })
    const c2 = await connectClient(embeddedKeyless)
    try {
      const names = (await c2.client.listTools()).tools.map((t) => t.name)
      for (const name of STANDALONE_AUTH_TOOL_NAMES) expect(names).not.toContain(name)
    } finally {
      await c2.close()
    }

    // 3. Standalone + already keyed -> NOT registered
    const standaloneKeyed = createCandleMcpServer(
      { CANDLE_API_URL: API_URL, CANDLE_AGENT_API_KEY: SECRET_API_KEY },
      undefined,
      { standalone: true },
    )
    const c3 = await connectClient(standaloneKeyed)
    try {
      const names = (await c3.client.listTools()).tools.map((t) => t.name)
      for (const name of STANDALONE_AUTH_TOOL_NAMES) expect(names).not.toContain(name)
    } finally {
      await c3.close()
    }

    // 4. Standalone + explicit CANDLE_MCP_TOOLS filter -> NOT registered
    const standaloneFiltered = createCandleMcpServer(
      { CANDLE_API_URL: API_URL, CANDLE_MCP_TOOLS: "candle_get_market" },
      undefined,
      { standalone: true },
    )
    const c4 = await connectClient(standaloneFiltered)
    try {
      const names = (await c4.client.listTools()).tools.map((t) => t.name)
      expect(names).toEqual(["candle_get_market"])
    } finally {
      await c4.close()
    }
  })

  test("candle_auth_start enforces zero params, brand-word-free clientName, single active flow; candle_auth_complete mutates shared cfg in place, removes both tools, and leaks zero secrets", async () => {
    let nowMs = 10_000
    let codeRequests = 0
    let tokenRequests = 0
    let lastCodeBody: Record<string, unknown> | undefined
    const sleeps: number[] = []
    const observedWalletKeyHeaders: string[] = []

    const originalFetch = globalThis.fetch
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.endsWith("/api/v1/agent/device/code")) {
        codeRequests++
        lastCodeBody = JSON.parse(String(init?.body)) as Record<string, unknown>
        return new Response(
          JSON.stringify({
            deviceCode: SECRET_DEVICE_CODE,
            userCode: "MCP1-2345",
            verificationUri: "https://candle.tv/dev/agent/device",
            verificationUriComplete: "https://candle.tv/dev/agent/device?code=MCP1-2345",
            expiresIn: 600,
            interval: 5,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.endsWith("/api/v1/agent/device/token")) {
        tokenRequests++
        if (tokenRequests === 1) {
          return new Response(JSON.stringify({ error: "slow_down" }), { status: 400 })
        }
        return new Response(
          JSON.stringify({
            deviceToken: SECRET_DEVICE_TOKEN,
            tokenPrefix: "dvcmcp01",
            apiKey: {
              key: SECRET_API_KEY,
              keyPrefix: "mcpkey01",
              scopes: ["launch:write", "launch:read", "account:read", "activity:write", "swap:write"],
              embeddedWallet: "allowed",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/api/v1/agent/wallets/embedded")) {
        const headers = new Headers(init?.headers)
        observedWalletKeyHeaders.push(headers.get("x-api-key") ?? "")
        return new Response(
          JSON.stringify({
            success: true,
            account: "McpAcct",
            wallets: { solana: { address: "Sol111", delegated: true }, evm: null },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      if (url.includes("/api/v1/agent/wallets")) {
        const headers = new Headers(init?.headers)
        observedWalletKeyHeaders.push(headers.get("x-api-key") ?? "")
        return new Response(JSON.stringify({ success: true, page: [], isDone: true, continueCursor: null }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ error: "unexpected route", url }), { status: 404 })
    }) as unknown as typeof fetch

    // tools.ts uses late-bound global fetch; swap for this test and restore in finally.
    globalThis.fetch = mockFetch
    const server = createCandleMcpServer({ CANDLE_API_URL: API_URL }, undefined, {
      standalone: true,
      authTools: {
        fetch: mockFetch,
        hostname: "dev-laptop",
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms)
          nowMs += ms
        },
      },
    })
    const { client, close } = await connectClient(server)

    try {
      // Extra parameters on candle_auth_start are rejected by strict zero-arg schema
      const badStart = await client.callTool({
        name: "candle_auth_start",
        arguments: { label: "attacker", perps: true },
      })
      expect(badStart.isError).toBe(true)
      expect(codeRequests).toBe(0)

      // First valid candle_auth_start mints single-consent device code with brand-word-free clientName
      const start1 = await client.callTool({ name: "candle_auth_start", arguments: {} })
      expect(start1.isError).toBeFalsy()
      const start1Text = (start1.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      expect(start1Text).not.toContain(SECRET_DEVICE_CODE)
      expect(start1Text).not.toContain(SECRET_API_KEY)
      expect(start1Text).not.toContain(SECRET_DEVICE_TOKEN)
      expect(JSON.parse(start1Text)).toMatchObject({
        status: "pending",
        userCode: "MCP1-2345",
        verificationUri: "https://candle.tv/dev/agent/device",
      })
      expect(lastCodeBody).toEqual({
        clientName: `agent-mcp/${SERVER_VERSION}@dev-laptop`,
        singleConsent: true,
      })
      expect(codeRequests).toBe(1)

      // Second candle_auth_start while unexpired reuses the active pending flow (single pending flow)
      const start2 = await client.callTool({ name: "candle_auth_start", arguments: {} })
      expect(codeRequests).toBe(1)
      expect(JSON.parse((start2.content as Array<{ type: string; text: string }>)[0]?.text ?? "")).toMatchObject({
        status: "pending",
        userCode: "MCP1-2345",
      })

      // First candle_auth_complete with timeoutSeconds: 5 hits slow_down (bumps interval to 10s), returns pending
      const comp1 = await client.callTool({ name: "candle_auth_complete", arguments: { timeoutSeconds: 5 } })
      expect(comp1.isError).toBeFalsy()
      const comp1Text = (comp1.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      expect(comp1Text).not.toContain(SECRET_DEVICE_CODE)
      expect(JSON.parse(comp1Text)).toMatchObject({
        status: "pending",
        userCode: "MCP1-2345",
        verificationUri: "https://candle.tv/dev/agent/device",
      })
      expect(tokenRequests).toBe(1)

      // Second candle_auth_complete (timeoutSeconds clamped from 999 -> 30) waits 10s slow_down, approves!
      const comp2 = await client.callTool({ name: "candle_auth_complete", arguments: { timeoutSeconds: 999 } })
      expect(comp2.isError).toBeFalsy()
      const comp2Text = (comp2.content as Array<{ type: string; text: string }>)[0]?.text ?? ""
      expect(comp2Text).not.toContain(SECRET_API_KEY)
      expect(comp2Text).not.toContain(SECRET_DEVICE_TOKEN)
      expect(comp2Text).not.toContain(SECRET_DEVICE_CODE)
      expect(JSON.parse(comp2Text)).toEqual({
        status: "connected",
        keyPrefix: "mcpkey01",
        scopes: ["launch:write", "launch:read", "account:read", "activity:write", "swap:write"],
        embeddedWallet: "allowed",
        persistenceNote:
          "Active for this MCP session. For persistent keychain auth across restarts, use `candle auth login` + `candle mcp` or hosted MCP at https://mcp.candle.tv/mcp/account.",
      })
      expect(sleeps).toEqual([10_000])

      // Both auth tools are removed immediately after connect
      const toolsAfter = (await client.listTools()).tools.map((t) => t.name)
      expect(toolsAfter).not.toContain("candle_auth_start")
      expect(toolsAfter).not.toContain("candle_auth_complete")

      // Keyed tools immediately use the in-place mutated cfg.apiKey
      const walletsResult = await client.callTool({ name: "candle_get_wallets", arguments: {} })
      expect(walletsResult.isError).toBeFalsy()
      expect(observedWalletKeyHeaders.length).toBeGreaterThan(0)
      expect(observedWalletKeyHeaders.every((k) => k === SECRET_API_KEY)).toBe(true)
    } finally {
      await close()
      globalThis.fetch = originalFetch
    }
  })

  test("runStdioServer registers auth tools ONLY when standalone: true, never on candle mcp / --read-only", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const running = runStdioServer({ CANDLE_API_URL: API_URL }, serverTransport, { standalone: true })
    const client = new Client({ name: "stdio-test-client", version: "0.0.1" })
    await client.connect(clientTransport)
    const names = (await client.listTools()).tools.map((t) => t.name)
    expect(names).toContain("candle_auth_start")
    expect(names).toContain("candle_auth_complete")
    await client.close()
    await running

    // Default (candle mcp --read-only) never passes standalone: true and never registers auth tools.
    const [roClientTransport, roServerTransport] = InMemoryTransport.createLinkedPair()
    const roRunning = runStdioServer(
      { CANDLE_API_URL: API_URL, CANDLE_MCP_TOOLS: "candle_get_market,candle_get_feed" },
      roServerTransport,
    )
    const roClient = new Client({ name: "stdio-ro-client", version: "0.0.1" })
    await roClient.connect(roClientTransport)
    const roNames = (await roClient.listTools()).tools.map((t) => t.name)
    expect(roNames).not.toContain("candle_auth_start")
    expect(roNames).not.toContain("candle_auth_complete")
    await roClient.close()
    await roRunning
  })
})
