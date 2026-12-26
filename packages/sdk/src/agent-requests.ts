/**
 * The requests an agent's LP, transfers, account clean-up, limit orders and token reads send, built
 * once so the SDK and the MCP put the CLI's own bytes on the wire for the same input. Dependency-free: the MCP
 * imports this file directly. `packages/cli/src/agent-requests.parity.test.ts` runs the CLI's
 * commands, the SDK and the MCP tools against one fake fetch and holds all three to the same
 * method, path and body.
 */

export interface AgentRequest {
  method: "GET" | "POST" | "DELETE"
  path: string
  body?: Record<string, unknown>
}

export class AgentRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AgentRequestError"
  }
}

const enc = encodeURIComponent

function query(pairs: [string, string | number | undefined][]): string {
  const params = new URLSearchParams()
  for (const [name, value] of pairs) if (value !== undefined) params.set(name, String(value))
  return params.size > 0 ? `?${params}` : ""
}

/** The id a new LP operation gets when the caller names none, as `candle lp` makes it. */
export function newLpTradeId(): string {
  return `lp-${crypto.randomUUID()}`
}

/** The id a new transfer gets when the caller names none, as `candle transfer` makes it. */
export function newTransferId(): string {
  return `transfer-${crypto.randomUUID()}`
}

/** The id a new limit order gets when the caller names none. */
export function newOrderId(): string {
  return `order-${crypto.randomUUID()}`
}

/** The id a new close of empty token accounts gets when the caller names none. */
export function newCloseEmptyId(): string {
  return `close-${crypto.randomUUID()}`
}

// ── LP (Meteora DAMM v2, apps/api/src/routes/agent-lp.ts) ────────────────────────────────────

export const LP_DEFAULT_SLIPPAGE_BPS = 100
export const LP_DEFAULT_PERCENT = 100

/** Which wallet an LP read covers: the embedded Solana wallet, or a Solana TEE wallet by id. */
export type LpWallet = "embedded" | { linkedWalletId: string }

export function lpPoolsRequest(token: string, page = 1): AgentRequest {
  return { method: "GET", path: `/api/v1/agent/lp/pools/${enc(token)}?page=${page}` }
}

export function lpPositionsRequest(wallet: LpWallet = "embedded"): AgentRequest {
  return {
    method: "GET",
    path:
      wallet === "embedded"
        ? "/api/v1/agent/lp/positions?wallet=embedded"
        : `/api/v1/agent/lp/positions?linkedWalletId=${enc(wallet.linkedWalletId)}`,
  }
}

export interface LpAddInput {
  clientTradeId: string
  pool: string
  token: string
  amountRaw: string
  position?: string
  slippageBps?: number
}

export interface LpRemoveInput {
  clientTradeId: string
  position: string
  percent?: number
  slippageBps?: number
}

export interface LpClaimInput {
  clientTradeId: string
  position: string
  /** Sent only when given; the CLI never sends it. */
  slippageBps?: number
}

/** The embedded wallet's one-shot add: Candle builds, signs, sends and confirms. */
export function lpAddRequest(input: LpAddInput): AgentRequest {
  return {
    method: "POST",
    path: "/api/v1/agent/lp/add",
    body: {
      clientTradeId: input.clientTradeId,
      pool: input.pool,
      token: input.token,
      amountRaw: input.amountRaw,
      slippageBps: input.slippageBps ?? LP_DEFAULT_SLIPPAGE_BPS,
      ...(input.position !== undefined ? { position: input.position } : {}),
    },
  }
}

export function lpRemoveRequest(input: LpRemoveInput): AgentRequest {
  return {
    method: "POST",
    path: "/api/v1/agent/lp/remove",
    body: {
      clientTradeId: input.clientTradeId,
      position: input.position,
      percent: input.percent ?? LP_DEFAULT_PERCENT,
      slippageBps: input.slippageBps ?? LP_DEFAULT_SLIPPAGE_BPS,
    },
  }
}

export function lpClaimRequest(input: LpClaimInput): AgentRequest {
  return {
    method: "POST",
    path: "/api/v1/agent/lp/claim",
    body: {
      clientTradeId: input.clientTradeId,
      position: input.position,
      ...(input.slippageBps !== undefined ? { slippageBps: input.slippageBps } : {}),
    },
  }
}

