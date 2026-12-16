/**
 * Shared dependency-free Solana Firehose, Swap, Price, and Agent Feed stream client.
 *
 * Covers:
 * - Candle Data Firehose WebSocket (`GET /v1/firehose/stream` on the Candle Data WebSocket host)
 * - Candle Data Firehose SSE (`GET /v1/firehose/events`)
 * - Candle Data Firehose HTTP status & ring snapshots (`GET /v1/firehose/status`, `/v1/firehose/swaps`, `/v1/firehose/flow`)
 * - Candle Data per-mint swap & price WebSockets (`GET /v1/swaps/stream`, `GET /v1/prices/stream`)
 * - Agent Feed live Solana swaps (`swaps:solana:<mint>` on `/api/v1/feed/stream`)
 *
 * Leaf module with zero third-party dependencies so `packages/sdk`, `packages/cli`, `packages/mcp`,
 * and `packages/tui` can import it directly by relative source path with zero duplicated logic.
 */
import { type CandleDataAuthHeader, type HaccWebSocketLike } from "./hacc";
export declare const FIREHOSE_EVENT_TYPES: readonly ["trade", "create", "createPool", "migrate", "liquidity", "transfer"];
export type FirehoseEventType = (typeof FIREHOSE_EVENT_TYPES)[number];
export declare const FIREHOSE_DEFAULT_EVENTS: readonly ["trade", "create", "createPool", "migrate", "liquidity"];
export declare const FIREHOSE_LIFECYCLE_EVENTS: readonly ["create", "createPool", "migrate"];
export type FirehoseLifecycleEvent = (typeof FIREHOSE_LIFECYCLE_EVENTS)[number];
export declare const FIREHOSE_SCOPES: readonly ["filtered", "all"];
export type FirehoseScope = (typeof FIREHOSE_SCOPES)[number];
export declare const FIREHOSE_MINTS_CAP = 500;
export declare const FIREHOSE_WALLETS_CAP = 500;
export declare const FIREHOSE_VENUES_CAP = 32;
export declare const FIREHOSE_BATCH_MIN_MS = 50;
export declare const FIREHOSE_BATCH_MAX_MS = 250;
export declare const FIREHOSE_MIN_USD_FLOOR_FILTERED = 100;
export declare const FIREHOSE_MIN_SOL_FLOOR_FILTERED = 0.5;
export declare const FIREHOSE_TRANSFER_MIN_SOL_FLOOR_FILTERED = 1;
export declare const FIREHOSE_TRANSFER_MIN_USD_FLOOR_FILTERED = 100;
export declare const FIREHOSE_SWAPS_LIMIT_DEFAULT = 50;
export declare const FIREHOSE_SWAPS_LIMIT_MAX = 200;
export declare const FIREHOSE_FLOW_MINTS_MAX = 50;
export declare const FIREHOSE_FLOW_WINDOW_MIN = 5;
export declare const FIREHOSE_FLOW_WINDOW_DEFAULT = 60;
export declare const FIREHOSE_FLOW_WINDOW_MAX = 300;
export declare const DATA_SWAPS_MINTS_CAP = 1000;
export declare const DATA_PRICES_MINTS_CAP = 200;
export declare const FEED_SWAPS_DEFAULT_API_URL = "https://api.alpha.candle.tv";
export declare const FEED_SWAPS_MAX_CHANNELS = 5;
export declare const FEED_SWAPS_DEFAULT_RING_SIZE = 50;
export declare const FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS = 65000;
export declare const FIREHOSE_RECONNECT_BASE_MS = 500;
export declare const FIREHOSE_RECONNECT_MAX_MS = 30000;
export declare const FIREHOSE_RECONNECT_JITTER_RATIO = 0.25;
export declare const FIREHOSE_STREAM_HEALTHY_MS = 30000;
/**
 * Canonical #1858 pool state fields carried on `trade`, `createPool`, and `liquidity` frames.
 * Strictly `null` when not stated upstream (never `0`, `false`, or `""`).
 * PumpSwap quotes on `quote_in_pool / (tokens_in_pool + virtual_tokens_in_pool)`, where
 * `virtual_tokens_in_pool` is signed and in whole tokens.
 */
