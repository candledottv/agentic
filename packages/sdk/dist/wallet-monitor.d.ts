/**
 * Dependency-free Candle wallet monitoring read aggregator and single-writer client (Phase 3A).
 *
 * Wallet monitoring spans two distinct subscriptions with separate authoritative stores and
 * single-writer boundaries:
 *
 * 1. Watchlist and webhooks (Agent API `/api/v1/agent/tracked-wallets`, Railway Postgres):
 *    Owns labels, adds, removals, `/bulk` paste imports, and `/from-holdings`. Preserves Free,
 *    Privy sessions, and eligible `cndl_live_` / `cndl_test_` keys. Keyed reads require
 *    `account:read` or `launch:write`; keyed edits require `launch:write`. Uses the returned
 *    `max` (currently 200).
 *
 * 2. Follows and personal signals (Candle Data `/v1/me/follows`, `/v1/me/limits`,
 *    `/v1/me/signals/events`, `wallet-track-fsn1` Postgres):
 *    Owns `candle_follows`, admission, pauses (`capacity`, `budget`, `plan`, `plumbing`), and
 *    deletion. Requires Pro or Max with a production `cndl_live_` key. Uses `/v1/me/limits` for
 *    effective caps (25 Pro / 1,000 Max plus account overrides).
 *
 * Read-time aggregation joins both owners by chain and normalized wallet address (preserving
 * Solana base58 case and normalizing EVM/Hood addresses to lowercase) only when both credentials
 * are known to belong to one Candle account: the Agent account comes from the watchlist response's
 * `X-Candle-Account-Id` header (`/wallets/embedded` only on hosts that omit it), the Data account
 * from the follows rows or from reusing the Agent credential. Otherwise `join` is `unavailable`
 * with a reason, nothing is merged, and the follows read is reported under its own credential.
 * Writes NEVER mirror across lists or infer consent. When one owner is unavailable or plan-gated,
 * its state is marked explicitly (`unknown` or `plan_gated`, distinct from empty) while retaining
 * successful results from the available owner.
 *
 * Shared leaf module imported directly by SDK, CLI, and MCP by relative source path.
 */
import { type CandleDataAuthHeader, type HaccChain, type HaccCreateFollowResponse, type HaccFollowHeat, type HaccFollowPausedReason, type HaccFollowRow, type HaccMeLimits } from "./hacc";
export declare const MONITORED_CHAINS: readonly ["solana", "hood"];
export type MonitoredChain = HaccChain;
/** Documented default caps; runtime reads always prefer the owner-returned `max` / `/v1/me/limits`. */
export declare const WATCHLIST_DEFAULT_MAX = 200;
export declare const FOLLOWS_PRO_DEFAULT_CAP = 25;
export declare const FOLLOWS_MAX_DEFAULT_CAP = 1000;
export declare const WATCHLIST_CALL_TIMEOUT_MS = 10000;
export type NormalizedMonitoredAddress = {
    ok: true;
    address: string;
} | {
    ok: false;
    reason: "empty" | "bad_solana_address" | "bad_evm_address";
};
export declare function isMonitoredChain(value: unknown): value is MonitoredChain;
/**
 * Normalizes a monitored wallet address by chain.
 * - Solana base58 preserves exact case (case is significant in base58).
 * - Hood/EVM lowercases 0x hex addresses (EIP-55 mixed case is checksum-only).
 */
