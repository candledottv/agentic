import { expect, test } from "bun:test"
import {
  AGENT_WALLET_NEEDS_CLI,
  AGENT_WALLET_TOOLS,
  type AgentWalletCall,
  type AgentWalletOptions,
} from "./agent-wallets"
import { registerToolSubset } from "./tools"

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>
type Registered = { config: { inputSchema: Record<string, unknown>; description: string }; handler: Handler }

function register(agentWallets?: AgentWalletOptions) {
  const tools = new Map<string, Registered>()
  const requests: string[] = []
  registerToolSubset(
    {
      registerTool(name: string, config: Registered["config"], handler: Handler) {
        tools.set(name, { config, handler })
      },
    } as unknown as Parameters<typeof registerToolSubset>[0],
    {
      tools: AGENT_WALLET_TOOLS,
      getConfig: () => ({ apiUrl: "https://api.test", apiKey: "cndl_live_key" }),
      fetch: async (url) => {
        requests.push(url)
        return Response.json({ success: true })
      },
      ...(agentWallets ? { agentWallets } : {}),
    },
  )
  return { tools, requests, tool: (name: string) => tools.get(name) as Registered }
}

const MINT = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"
const POOL = "GhaxKRBqxV1ZDKQQ4ZVgb9P2tKzHqmRrTV1Yb7d6Ug9Q"
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const POSITION = "2smeu2LkAy7CjBPmohNreUWrB9J49Q5EyFrCgaktMMLj"

/** The registered fields: a raw shape, or the object a launch tool registers. */
const fields = (registered: Registered) =>
  ((registered.config.inputSchema as { shape?: Record<string, unknown> }).shape ??
    registered.config.inputSchema) as Record<string, unknown>

const CALLS: Record<(typeof AGENT_WALLET_TOOLS)[number], Record<string, unknown>> = {
  candle_trade: { mint: MINT, side: "buy", amount: "1", wallet: "tee" },
  candle_swap: { from: "SOL", to: "ETH", amount: "1", wallet: "tee", toWallet: "hood-tee" },
  candle_launch_token: {
    name: "Token",
    symbol: "TOK",
    imageUrl: "https://example.test/i.png",
    clientLaunchId: "launch-1",
    wallet: "tee",
  },
  candle_lp_add: {
    pool: POOL,
    token: USDC_MINT,
    amountRaw: "1000000",
    wallet: "tee",
  },
  candle_lp_remove: { position: POSITION, wallet: "tee" },
  candle_lp_claim: { position: POSITION, wallet: "tee" },
}

test("the hosted registration offers no wallet and no agent-wallet text", () => {
  const { tool } = register()
  for (const name of AGENT_WALLET_TOOLS) {
    expect(fields(tool(name))).not.toHaveProperty("wallet")
    expect(tool(name).config.description).not.toContain("Agent wallets:")
  }
  expect(fields(tool("candle_swap"))).not.toHaveProperty("toWallet")
})

test("standalone, a named agent wallet answers how to start candle mcp and sends nothing", async () => {
  const { tool, requests } = register({})
  for (const name of AGENT_WALLET_TOOLS) {
    expect(fields(tool(name))).toHaveProperty("wallet")
    const result = await tool(name).handler(CALLS[name])
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
      ok: false,
      code: "AGENT_WALLET_NEEDS_CLI",
      message: AGENT_WALLET_NEEDS_CLI,
    })
  }
  expect(requests).toEqual([])
})

test("under candle mcp each tool hands its checked arguments to the runner and relays its JSON", async () => {
  const calls: AgentWalletCall[] = []
  const { tool, requests } = register({
    runner: async (call) => {
      calls.push(call)
      return { exitCode: call.tool === "candle_swap" ? 3 : 0, output: `note\n{"clientTradeId":"${call.tool}"}\n` }
    },
  })
  for (const name of AGENT_WALLET_TOOLS) {
    const result = await tool(name).handler(CALLS[name])
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({ clientTradeId: name })
    expect(result.isError === true).toBe(name === "candle_swap")
  }
  expect(calls.map((call) => call.tool)).toEqual([...AGENT_WALLET_TOOLS])
  for (const call of calls) expect(call.args).toMatchObject(CALLS[call.tool])
  expect(requests).toEqual([])
})

test("no wallet, embedded or main keeps the embedded path, and toWallet alone is refused", async () => {
  let ran = 0
  const { tool, requests } = register({
    runner: async () => {
      ran += 1
      return { exitCode: 0, output: "{}" }
    },
  })
  for (const wallet of [undefined, "embedded", "main"]) {
    const { wallet: _named, ...rest } = CALLS.candle_trade
    await tool("candle_trade").handler(wallet ? { ...rest, wallet } : rest)
  }
  expect(ran).toBe(0)
  expect(requests.length).toBeGreaterThan(0)
  const before = requests.length
  const refused = await tool("candle_swap").handler({ from: "SOL", to: "ETH", amount: "1", toWallet: "hood-tee" })
  expect(refused.isError).toBe(true)
  expect(JSON.parse(refused.content[0]?.text ?? "").code).toBe("VALIDATION_FAILED")
  expect(requests).toHaveLength(before)
})

test("a runner that prints no JSON is an error that says to read the operation before retrying", async () => {
  const { tool } = register({ runner: async () => ({ exitCode: 1, output: "" }) })
  const result = await tool("candle_lp_claim").handler(CALLS.candle_lp_claim)
  expect(result.isError).toBe(true)
  expect(JSON.parse(result.content[0]?.text ?? "").message).toContain("same id")
})