export interface FirehosePoolState {
    created_by: string | null;
    mayhem: boolean | null;
    virtual_tokens_in_pool: number | null;
}
export interface FirehoseEnvelope {
    type: FirehoseEventType;
    seq: number;
    epoch: string;
    chain: "solana";
    ts_ms: number;
    slot: number | null;
    tx_hash: string;
    pool: string | null;
    venue: string | null;
    mint: string;
}
export interface FirehoseSwapEvent extends FirehoseEnvelope, FirehosePoolState {
    type: "trade";
    tx_seq: number | null;
    quote_mint: string | null;
    side: "buy" | "sell";
    trader: string | null;
    signer: string | null;
    token_amount: number;
    quote_amount: number | null;
    usd_amount: number | null;
    price_usd: number;
    price_quote: number | null;
    mcap_usd: number | null;
    liquidity_usd: number | null;
    quote_in_pool: number | null;
    tokens_in_pool: number | null;
}
export interface FirehoseCreateEvent extends FirehoseEnvelope {
    type: "create";
    deployer: string | null;
    quote_mint: string | null;
    symbol: string | null;
    name: string | null;
    token_program: string | null;
    mint_authority: string | null;
    freeze_authority: string | null;
    initial_buy: number | null;
    initial_quote: number | null;
}
export interface FirehoseCreatePoolEvent extends FirehoseEnvelope, FirehosePoolState {
    type: "createPool";
    creator: string | null;
    quote_mint: string | null;
    pool_address: string | null;
    quote_in_pool: number | null;
    tokens_in_pool: number | null;
}
/** Opening reserves and mayhem flag on `migrate` (#1858); strictly `null` when unstated. */
export interface FirehoseMigrateEvent extends FirehoseEnvelope {
    type: "migrate";
    launchpad: string | null;
    pool_address: string | null;
    quote_mint: string | null;
    quote_in_pool: number | null;
    tokens_in_pool: number | null;
    virtual_tokens_in_pool: number | null;
    mayhem: boolean | null;
}
export interface FirehoseLiquidityEvent extends FirehoseEnvelope, FirehosePoolState {
    type: "liquidity";
    action: "add" | "remove";
    signer: string | null;
    quote_mint: string | null;
    token_amount: number | null;
    quote_amount: number | null;
    quote_in_pool: number | null;
    tokens_in_pool: number | null;
}
export interface FirehoseTransferEvent extends FirehoseEnvelope {
    type: "transfer";
    signer: string | null;
    from: string;
    to: string;
    amount: number;
    is_native_sol: boolean;
}
export type FirehoseEvent = FirehoseSwapEvent | FirehoseCreateEvent | FirehoseCreatePoolEvent | FirehoseMigrateEvent | FirehoseLiquidityEvent | FirehoseTransferEvent;
export interface NormalizedFirehoseFilter {
    events: FirehoseEventType[];
    mints: string[];
    wallets: string[];
    venues: string[];
    min_usd: number | null;
    min_sol: number | null;
    batch_ms: number;
}
export interface FirehoseHelloServerFrame {
    type: "hello";
    scope: FirehoseScope;
    epoch: string | null;
    head_seq: number;
    filter: NormalizedFirehoseFilter;
}
export interface FirehoseEventServerFrame {
    type: "event";
    event: FirehoseEvent;
    replay?: true;
}
export interface FirehoseBatchServerFrame {
    type: "batch";
    epoch: string;
    from_seq: number;
    to_seq: number;
    count: number;
    events: FirehoseEvent[];
}
export interface FirehoseGapServerFrame {
    type: "gap";
    epoch: string | null;
    requested_since: number;
    oldest_seq: number;
    head_seq: number;
}
export interface FirehosePingServerFrame {
    type: "ping";
    server_time: string;
    epoch: string | null;
    head_seq: number;
}
export interface FirehoseSubscribedServerFrame {
    type: "subscribed";
    filter: NormalizedFirehoseFilter;
}
export interface FirehoseUnsubscribedServerFrame {
    type: "unsubscribed";
    filter: NormalizedFirehoseFilter;
}
export interface FirehoseErrorServerFrame {
    type: "error";
    error: string;
}
export type FirehoseServerFrame = FirehoseHelloServerFrame | FirehoseEventServerFrame | FirehoseBatchServerFrame | FirehoseGapServerFrame | FirehosePingServerFrame | FirehoseSubscribedServerFrame | FirehoseUnsubscribedServerFrame | FirehoseErrorServerFrame;
export interface FirehoseStatusLimits {
    filtered_subscriber_cap: number;
    filtered_per_key_cap: number;
    unfiltered_subscriber_cap: number;
    unfiltered_per_key_cap: number;
    mints_cap: number;
    wallets_cap: number;
    min_usd_floor_filtered: number;
    min_sol_floor_filtered: number;
    buffered_amount_max: number;
}
export interface FirehoseStatusResponse {
    ready: boolean;
    healthy: boolean;
    chain: "solana";
    sla: "best_effort";
    epoch: string | null;
    head_seq: number;
    oldest_seq: number;
    ring_frames: number;
    ring_bytes: number;
    lag_ms: number | null;
    events_per_sec: number;
    venues_seen?: string[];
    limits: FirehoseStatusLimits;
    subscribers: {
        filtered: number;
        unfiltered: number;
    };
}
export interface FirehoseSwapsSnapshotParams {
    mint: string;
    limit?: number;
    since?: number;
    venues?: readonly string[];
    min_usd?: number;
    min_sol?: number;
}
export interface FirehoseSwapsSnapshotResponse {
    chain: "solana";
    source: "firehose_ring";
    sla: "best_effort";
    mint: string;
    epoch: string | null;
    head_seq: number;
    oldest_seq: number;
    ring_frames: number;
    as_of: string;
    limit: number;
    count: number;
    swaps: FirehoseSwapEvent[];
}
export interface FirehoseFlowSnapshotParams {
    mints: readonly string[];
    window_seconds?: number;
    venues?: readonly string[];
}
export interface FirehoseMintFlow {
    mint: string;
    trade_count: number;
    buy_count: number;
    sell_count: number;
    unique_traders: number;
    unique_buyers: number;
    unique_sellers: number;
    buy_volume_usd: number | null;
    sell_volume_usd: number | null;
    total_volume_usd: number | null;
    net_flow_usd: number | null;
    buy_volume_sol: number | null;
    sell_volume_sol: number | null;
    net_flow_sol: number | null;
    first_price_usd: number | null;
    last_price_usd: number | null;
    price_change_pct: number | null;
    last_price_quote: number | null;
    last_mcap_usd: number | null;
    last_liquidity_usd: number | null;
    last_quote_mint: string | null;
    last_quote_in_pool: number | null;
    last_tokens_in_pool: number | null;
    last_virtual_tokens_in_pool: number | null;
    last_created_by: string | null;
    last_mayhem: boolean | null;
    last_venue: string | null;
    last_trade_ts_ms: number | null;
    venues: string[];
}
export interface FirehoseFlowSnapshotResponse {
    chain: "solana";
    source: "firehose_ring";
    sla: "best_effort";
    epoch: string | null;
    head_seq: number;
    oldest_seq: number;
    ring_frames: number;
    ring_oldest_ts_ms: number | null;
    ring_newest_ts_ms: number | null;
    window_seconds: number;
    window_start_ms: number;
    window_end_ms: number;
    window_covered: boolean;
    as_of: string;
    count: number;
    flows: FirehoseMintFlow[];
}
export interface DataSwapStreamSwapFrame {
    type: "swap";
    chain: "solana";
    mint: string;
    tx_hash: string;
    slot: number | null;
    ts_ms: number;
    side: "buy" | "sell";
    trader: string | null;
    signer: string | null;
    token_amount: number;
    quote_amount: number | null;
    usd_amount: number | null;
    price_usd: number;
    price_quote?: number | null;
    mcap_usd: number | null;
    liquidity_usd: number | null;
    quote_in_pool?: number | null;
    tokens_in_pool?: number | null;
    virtual_tokens_in_pool?: number | null;
    created_by?: string | null;
    mayhem?: boolean | null;
    pool: string | null;
    venue: string | null;
    observed_at: string;
}
export interface DataSwapStreamCreateFrame {
    type: "create";
    chain: "solana";
    mint: string;
    tx_hash: string;
    slot: number | null;
    ts_ms: number;
    deployer: string | null;
    quote_mint: string | null;
    symbol: string | null;
    name: string | null;
    pool: string | null;
    venue: string | null;
    observed_at: string;
}
export interface DataSwapStreamCreatePoolFrame {
    type: "createPool";
    chain: "solana";
    mint: string;
    tx_hash: string;
    slot: number | null;
    ts_ms: number;
    creator: string | null;
    quote_mint: string | null;
    pool: string | null;
    pool_address: string | null;
    venue: string | null;
    observed_at: string;
}
export interface DataSwapStreamMigrateFrame {
    type: "migrate";
    chain: "solana";
    mint: string;
    tx_hash: string;
    slot: number | null;
    ts_ms: number;
    launchpad: string | null;
    pool: string | null;
    pool_address: string | null;
    venue: string | null;
    observed_at: string;
}
export type DataSwapStreamFrame = DataSwapStreamSwapFrame | DataSwapStreamCreateFrame | DataSwapStreamCreatePoolFrame | DataSwapStreamMigrateFrame | {
    type: "subscribed";
    mints: string[];
    count: number;
} | {
    type: "unsubscribed";
    mints: string[];
    count: number;
} | {
    type: "events_subscribed";
    events: FirehoseLifecycleEvent[];
} | {
    type: "events_unsubscribed";
    events: FirehoseLifecycleEvent[];
} | {
    type: "ping";
    server_time: string;
} | {
    type: "error";
    error: string;
};
export interface DataPriceTick {
    chain: "solana";
    mint: string;
    price_usd: number;
    market_cap_usd: number | null;
    liquidity_usd: number | null;
    slot: number | null;
    tx_hash: string | null;
    observed_at: string;
}
export type DataPriceStreamTickFrame = {
    type: "tick";
} & DataPriceTick;
export type DataPriceStreamFrame = DataPriceStreamTickFrame | {
    type: "subscribed";
    mints: string[];
    count: number;
} | {
    type: "unsubscribed";
    mints: string[];
    count: number;
} | {
    type: "ping";
    server_time: string;
} | {
    type: "error";
    error: string;
};
/** Per-mint live swap on `wss://api.alpha.candle.tv/api/v1/feed/stream` (`swaps:solana:<mint>`). */
export interface FeedLiveSolanaSwap {
    txHash: string;
    wallet: string;
    side: "buy" | "sell";
    tokenAmount: number;
    usd: number;
    priceUsd: number;
    mcapUsd: number | null;
    liquidityUsd: number | null;
    ts: number;
    slot: number | null;
    venue: string | null;
}
export interface FeedSwapsSnapshotFrame {
    type: "swaps_snapshot";
    channel: string;
    swaps: FeedLiveSolanaSwap[];
}
export interface FeedSwapEventFrame {
    type: "swap";
    channel: string;
    swap: FeedLiveSolanaSwap;
}
export type FeedSwapsStreamFrame = FeedSwapsSnapshotFrame | FeedSwapEventFrame;
/** Extended WebSocket surface supporting outbound `send` (for FeedHub subscribe control frames). */
export interface FirehoseWebSocketLike extends HaccWebSocketLike {
    send?: (data: string) => void;
    readyState?: number;
}
export type FirehoseWebSocketFactory = (url: string, headers: Record<string, string>) => FirehoseWebSocketLike;
export interface FirehoseStreamReconnect {
    attempt: number;
    delay_ms: number;
    since?: number;
    epoch?: string;
    error?: Error;
}
export interface FirehoseReliabilityOptions {
    /** AbortSignal to stop streaming cleanly. */
    signal?: AbortSignal;
    /** Automatically reconnect with jittered exponential backoff on transient failures. Defaults to `false`. */
    reconnect?: boolean;
    /** Maximum consecutive reconnect attempts (default {@link HACC_STREAM_MAX_RECONNECTS}). */
    maxReconnects?: number;
    /** Base reconnect backoff delay in ms (default 500). */
    baseDelayMs?: number;
    /** Maximum reconnect backoff delay in ms (default 30_000). */
    maxDelayMs?: number;
    /** Symmetric jitter ratio in [0, 1] (default 0.25). */
    jitterRatio?: number;
    /** Heartbeat silence watchdog timeout in ms (default 65_000; 0 disables watchdog). */
    heartbeatTimeoutMs?: number;
    /** Maximum number of frames to yield before ending. */
    maxEvents?: number;
    /** Invoked before sleeping for each reconnect attempt. */
    onReconnect?: (info: FirehoseStreamReconnect) => void;
    /** Injectable PRNG in [0, 1) for deterministic jitter in tests. */
    random?: () => number;
    /** Injectable sleep for deterministic reconnect tests. */
    sleep?: (ms: number) => Promise<void>;
    /** Injectable clock in ms. */
    now?: () => number;
    /** Injectable WebSocket factory. */
    webSocket?: FirehoseWebSocketFactory;
}
export interface FirehoseStreamOptions extends FirehoseReliabilityOptions {
    /** Transport: `"ws"` (`/v1/firehose/stream`, default) or `"sse"` (`/v1/firehose/events`). */
    transport?: "ws" | "sse";
    /** Stream scope: `"filtered"` (Pro/Max) or `"all"` (Max/read key, WS only). */
    scope?: FirehoseScope;
    /** Subset of event types (`trade`, `create`, `createPool`, `migrate`, `liquidity`, `transfer`). */
    events?: readonly FirehoseEventType[];
    /** Solana base58 mint addresses (up to 500). */
    mints?: readonly string[];
    /** Solana base58 wallet addresses (up to 500). */
    wallets?: readonly string[];
    /** Lowercase venue slugs (up to 32). */
    venues?: readonly string[];
    /** Minimum trade USD size. */
    min_usd?: number;
    /** Minimum trade/transfer SOL size. */
    min_sol?: number;
    /** Initial sequence cursor to resume from. */
    since?: number;
    /** Boot epoch paired with `since`. */
    epoch?: string;
    /** Server frame batching window in ms (`0` or `50..250`, WS only). */
    batch_ms?: number;
    /** Invoked when the server emits a `gap` frame (evicted `since` or epoch change). */
    onGap?: (gap: FirehoseGapServerFrame) => void;
}
export interface DataSwapsStreamOptions extends FirehoseReliabilityOptions {
    /** Solana base58 mint addresses (up to 1,000). */
    mints?: readonly string[];
    /** Optional lifecycle events (`create`, `createPool`, `migrate`). */
    events?: readonly FirehoseLifecycleEvent[];
}
export interface DataPricesStreamOptions extends FirehoseReliabilityOptions {
    /** Solana base58 mint addresses (up to 200). */
    mints?: readonly string[];
}
export interface FeedSwapsStreamOptions extends FirehoseReliabilityOptions {
    /** Base HTTP/WS API URL (defaults to {@link FEED_SWAPS_DEFAULT_API_URL}). */
    apiUrl?: string;
    /** Deduplicate swaps by `txHash` across reconnect snapshots (default `true`). */
    dedupe?: boolean;
    /** Called whenever any live frame or snapshot arrives (for health/ticker updates). */
    onFrame?: (frame: FeedSwapsStreamFrame) => void;
}
export interface CandleDataFirehoseClientOptions {
    /** Production Candle API key (`cndl_live_...`). */
    apiKey: string;
    /** Base URL (HTTPS only). Defaults to {@link CANDLE_DATA_DEFAULT_URL}. */
    apiUrl?: string;
    /** Auth header mode. Defaults to `"x-api-key"`. */
    authHeader?: CandleDataAuthHeader;
    /** Injectable fetch (automatically wrapped with `keyedRedirectGuard`). */
    fetch?: typeof fetch;
    /** Injectable WebSocket factory. */
    webSocket?: FirehoseWebSocketFactory;
    /** HTTP request timeout in ms (default {@link HACC_CALL_TIMEOUT_MS}). */
    callTimeoutMs?: number;
    /** Injectable sleep for reconnects. */
    sleep?: (ms: number) => Promise<void>;
    /** Injectable clock in ms. */
    now?: () => number;
    /** Injectable PRNG for reconnect jitter. */
    random?: () => number;
}
export interface CandleDataFirehoseClient {
    /** `GET /v1/firehose/status` (Free, Pro, Max). */
    status(opts?: {
        signal?: AbortSignal;
    }): Promise<FirehoseStatusResponse>;
    /** `GET /v1/firehose/swaps` bounded live in-memory ring snapshot (Pro/Max or read key). */
    swaps(params: FirehoseSwapsSnapshotParams, opts?: {
        signal?: AbortSignal;
    }): Promise<FirehoseSwapsSnapshotResponse>;
    /** `GET /v1/firehose/flow` live multi-mint flow aggregation over the firehose ring (Pro/Max or read key). */
    flow(params: FirehoseFlowSnapshotParams, opts?: {
        signal?: AbortSignal;
    }): Promise<FirehoseFlowSnapshotResponse>;
    /** `GET /v1/firehose/stream` (WS, default) or `GET /v1/firehose/events` (SSE). */
    stream(opts?: FirehoseStreamOptions): AsyncIterable<FirehoseServerFrame>;
    /** Convenience SSE wrapper for `GET /v1/firehose/events`. */
    events(opts?: Omit<FirehoseStreamOptions, "transport">): AsyncIterable<FirehoseServerFrame>;
    /** `GET /v1/swaps/stream` per-mint Solana swaps & lifecycle WS stream. */
    streamSwaps(opts?: DataSwapsStreamOptions): AsyncIterable<DataSwapStreamFrame>;
    /** `GET /v1/prices/stream` per-mint coalesced price tick WS stream. */
    streamPrices(opts?: DataPricesStreamOptions): AsyncIterable<DataPriceStreamFrame>;
}
export declare function isValidSolanaMint(value: unknown): value is string;
export declare function isFirehoseEventType(value: unknown): value is FirehoseEventType;
export declare function isFirehoseLifecycleEvent(value: unknown): value is FirehoseLifecycleEvent;
export declare function isFirehoseScope(value: unknown): value is FirehoseScope;
export declare function isFirehoseVenueSlug(value: unknown): value is string;
export declare function feedSwapChannelFor(mint: string): string;
/**
 * Merges incoming `FeedLiveSolanaSwap` items into a newest-first bounded ring deduplicated by `txHash`.
 * Never fabricates `0` or `""` for `null` fields.
 */
