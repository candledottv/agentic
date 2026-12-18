import { describe, expect, test } from "bun:test"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { executeOrderTool, ORDER_TOOL_NAMES, type OrderToolName } from "./limit-orders"
import type { FetchLike } from "./orchestrate"
import { registerToolSubset, TOOL_NAMES } from "./tools"

const KEY = "cndl_live_orders"
const API = "https://api.orders.test"
const cfg = { apiUrl: API, apiKey: KEY }
const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCaBNe2KwfDyz6sRvq6"
const EXPIRES = 1_900_000_000_000

interface Sent {
  method: string
  path: string
  body: string | undefined
}

function wire(answer: (path: string, method: string, body: unknown) => Response = () => Response.json({})) {
  const sent: Sent[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? "GET"
    const body = init?.body as string | undefined
    sent.push({ method, path: `${url.pathname}${url.search}`, body })
    return answer(url.pathname, method, body === undefined ? undefined : JSON.parse(body))
  }) as typeof globalThis.fetch
  return { sent, fetch }
}

const order = (fields: Record<string, unknown>) => ({
  clientOrderId: "o-1",
  payer: "main",
  chain: "solana",
  mint: MINT,
  side: "buy",
  amountRaw: "1000000",
  maxSlippageBps: 100,
  targetPrice: "0.5",
  status: "open",
  expiresAt: EXPIRES,
  createdAt: 1,
  updatedAt: 1,
  ...fields,
})

const call = async (name: OrderToolName, args: Record<string, unknown>, fetch: typeof globalThis.fetch) => {
  const result = await executeOrderTool(name, args, cfg, fetch as FetchLike)
  return { ...result, json: JSON.parse(result.text) as Record<string, unknown> }
}