export declare function normalizeMonitoredAddress(chain: MonitoredChain, raw: string): NormalizedMonitoredAddress;
/** Normalizes a Candle account address for verified-account equality checks. */
export declare function normalizeAccountAddress(raw: string): string;
/** Canonical chain-qualified join key for wallet monitoring reads and deduplication. */
export declare function monitoredWalletKey(chain: MonitoredChain, normalizedAddress: string): string;
/** One watchlist row returned by `GET /api/v1/agent/tracked-wallets`. */
export interface WatchlistEntry {
    id: string;
    chain: MonitoredChain;
    address: string;
    label?: string;
    createdAt: number;
    /** Optional account stamp when supplied by an adapter; checked against verified account when present. */
    userAddress?: string;
}
/** `GET /api/v1/agent/tracked-wallets` response. */
export interface WatchlistListResponse {
    success: true;
    wallets: WatchlistEntry[];
    max: number;
    /** Candle account the host resolved for this credential (`X-Candle-Account-Id`), when it sends one. */
    account?: string;
}
/** `POST /api/v1/agent/tracked-wallets` input. */
export interface WatchlistAddInput {
    chain: MonitoredChain;
    address: string;
    label?: string;
}
/** `POST /api/v1/agent/tracked-wallets` response. */
export interface WatchlistAddResponse {
    success: true;
    id: string;
    created: boolean;
    address: string;
}
/** `POST /api/v1/agent/tracked-wallets/bulk` input. */
export interface WatchlistBulkImportInput {
    chain: MonitoredChain;
    text: string;
    label?: string;
}
/** One rejected line from `POST /api/v1/agent/tracked-wallets/bulk`. */
export interface WatchlistBulkRejectedRow {
    line: number;
    raw: string;
    reason: string;
}
/** `POST /api/v1/agent/tracked-wallets/bulk` response. */
export interface WatchlistBulkImportResponse {
    success: true;
    added: number;
    alreadyWatched: number;
    skipped: number;
    found: number;
    duplicates: number;
    truncated: boolean;
    rejected: WatchlistBulkRejectedRow[];
    max: number;
}
/** `POST /api/v1/agent/tracked-wallets/from-holdings` input. */
export interface WatchlistFromHoldingsInput {
    mints: readonly string[];
}
/** `POST /api/v1/agent/tracked-wallets/from-holdings` response. */
export interface WatchlistFromHoldingsResponse {
    success: true;
    added: number;
    alreadyWatched: number;
    skipped: number;
    resolved: number;
    max: number;
}
/** Structured error thrown by the Agent watchlist HTTP client. */
export declare class WatchlistApiError extends Error {
    readonly status: number;
    readonly code: string;
    readonly body?: unknown | undefined;
    readonly route?: string | undefined;
    constructor(message: string, status: number, code: string, body?: unknown | undefined, route?: string | undefined);
}
/** Auth configuration for the Agent watchlist endpoints (API key or Privy session bearer token). */
export type WatchlistAuth = {
    kind: "apiKey";
    apiKey: string;
} | {
    kind: "bearer";
    token: string;
};
export interface WatchlistClientOptions {
    apiUrl: string;
    auth: WatchlistAuth;
    fetch?: typeof fetch;
    timeoutMs?: number;
}
export interface WatchlistClient {
    whoami(): Promise<{
        account: string;
        username: string | null;
    }>;
    list(): Promise<WatchlistListResponse>;
    add(input: WatchlistAddInput): Promise<WatchlistAddResponse>;
    importBulk(input: WatchlistBulkImportInput): Promise<WatchlistBulkImportResponse>;
    addFromHoldings(input: WatchlistFromHoldingsInput): Promise<WatchlistFromHoldingsResponse>;
    remove(id: string): Promise<{
        success: true;
    }>;
}
/**
 * Parses `GET /api/v1/agent/tracked-wallets` rows defensively, skipping malformed items and
 * preserving chain-aware address normalization (Solana exact case, Hood lowercase).
 * Shared by the wallet monitor aggregator and CLI core signal filtering.
 */