export function lpOperationRequest(clientTradeId: string): AgentRequest {
  return { method: "GET", path: `/api/v1/agent/lp/operations/${enc(clientTradeId)}` }
}

// ── Transfers from the embedded wallet (apps/api/src/routes/agent-transfer.ts) ───────────────

export interface TransferInput {
  chain: string
  /** A base asset key (SOL, USDC, CNDL, ETH, USDG). Exactly one of asset and mint. */
  asset?: string
  /** Any other token: an SPL mint or an ERC-20 contract. Exactly one of asset and mint. */
  mint?: string
  /** Raw base units as a decimal string, or "max" for the whole spendable balance. */
  amountRaw: string
  to: string
  clientTransferId: string
}

/**
 * One transfer from the embedded wallet. The API decides where it may go (the account's own
 * wallets, or an address the owner approved and whose wait has passed) and refuses the rest
 * before anything is signed; nothing here widens or skips that.
 */
export function transferRequest(input: TransferInput): AgentRequest {
  if ((input.asset === undefined) === (input.mint === undefined))
    throw new AgentRequestError("Pass exactly one of asset and mint. Nothing was sent.")
  return {
    method: "POST",
    path: "/api/v1/agent/transfer",
    body: {
      chain: input.chain,
      ...(input.asset !== undefined ? { asset: input.asset } : { mint: input.mint }),
      amountRaw: input.amountRaw,
      to: input.to,
      clientTransferId: input.clientTransferId,
    },
  }
}

export function transferStatusRequest(clientTransferId: string): AgentRequest {
  return { method: "GET", path: `/api/v1/agent/transfer/${enc(clientTransferId)}` }
}

export function withdrawalAddressesRequest(): AgentRequest {
  return { method: "GET", path: "/api/v1/agent/withdrawal-addresses" }
}

// ── Empty token accounts on the embedded wallet (apps/api/src/routes/agent-close-empty.ts) ───

export function closeEmptyPreviewRequest(keep: readonly string[] = []): AgentRequest {
  return { method: "POST", path: "/api/v1/agent/wallets/embedded/close-empty/preview", body: { keep: [...keep] } }
}

export function closeEmptyRequest(input: {
  clientTradeId: string
  keep?: readonly string[]
  accounts: readonly string[]
}): AgentRequest {
  return {
    method: "POST",
    path: "/api/v1/agent/wallets/embedded/close-empty",
    body: { clientTradeId: input.clientTradeId, keep: [...(input.keep ?? [])], accounts: [...input.accounts] },
  }
}

export function closeEmptyJobRequest(clientTradeId: string): AgentRequest {
  return { method: "GET", path: `/api/v1/agent/wallets/embedded/close-empty/jobs/${enc(clientTradeId)}` }
}

// ── Limit, stop and trailing-stop orders (apps/api/src/routes/trade-agent-orders.ts) ─────────

export type LimitOrderTrigger = "limit" | "stop" | "trailing_stop"
export type LimitOrderStatus = "open" | "triggered" | "executing" | "filled" | "expired" | "cancelled" | "failed"
export type LimitOrderPayer = { type: "main" } | { type: "linked"; linkedWalletId: string }

export interface PlaceLimitOrderInput {
  /** The order's identity: the same id and terms replay the placed order; other terms are refused. */
  clientOrderId: string
  mint: string
  side: "buy" | "sell"
  /** Raw base units: a buy spends this much of the quote asset, a sell sells this much of the token. */
  amountRaw: string
  /** Absent means "limit". */
  trigger?: LimitOrderTrigger
  /** A decimal USD price. Every trigger but a trailing stop takes one. */
  targetPrice?: string
  /** A trailing stop's retrace in bps, in place of targetPrice. */
  trailBps?: number
  /** Unix milliseconds, in the future and at most 30 days out. Absolute, so a retry is the same order. */
  expiresAt: number
  /** Default 100 on the server. */
  maxSlippageBps?: number
  /**
   * An embedded-wallet order's quote asset id: sol, usdc or cndl on Solana, eth or usdg on Hood. A CNDL
   * order in usdc fills in USDC.
   */
  quoteAsset?: string
  /**
   * The decimals `amountRaw` was scaled with: the pay asset's on a buy, the token's on a sell. An
   * embedded-wallet order is checked against the server's own figure, at placement and again at the
   * fill; a mismatch places nothing. Required on a CNDL buy in usdc (6). A linked wallet's order is
   * refused with it: send it on the trade that fills that order.
   */
  amountDecimals?: number
  /** Who pays when it trades: the embedded wallet (the default) or a linked wallet. */
  payer?: LimitOrderPayer
  /**
   * Keep the order and its fill out of the public activity stream, sent only when true. The embedded
   * wallet's order only: a linked wallet's is refused, since its owner places the trade that fills it.
   */
  hide?: boolean
}

