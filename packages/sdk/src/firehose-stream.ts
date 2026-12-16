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

import {
  CANDLE_DATA_DEFAULT_URL,
  type CandleDataAuthHeader,
  HACC_CALL_TIMEOUT_MS,
  HACC_STREAM_MAX_RECONNECTS,
  HaccApiError,
  HaccValidationError,
  type HaccWebSocketLike,
} from "./hacc"
import { CrossOriginRedirectError, keyedRedirectGuard } from "./redirect-guard"

export const FIREHOSE_EVENT_TYPES = ["trade", "create", "createPool", "migrate", "liquidity", "transfer"] as const
export type FirehoseEventType = (typeof FIREHOSE_EVENT_TYPES)[number]

export const FIREHOSE_DEFAULT_EVENTS = ["trade", "create", "createPool", "migrate", "liquidity"] as const
export const FIREHOSE_LIFECYCLE_EVENTS = ["create", "createPool", "migrate"] as const
export type FirehoseLifecycleEvent = (typeof FIREHOSE_LIFECYCLE_EVENTS)[number]

export const FIREHOSE_SCOPES = ["filtered", "all"] as const
export type FirehoseScope = (typeof FIREHOSE_SCOPES)[number]

export const FIREHOSE_MINTS_CAP = 500
export const FIREHOSE_WALLETS_CAP = 500
export const FIREHOSE_VENUES_CAP = 32
export const FIREHOSE_BATCH_MIN_MS = 50
export const FIREHOSE_BATCH_MAX_MS = 250
export const FIREHOSE_MIN_USD_FLOOR_FILTERED = 100
export const FIREHOSE_MIN_SOL_FLOOR_FILTERED = 0.5
export const FIREHOSE_TRANSFER_MIN_SOL_FLOOR_FILTERED = 1
export const FIREHOSE_TRANSFER_MIN_USD_FLOOR_FILTERED = 100

export const FIREHOSE_SWAPS_LIMIT_DEFAULT = 50
export const FIREHOSE_SWAPS_LIMIT_MAX = 200
export const FIREHOSE_FLOW_MINTS_MAX = 50
export const FIREHOSE_FLOW_WINDOW_MIN = 5
export const FIREHOSE_FLOW_WINDOW_DEFAULT = 60
export const FIREHOSE_FLOW_WINDOW_MAX = 300

export const DATA_SWAPS_MINTS_CAP = 1000
export const DATA_PRICES_MINTS_CAP = 200

export const FEED_SWAPS_DEFAULT_API_URL = "https://api.alpha.candle.tv"
export const FEED_SWAPS_MAX_CHANNELS = 5
export const FEED_SWAPS_DEFAULT_RING_SIZE = 50

export const FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS = 65_000
export const FIREHOSE_RECONNECT_BASE_MS = 500
export const FIREHOSE_RECONNECT_MAX_MS = 30_000
export const FIREHOSE_RECONNECT_JITTER_RATIO = 0.25
export const FIREHOSE_STREAM_HEALTHY_MS = 30_000

const SOLANA_BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const FIREHOSE_VENUE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const FIREHOSE_EVENT_SET = new Set<string>(FIREHOSE_EVENT_TYPES)
const FIREHOSE_LIFECYCLE_SET = new Set<string>(FIREHOSE_LIFECYCLE_EVENTS)
const FIREHOSE_SCOPE_SET = new Set<string>(FIREHOSE_SCOPES)
const SEEN_CURSOR_CAP = 2048
const FEED_SEEN_TX_CAP = 512

/**
 * Canonical #1858 pool state fields carried on `trade`, `createPool`, and `liquidity` frames.
 * Strictly `null` when not stated upstream (never `0`, `false`, or `""`).
 * PumpSwap quotes on `quote_in_pool / (tokens_in_pool + virtual_tokens_in_pool)`, where
 * `virtual_tokens_in_pool` is signed and in whole tokens.
 */
export interface FirehosePoolState {
  created_by: string | null
  mayhem: boolean | null
  virtual_tokens_in_pool: number | null
}

export interface FirehoseEnvelope {
  type: FirehoseEventType
  seq: number
  epoch: string
  chain: "solana"
  ts_ms: number
  slot: number | null
  tx_hash: string
  pool: string | null
  venue: string | null
  mint: string
}

export interface FirehoseSwapEvent extends FirehoseEnvelope, FirehosePoolState {
  type: "trade"
  tx_seq: number | null
  quote_mint: string | null
  side: "buy" | "sell"
  trader: string | null
  signer: string | null
  token_amount: number
  quote_amount: number | null
  usd_amount: number | null
  price_usd: number
  price_quote: number | null
  mcap_usd: number | null
  liquidity_usd: number | null
  quote_in_pool: number | null
  tokens_in_pool: number | null
}

export interface FirehoseCreateEvent extends FirehoseEnvelope {
  type: "create"
  deployer: string | null
  quote_mint: string | null
  symbol: string | null
  name: string | null
  token_program: string | null
  mint_authority: string | null
  freeze_authority: string | null
  initial_buy: number | null
  initial_quote: number | null
}

export interface FirehoseCreatePoolEvent extends FirehoseEnvelope, FirehosePoolState {
  type: "createPool"
  creator: string | null
  quote_mint: string | null
  pool_address: string | null
  quote_in_pool: number | null
  tokens_in_pool: number | null
}

/** Opening reserves and mayhem flag on `migrate` (#1858); strictly `null` when unstated. */
export interface FirehoseMigrateEvent extends FirehoseEnvelope {
  type: "migrate"
  launchpad: string | null
  pool_address: string | null
  quote_mint: string | null
  quote_in_pool: number | null
  tokens_in_pool: number | null
  virtual_tokens_in_pool: number | null
  mayhem: boolean | null
}

export interface FirehoseLiquidityEvent extends FirehoseEnvelope, FirehosePoolState {
  type: "liquidity"
  action: "add" | "remove"
  signer: string | null
  quote_mint: string | null
  token_amount: number | null
  quote_amount: number | null
  quote_in_pool: number | null
  tokens_in_pool: number | null
}

export interface FirehoseTransferEvent extends FirehoseEnvelope {
  type: "transfer"
  signer: string | null
  from: string
  to: string
  amount: number
  is_native_sol: boolean
}

export type FirehoseEvent =
  | FirehoseSwapEvent
  | FirehoseCreateEvent
  | FirehoseCreatePoolEvent
  | FirehoseMigrateEvent
  | FirehoseLiquidityEvent
  | FirehoseTransferEvent

export interface NormalizedFirehoseFilter {
  events: FirehoseEventType[]
  mints: string[]
  wallets: string[]
  venues: string[]
  min_usd: number | null
  min_sol: number | null
  batch_ms: number
}

export interface FirehoseHelloServerFrame {
  type: "hello"
  scope: FirehoseScope
  epoch: string | null
  head_seq: number
  filter: NormalizedFirehoseFilter
}

export interface FirehoseEventServerFrame {
  type: "event"
  event: FirehoseEvent
  replay?: true
}

export interface FirehoseBatchServerFrame {
  type: "batch"
  epoch: string
  from_seq: number
  to_seq: number
  count: number
  events: FirehoseEvent[]
}

export interface FirehoseGapServerFrame {
  type: "gap"
  epoch: string | null
  requested_since: number
  oldest_seq: number
  head_seq: number
}

export interface FirehosePingServerFrame {
  type: "ping"
  server_time: string
  epoch: string | null
  head_seq: number
}

export interface FirehoseSubscribedServerFrame {
  type: "subscribed"
  filter: NormalizedFirehoseFilter
}

export interface FirehoseUnsubscribedServerFrame {
  type: "unsubscribed"
  filter: NormalizedFirehoseFilter
}

export interface FirehoseErrorServerFrame {
  type: "error"
  error: string
}

export type FirehoseServerFrame =
  | FirehoseHelloServerFrame
  | FirehoseEventServerFrame
  | FirehoseBatchServerFrame
  | FirehoseGapServerFrame
  | FirehosePingServerFrame
  | FirehoseSubscribedServerFrame
  | FirehoseUnsubscribedServerFrame
  | FirehoseErrorServerFrame

