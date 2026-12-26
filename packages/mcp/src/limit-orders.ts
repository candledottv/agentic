/**
 * Limit, stop and trailing-stop orders on Candle's agent rail (`apps/api/src/routes/trade-agent-orders.ts`),
 * over the SDK's own request builders so both send the same bytes.
 *
 * Place is retry-safe: the order's clientOrderId, given or generated, is named in every answer,
 * and the expiry is an absolute time, so resending the same input replays the placed order.
 * Every order that has not ended carries `filledBy` from the API and `whoFills`, the same fact in
 * words. With `embeddedOnly` (Hosted MCP) place has no payer argument and refuses one.
 */

import { z } from "zod"
import {
  type AgentRequest,
  cancelLimitOrderRequest,
  fillLimitOrderRequest,
  type LimitOrderPayer,
  type LimitOrderStatus,
  listLimitOrdersRequest,
  newOrderId,
  placeLimitOrderRequest,
} from "../../sdk/src/agent-requests"
import type { RequestConfig } from "./client"
import { hideSchema, isHideFlag, missingHideEcho } from "./hide"
import { type FetchLike, type ToolText, transportError } from "./orchestrate"
import { noteVersionHeaders } from "./update-notice"

export const ORDER_TOOL_NAMES = [
  "candle_place_limit_order",
  "candle_list_limit_orders",
  "candle_cancel_limit_order",
  "candle_fill_limit_order",
] as const

export type OrderToolName = (typeof ORDER_TOOL_NAMES)[number]

export const isOrderTool = (name: string): name is OrderToolName =>
  (ORDER_TOOL_NAMES as readonly string[]).includes(name)

const ORDER_STATUSES = ["open", "triggered", "executing", "filled", "expired", "cancelled", "failed"] as const
const MAX_SLIPPAGE_BPS = 5_000
const MAX_LIST_LIMIT = 200

const clientOrderId = z
  .string()
  .min(1)
  .max(128)
  .describe("The order's id: the one candle_place_limit_order named in its answer")

const placeShape = {
  mint: z.string().min(1).describe("The token: a Solana mint or a Hood token address"),
  side: z.enum(["buy", "sell"]),
  amountRaw: z
    .string()
    .regex(/^[1-9]\d*$/, "a positive integer string")
    .describe("Raw base units: a buy spends this much of the quote asset, a sell sells this much of the token"),
  trigger: z
    .enum(["limit", "stop", "trailing_stop"])
    .optional()
    .describe(
      "Default limit: a buy fires at or below targetPrice, a sell at or above. A stop sell fires at or below (stop-loss), a stop buy at or above. A trailing_stop takes trailBps and no targetPrice.",
    ),
  targetPrice: z
    .string()
    .regex(/^\d+(\.\d+)?$/, "a positive decimal string")
    .optional()
    .describe("USD price as a decimal string. Required for limit and stop, refused for trailing_stop."),
  trailBps: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("A trailing stop's retrace from the best price since it was placed, in bps"),
  expiresAt: z
    .number()
    .int()
    .positive()
    .describe(
      "When the order lapses, in Unix milliseconds: in the future and at most 30 days out. Keep it for a retry, which must send the same value.",
    ),
  maxSlippageBps: z
    .number()
    .int()
    .min(0)
    .max(MAX_SLIPPAGE_BPS)
    .optional()
    .describe("Slippage allowed when it trades, in bps (default 100)"),
  quoteAsset: z
    .string()
    .min(1)
    .optional()
    .describe(
      "What a buy spends and a sell receives: sol (default), usdc or cndl on Solana; eth or usdg on Hood. A CNDL order in usdc fills in USDC",
    ),
  amountDecimals: z
    .number()
    .int()
    .min(0)
    .max(36)
    .optional()
    .describe(
      "The decimals amountRaw was scaled with: the pay asset's on a buy, the token's on a sell. Checked at placement and at the fill; a mismatch places nothing. Required on a CNDL buy in usdc (6). Refused on a linked wallet's order",
    ),
  clientOrderId: clientOrderId
    .optional()
    .describe(
      "The order's identity (1 to 128 chars). Generated when omitted and named in the answer. Resending the same id and input replays the placed order; another input under it is refused.",
    ),
  hide: hideSchema,
} as const

const payer = z
  .union([
    z.object({ type: z.literal("main") }),
    z.object({ type: z.literal("linked"), linkedWalletId: z.string().min(1) }),
  ])
  .optional()
  .describe(
    "Who pays when it trades: {type:'main'}, the embedded wallet (default), or {type:'linked', linkedWalletId} for a linked wallet on a Candle launch. An agent (TEE) wallet cannot hold an order.",
  )

