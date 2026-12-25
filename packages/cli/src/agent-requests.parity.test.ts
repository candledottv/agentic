/**
 * Surface roles 2.2: for the same input, the CLI's own commands, the SDK and the local MCP tools send
 * the same method, path and body bytes for an agent's LP, transfers, account clean-up, limit orders,
 * lab cancel and token reads. One fake serves all three; each case runs every surface that offers the action
 * and compares what reached the wire, so a builder that drifts on any surface fails here.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeCloseEmpty } from "../../mcp/src/close-empty-tool"
import { executeLabTool } from "../../mcp/src/lab-tools"
import { executeOrderTool, type OrderToolName } from "../../mcp/src/limit-orders"
import { executeLpTool, type LpToolName } from "../../mcp/src/lp-tools"
import { buildRequest, executeTransfer } from "../../mcp/src/tools"
import type { CopycatsInput } from "../../sdk/src/agent-requests"
import { CandleClient } from "../../sdk/src/client"
import { run } from "./index"
import { createTestDeps } from "./test-support"

const KEY = "cndl_live_paritykey"
const API = "https://api.parity.test"
const DATA = "https://data.candle.tv"
const EMBEDDED = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"
const POOL = "GhaxKRBqxV1ZDKQQ4ZVgb9P2tKzHqmRrTV1Yb7d6Ug9Q"
const POSITION = "2smeu2LkAy7CjBPmohNreUWrB9J49Q5EyFrCgaktMMLj"
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCaBNe2KwfDyz6sRvq6"
const TO = "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL"
const HOOD_EMBEDDED = "0x2222222222222222222222222222222222222222"
const HOOD_TO = "0x1111111111111111111111111111111111111111"
const ACCOUNTS = ["4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T", "8HoQnePLqPj4M7PUDzfw8e3Ymdwgc7NLGnaTUapubyvu"]

const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

interface Sent {
  method: string
  path: string
  body: string | undefined
}

function server() {
  const sent: Sent[] = []
  const answer = (url: URL, method: string, body: string | undefined): Response => {
    const path = url.pathname
    const ok = (value: unknown) => Response.json(value)
    if (url.origin === DATA) return ok({ job_id: 42, cancelled: true })
    if (path === "/api/v1/agent/wallets/trading")
      return ok({
        scopes: ["account:read", "swap:write", "lp:write", "transfer:write"],
        privyAppId: "app",
        page: [],
        isDone: true,
      })
    if (path === "/api/v1/agent/wallets/embedded")
      return ok({
        success: true,
        wallets: { solana: { address: EMBEDDED }, evm: { address: HOOD_EMBEDDED } },
        embeddedWalletPermission: "allowed",
      })
    if (path.startsWith("/api/v1/agent/lp/pools/")) return ok({ success: true, page: 2, pages: 3, pools: [] })
    if (path === "/api/v1/agent/lp/positions") return ok({ success: true, wallet: "embedded", positions: [] })
    if (/^\/api\/v1\/agent\/lp\/(add|remove|claim)$/.test(path))
      return ok({ success: true, wallet: "embedded", signature: "sig", action: path.split("/")[5], replay: false })
    if (path.startsWith("/api/v1/agent/lp/operations/"))
      return ok({ success: true, clientTradeId: "e-1", wallet: "embedded", state: "confirmed", signature: "sig" })
    if (path === "/api/v1/agent/transfer" && method === "POST")
      return ok({ success: true, status: "sent", signature: "sig", amountRaw: "500000000" })
    if (path.startsWith("/api/v1/agent/transfer/"))
      return ok({ success: true, transfer: { clientTransferId: "t-1", state: "sent" } })
    if (path.startsWith("/api/v1/agent/wallets/embedded/close-empty/jobs/"))
      return Response.json(
        { success: false, error: { code: "JOB_NOT_FOUND", message: "No close under this id." } },
        { status: 404 },
      )
    if (path === "/api/v1/agent/wallets/embedded/close-empty/preview")
      return ok({
        success: true,
        wallet: EMBEDDED,
        accounts: ACCOUNTS.map((account) => ({ account, mint: USDC, tokenProgram: "spl-token", lamports: "2039280" })),
        accountCount: 2,
        totalSol: "0.00407856",
        totalLamports: "4078560",
        transactions: 1,
        estimatedFeeLamports: "5000",
        netSol: "0.00407356",
        skipped: [],
      })
    if (path === "/api/v1/agent/wallets/embedded/close-empty")
      return ok({ success: true, closed: ACCOUNTS, signatures: ["sig"], remaining: 0, failed: [], skipped: [] })
    if (path.startsWith("/api/v1/trade/agent/orders"))
      return ok({
        success: true,
        order: { clientOrderId: "o-1" },
        orders: [],
        clientOrderId: "o-1",
        clientTradeId: "t-1",
        // The API's hideEcho: a hidden place is answered with `hide: true`.
        ...(body !== undefined && JSON.parse(body).hide === true ? { hide: true } : {}),
      })
    if (path.endsWith("/forensics")) return ok({ success: true, forensics: { summary: "unknown" } })
    if (path === "/api/v1/markets/vamp-candidates") return ok({ success: true, candidates: [] })
    if (path.endsWith("/candles")) return ok({ success: true, chain: "solana", mint: MINT, candles: [] })
    return Response.json({ success: false, error: { code: "NOT_FOUND", message: path } }, { status: 404 })
  }
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? "GET"
    sent.push({
      method,
      path: `${url.origin === DATA ? "data:" : ""}${url.pathname}${url.search}`,
      body: init?.body as string,
    })
    return answer(url, method, init?.body as string | undefined)
  }) as typeof globalThis.fetch
  return { sent, fetch }
}

/** The requests one surface sent whose path matches, in order: what the comparison is about. */
const matching = (sent: Sent[], pattern: RegExp) =>
  sent.filter((request) => pattern.test(request.path)).map(({ method, path, body }) => ({ method, path, body }))