export interface FirehoseStatusLimits {
  filtered_subscriber_cap: number
  filtered_per_key_cap: number
  unfiltered_subscriber_cap: number
  unfiltered_per_key_cap: number
  mints_cap: number
  wallets_cap: number
  min_usd_floor_filtered: number
  min_sol_floor_filtered: number
  buffered_amount_max: number
}

export interface FirehoseStatusResponse {
  ready: boolean
  healthy: boolean
  chain: "solana"
  sla: "best_effort"
  epoch: string | null
  head_seq: number
  oldest_seq: number
  ring_frames: number
  ring_bytes: number
  lag_ms: number | null
  events_per_sec: number
  venues_seen?: string[]
  limits: FirehoseStatusLimits
  subscribers: {
    filtered: number
    unfiltered: number
  }
}

export interface FirehoseSwapsSnapshotParams {
  mint: string
  limit?: number
  since?: number
  venues?: readonly string[]
  min_usd?: number
  min_sol?: number
}

export interface FirehoseSwapsSnapshotResponse {
  chain: "solana"
  source: "firehose_ring"
  sla: "best_effort"
  mint: string
  epoch: string | null
  head_seq: number
  oldest_seq: number
  ring_frames: number
  as_of: string
  limit: number
  count: number
  swaps: FirehoseSwapEvent[]
}

export interface FirehoseFlowSnapshotParams {
  mints: readonly string[]
  window_seconds?: number
  venues?: readonly string[]
}

export interface FirehoseMintFlow {
  mint: string
  trade_count: number
  buy_count: number
  sell_count: number
  unique_traders: number
  unique_buyers: number
  unique_sellers: number
  buy_volume_usd: number | null
  sell_volume_usd: number | null
  total_volume_usd: number | null
  net_flow_usd: number | null
  buy_volume_sol: number | null
  sell_volume_sol: number | null
  net_flow_sol: number | null
  first_price_usd: number | null
  last_price_usd: number | null
  price_change_pct: number | null
  last_price_quote: number | null
  last_mcap_usd: number | null
  last_liquidity_usd: number | null
  last_quote_mint: string | null
  last_quote_in_pool: number | null
  last_tokens_in_pool: number | null
  last_virtual_tokens_in_pool: number | null
  last_created_by: string | null
  last_mayhem: boolean | null
  last_venue: string | null
  last_trade_ts_ms: number | null
  venues: string[]
}

export interface FirehoseFlowSnapshotResponse {
  chain: "solana"
  source: "firehose_ring"
  sla: "best_effort"
  epoch: string | null
  head_seq: number
  oldest_seq: number
  ring_frames: number
  ring_oldest_ts_ms: number | null
  ring_newest_ts_ms: number | null
  window_seconds: number
  window_start_ms: number
  window_end_ms: number
  window_covered: boolean
  as_of: string
  count: number
  flows: FirehoseMintFlow[]
}

export interface DataSwapStreamSwapFrame {
  type: "swap"
  chain: "solana"
  mint: string
  tx_hash: string
  slot: number | null
  ts_ms: number
  side: "buy" | "sell"
  trader: string | null
  signer: string | null
  token_amount: number
  quote_amount: number | null
  usd_amount: number | null
  price_usd: number
  price_quote?: number | null
  mcap_usd: number | null
  liquidity_usd: number | null
  quote_in_pool?: number | null
  tokens_in_pool?: number | null
  virtual_tokens_in_pool?: number | null
  created_by?: string | null
  mayhem?: boolean | null
  pool: string | null
  venue: string | null
  observed_at: string
}

export interface DataSwapStreamCreateFrame {
  type: "create"
  chain: "solana"
  mint: string
  tx_hash: string
  slot: number | null
  ts_ms: number
  deployer: string | null
  quote_mint: string | null
  symbol: string | null
  name: string | null
  pool: string | null
  venue: string | null
  observed_at: string
}

export interface DataSwapStreamCreatePoolFrame {
  type: "createPool"
  chain: "solana"
  mint: string
  tx_hash: string
  slot: number | null
  ts_ms: number
  creator: string | null
  quote_mint: string | null
  pool: string | null
  pool_address: string | null
  venue: string | null
  observed_at: string
}

export interface DataSwapStreamMigrateFrame {
  type: "migrate"
  chain: "solana"
  mint: string
  tx_hash: string
  slot: number | null
  ts_ms: number
  launchpad: string | null
  pool: string | null
  pool_address: string | null
  venue: string | null
  observed_at: string
}

export type DataSwapStreamFrame =
  | DataSwapStreamSwapFrame
  | DataSwapStreamCreateFrame
  | DataSwapStreamCreatePoolFrame
  | DataSwapStreamMigrateFrame
  | { type: "subscribed"; mints: string[]; count: number }
  | { type: "unsubscribed"; mints: string[]; count: number }
  | { type: "events_subscribed"; events: FirehoseLifecycleEvent[] }
  | { type: "events_unsubscribed"; events: FirehoseLifecycleEvent[] }
  | { type: "ping"; server_time: string }
  | { type: "error"; error: string }

export interface DataPriceTick {
  chain: "solana"
  mint: string
  price_usd: number
  market_cap_usd: number | null
  liquidity_usd: number | null
  slot: number | null
  tx_hash: string | null
  observed_at: string
}

export type DataPriceStreamTickFrame = { type: "tick" } & DataPriceTick

export type DataPriceStreamFrame =
  | DataPriceStreamTickFrame
  | { type: "subscribed"; mints: string[]; count: number }
  | { type: "unsubscribed"; mints: string[]; count: number }
  | { type: "ping"; server_time: string }
  | { type: "error"; error: string }

/** Per-mint live swap on `wss://api.alpha.candle.tv/api/v1/feed/stream` (`swaps:solana:<mint>`). */
export interface FeedLiveSolanaSwap {
  txHash: string
  wallet: string
  side: "buy" | "sell"
  tokenAmount: number
  usd: number
  priceUsd: number
  mcapUsd: number | null
  liquidityUsd: number | null
  ts: number
  slot: number | null
  venue: string | null
}

export interface FeedSwapsSnapshotFrame {
  type: "swaps_snapshot"
  channel: string
  swaps: FeedLiveSolanaSwap[]
}

export interface FeedSwapEventFrame {
  type: "swap"
  channel: string
  swap: FeedLiveSolanaSwap
}

export type FeedSwapsStreamFrame = FeedSwapsSnapshotFrame | FeedSwapEventFrame

/** Extended WebSocket surface supporting outbound `send` (for FeedHub subscribe control frames). */
export interface FirehoseWebSocketLike extends HaccWebSocketLike {
  send?: (data: string) => void
  readyState?: number
}

export type FirehoseWebSocketFactory = (url: string, headers: Record<string, string>) => FirehoseWebSocketLike

export interface FirehoseStreamReconnect {
  attempt: number
  delay_ms: number
  since?: number
  epoch?: string
  error?: Error
}

export interface FirehoseReliabilityOptions {
  /** AbortSignal to stop streaming cleanly. */
  signal?: AbortSignal
  /** Automatically reconnect with jittered exponential backoff on transient failures. Defaults to `false`. */
  reconnect?: boolean
  /** Maximum consecutive reconnect attempts (default {@link HACC_STREAM_MAX_RECONNECTS}). */
  maxReconnects?: number
  /** Base reconnect backoff delay in ms (default 500). */
  baseDelayMs?: number
  /** Maximum reconnect backoff delay in ms (default 30_000). */
  maxDelayMs?: number
  /** Symmetric jitter ratio in [0, 1] (default 0.25). */
  jitterRatio?: number
  /** Heartbeat silence watchdog timeout in ms (default 65_000; 0 disables watchdog). */
  heartbeatTimeoutMs?: number
  /** Maximum number of frames to yield before ending. */
  maxEvents?: number
  /** Invoked before sleeping for each reconnect attempt. */
  onReconnect?: (info: FirehoseStreamReconnect) => void
  /** Injectable PRNG in [0, 1) for deterministic jitter in tests. */
  random?: () => number
  /** Injectable sleep for deterministic reconnect tests. */
  sleep?: (ms: number) => Promise<void>
  /** Injectable clock in ms. */
  now?: () => number
  /** Injectable WebSocket factory. */
  webSocket?: FirehoseWebSocketFactory
}

