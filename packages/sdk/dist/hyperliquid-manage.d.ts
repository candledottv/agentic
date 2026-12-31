/**
 * Hyperliquid phase 1 D (BE-1584, spec 2026-10-17-hyperliquid-phase1-d-management-actions-design.md,
 * sections 3, 6 and 8): the two multi-step management plans, post-open take-profit / stop-loss
 * changes and flatten, run the same way by every Candle surface.
 *
 * Neither is a new signer or a single venue action. Each step is one ordinary Candle build (a
 * targeted cancel, a reducing trigger, a reducing IOC close), checked by `verifyPerpsBuildAgainstVenue`
 * against this machine's own read of Hyperliquid, signed through the relay, submitted to
 * Hyperliquid from here, and judged on the venue's answer per leg. A step that is not confirmed
 * stops what depends on it; nothing is retried in a loop, no compensating order is ever placed, and
 * an incomplete plan is reported as incomplete with every confirmed effect and every remaining
 * target named.
 *
 * `packages/cli/src/hyperliquid-manage.ts` and `packages/mcp/src/hyperliquid-manage.ts` are
 * byte-identical copies of this file (drift tests enforce it). The signing and market helpers it
 * imports are copied the same way.
 */
import { type HyperliquidNetwork, type HyperliquidTypedData, type HyperliquidWalletSnapshot } from "./hyperliquid";
import { type PerpsDexTerms } from "./hyperliquid-markets";
/** At most this many signed steps per invocation (spec D, section 8); the caller invokes again. */
export declare const PERPS_FLATTEN_MAX_STEPS = 100;
export type PerpsStepStatus = "planned" | "built" | "submitted" | "confirmed" | "rejected" | "unknown" | "skipped";
export interface PerpsWorkflowPreview extends Record<string, unknown> {
    terms?: PerpsDexTerms;
}
export type PerpsBuildReview = (step: PerpsWorkflowStep, preview: PerpsWorkflowPreview) => Promise<boolean>;
/** One step of a plan, as it ended. `exchangeBody` is kept whenever a signature exists but did not settle. */
export interface PerpsWorkflowStep {
    step: number;
    kind: "cancel" | "attach" | "close";
    coin: string;
    leg?: "tp" | "sl";
    target: {
        oid: number;
        cloid: string | null;
    } | null;
    perpOrderId: string | null;
    nonce: number | null;
    /** The new order's cloid (an attach or a close), when it has one. */
    cloid: string | null;
    status: PerpsStepStatus;
    /** The build's disclosures, including venue terms and fee warning; retained in every mode. */
    preview?: PerpsWorkflowPreview;
    detail?: string;
    signature?: string;
    exchange?: unknown;
    exchangeBody?: unknown;
    /** A close: what the venue reports filled, and what of the planned size is left. */
    filledSz?: string;
    remainingSz?: string;
    /** What the pre-sign check rested on, when it was not the usual read (a close checked against the mark). */
    note?: string;
}
export interface PerpsWorkflowResult {
    operation: "tpsl" | "flatten";
    walletId: string;
    address: string;
    network: HyperliquidNetwork;
    /** Epoch ms of the last venue read this result rests on. */
    readAt: number;
    /** True only when every step settled as planned and, for flatten, a final read showed nothing left. */
    complete: boolean;
    steps: PerpsWorkflowStep[];
    /** What is still open: targets not acted on, positions not closed, legs not placed. */
    remaining: Record<string, unknown>[];
    warnings: string[];
    /** Flatten: the exchanges this run cancelled and closed on (`all`, or `main-perps`). */
    scope?: PerpsFlattenScope;
    /**
     * Flatten: the whole account, whatever the scope: true when the final read of every perp exchange
     * shows no perps position or order, false when anything is open on any of them, null when nothing is
     * known to be open but some exchange (or the builder-exchange list) went unread. `complete` covers
     * the run's scope only.
     */
    accountFlat?: boolean | null;
    /** Flatten: every exchange the final read could not read (`dex` null: the builder-exchange list itself), in scope or not. */
    unread?: PerpsFlattenUnread[];
    /** Flatten: the Hyperliquid request weight this run counted, every read and submit included. */
    weight?: number;
    /** Take-profit / stop-loss legs on the venue that Candle did not build: listed, never touched. */
    unowned?: {
        leg: "tp" | "sl";
        oid: number;
        cloid: string | null;
        triggerPx: string | null;
    }[];
    /** Flatten: the spot orders resting at the last read, left as they are. */
    spotOrders?: HyperliquidWalletSnapshot["spotOrders"];
    /** Flatten: the outcome-market (HIP-4, `#<n>`) orders resting at the last read, left as they are: not perps. */
    outcomeOrders?: HyperliquidWalletSnapshot["spotOrders"];
}
/** A refusal before anything was signed: the plan could not be made safely. */
export declare class PerpsWorkflowError extends Error {
    readonly code: string;
    readonly details: Record<string, unknown>;
    constructor(code: string, message: string, details?: Record<string, unknown>);
}
type Fetcher = (url: string, init?: RequestInit) => Promise<{
    ok: boolean;
    status?: number;
    text(): Promise<string>;
    headers?: {
        get(name: string): string | null;
    };
}>;
/**
 * What a surface supplies. `build` posts one Candle build and returns its body, or throws an Error
 * carrying the Candle `code`; `read` gets one Candle read. `sign` asks the relay for one signature.
 * `confirm` sees the whole plan once, before the first signature; a surface whose caller already
 * expressed intent (an SDK or MCP call) passes none, and never invents a prompt.
 */
