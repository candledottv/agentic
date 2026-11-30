/**
 * Dependency-free hacc client for external cndl_ agents (Wave 2 PR 4).
 *
 * Covers the full hacc customer surface at `https://api.hacc.fun` (overridable via
 * `CANDLE_HACC_URL` / `HACC_API_URL`, HTTPS only):
 * - Signals: list (`GET /v1/signals`), catalog (`GET /v1/signals/catalog`), and live streaming
 *   over SSE (`GET /v1/signals/events`) or WebSocket (`GET /v1/signals/stream`), plus personal
 *   rule streaming (`me: true` -> `/v1/me/signals/stream`), with server-side filters, `after_id`
 *   cursor resume, and explicit `gap` frame handling.
 * - Preflight: single (`GET /v1/preflight/:chain/:mint`) and batch (`POST /v1/preflight/batch`,
 *   validated <= 50 items client-side).
 * - Market & Wallet Intel: batch prices, batch token summaries, developer trades, risk reports,
 *   trade fees, funding clusters, leaderboard PnL, and per-token wallet PnL (batch <= 50).
 * - Strategy Lab Export: filtered ledger export (`GET /v1/strategy-lab/ledger-export`) and
 *   90-day alpha-mining export (`GET /v1/strategy-lab/alpha-export`, NDJSON or Parquet, with
 *   a streaming line iterator helper).
 * - x402 overflow hook: optional `onPaymentRequired` callback that receives a parsed `X402Offer`
 *   on HTTP 402 and retries the request once with `X-PAYMENT` (zero secrets handled here; fails
 *   cleanly with typed `PaymentRequiredError` when unhandled).
 *
 * The CLI and MCP server carry byte-identical copies. Copy changes verbatim:
 *   `cp packages/sdk/src/hacc.ts packages/cli/src/hacc.ts`
 *   `cp packages/sdk/src/hacc.ts packages/mcp/src/hacc.ts`
 */
