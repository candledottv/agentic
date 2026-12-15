/**
 * Dependency-free Candle Data strategy lab client (BE-2038, strategy lab spec R18).
 * Shared leaf module imported directly by the CLI and MCP server by relative source path.
 * Bodies, including refusals and older results without a lead card, are kept unchanged.
 * A caller on a plan past a daily cap gets the 429 `lab_quota`; Candle Data offers x402 only to a
 * client built with `pay: "x402"`, and this client never pays: a 402 is a refusal carrying the offer.
 */
import { type CandleDataAuthHeader, type HaccDatasetManifest } from "./hacc";
export declare const LAB_DEFAULT_URL = "https://data.candle.tv";
export declare const LAB_PATH = "/v1/strategy-lab";
export declare const LAB_CALL_TIMEOUT_MS = 10000;
export declare const LAB_REPLAY_INTERVAL_MS = 5000;
export declare const LAB_REPLAY_TIMEOUT_MS = 660000;
export declare const LAB_MEMBER_FEE_TIMEOUT_MS = 10000;
/**
 * Shared member trade-fee lookup (`GET /api/v1/agent/tier`) used by Strategy Lab replay and slice
 * backtest commands across SDK, CLI, and MCP. Returns `undefined` when unavailable or out of range.
 */
export declare function fetchMemberFeeBps(options: {
    apiUrl: string;
    apiKey: string;
    fetch?: typeof fetch;
    timeoutMs?: number;
}): Promise<number | undefined>;
/** Unified plan access, allowance, and historical coverage summary across Lab status and datasets. */
export interface LabEvaluationAccess {
    plan: string;
    labAllowed: boolean;
    replays: LabAllowance;
    exports: LabAllowance | null;
    activeJobId: LabJobId | null;
    datasetWindowDays: number | null;
    oldestSettledDay: string | null;
    newestSettledDay: string | null;
    bulkHistoryGuidance: string;
}
/**
 * Combines Strategy Lab status with an optional settled-dataset manifest so callers read one
 * definition of plan access, daily allowances, historical coverage, and bulk-history routing.
 */
export declare function summarizeEvaluationAccess(status: LabStatus, datasets?: Pick<HaccDatasetManifest, "window_days" | "oldest_day" | "newest_settled_day"> | null): LabEvaluationAccess;
export type LabRecord = Record<string, unknown>;
export type LabJobId = string | number;
/** One daily allowance: `cap` and `used` are null for a desk key, which has none. */
export interface LabAllowance {
    cap: number | null;
    used: number | null;
    resets_at: string;
}
export interface LabStatus extends LabRecord {
    plan: string;
    allowed: boolean;
    /** Replays and slice backtests started today. */
    replays: LabAllowance;
    /** Export pages served today (ledger, alpha, launch marks): its own allowance, the size of `replays`. */
    exports?: LabAllowance;
    active_job_id: LabJobId | null;
}
export interface LabReplayInput {
    definition: LabRecord;
    from: string;
    to: string;
    asset_ids?: number[];
    cost?: {
        fee_bps_per_side?: number;
        slippage_bps_per_side?: number;
    };
}
export interface LabReplayStarted extends LabRecord {
    job_id: LabJobId;
}
export interface LabReplayJob extends LabReplayStarted {
    status: string;
    error?: string | null;
    result?: LabRecord | null;
}
export interface LabRefusal {
    status: number;
    code: string;
    message: string;
    /** The server's complete body, retained for machine output and future additive fields. */
    body?: unknown;
}
export type LabAnswer<T> = {
    ok: true;
    status: number;
    body: T;
} | {
    ok: false;
    refusal: LabRefusal;
};
export interface LabClientOptions {
    apiKey: string;
    /** Pass CANDLE_DATA_URL, CANDLE_HACC_URL or HACC_API_URL here; it must be HTTPS, including for local servers. */
    apiUrl?: string;
    /** Auth header format. `createLabClient` defaults to `Authorization: Bearer <key>`. */
    authHeader?: CandleDataAuthHeader;
    fetch?: typeof fetch;
    callTimeoutMs?: number;
    /** `"x402"` sends `X-Hacc-Pay: x402`, asking for a payment offer past a plan's cap; it pays nothing. */
    pay?: "x402";
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}
export interface LabClient {
    status(): Promise<LabAnswer<LabStatus>>;
    replay(body: LabReplayInput): Promise<LabAnswer<LabReplayStarted>>;
    replayGet(id: LabJobId): Promise<LabAnswer<LabReplayJob>>;
    replayCancel(id: LabJobId): Promise<LabAnswer<LabRecord>>;
    runners(q?: {
        hours?: number;
        min_wallets?: number;
    }): Promise<LabAnswer<LabRecord>>;
    edges(q?: {
        days?: number;
        min_n?: number;
    }): Promise<LabAnswer<LabRecord>>;
    waitForReplay(id: LabJobId, options?: {
        intervalMs?: number;
        timeoutMs?: number;
    }): Promise<LabAnswer<LabReplayJob>>;
}
export declare function createLabClient(options: LabClientOptions): LabClient;
//# sourceMappingURL=lab.d.ts.map