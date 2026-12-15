/**
 * Unified dependency-free Candle Data client (`createCandleDataClient`).
 *
 * Composes Candle Data (`hacc.ts`), Strategy Lab (`lab.ts`), and Signal Records
 * (`signal-records.ts`) behind one client with one endpoint, one auth header mode
 * (defaulting to `x-api-key`), shared cross-origin redirect protection, and local
 * missing/test-key checks before authenticated calls.
 */
import { type CandleDataAuthHeader, type HACC_PAY_X402, type HaccClient, type HaccWebSocketFactory, type X402Offer } from "./hacc";
import { type LabClient } from "./lab";
import { type SignalRecordsClient } from "./signal-records";
export interface CandleDataTransportOptions {
    /** Explicit Candle Data base URL override (HTTPS only). Defaults to {@link CANDLE_DATA_DEFAULT_URL}. */
    apiUrl?: string;
    /** Auth header mode. Defaults to `"x-api-key"` on `createCandleDataClient` and `CandleClient.data`. */
    authHeader?: CandleDataAuthHeader;
    /** Injectable fetch for Candle Data requests. */
    fetch?: typeof fetch;
    /** Optional custom WebSocket factory for Candle Data streams. */
    webSocket?: HaccWebSocketFactory;
    /** Timeout per Candle Data HTTP request in ms. */
    callTimeoutMs?: number;
    /** Timeout per Signal Records HTTP request in ms (defaults to `callTimeoutMs` or `SIGNAL_RECORDS_TIMEOUT_MS`). */
    signalRecordsTimeoutMs?: number;
    /** Waits between stream reconnects or lab replay polls (primarily for tests). */
    sleep?: (ms: number) => Promise<void>;
    /** Clock for stream health and lab replay polling (primarily for tests). */
    now?: () => number;
    /**
     * `"x402"` asks Candle Data for a payment offer past a plan's daily cap (`X-Hacc-Pay: x402`).
     * Asking pays nothing by itself: an offer still needs `onPaymentRequired`.
     */
    pay?: typeof HACC_PAY_X402;
    /** Optional x402 overflow callback for Data endpoints. */
    onPaymentRequired?: (offer: X402Offer) => Promise<string | null>;
}
export interface CandleDataClientOptions extends CandleDataTransportOptions {
    /** Production Candle API key (`cndl_live_...`). Optional at construction; required before authenticated calls. */
    apiKey?: string;
}
/** Strategy Lab operations plus Lab export endpoints under `client.data.lab`. */
export type CandleDataLabClient = HaccClient["lab"] & LabClient;
/** Unified Candle Data client returned by `createCandleDataClient` and exposed as `CandleClient.data`. */
export interface CandleDataClient extends Omit<HaccClient, "lab"> {
    /** Strategy Lab status, replays, runners, edges, and exports. */
    lab: CandleDataLabClient;
    /** Public measured signal scorecard and per-signal records (authenticated, Free+). */
    signalRecords: SignalRecordsClient;
}
export declare function createCandleDataClient(options?: CandleDataClientOptions): CandleDataClient;
//# sourceMappingURL=candle-data.d.ts.map