export declare const HACC_DEFAULT_URL = "https://api.hacc.fun";
export declare const HACC_CALL_TIMEOUT_MS = 15000;
export declare const HACC_BATCH_MAX = 50;
export declare const HACC_SIGNALS_LIMIT_MAX = 200;
export declare const HACC_LEDGER_EXPORT_LIMIT_MAX = 500;
export declare const HACC_EXPORT_MAX_DAYS = 90;
export declare const HACC_CHAINS: readonly ["solana", "hood"];
export type HaccChain = (typeof HACC_CHAINS)[number];
export declare const HACC_SIGNAL_PATTERNS: readonly ["confluence", "deployer", "large_move", "dormancy", "intra_book", "new_ticker", "distribution", "kol_mention"];
export type HaccSignalPattern = (typeof HACC_SIGNAL_PATTERNS)[number];
export declare const HACC_CATALOG_PATTERNS: readonly ["confluence", "deployer", "large_move", "dormancy", "intra_book", "new_ticker", "distribution", "kol_mention", "discovery_promote", "discovery_dismiss", "winner_promote"];
export type HaccCatalogPattern = (typeof HACC_CATALOG_PATTERNS)[number];
export declare const HACC_ALPHA_EXPORT_FORMATS: readonly ["ndjson", "parquet"];
export type HaccAlphaExportFormat = (typeof HACC_ALPHA_EXPORT_FORMATS)[number];
export type HaccRecord = Record<string, unknown>;
export interface X402Offer {
    status: 402;
    url: string;
    method: string;
    /** Raw `PAYMENT-REQUIRED` or `X-PAYMENT-REQUIRED` response header, if present. */
    paymentRequiredHeader: string | null;
    /** Decoded JSON offer from the header (base64 JSON) or response body, when available. */
    offer: HaccRecord | null;
    /** Parsed JSON response body (or raw text if non-JSON), when available. */
    body: unknown;
    /** Lowercased response headers. */
    headers: Record<string, string>;
}
export declare class PaymentRequiredError extends Error {
    readonly status = 402;
    readonly code: string;
    readonly offer: X402Offer;
    readonly body: unknown;
    constructor(message: string, offer: X402Offer, code?: string);
}
export declare class HaccApiError extends Error {
    readonly status: number;
    readonly code: string;
    readonly body: unknown;
    constructor(message: string, status: number, code: string, body?: unknown);
}
export declare class HaccValidationError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
/** Minimal WebSocket shape accepted by `signals.stream({ transport: "ws" })` for injectable tests. */
export interface HaccWebSocketLike {
    addEventListener(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void;
    removeEventListener?(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void;
    close(code?: number, reason?: string): void;
}
export type HaccWebSocketFactory = (url: string, headers: Record<string, string>) => HaccWebSocketLike;
export interface HaccClientOptions {
    apiKey: string;
    /** Pass CANDLE_HACC_URL or HACC_API_URL here; must be HTTPS without credentials, query or fragment. */
    apiUrl?: string;
    /** Auth header format. hacc authenticates `Authorization: Bearer <key>` by default. */
    authHeader?: "bearer" | "x-api-key";
    fetch?: typeof fetch;
    /** Optional custom WebSocket factory (primarily for tests or custom Node/Bun WS clients). */
    webSocket?: HaccWebSocketFactory;
    callTimeoutMs?: number;
    /**
     * Optional x402 overflow hook. When hacc returns HTTP 402, this callback receives the parsed
     * offer. Returning a non-empty payment proof string retries the request once with `X-PAYMENT`.
     * Returning `null` (or omitting the callback) throws `PaymentRequiredError`.
     */
    onPaymentRequired?: (offer: X402Offer) => Promise<string | null>;
}
export interface HaccSignalsListParams {
    chain?: HaccChain;
    pattern?: HaccSignalPattern;
    group?: string;
    asset?: string;
    min_score_1h?: number;
    after_id?: string | number;
    since?: string;
    until?: string;
    after?: string;
    order?: "asc" | "desc";
    group_by?: "token";
    rank_by?: "wallets_effective";
    quality?: "curated" | "all";
    limit?: number;
    offset?: number;
    min_mcap_usd?: number;
    max_mcap_usd?: number;
    min_age_minutes?: number;
    max_age_minutes?: number;
    age?: "<1h" | "1-24h" | ">24h";
    venues?: string | readonly string[];
    exclude_venues?: string | readonly string[];
    with_scores?: boolean;
}
export interface HaccSignalsCatalogParams {
    pattern?: HaccCatalogPattern;
}
export type HaccSignalStreamEvent = {
    type: "signal";
    id?: string;
    signal: HaccRecord;
} | {
    type: "snapshot";
    id?: string;
    signals: HaccRecord[];
} | {
    type: "gap";
    id?: string;
    from_id?: string | number;
    to_id?: string | number;
    dropped?: number;
    reason?: string;
    raw: HaccRecord;
} | {
    type: "ping" | "heartbeat";
    id?: string;
    raw?: unknown;
} | {
    type: "error";
    id?: string;
    message: string;
    raw?: unknown;
};
export interface HaccSignalsStreamOptions {
    /** Stream transport: `"sse"` (default, `/v1/signals/events`) or `"ws"` (`/v1/signals/stream`). */
    transport?: "sse" | "ws";
    /** When true, stream personal alert-rule signals from `/v1/me/signals/stream`. */
    me?: boolean;
    chain?: HaccChain;
    pattern?: HaccSignalPattern;
    group?: string;
    asset?: string;
    min_score_1h?: number;
    exclude_flags?: string | readonly string[];
    event_kind?: string | readonly string[];
    quality?: "curated" | "all";
    /** Resume cursor; sent as `after_id` query param (and `Last-Event-ID` header on SSE). */
    after_id?: string | number;
    /** Stop cleanly after yielding this many events. */
    maxEvents?: number;
    /** Abort signal to terminate the stream. */
    signal?: AbortSignal;
    /** Invoked whenever a `gap` frame is received (in addition to yielding the `gap` event). */
    onGap?: (event: Extract<HaccSignalStreamEvent, {
        type: "gap";
    }>) => void;
    /** When true, reconnect using the last seen event id as `after_id` after EOF. Default false. */
    reconnect?: boolean;
    /** Maximum reconnect attempts when `reconnect: true`. Default 3. */
    maxReconnects?: number;
    /** Override WebSocket factory for this stream call. */
    webSocket?: HaccWebSocketFactory;
}
export interface HaccPreflightOptions {
    usd?: number;
    fresh?: boolean;
}
export interface HaccPreflightBatchItem {
    chain: HaccChain;
    mint: string;
    usd?: number;
}
export interface HaccClustersParams {
    chain?: HaccChain;
    wallet?: string;
    min_size?: number;
    limit?: number;
    offset?: number;
}
export interface HaccLeaderboardPnlParams {
    chain?: HaccChain;
    days?: number;
    window_days?: number;
    min_trades?: number;
    limit?: number;
    offset?: number;
}
export interface HaccLedgerExportParams {
    days?: number;
    limit?: number;
    after_at?: string;
    after_key?: string;
    chain?: HaccChain;
    source_kind?: string;
    pattern?: HaccSignalPattern;
    min_score_1h?: number;
}
export interface HaccAlphaExportParams {
    days?: number;
    format?: HaccAlphaExportFormat;
    chain?: HaccChain;
    source_kind?: string;
    pattern?: HaccSignalPattern;
    min_score_1h?: number;
    limit?: number;
}
export interface HaccAlphaExportResponse {
    status: number;
    format: HaccAlphaExportFormat;
    contentType: string;
    /** Reads the full response as raw bytes (for Parquet or writing to disk). */
    bytes(): Promise<Uint8Array>;
    /** Reads the full response as UTF-8 text. */
    text(): Promise<string>;
    /** Streams NDJSON rows line-by-line without buffering the entire response. */
    lines(): AsyncIterable<HaccRecord>;
}
export interface HaccClient {
    signals: {
        list(params?: HaccSignalsListParams): Promise<HaccRecord>;
        catalog(params?: HaccSignalsCatalogParams): Promise<HaccRecord>;
        stream(opts?: HaccSignalsStreamOptions): AsyncIterable<HaccSignalStreamEvent>;
    };
    preflight: {
        get(chain: HaccChain, mint: string, opts?: HaccPreflightOptions): Promise<HaccRecord>;
        batch(items: readonly HaccPreflightBatchItem[], opts?: HaccPreflightOptions): Promise<HaccRecord>;
    };
    market: {
        prices(chain: HaccChain, addresses: readonly string[]): Promise<HaccRecord>;
        tokensBatch(chain: HaccChain, addresses: readonly string[]): Promise<HaccRecord>;
        developerTrades(mint: string, opts?: {
            chain?: HaccChain;
            limit?: number;
        }): Promise<HaccRecord>;
        riskReport(mint: string, opts?: {
            chain?: HaccChain;
            fresh?: boolean;
        }): Promise<HaccRecord>;
        tradeFee(mint: string, opts?: {
            chain?: HaccChain;
        }): Promise<HaccRecord>;
        clusters(params?: HaccClustersParams): Promise<HaccRecord>;
    };
    wallet: {
        leaderboardPnl(params?: HaccLeaderboardPnlParams): Promise<HaccRecord>;
        tokenPnl(address: string, wallets: readonly string[], opts?: {
            chain?: HaccChain;
        }): Promise<HaccRecord>;
    };
    lab: {
        ledgerExport(params?: HaccLedgerExportParams): Promise<HaccRecord>;
        alphaExport(params?: HaccAlphaExportParams): Promise<HaccAlphaExportResponse>;
        alphaExportLines(params?: Omit<HaccAlphaExportParams, "format">): AsyncIterable<HaccRecord>;
    };
}
export declare function isHaccChain(value: unknown): value is HaccChain;
export declare function isHaccSignalPattern(value: unknown): value is HaccSignalPattern;
export declare function isHaccCatalogPattern(value: unknown): value is HaccCatalogPattern;
export declare function isHaccAlphaExportFormat(value: unknown): value is HaccAlphaExportFormat;
/** Resolves the hacc base URL override from environment variables (CANDLE_HACC_URL first, then HACC_API_URL). */
export declare function resolveHaccApiUrl(env: Record<string, string | undefined>): string | undefined;
/** Parses one SSE or WS payload into a typed `HaccSignalStreamEvent`. */
export declare function parseSignalStreamPayload(eventName: string | undefined, rawData: string, eventId?: string): HaccSignalStreamEvent | null;
/** Incremental SSE frame parser over a ReadableStream<Uint8Array>. */
export declare function parseSseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncIterable<HaccSignalStreamEvent>;
/** Incremental NDJSON line parser over a ReadableStream<Uint8Array>. */
export declare function parseNdjsonStream(body: ReadableStream<Uint8Array>): AsyncIterable<HaccRecord>;
export declare function createHaccClient(options: HaccClientOptions): HaccClient;
//# sourceMappingURL=hacc.d.ts.map