export interface FirehoseStreamOptions extends FirehoseReliabilityOptions {
  /** Transport: `"ws"` (`/v1/firehose/stream`, default) or `"sse"` (`/v1/firehose/events`). */
  transport?: "ws" | "sse"
  /** Stream scope: `"filtered"` (Pro/Max) or `"all"` (Max/read key, WS only). */
  scope?: FirehoseScope
  /** Subset of event types (`trade`, `create`, `createPool`, `migrate`, `liquidity`, `transfer`). */
  events?: readonly FirehoseEventType[]
  /** Solana base58 mint addresses (up to 500). */
  mints?: readonly string[]
  /** Solana base58 wallet addresses (up to 500). */
  wallets?: readonly string[]
  /** Lowercase venue slugs (up to 32). */
  venues?: readonly string[]
  /** Minimum trade USD size. */
  min_usd?: number
  /** Minimum trade/transfer SOL size. */
  min_sol?: number
  /** Initial sequence cursor to resume from. */
  since?: number
  /** Boot epoch paired with `since`. */
  epoch?: string
  /** Server frame batching window in ms (`0` or `50..250`, WS only). */
  batch_ms?: number
  /** Invoked when the server emits a `gap` frame (evicted `since` or epoch change). */
  onGap?: (gap: FirehoseGapServerFrame) => void
}

export interface DataSwapsStreamOptions extends FirehoseReliabilityOptions {
  /** Solana base58 mint addresses (up to 1,000). */
  mints?: readonly string[]
  /** Optional lifecycle events (`create`, `createPool`, `migrate`). */
  events?: readonly FirehoseLifecycleEvent[]
}

export interface DataPricesStreamOptions extends FirehoseReliabilityOptions {
  /** Solana base58 mint addresses (up to 200). */
  mints?: readonly string[]
}

export interface FeedSwapsStreamOptions extends FirehoseReliabilityOptions {
  /** Base HTTP/WS API URL (defaults to {@link FEED_SWAPS_DEFAULT_API_URL}). */
  apiUrl?: string
  /** Deduplicate swaps by `txHash` across reconnect snapshots (default `true`). */
  dedupe?: boolean
  /** Called whenever any live frame or snapshot arrives (for health/ticker updates). */
  onFrame?: (frame: FeedSwapsStreamFrame) => void
}

export interface CandleDataFirehoseClientOptions {
  /** Production Candle API key (`cndl_live_...`). */
  apiKey: string
  /** Base URL (HTTPS only). Defaults to {@link CANDLE_DATA_DEFAULT_URL}. */
  apiUrl?: string
  /** Auth header mode. Defaults to `"x-api-key"`. */
  authHeader?: CandleDataAuthHeader
  /** Injectable fetch (automatically wrapped with `keyedRedirectGuard`). */
  fetch?: typeof fetch
  /** Injectable WebSocket factory. */
  webSocket?: FirehoseWebSocketFactory
  /** HTTP request timeout in ms (default {@link HACC_CALL_TIMEOUT_MS}). */
  callTimeoutMs?: number
  /** Injectable sleep for reconnects. */
  sleep?: (ms: number) => Promise<void>
  /** Injectable clock in ms. */
  now?: () => number
  /** Injectable PRNG for reconnect jitter. */
  random?: () => number
}

export interface CandleDataFirehoseClient {
  /** `GET /v1/firehose/status` (Free, Pro, Max). */
  status(opts?: { signal?: AbortSignal }): Promise<FirehoseStatusResponse>
  /** `GET /v1/firehose/swaps` bounded live in-memory ring snapshot (Pro/Max or read key). */
  swaps(params: FirehoseSwapsSnapshotParams, opts?: { signal?: AbortSignal }): Promise<FirehoseSwapsSnapshotResponse>
  /** `GET /v1/firehose/flow` live multi-mint flow aggregation over the firehose ring (Pro/Max or read key). */
  flow(params: FirehoseFlowSnapshotParams, opts?: { signal?: AbortSignal }): Promise<FirehoseFlowSnapshotResponse>
  /** `GET /v1/firehose/stream` (WS, default) or `GET /v1/firehose/events` (SSE). */
  stream(opts?: FirehoseStreamOptions): AsyncIterable<FirehoseServerFrame>
  /** Convenience SSE wrapper for `GET /v1/firehose/events`. */
  events(opts?: Omit<FirehoseStreamOptions, "transport">): AsyncIterable<FirehoseServerFrame>
  /** `GET /v1/swaps/stream` per-mint Solana swaps & lifecycle WS stream. */
  streamSwaps(opts?: DataSwapsStreamOptions): AsyncIterable<DataSwapStreamFrame>
  /** `GET /v1/prices/stream` per-mint coalesced price tick WS stream. */
  streamPrices(opts?: DataPricesStreamOptions): AsyncIterable<DataPriceStreamFrame>
}

export function isValidSolanaMint(value: unknown): value is string {
  return typeof value === "string" && SOLANA_BASE58_RE.test(value)
}

export function isFirehoseEventType(value: unknown): value is FirehoseEventType {
  return typeof value === "string" && FIREHOSE_EVENT_SET.has(value)
}

export function isFirehoseLifecycleEvent(value: unknown): value is FirehoseLifecycleEvent {
  return typeof value === "string" && FIREHOSE_LIFECYCLE_SET.has(value)
}

export function isFirehoseScope(value: unknown): value is FirehoseScope {
  return typeof value === "string" && FIREHOSE_SCOPE_SET.has(value)
}

export function isFirehoseVenueSlug(value: unknown): value is string {
  return typeof value === "string" && FIREHOSE_VENUE_SLUG_RE.test(value)
}

export function feedSwapChannelFor(mint: string): string {
  if (!isValidSolanaMint(mint)) {
    throw new HaccValidationError("INVALID_MINT", `Invalid Solana mint address: ${mint}`)
  }
  return `swaps:solana:${mint}`
}

/**
 * Merges incoming `FeedLiveSolanaSwap` items into a newest-first bounded ring deduplicated by `txHash`.
 * Never fabricates `0` or `""` for `null` fields.
 */
export function mergeFeedSwapRing(
  existing: readonly FeedLiveSolanaSwap[],
  incoming: readonly FeedLiveSolanaSwap[],
  maxSize = FEED_SWAPS_DEFAULT_RING_SIZE,
): FeedLiveSolanaSwap[] {
  const cap = Math.max(1, Math.floor(maxSize))
  const byHash = new Map<string, FeedLiveSolanaSwap>()
  for (const item of existing) {
    if (item && typeof item.txHash === "string" && item.txHash.length > 0) {
      byHash.set(item.txHash, item)
    }
  }
  for (const item of incoming) {
    if (item && typeof item.txHash === "string" && item.txHash.length > 0 && !byHash.has(item.txHash)) {
      byHash.set(item.txHash, item)
    }
  }
  const merged = [...byHash.values()]
  merged.sort((a, b) => b.ts - a.ts)
  if (merged.length > cap) merged.length = cap
  return merged
}

/**
 * Computes jittered exponential backoff delay in ms for 1-based reconnect attempt `attempt`.
 */
export function computeJitteredBackoffMs(
  attempt: number,
  opts: {
    baseDelayMs?: number
    maxDelayMs?: number
    jitterRatio?: number
    random?: () => number
  } = {},
): number {
  const base = Math.max(1, opts.baseDelayMs ?? FIREHOSE_RECONNECT_BASE_MS)
  const max = Math.max(base, opts.maxDelayMs ?? FIREHOSE_RECONNECT_MAX_MS)
  const ratio = Math.min(1, Math.max(0, opts.jitterRatio ?? FIREHOSE_RECONNECT_JITTER_RATIO))
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt - 1))
  if (ratio === 0) return Math.round(exp)
  const r = opts.random ? opts.random() : Math.random()
  const clamped = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5
  const factor = 1 + (clamped * 2 - 1) * ratio
  return Math.max(1, Math.round(Math.min(max, exp * factor)))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validateHttpsBaseUrl(rawUrl: string): { httpRoot: string; wsRoot: string } {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new HaccValidationError("INVALID_URL", `Candle Data URL is not a valid URL: ${rawUrl}`)
  }
  if (parsed.protocol !== "https:") {
    throw new HaccValidationError("INVALID_URL", `Candle Data URL must use https: (got ${parsed.protocol})`)
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HaccValidationError("INVALID_URL", "Candle Data URL must not contain credentials, query, or fragment.")
  }
  const httpRoot = parsed.origin + parsed.pathname.replace(/\/+$/, "")
  const wsRoot = `wss://${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`
  return { httpRoot, wsRoot }
}

