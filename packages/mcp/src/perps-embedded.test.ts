import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { CANDLE_HYPERLIQUID_BUILDER_ADDRESS, HYPERLIQUID_EXCHANGE_URLS } from "./hyperliquid"
import type { FetchLike } from "./orchestrate"
import { executePerps, executePerpsDeposit } from "./perps"
import { registerToolSubset, type ToolName } from "./tools"

const cfg = { apiUrl: "https://api.test", apiKey: "cndl_live_perps" }
const EMBEDDED_EVM = "0x14791697260e4c9a71f18484c9f997b308e59325"

const HOSTED_PERPS_TOOLS = [
  "candle_perps_setup",
  "candle_perps_open",
  "candle_perps_close",
  "candle_perps_cancel",
  "candle_perps_modify",
  "candle_perps_leverage",
  "candle_perps_margin",
  "candle_perps_tpsl",
  "candle_perps_schedule_cancel",
  "candle_perps_flatten",
  "candle_perps_orders",
  "candle_perps_positions",
  "candle_perps_deposit",
] as const satisfies readonly ToolName[]

describe("embeddedPerpsOnly mode", () => {
  test("omits wallet/perpsWallet from schemas and rejects non-embedded wallet arguments over MCP", async () => {
    const requests: string[] = []
    const server = new McpServer({ name: "test-perps-hosted", version: "0.0.1" })
    registerToolSubset(server, {
      tools: HOSTED_PERPS_TOOLS,
      embeddedPerpsOnly: true,
      getConfig: () => cfg,
      fetch: async (url) => {
        requests.push(url)
        if (url === "https://api.test/api/v1/agent/wallets/embedded") {
          return Response.json({ success: true, wallets: { evm: { address: EMBEDDED_EVM } } })
        }
        if (url.startsWith("https://api.test/api/v1/agent/perps/orders")) {
          return Response.json({ success: true, walletId: "embedded", orders: [] })
        }
        if (url === "https://api.test/api/v1/agent/perps/deposit") {
          return Response.json({ success: true, status: "submitted", walletId: "embedded" })
        }
        return Response.json({ success: true })
      },
    })

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "test-client", version: "1.0.0" })
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const listed = (await client.listTools()).tools
      expect(listed.map((t) => t.name).sort()).toEqual([...HOSTED_PERPS_TOOLS].sort())

      for (const tool of listed) {
        const schema = tool.inputSchema as { properties?: Record<string, unknown>; additionalProperties?: unknown }
        const props = Object.keys(schema.properties ?? {})
        expect(props).not.toContain("wallet")
        expect(props).not.toContain("perpsWallet")
        expect(props).not.toContain("walletId")
        expect(props).not.toContain("payerWalletId")
        expect(props).not.toContain("destinationWalletId")
        expect(schema.additionalProperties).toBe(false)
      }

      // Non-embedded wallet overrides are strictly refused before any fetch.
      for (const call of [
        { name: "candle_perps_orders", arguments: { wallet: "tee-1" } },
        { name: "candle_perps_open", arguments: { coin: "BTC", side: "long", size: "0.01", walletId: "tee-1" } },
        { name: "candle_perps_deposit", arguments: { asset: "USDC", amount: "20", wallet: "sol-tee" } },
        { name: "candle_perps_deposit", arguments: { asset: "USDC", amount: "20", perpsWallet: "evm-tee" } },
        { name: "candle_perps_deposit", arguments: { asset: "USDC", amount: "20", payerWalletId: "sol-tee" } },
        { name: "candle_perps_deposit", arguments: { asset: "USDC", amount: "20", destinationWalletId: "evm-tee" } },
      ]) {
        const res = await client.callTool(call)
        expect(res.isError).toBe(true)
      }
      expect(requests).toHaveLength(0)

      // Valid embedded orders read resolves embedded wallet (never /wallets/trading) and queries walletId=embedded.
      const ordersRes = await client.callTool({ name: "candle_perps_orders", arguments: {} })
      expect(ordersRes.isError).toBeFalsy()
      expect(requests).toEqual([
        "https://api.test/api/v1/agent/wallets/embedded",
        "https://api.test/api/v1/agent/perps/orders?walletId=embedded",
      ])
    } finally {
      await client.close()
      await server.close()
    }
  })

  test("executePerpsDeposit runs embedded deposit in one shot with no PEM signer and rejects non-embedded wallets", async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    const doFetch: FetchLike = async (url, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
      calls.push({ url, body })
      return Response.json({ success: true, status: "submitted", walletId: "embedded" })
    }

    for (const badArgs of [
      { asset: "USDC", amount: "20", wallet: "sol-tee" },
      { asset: "USDC", amount: "20", walletId: "sol-tee" },
      { asset: "USDC", amount: "20", payerWalletId: "sol-tee" },
      { asset: "USDC", amount: "20", destinationWalletId: "evm-tee" },
      { asset: "USDC", amount: "20", perpsWallet: "evm-tee" },
    ]) {
      const refused = await executePerpsDeposit(badArgs, cfg, {}, doFetch, { embeddedPerpsOnly: true })
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain("VALIDATION_FAILED")
    }
    expect(calls).toHaveLength(0)

    // No CANDLE_KEY_SIGNER_PEM_FILE in env; embeddedPerpsOnly forces walletId: "embedded" in one shot.
    const live = await executePerpsDeposit(
      { asset: "USDC", amount: "25", clientDepositId: "dep-emb-1" },
      cfg,
      {},
      doFetch,
      { embeddedPerpsOnly: true },
    )
    expect(live.isError).toBeUndefined()
    expect(calls).toEqual([
      {
        url: "https://api.test/api/v1/agent/perps/deposit",
        body: {
          clientDepositId: "dep-emb-1",
          walletId: "embedded",
          asset: "USDC",
          amountRaw: "25000000",
        },
      },
    ])

    const dry = await executePerpsDeposit(
      { asset: "ETH", amount: "0.1", clientDepositId: "dep-emb-2", submit: false },
      cfg,
      {},
      doFetch,
      { embeddedPerpsOnly: true },
    )
    expect(dry.isError).toBeUndefined()
    expect(calls[1]?.body).toEqual({
      clientDepositId: "dep-emb-2",
      walletId: "embedded",
      asset: "ETH",
      amountRaw: "100000000000000000",
      preview: true,
    })
  })

  test("executePerps setup forces walletId=embedded, skips PEM check, and never calls /wallets/trading", async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = []
    const doFetch: FetchLike = async (url, init) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
      calls.push({ url, body })
      if (url === "https://api.test/api/v1/agent/wallets/embedded") {
        return Response.json({
          success: true,
          embeddedWalletPermission: "allowed",
          wallets: { evm: { address: EMBEDDED_EVM } },
        })
      }
      if (url === HYPERLIQUID_EXCHANGE_URLS.mainnet.replace("/exchange", "/info")) {
        return Response.json("unifiedAccount")
      }
      if (url === "https://api.test/api/v1/agent/perps/setup") {
        return Response.json({
          success: true,
          ready: true,
          network: "mainnet",
          walletId: "embedded",
          address: EMBEDDED_EVM,
          mode: "unifiedAccount",
          builder: CANDLE_HYPERLIQUID_BUILDER_ADDRESS,
          approvedFeeTenthsBps: 100,
          preview: {},
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }

    // Rejects non-embedded wallet overrides directly.
    for (const badArgs of [{ wallet: "tee-1" }, { walletId: "tee-1" }, { payerWalletId: "tee-1" }]) {
      const refused = await executePerps("candle_perps_setup", badArgs, cfg, {}, doFetch, { embeddedPerpsOnly: true })
      expect(refused.isError).toBe(true)
      expect(refused.text).toContain("VALIDATION_FAILED")
    }
    expect(calls).toHaveLength(0)

    // Succeeds with empty env (no PEM signer) and forces walletId: "embedded".
    const res = await executePerps("candle_perps_setup", {}, cfg, {}, doFetch, { embeddedPerpsOnly: true })
    expect(res.isError).toBeUndefined()
    expect(calls.some((c) => c.url.includes("/wallets/trading"))).toBe(false)
    expect(calls.find((c) => c.url.endsWith("/perps/setup"))?.body).toEqual({ walletId: "embedded" })
  })
})