export interface PerpsWorkflowIo {
    network: HyperliquidNetwork;
    walletId: string;
    address: string;
    builder: string;
    keyReduceOnly: boolean;
    fetcher: Fetcher;
    now: () => number;
    build(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>>;
    read(path: string): Promise<Record<string, unknown>>;
    sign(typedData: HyperliquidTypedData): Promise<string>;
    /** `no-submit` builds and checks the first step only; `sign-only` signs the first step only. */
    mode: "submit" | "no-submit" | "sign-only";
    confirm?(plan: {
        steps: PerpsWorkflowStep[];
        warnings: string[];
    }): Promise<boolean>;
    /**
     * BE-3755 (scope 4): called for every built step, after the venue check and before anything is
     * signed, with the build's own preview (the market's dex, oracle, deployer, margin, collateral and
     * venue fee, and any fee warning). False declines the step: nothing is signed or submitted.
     * No-submit returns the preview without invoking the hook. Agent callers may omit this hook;
     * their invocation expresses intent, and the result still retains every built step's preview.
     */
    reviewBuild?: PerpsBuildReview;
    /** A random 16-byte cloid. */
    cloid(): string;
    /** Flatten on a shared IP (hosted MCP): the budget its order reads on exchanges with no position wait on. */
    budget?: PerpsFlattenBudget;
}
export interface PerpsTpslParams {
    coin: string;
    takeProfit?: string;
    stopLoss?: string;
    removeTp?: boolean;
    removeSl?: boolean;
    /** Which tracked leg to change or remove when more than one matches. */
    targetTp?: string;
    targetSl?: string;
    /**
     * Keep newly attached protection's fills out of the public activity stream (BE-3769).
     * A hidden attach must echo `hide: true` before the client signs it.
     */
    hide?: boolean;
}
/** Why a TP/SL request cannot be planned, before anything is read, or null. */
export declare function perpsTpslParamsProblem(p: PerpsTpslParams): string | null;
/**
 * Attach, change or remove the coin's take-profit and stop-loss. A change is explicit
 * cancel-and-replace: the old leg is canceled and seen gone, the position and mark are read again,
 * and only then is the new leg built; the protection gap between is named in the warnings. A cancel
 * that is not confirmed places no replacement; a replacement that fails leaves the old leg canceled
 * and the result incomplete. Omitting a leg never touches it. Legs Candle did not build are listed
 * and never overwritten; several matching tracked legs need an explicit target.
 */
export declare function runPerpsTpsl(io: PerpsWorkflowIo, params: PerpsTpslParams): Promise<PerpsWorkflowResult>;
/** `all`: the main perp exchange and every builder-deployed (HIP-3) one. `main-perps`: the main one only. */
export type PerpsFlattenScope = "all" | "main-perps";
export declare const PERPS_FLATTEN_SCOPES: readonly PerpsFlattenScope[];
/**
 * At most this much Hyperliquid request weight a flatten run spends, its final read included.
 * Hyperliquid allows 1,200 a minute per IP; the rest is left to everything else on that IP.
 */
export declare const PERPS_FLATTEN_MAX_WEIGHT = 1100;
/**
 * Hyperliquid's weight for one request (its rate-limit page): an `/exchange` action is
 * 1 + floor(batch / 40); an `/info` read is 2 for the types in `INFO_WEIGHT_2`, 60 for `userRole`
 * and 20 for every other type. Fills and funding reads also add weight per row; flatten makes none.
 */
export declare function hyperliquidRequestWeight(url: string, body: unknown): number;
/** The weight a flatten counted, every read and submit it made. Shared by the reads that chose its wallet. */
export interface PerpsWeightMeter {
    used: number;
}
/**
 * A budget shared by flatten runs on one IP (hosted MCP): it is told every request's weight, and it
 * is asked only before reading the orders of an exchange where the wallet holds no position. It never
 * holds back a positions read, nor the order read, cancels and closes on an exchange with a position.
 */
export interface PerpsFlattenBudget {
    /** Told each request's table weight before it is sent; a budget that counts upstream itself leaves it out. */
    spend?(weight: number): void;
    admit(weight: number): {
        ok: true;
    } | {
        ok: false;
        retryAfterMs: number;
    };
}
/**
 * A transport that answers a request from a shared copy (hosted MCP: the API's own recent
 * `perpDexs` or market list) names the weight it actually sent upstream in this header, 0 for a copy.
 */
export declare const PERPS_WEIGHT_HEADER = "x-candle-hyperliquid-weight";
/** Why a row the scan saw is left as it is. */
export type PerpsFlattenUntouched = "scope" | "collateral" | "unclassified" | "unread";
export interface PerpsFlattenPosition {
    /** "" is the main perp exchange; any other is a builder dex. */
    dex: string;
    coin: string;
    side: "long" | "short";
    size: string;
    szi: string;
    touched: boolean;
    reason?: PerpsFlattenUntouched;
}
export interface PerpsFlattenOrder {
    dex: string;
    coin: string;
    oid: number;
    cloid: string | null;
    side: "buy" | "sell";
    size: string;
    limitPx: string;
    triggerPx: string | null;
    tpsl: "tp" | "sl" | null;
    /** Hyperliquid's own name for the order type, as it gave it (display only; a cancel needs none). */
    orderType: string | null;
    reduceOnly: boolean;
    touched: boolean;
    reason?: PerpsFlattenUntouched;
}
/** An exchange a read could not reach. `dex` null: the builder-exchange list itself (`perpDexs`). */
export interface PerpsFlattenUnread {
    dex: string | null;
    error: string;
    /** Set when a shared read budget held the read back: when to try again. */
    retryAfterMs?: number;
}
/** What a flatten would touch, read now and nothing built (`candle_perps_flatten_plan`, the CLI's prompt). */
export interface PerpsFlattenPlan {
    operation: "flatten-plan";
    scope: PerpsFlattenScope;
    walletId: string;
    address: string;
    network: HyperliquidNetwork;
    readAt: number;
    /** Every exchange read, "" for the main one. */
    dexes: string[];
    positions: PerpsFlattenPosition[];
    orders: PerpsFlattenOrder[];
    spotOrders: HyperliquidWalletSnapshot["spotOrders"];
    /** Outcome-market (HIP-4) orders resting on the wallet: left as they are, not perps. */
    outcomeOrders: HyperliquidWalletSnapshot["spotOrders"];
    unread: PerpsFlattenUnread[];
    /** The whole account as read now, whatever the scope: as `PerpsWorkflowResult.accountFlat`. */
    accountFlat: boolean | null;
    /** The signed steps a run would plan (a cancel per touched order, a close per touched position). */
    steps: number;
    maxSteps: number;
    warnings: string[];
    weight: number;
}
export interface PerpsFlattenParams {
    scope?: PerpsFlattenScope;
    /** A scan of this wallet made moments ago (choosing the wallet); used when fresh, else read again. */
    scan?: PerpsFlattenScan;
    /** The meter the scan that chose the wallet counted on, so this run's cap covers it. */
    meter?: PerpsWeightMeter;
    /** How to reach what a main-perps run leaves elsewhere, in the caller's words. */
    widerScope?: string;
}
interface ExchangeRead {
    dex: string;
    base: number;
    state?: unknown;
    open?: unknown;
    market?: unknown;
    marketAt?: number;
    snapshot?: HyperliquidWalletSnapshot;
    error?: string;
    heldMs?: number;
    /** Whether the orders read is this run's own after its last step there, or the scan's. */
    actedOn?: boolean;
}
/** One flatten scan: every exchange's positions and orders, and market lists where something is open. */
export interface PerpsFlattenScan {
    address: string;
    scope: PerpsFlattenScope;
    readAt: number;
    dexes: {
        name: string;
        index: number;
    }[] | null;
    dexesError?: string;
    exchanges: ExchangeRead[];
}
interface FlattenCtx {
    fetcher: Fetcher;
    network: HyperliquidNetwork;
    address: string;
    now: () => number;
    meter: PerpsWeightMeter;
    budget?: PerpsFlattenBudget;
}
/**
 * A fetcher that counts each request's weight on `meter` (and tells `budget`) before sending it, so
 * parallel reads never pass a cap, then corrects the count to `PERPS_WEIGHT_HEADER` when the answer
 * names what was actually sent.
 */
export declare function meteredFetcher(fetcher: Fetcher, meter: PerpsWeightMeter, budget?: PerpsFlattenBudget): Fetcher;
/**
 * Read every exchange's positions (2 each), then its orders (20 each), then the market list (20) of
 * each in-scope exchange where something is open. `perpDexs` (20) names the builder exchanges. There
 * is no all-exchanges order read on Hyperliquid, so this is the least a full answer costs.
 */
export declare function perpsFlattenScan(ctx: FlattenCtx, scope: PerpsFlattenScope, dexes?: PerpsFlattenScan["dexes"]): Promise<PerpsFlattenScan>;
/**
 * What a flatten would touch, read now: every exchange's positions and orders, each marked touched or
 * not and why, the spot orders it leaves, and the exchanges it could not read. Builds, signs and
 * records nothing. The same scan and rules as `runPerpsFlatten`, so the two never disagree.
 */
export declare function planPerpsFlatten(io: Pick<PerpsWorkflowIo, "network" | "walletId" | "address" | "fetcher" | "now" | "budget">, params?: PerpsFlattenParams): Promise<PerpsFlattenPlan>;
/** Whether a wallet holds a perps position or perps order on any exchange the scan read. */
export declare function perpsFlattenHolds(scan: PerpsFlattenScan): boolean;
/** Whether a scan read every exchange (positions and orders), so "holds nothing" is known. */
export declare function perpsFlattenReadAll(scan: PerpsFlattenScan): boolean;
/**
 * Cancel every open perps order and close every perps position on the wallet, exchange by exchange:
 * the main perp exchange, then each builder-deployed one (`scope: "all"`, the default), or the main
 * one alone (`main-perps`, which still reads and names the rest). On each exchange its orders are
 * canceled first, its positions read again, and each position read again before its full reducing IOC
 * close. A final read of every exchange decides `complete` for the scope (no perps position or order
 * left and nothing unread in scope, every step settled) and `accountFlat` for the whole account. An
 * exchange that fails to read, cancel or close stops
 * only itself; an unknown submit or a rate limit stops the run. Bounded at `PERPS_FLATTEN_MAX_STEPS`
 * signed steps and `PERPS_FLATTEN_MAX_WEIGHT` request weight, the final read's weight held in reserve.
 * Every order on a coin the exchange's market list names is cancelled, whatever its type; a row
 * Candle cannot classify is left as it is and named (spec D, section 8: never skipped silently), and
 * the rest of its exchange still closes. An exchange collateralised in anything but USDC is left as
 * it is and named. Spot orders, outcome-market orders, spot balances and vaults are never touched;
 * resting ones are named in `spotOrders` and `outcomeOrders`.
 */
export declare function runPerpsFlatten(io: PerpsWorkflowIo, params?: PerpsFlattenParams): Promise<PerpsWorkflowResult>;
export {};
//# sourceMappingURL=hyperliquid-manage.d.ts.map