async function cli(args: string[]): Promise<{ code: number; sent: Sent[] }> {
  const dir = await mkdtemp(join(tmpdir(), "candle-parity-"))
  folders.push(dir)
  const s = server()
  const deps = createTestDeps({
    fetch: s.fetch,
    env: {
      CANDLE_CONFIG_DIR: dir,
      CANDLE_API_KEY: KEY,
      CANDLE_API_URL: API,
      CANDLE_SOLANA_RPC_URL: "http://localhost/rpc",
    },
  })
  const code = await run(args, deps)
  return { code, sent: s.sent }
}

async function sdk(action: (client: CandleClient) => Promise<unknown>): Promise<Sent[]> {
  const s = server()
  await action(new CandleClient({ apiKey: KEY, apiUrl: API, fetch: s.fetch }))
  return s.sent
}

async function mcp(
  action: (cfg: { apiUrl: string; apiKey: string }, fetch: typeof globalThis.fetch) => Promise<unknown>,
) {
  const s = server()
  await action({ apiUrl: API, apiKey: KEY }, s.fetch)
  return s.sent
}

const lpTool = (name: LpToolName, args: Record<string, unknown>) =>
  mcp((cfg, fetch) => executeLpTool(name, args, cfg, fetch as never))

const orderTool = (name: OrderToolName, args: Record<string, unknown>) =>
  mcp((cfg, fetch) => executeOrderTool(name, args, cfg, fetch as never))

/** A token read MCP builds as one request: sent through the same fake. */
const mcpRead = (name: Parameters<typeof buildRequest>[0], args: Record<string, unknown>) =>
  mcp(async (cfg, fetch) => {
    const built = buildRequest(name, args, cfg)
    await fetch(built.url, built.init)
  })