export const orderShapes = {
  candle_place_limit_order: { ...placeShape, payer },
  candle_list_limit_orders: {
    status: z.enum(ORDER_STATUSES).optional().describe("Only orders in this status"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_LIST_LIMIT)
      .optional()
      .describe(`Most orders to return, 1 to ${MAX_LIST_LIMIT} (default 50)`),
  },
  candle_cancel_limit_order: { clientOrderId },
  candle_fill_limit_order: {
    clientOrderId,
    clientTradeId: z
      .string()
      .min(1)
      .max(128)
      .describe(
        "The confirmed trade that filled it: the clientTradeId of your candle_trade of the same mint, side and amount",
      ),
  },
} as const

export const embeddedOrderShapes = {
  ...orderShapes,
  candle_place_limit_order: placeShape,
} as const

export const ORDER_TOOL_TITLES: Record<OrderToolName, string> = {
  candle_place_limit_order: "Place a limit or stop order",
  candle_list_limit_orders: "List limit and stop orders",
  candle_cancel_limit_order: "Cancel a limit or stop order",
  candle_fill_limit_order: "Report a limit order filled",
}

const PLACE_COMMON =
  "Places a limit, stop or trailing-stop order (POST /api/v1/trade/agent/orders). Max plan and swap:write. " +
  "Placing moves nothing. The answer's order.whoFills says who trades it once it triggers, read from Candle's executor setting: " +
  "Candle from the embedded wallet while that is on, otherwise you, after order.triggered, with candle_trade and then candle_fill_limit_order. " +
  "A token Candle has no price for is refused with QUOTE_UNAVAILABLE and nothing is placed. " +
  "Keep the clientOrderId the answer names: resend the same input under it after a lost answer, never a new id. " +
  "hide: true keeps the order and the trade Candle places to fill it out of the public activity stream; a hidden " +
  "order reads hide: true, and a trade you place to fill one must pass hide too."

export const ORDER_TOOL_DESCRIPTIONS: Record<OrderToolName, string> = {
  candle_place_limit_order: `${PLACE_COMMON} The embedded wallet pays by default; a linked wallet's order is filled by you.`,
  candle_list_limit_orders:
    "Lists this key's orders, newest first (GET /api/v1/trade/agent/orders), each that has not ended with whoFills: " +
    "who trades it when it triggers. Needs swap:write. Reads only; moves nothing.",
  candle_cancel_limit_order:
    "Cancels an order that has not filled (DELETE /api/v1/trade/agent/orders/:clientOrderId). Moves nothing. " +
    "ORDER_ALREADY_FILLED means it filled first: the trade stands and nothing was cancelled. TRADE_IN_FLIGHT means " +
    "Candle is trading it now: list it again, it ends filled or failed.",
  candle_fill_limit_order:
    "Marks a triggered order filled by your own confirmed candle_trade of the same mint, side and amount " +
    "(POST /api/v1/trade/agent/orders/:clientOrderId/fill). For an order whose whoFills says you trade it. Moves nothing. " +
    "A warning in the answer means the order was hidden but your trade was not, so that trade is public.",
}

export const EMBEDDED_PLACE_DESCRIPTION = `${PLACE_COMMON} Only the embedded wallet places orders through this connection.`

const LINKED_HIDE =
  "A linked wallet's order is traded by you, so Candle cannot hide it. Nothing was placed: place the order without hide and pass hide on the trade that fills it."

export interface ExecuteOrderOptions {
  /** Hosted MCP: the embedded wallet only, so no payer argument. */
  embeddedOnly?: boolean
}

class OrderValidationError extends Error {}

const WHO_FILLS: Record<string, string> = {
  candle: "Candle trades it from the embedded wallet when it triggers.",
  agent:
    "Nothing at Candle trades it. When it triggers (status triggered, webhook order.triggered), trade it yourself with candle_trade and report that trade with candle_fill_limit_order.",
  unknown:
    "Unknown: Candle could not read whether its executor is on. List it again before relying on Candle to trade it.",
}

function withWhoFills(order: unknown): unknown {
  if (!order || typeof order !== "object" || Array.isArray(order)) return order
  const filledBy = (order as { filledBy?: unknown }).filledBy
  if (typeof filledBy !== "string" || WHO_FILLS[filledBy] === undefined) return order
  return { ...order, whoFills: WHO_FILLS[filledBy] }
}

interface BuiltOrderRequest {
  request: AgentRequest
  clientOrderId?: string
  /** A place that asked for hide: its answer must echo it. */
  hide?: boolean
}

