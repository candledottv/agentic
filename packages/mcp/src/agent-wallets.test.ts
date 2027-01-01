import { expect, test } from "bun:test"
import {
  AGENT_WALLET_NEEDS_CLI,
  AGENT_WALLET_PERPS_TOOLS,
  AGENT_WALLET_SWAP_REREAD,
  AGENT_WALLET_TOOLS,
  type AgentWalletCall,
  type AgentWalletOptions,
} from "./agent-wallets"
import {
  AGENT_WALLET_OPERATION_NOTE,
  AGENT_WALLET_RECEIPT_NOTE,
  operationNotFoundNext,
  registerToolSubset,
  SWAP_RECEIPT_DESCRIPTION,
} from "./tools"

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>
type Registered = { config: { inputSchema: Record<string, unknown>; description: string }; handler: Handler }

type ToolNames = Parameters<typeof registerToolSubset>[1]["tools"]

function register(agentWallets?: AgentWalletOptions, names: ToolNames = AGENT_WALLET_TOOLS, client = "test-client") {
  const tools = new Map<string, Registered>()
  const requests: string[] = []
  registerToolSubset(
    {
      registerTool(name: string, config: Registered["config"], handler: Handler) {
        tools.set(name, { config, handler })
      },
      server: { getClientVersion: () => ({ name: client, version: "1" }) },
    } as unknown as Parameters<typeof registerToolSubset>[0],
    {
      tools: names,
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
  expect(fields(tool("candle_swap"))).not.toHaveProperty("percent")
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
  for (const call of calls) expect(call.args).toMatchObject(CALLS[call.tool as keyof typeof CALLS])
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
  for (const wallet of [undefined, "embedded"]) {
    const sized = await tool("candle_swap").handler({
      from: "SOL",
      to: "USDC",
      percent: 50,
      ...(wallet ? { wallet } : {}),
    })
    expect([sized.isError, JSON.parse(sized.content[0]?.text ?? "")]).toEqual([
      true,
      {
        ok: false,
        code: "VALIDATION_FAILED",
        message: "percent sizes a swap from an agent wallet's balance; the embedded wallets take amount or amountRaw.",
      },
    ])
  }
  expect(ran).toBe(0)
  expect(requests).toHaveLength(before)
})

const CLOID = `0x${"a".repeat(32)}`
const PERPS_CALLS: Record<(typeof AGENT_WALLET_PERPS_TOOLS)[number], Record<string, unknown>> = {
  candle_perps_open: { coin: "BTC", side: "long", size: "0.001", wallet: "tee" },
  candle_perps_close: { coin: "BTC", pct: "50", wallet: "tee" },
  candle_perps_cancel: { cloid: CLOID, wallet: "tee" },
  candle_perps_modify: { cloid: CLOID, price: "90000", wallet: "tee" },
  candle_perps_leverage: { coin: "BTC", leverage: 3, wallet: "tee" },
  candle_perps_margin: { coin: "BTC", amount: "5", wallet: "tee" },
  candle_perps_tpsl: { coin: "BTC", stopLoss: "90000", wallet: "tee" },
  candle_perps_schedule_cancel: { seconds: 60, wallet: "tee" },
  candle_perps_flatten: { wallet: "tee" },
  candle_perps_spot_order: { pair: "HYPE/USDC", side: "buy", size: "1", wallet: "tee" },
  candle_perps_spot_cancel: { cloid: CLOID, wallet: "tee" },
  candle_perps_trailing_stop: { coin: "BTC", trailPct: "1.5", wallet: "tee" },
}

test("3b: under candle mcp a perps write naming a TEE wallet runs on the runner; omitted or embedded does not", async () => {
  const calls: AgentWalletCall[] = []
  const { tool, requests } = register(
    {
      runner: async (call) => {
        calls.push(call)
        return { exitCode: 0, output: `{"ok":true,"tool":"${call.tool}"}\n` }
      },
    },
    AGENT_WALLET_PERPS_TOOLS,
  )
  for (const name of AGENT_WALLET_PERPS_TOOLS) {
    expect(tool(name).config.description).toContain("this machine's keychain")
    const result = await tool(name).handler(PERPS_CALLS[name])
    expect([result.isError === true, JSON.parse(result.content[0]?.text ?? "")]).toEqual([
      false,
      { ok: true, tool: name },
    ])
  }
  // A flatten reaches the runner with its scope resolved: all, for a client other than candle-harness.
  expect(calls.map((call) => [call.tool, call.args])).toEqual(
    AGENT_WALLET_PERPS_TOOLS.map((name) => [
      name,
      name === "candle_perps_flatten" ? { ...PERPS_CALLS[name], scope: "all" } : PERPS_CALLS[name],
    ]),
  )
  expect(requests).toEqual([])
  for (const name of AGENT_WALLET_PERPS_TOOLS)
    for (const wallet of [undefined, "embedded"]) {
      const { wallet: _named, ...rest } = PERPS_CALLS[name]
      await tool(name).handler(wallet ? { ...rest, wallet } : rest)
    }
  expect(calls).toHaveLength(AGENT_WALLET_PERPS_TOOLS.length)
})

test("flatten's scope by client: candle-harness with none is main-perps, its scope all is all, any other client with none is all", async () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["candle-harness", {}, "main-perps"],
    ["candle-harness", { scope: "all" }, "all"],
    ["candle-harness", { scope: "main-perps" }, "main-perps"],
    ["claude-code", {}, "all"],
    ["claude-code", { scope: "main-perps" }, "main-perps"],
  ]
  for (const [client, scope, resolved] of cases) {
    const calls: AgentWalletCall[] = []
    const runner = async (call: AgentWalletCall) => {
      calls.push(call)
      return { exitCode: 0, output: "{}\n" }
    }
    const { tool } = register({ runner }, AGENT_WALLET_PERPS_TOOLS, client)
    await tool("candle_perps_flatten").handler({ wallet: "tee", ...scope })
    expect([client, scope, calls.map((call) => call.args.scope)]).toEqual([client, scope, [resolved]])
  }
})

