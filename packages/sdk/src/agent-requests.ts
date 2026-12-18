/**
 * The requests an agent's LP, transfers, account clean-up and token reads send, built once so the
 * SDK and the MCP put the CLI's own bytes on the wire for the same input. Dependency-free: the MCP
 * imports this file directly. `packages/cli/src/agent-requests.parity.test.ts` runs the CLI's
 * commands, the SDK and the MCP tools against one fake fetch and holds all three to the same
 * method, path and body.
 */

export interface AgentRequest {
  method: "GET" | "POST"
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
