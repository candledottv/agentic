/**
 * Dependency-free client for Candle Data public signal records (BE-3411, north-star CL1): the
 * daily scorecard and per-signal measured records at `/v1/public/...`, read with the caller's
 * production Candle key. GET only: nothing here writes, trades or moves funds.
 *
 * Routes, filters and fields follow the generated `docs/openapi.yaml` and the
 * `candle_signal_scorecard`, `candle_signal_records` and `candle_signal_record` entries of
 * `docs/generated/mcp-tools.json` (wallet-track C2, 321723e5).
 *
 * Every answer, success or refusal, carries the fixed line `measure: "Measured record, not a
 * forecast."`. Candle Data sends it on its own record bodies; `withMeasure` sets it on everything
 * else (an auth or server error, an unreadable body, a transport failure) so no rendering is
 * without it.
 *
 * Shared leaf module imported directly by the CLI and MCP server by relative source path.
 */
import { type CandleDataAuthHeader } from "./hacc";
export declare const SIGNAL_RECORDS_DEFAULT_URL = "https://data.candle.tv";
export declare const SIGNAL_RECORDS_TIMEOUT_MS = 10000;
/** The fixed line (north-star spec 5.4). Every output of these reads carries it, exactly. */
export declare const MEASURE = "Measured record, not a forecast.";
export declare const RECORD_SOURCES: readonly ["pattern", "quant_call", "holder_band", "launch_read"];
export type RecordSource = (typeof RECORD_SOURCES)[number];
export declare const RECORDS_LIMIT_MAX = 100;
export declare const SOURCE_ID_MAX = 128;
export type MeasuredBody = Record<string, unknown> & {
    measure: typeof MEASURE;
};
export interface SignalRecordsRefusal {
    /** HTTP status, or 0 when no answer arrived. */
    status: number;
    code: string;
    message: string;
    /** Candle Data's complete body, kept for `--json`; always carries the fixed line. */
    body: MeasuredBody;
}
export type SignalRecordsAnswer = {
    ok: true;
    status: number;
    body: MeasuredBody;
} | {
    ok: false;
    refusal: SignalRecordsRefusal;
};
export interface SignalRecordsQuery {
    source?: RecordSource;
    before?: number;
    limit?: number;
}
export interface SignalRecordsClientOptions {
    apiKey: string;
    /** CANDLE_DATA_URL, CANDLE_HACC_URL or HACC_API_URL; it must be HTTPS, including for local servers. */
    apiUrl?: string;
    /** Auth header format. `createSignalRecordsClient` defaults to `Authorization: Bearer <key>`. */
    authHeader?: CandleDataAuthHeader;
    fetch?: typeof fetch;
    timeoutMs?: number;
}
export interface SignalRecordsClient {
    scorecard(date?: string): Promise<SignalRecordsAnswer>;
    records(query?: SignalRecordsQuery): Promise<SignalRecordsAnswer>;
    record(source: RecordSource, sourceId: string): Promise<SignalRecordsAnswer>;
}
/** The body with the fixed line set, whatever the server sent (an object is kept field for field). */
export declare function withMeasure(body: unknown): MeasuredBody;
/** A calendar day, YYYY-MM-DD, that exists. */
export declare function isScorecardDate(value: string): boolean;
export declare function isRecordSource(value: unknown): value is RecordSource;
/** A local refusal, decided before anything is sent. Same shape as server answers, fixed line included. */
export declare function localRefusal(code: string, message: string): {
    ok: false;
    refusal: SignalRecordsRefusal;
};
export declare function createSignalRecordsClient(options: SignalRecordsClientOptions): SignalRecordsClient;
//# sourceMappingURL=signal-records.d.ts.map