describe("LP: CLI, SDK and MCP send the same requests", () => {
  const LP = /^\/api\/v1\/agent\/lp\//

  test("pools, the first page by default and a named page", async () => {
    for (const page of [undefined, 2]) {
      const fromCli = await cli(["lp", "pools", USDC, ...(page ? ["--page", String(page)] : []), "--json"])
      expect(fromCli.code).toBe(0)
      const want = matching(fromCli.sent, LP)
      expect(want).toEqual([
        { method: "GET", path: `/api/v1/agent/lp/pools/${USDC}?page=${page ?? 1}`, body: undefined },
      ])
      expect(matching(await sdk((c) => c.getLpPools(USDC, page ? { page } : {})), LP)).toEqual(want)
      expect(matching(await lpTool("candle_lp_pools", { token: USDC, ...(page ? { page } : {}) }), LP)).toEqual(want)
    }
  })

  test("the embedded wallet's positions", async () => {
    const fromCli = await cli(["lp", "positions", "--wallet", "embedded", "--json"])
    expect(fromCli.code).toBe(0)
    const want = matching(fromCli.sent, LP)
    expect(want).toHaveLength(1)
    expect(matching(await sdk((c) => c.getLpPositions()), LP)).toEqual(want)
    expect(matching(await lpTool("candle_lp_positions", {}), LP)).toEqual(want)
  })

  const ADDS = [
    { name: "a new position at the default slippage", cli: [], input: {} },
    {
      name: "an existing position at a named slippage",
      cli: ["--position", POSITION, "--slippage-bps", "50"],
      input: { position: POSITION, slippageBps: 50 },
    },
  ]
  for (const add of ADDS)
    test(`add from the embedded wallet: ${add.name}`, async () => {
      const fromCli = await cli([
        "lp",
        "add",
        POOL,
        "--amount",
        "1.5",
        "USDC",
        "--wallet",
        "embedded",
        ...add.cli,
        "--client-trade-id",
        "e-1",
        "--yes",
        "--json",
      ])
      expect(fromCli.code).toBe(0)
      const want = matching(fromCli.sent, LP)
      expect(want).toHaveLength(1)
      expect(want[0]?.method).toBe("POST")
      const input = { clientTradeId: "e-1", pool: POOL, token: USDC, amountRaw: "1500000", ...add.input }
      expect(matching(await sdk((c) => c.addLiquidity(input)), LP)).toEqual(want)
      expect(matching(await lpTool("candle_lp_add", input), LP)).toEqual(want)
    })

  for (const percent of ["100", "50.25"])
    test(`remove ${percent}% from the embedded wallet`, async () => {
      const fromCli = await cli([
        "lp",
        "remove",
        POSITION,
        "--percent",
        percent,
        "--wallet",
        "embedded",
        "--client-trade-id",
        "e-2",
        "--yes",
        "--json",
      ])
      expect(fromCli.code).toBe(0)
      const want = matching(fromCli.sent, LP)
      expect(want).toHaveLength(1)
      const input = { clientTradeId: "e-2", position: POSITION, percent: Number(percent) }
      expect(matching(await sdk((c) => c.removeLiquidity(input)), LP)).toEqual(want)
      expect(matching(await lpTool("candle_lp_remove", input), LP)).toEqual(want)
    })

  test("claim from the embedded wallet", async () => {
    const fromCli = await cli([
      "lp",
      "claim",
      POSITION,
      "--wallet",
      "embedded",
      "--client-trade-id",
      "e-3",
      "--yes",
      "--json",
    ])
    expect(fromCli.code).toBe(0)
    const want = matching(fromCli.sent, LP)
    expect(want).toEqual([
      {
        method: "POST",
        path: "/api/v1/agent/lp/claim",
        body: JSON.stringify({ clientTradeId: "e-3", position: POSITION }),
      },
    ])
    const input = { clientTradeId: "e-3", position: POSITION }
    expect(matching(await sdk((c) => c.claimLpFees(input)), LP)).toEqual(want)
    expect(matching(await lpTool("candle_lp_claim", input), LP)).toEqual(want)
  })

  test("an operation's status", async () => {
    const fromCli = await cli(["lp", "status", "e-1", "--json"])
    const want = matching(fromCli.sent, LP)
    expect(want).toEqual([{ method: "GET", path: "/api/v1/agent/lp/operations/e-1", body: undefined }])
    expect(matching(await sdk((c) => c.getLpOperation("e-1")), LP)).toEqual(want)
    expect(matching(await lpTool("candle_lp_operation", { clientTradeId: "e-1" }), LP)).toEqual(want)
  })
})