test("3b: with no runner a perps write naming a TEE wallet keeps its own path and text", async () => {
  for (const agentWallets of [undefined, {}]) {
    const { tool } = register(agentWallets, AGENT_WALLET_PERPS_TOOLS)
    for (const name of AGENT_WALLET_PERPS_TOOLS) {
      expect(tool(name).config.description).not.toContain("this machine's keychain")
      const answer = JSON.parse((await tool(name).handler(PERPS_CALLS[name])).content[0]?.text ?? "")
      expect(answer.code).not.toBe("AGENT_WALLET_NEEDS_CLI")
    }
  }
})

/** The perps tools over one EVM TEE wallet, `cm-hood`, and no embedded wallet; `requests` are the paths asked. */
function registerPerps(agentWallets: AgentWalletOptions | undefined, env: Record<string, string> = {}) {
  const tools = new Map<string, Registered>()
  const requests: string[] = []
  registerToolSubset(
    {
      registerTool(name: string, config: Registered["config"], handler: Handler) {
        tools.set(name, { config, handler })
      },
    } as unknown as Parameters<typeof registerToolSubset>[0],
    {
      tools: [...AGENT_WALLET_PERPS_TOOLS, "candle_perps_setup"],
      getConfig: () => ({ apiUrl: "https://api.test", apiKey: "cndl_live_key" }),
      env,
      fetch: async (url) => {
        const path = new URL(url).pathname
        requests.push(path)
        if (path === "/api/v1/agent/wallets/trading")
          return Response.json({
            scopes: ["perps:write"],
            privyAppId: "app",
            page: [{ id: "w1", label: "cm-hood", address: `0x${"b".repeat(40)}`, chain: "evm", privyWalletId: "p1" }],
          })
        return Response.json({ success: false, error: { code: "NOT_FOUND", message: "none" } }, { status: 404 })
      },
      ...(agentWallets ? { agentWallets } : {}),
    },
  )
  return { requests, tool: (name: string) => tools.get(name) as Registered }
}

const answerOf = async (registered: Registered, args: Record<string, unknown>) =>
  JSON.parse((await registered.handler(args)).content[0]?.text ?? "")

const refused = (message: string) => ({ success: false, error: { code: "SIGNER_UNAVAILABLE", message } })

const PEM_UNSET =
  "Set CANDLE_KEY_SIGNER_PEM_FILE to the key signer PEM (candle tee signer new --out <pem>) to sign perps actions."

test("3b: with CANDLE_KEY_SIGNER_PEM_FILE set, a perps write naming a TEE wallet keeps this server's path and text", async () => {
  const calls: AgentWalletCall[] = []
  const runner = async (call: AgentWalletCall) => {
    calls.push(call)
    return { exitCode: 0, output: "{}\n" }
  }
  const { tool, requests } = registerPerps({ runner }, { CANDLE_KEY_SIGNER_PEM_FILE: "/nonexistent/signer.pem" })
  const unset = registerPerps(undefined, { CANDLE_KEY_SIGNER_PEM_FILE: "/nonexistent/signer.pem" })
  for (const name of AGENT_WALLET_PERPS_TOOLS) {
    expect(tool(name).config.description).toBe(unset.tool(name).config.description)
    expect(await answerOf(tool(name), { ...PERPS_CALLS[name], wallet: "cm-hood" })).toEqual(
      refused("CANDLE_KEY_SIGNER_PEM_FILE does not hold a readable private key PEM."),
    )
  }
  expect(calls).toEqual([])
  expect(requests).toContain("/api/v1/agent/wallets/trading")
  // Blank is unset: the keychain signs, as with no PEM at all.
  const blank = registerPerps({ runner }, { CANDLE_KEY_SIGNER_PEM_FILE: "  " })
  await blank.tool("candle_perps_flatten").handler(PERPS_CALLS.candle_perps_flatten)
  expect(calls.map((call) => call.tool)).toEqual(["candle_perps_flatten"])
})