export declare function parseWatchlistRows(body: unknown): WatchlistEntry[] | undefined;
/** Creates a single-writer HTTP client for Agent `/api/v1/agent/tracked-wallets`. */
export declare function createWatchlistClient(options: WatchlistClientOptions): WatchlistClient;
export type WatchlistFailureReason = "unavailable" | "unauthorized" | "scope_missing" | "account_mismatch" | "account_unverified";
export type FollowsGateReason = "plan_required" | "test_key_unsupported" | "production_key_required";
export type FollowsFailureReason = "unavailable" | "unauthorized" | "account_mismatch" | "account_unverified";
export type WatchlistOwnerStatus = {
    status: "available";
    used: number;
    max: number;
} | {
    status: "unknown";
    reason: WatchlistFailureReason;
    error: string;
    statusCode?: number;
    used: null;
    max: null;
};
export type FollowsOwnerStatus = {
    status: "available";
    plan: string | null;
    used: number;
    cap: number | null;
    liveCount: number;
    pausedCount: number;
    limitsStatus: "available" | "unknown";
    limits?: HaccMeLimits;
} | {
    status: "plan_gated";
    plan: string | null;
    reason: FollowsGateReason;
    error: string;
    used: number | null;
    cap: number | null;
    liveCount: null;
    pausedCount: null;
    limitsStatus: "available" | "unknown";
    limits?: HaccMeLimits;
} | {
    status: "unknown";
    plan: string | null;
    reason: FollowsFailureReason;
    error: string;
    statusCode?: number;
    used: null;
    cap: number | null;
    liveCount: null;
    pausedCount: null;
    limitsStatus: "available" | "unknown";
    limits?: HaccMeLimits;
};
export type WatchlistSubscriptionState = {
    state: "subscribed";
    id: string;
    label: string | null;
    createdAt: number;
} | {
    state: "not_subscribed";
} | {
    state: "unknown";
    reason: WatchlistFailureReason;
};
export type FollowsSubscriptionState = {
    state: "subscribed";
    id: number;
    walletId: number;
    heat: HaccFollowHeat;
    pausedReason: HaccFollowPausedReason | null;
    pausedAt: string | null;
    createdAt: string;
} | {
    state: "not_subscribed";
} | {
    state: "plan_gated";
    reason: FollowsGateReason;
} | {
    state: "unknown";
    reason: FollowsFailureReason;
};
export interface MonitoredWalletEntry {
    chain: MonitoredChain;
    /** Normalized wallet address: Solana exact base58 case, Hood/EVM lowercase. */
    address: string;
    /** Canonical `${chain}:${address}` join key. */
    key: string;
    /** Watchlist label when subscribed on Agent watchlist, else null. */
    label: string | null;
    watchlist: WatchlistSubscriptionState;
    follows: FollowsSubscriptionState;
}
export type WalletMonitoringJoinFailure = "agent_account_unknown" | "data_account_unknown" | "account_mismatch" | "watchlist_unavailable" | "follows_unavailable";
/** A Candle Data read that could not be attributed to the snapshot account, reported under its own credential. */
export interface UnjoinedFollowsRead {
    /** Candle account the follows rows name, or null when no row named one. */
    account: string | null;
    owner: FollowsOwnerStatus;
    wallets: MonitoredWalletEntry[];
}
export type WalletMonitoringJoin = {
    status: "joined";
    account: string;
} | {
    status: "unavailable";
    reason: WalletMonitoringJoinFailure;
    error: string;
    follows?: UnjoinedFollowsRead;
};
export interface WalletMonitoringSnapshot {
    /** Agent account (watchlist header, trusted session, or whoami), or the follows' account when the watchlist failed. */
    account: string | null;
    /** True when the account identity was verified through Agent identity or explicit session context. */
    accountVerified: boolean;
    owners: {
        watchlist: WatchlistOwnerStatus;
        follows: FollowsOwnerStatus;
    };
    /** Every row here belongs to `account`; rows from both owners are merged only when `join` is `joined`. */
    wallets: MonitoredWalletEntry[];
    join: WalletMonitoringJoin;
}
export type WatchlistReadInput = {
    ok: true;
    wallets: readonly WatchlistEntry[];
    max: number;
    account?: string | null;
} | {
    ok: false;
    reason: WatchlistFailureReason;
    error: string;
    statusCode?: number;
};
export type FollowsReadInput = {
    ok: true;
    follows: readonly HaccFollowRow[];
    limits?: HaccMeLimits | null;
} | {
    ok: false;
    gated: true;
    reason: FollowsGateReason;
    error: string;
    limits?: HaccMeLimits | null;
} | {
    ok: false;
    gated?: false;
    reason: FollowsFailureReason;
    error: string;
    statusCode?: number;
    limits?: HaccMeLimits | null;
};
export interface AggregateWalletMonitoringInput {
    /** Agent account from a trusted session or the whoami fallback. */
    verifiedAccount?: string | null;
    watchlist: WatchlistReadInput;
    follows: FollowsReadInput;
    /** True when the Data read reused the Agent credential, so the Data account is the Agent account. */
    sharedCredential?: boolean;
}
/** Applies a wallet filter (for example one chain) to a join's separately reported follows. */
export declare function filterJoinWallets(join: WalletMonitoringJoin, keep: (wallet: MonitoredWalletEntry) => boolean): WalletMonitoringJoin;
/**
 * Pure read-time join across Agent watchlist rows and Candle Data follows rows.
 *
 * Enforces:
 * - Attribution: `wallets` only holds rows verified for `account`; the two owners are merged only
 *   when the Agent account and the Data account are both known and equal (`join.status: "joined"`).
 *   Otherwise a successful follows read is reported under its own credential in `join.follows`.
 * - Chain-aware address normalization (Solana base58 case preserved; Hood/EVM lowercased).
 * - Explicit `unknown` / `plan_gated` states when either owner is unavailable or tier-gated.
 */