describe("transfers from the embedded wallet: CLI, SDK and MCP send the same requests", () => {
  const TRANSFER = /^\/api\/v1\/agent\/transfer/
  const CASES = [
    {
      name: "a base asset",
      chain: "solana",
      to: TO,
      cli: ["--asset", "SOL", "--amount", "0.5"],
      input: { asset: "SOL", amountRaw: "500000000" },
    },
    {
      name: "the whole balance",
      chain: "solana",
      to: TO,
      cli: ["--asset", "USDC", "--amount", "max"],
      input: { asset: "USDC", amountRaw: "max" },
    },
    {
      name: "a Hood base asset",
      chain: "hood",
      to: HOOD_TO,
      cli: ["--asset", "ETH", "--amount", "0.01"],
      input: { asset: "ETH", amountRaw: "10000000000000000" },
    },
  ]
  for (const c of CASES)
    test(`send ${c.name}`, async () => {
      const fromCli = await cli([
        "transfer",
        "--wallet",
        "embedded",
        "--to",
        c.to,
        ...c.cli,
        "--client-id",
        "t-1",
        "--yes",
        "--json",
      ])
      expect(fromCli.code).toBe(0)
      const want = matching(fromCli.sent, TRANSFER)
      expect(want).toHaveLength(1)
      expect(want[0]).toMatchObject({ method: "POST", path: "/api/v1/agent/transfer" })
      const input = { chain: c.chain, ...c.input, to: c.to, clientTransferId: "t-1" }
      expect(matching(await sdk((client) => client.transfer(input)), TRANSFER)).toEqual(want)
      expect(matching(await mcp((cfg, fetch) => executeTransfer(input, cfg, fetch as never)), TRANSFER)).toEqual(want)
    })

  test("read a transfer by its id", async () => {
    const fromCli = await cli(["transfer", "status", "t-1", "--json"])
    const want = matching(fromCli.sent, TRANSFER)
    expect(want).toEqual([{ method: "GET", path: "/api/v1/agent/transfer/t-1", body: undefined }])
    expect(matching(await sdk((c) => c.getTransfer("t-1")), TRANSFER)).toEqual(want)
    expect(matching(await mcpRead("candle_get_transfer", { clientTransferId: "t-1" }), TRANSFER)).toEqual(want)
  })
})

describe("closing the embedded wallet's empty token accounts: CLI and MCP send the same requests", () => {
  const CLOSE = /close-empty|\/wallets\/embedded$/

  test("a named id that has not run: job read, wallet, preview and close, with the kept mint", async () => {
    const fromCli = await cli(["wallet", "close-empty", "--keep", MINT, "--client-trade-id", "c-1", "--yes", "--json"])
    expect(fromCli.code).toBe(0)
    const want = matching(fromCli.sent, CLOSE)
    expect(want.map((r) => r.path)).toEqual([
      "/api/v1/agent/wallets/embedded/close-empty/jobs/c-1",
      "/api/v1/agent/wallets/embedded",
      "/api/v1/agent/wallets/embedded/close-empty/preview",
      "/api/v1/agent/wallets/embedded/close-empty",
    ])
    const fromMcp = await mcp((cfg, fetch) =>
      executeCloseEmpty({ keep: [MINT], clientTradeId: "c-1" }, cfg, fetch as never),
    )
    expect(matching(fromMcp, CLOSE)).toEqual(want)
    const fromSdk = await sdk(async (c) => {
      await c.previewCloseEmptyAccounts({ keep: [MINT] })
      await c.closeEmptyAccounts({ clientTradeId: "c-1", keep: [MINT], accounts: ACCOUNTS })
    })
    expect(matching(fromSdk, CLOSE)).toEqual(want.slice(2))
  })

  test("a preview closes nothing on either surface", async () => {
    const fromCli = await cli(["wallet", "close-empty", "--preview", "--json"])
    expect(fromCli.code).toBe(0)
    const want = matching(fromCli.sent, CLOSE)
    expect(want.map((r) => r.path)).toEqual([
      "/api/v1/agent/wallets/embedded",
      "/api/v1/agent/wallets/embedded/close-empty/preview",
    ])
    expect(
      matching(await mcp((cfg, fetch) => executeCloseEmpty({ preview: true }, cfg, fetch as never)), CLOSE),
    ).toEqual(want)
  })
})