test("3b: under candle mcp, a TEE wallet chosen with none named is refused with naming it as the next step", async () => {
  const runner = async () => ({ exitCode: 0, output: "{}\n" })
  const keychain = registerPerps({ runner })
  const standalone = registerPerps({})
  for (const name of AGENT_WALLET_PERPS_TOOLS) {
    const { wallet: _named, ...omitted } = PERPS_CALLS[name]
    expect(await answerOf(keychain.tool(name), omitted)).toEqual(
      refused(
        `Name this wallet in wallet ("cm-hood") and candle mcp signs it with this machine's keychain. Nothing was signed.`,
      ),
    )
    expect(await answerOf(standalone.tool(name), omitted)).toEqual(refused(PEM_UNSET))
  }
  // A perps write the runner does not take keeps the PEM's text under candle mcp too.
  expect(await answerOf(keychain.tool("candle_perps_setup"), {})).toEqual(refused(PEM_UNSET))
})

test("a runner that prints no JSON is an error that says to read the operation before retrying", async () => {
  const { tool } = register({ runner: async () => ({ exitCode: 1, output: "" }) })
  const result = await tool("candle_lp_claim").handler(CALLS.candle_lp_claim)
  expect(result.isError).toBe(true)
  expect(JSON.parse(result.content[0]?.text ?? "").message).toContain("same id")
})

/** The two swap reads, registered as the hosted server (no agentWallets) or standalone ({}) does. */
function registerSwapReads(agentWallets?: AgentWalletOptions) {
  const tools = new Map<string, Registered>()
  const requests: string[] = []
  const notFound = { success: false, error: { code: "JOB_NOT_FOUND", message: "No swap with this clientSwapId" } }
  registerToolSubset(
    {
      registerTool(name: string, config: Registered["config"], handler: Handler) {
        tools.set(name, { config, handler })
      },
    } as unknown as Parameters<typeof registerToolSubset>[0],
    {
      tools: ["candle_swap", "candle_get_operation", "candle_get_swap_receipt"],
      getConfig: () => ({ apiUrl: "https://api.test", apiKey: "cndl_live_key" }),
      fetch: async (url) => {
        requests.push(new URL(url).pathname)
        return Response.json(notFound, { status: 404 })
      },
      ...(agentWallets ? { agentWallets } : {}),
    },
  )
  return { requests, notFound, tool: (name: string) => tools.get(name) as Registered }
}

test("1.1, invariant 3: with no reader the swap reads, their answers and the hosted text stay as they were", async () => {
  for (const agentWallets of [undefined, {}]) {
    const { tool, requests, notFound } = registerSwapReads(agentWallets)
    if (!agentWallets) {
      expect(tool("candle_get_swap_receipt").config.description).toBe(SWAP_RECEIPT_DESCRIPTION)
      expect(tool("candle_get_operation").config.description).not.toContain(AGENT_WALLET_OPERATION_NOTE)
      expect(tool("candle_swap").config.description).not.toContain(AGENT_WALLET_SWAP_REREAD)
    } else {
      expect(tool("candle_get_swap_receipt").config.description).toBe(
        SWAP_RECEIPT_DESCRIPTION + AGENT_WALLET_RECEIPT_NOTE,
      )
      expect(tool("candle_get_operation").config.description).toEndWith(AGENT_WALLET_OPERATION_NOTE)
      expect(tool("candle_swap").config.description).toContain(AGENT_WALLET_SWAP_REREAD)
    }
    const expected = { ...notFound, outcome: "unknown", next: operationNotFoundNext("x-1", "swap") }
    const operation = await tool("candle_get_operation").handler({ clientId: "x-1", kind: "swap" })
    expect([operation.isError, JSON.parse(operation.content[0]?.text ?? "")]).toEqual([true, expected])
    const receipt = await tool("candle_get_swap_receipt").handler({ clientSwapId: "x-1" })
    expect([receipt.isError, JSON.parse(receipt.content[0]?.text ?? "")]).toEqual([true, expected])
    expect(requests).toEqual(["/api/v1/agent/swap/by-client-id/x-1", "/api/v1/agent/swap/by-client-id/x-1"])
  }
})