function buildOrderRequest(
  name: OrderToolName,
  args: Record<string, unknown>,
  options: ExecuteOrderOptions,
): BuiltOrderRequest {
  switch (name) {
    case "candle_place_limit_order": {
      if (options.embeddedOnly && (args.payer !== undefined || args.linkedWalletId !== undefined)) {
        throw new OrderValidationError("Only the embedded wallet places orders through this connection; omit payer.")
      }
      if (isHideFlag(args.hide) && (args.payer as { type?: unknown } | undefined)?.type === "linked") {
        throw new OrderValidationError(LINKED_HIDE)
      }
      const id =
        typeof args.clientOrderId === "string" && args.clientOrderId.length > 0 ? args.clientOrderId : newOrderId()
      const a = args as {
        mint: string
        side: "buy" | "sell"
        amountRaw: string
        trigger?: "limit" | "stop" | "trailing_stop"
        targetPrice?: string
        trailBps?: number
        expiresAt: number
        maxSlippageBps?: number
        quoteAsset?: string
        amountDecimals?: number
        payer?: LimitOrderPayer
      }
      return {
        request: placeLimitOrderRequest({
          clientOrderId: id,
          mint: a.mint,
          side: a.side,
          amountRaw: a.amountRaw,
          expiresAt: a.expiresAt,
          ...(a.trigger !== undefined ? { trigger: a.trigger } : {}),
          ...(a.targetPrice !== undefined ? { targetPrice: a.targetPrice } : {}),
          ...(a.trailBps !== undefined ? { trailBps: a.trailBps } : {}),
          ...(a.maxSlippageBps !== undefined ? { maxSlippageBps: a.maxSlippageBps } : {}),
          ...(a.quoteAsset !== undefined ? { quoteAsset: a.quoteAsset } : {}),
          ...(a.amountDecimals !== undefined ? { amountDecimals: a.amountDecimals } : {}),
          ...(a.payer !== undefined ? { payer: a.payer } : {}),
          ...(isHideFlag(args.hide) ? { hide: true } : {}),
        }),
        clientOrderId: id,
        hide: isHideFlag(args.hide),
      }
    }
    case "candle_list_limit_orders":
      return {
        request: listLimitOrdersRequest({
          ...(typeof args.status === "string" ? { status: args.status as LimitOrderStatus } : {}),
          ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        }),
      }
    case "candle_cancel_limit_order":
      return {
        request: cancelLimitOrderRequest(String(args.clientOrderId ?? "")),
        clientOrderId: String(args.clientOrderId ?? ""),
      }
    case "candle_fill_limit_order":
      return {
        request: fillLimitOrderRequest(String(args.clientOrderId ?? ""), String(args.clientTradeId ?? "")),
        clientOrderId: String(args.clientOrderId ?? ""),
      }
  }
}

function answer(name: OrderToolName, text: string, clientOrderId: string | undefined): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return text
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return text
  const body = parsed as Record<string, unknown>
  const out: Record<string, unknown> =
    clientOrderId !== undefined && !("clientOrderId" in body) ? { clientOrderId, ...body } : { ...body }
  if (name === "candle_place_limit_order" && "order" in out) out.order = withWhoFills(out.order)
  if (name === "candle_list_limit_orders" && Array.isArray(out.orders)) out.orders = out.orders.map(withWhoFills)
  return JSON.stringify(out)
}

export async function executeOrderTool(
  name: OrderToolName,
  args: Record<string, unknown>,
  cfg: RequestConfig,
  doFetch: FetchLike,
  options: ExecuteOrderOptions = {},
): Promise<ToolText> {
  if (!cfg.apiKey) {
    return {
      text: JSON.stringify({
        success: false,
        error: {
          code: "MCP_VALIDATION",
          message: "CANDLE_AGENT_API_KEY is required for this tool. Set it in the environment or MCP client config.",
        },
      }),
      isError: true,
    }
  }
  let built: BuiltOrderRequest
  try {
    built = buildOrderRequest(name, args, options)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { text: JSON.stringify({ success: false, error: { code: "VALIDATION_FAILED", message } }), isError: true }
  }
  const { request } = built
  let res: Awaited<ReturnType<FetchLike>>
  try {
    res = await doFetch(`${cfg.apiUrl.replace(/\/$/, "")}${request.path}`, {
      method: request.method,
      headers: { "Content-Type": "application/json", "x-api-key": cfg.apiKey },
      ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
    })
  } catch (thrown) {
    if (name === "candle_place_limit_order" && built.clientOrderId !== undefined) {
      return transportError("clientOrderId", built.clientOrderId, thrown, "order")
    }
    return {
      text: JSON.stringify({
        ...(built.clientOrderId !== undefined ? { clientOrderId: built.clientOrderId } : {}),
        success: false,
        error: {
          code: "MCP_TRANSPORT",
          message: `The request failed in transit (${thrown instanceof Error ? thrown.message : String(thrown)}). It may or may not have reached Candle; candle_list_limit_orders shows where the order stands.`,
          retryable: true,
        },
      }),
      isError: true,
    }
  }
  noteVersionHeaders(res)
  const raw = await res.text()
  const unconfirmed = res.ok ? missingHideEcho(built.hide === true, raw, "candle_place_limit_order") : undefined
  if (unconfirmed !== undefined) {
    const error = `${unconfirmed} Cancel it with candle_cancel_limit_order if it must not fill publicly.`
    return { text: JSON.stringify({ clientOrderId: built.clientOrderId, error, api: raw }), isError: true }
  }
  const text = answer(name, raw, built.clientOrderId)
  return { text, ...(res.ok ? {} : { isError: true }) }
}