function validateFeedWsBaseUrl(rawUrl: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new HaccValidationError("INVALID_URL", `Candle Feed URL is not a valid URL: ${rawUrl}`)
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new HaccValidationError("INVALID_URL", "Candle Feed URL must not contain credentials, query, or fragment.")
  }
  const basePath = parsed.pathname.replace(/\/+$/, "")
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") {
    return `wss://${parsed.host}${basePath}`
  }
  if (parsed.protocol === "http:" || parsed.protocol === "ws:") {
    const host = parsed.hostname.toLowerCase()
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
      return `ws://${parsed.host}${basePath}`
    }
    throw new HaccValidationError("INVALID_URL", "Candle Feed URL must use https: or wss: for non-loopback hosts.")
  }
  throw new HaccValidationError("INVALID_URL", `Candle Feed URL has unsupported protocol: ${parsed.protocol}`)
}

function buildAuthHeaders(apiKey: string, authHeader: CandleDataAuthHeader): Record<string, string> {
  if (authHeader === "bearer") {
    return { Authorization: `Bearer ${apiKey}` }
  }
  return { "x-api-key": apiKey }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function defaultWebSocketFactory(url: string, headers: Record<string, string>): FirehoseWebSocketLike {
  const WsCtor = globalThis.WebSocket as unknown as new (
    url: string,
    init?: { headers?: Record<string, string> },
  ) => FirehoseWebSocketLike
  if (typeof WsCtor !== "function") {
    throw new HaccApiError("WebSocket is not available in this runtime.", 0, "WEBSOCKET_UNAVAILABLE")
  }
  if (Object.keys(headers).length === 0) {
    return new (WsCtor as unknown as new (url: string) => FirehoseWebSocketLike)(url)
  }
  return new WsCtor(url, { headers })
}

function decodeWsMessageText(rawEvent: unknown): string {
  const data = isRecord(rawEvent) && "data" in rawEvent ? rawEvent.data : rawEvent
  if (typeof data === "string") return data
  if (data instanceof Uint8Array) return new TextDecoder().decode(data)
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  return String(data ?? "")
}

function isRetryableStreamError(err: unknown): boolean {
  if (err instanceof HaccValidationError) return false
  if (err instanceof CrossOriginRedirectError) return false
  if (err instanceof HaccApiError) {
    if (err.code === "HEARTBEAT_TIMEOUT" || err.code === "WEBSOCKET_ERROR" || err.code === "WEBSOCKET_CLOSED") {
      return true
    }
    if (err.status === 0 || err.status === 429 || err.status >= 500) return true
    return false
  }
  return true
}

function validateMintsList(mints: readonly string[], cap: number, label: string): string[] {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const raw of mints) {
    const mint = raw.trim()
    if (!isValidSolanaMint(mint)) {
      throw new HaccValidationError("INVALID_MINT", `${label}: invalid Solana mint address "${raw}".`)
    }
    if (!seen.has(mint)) {
      seen.add(mint)
      deduped.push(mint)
    }
  }
  if (deduped.length > cap) {
    throw new HaccValidationError("TOO_MANY_MINTS", `${label}: at most ${cap} mints allowed (got ${deduped.length}).`)
  }
  return deduped
}

function validateWalletsList(wallets: readonly string[], cap: number): string[] {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const raw of wallets) {
    const wallet = raw.trim()
    if (!isValidSolanaMint(wallet)) {
      throw new HaccValidationError("INVALID_WALLET", `Invalid Solana wallet address "${raw}".`)
    }
    if (!seen.has(wallet)) {
      seen.add(wallet)
      deduped.push(wallet)
    }
  }
  if (deduped.length > cap) {
    throw new HaccValidationError("TOO_MANY_WALLETS", `At most ${cap} wallets allowed (got ${deduped.length}).`)
  }
  return deduped
}

function validateVenuesList(venues: readonly string[]): string[] {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const raw of venues) {
    const slug = raw.trim().toLowerCase()
    if (!isFirehoseVenueSlug(slug)) {
      throw new HaccValidationError(
        "INVALID_VENUE",
        `Invalid venue slug "${raw}" (must match /^[a-z0-9][a-z0-9_-]{0,31}$/).`,
      )
    }
    if (!seen.has(slug)) {
      seen.add(slug)
      deduped.push(slug)
    }
  }
  if (deduped.length > FIREHOSE_VENUES_CAP) {
    throw new HaccValidationError(
      "TOO_MANY_VENUES",
      `At most ${FIREHOSE_VENUES_CAP} venues allowed (got ${deduped.length}).`,
    )
  }
  return deduped
}

function validateNonNegativeFinite(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new HaccValidationError("INVALID_PARAM", `${name} must be a finite number >= 0.`)
  }
  return value
}

function validateSafeIntRange(value: number, min: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HaccValidationError("INVALID_PARAM", `${name} must be an integer between ${min} and ${max}.`)
  }
  return value
}

/**
 * Validates and builds the query string for `/v1/firehose/stream` or `/v1/firehose/events`.
 */
export function buildFirehoseQuery(
  opts: FirehoseStreamOptions,
  cursor: { since?: number; epoch?: string } = {},
): string {
  const transport = opts.transport ?? "ws"
  const scope = opts.scope ?? "filtered"
  if (!isFirehoseScope(scope)) {
    throw new HaccValidationError("INVALID_SCOPE", `Invalid firehose scope: ${String(scope)}.`)
  }
  if (transport === "sse" && scope === "all") {
    throw new HaccValidationError(
      "INVALID_SCOPE",
      "SSE /v1/firehose/events supports filtered mode only (use WebSocket for scope=all).",
    )
  }

  const params = new URLSearchParams()
  if (opts.scope !== undefined) params.set("scope", scope)

  if (opts.events !== undefined) {
    if (opts.events.length === 0) {
      throw new HaccValidationError("INVALID_EVENTS", "events must not be empty when provided.")
    }
    const cleanEvents: FirehoseEventType[] = []
    for (const ev of opts.events) {
      if (!isFirehoseEventType(ev)) {
        throw new HaccValidationError(
          "INVALID_EVENTS",
          `Invalid firehose event "${String(ev)}". Allowed: ${FIREHOSE_EVENT_TYPES.join(", ")}.`,
        )
      }
      if (!cleanEvents.includes(ev)) cleanEvents.push(ev)
    }
    params.set("events", cleanEvents.join(","))
  }

  if (opts.mints !== undefined && opts.mints.length > 0) {
    const mints = validateMintsList(opts.mints, FIREHOSE_MINTS_CAP, "firehose mints")
    params.set("mints", mints.join(","))
  }

  if (opts.wallets !== undefined && opts.wallets.length > 0) {
    const wallets = validateWalletsList(opts.wallets, FIREHOSE_WALLETS_CAP)
    params.set("wallets", wallets.join(","))
  }

  if (opts.venues !== undefined && opts.venues.length > 0) {
    const venues = validateVenuesList(opts.venues)
    params.set("venues", venues.join(","))
  }

  if (opts.min_usd !== undefined) {
    params.set("min_usd", String(validateNonNegativeFinite(opts.min_usd, "min_usd")))
  }

  if (opts.min_sol !== undefined) {
    params.set("min_sol", String(validateNonNegativeFinite(opts.min_sol, "min_sol")))
  }

  if (opts.batch_ms !== undefined) {
    if (transport === "sse") {
      throw new HaccValidationError("INVALID_PARAM", "batch_ms is supported on WebSocket /v1/firehose/stream only.")
    }
    if (
      !Number.isSafeInteger(opts.batch_ms) ||
      (opts.batch_ms !== 0 && (opts.batch_ms < FIREHOSE_BATCH_MIN_MS || opts.batch_ms > FIREHOSE_BATCH_MAX_MS))
    ) {
      throw new HaccValidationError(
        "INVALID_PARAM",
        `batch_ms must be 0 or an integer between ${FIREHOSE_BATCH_MIN_MS} and ${FIREHOSE_BATCH_MAX_MS}.`,
      )
    }
    params.set("batch_ms", String(opts.batch_ms))
  }

  const effectiveSince = cursor.since ?? opts.since
  if (effectiveSince !== undefined) {
    if (!Number.isSafeInteger(effectiveSince) || effectiveSince < 0) {
      throw new HaccValidationError("INVALID_PARAM", "since must be a non-negative integer.")
    }
    params.set("since", String(effectiveSince))
  }

  const effectiveEpoch = cursor.epoch ?? opts.epoch
  if (effectiveEpoch !== undefined && effectiveEpoch.trim().length > 0) {
    params.set("epoch", effectiveEpoch.trim())
  }

  const qs = params.toString()
  return qs ? `?${qs}` : ""
}