export declare function mergeFeedSwapRing(existing: readonly FeedLiveSolanaSwap[], incoming: readonly FeedLiveSolanaSwap[], maxSize?: number): FeedLiveSolanaSwap[];
/**
 * Computes jittered exponential backoff delay in ms for 1-based reconnect attempt `attempt`.
 */
export declare function computeJitteredBackoffMs(attempt: number, opts?: {
    baseDelayMs?: number;
    maxDelayMs?: number;
    jitterRatio?: number;
    random?: () => number;
}): number;
/**
 * Validates and builds the query string for `/v1/firehose/stream` or `/v1/firehose/events`.
 */
export declare function buildFirehoseQuery(opts: FirehoseStreamOptions, cursor?: {
    since?: number;
    epoch?: string;
}): string;
/** Parses one JSON firehose server frame (`hello`, `event`, `batch`, `gap`, `ping`, `subscribed`, `unsubscribed`, `error`). */
export declare function parseFirehoseServerFrame(raw: string): FirehoseServerFrame | null;
/** Parses one `/v1/swaps/stream` JSON frame. */
export declare function parseDataSwapStreamFrame(raw: string): DataSwapStreamFrame | null;
/** Parses one `/v1/prices/stream` JSON frame. */
export declare function parseDataPriceStreamFrame(raw: string): DataPriceStreamFrame | null;
/** Parses one `swaps_snapshot` or `swap` frame from `/api/v1/feed/stream`. Returns null for unrelated feed frames. */
export declare function parseFeedSwapsFrame(raw: string): FeedSwapsStreamFrame | null;
/**
 * Incremental SSE frame parser for `/v1/firehose/events`.
 * Parses `hello`, `event`, `batch`, `gap`, `ping`, `subscribed`, `unsubscribed`, and `error` frames
 * while ignoring `: ping` keepalive comments (which still reset the heartbeat watchdog at the stream layer).
 */
export declare function parseFirehoseSseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncIterable<FirehoseServerFrame>;
/**
 * Creates a dependency-free Candle Data Firehose, Swap, and Price client.
 *
 * Defaults to {@link CANDLE_DATA_DEFAULT_URL} (over `wss:` for WebSocket streams) and `x-api-key`,
 * wrapping all HTTP and SSE requests with {@link keyedRedirectGuard} so credentials never cross origins.
 */
export declare function createCandleDataFirehoseClient(options: CandleDataFirehoseClientOptions): CandleDataFirehoseClient;
/**
 * Streams live Solana swaps over the public Agent Feed WebSocket (`swaps:solana:<mint>` on
 * `wss://api.alpha.candle.tv/api/v1/feed/stream`, zero API key required).
 *
 * Subscribes up to 5 Solana mints per connection, deduplicates `txHash` across reconnect snapshots
 * when `dedupe !== false`, and applies jittered exponential reconnect + heartbeat silence watchdog.
 */
export declare function streamFeedSwaps(mints: string | readonly string[], opts?: FeedSwapsStreamOptions): AsyncIterable<FeedSwapsStreamFrame>;
//# sourceMappingURL=firehose-stream.d.ts.map