export declare function aggregateWalletMonitoring(input: AggregateWalletMonitoringInput): WalletMonitoringSnapshot;
export type ReconciledWatchlistAddResult = {
    reconciled: true;
    alreadyInDesiredState: true;
    entry: WatchlistEntry;
} | {
    reconciled: true;
    alreadyInDesiredState: false;
    response: WatchlistAddResponse;
};
export type ReconciledWatchlistRemoveResult = {
    reconciled: true;
    alreadyInDesiredState: true;
    id: string | null;
} | {
    reconciled: true;
    alreadyInDesiredState: false;
    id: string;
};
export type ReconciledFollowAddResult = {
    reconciled: true;
    alreadyInDesiredState: true;
    follow: HaccFollowRow;
} | {
    reconciled: true;
    alreadyInDesiredState: false;
    response: HaccCreateFollowResponse;
};
export type ReconciledFollowRemoveResult = {
    reconciled: true;
    alreadyInDesiredState: true;
    id: number | null;
} | {
    reconciled: true;
    alreadyInDesiredState: false;
    id: number;
};
export interface WalletMonitorClientOptions {
    /** Candle Agent API base URL (e.g. `https://api.alpha.candle.tv`). */
    apiUrl: string;
    /** Candle Data API base URL (HTTPS only; defaults to `CANDLE_DATA_DEFAULT_URL`). */
    dataApiUrl?: string;
    /** Agent API key (`cndl_live_...` or `cndl_test_...`). Ignored if `agentAuth` is explicitly provided. */
    apiKey?: string;
    /** Explicit Agent auth (API key or Privy session bearer token). */
    agentAuth?: WatchlistAuth;
    /** Explicit Data API key override (defaults to `apiKey` when `cndl_live_`). Never falls back across accounts. */
    dataApiKey?: string;
    /** Data auth header mode. Defaults to `"x-api-key"`. */
    dataAuthHeader?: CandleDataAuthHeader;
    /** Verified Candle account supplied by a trusted session/BFF caller (skips `/wallets/embedded` lookup). */
    verifiedAccount?: string;
    /** Injectable fetch for Agent API calls. */
    fetch?: typeof fetch;
    /** Optional separate fetch for Candle Data calls (defaults to `fetch`). */
    dataFetch?: typeof fetch;
    /** Request timeout in ms. */
    timeoutMs?: number;
}
export interface WalletMonitorClient {
    /** Read-time aggregated view across Agent watchlist and Candle Data follows + limits. */
    read(): Promise<WalletMonitoringSnapshot>;
    /** Read-time view filtered to one chain + wallet address (preserving Solana case, normalizing Hood). */
    getWallet(chain: MonitoredChain, address: string): Promise<{
        account: string | null;
        accountVerified: boolean;
        owners: WalletMonitoringSnapshot["owners"];
        wallet: MonitoredWalletEntry;
        join: WalletMonitoringJoin;
    }>;
    /** Single-writer operations owned exclusively by Agent `/api/v1/agent/tracked-wallets`. */
    watchlist: {
        list(): Promise<WatchlistListResponse>;
        add(input: WatchlistAddInput): Promise<WatchlistAddResponse>;
        importBulk(input: WatchlistBulkImportInput): Promise<WatchlistBulkImportResponse>;
        addFromHoldings(input: WatchlistFromHoldingsInput): Promise<WatchlistFromHoldingsResponse>;
        remove(id: string): Promise<{
            success: true;
        }>;
        /** Reconciles with Agent watchlist before issuing a retry write; coalesces concurrent calls per wallet. */
        reconcileAdd(input: WatchlistAddInput): Promise<ReconciledWatchlistAddResult>;
        /** Reconciles with Agent watchlist before issuing a retry delete; coalesces concurrent calls per wallet/id. */
        reconcileRemove(target: {
            id: string;
        } | {
            chain: MonitoredChain;
            address: string;
        }): Promise<ReconciledWatchlistRemoveResult>;
    };
    /** Single-writer operations owned exclusively by Candle Data `/v1/me/follows` and `/v1/me/limits`. */
    follows: {
        limits(): Promise<HaccMeLimits>;
        list(): Promise<HaccFollowRow[]>;
        add(input: {
            chain: HaccChain;
            address: string;
        }): Promise<HaccCreateFollowResponse>;
        remove(id: number): Promise<void>;
        /** Reconciles with Data follows before issuing a retry write; coalesces concurrent calls per wallet. */
        reconcileAdd(input: {
            chain: HaccChain;
            address: string;
        }): Promise<ReconciledFollowAddResult>;
        /** Reconciles with Data follows before issuing a retry delete; coalesces concurrent calls per wallet/id. */
        reconcileRemove(target: {
            id: number;
        } | {
            chain: HaccChain;
            address: string;
        }): Promise<ReconciledFollowRemoveResult>;
    };
}
/**
 * Creates a wallet monitoring client that aggregates reads from both Agent watchlist and Candle
 * Data follows while keeping every write strictly single-writer (never mirroring writes or
 * sending `X-Hacc-Pay: x402`).
 */
export declare function createWalletMonitorClient(options: WalletMonitorClientOptions): WalletMonitorClient;
//# sourceMappingURL=wallet-monitor.d.ts.map