/** Parses one JSON firehose server frame (`hello`, `event`, `batch`, `gap`, `ping`, `subscribed`, `unsubscribed`, `error`). */
export function parseFirehoseServerFrame(raw: string): FirehoseServerFrame | null {
  if (!raw || raw.trim().length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null
  switch (parsed.type) {
    case "hello":
    case "event":
    case "batch":
    case "gap":
    case "ping":
    case "subscribed":
    case "unsubscribed":
    case "error":
      return parsed as unknown as FirehoseServerFrame
    default:
      return null
  }
}

/** Parses one `/v1/swaps/stream` JSON frame. */
export function parseDataSwapStreamFrame(raw: string): DataSwapStreamFrame | null {
  if (!raw || raw.trim().length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null
  switch (parsed.type) {
    case "swap":
    case "create":
    case "createPool":
    case "migrate":
    case "subscribed":
    case "unsubscribed":
    case "events_subscribed":
    case "events_unsubscribed":
    case "ping":
    case "error":
      return parsed as unknown as DataSwapStreamFrame
    default:
      return null
  }
}

/** Parses one `/v1/prices/stream` JSON frame. */
export function parseDataPriceStreamFrame(raw: string): DataPriceStreamFrame | null {
  if (!raw || raw.trim().length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null
  switch (parsed.type) {
    case "tick":
    case "subscribed":
    case "unsubscribed":
    case "ping":
    case "error":
      return parsed as unknown as DataPriceStreamFrame
    default:
      return null
  }
}

/** Parses one `swaps_snapshot` or `swap` frame from `/api/v1/feed/stream`. Returns null for unrelated feed frames. */
export function parseFeedSwapsFrame(raw: string): FeedSwapsStreamFrame | null {
  if (!raw || raw.trim().length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  if (parsed.type === "swaps_snapshot" && typeof parsed.channel === "string" && Array.isArray(parsed.swaps)) {
    return {
      type: "swaps_snapshot",
      channel: parsed.channel,
      swaps: parsed.swaps as FeedLiveSolanaSwap[],
    }
  }
  if (parsed.type === "swap" && typeof parsed.channel === "string" && isRecord(parsed.swap)) {
    return {
      type: "swap",
      channel: parsed.channel,
      swap: parsed.swap as unknown as FeedLiveSolanaSwap,
    }
  }
  return null
}

/** Bounded FIFO set for reconnect deduplication. */
class BoundedSeenSet {
  private readonly items = new Set<string>()
  constructor(private readonly cap: number) {}
  has(key: string): boolean {
    return this.items.has(key)
  }
  add(key: string): void {
    if (this.items.has(key)) return
    this.items.add(key)
    if (this.items.size > this.cap) {
      const oldest = this.items.values().next().value
      if (oldest !== undefined) this.items.delete(oldest)
    }
  }
}

/**
 * Wraps a WebSocket connection with a heartbeat silence watchdog and clean AbortSignal teardown.
 * Yields raw text frames; throws `HaccApiError(..., "HEARTBEAT_TIMEOUT" | "WEBSOCKET_ERROR" | "WEBSOCKET_CLOSED")`
 * when silence exceeds `heartbeatTimeoutMs` or the socket errors/evicts (`1013` etc.).
 */
async function* readWebSocketMessages(params: {
  url: string
  headers: Record<string, string>
  webSocket: FirehoseWebSocketFactory
  heartbeatTimeoutMs: number
  signal?: AbortSignal
  onOpenSend?: string
}): AsyncIterable<string> {
  if (params.signal?.aborted) return
  const ws = params.webSocket(params.url, params.headers)

  type QueueItem = { kind: "msg"; text: string } | { kind: "done"; error?: Error }
  const queue: QueueItem[] = []
  let wake: (() => void) | null = null
  let closed = false
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined

  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearTimeout(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  const push = (item: QueueItem) => {
    if (closed && item.kind === "msg") return
    if (item.kind === "done") {
      if (closed) return
      closed = true
      clearHeartbeat()
    }
    queue.push(item)
    const fn = wake
    wake = null
    fn?.()
  }

  const armHeartbeat = () => {
    clearHeartbeat()
    if (params.heartbeatTimeoutMs <= 0 || closed) return
    heartbeatTimer = setTimeout(() => {
      if (closed) return
      try {
        ws.close(4000, "heartbeat timeout")
      } catch {
        // already closed
      }
      push({
        kind: "done",
        error: new HaccApiError(
          `Stream silent for ${params.heartbeatTimeoutMs}ms (heartbeat timeout).`,
          0,
          "HEARTBEAT_TIMEOUT",
        ),
      })
    }, params.heartbeatTimeoutMs)
  }

  let sentOnOpen = false
  const sendInitial = () => {
    if (sentOnOpen || !params.onOpenSend || !ws.send) return
    sentOnOpen = true
    try {
      ws.send(params.onOpenSend)
    } catch (err) {
      push({
        kind: "done",
        error: new HaccApiError(
          err instanceof Error ? err.message : "Failed to send WebSocket subscribe frame.",
          0,
          "WEBSOCKET_ERROR",
        ),
      })
    }
  }

  const onOpen = () => {
    armHeartbeat()
    sendInitial()
  }

  const onMessage = (rawEvent: unknown) => {
    armHeartbeat()
    push({ kind: "msg", text: decodeWsMessageText(rawEvent) })
  }

  const onError = (err: unknown) => {
    const message = isRecord(err) && typeof err.message === "string" ? err.message : "WebSocket connection error."
    push({ kind: "done", error: new HaccApiError(message, 0, "WEBSOCKET_ERROR") })
  }

  const onClose = (closeEv: unknown) => {
    const code = isRecord(closeEv) && typeof closeEv.code === "number" ? closeEv.code : undefined
    const reason = isRecord(closeEv) && typeof closeEv.reason === "string" ? closeEv.reason : undefined
    if (code === 1013) {
      push({
        kind: "done",
        error: new HaccApiError(reason || "WebSocket slow consumer evicted (1013).", 0, "WEBSOCKET_CLOSED"),
      })
      return
    }
    if (code !== undefined && code !== 1000 && code !== 1001) {
      push({
        kind: "done",
        error: new HaccApiError(reason || `WebSocket closed (${code}).`, 0, "WEBSOCKET_CLOSED"),
      })
      return
    }
    push({ kind: "done" })
  }

  const onAbort = () => {
    try {
      ws.close(1000, "aborted")
    } catch {
      // already closed
    }
    push({ kind: "done" })
  }

  ws.addEventListener("open", onOpen)
  ws.addEventListener("message", onMessage)
  ws.addEventListener("error", onError)
  ws.addEventListener("close", onClose)
  params.signal?.addEventListener("abort", onAbort, { once: true })

  armHeartbeat()
  // If an injected fake socket starts already OPEN (readyState === 1), send subscribe immediately.
  if (ws.readyState === 1) {
    sendInitial()
  }

  try {
    while (true) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve
        })
      }
      const next = queue.shift()
      if (!next) continue
      if (next.kind === "done") {
        if (next.error) throw next.error
        return
      }
      yield next.text
    }
  } finally {
    clearHeartbeat()
    params.signal?.removeEventListener("abort", onAbort)
    ws.removeEventListener?.("open", onOpen)
    ws.removeEventListener?.("message", onMessage)
    ws.removeEventListener?.("error", onError)
    ws.removeEventListener?.("close", onClose)
    try {
      ws.close(1000, "done")
    } catch {
      // already closed
    }
  }
}

/**
 * Wraps an SSE ReadableStream with a heartbeat silence watchdog that resets on every raw chunk
 * (including `: ping\n\n` keepalive comments), aborting with `HEARTBEAT_TIMEOUT` on silence.
 */
function watchSseBodyHeartbeat(
  body: ReadableStream<Uint8Array>,
  heartbeatTimeoutMs: number,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  if (heartbeatTimeoutMs <= 0) return body
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined)
        controller.close()
        return
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      let timedOut = false
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(
            new HaccApiError(
              `SSE stream silent for ${heartbeatTimeoutMs}ms (heartbeat timeout).`,
              0,
              "HEARTBEAT_TIMEOUT",
            ),
          )
        }, heartbeatTimeoutMs)
      })
      try {
        const result = await Promise.race([reader.read(), timeoutPromise])
        if (timer !== undefined) clearTimeout(timer)
        if (result.done) {
          controller.close()
          return
        }
        controller.enqueue(result.value)
      } catch (err) {
        if (timer !== undefined) clearTimeout(timer)
        if (timedOut) {
          void reader.cancel().catch(() => undefined)
        }
        controller.error(err)
      }
    },
    cancel() {
      return reader.cancel().catch(() => undefined)
    },
  })
}

