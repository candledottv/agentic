/**
 * The requests an agent's LP, transfers, account clean-up, limit orders and token reads send, built
 * once so the SDK and the MCP put the CLI's own bytes on the wire for the same input. Dependency-free: the MCP
 * imports this file directly. `packages/cli/src/agent-requests.parity.test.ts` runs the CLI's
 * commands, the SDK and the MCP tools against one fake fetch and holds all three to the same
 * method, path and body.
 */
export interface AgentRequest {
    method: "GET" | "POST" | "DELETE";
    path: string;
    body?: Record<string, unknown>;
}
export declare class AgentRequestError extends Error {
    constructor(message: string);
}
/** The id a new LP operation gets when the caller names none, as `candle lp` makes it. */
export declare function newLpTradeId(): string;
/** The id a new transfer gets when the caller names none, as `candle transfer` makes it. */
export declare function newTransferId(): string;
/** The id a new limit order gets when the caller names none. */
export declare function newOrderId(): string;
/** The id a new close of empty token accounts gets when the caller names none. */
export declare function newCloseEmptyId(): string;
export declare const LP_DEFAULT_SLIPPAGE_BPS = 100;
export declare const LP_DEFAULT_PERCENT = 100;
/** Which wallet an LP read covers: the embedded Solana wallet, or a Solana TEE wallet by id. */
export type LpWallet = "embedded" | {
    linkedWalletId: string;
};
export declare function lpPoolsRequest(token: string, page?: number): AgentRequest;
export declare function lpPositionsRequest(wallet?: LpWallet): AgentRequest;
export interface LpAddInput {
    clientTradeId: string;
    pool: string;
    token: string;
    amountRaw: string;
    position?: string;
    slippageBps?: number;
}
export interface LpRemoveInput {
    clientTradeId: string;
    position: string;
    percent?: number;
    slippageBps?: number;
}
export interface LpClaimInput {
    clientTradeId: string;
    position: string;
    /** Sent only when given; the CLI never sends it. */
    slippageBps?: number;
}
/** The embedded wallet's one-shot add: Candle builds, signs, sends and confirms. */
export declare function lpAddRequest(input: LpAddInput): AgentRequest;
export declare function lpRemoveRequest(input: LpRemoveInput): AgentRequest;
export declare function lpClaimRequest(input: LpClaimInput): AgentRequest;
export declare function lpOperationRequest(clientTradeId: string): AgentRequest;
export interface TransferInput {
    chain: string;
    /** A base asset key (SOL, USDC, CNDL, ETH, USDG). Exactly one of asset and mint. */
    asset?: string;
    /** Any other token: an SPL mint or an ERC-20 contract. Exactly one of asset and mint. */
    mint?: string;
    /** Raw base units as a decimal string, or "max" for the whole spendable balance. */
    amountRaw: string;
    to: string;
    clientTransferId: string;
}
/**
 * One transfer from the embedded wallet. The API decides where it may go (the account's own
 * wallets, or an address the owner approved and whose wait has passed) and refuses the rest
 * before anything is signed; nothing here widens or skips that.
 */
export declare function transferRequest(input: TransferInput): AgentRequest;
export declare function transferStatusRequest(clientTransferId: string): AgentRequest;
export declare function withdrawalAddressesRequest(): AgentRequest;
export declare function closeEmptyPreviewRequest(keep?: readonly string[]): AgentRequest;
export declare function closeEmptyRequest(input: {
    clientTradeId: string;
    keep?: readonly string[];
    accounts: readonly string[];
}): AgentRequest;
export declare function closeEmptyJobRequest(clientTradeId: string): AgentRequest;
export type LimitOrderTrigger = "limit" | "stop" | "trailing_stop";
export type LimitOrderStatus = "open" | "triggered" | "executing" | "filled" | "expired" | "cancelled" | "failed";
export type LimitOrderPayer = {
    type: "main";
} | {
    type: "linked";
    linkedWalletId: string;
};
export interface PlaceLimitOrderInput {
    /** The order's identity: the same id and terms replay the placed order; other terms are refused. */
    clientOrderId: string;
    mint: string;
    side: "buy" | "sell";
    /** Raw base units: a buy spends this much of the quote asset, a sell sells this much of the token. */
    amountRaw: string;
    /** Absent means "limit". */
    trigger?: LimitOrderTrigger;
    /** A decimal USD price. Every trigger but a trailing stop takes one. */
    targetPrice?: string;
    /** A trailing stop's retrace in bps, in place of targetPrice. */
    trailBps?: number;
    /** Unix milliseconds, in the future and at most 30 days out. Absolute, so a retry is the same order. */
    expiresAt: number;
    /** Default 100 on the server. */
    maxSlippageBps?: number;
    /**
     * An embedded-wallet order's quote asset id: sol, usdc or cndl on Solana, eth or usdg on Hood. A CNDL
     * order in usdc fills in USDC.
     */
    quoteAsset?: string;
    /**
     * The decimals `amountRaw` was scaled with: the pay asset's on a buy, the token's on a sell. An
     * embedded-wallet order is checked against the server's own figure, at placement and again at the
     * fill; a mismatch places nothing. Required on a CNDL buy in usdc (6). A linked wallet's order is
     * refused with it: send it on the trade that fills that order.
     */
    amountDecimals?: number;
    /** Who pays when it trades: the embedded wallet (the default) or a linked wallet. */
    payer?: LimitOrderPayer;
    /**
     * Keep the order and its fill out of the public activity stream, sent only when true. The embedded
     * wallet's order only: a linked wallet's is refused, since its owner places the trade that fills it.
     */
    hide?: boolean;
}
export declare function placeLimitOrderRequest(input: PlaceLimitOrderInput): AgentRequest;
export declare function listLimitOrdersRequest(opts?: {
    status?: LimitOrderStatus;
    limit?: number;
}): AgentRequest;
export declare function cancelLimitOrderRequest(clientOrderId: string): AgentRequest;
/** Marks a triggered order filled by the agent's own confirmed trade, named by its clientTradeId. */
export declare function fillLimitOrderRequest(clientOrderId: string, clientTradeId: string): AgentRequest;
export interface PriceHistoryInput {
    chain?: string;
    mint: string;
    /** 1m, 5m, 15m, 1h, 4h or 1d. The route's default is 1h. */
    interval?: string;
    /** 1 to 500 bars, at most. The route's default is 100. */
    limit?: number;
    /** Unix seconds of the last bar. The route's default is now. */
    to?: number;
}
export declare function priceHistoryRequest(input: PriceHistoryInput): AgentRequest;
export declare function forensicsRequest(chain: string, mint: string): AgentRequest;
export interface CopycatsInput {
    limit?: number;
    minCopies24h?: number;
    stage?: "final_stretch" | "graduated" | "all";
}
/** Tokens near or past graduation whose ticker other tokens are copying (the vamp candidates read). */
export declare function copycatsRequest(input?: CopycatsInput): AgentRequest;
/** Candle's token search by name, ticker or address: the same read as the search box on candle.tv. */
export declare function findTokenRequest(text: string, limit?: number): AgentRequest;
//# sourceMappingURL=agent-requests.d.ts.map