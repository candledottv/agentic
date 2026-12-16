/**
 * Unified dependency-free Candle Data client (`createCandleDataClient`).
 *
 * Composes Candle Data (`hacc.ts`), Strategy Lab (`lab.ts`), and Signal Records
 * (`signal-records.ts`) behind one client with one endpoint, one auth header mode
 * (defaulting to `x-api-key`), shared cross-origin redirect protection, and local
 * missing/test-key checks before authenticated calls.
 */
import { type CandleDataFirehoseClient, type DataPriceStreamFrame, type DataPricesStreamOptions, type DataSwapStreamFrame, type DataSwapsStreamOptions } from "./firehose-stream";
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
/** Live Solana Firehose status, ring snapshots, WebSocket, and SSE streams under `client.data.firehose`. */
export type CandleDataFirehoseSurface = Pick<CandleDataFirehoseClient, "status" | "swaps" | "flow" | "stream" | "events">;
/** Per-mint Solana live swap WebSocket stream under `client.data.swaps`. */
export interface CandleDataSwapsSurface {
    /** `GET /v1/swaps/stream` per-mint Solana swaps and optional lifecycle events over WebSocket. */
    stream(opts?: DataSwapsStreamOptions): AsyncIterable<DataSwapStreamFrame>;
}
/** Per-mint Solana coalesced price tick WebSocket stream under `client.data.prices`. */
export interface CandleDataPricesSurface {
    /** `GET /v1/prices/stream` per-mint coalesced 250ms price ticks over WebSocket. */
    stream(opts?: DataPricesStreamOptions): AsyncIterable<DataPriceStreamFrame>;
}
/** Unified Candle Data client returned by `createCandleDataClient` and exposed as `CandleClient.data`. */
export interface CandleDataClient extends Omit<HaccClient, "lab"> {
    /** Strategy Lab status, replays, runners, edges, and exports. */
    lab: CandleDataLabClient;
    /** Public measured signal scorecard and per-signal records (authenticated, Free+). */
    signalRecords: SignalRecordsClient;
    /** Solana Firehose status, bounded ring snapshots (`swaps`, `flow`), WebSocket (`stream`), and SSE (`events`). */
    firehose: CandleDataFirehoseSurface;
    /** Per-mint Solana live swap & lifecycle WebSocket stream (`/v1/swaps/stream`). */
    swaps: CandleDataSwapsSurface;
    /** Per-mint Solana live coalesced price tick WebSocket stream (`/v1/prices/stream`). */
    prices: CandleDataPricesSurface;
}
export declare function createCandleDataClient(options?: CandleDataClientOptions): CandleDataClient;
//# sourceMappingURL=candle-data.d.ts.map