/**
 * Incremental SSE frame parser for `/v1/firehose/events`.
 * Parses `hello`, `event`, `batch`, `gap`, `ping`, `subscribed`, `unsubscribed`, and `error` frames
 * while ignoring `: ping` keepalive comments (which still reset the heartbeat watchdog at the stream layer).
 */
export async function* parseFirehoseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<FirehoseServerFrame> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let dataLines: string[] = []

  const flush = (): FirehoseServerFrame | null => {
    if (dataLines.length === 0) return null
    const data = dataLines.join("\n")
    dataLines = []
    return parseFirehoseServerFrame(data)
  }

  try {
    while (true) {
      if (signal?.aborted) break
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (line === "") {
          const frame = flush()
          if (frame) yield frame
          continue
        }
        if (line.startsWith(":")) continue
        const colon = line.indexOf(":")
        const field = colon === -1 ? line : line.slice(0, colon)
        let val = colon === -1 ? "" : line.slice(colon + 1)
        if (val.startsWith(" ")) val = val.slice(1)
        if (field === "data") dataLines.push(val)
      }
    }
    buffer += decoder.decode()
    if (buffer.length > 0 && !buffer.startsWith(":")) {
      const colon = buffer.indexOf(":")
      const field = colon === -1 ? buffer : buffer.slice(0, colon)
      let val = colon === -1 ? "" : buffer.slice(colon + 1)
      if (val.startsWith(" ")) val = val.slice(1)
      if (field === "data") dataLines.push(val)
    }
    const trailing = flush()
    if (trailing) yield trailing
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function fetchJsonWithTimeout<T>(params: {
  doFetch: typeof fetch
  url: string
  headers: Record<string, string>
  timeoutMs: number
  route: string
  signal?: AbortSignal
}): Promise<T> {
  const controller = new AbortController()
  const onOuterAbort = () => controller.abort()
  if (params.signal) {
    if (params.signal.aborted) controller.abort()
    else params.signal.addEventListener("abort", onOuterAbort, { once: true })
  }
  const timer = params.timeoutMs > 0 ? setTimeout(() => controller.abort(), params.timeoutMs) : undefined
  try {
    const response = await params.doFetch(params.url, {
      method: "GET",
      headers: {
        accept: "application/json",
        ...params.headers,
      },
      signal: controller.signal,
    })
    if (!response.ok) {
      const received: unknown = await response.json().catch(() => undefined)
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
      const message =
        isRecord(received) && typeof received.error === "string"
          ? received.error
          : `Candle Data ${params.route} failed (${response.status}).`
      throw new HaccApiError(message, response.status, code, received, params.route)
    }
    return (await response.json()) as T
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    params.signal?.removeEventListener("abort", onOuterAbort)
  }
}

/**
 * Creates a dependency-free Candle Data Firehose, Swap, and Price client.
 *
 * Defaults to {@link CANDLE_DATA_DEFAULT_URL} (over `wss:` for WebSocket streams) and `x-api-key`,
 * wrapping all HTTP and SSE requests with {@link keyedRedirectGuard} so credentials never cross origins.
 */