export function placeLimitOrderRequest(input: PlaceLimitOrderInput): AgentRequest {
  const payer = input.payer ?? { type: "main" }
  return {
    method: "POST",
    path: "/api/v1/trade/agent/orders",
    body: {
      clientOrderId: input.clientOrderId,
      ...(payer.type === "main" ? { payer: { type: "main" } } : { linkedWalletId: payer.linkedWalletId }),
      mint: input.mint,
      side: input.side,
      amountRaw: input.amountRaw,
      ...(input.amountDecimals !== undefined ? { amountDecimals: input.amountDecimals } : {}),
      ...(input.trigger !== undefined ? { trigger: input.trigger } : {}),
      ...(input.targetPrice !== undefined ? { targetPrice: input.targetPrice } : {}),
      ...(input.trailBps !== undefined ? { trailBps: input.trailBps } : {}),
      expiresAt: input.expiresAt,
      ...(input.maxSlippageBps !== undefined ? { maxSlippageBps: input.maxSlippageBps } : {}),
      ...(input.quoteAsset !== undefined ? { quoteAsset: input.quoteAsset } : {}),
      ...(input.hide === true ? { hide: true } : {}),
    },
  }
}

export function listLimitOrdersRequest(opts: { status?: LimitOrderStatus; limit?: number } = {}): AgentRequest {
  return {
    method: "GET",
    path: `/api/v1/trade/agent/orders${query([
      ["status", opts.status],
      ["limit", opts.limit],
    ])}`,
  }
}

export function cancelLimitOrderRequest(clientOrderId: string): AgentRequest {
  return { method: "DELETE", path: `/api/v1/trade/agent/orders/${enc(clientOrderId)}` }
}

/** Marks a triggered order filled by the agent's own confirmed trade, named by its clientTradeId. */
export function fillLimitOrderRequest(clientOrderId: string, clientTradeId: string): AgentRequest {
  return {
    method: "POST",
    path: `/api/v1/trade/agent/orders/${enc(clientOrderId)}/fill`,
    body: { clientTradeId },
  }
}

// ── Token reads ──────────────────────────────────────────────────────────────────────────────

export interface PriceHistoryInput {
  chain?: string
  mint: string
  /** 1m, 5m, 15m, 1h, 4h or 1d. The route's default is 1h. */
  interval?: string
  /** 1 to 500 bars, at most. The route's default is 100. */
  limit?: number
  /** Unix seconds of the last bar. The route's default is now. */
  to?: number
}

export function priceHistoryRequest(input: PriceHistoryInput): AgentRequest {
  return {
    method: "GET",
    path: `/api/v1/markets/${enc(input.chain ?? "solana")}/${enc(input.mint)}/candles${query([
      ["interval", input.interval],
      ["limit", input.limit],
      ["to", input.to],
    ])}`,
  }
}

export function forensicsRequest(chain: string, mint: string): AgentRequest {
  return { method: "GET", path: `/api/v1/markets/${enc(chain)}/${enc(mint)}/forensics` }
}

export interface CopycatsInput {
  limit?: number
  minCopies24h?: number
  stage?: "final_stretch" | "graduated" | "all"
}

/** Tokens near or past graduation whose ticker other tokens are copying (the vamp candidates read). */
export function copycatsRequest(input: CopycatsInput = {}): AgentRequest {
  return {
    method: "GET",
    path: `/api/v1/markets/vamp-candidates${query([
      ["limit", input.limit],
      ["minCopies24h", input.minCopies24h],
      ["stage", input.stage],
    ])}`,
  }
}

/** Candle's token search by name, ticker or address: the same read as the search box on candle.tv. */
export function findTokenRequest(text: string, limit?: number): AgentRequest {
  if (text.trim().length < 2) throw new AgentRequestError("Search text must be at least 2 characters.")
  return {
    method: "GET",
    path: `/api/v1/search${query([
      ["q", text],
      ["limit", limit],
    ])}`,
  }
}