describe("reads: the same path on every surface that offers them", () => {
  test("forensics", async () => {
    const FORENSICS = /\/forensics$/
    const fromCli = await cli(["token", "forensics", MINT, "--json"])
    expect(fromCli.code).toBe(0)
    const want = matching(fromCli.sent, FORENSICS)
    expect(want).toEqual([{ method: "GET", path: `/api/v1/markets/solana/${MINT}/forensics`, body: undefined }])
    expect(matching(await sdk((c) => c.getTokenForensics("solana", MINT)), FORENSICS)).toEqual(want)
    expect(matching(await mcpRead("candle_token_forensics", { chain: "solana", mint: MINT }), FORENSICS)).toEqual(want)
  })

  const COPYCAT_CASES: Array<{ knobs: CopycatsInput; flags: string[] }> = [
    { knobs: {}, flags: [] },
    {
      knobs: { limit: 5, minCopies24h: 2, stage: "graduated" },
      flags: ["--limit", "5", "--min-copies", "2", "--stage", "graduated"],
    },
  ]
  for (const { knobs, flags } of COPYCAT_CASES)
    test(`copycats with ${flags.length ? "every knob" : "the API's defaults"}`, async () => {
      const COPYCATS = /vamp-candidates/
      const fromCli = await cli(["token", "vamp-candidates", ...flags, "--json"])
      expect(fromCli.code).toBe(0)
      const want = matching(fromCli.sent, COPYCATS)
      expect(want).toHaveLength(1)
      expect(matching(await sdk((c) => c.getCopycats(knobs)), COPYCATS)).toEqual(want)
      expect(matching(await mcpRead("candle_vamp_candidates", { ...knobs }), COPYCATS)).toEqual(want)
    })

  test("price history: the SDK sends what the MCP tool sends", async () => {
    const CANDLES = /\/candles/
    const input = { mint: MINT, interval: "5m", limit: 50, to: 1765000000 }
    const fromMcp = matching(await mcpRead("candle_get_price_history", input), CANDLES)
    expect(fromMcp).toEqual([
      {
        method: "GET",
        path: `/api/v1/markets/solana/${MINT}/candles?interval=5m&limit=50&to=1765000000`,
        body: undefined,
      },
    ])
    expect(matching(await sdk((c) => c.getPriceHistory(input)), CANDLES)).toEqual(fromMcp)
  })

  test("lab replay cancel: one POST to the job's cancel route on every surface", async () => {
    const LAB = /^data:/
    const fromCli = await cli(["lab", "replay", "cancel", "42", "--json"])
    expect(fromCli.code).toBe(0)
    const want = matching(fromCli.sent, LAB)
    expect(want).toEqual([{ method: "POST", path: "data:/v1/strategy-lab/replay/42/cancel", body: undefined }])
    expect(matching(await sdk((c) => c.data.lab.replayCancel("42")), LAB)).toEqual(want)
    const fromMcp = await mcp((cfg, fetch) =>
      executeLabTool("candle_lab_replay_cancel", { job_id: "42" }, cfg, {}, fetch as never),
    )
    expect(matching(fromMcp, LAB)).toEqual(want)
  })
})

describe("limit orders: the SDK and MCP send the same requests (the CLI places none)", () => {
  const ORDERS = /^\/api\/v1\/trade\/agent\/orders/
  const EXPIRES = 1_900_000_000_000
  const PLACES: { name: string; input: Record<string, unknown> }[] = [
    { name: "a limit buy at the defaults", input: { side: "buy", amountRaw: "1000000", targetPrice: "0.5" } },
    {
      name: "a stop sell with slippage and a quote asset",
      input: {
        side: "sell",
        amountRaw: "250",
        trigger: "stop",
        targetPrice: "0.25",
        maxSlippageBps: 300,
        quoteAsset: "usdc",
      },
    },
    { name: "a trailing stop", input: { side: "sell", amountRaw: "250", trigger: "trailing_stop", trailBps: 500 } },
    {
      name: "a linked wallet's limit sell",
      input: { side: "sell", amountRaw: "9", targetPrice: "2", payer: { type: "linked", linkedWalletId: "lw-1" } },
    },
    { name: "a hidden limit buy", input: { side: "buy", amountRaw: "1000000", targetPrice: "0.5", hide: true } },
  ]
  for (const place of PLACES)
    test(`place: ${place.name}`, async () => {
      const input = { clientOrderId: "o-1", mint: MINT, expiresAt: EXPIRES, ...place.input }
      const want = matching(await sdk((c) => c.placeLimitOrder(input as never)), ORDERS)
      expect(want).toHaveLength(1)
      expect(want[0]?.method).toBe("POST")
      expect(matching(await orderTool("candle_place_limit_order", input), ORDERS)).toEqual(want)
    })

  test("list, cancel and fill", async () => {
    const cases: [OrderToolName, Record<string, unknown>, (c: CandleClient) => Promise<unknown>][] = [
      ["candle_list_limit_orders", {}, (c) => c.listLimitOrders()],
      [
        "candle_list_limit_orders",
        { status: "triggered", limit: 200 },
        (c) => c.listLimitOrders({ status: "triggered", limit: 200 }),
      ],
      ["candle_cancel_limit_order", { clientOrderId: "o 1/x" }, (c) => c.cancelLimitOrder("o 1/x")],
      [
        "candle_fill_limit_order",
        { clientOrderId: "o-1", clientTradeId: "t-1" },
        (c) => c.fillLimitOrder("o-1", "t-1"),
      ],
    ]
    for (const [name, args, sdkCall] of cases) {
      const want = matching(await sdk(sdkCall), ORDERS)
      expect(want).toHaveLength(1)
      expect(matching(await orderTool(name, args), ORDERS)).toEqual(want)
    }
  })
})