export function createCandleDataFirehoseClient(options: CandleDataFirehoseClientOptions): CandleDataFirehoseClient {
  const apiUrl = options.apiUrl ?? CANDLE_DATA_DEFAULT_URL
  const { httpRoot, wsRoot } = validateHttpsBaseUrl(apiUrl)
  const authHeader: CandleDataAuthHeader = options.authHeader ?? "x-api-key"
  const rawKey = options.apiKey.trim()
  const guardedFetch = keyedRedirectGuard(options.fetch ?? globalThis.fetch)
  const callTimeoutMs = options.callTimeoutMs ?? HACC_CALL_TIMEOUT_MS
  const defaultWs = options.webSocket ?? defaultWebSocketFactory
  const defaultClock = options.now ?? Date.now
  const defaultRandom = options.random

  const authHeaders = () => buildAuthHeaders(rawKey, authHeader)

  async function status(opts: { signal?: AbortSignal } = {}): Promise<FirehoseStatusResponse> {
    return fetchJsonWithTimeout<FirehoseStatusResponse>({
      doFetch: guardedFetch,
      url: `${httpRoot}/v1/firehose/status`,
      headers: authHeaders(),
      timeoutMs: callTimeoutMs,
      route: "GET /v1/firehose/status",
      signal: opts.signal,
    })
  }

  async function swaps(
    params: FirehoseSwapsSnapshotParams,
    opts: { signal?: AbortSignal } = {},
  ): Promise<FirehoseSwapsSnapshotResponse> {
    const mint = params.mint?.trim() ?? ""
    if (!isValidSolanaMint(mint)) {
      throw new HaccValidationError("INVALID_MINT", `Invalid Solana mint address: ${String(params.mint)}`)
    }
    const query = new URLSearchParams()
    query.set("mint", mint)
    if (params.limit !== undefined) {
      query.set("limit", String(validateSafeIntRange(params.limit, 1, FIREHOSE_SWAPS_LIMIT_MAX, "limit")))
    }
    if (params.since !== undefined) {
      if (!Number.isSafeInteger(params.since) || params.since < 0) {
        throw new HaccValidationError("INVALID_PARAM", "since must be a non-negative integer.")
      }
      query.set("since", String(params.since))
    }
    if (params.venues !== undefined && params.venues.length > 0) {
      query.set("venues", validateVenuesList(params.venues).join(","))
    }
    if (params.min_usd !== undefined) {
      query.set("min_usd", String(validateNonNegativeFinite(params.min_usd, "min_usd")))
    }
    if (params.min_sol !== undefined) {
      query.set("min_sol", String(validateNonNegativeFinite(params.min_sol, "min_sol")))
    }
    return fetchJsonWithTimeout<FirehoseSwapsSnapshotResponse>({
      doFetch: guardedFetch,
      url: `${httpRoot}/v1/firehose/swaps?${query.toString()}`,
      headers: authHeaders(),
      timeoutMs: callTimeoutMs,
      route: "GET /v1/firehose/swaps",
      signal: opts.signal,
    })
  }

  async function flow(
    params: FirehoseFlowSnapshotParams,
    opts: { signal?: AbortSignal } = {},
  ): Promise<FirehoseFlowSnapshotResponse> {
    if (!Array.isArray(params.mints) || params.mints.length === 0) {
      throw new HaccValidationError("INVALID_MINT", "mints must contain at least one Solana mint address.")
    }
    const mints = validateMintsList(params.mints, FIREHOSE_FLOW_MINTS_MAX, "firehose flow mints")
    const query = new URLSearchParams()
    query.set("mints", mints.join(","))
    if (params.window_seconds !== undefined) {
      query.set(
        "window_seconds",
        String(
          validateSafeIntRange(
            params.window_seconds,
            FIREHOSE_FLOW_WINDOW_MIN,
            FIREHOSE_FLOW_WINDOW_MAX,
            "window_seconds",
          ),
        ),
      )
    }
    if (params.venues !== undefined && params.venues.length > 0) {
      query.set("venues", validateVenuesList(params.venues).join(","))
    }
    return fetchJsonWithTimeout<FirehoseFlowSnapshotResponse>({
      doFetch: guardedFetch,
      url: `${httpRoot}/v1/firehose/flow?${query.toString()}`,
      headers: authHeaders(),
      timeoutMs: callTimeoutMs,
      route: "GET /v1/firehose/flow",
      signal: opts.signal,
    })
  }

  async function* firehoseWsOnce(
    opts: FirehoseStreamOptions,
    cursor: { since?: number; epoch?: string },
  ): AsyncIterable<FirehoseServerFrame> {
    const query = buildFirehoseQuery(opts, cursor)
    const wsFactory = opts.webSocket ?? defaultWs
    const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS
    for await (const text of readWebSocketMessages({
      url: `${wsRoot}/v1/firehose/stream${query}`,
      headers: authHeaders(),
      webSocket: wsFactory,
      heartbeatTimeoutMs,
      signal: opts.signal,
    })) {
      const frame = parseFirehoseServerFrame(text)
      if (frame) yield frame
    }
  }

  async function* firehoseSseOnce(
    opts: FirehoseStreamOptions,
    cursor: { since?: number; epoch?: string },
  ): AsyncIterable<FirehoseServerFrame> {
    const query = buildFirehoseQuery({ ...opts, transport: "sse" }, cursor)
    const headers: Record<string, string> = {
      accept: "text/event-stream",
      ...authHeaders(),
      ...(cursor.since !== undefined ? { "last-event-id": String(cursor.since) } : {}),
    }
    const response = await guardedFetch(`${httpRoot}/v1/firehose/events${query}`, {
      method: "GET",
      headers,
      signal: opts.signal,
    })
    if (!response.ok) {
      const received: unknown = await response.json().catch(() => undefined)
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
      const message =
        isRecord(received) && typeof received.error === "string"
          ? received.error
          : `Candle Data GET /v1/firehose/events failed (${response.status}).`
      throw new HaccApiError(message, response.status, code, received, "GET /v1/firehose/events")
    }
    if (!response.body) {
      throw new HaccApiError("Firehose SSE response had no body.", response.status, "BAD_RESPONSE")
    }
    const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS
    const watchedBody = watchSseBodyHeartbeat(response.body, heartbeatTimeoutMs, opts.signal)
    yield* parseFirehoseSseStream(watchedBody, opts.signal)
  }

  async function* stream(opts: FirehoseStreamOptions = {}): AsyncIterable<FirehoseServerFrame> {
    // Validate query eagerly before opening any socket/request.
    buildFirehoseQuery(opts)
    const transport = opts.transport ?? "ws"
    const maxReconnects = opts.reconnect ? (opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS) : 0
    const maxEvents = opts.maxEvents
    const now = opts.now ?? defaultClock
    const sleep = opts.sleep ?? options.sleep ?? ((ms: number) => defaultSleep(ms, opts.signal))
    const random = opts.random ?? defaultRandom
    const seen = opts.reconnect ? new BoundedSeenSet(SEEN_CURSOR_CAP) : undefined

    let cursorSince: number | undefined = opts.since
    let cursorEpoch: string | undefined = opts.epoch
    let attempt = 0
    let emitted = 0

    while (true) {
      if (opts.signal?.aborted) return
      if (maxEvents !== undefined && emitted >= maxEvents) return
      const openedAt = now()
      let failure: Error | undefined

      try {
        const iterable =
          transport === "sse"
            ? firehoseSseOnce(opts, { since: cursorSince, epoch: cursorEpoch })
            : firehoseWsOnce(opts, { since: cursorSince, epoch: cursorEpoch })

        for await (const frame of iterable) {
          attempt = 0
          if (frame.type === "hello") {
            if (frame.epoch) cursorEpoch = frame.epoch
            yield frame
            emitted++
            if (maxEvents !== undefined && emitted >= maxEvents) return
            continue
          }
          if (frame.type === "gap") {
            if (frame.epoch) cursorEpoch = frame.epoch
            if (Number.isSafeInteger(frame.head_seq) && frame.head_seq >= 0) {
              cursorSince = frame.head_seq
            }
            opts.onGap?.(frame)
            yield frame
            emitted++
            if (maxEvents !== undefined && emitted >= maxEvents) return
            continue
          }
          if (frame.type === "ping") {
            if (frame.epoch) cursorEpoch = frame.epoch
            yield frame
            emitted++
            if (maxEvents !== undefined && emitted >= maxEvents) return
            continue
          }
          if (frame.type === "event") {
            const key = `${frame.event.epoch}:${frame.event.seq}`
            if (seen?.has(key)) continue
            seen?.add(key)
            cursorEpoch = frame.event.epoch
            cursorSince = frame.event.seq
            yield frame
            emitted++
            if (maxEvents !== undefined && emitted >= maxEvents) return
            continue
          }
          if (frame.type === "batch") {
            const filtered = seen
              ? frame.events.filter((ev) => {
                  const key = `${ev.epoch}:${ev.seq}`
                  if (seen.has(key)) return false
                  seen.add(key)
                  return true
                })
              : frame.events
            cursorEpoch = frame.epoch
            cursorSince = frame.to_seq
            if (filtered.length === 0 && frame.events.length > 0) continue
            const outFrame: FirehoseBatchServerFrame =
              filtered.length === frame.events.length ? frame : { ...frame, count: filtered.length, events: filtered }
            yield outFrame
            emitted++
            if (maxEvents !== undefined && emitted >= maxEvents) return
            continue
          }
          yield frame
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) return
        }
      } catch (err) {
        if (opts.signal?.aborted) return
        if (!opts.reconnect || !isRetryableStreamError(err)) throw err
        failure = err instanceof Error ? err : new Error(String(err))
      }

      if (opts.signal?.aborted) return
      if (now() - openedAt >= FIREHOSE_STREAM_HEALTHY_MS) attempt = 0
      if (attempt >= maxReconnects) {
        if (failure) throw failure
        return
      }
      attempt++
      const delayMs = computeJitteredBackoffMs(attempt, {
        baseDelayMs: opts.baseDelayMs,
        maxDelayMs: opts.maxDelayMs,
        jitterRatio: opts.jitterRatio,
        random,
      })
      opts.onReconnect?.({
        attempt,
        delay_ms: delayMs,
        ...(cursorSince !== undefined ? { since: cursorSince } : {}),
        ...(cursorEpoch !== undefined ? { epoch: cursorEpoch } : {}),
        ...(failure ? { error: failure } : {}),
      })
      await sleep(delayMs)
    }
  }

  function events(opts: Omit<FirehoseStreamOptions, "transport"> = {}): AsyncIterable<FirehoseServerFrame> {
    return stream({ ...opts, transport: "sse" })
  }

  async function* streamSwaps(opts: DataSwapsStreamOptions = {}): AsyncIterable<DataSwapStreamFrame> {
    const params = new URLSearchParams()
    if (opts.mints !== undefined && opts.mints.length > 0) {
      params.set("mints", validateMintsList(opts.mints, DATA_SWAPS_MINTS_CAP, "swaps stream mints").join(","))
    }
    if (opts.events !== undefined && opts.events.length > 0) {
      const clean: FirehoseLifecycleEvent[] = []
      for (const ev of opts.events) {
        if (!isFirehoseLifecycleEvent(ev)) {
          throw new HaccValidationError(
            "INVALID_EVENTS",
            `Invalid swap stream lifecycle event "${String(ev)}". Allowed: ${FIREHOSE_LIFECYCLE_EVENTS.join(", ")}.`,
          )
        }
        if (!clean.includes(ev)) clean.push(ev)
      }
      params.set("events", clean.join(","))
    }
    const qs = params.toString()
    const url = `${wsRoot}/v1/swaps/stream${qs ? `?${qs}` : ""}`
    const maxReconnects = opts.reconnect ? (opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS) : 0
    const maxEvents = opts.maxEvents
    const now = opts.now ?? defaultClock
    const sleep = opts.sleep ?? options.sleep ?? ((ms: number) => defaultSleep(ms, opts.signal))
    const random = opts.random ?? defaultRandom
    const wsFactory = opts.webSocket ?? defaultWs
    const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS

    let attempt = 0
    let emitted = 0
    while (true) {
      if (opts.signal?.aborted) return
      if (maxEvents !== undefined && emitted >= maxEvents) return
      const openedAt = now()
      let failure: Error | undefined
      try {
        for await (const text of readWebSocketMessages({
          url,
          headers: authHeaders(),
          webSocket: wsFactory,
          heartbeatTimeoutMs,
          signal: opts.signal,
        })) {
          const frame = parseDataSwapStreamFrame(text)
          if (!frame) continue
          attempt = 0
          yield frame
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) return
        }
      } catch (err) {
        if (opts.signal?.aborted) return
        if (!opts.reconnect || !isRetryableStreamError(err)) throw err
        failure = err instanceof Error ? err : new Error(String(err))
      }
      if (opts.signal?.aborted) return
      if (now() - openedAt >= FIREHOSE_STREAM_HEALTHY_MS) attempt = 0
      if (attempt >= maxReconnects) {
        if (failure) throw failure
        return
      }
      attempt++
      const delayMs = computeJitteredBackoffMs(attempt, {
        baseDelayMs: opts.baseDelayMs,
        maxDelayMs: opts.maxDelayMs,
        jitterRatio: opts.jitterRatio,
        random,
      })
      opts.onReconnect?.({ attempt, delay_ms: delayMs, ...(failure ? { error: failure } : {}) })
      await sleep(delayMs)
    }
  }

  async function* streamPrices(opts: DataPricesStreamOptions = {}): AsyncIterable<DataPriceStreamFrame> {
    const params = new URLSearchParams()
    if (opts.mints !== undefined && opts.mints.length > 0) {
      params.set("mints", validateMintsList(opts.mints, DATA_PRICES_MINTS_CAP, "prices stream mints").join(","))
    }
    const qs = params.toString()
    const url = `${wsRoot}/v1/prices/stream${qs ? `?${qs}` : ""}`
    const maxReconnects = opts.reconnect ? (opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS) : 0
    const maxEvents = opts.maxEvents
    const now = opts.now ?? defaultClock
    const sleep = opts.sleep ?? options.sleep ?? ((ms: number) => defaultSleep(ms, opts.signal))
    const random = opts.random ?? defaultRandom
    const wsFactory = opts.webSocket ?? defaultWs
    const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS

    let attempt = 0
    let emitted = 0
    while (true) {
      if (opts.signal?.aborted) return
      if (maxEvents !== undefined && emitted >= maxEvents) return
      const openedAt = now()
      let failure: Error | undefined
      try {
        for await (const text of readWebSocketMessages({
          url,
          headers: authHeaders(),
          webSocket: wsFactory,
          heartbeatTimeoutMs,
          signal: opts.signal,
        })) {
          const frame = parseDataPriceStreamFrame(text)
          if (!frame) continue
          attempt = 0
          yield frame
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) return
        }
      } catch (err) {
        if (opts.signal?.aborted) return
        if (!opts.reconnect || !isRetryableStreamError(err)) throw err
        failure = err instanceof Error ? err : new Error(String(err))
      }
      if (opts.signal?.aborted) return
      if (now() - openedAt >= FIREHOSE_STREAM_HEALTHY_MS) attempt = 0
      if (attempt >= maxReconnects) {
        if (failure) throw failure
        return
      }
      attempt++
      const delayMs = computeJitteredBackoffMs(attempt, {
        baseDelayMs: opts.baseDelayMs,
        maxDelayMs: opts.maxDelayMs,
        jitterRatio: opts.jitterRatio,
        random,
      })
      opts.onReconnect?.({ attempt, delay_ms: delayMs, ...(failure ? { error: failure } : {}) })
      await sleep(delayMs)
    }
  }

  return {
    status,
    swaps,
    flow,
    stream,
    events,
    streamSwaps,
    streamPrices,
  }
}