describe("limit order tools", () => {
  test("are all registered", () => {
    for (const name of ORDER_TOOL_NAMES) expect(TOOL_NAMES as readonly string[]).toContain(name)
  })

  test("a place with no id names the generated one, and resending it after a lost answer is the same order", async () => {
    const input = { mint: MINT, side: "buy", amountRaw: "1000000", targetPrice: "0.5", expiresAt: EXPIRES }
    const lost = wire(() => {
      throw new TypeError("socket hang up")
    })
    const first = await call("candle_place_limit_order", input, lost.fetch)
    expect(first.isError).toBe(true)
    const id = first.json.clientOrderId as string
    expect(id).toMatch(/^order-[0-9a-f-]{36}$/)
    expect(first.json.error).toMatchObject({ code: "MCP_TRANSPORT", retryable: true })
    expect(String((first.json.error as { message: string }).message)).toContain(`THIS SAME clientOrderId ("${id}")`)

    const placed = new Map<string, string>()
    const stored = wire((_path, _method, body) => {
      const sent = JSON.stringify(body)
      const { clientOrderId } = body as { clientOrderId: string }
      const before = placed.get(clientOrderId)
      if (before !== undefined && before !== sent)
        return Response.json(
          { success: false, error: { code: "IDEMPOTENCY_CONFLICT", message: "conflict" } },
          { status: 409 },
        )
      placed.set(clientOrderId, sent)
      return Response.json(
        { success: true, order: order({ clientOrderId, filledBy: "agent" }) },
        { status: before ? 200 : 201 },
      )
    })
    const retried = await call("candle_place_limit_order", { ...input, clientOrderId: id }, stored.fetch)
    const again = await call("candle_place_limit_order", { ...input, clientOrderId: id }, stored.fetch)
    expect(retried.isError).toBeUndefined()
    expect(again.isError).toBeUndefined()
    expect(stored.sent[0]?.body).toBe(lost.sent[0]?.body)
    expect(stored.sent[1]?.body).toBe(lost.sent[0]?.body)
    expect(placed.size).toBe(1)
  })

  test("place and list say who trades each order in words, and nothing for one that has ended", async () => {
    const placed = await call(
      "candle_place_limit_order",
      { mint: MINT, side: "buy", amountRaw: "1", targetPrice: "1", expiresAt: EXPIRES },
      wire(() => Response.json({ success: true, order: order({ filledBy: "unknown" }) })).fetch,
    )
    expect((placed.json.order as { whoFills: string }).whoFills).toStartWith("Unknown")

    const listed = await call(
      "candle_list_limit_orders",
      {},
      wire(() =>
        Response.json({
          success: true,
          orders: [
            order({ clientOrderId: "a", filledBy: "candle" }),
            order({ clientOrderId: "b", filledBy: "agent", status: "triggered" }),
            order({ clientOrderId: "c", filledBy: "unknown" }),
            order({ clientOrderId: "d", status: "filled" }),
          ],
        }),
      ).fetch,
    )
    const orders = listed.json.orders as { clientOrderId: string; whoFills?: string }[]
    expect(orders.map((o) => [o.clientOrderId, o.whoFills?.split(" ")[0]])).toEqual([
      ["a", "Candle"],
      ["b", "Nothing"],
      ["c", "Unknown:"],
      ["d", undefined],
    ])
    expect(orders[1]?.whoFills).toContain("candle_fill_limit_order")
    for (const o of orders) expect(o.whoFills ?? "").not.toMatch(/^Candle.*unknown/i)
  })

  test("refusals pass through as Candle wrote them, naming the order", async () => {
    const refusals = [
      [503, "QUOTE_UNAVAILABLE", "No current price for this token, so an order on it could not trigger"],
      [403, "TIER_REQUIRED", "Limit orders require Max tier"],
      [404, "MARKET_NOT_FOUND", "No token exists at this mint address"],
    ] as const
    for (const [status, code, message] of refusals) {
      const res = await call(
        "candle_place_limit_order",
        { clientOrderId: "o-9", mint: MINT, side: "buy", amountRaw: "1", targetPrice: "1", expiresAt: EXPIRES },
        wire(() => Response.json({ success: false, error: { code, message, retryable: status === 503 } }, { status }))
          .fetch,
      )
      expect(res.isError).toBe(true)
      expect(res.json).toEqual({
        clientOrderId: "o-9",
        success: false,
        error: { code, message, retryable: status === 503 },
      })
    }
  })

  test("a cancel that loses to a fill says it was filled", async () => {
    const res = await call(
      "candle_cancel_limit_order",
      { clientOrderId: "o-1" },
      wire(() =>
        Response.json(
          {
            success: false,
            error: {
              code: "ORDER_ALREADY_FILLED",
              message: "This order has already been filled and cannot be cancelled",
            },
          },
          { status: 409 },
        ),
      ).fetch,
    )
    expect(res.isError).toBe(true)
    expect(res.json).toMatchObject({ clientOrderId: "o-1", error: { code: "ORDER_ALREADY_FILLED" } })
    expect((res.json.error as { message: string }).message).toContain("already been filled")
  })

  test("embedded only: place has no payer, and one sent is refused before any request", async () => {
    const sent = wire(() => Response.json({ success: true, order: order({ filledBy: "candle" }) }))
    const server = new McpServer({ name: "orders-hosted", version: "0.0.1" })
    registerToolSubset(server, {
      tools: ORDER_TOOL_NAMES,
      embeddedOrdersOnly: true,
      getConfig: () => cfg,
      fetch: sent.fetch as FetchLike,
    })
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "orders-client", version: "1.0.0" })
    await server.connect(serverSide)
    await client.connect(clientSide)
    try {
      const place = (await client.listTools()).tools.find((t) => t.name === "candle_place_limit_order")
      const schema = place?.inputSchema as { properties?: Record<string, unknown>; additionalProperties?: unknown }
      expect(Object.keys(schema.properties ?? {})).not.toContain("payer")
      expect(schema.additionalProperties).toBe(false)
      const base = { mint: MINT, side: "buy", amountRaw: "1", targetPrice: "1", expiresAt: EXPIRES }
      for (const extra of [{ payer: { type: "linked", linkedWalletId: "lw-1" } }, { linkedWalletId: "lw-1" }]) {
        const refused = await client.callTool({ name: "candle_place_limit_order", arguments: { ...base, ...extra } })
        expect(refused.isError).toBe(true)
      }
      expect(sent.sent).toHaveLength(0)
      const ok = await client.callTool({ name: "candle_place_limit_order", arguments: base })
      expect(ok.isError).toBeFalsy()
      expect(JSON.parse(sent.sent[0]?.body ?? "{}").payer).toEqual({ type: "main" })
    } finally {
      await client.close()
    }
  })
})