/**
 * Streams live Solana swaps over the public Agent Feed WebSocket (`swaps:solana:<mint>` on
 * `wss://api.alpha.candle.tv/api/v1/feed/stream`, zero API key required).
 *
 * Subscribes up to 5 Solana mints per connection, deduplicates `txHash` across reconnect snapshots
 * when `dedupe !== false`, and applies jittered exponential reconnect + heartbeat silence watchdog.
 */
export async function* streamFeedSwaps(
  mints: string | readonly string[],
  opts: FeedSwapsStreamOptions = {},
): AsyncIterable<FeedSwapsStreamFrame> {
  const list = typeof mints === "string" ? [mints] : [...mints]
  if (list.length === 0) {
    throw new HaccValidationError("INVALID_MINT", "At least one Solana mint address is required.")
  }
  const cleanMints = validateMintsList(list, FEED_SWAPS_MAX_CHANNELS, "feed swap mints")
  const channels = cleanMints.map(feedSwapChannelFor)
  const wsBase = validateFeedWsBaseUrl(opts.apiUrl ?? FEED_SWAPS_DEFAULT_API_URL)
  const url = `${wsBase}/api/v1/feed/stream`
  const subscribePayload = JSON.stringify({ op: "subscribe", swaps: channels })

  const maxReconnects = opts.reconnect ? (opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS) : 0
  const maxEvents = opts.maxEvents
  const dedupe = opts.dedupe !== false
  const seen = dedupe ? new BoundedSeenSet(FEED_SEEN_TX_CAP) : undefined
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? ((ms: number) => defaultSleep(ms, opts.signal))
  const wsFactory = opts.webSocket ?? defaultWebSocketFactory
  const heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? FIREHOSE_DEFAULT_HEARTBEAT_TIMEOUT_MS

  let attempt = 0
  let emitted = 0

  while (true) {
    if (opts.signal?.aborted) return
    if (maxEvents !== undefined && emitted >= maxEvents) return
    const openedAt = now()
    let failure: Error | undefined

    try {
      for await (const text of readWebSocketMessages({
        url,
        headers: {},
        webSocket: wsFactory,
        heartbeatTimeoutMs,
        signal: opts.signal,
        onOpenSend: subscribePayload,
      })) {
        const frame = parseFeedSwapsFrame(text)
        if (!frame) continue
        attempt = 0

        if (frame.type === "swaps_snapshot") {
          const unseenSwaps = seen
            ? frame.swaps.filter((s) => {
                const key = `${frame.channel}:${s.txHash}`
                if (seen.has(key)) return false
                seen.add(key)
                return true
              })
            : frame.swaps
          if (unseenSwaps.length === 0 && frame.swaps.length > 0) continue
          const out: FeedSwapsSnapshotFrame = { ...frame, swaps: unseenSwaps }
          opts.onFrame?.(out)
          yield out
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) return
          continue
        }

        const key = `${frame.channel}:${frame.swap.txHash}`
        if (seen?.has(key)) continue
        seen?.add(key)
        opts.onFrame?.(frame)
        yield frame
        emitted++
        if (maxEvents !== undefined && emitted >= maxEvents) return
      }
    } catch (err) {
      if (opts.signal?.aborted) return
      if (!opts.reconnect || !isRetryableStreamError(err)) throw err
      failure = err instanceof Error ? err : new Error(String(err))
    }

    if (opts.signal?.aborted) return
    if (now() - openedAt >= FIREHOSE_STREAM_HEALTHY_MS) attempt = 0
    if (attempt >= maxReconnects) {
      if (failure) throw failure
      return
    }
    attempt++
    const delayMs = computeJitteredBackoffMs(attempt, {
      baseDelayMs: opts.baseDelayMs,
      maxDelayMs: opts.maxDelayMs,
      jitterRatio: opts.jitterRatio,
      random: opts.random,
    })
    opts.onReconnect?.({ attempt, delay_ms: delayMs, ...(failure ? { error: failure } : {}) })
    await sleep(delayMs)
  }
}
