/**
 * Dependency-free Candle Data client for external cndl_ agents (Waves 2 + 3).
 *
 * Covers the full Candle Data customer surface at {@link CANDLE_DATA_DEFAULT_URL} (overridable via
 * `CANDLE_DATA_URL` / `CANDLE_HACC_URL` / `HACC_API_URL`, HTTPS only):
 * - Signals: list (`GET /v1/signals`), risk (`GET /v1/signals/risk`), calibrated ML scores
 *   (`GET /v1/signals/scores`), curated analyst calls (`GET /v1/trade-signals`), catalog
 *   (`GET /v1/signals/catalog`), and live streaming over SSE (`GET /v1/signals/events` or
 *   `me: true` -> `GET /v1/me/signals/events`) or WebSocket (`GET /v1/signals/stream` or
 *   `me: true` -> `GET /v1/me/signals/stream`), with server-side filters (`pattern`, `group`,
 *   `asset`, `min_score_1h`, `exclude_flags`, `event_kind`, `quality`), `after_id` cursor resume,
 *   `gap` frames and `score` frames (a score landing on a signal already sent). With `reconnect`
 *   the stream resumes from the last id it yielded after the server ends it (every deploy does) or a
 *   reconnect fails, and never yields a signal id twice. Each row carries the wallet's `cluster_id`
 *   and `cluster_size`; the list's `collapse: "cluster"` keeps the first signal per token per cluster.
 * - Runner scores: a day's top wallets (`GET /v1/runner-scores`), one wallet's daily scores
 *   (`GET /v1/runner-scores/wallets/:address`), recall of low-start runners
 *   (`GET /v1/runner-scores/recall`) and the stored weekly re-rank (`GET /v1/runner-scores/rerank`);
 *   wallet clusters (`GET /v1/wallet-clusters`).
 * - Signal truth: per-signal health (`GET /v1/signals/health`) and the scorecard cube with trial
 *   counts (`GET /v1/signals/scorecard`).
 * - Slices: wallet slices from a list or a typed predicate (`POST /v1/slices`, `GET /v1/slices`,
 *   `GET|DELETE /v1/slices/:id`, `GET /v1/slices/:id/coverage`), a one-call backtest with
 *   coverage (`POST /v1/slices/:id/backtest`), the slice's scorecard
 *   (`POST /v1/slices/:id/scorecard`), going live (`POST /v1/slices/:id/live`) and the live
 *   slice's personal stream; wallet groups (`GET /v1/groups`, `GET /v1/groups/:id`).
 * - Preflight: single (`GET /v1/preflight/:chain/:mint`) and batch (`POST /v1/preflight/batch`,
 *   validated <= 50 items client-side).
 * - Market & Wallet Intel: batch prices, batch token summaries, developer trades, risk reports,
 *   trade fees, funding clusters, market regime (`GET /v1/market/regime`) and its history
 *   (`GET /v1/market/regime/history`), launch meta-clusters
 *   (`GET /v1/launches/meta-clusters`), launch marks (`GET /v1/launches/marks` and
 *   `GET /v1/tokens/:mint/launch-marks`), holder quality (`GET /v1/tokens/:mint/holder-quality`),
 *   leaderboard PnL (`GET /v1/leaderboard/pnl`), and per-token wallet PnL (batch <= 50).
 * - Hood Alpha: tokenized equity spreads (`GET /v1/hood/equities/spreads`), cross-chain bridge
 *   flows (`GET /v1/hood/cross-chain-flows`), venue mix and Uniswap v4 hook safety
 *   (`GET /v1/hood/venue-mix`), and payer-burst days (`GET /v1/hood/payer-burst-days`).
 * - Strategy Lab Export: filtered ledger export (`GET /v1/strategy-lab/ledger-export`) and
 *   90-day alpha-mining export (`GET /v1/strategy-lab/alpha-export`, NDJSON or Parquet, with
 *   a streaming line iterator helper), and launch marks with outcomes
 *   (`GET /v1/strategy-lab/launch-marks-export`, cursor-paged NDJSON).
 * - Datasets: settled history as one Parquet file per dataset, chain and UTC day, the manifest for
 *   the caller's plan window (`GET /v1/datasets`) and one file, checked against its sha256
 *   (`GET /v1/datasets/:dataset/:chain/:day`). Downloads spend no export pages. The flow tape
 *   (every pool trade, liquidity move, transfer and pool on Solana) is one file per UTC hour, listed
 *   with `period=hour` and fetched by the same route.
 * - Runner hours: eligible Solana launchpad tokens and runners per published UTC hour
 *   (`GET /v1/market/runner-hours`) and every token behind those counts
 *   (`GET /v1/market/runner-hours/tokens`).
 * - Flow: the SOL census (`GET /v1/flow/census`: tokens ranked by the SOL they took in and kept, per
 *   hour, day or week), one token's hours (`GET /v1/flow/token/:mint`) and SOL recall
 *   (`GET /v1/flow/recall`: the share of that SOL that came in after Candle Data's first live signal).
 * - Point-in-time wallet data: the attribute catalogue (`GET /v1/pit/attributes`), one wallet as of
 *   a moment (`GET /v1/pit/wallets/:address`) and the first-buyer tape by launch or by trader
 *   (`GET /v1/pit/first-buyers`).
 * - x402 overflow, opt-in only: a caller on a plan past a daily cap gets Candle Data's 429 `lab_quota`
 *   (`isHaccLabQuota`) and no offer unless the client is built with `pay: "x402"`, which sends
 *   `X-Hacc-Pay: x402`. A 402 offer goes to the optional `onPaymentRequired` callback, which may
 *   return a payment proof to retry the request once with `X-PAYMENT`; without one it throws a typed
 *   `PaymentRequiredError`. Nothing here signs or pays.
 *
 * Shared dependency-free leaf module imported directly by the CLI and MCP server by relative
 * source path so all three distributions execute one implementation.
 */

/** Canonical default Candle Data API base URL. Single source of truth across SDK, CLI, and MCP. */
export const CANDLE_DATA_DEFAULT_URL = "https://data.candle.tv"
/** Compatibility alias for {@link CANDLE_DATA_DEFAULT_URL}. */
export const HACC_DEFAULT_URL = CANDLE_DATA_DEFAULT_URL
export const HACC_CALL_TIMEOUT_MS = 15_000
export const HACC_BATCH_MAX = 50
export const HACC_SIGNALS_LIMIT_MAX = 200
export const HACC_LEDGER_EXPORT_LIMIT_MAX = 500
export const HACC_EXPORT_MAX_DAYS = 90
/** Wallet ids or addresses one ledger export page may filter on, each. */
export const HACC_LEDGER_EXPORT_WALLETS_MAX = 50
/** The largest `min_max_x` a ledger export accepts. */
export const HACC_LEDGER_EXPORT_MAX_X_MAX = 1_000_000
/** The request header that asks Candle Data for an x402 offer past a plan's cap, and its one value. */
export const HACC_PAY_HEADER = "X-Hacc-Pay"
export const HACC_PAY_X402 = "x402"

export const HACC_CHAINS = ["solana", "hood"] as const
export type HaccChain = (typeof HACC_CHAINS)[number]

export const HACC_RISK_PATTERNS = [
  "dev_dumped",
  "dev_transferred_supply",
  "sell_route_refused",
  "farm_ring_detected",
  "payer_burst_detected",
  "pvp_leader_flipped",
  "bundle_share_high",
  "lp_draining",
] as const
export type HaccRiskPattern = (typeof HACC_RISK_PATTERNS)[number]

/**
 * The scorecard's `veto` filter: a risk pattern, or the farm ring's third arm, a ring raised only before
 * the signal's hour against no ring at all.
 */
export const HACC_SCORECARD_VETOES = [...HACC_RISK_PATTERNS, "farm_ring_detected:older"] as const
export type HaccScorecardVeto = (typeof HACC_SCORECARD_VETOES)[number]

export const HACC_SMART_MONEY_PATTERNS = [
  "exit_confluence",
  "hidden_distribution",
  "capital_rotation",
  "smart_accumulation_silent",
  "retail_mania_smart_exit",
] as const
export type HaccSmartMoneyPattern = (typeof HACC_SMART_MONEY_PATTERNS)[number]

export const HACC_SIGNAL_PATTERNS = [
  "confluence",
  "deployer",
  "large_move",
  "dormancy",
  "intra_book",
  "new_ticker",
  "distribution",
  "kol_mention",
  ...HACC_RISK_PATTERNS,
  ...HACC_SMART_MONEY_PATTERNS,
] as const
export type HaccSignalPattern = (typeof HACC_SIGNAL_PATTERNS)[number]

export const HACC_CATALOG_PATTERNS = [
  ...HACC_SIGNAL_PATTERNS,
  "discovery_promote",
  "discovery_dismiss",
  "winner_promote",
] as const
export type HaccCatalogPattern = (typeof HACC_CATALOG_PATTERNS)[number]

export const HACC_RISK_SEVERITIES = ["medium", "high", "critical"] as const
export type HaccRiskSeverity = (typeof HACC_RISK_SEVERITIES)[number]

/**
 * Every flag a signal's `context.flags` and `context.unknown` can name, and every name `exclude_flags`
 * takes on the list and the stream: the five standing flags, then the risk patterns. Per-flag rules
 * are in Candle Data's generated reference (Signal flags).
 */
export const HACC_SIGNAL_FLAGS = [
  "serial_farm",
  "hood_payer_burst",
  "dev_dumped",
  "burst",
  "sell_refused",
  "dev_transferred_supply",
  "sell_route_refused",
  "farm_ring_detected",
  "payer_burst_detected",
  "pvp_leader_flipped",
  "bundle_share_high",
  "lp_draining",
] as const
export type HaccSignalFlag = (typeof HACC_SIGNAL_FLAGS)[number]
/** The names `exclude_flags` accepts: every signal flag. */
export const HACC_STREAM_EXCLUDE_FLAGS: typeof HACC_SIGNAL_FLAGS = HACC_SIGNAL_FLAGS
export type HaccStreamExcludeFlag = HaccSignalFlag

/** The values `context.unknown` can name besides a flag. */
export const HACC_SIGNAL_CONTEXT_VALUES = ["mcap_usd", "liquidity_usd", "born_at", "age_minutes", "wallet"] as const
export type HaccSignalContextUnknown = (typeof HACC_SIGNAL_CONTEXT_VALUES)[number] | HaccSignalFlag

export const HACC_SIGNAL_BORN_SOURCES = ["launch", "first_seen"] as const
export type HaccSignalBornSource = (typeof HACC_SIGNAL_BORN_SOURCES)[number]

/**
 * What a signal's token and wallet carried when it fired, from facts dated and stored by then, so a
 * signal read live, replayed or later carries the same context. A value not known at the signal is
 * null and named in `unknown`: unknown is not known, never safe.
 */
export interface HaccSignalContext {
  /** The latest tick in the 5 minutes up to the signal that was stored by then. */
  mcap_usd: number | null
  liquidity_usd: number | null
  born_at: string | null
  /** `launch` when the launch was on Candle Data's tape by the signal, else `first_seen`: never read `first_seen` as a launch. */
  born_source: HaccSignalBornSource | null
  /** Minutes from `born_at` to the signal. */
  age_minutes: number | null
  /** Flags known true at the signal. A flag absent here was known false, or is in `unknown`. */
  flags: HaccSignalFlag[]
  /** Values and flags that could not be known at the signal. */
  unknown: HaccSignalContextUnknown[]
  /**
   * The wallet's runner standing on the latest score day current at the signal; all null when unknown.
   * A rank is a stored measurement, not a measured edge on the newest data; `runners.rerank` reads how each ranked list did the following week.
   */
  wallet: { rank: number | null; eligible: boolean | null; early_wins: number | null }
}

/**
 * The strict reading of a flag: true unless the context shows it was checked and false. A row is
 * kept by the strict recipe only when this is false for every flag it cares about. A row with no
 * `context` (a caller that does not see enrichment) is never shown clear.
 */
export function haccSignalFlagNotClear(row: { context?: HaccSignalContext | null }, flag: HaccSignalFlag): boolean {
  const context = row.context
  if (!context) return true
  return context.flags.includes(flag) || context.unknown.includes(flag)
}

export const HACC_SIGNAL_EVENT_KINDS = ["swap", "transfer", "deploy", "risk"] as const
export type HaccSignalEventKind = (typeof HACC_SIGNAL_EVENT_KINDS)[number]

/**
 * `curated` keeps a `new_ticker` signal that is not a burst and whose wallet is in a group outside the
 * machine-built ones and does not carry the `low-signal` label, and passes every other pattern as it is; it does not
 * read a wallet's rank.
 */
export const HACC_SIGNAL_QUALITIES = ["curated", "all"] as const
export type HaccSignalQuality = (typeof HACC_SIGNAL_QUALITIES)[number]

export const HACC_SIGNAL_ORDERS = ["asc", "desc"] as const
export type HaccSignalOrder = (typeof HACC_SIGNAL_ORDERS)[number]

export const HACC_SIGNAL_AGES = ["<1h", "1-24h", ">24h"] as const
export type HaccSignalAge = (typeof HACC_SIGNAL_AGES)[number]

/** `collapse=cluster`: the first signal per token per wallet cluster, over the window (default 24 h). */
export const HACC_SIGNAL_COLLAPSES = ["cluster"] as const
export type HaccSignalCollapse = (typeof HACC_SIGNAL_COLLAPSES)[number]

/** The runner census's recall sets: launches under $50k at 60 s that ended the hour at $100k or more, at 1x, 5x and 10x. */
export const HACC_RUNNER_RECALL_SETS = ["low_start", "low_start_5x", "low_start_10x"] as const
export type HaccRunnerRecallSet = (typeof HACC_RUNNER_RECALL_SETS)[number]
/** Runner scores are Solana only. */
export const HACC_RUNNER_CHAINS = ["solana"] as const
export type HaccRunnerChain = (typeof HACC_RUNNER_CHAINS)[number]
/** Wallets one `GET /v1/runner-scores` read may return. */
export const HACC_RUNNER_TOP_LIMIT_MAX = 1_000
/** The longest `from`..`to` span a runner read accepts, in days. */
export const HACC_RUNNER_MAX_DAYS = 120
export const HACC_RUNNER_LIST_NAME_MAX = 40
/** Weeks of hours one `GET /v1/market/runner-hours` read may span, ending at the newest published hour. */
export const HACC_RUNNER_HOURS_WEEKS_MAX = 12
/** The weeks Candle Data reads when `weeks` is absent. */
export const HACC_RUNNER_HOURS_WEEKS_DEFAULT = 8
/** UTC hour starts one `GET /v1/market/runner-hours/tokens` read may name. */
export const HACC_RUNNER_HOURS_MAX = 64

export const HACC_FLOW_CHAINS = ["solana"] as const
export type HaccFlowChain = (typeof HACC_FLOW_CHAINS)[number]
/** A census period: one UTC hour, one UTC day, or any seven UTC days in a row, named by the first. */
export const HACC_FLOW_PERIODS = ["hour", "day", "week"] as const
export type HaccFlowPeriod = (typeof HACC_FLOW_PERIODS)[number]
/** Rows one census read may return; an hour stores its top 100, a day or a week its top 1,000. */
export const HACC_FLOW_LIMIT_MAX = 1_000
/** Longest range, in UTC days, of one token's flow. */
export const HACC_FLOW_TOKEN_MAX_DAYS = 35
/** Longest range, in UTC days, of one SOL recall read. */
export const HACC_FLOW_RECALL_MAX_DAYS = 120
export const HACC_FLOW_AGES = ["under_1d", "1d_7d", "7d_30d", "over_30d", "unknown"] as const
export type HaccFlowAge = (typeof HACC_FLOW_AGES)[number]
/** Why the census leaves a token out: its price is set outside its pools. */
export const HACC_FLOW_PEGGED_REASONS = ["stable", "staked_sol", "other_chain", "security", "leveraged"] as const
export type HaccFlowPeggedReason = (typeof HACC_FLOW_PEGGED_REASONS)[number]

/** A reconnecting stream's default limit of reconnects in a row without progress. */
export const HACC_STREAM_MAX_RECONNECTS = 10

/** Steps in a strategy exit's `scale_out`, and how far below 1 their fractions must stop. */
export const HACC_SCALE_OUT_MAX_STEPS = 4
const SCALE_OUT_SUM_EPSILON = 1e-9

export const HACC_META_CLUSTER_WINDOWS = ["15m", "1h", "6h"] as const
export type HaccMetaClusterWindow = (typeof HACC_META_CLUSTER_WINDOWS)[number]

export const HACC_LAUNCH_MARK_OFFSETS = [60, 300, 900, 3600] as const
export type HaccLaunchMarkOffset = (typeof HACC_LAUNCH_MARK_OFFSETS)[number]

export const HACC_PAYER_BURST_STATES = ["pending", "burst", "clear", "unread"] as const
export type HaccPayerBurstState = (typeof HACC_PAYER_BURST_STATES)[number]

export const HACC_HOOD_VENUES = ["pons", "candle", "bankr", "pools-trade", "other"] as const
export type HaccHoodVenue = (typeof HACC_HOOD_VENUES)[number]

export const HACC_LEADERBOARD_WINDOWS = [7, 14, 30] as const
export type HaccLeaderboardWindow = (typeof HACC_LEADERBOARD_WINDOWS)[number]

export const HACC_LEADERBOARD_SORTS = ["pnl", "return_pct", "win_rate", "win_rate_lb", "all_in"] as const
export type HaccLeaderboardSort = (typeof HACC_LEADERBOARD_SORTS)[number]

export const HACC_TRADE_SIGNAL_STATUSES = ["open", "consumed", "expired"] as const
export type HaccTradeSignalStatus = (typeof HACC_TRADE_SIGNAL_STATUSES)[number]

export const HACC_TRADE_SIGNAL_SIDES = ["buy", "sell"] as const
export type HaccTradeSignalSide = (typeof HACC_TRADE_SIGNAL_SIDES)[number]

export const HACC_ALPHA_EXPORT_FORMATS = ["ndjson", "parquet"] as const
export type HaccAlphaExportFormat = (typeof HACC_ALPHA_EXPORT_FORMATS)[number]

/** `retired`: the cell's rule stopped firing or was redefined before a confirmation week could test it, so it neither confirmed nor failed. */
export const HACC_SCORECARD_STATUSES = [
  "proven",
  "candidate",
  "failed_confirmation",
  "retired",
  "unproven",
  "untested",
] as const
export type HaccScorecardStatus = (typeof HACC_SCORECARD_STATUSES)[number]

export const HACC_SCORECARD_HORIZONS = ["15m", "1h", "4h", "24h"] as const
export type HaccScorecardHorizon = (typeof HACC_SCORECARD_HORIZONS)[number]

export const HACC_SCORECARD_ENTRIES = ["e60", "e30", "e120"] as const
export type HaccScorecardEntry = (typeof HACC_SCORECARD_ENTRIES)[number]

/**
 * Engine 4's measures, on buy patterns at e60: stored and shown, and counted trials only from the round
 * the scorecard's `method.measures` names (`run.measures_tested`); before it every one of their cells
 * reads `untested`.
 */
export const HACC_SCORECARD_ENGINE4_MEASURES = ["hit_5x", "hit_20x", "trail", "veto"] as const
export const HACC_SCORECARD_MEASURES = ["lift", "avoided_loss", ...HACC_SCORECARD_ENGINE4_MEASURES] as const
export type HaccScorecardMeasure = (typeof HACC_SCORECARD_MEASURES)[number]
/** Hit-rate measures: shares of settled rows whose 24 h peak reached 5x (20x) the entry, not returns. */
export const HACC_SCORECARD_HIT_MEASURES = ["hit_5x", "hit_20x"] as const
/** The multiples a hit cell's `runners` block counts, for the rows and for their matched baselines. */
export const HACC_SCORECARD_RUNNER_MULTIPLES = [2, 5, 10, 20, 50, 100] as const
/** The first emission the ledger carries a trailed exit for: `trail` cells read signals from here on. */
export const HACC_SCORECARD_TRAIL_FROM = "2026-12-09T12:27:00Z"
/** `after_2x_72h` measures only 2x rows emitted from here on; earlier rows are counted at 2x and stay unmeasured. */
export const HACC_SCORECARD_AFTER_2X_FROM = "2026-12-08T21:50:00Z"

/** A risk pattern's role in the catalog: earned only while a cell it cites was confirmed, else `context`. */
export const HACC_RISK_ROLES = ["veto", "exit", "context"] as const
export type HaccRiskRole = (typeof HACC_RISK_ROLES)[number]

/** Candle Data refuses a customer `limit` above 200 outside its lab routes (ledger export, replays, slices). */
export const HACC_CUSTOMER_ROWS_MAX = 200
/**
 * Tokens a customer key reads in one runner-hours tokens page (default 100). The route takes up to
 * 500; Candle Data refuses a Candle key past 200 ("Customer results are limited to 200 rows").
 */
export const HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX
export const HACC_SCORECARD_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX
export const HACC_SLICE_WALLET_CAP = 1_000
export const HACC_SLICE_COVERAGE_MAX_DAYS = 90
export const HACC_GROUPS_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX
export const HACC_GROUP_SORTS = ["name", "recent"] as const
export type HaccGroupSort = (typeof HACC_GROUP_SORTS)[number]
export const HACC_REGIME_HISTORY_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX
export const HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX
export const HACC_ALPHA_EXPORT_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX
/** Rows on the intel reads (developer trades, clusters, launch marks, Hood flows and venues, payer bursts, leaderboard). */
export const HACC_INTEL_LIMIT_MAX = HACC_CUSTOMER_ROWS_MAX
/** Rows on the intel reads Candle Data caps lower: meta-clusters and Hood equity spreads. */
export const HACC_INTEL_SHORT_LIMIT_MAX = 100
export const HACC_CLUSTER_MIN_SIZE_MAX = 1_000
export const HACC_META_CLUSTER_SIZE_MIN = 2
export const HACC_META_CLUSTER_SIZE_MAX = 50
/** Look-back hours on Hood equity spreads and cross-chain flows, and on the venue mix. */
export const HACC_HOOD_HOURS_MAX = 168
export const HACC_HOOD_VENUE_HOURS_MAX = 720
/** Slice, user group and group search names. */
export const HACC_NAME_MAX = 80
/** A point-in-time wallet read's address length, Solana or Hood. */
export const HACC_PIT_ADDRESS_MIN = 20
export const HACC_PIT_ADDRESS_MAX = 80
/** Rows on one page of a trader's first-20 entries; a launch has at most 20 buyers. */
export const HACC_FIRST_BUYERS_LIMIT_MAX = 500
/** The first-buyer tape's retention: a trader's entries reach back at most this many days. */
export const HACC_FIRST_BUYERS_MAX_DAYS = 90

/** The flow tape's datasets (Solana, Max and lab keys): one file per UTC hour. */
export const HACC_HOUR_DATASETS = ["flow_trades", "flow_liquidity", "flow_transfers", "flow_pools"] as const
export type HaccHourDataset = (typeof HACC_HOUR_DATASETS)[number]
/**
 * The datasets Candle Data publishes as files: settled day files, then the flow tape's hour files. Candle Data may
 * add one; any name of this shape is passed through.
 */
export const HACC_DATASETS = ["ledger", "alpha", "launch_marks", "first_buyers", ...HACC_HOUR_DATASETS] as const
export type HaccDataset = (typeof HACC_DATASETS)[number]
const DATASET_NAME = /^[a-z][a-z0-9_]{0,31}$/
/** The widest plan window on dataset files (Max; Pro reads 30 days of day files and no hour files). */
export const HACC_DATASET_MAX_DAYS = 90
export const HACC_DATASET_MAX_HOURS = HACC_DATASET_MAX_DAYS * 24
const SHA256_HEX = /^[0-9a-f]{64}$/
const UTC_HOUR = /^\d{4}-\d{2}-\d{2}T\d{2}$/
const SOLANA_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

export type HaccRecord = Record<string, unknown>

export interface X402Offer {
  status: 402
  url: string
  method: string
  /** Raw `PAYMENT-REQUIRED` or `X-PAYMENT-REQUIRED` response header, if present. */
  paymentRequiredHeader: string | null
  /** Decoded JSON offer from the header (base64 JSON) or response body, when available. */
  offer: HaccRecord | null
  /** Parsed JSON response body (or raw text if non-JSON), when available. */
  body: unknown
  /** Lowercased response headers. */
  headers: Record<string, string>
}

export class PaymentRequiredError extends Error {
  readonly status = 402
  readonly code: string
  readonly offer: X402Offer
  readonly body: unknown

  constructor(message: string, offer: X402Offer, code = "PAYMENT_REQUIRED") {
    super(message)
    this.name = "PaymentRequiredError"
    this.code = code
    this.offer = offer
    this.body = offer.body
  }
}

/** Candle Data's 429 past a daily lab allowance: `allowance` names it, `resets_at` is the next 00:00 UTC. */
export interface HaccLabQuota {
  error?: string
  code: "lab_quota"
  allowance?: "replays" | "exports" | (string & {})
  quota?: number
  cap?: number
  used?: number
  resets_at?: string
}

/** True for the body of Candle Data's 429 `lab_quota`, from `HaccApiError.body` or a lab refusal's `body`. */
export function isHaccLabQuota(body: unknown): body is HaccLabQuota {
  return body !== null && typeof body === "object" && (body as { code?: unknown }).code === "lab_quota"
}

export class HaccApiError extends Error {
  readonly status: number
  readonly code: string
  readonly body: unknown
  /** The request that failed, as `METHOD /path` without the query, when one was sent. */
  readonly route?: string

  constructor(message: string, status: number, code: string, body?: unknown, route?: string) {
    super(message)
    this.name = "HaccApiError"
    this.status = status
    this.code = code
    this.body = body
    if (route !== undefined) this.route = route
  }
}

export class HaccValidationError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "HaccValidationError"
    this.code = code
  }
}

/** Minimal WebSocket shape accepted by `signals.stream({ transport: "ws" })` for injectable tests. */
export interface HaccWebSocketLike {
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void
  removeEventListener?(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void
  close(code?: number, reason?: string): void
}

export type HaccWebSocketFactory = (url: string, headers: Record<string, string>) => HaccWebSocketLike

export type CandleDataAuthHeader = "bearer" | "x-api-key"

export interface HaccClientOptions {
  apiKey: string
  /** Pass CANDLE_DATA_URL, CANDLE_HACC_URL or HACC_API_URL here; must be HTTPS without credentials, query or fragment. */
  apiUrl?: string
  /** Auth header format. `createHaccClient` defaults to `Authorization: Bearer <key>`. */
  authHeader?: CandleDataAuthHeader
  fetch?: typeof fetch
  /** Optional custom WebSocket factory (primarily for tests or custom Node/Bun WS clients). */
  webSocket?: HaccWebSocketFactory
  callTimeoutMs?: number
  /** Waits between stream reconnects (primarily for tests); default a timer. */
  sleep?: (ms: number) => Promise<void>
  /** The clock a stream measures a healthy connection by (primarily for tests); default `Date.now`. */
  now?: () => number
  /**
   * `"x402"` asks Candle Data for a payment offer past a plan's daily cap: every request carries
   * `X-Hacc-Pay: x402`. Without it a caller on a plan gets the 429 `lab_quota` and is never offered
   * a payment. Asking pays nothing by itself: an offer still needs `onPaymentRequired`.
   */
  pay?: typeof HACC_PAY_X402
  /**
   * Optional x402 overflow hook. When Candle Data returns HTTP 402, this callback receives the parsed
   * offer. Returning a non-empty payment proof string retries the request once with `X-PAYMENT`.
   * Returning `null` (or omitting the callback) throws `PaymentRequiredError`.
   */
  onPaymentRequired?: (offer: X402Offer) => Promise<string | null>
}

export interface HaccSignalsListParams {
  chain?: HaccChain
  pattern?: HaccSignalPattern
  /** A wallet group the caller's tier can see; for a Candle principal, one of its own user groups. */
  group?: string
  /** One of the caller's own wallet slices (`POST /v1/slices`); without `since`, the last 24 hours. */
  slice?: number
  asset?: string
  min_score_1h?: number
  exclude_flags?: HaccStreamExcludeFlag | readonly HaccStreamExcludeFlag[]
  event_kind?: HaccSignalEventKind | readonly HaccSignalEventKind[]
  after_id?: string | number
  since?: string
  until?: string
  after?: string
  order?: HaccSignalOrder
  group_by?: "token"
  rank_by?: "wallets_effective"
  quality?: HaccSignalQuality
  limit?: number
  offset?: number
  min_mcap_usd?: number
  max_mcap_usd?: number
  min_age_minutes?: number
  max_age_minutes?: number
  age?: HaccSignalAge
  venues?: string | readonly string[]
  exclude_venues?: string | readonly string[]
  with_scores?: boolean
  /** The first signal per token per wallet cluster; not with `group_by` or `after_id`. */
  collapse?: HaccSignalCollapse
}

type Exhaustive<T, A extends readonly (keyof T)[]> = Exclude<keyof T, A[number]> extends never ? A : never

const LIST_PARAMS = [
  "chain",
  "pattern",
  "group",
  "slice",
  "asset",
  "min_score_1h",
  "exclude_flags",
  "event_kind",
  "after_id",
  "since",
  "until",
  "after",
  "order",
  "group_by",
  "rank_by",
  "quality",
  "limit",
  "offset",
  "min_mcap_usd",
  "max_mcap_usd",
  "min_age_minutes",
  "max_age_minutes",
  "age",
  "venues",
  "exclude_venues",
  "with_scores",
  "collapse",
] as const satisfies readonly (keyof HaccSignalsListParams)[]
/** Every query parameter `signals.list` sends, one per option; the type fails to compile on a missing one. */
export const HACC_SIGNALS_LIST_PARAMS: Exhaustive<HaccSignalsListParams, typeof LIST_PARAMS> = LIST_PARAMS

/** One signal as the list and the stream serve it. Fields Candle Data adds later pass through. */
export interface HaccSignalRow extends HaccRecord {
  id?: number | string
  pattern?: string
  event_kind?: string
  summary?: string
  created_at?: string
  wallet_address?: string
  wallet_chain?: string
  wallet_groups?: string[]
  asset_address?: string
  asset_symbol?: string
  asset_chain?: string
  /** The wallet's cluster in that day's build (shared first funder, co-buying within 60 s, or a shared entity); null when unbuilt. */
  cluster_id?: number | null
  /** Wallets in that cluster; 1 is a wallet alone. */
  cluster_size?: number | null
  /** Market cap when the signal fired; list rows only, null when no price preceded it. */
  mcap_at_signal_usd?: number | null
  score_1h?: number | null
  score_24h?: number | null
  /** Stream frames for callers that see scores: the flags known true at the signal, as `context.flags`. */
  flags?: HaccSignalFlag[]
  /** Present only for callers that see enrichment (Pro, Max). */
  context?: HaccSignalContext
}

/** `GET /v1/signals`: `signals` rows, or `tokens` with `group_by: "token"`. */
export interface HaccSignalsListResponse extends HaccRecord {
  signals?: HaccSignalRow[]
  tokens?: HaccRecord[]
}

export interface HaccSignalsRiskParams {
  chain?: HaccChain
  pattern?: HaccRiskPattern
  asset?: string
  severity?: HaccRiskSeverity
  exclude_flags?: HaccStreamExcludeFlag | readonly HaccStreamExcludeFlag[]
  since?: string
  until?: string
  after?: string
  after_id?: string | number
  order?: "asc" | "desc"
  limit?: number
  offset?: number
}

/** Filters on the scorecard cube (`GET /v1/signals/scorecard`). Bands are the ledger's band names or `all`. */
export interface HaccScorecardParams {
  pattern?: string
  /** One rule's cells only, on the patterns scored per rule (`run.rule_axis`). */
  rule_id?: number
  wallet_group?: string
  age_band?: string
  mcap_band?: string
  chain?: HaccChain
  horizon?: HaccScorecardHorizon
  entry?: HaccScorecardEntry
  status?: HaccScorecardStatus
  measure?: HaccScorecardMeasure
  /** One risk pattern's veto cells only (or `farm_ring_detected:older`). */
  veto?: HaccScorecardVeto
  limit?: number
  offset?: number
}

type HaccRunnerCounts = Record<`x${(typeof HACC_SCORECARD_RUNNER_MULTIPLES)[number]}`, number>

/** Of the rows at 2x by 24 h: how many, how many the ledger carried to 72 h, and how many of those reached each multiple. */
export type HaccScorecardAfter2x = { reached_2x: number; measured: number } & HaccRunnerCounts

/** A hit cell's runner tails, shown and never tested. */
export interface HaccScorecardRunners {
  pairs: number
  signal: HaccRunnerCounts
  baseline: HaccRunnerCounts
  time_to_peak_s: {
    signal_median: number | null
    baseline_median: number | null
    signal_x5_median: number | null
    baseline_x5_median: number | null
  }
  after_2x_72h?: { signal: HaccScorecardAfter2x; baseline: HaccScorecardAfter2x }
}

/** One arm of a veto cell: tokens with a row of the risk pattern in the hour before the signal (flagged), or none. */
export interface HaccScorecardArm {
  n: number
  n_tokens: number
  n_wallets: number
  mean_signal: number | null
  mean_baseline: number | null
  mean_lift: number | null
  beat_share: number | null
}

/** One week of a scorecard cell. On hit cells the means are shares, not returns. */
export interface HaccScorecardWindow extends HaccRecord {
  n: number
  n_tokens: number
  n_wallets: number
  mean_signal: number | null
  mean_baseline: number | null
  mean_diff: number | null
  runners?: HaccScorecardRunners
  arms?: { flagged: HaccScorecardArm; reference: HaccScorecardArm }
}

export interface HaccScorecardCell extends HaccRecord {
  pattern: string
  /** The one rule the cell's rows came from; null where the pattern is scored whole, and on a pooled cell shown only for its confirmation. */
  rule_id?: number | null
  /** Null too where the rule is scoped to a wallet group this key's tier cannot see. */
  rule_name?: string | null
  rule_stops_at?: string | null
  rule_changed_at?: string | null
  kind: string
  measure: HaccScorecardMeasure
  /** The risk pattern a veto cell splits on, else null. */
  veto: HaccScorecardVeto | null
  wallet_group: string
  age_band: string
  mcap_band: string
  chain: HaccChain
  horizon: HaccScorecardHorizon
  entry: HaccScorecardEntry
  status: HaccScorecardStatus
  discovery: HaccScorecardWindow
  confirmation: HaccScorecardWindow
}

/** One family of a round's trials, corrected on its own: the round's main family, or one registered beside it. */
export interface HaccScorecardFamily {
  id: string
  measures: HaccScorecardMeasure[]
  trials: number
  raw_significant: number
  expected_false_positives: number
  selected: number
}

export interface HaccScorecardRun extends HaccRecord {
  round: number
  engine?: number
  /** False until engine 4's measures are counted trials of the round's main family. */
  measures_tested?: boolean
  /** Whether each measure's cells are counted trials this round, in whichever family tests them. */
  tested_by_measure?: Partial<Record<HaccScorecardMeasure, boolean>>
  families?: HaccScorecardFamily[] | null
  /** The previous round's families this run confirmed; `retired` are cells whose rule stopped, neither confirmed nor failed. */
  previous_families?: Array<{ id: string; selected: number; confirmed: number; retired?: number }> | null
  /** The patterns scored per rule, from which round, and whether this one is; `off_axis` are others two rules emitted. */
  rule_axis?: HaccScorecardRuleAxis | null
  by_measure?: Partial<Record<HaccScorecardMeasure, { trials: number; selected: number }>> | null
}

export interface HaccScorecardRuleAxis {
  from_round: number
  patterns: string[]
  active: boolean
  off_axis: Array<{ pattern: string; rule_ids: number[] }>
}

/** `GET /v1/signals/scorecard`, as Candle Data serves it. */
export interface HaccScorecardResponse extends HaccRecord {
  run: HaccScorecardRun | null
  method?: HaccRecord & { record?: string; measures?: string; runners?: string; proven?: string }
  cells: HaccScorecardCell[]
  note?: string
}

/** One `GET /v1/signals/catalog` pattern entry. */
export interface HaccSignalCatalogEntry extends HaccRecord {
  pattern: string
  kind: string
  status: string
  status_reasons: string[]
  /** The measures whose confirmed headline cell proved the pattern, with the rule where the cell is one rule's (`lift by rule 10 (its name)`); empty unless proven. */
  proven_by: string[]
  /** Risk patterns only, else null: veto or exit while a cell it cites in role_cells was confirmed, else context, which still fires. */
  role: HaccRiskRole | null
  role_cells: string[]
}

export interface HaccSignalCatalogResponse extends HaccRecord {
  patterns?: HaccSignalCatalogEntry[]
}

/**
 * The round from which engine 4's measures are counted trials, while the run says they are not yet:
 * read from `method.measures` ("a counted trial from round N"), else the run's round plus one. Null
 * once `run.measures_tested` is true, so an untested label goes away when Candle Data starts testing them.
 */
export function haccScorecardTestedFromRound(body: HaccRecord): number | null {
  const run = body.run as HaccRecord | null | undefined
  if (!run || run.measures_tested === true) return null
  const method = body.method as HaccRecord | undefined
  const named = typeof method?.measures === "string" ? /counted trial from round (\d+)/.exec(method.measures) : null
  if (named) return Number(named[1])
  return typeof run.round === "number" ? run.round + 1 : null
}

/** The engine 4 measures whose cells the run does not count as trials: `run.tested_by_measure`, else `run.measures_tested`. */
export function haccScorecardUntestedMeasures(run: HaccRecord | null | undefined): HaccScorecardMeasure[] {
  const flags = run?.tested_by_measure as HaccRecord | null | undefined
  return HACC_SCORECARD_ENGINE4_MEASURES.filter((m) => (flags?.[m] ?? run?.measures_tested) !== true)
}

/**
 * The label an engine 4 cell carries while its measure is not yet a counted trial, else null. A cell
 * with a verdict of its own, or whose measure the run already tests, keeps its own status.
 */
export function haccScorecardUntestedLabel(
  cell: HaccRecord,
  testedFrom: number | null,
  run?: HaccRecord | null,
): string | null {
  if (testedFrom === null || (cell.status !== undefined && cell.status !== "untested")) return null
  if (!(haccScorecardUntestedMeasures(run) as unknown[]).includes(cell.measure)) return null
  return `untested until round ${testedFrom}`
}

/**
 * A slice's wallet side: a list of addresses, or `where`, a typed predicate tree over the
 * point-in-time wallet attributes (`GET /v1/pit/attributes` lists them), for example
 * `["and", [">=", "win_rate_lb_30d", 0.6], [">=", "round_trips_30d", 20]]`.
 */
export type HaccSliceCreateInput = { name: string; chain: HaccChain } & (
  | { wallets: readonly string[]; where?: never }
  | { where: unknown; wallets?: never }
)

/** A dry-run count's members: a list or a predicate, on a chain, as of `at` (default now). */
export type HaccSliceCountInput = { chain: HaccChain; at?: string } & (
  | { wallets: readonly string[]; where?: never }
  | { where: unknown; wallets?: never }
)

/** `POST /v1/slices/count`: how many members a slice would hold, and how many Candle Data does not track for you. */
export interface HaccSliceCount extends HaccRecord {
  chain: HaccChain
  as_of: string
  members: number
  untracked: number
  slice_wallet_cap: number
  population: string
}

/** Positions open at once (default 5) and dollars a trade (default 100), each defaulting on its own. */
export type HaccSliceSizing = { max_concurrent?: number; usd_per_trade?: number } & HaccRecord

/**
 * One partial exit: sell `fraction` of everything bought the first time a fresh mark reaches
 * `at_multiple` times the entry. The rest rides the other exit rules.
 */
export interface HaccScaleOutStep {
  at_multiple: number
  fraction: number
}

/**
 * A strategy's exit, as Candle Data's strategy schema takes it (the authority; other fields pass through).
 * At least one of take_profit_pct, stop_loss_pct, max_hold_hours, exit_on_signal or trailing must
 * close the position: `scale_out` never sells the remainder. It takes 1 to 4 steps with rising
 * multiples above 1, each fraction above 0 and below 1, their sum below 1, every multiple below the
 * take-profit multiple, and only on a pattern, slice_pattern or conviction entry.
 */
export interface HaccStrategyExit extends HaccRecord {
  take_profit_pct?: number
  stop_loss_pct?: number
  max_hold_hours?: number
  exit_on_signal?: boolean
  trailing?: { arm_multiple: number; drop_pct: number }
  scale_out?: HaccScaleOutStep[]
}

/** Why `scale_out` breaks Candle Data's strategy schema, or undefined when it holds. */
export function haccScaleOutProblem(steps: unknown, takeProfitPct?: unknown): string | undefined {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > HACC_SCALE_OUT_MAX_STEPS)
    return `scale_out takes 1 to ${HACC_SCALE_OUT_MAX_STEPS} steps.`
  let sold = 0
  for (const [i, step] of steps.entries()) {
    if (!isRecord(step) || Object.keys(step).some((k) => k !== "at_multiple" && k !== "fraction"))
      return "each scale_out step is { at_multiple, fraction } and nothing else."
    const { at_multiple: at, fraction } = step
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 1)
      return "each scale_out at_multiple must be a number above 1."
    if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction <= 0 || fraction >= 1)
      return "each scale_out fraction must be above 0 and below 1."
    const prev = steps[i - 1] as HaccScaleOutStep | undefined
    if (prev && !(at > prev.at_multiple)) return "scale_out multiples must rise strictly."
    if (typeof takeProfitPct === "number" && !(at < 1 + takeProfitPct / 100))
      return "every scale_out at_multiple must be below the take-profit multiple."
    sold += fraction
  }
  if (!(sold < 1 - SCALE_OUT_SUM_EPSILON))
    return "scale_out fractions must sum below 1, so part of the position rides the other exit rules."
  return undefined
}

export interface HaccSliceBacktestInput {
  from: string
  to: string
  /** Default `{ source: "slice_pattern", pattern: "confluence" }`; a `pattern` entry is gated to the slice. */
  entry?: HaccRecord
  exit: HaccStrategyExit
  sizing?: HaccSliceSizing
  cost?: { fee_bps_per_side?: number; slippage_bps_per_side?: number }
}

export interface HaccSliceStreamOptions
  extends Omit<HaccSignalsStreamOptions, "me" | "group" | "webSocket" | "transport"> {
  transport?: "sse" | "ws"
}

export interface HaccGroupsListParams {
  q?: string
  sort?: HaccGroupSort
  limit?: number
  offset?: number
}

export interface HaccRegimeHistoryParams {
  chain?: HaccChain
  since?: string
  until?: string
  limit?: number
}

export interface HaccLaunchMarksExportPage {
  schema_version: string | null
  row_count: number
  truncated: boolean
  next_after_at?: string
  next_after_mint?: string
  rows: HaccRecord[]
}

export interface HaccLaunchMarksExportParams {
  since?: string
  until?: string
  limit?: number
  after_at?: string
  after_mint?: string
}

export interface HaccSignalsScoresParams {
  since?: string
  until?: string
  chain?: HaccChain
  pattern?: HaccSignalPattern
  min_score_1h?: number
  model_version?: string
  signal_id?: number
  limit?: number
  offset?: number
}

export interface HaccTradeSignalsParams {
  status?: HaccTradeSignalStatus
  side?: HaccTradeSignalSide
  source_agent?: string
  chain?: HaccChain
  asset_address?: string
  since?: string
  limit?: number
  offset?: number
}

export interface HaccSignalsCatalogParams {
  pattern?: HaccCatalogPattern
}

export type HaccSignalStreamEvent =
  | { type: "signal"; id?: string; signal: HaccSignalRow }
  | { type: "snapshot"; id?: string; signals: HaccSignalRow[] }
  | {
      type: "gap"
      id?: string
      from_id?: string | number
      to_id?: string | number
      dropped?: number
      reason?: string
      raw: HaccRecord
    }
  | {
      type: "score"
      id?: string
      signal_id?: string | number
      score_1h: number | null
      score_24h: number | null
      raw: HaccRecord
    }
  | { type: "ping" | "heartbeat"; id?: string; raw?: unknown }
  | { type: "error"; id?: string; message: string; raw?: unknown }

export interface HaccSignalsStreamOptions {
  /** Stream transport: `"sse"` (default, `/v1/signals/events`) or `"ws"` (`/v1/signals/stream`). */
  transport?: "sse" | "ws"
  /** When true, stream personal alert-rule signals from `/v1/me/signals/events` (SSE) or `/v1/me/signals/stream` (WS). */
  me?: boolean
  chain?: HaccChain
  pattern?: HaccSignalPattern | readonly HaccSignalPattern[]
  group?: string
  asset?: string
  min_score_1h?: number
  exclude_flags?: HaccStreamExcludeFlag | readonly HaccStreamExcludeFlag[]
  event_kind?: HaccSignalEventKind | readonly HaccSignalEventKind[] | string | readonly string[]
  quality?: HaccSignalQuality
  /** Market cap at or above, by `context.mcap_usd`; drops every signal whose cap was not known yet. */
  min_mcap_usd?: number
  /** Market cap strictly below, by `context.mcap_usd`; drops every signal whose cap was not known yet. */
  max_mcap_usd?: number
  /** Token age at least, by `context.age_minutes`. */
  min_age_minutes?: number
  /** Token age at most, by `context.age_minutes`. */
  max_age_minutes?: number
  /** Resume cursor; sent as `after_id` query param (and `Last-Event-ID` header on SSE). */
  after_id?: string | number
  /** Stop cleanly after yielding this many events. */
  maxEvents?: number
  /** Abort signal to terminate the stream. */
  signal?: AbortSignal
  /** Invoked whenever a `gap` frame is received (in addition to yielding the `gap` event). */
  onGap?: (event: Extract<HaccSignalStreamEvent, { type: "gap" }>) => void
  /**
   * When true, a stream the server ends (every deploy does), a dropped connection, or a connect that
   * fails with a network error, 429 or 5xx is reopened with the last event id yielded as `after_id`,
   * and a signal id already yielded is never yielded again. Default false: the iterator ends with
   * the stream and throws the failure.
   */
  reconnect?: boolean
  /**
   * With `reconnect`, the most reconnects in a row with no progress between them: no event yielded
   * and no connection open a minute or more. Default 10 (about three minutes of backoff), and
   * `Infinity` never gives up. The first reconnect after an ended stream is immediate; otherwise
   * reconnect n of a run waits 2^(n-1) seconds, at most 30.
   */
  maxReconnects?: number
  /** Invoked before each reconnect with its attempt number in the run, the cursor and the failure, if any. */
  onReconnect?: (info: HaccStreamReconnect) => void
  /** Override WebSocket factory for this stream call. */
  webSocket?: HaccWebSocketFactory
}

export interface HaccStreamReconnect {
  attempt: number
  after_id?: string | number
  delay_ms: number
  error?: Error
}

const STREAM_FILTERS = [
  "chain",
  "pattern",
  "group",
  "asset",
  "min_score_1h",
  "exclude_flags",
  "event_kind",
  "quality",
  "min_mcap_usd",
  "max_mcap_usd",
  "min_age_minutes",
  "max_age_minutes",
  "after_id",
] as const satisfies readonly (keyof HaccSignalsStreamOptions)[]
const STREAM_CONTROLS = [
  "transport",
  "me",
  "maxEvents",
  "reconnect",
  "maxReconnects",
] as const satisfies readonly (keyof HaccSignalsStreamOptions)[]
const STREAM_HOOKS = [
  "signal",
  "onGap",
  "onReconnect",
  "webSocket",
] as const satisfies readonly (keyof HaccSignalsStreamOptions)[]
const STREAM_OPTIONS = [...STREAM_FILTERS, ...STREAM_CONTROLS, ...STREAM_HOOKS] as const
/** The stream's server-side filters: every one is a query parameter on both transports. */
export const HACC_SIGNALS_STREAM_FILTERS: typeof STREAM_FILTERS = STREAM_FILTERS
/** Options that shape the connection rather than filter it. */
export const HACC_SIGNALS_STREAM_CONTROLS: typeof STREAM_CONTROLS = STREAM_CONTROLS
/** Callbacks and handles only a program can pass. */
export const HACC_SIGNALS_STREAM_HOOKS: typeof STREAM_HOOKS = STREAM_HOOKS
/** The three lists together, every stream option; the type fails to compile on a missing one. */
export const HACC_SIGNALS_STREAM_OPTIONS: Exhaustive<HaccSignalsStreamOptions, typeof STREAM_OPTIONS> = STREAM_OPTIONS

export interface HaccPreflightOptions {
  usd?: number
  fresh?: boolean
}

/**
 * `GET /v1/runner-scores`: the top of one day's ranking (default the newest day). A rank is a stored measurement, not a measured edge on the newest data;
 * `runners.rerank` reads how each ranked list did the following week.
 */
export interface HaccRunnerScoresParams {
  chain?: HaccRunnerChain
  as_of?: string
  limit?: number
}

/** A runner read's window of UTC days, at most 120 long. */
export interface HaccRunnerWindowParams {
  chain?: HaccRunnerChain
  from?: string
  to?: string
}

export interface HaccRunnerRecallParams extends HaccRunnerWindowParams {
  set?: HaccRunnerRecallSet
}

export interface HaccRunnerRerankParams extends HaccRunnerWindowParams {
  /** One list, e.g. `top_100`, `all`, `bottom_30pct_lift_5x` or `group:<name>`; absent reads every list. */
  list?: string
}

/** One wallet's runner score on one UTC day. `rank` counts eligible wallets only, 1 is best. */
export interface HaccRunnerScore extends HaccRecord {
  as_of: string
  rank: number | null
  eligible: boolean
  score: number | null
  score_basis: string
  window_days: number
  n_signals: number
  n_priced: number
  hits_5x: number
  hits_10x: number
  hits_20x: number
  hits_50x: number
  lift_5x: number | null
  lift_5x_lo: number | null
  lift_5x_hi: number | null
  early_buys: number
  early_wins: number
  early_win_lift: number | null
  payoff_mean: number | null
  payoff_lo: number | null
}

export interface HaccRunnerScoresResponse extends HaccRecord {
  chain: string
  as_of: string
  cut_at: string
  score_basis: string
  window_days: number
  book: HaccRecord
  wallets: Array<HaccRunnerScore & { wallet: string }>
}

export interface HaccRunnerWalletResponse extends HaccRecord {
  chain: string
  wallet: string
  from: string
  to: string
  days: HaccRunnerScore[]
}

export interface HaccRunnerRecallResponse extends HaccRecord {
  chain: string
  from: string
  to: string
  sets: Record<string, HaccRecord>
  days: HaccRecord[]
}

export interface HaccRunnerRerankResponse extends HaccRecord {
  chain: string
  from: string
  to: string
  pooled: HaccRecord[]
  measured: HaccRecord[]
  /** The stored score-basis decision (`winner`, `qualified`, `effective_from`, its pooled lists), null before one is made. */
  basis_decision: HaccRecord | null
}

/** `GET /v1/market/runner-hours`: the published hours of the last `weeks` weeks (1 to 12, default 8), ending at the newest. */
export interface HaccRunnerHoursParams {
  weeks?: number
}

/** `GET /v1/market/runner-hours/tokens`: every eligible token of the hours named, one page at a time. */
export interface HaccRunnerHourTokensParams {
  /** UTC hour starts as the series names them, such as `2026-12-17T20:00:00Z`, up to 64; sent joined with commas. */
  hours: readonly string[]
  /** Tokens returned (default 100): the route takes up to 500, a Candle key up to 200. */
  limit?: number
  /** Tokens skipped, in the list order (default 0). */
  offset?: number
}

/** What counts as eligible and as a runner. Changing any of it is a new `version`, computed beside the old. */
export interface HaccRunnerHoursDefinition {
  version: number
  /** Minutes after the qualifying minute in which an outcome counts. */
  horizon_min: number
  /** Consecutive clock minutes a close must stay above a multiple for the token to have held it. */
  hold_min: number
  /** The multiples of the qualifying close counted as held_2x, held_5x and held_10x. */
  thresholds: number[]
  /** Trades in the qualifying minute, over all of the token's launchpad pools quoted in SOL. */
  min_trades: number
  /** Qualifying close times one billion tokens, in SOL. */
  min_mcap_sol: number
  /** Hours after its last qualifying minute before a token can qualify again. */
  requalify_after_h: number
}

/** One published UTC hour: the tokens that first qualified in it, and how many of them held 2x, 5x and 10x. */
export interface HaccRunnerHour {
  /** UTC start of the hour. */
  hour: string
  eligible: number
  held_2x: number
  held_5x: number
  held_10x: number
}

/** The hourly series. An hour the tape does not cover is absent, never zero; a covered hour with no eligible token is a real zero. */
export interface HaccRunnerHours {
  definition: HaccRunnerHoursDefinition
  /** End of the tape the newest published hour read: its start plus three hours. Null before any hour is published. */
  settled_through: string | null
  /** Published hours, oldest first. */
  hours: HaccRunnerHour[]
}

/** One eligible token and how far it went inside the horizon. Multiples are of the qualifying close: price paths before costs, not fills. */
export interface HaccRunnerHourToken {
  mint: string
  /** UTC start of the qualifying minute. */
  qualified_at: string
  /** Kind of the pool that traded most in the qualifying minute. */
  venue: string
  /** That pool; its close is the reference price. */
  pool: string
  /** The qualifying close, SOL per token; times 1e9 it is the market cap the token qualified at, in SOL. */
  ref_price_sol: number
  /** Trades in the qualifying minute. */
  trades: number
  /** Highest low of any held window inside the horizon. Null when no window had a trade every minute. */
  best_multiple: number | null
  /** Minutes from the qualifying minute's close to the close of the first window held above 2x. Null: not held. */
  minutes_to_2x: number | null
  minutes_to_5x: number | null
  minutes_to_10x: number | null
  /** Lowest minute close inside the horizon. Null with no later trade. */
  worst_multiple: number | null
  /** Last minute close inside the horizon. Null with no later trade. */
  last_multiple: number | null
  /** UTC start of that last minute. */
  last_trade_at: string | null
}

/** One page of tokens, with the counts over all of them. */
export interface HaccRunnerHourTokens {
  /** Eligible tokens over the hours named. */
  total: number
  held_2x: number
  held_5x: number
  held_10x: number
  /** Offset of the next page. Null on the last. */
  next_offset: number | null
  /** By best_multiple, highest first and nulls last, then by qualified_at and mint. Failures included. */
  tokens: HaccRunnerHourToken[]
}

/** `GET /v1/flow/census`: one period of the SOL census, the newest written by default. */
export interface HaccFlowCensusParams {
  /** Default `day`. An hour stores its top 100 tokens, a day or a week its top 1,000. */
  period?: HaccFlowPeriod
  /** The period's UTC start: `YYYY-MM-DDTHH` for an hour, `YYYY-MM-DD` for a day, the first of its seven days for a week. */
  start?: string
  /** Rows by rank, default 100. `totals` covers every stored rank whatever this is. */
  limit?: number
  chain?: HaccFlowChain
}

/** A flow read's range of UTC days, the last seven by default. */
export interface HaccFlowDaysParams {
  from?: string
  to?: string
  chain?: HaccFlowChain
}

/**
 * Summed over a set of tokens, and split by when the SOL came in against Candle Data's first live signal on
 * the token. `broad_sol` is `accumulated_sol` less what each token's top wallet supplied; every
 * `broad_` figure is null while the period is provisional, when only the accumulated ones are known.
 */
export interface HaccFlowSplit {
  tokens: number
  /** Tokens with a live signal before the end of the period. */
  flagged_tokens: number
  broad_sol: number | null
  broad_after_signal_sol: number | null
  /** Came in before the signal, on a token flagged later in the period. */
  broad_before_signal_sol: number | null
  broad_never_flagged_sol: number | null
  /** The same sums with the top wallets included. */
  accumulated_sol: number
  after_signal_sol: number
  /** Came in before the signal, on a token flagged later in the period. */
  before_signal_sol: number
  never_flagged_sol: number
}

/** The split as shares of `broad_sol` and, as `_all`, of `accumulated_sol` over the same tokens; null over nothing. */
export interface HaccFlowShares extends HaccFlowSplit {
  /** SOL recall: the share of broad SOL that came in after Candle Data's first live signal on the token. Null while provisional. */
  share_after_signal: number | null
  share_before_signal: number | null
  share_never_flagged: number | null
  /** The same shares with the top wallets included, known while provisional. Not SOL recall. */
  share_after_signal_all: number | null
  share_before_signal_all: number | null
  share_never_flagged_all: number | null
  /** The part of `accumulated_sol` that one wallet per token supplied. These tokens rank by broad SOL, so `gaining` has the whole market's. */
  share_top_wallet: number | null
}

/** Every token that accumulated any SOL, before the cut to the stored ranks. */
export interface HaccFlowGaining {
  tokens: number
  broad_sol: number | null
  accumulated_sol: number
  share_top_wallet: number | null
}

export interface HaccFlowCensusRow {
  /** By `broad_sol`, or by `accumulated_sol` while the period is provisional. Under 0.01 SOL ranks nowhere. */
  rank: number
  mint: string
  symbol: string | null
  name: string | null
  /** `accumulated_sol` less `top_wallet_sol`, never below 0. Null while the period is provisional. */
  broad_sol: number | null
  /**
   * The largest net buy of any one wallet over the period; it can pass `accumulated_sol` when others
   * sold. Several wallets of one person count apart. Null while the period is provisional.
   */
  top_wallet_sol: number | null
  /** SOL that came in and stayed: the smaller of `inflow_sol` and `kept_sol`, never below 0. */
  accumulated_sol: number
  /** Traders' buys minus their sells. */
  inflow_sol: number
  /** SOL in the token's pools at the end minus at the start; liquidity moves count as well as trades. */
  kept_sol: number
  peak_added_sol: number
  reserve_start_sol: number
  reserve_end_sol: number
  lp_net_sol: number
  /** Distinct buyers in the hour. For a day or a week, those of its busiest hour: a floor. */
  buyers: number
  /** Seconds from launch to the end of the period; null when the age is not known. */
  age_s: number | null
  venue: string
  in_launch_census: boolean
  /** Null when the census of launches did not measure the token. */
  low_start_runner: boolean | null
  /** Candle Data's first live signal on the token, when it came before the end of the period. */
  first_signal_at: string | null
  /** The part of `accumulated_sol` from the 5 minute mark after `first_signal_at`; can understate by up to 5 minutes of flow. */
  accumulated_after_signal_sol: number
  /** The part of `broad_sol` from the same mark. */
  broad_after_signal_sol: number | null
}

export interface HaccFlowCensus {
  chain: string
  period: HaccFlowPeriod
  period_start: string
  period_end: string
  computed_at: string
  /** True while an hour behind these numbers is waiting to be rewritten by the current reducer: no `broad_` figure is known yet. */
  provisional: boolean
  /** Hours of the period the source never published. */
  missing_hours: number
  gaining: HaccFlowGaining
  /** Gaining tokens left out: priced outside their pools, or given an impossible size by a pool quoted in another token. */
  excluded: { pegged: number; unpriced: number }
  totals: HaccFlowSplit
  rows: HaccFlowCensusRow[]
}

export interface HaccFlowTokenHour {
  hour: string
  inflow_sol: number
  kept_sol: number
  buy_sol: number
  sell_sol: number
  lp_add_sol: number
  lp_remove_sol: number
  reserve_open_sol: number
  reserve_close_sol: number
  reserve_high_sol: number
  reserve_low_sol: number
  /** The pool reserve at each of the hour's twelve 5 minute marks; the last is the close. */
  reserve_5m_sol: number[]
  trades: number
  buyers: number
  sellers: number
  pools: number
  venue: string
  cap_close_sol: number | null
}

export interface HaccFlowTokenPlace {
  period: HaccFlowPeriod
  period_start: string
  rank: number
  broad_sol: number | null
  broad_after_signal_sol: number | null
  accumulated_sol: number
  accumulated_after_signal_sol: number
  first_signal_at: string | null
}

export interface HaccFlowToken {
  chain: string
  mint: string
  symbol: string | null
  name: string | null
  from: string
  to: string
  provisional: boolean
  /** Why the census leaves this token out, or null. */
  excluded: HaccFlowPeggedReason | null
  launched_at: string | null
  in_launch_census: boolean
  low_start_runner: boolean | null
  first_signal_at: string | null
  /** The range measured as one period; null when no hour of it has a row. */
  totals: {
    hours: number
    inflow_sol: number
    kept_sol: number
    peak_added_sol: number
    /**
     * Null when an hour the token traded in is provisional, which `provisional` (any hour of the range)
     * does not say by itself. Under 0.01 when the token kept no SOL (`accumulated_sol` is too), or when one wallet's net buys
     * cover all it kept: rounding can leave a few ten-thousandths there instead of 0.
     */
    broad_sol: number | null
    top_wallet_sol: number | null
    broad_after_signal_sol: number | null
    accumulated_sol: number
    accumulated_after_signal_sol: number
    lp_net_sol: number
  } | null
  /** Oldest first; only hours that moved at least 5 SOL of trades or 2 SOL of reserve. */
  hours: HaccFlowTokenHour[]
  /**
   * The token's census places for periods that start in the range, newest first. Empty when it kept no
   * SOL, one wallet funded it, it ranked below the stored cut, or `excluded` is set.
   */
  census: HaccFlowTokenPlace[]
}

export interface HaccFlowRecall {
  chain: string
  from: string
  to: string
  provisional: boolean
  /** Every day's census in the range, pooled: a token counts once for each day it placed. */
  overall: { days: number; gaining: HaccFlowGaining } & HaccFlowShares
  by_age: Array<{ age: HaccFlowAge } & HaccFlowShares>
  by_venue: Array<{ venue: string } & HaccFlowShares>
  days: Array<
    {
      day: string
      computed_at: string
      provisional: boolean
      missing_hours: number
      gaining: HaccFlowGaining
    } & HaccFlowShares
  >
}

/** `GET /v1/wallet-clusters`: one day's clusters, largest first, or the one holding `wallet`. */
export interface HaccWalletClustersParams {
  chain?: HaccChain
  as_of?: string
  wallet?: string
  min_size?: number
  limit?: number
  offset?: number
}

export interface HaccWalletCluster extends HaccRecord {
  cluster_id: number
  size: number
  basis: string[]
  members: Array<{ wallet_id: number; address: string; basis: string[] }>
}

export interface HaccWalletClustersResponse extends HaccRecord {
  chain: string
  as_of: string
  build: HaccRecord
  clusters: HaccWalletCluster[]
  next_offset: number | null
}

export interface HaccPreflightBatchItem {
  chain: HaccChain
  mint: string
  usd?: number
}

export interface HaccClustersParams {
  chain?: HaccChain
  wallet?: string
  min_size?: number
  limit?: number
  offset?: number
}

export interface HaccMarketRegimeParams {
  chain?: HaccChain
}

export interface HaccMetaClustersParams {
  chain?: HaccChain
  window?: HaccMetaClusterWindow
  min_cluster_size?: number
  limit?: number
}

export interface HaccLaunchMarksParams {
  mint?: string
  offset_s?: HaccLaunchMarkOffset
  pool?: string
  coverage?: "full" | "partial"
  since?: string
  until?: string
  limit?: number
  offset?: number
}

export interface HaccHoodEquitySpreadsParams {
  symbol?: string
  min_abs_spread_bps?: number
  dislocated_only?: boolean
  dislocation_threshold_bps?: number
  hours?: number
  include_history?: boolean
  limit?: number
}

export interface HaccHoodCrossChainFlowsParams {
  hours?: number
  token?: string
  exclude_payer_burst?: boolean
  min_net_inflow_usd?: number
  include_mirrors?: boolean
  limit?: number
}

export interface HaccHoodVenueMixParams {
  hours?: number
  /** Convenience alias mapped to `hours` on the wire (`GET /v1/hood/venue-mix`). */
  window_hours?: number
  token?: string
  venue?: HaccHoodVenue
  include_hooks?: boolean
  limit?: number
}

export interface HaccHoodPayerBurstDaysParams {
  asset?: string
  state?: HaccPayerBurstState
  from_day?: string
  to_day?: string
  days?: number
  limit?: number
  offset?: number
}

export interface HaccLeaderboardPnlParams {
  chain?: HaccChain
  days?: HaccLeaderboardWindow
  /** Convenience alias mapped to `days` on the wire (`GET /v1/leaderboard/pnl`). */
  window_days?: HaccLeaderboardWindow
  watch_level?: string | readonly string[]
  sort?: HaccLeaderboardSort
  addresses?: readonly string[]
  limit?: number
  offset?: number
}

export interface HaccLedgerExportParams {
  days?: number
  limit?: number
  after_at?: string
  after_key?: string
  chain?: HaccChain
  source_kind?: string
  pattern?: HaccSignalPattern
  min_score_1h?: number
  /** Rows from any of these wallets, by Candle Data wallet id or address (up to 50 each). */
  wallet_ids?: readonly number[]
  addresses?: readonly string[]
  /** Rows whose wallet was in this group (a shared group or one of yours) when the signal fired. */
  group?: string
  /** Rows whose wallet was a member of this slice of yours on the signal's UTC day. */
  slice_id?: number
  /** Rows whose 24-hour peak multiple `path.max_x` is at least this. */
  min_max_x?: number
}

export interface HaccAlphaExportParams {
  days?: number
  from?: string
  to?: string
  format?: HaccAlphaExportFormat
  chain?: HaccChain
  source_kind?: string
  pattern?: HaccSignalPattern
  min_score_1h?: number
  after_id?: number
  limit?: number
}

export interface HaccAlphaExportResponse {
  status: number
  format: HaccAlphaExportFormat
  contentType: string
  /** Reads the full response as raw bytes (for Parquet or writing to disk). */
  bytes(): Promise<Uint8Array>
  /** Reads the full response as UTF-8 text. */
  text(): Promise<string>
  /** Streams NDJSON rows line-by-line without buffering the entire response. */
  lines(): AsyncIterable<HaccRecord>
}

export interface HaccPitWalletOptions {
  chain?: HaccChain
  /** An ISO date or date-time. A moment after now reads as now. */
  at?: string
}

/**
 * The first-buyer tape as rows: exactly one of `mint` (that launch's first 20 buyers by rank) or
 * `wallet` (that trader's first-20 entries, newest first, paged by `cursor`). `chain` defaults from
 * the address (0x is hood); `at` reads the tape as of a past moment.
 */
export interface HaccFirstBuyersParams {
  mint?: string
  wallet?: string
  chain?: HaccChain
  /** An ISO date or date-time. A moment after now reads as now. */
  at?: string
  /** wallet only: the window's start, at most 90 days before `at` (default 30 days). */
  since?: string
  /** wallet only: rows a page, 1 to 500 (default 100). */
  limit?: number
  /** wallet only: the previous page's `next_cursor`, with the same wallet, chain, at and since. */
  cursor?: string
}

export interface HaccDatasetsListParams {
  /** One day dataset's entry only (`ledger`, `alpha`, `launch_marks`, `first_buyers`, or a newer one). */
  dataset?: string
  chain?: HaccChain
}

/** `GET /v1/datasets?period=hour`: the flow tape's hour files, all of the plan's window by default. */
export interface HaccDatasetsHoursParams {
  /** One hour dataset's entry only (`flow_trades`, `flow_liquidity`, `flow_transfers`, `flow_pools`, or a newer one). */
  dataset?: string
  chain?: HaccChain
  /** Only hours of this UTC day, `YYYY-MM-DD`, or later. */
  from?: string
  /** Only hours of this UTC day or earlier. */
  to?: string
}

export interface HaccDatasetColumn {
  name: string
  type: string
  nullable: boolean
  /** When the value first existed against the row's event, e.g. `emitted_at + 24h`. */
  known_at: string
  /** True only for a column known at the event itself: the only kind safe as a model feature. */
  feature: boolean
}

export interface HaccDatasetFile {
  chain: HaccChain
  day: string
  schema_version: string
  rows: number
  bytes: number
  sha256: string
  published_at: string
  /** The download route, relative to the Candle Data URL. */
  url: string
}

/** One hour file. An hour Candle Data's reducer rewrites is listed again with its new `reducer_version` and `sha256`. */
export interface HaccDatasetHourFile extends Omit<HaccDatasetFile, "day"> {
  /** The UTC hour, `YYYY-MM-DDTHH`. */
  hour: string
  reducer_version: string
}

/** One schema version of a dataset: the current one, or a superseded one with why and when its files leave. */
export interface HaccDatasetVersion {
  schema_version: string
  status: "current" | "superseded" | (string & {})
  first_published_at: string
  superseded_at: string | null
  removed_after: string | null
  /** One line: what the next version changed. Null on the current one. */
  reason: string | null
}

export interface HaccDatasetEntry {
  dataset: string
  /** The current version, whose columns `columns` lists. */
  schema_version: string
  source: HaccRecord
  event_column: string
  chains: HaccChain[]
  /** The current version first, then each superseded one. */
  versions?: HaccDatasetVersion[]
  columns: HaccDatasetColumn[]
  files: HaccDatasetFile[]
}

/** `GET /v1/datasets`: every settled day file in the caller's plan window. */
export interface HaccDatasetManifest {
  plan: string
  window_days: number
  today: string
  oldest_day: string
  newest_settled_day: string
  issues_per_file_per_day: number
  export_pages_spent: number
  note: string
  /** The datasets `datasets.hours` lists instead, and the plans that read them. */
  hour_datasets?: { datasets: string[]; plans: string[]; url: string }
  datasets: HaccDatasetEntry[]
}

export interface HaccDatasetHourEntry extends Omit<HaccDatasetEntry, "files"> {
  files: HaccDatasetHourFile[]
}

/** `GET /v1/datasets?period=hour`: the flow tape's hour files in the caller's plan window. */
export interface HaccDatasetHourManifest {
  plan: string
  period: "hour"
  window_days: number
  today: string
  oldest_day: string
  /** The newest hour a file could be listed for; it has not ended yet, so the newest listed one is behind it. */
  newest_hour: string
  issues_per_file_per_day: number
  export_pages_spent: number
  note: string
  datasets: HaccDatasetHourEntry[]
}

/** One file, named by its UTC `day` (`YYYY-MM-DD`) or, for a flow tape dataset, its UTC `hour` (`YYYY-MM-DDTHH`). */
export type HaccDatasetFileParams = {
  dataset: string
  chain: HaccChain
  /** A schema version the manifest lists; default the newest one that has the file. */
  schema_version?: string
} & ({ day: string; hour?: undefined } | { hour: string; day?: undefined })

export type HaccDatasetDownloadParams = HaccDatasetFileParams & {
  /** The manifest's sha256 for the file. A body that hashes to anything else is refused. */
  sha256?: string
}

interface HaccDatasetFileFacts {
  dataset: string
  chain: HaccChain
  /** The file's UTC day; for an hour file, the day its hour is in. */
  day: string
  /** An hour file's UTC hour. */
  hour?: string
  schema_version: string | null
  /** The reducer that wrote an hour file. */
  reducer_version?: string
  rows: number | null
}

/** One verified file: `data` hashes to `sha256`, which matched the manifest's (or the response's) sha256. */
export interface HaccDatasetDownload extends HaccDatasetFileFacts {
  sha256: string
  data: Uint8Array
}

/** One file as it arrives. Nothing here hashes `body`: hash what you keep and compare it with the manifest's sha256. */
export interface HaccDatasetStream extends HaccDatasetFileFacts {
  /** The sha256 Candle Data says the body has. */
  sha256: string | null
  bytes: number | null
  /** Throws when the connection drops, stalls or ends short of `bytes`. */
  body: AsyncIterable<Uint8Array>
}

/** Whether a personal Candle Data follow is currently active on live ingest or paused. */
export type HaccFollowHeat = "live" | "paused"

/** Why a personal Candle Data follow is paused rather than live on ingest. */
export type HaccFollowPausedReason = "capacity" | "budget" | "plan" | "plumbing"

/** One personal follow row returned by `GET /v1/me/follows` or `POST /v1/me/follows`. */
export interface HaccFollowRow extends HaccRecord {
  id: number
  user_address: string
  wallet_id: number
  chain: HaccChain
  address: string
  heat: HaccFollowHeat
  paused_reason: HaccFollowPausedReason | null
  paused_at: string | null
  created_at: string
}

/** `GET /v1/me/follows`. */
export interface HaccMeFollowsListResponse extends HaccRecord {
  follows: HaccFollowRow[]
}

/** `POST /v1/me/follows` input. */
export interface HaccCreateFollowInput {
  chain: HaccChain
  address: string
}

/** `POST /v1/me/follows` response (`201` with `already: false`, or `200` with `already: true`). */
export interface HaccCreateFollowResponse extends HaccRecord {
  follow: HaccFollowRow
  already: boolean
}

/** One used/cap counter in `GET /v1/me/limits`. */
export interface HaccAccountLimitCounter {
  cap: number
  used: number
}

/**
 * `GET /v1/me/limits`: effective account plan and caps (Pro defaults to 25 follows, Max to 1,000,
 * Free to 0, plus any per-account override). Available to any production `cndl_live_` key, Free included.
 */
export interface HaccMeLimits extends HaccRecord {
  plan: string
  follows: HaccAccountLimitCounter
  rules: HaccAccountLimitCounter
  groups: HaccAccountLimitCounter
  group_wallets: { cap: number }
}

/** Maximum rows per `GET /v1/me/signals` page. */
export const HACC_ME_SIGNALS_LIMIT_MAX = 200

/** `GET /v1/me/signals` query parameters. */
export interface HaccMeSignalsParams {
  after?: number
  limit?: number
}

/** `GET /v1/me/signals` response. */
export interface HaccMeSignalsResponse extends HaccRecord {
  signals: HaccRecord[]
  next_after: number | null
}

/** Distinct delivery guarantees across Candle Data activity surfaces (Phase 3A). */
export interface CandleActivityDeliveryMode {
  mode: "list" | "sse" | "ws" | "datasets"
  paths: readonly string[]
  resumeCursor: string
  guarantee: string
  recommendedFor: string
}

/**
 * Shared delivery-guarantee definitions for following activity across SDK, CLI, and MCP.
 * Keeps list polling, resumable SSE, raw WebSocket frames, and settled Parquet files distinct.
 */
export const CANDLE_ACTIVITY_DELIVERY_MODES: readonly CandleActivityDeliveryMode[] = [
  {
    mode: "list",
    paths: ["/v1/signals", "/v1/me/signals"],
    resumeCursor: "after_id (or after on /v1/me/signals)",
    guarantee: "Paginated point-in-time snapshots with server-side filters and event-time context.",
    recommendedFor: "Bounded lookups, recent lookbacks, and batch agent turns.",
  },
  {
    mode: "sse",
    paths: ["/v1/signals/events", "/v1/me/signals/events"],
    resumeCursor: "Last-Event-ID / after_id",
    guarantee: "Resumable live signal stream with explicit gap frames and 20s heartbeat comments.",
    recommendedFor: "Resumable live signal consumption over standard HTTP.",
  },
  {
    mode: "ws",
    paths: ["/v1/signals/stream", "/v1/me/signals/stream"],
    resumeCursor: "after_id",
    guarantee: "Low-latency live JSON frames with explicit gap and ping frames; reconnect carries after_id.",
    recommendedFor: "Low-latency bot streams that maintain persistent WebSocket sessions.",
  },
  {
    mode: "datasets",
    paths: ["/v1/datasets", "/v1/datasets/:dataset/:chain/:day.parquet"],
    resumeCursor: "UTC day or hour + sha256",
    guarantee:
      "Immutable settled Parquet history with known_at columns and verified sha256 checksums; spends zero export pages.",
    recommendedFor: "Bulk historical analysis, model training, and reproducible backtests.",
  },
] as const

export interface HaccClient {
  signals: {
    list(params?: HaccSignalsListParams): Promise<HaccSignalsListResponse>
    risk(params?: HaccSignalsRiskParams): Promise<HaccRecord>
    scores(params?: HaccSignalsScoresParams): Promise<HaccRecord>
    tradeSignals(params?: HaccTradeSignalsParams): Promise<HaccRecord>
    catalog(params?: HaccSignalsCatalogParams): Promise<HaccSignalCatalogResponse>
    stream(opts?: HaccSignalsStreamOptions): AsyncIterable<HaccSignalStreamEvent>
    /** Each pattern's last-24h health and every invariant on it; `ok` is false while any is red. */
    health(): Promise<HaccRecord>
    /**
     * The scorecard cube: per cell and measure, the conservative lift against the matched baseline (or, on
     * hit cells, the difference of hit shares), with trial counts per measure.
     */
    scorecard(params?: HaccScorecardParams): Promise<HaccScorecardResponse>
  }
  slices: {
    create(input: HaccSliceCreateInput): Promise<HaccRecord>
    /** A dry run: members and untracked members a slice would hold; stores nothing and counts no trial. */
    count(input: HaccSliceCountInput): Promise<HaccSliceCount>
    list(): Promise<HaccRecord>
    get(id: number, opts?: { at?: string }): Promise<HaccRecord>
    delete(id: number): Promise<HaccRecord>
    coverage(id: number, opts?: { from?: string; to?: string }): Promise<HaccRecord>
    /** Queues the slice's entry rule as a replay (202 `{ job_id, slice_id, sizing, poll }`); poll with the lab client. */
    backtest(id: number, input: HaccSliceBacktestInput): Promise<HaccRecord>
    /** The slice on the scorecard cube; every read is a counted trial of the cube's round. */
    scorecard(id: number): Promise<HaccRecord>
    /** Saves the slice as your user group and follows its members (Candle accounts); `refused` names each member not followed, with why. */
    live(id: number, opts?: { group_name?: string }): Promise<HaccRecord>
    /** The live slice's signals: your personal stream filtered to the slice's group. */
    stream(id: number, opts?: HaccSliceStreamOptions): AsyncIterable<HaccSignalStreamEvent>
  }
  groups: {
    /** Candle Data's shared wallet groups: public, pro and max tiers. A user group is never listed here; see `mine`. */
    list(params?: HaccGroupsListParams): Promise<HaccRecord>
    get(id: number): Promise<HaccRecord>
    /** Your own user groups (a live slice's group among them), each with its wallets: `{ groups }`. */
    mine(): Promise<HaccRecord>
  }
  /** Point-in-time wallet data: what Candle Data knew about a wallet at a past moment, and what a predicate is written against. */
  pit: {
    /** The wallet attribute catalogue, the quantile slice settings, and how far back each history reaches. */
    attributes(): Promise<HaccRecord>
    /** One wallet's attributes and quantile slices as of `at` (default now); `chain` defaults from the address. */
    wallet(address: string, opts?: HaccPitWalletOptions): Promise<HaccRecord>
    /**
     * A launch's first 20 buyers, or a trader's first-20 entries a page at a time:
     * `{ chain, as_of, mint | wallet, since?, entries, next_cursor, tape }`. A peak shows once its
     * launch settles (24 h), and stays null for launches live before 2026-12-08.
     */
    firstBuyers(params: HaccFirstBuyersParams): Promise<HaccRecord>
  }
  /**
   * Settled history as files: one Parquet file per dataset, chain and UTC day. Day D publishes at
   * D+2 00:40 UTC or later and is never rewritten. The flow tape's datasets are one file per UTC
   * hour (Max and lab keys), published within about an hour of the hour's end and listed again with a new
   * sha256 when the reducer rewrites it. Downloads spend no export pages; Candle Data issues one file to an
   * account at most `issues_per_file_per_day` times a UTC day.
   */
  datasets: {
    /** The day files in your plan's window (Max 90 days, Pro 30), with each column's `known_at`. */
    list(params?: HaccDatasetsListParams): Promise<HaccDatasetManifest>
    /** The flow tape's hour files in your plan's window (Max 90 days), with each column's `known_at`. */
    hours(params?: HaccDatasetsHoursParams): Promise<HaccDatasetHourManifest>
    /** One day or hour file, read whole and checked against its sha256; a mismatch or a cut-off body throws. */
    download(params: HaccDatasetDownloadParams): Promise<HaccDatasetDownload>
    /** One day or hour file as it arrives, for writing a large one to disk: an hour of `flow_trades` is 30 to 120 MB. */
    open(params: HaccDatasetFileParams): Promise<HaccDatasetStream>
  }
  preflight: {
    get(chain: HaccChain, mint: string, opts?: HaccPreflightOptions): Promise<HaccRecord>
    batch(items: readonly HaccPreflightBatchItem[], opts?: HaccPreflightOptions): Promise<HaccRecord>
  }
  market: {
    prices(chain: HaccChain, addresses: readonly string[]): Promise<HaccRecord>
    tokensBatch(chain: HaccChain, addresses: readonly string[]): Promise<HaccRecord>
    developerTrades(mint: string, opts?: { chain?: HaccChain; limit?: number }): Promise<HaccRecord>
    riskReport(mint: string, opts?: { chain?: HaccChain; fresh?: boolean }): Promise<HaccRecord>
    tradeFee(mint: string, opts?: { chain?: HaccChain }): Promise<HaccRecord>
    clusters(params?: HaccClustersParams): Promise<HaccRecord>
    regime(params?: HaccMarketRegimeParams): Promise<HaccRecord>
    regimeHistory(params?: HaccRegimeHistoryParams): Promise<HaccRecord>
    metaClusters(params?: HaccMetaClustersParams): Promise<HaccRecord>
    launchMarks(params?: HaccLaunchMarksParams): Promise<HaccRecord>
    tokenLaunchMarks(mint: string): Promise<HaccRecord>
    holderQuality(mint: string): Promise<HaccRecord>
    /**
     * Runner hours (Pro and Max, Solana): how many launchpad tokens became eligible in each published
     * UTC hour and how many of them held 2x, 5x and 10x, over `weeks` weeks ending at the newest
     * hour. Candle Data checks the parameters; its refusal comes back as a `HaccApiError` carrying its `error` text.
     */
    runnerHours(params?: HaccRunnerHoursParams): Promise<HaccRunnerHours>
    /** Every eligible token of the hours named, runners and failures alike, best first; pass `next_offset` back as `offset`. */
    runnerHourTokens(params: HaccRunnerHourTokensParams): Promise<HaccRunnerHourTokens>
  }
  hood: {
    equitySpreads(params?: HaccHoodEquitySpreadsParams): Promise<HaccRecord>
    crossChainFlows(params?: HaccHoodCrossChainFlowsParams): Promise<HaccRecord>
    venueMix(params?: HaccHoodVenueMixParams): Promise<HaccRecord>
    payerBurstDays(params?: HaccHoodPayerBurstDaysParams): Promise<HaccRecord>
  }
  wallet: {
    leaderboardPnl(params?: HaccLeaderboardPnlParams): Promise<HaccRecord>
    tokenPnl(address: string, wallets: readonly string[], opts?: { chain?: HaccChain }): Promise<HaccRecord>
    /**
     * One day's wallet clusters, largest first, or with `wallet` the one cluster holding it (404
     * when the wallet is in no cluster that day). A signal's `cluster_id` names one of these.
     */
    clusters(params?: HaccWalletClustersParams): Promise<HaccWalletClustersResponse>
  }
  /** Runner scores (Pro and Max, Solana): who is early to launches that ran, and what following them paid. */
  runners: {
    /** The top of one day's ranking (default the newest day), eligible wallets by rank, with the day's book. */
    scores(params?: HaccRunnerScoresParams): Promise<HaccRunnerScoresResponse>
    /** One wallet's daily scores over a window (default the last 30 days): its rank, early buys and early wins. */
    wallet(address: string, params?: HaccRunnerWindowParams): Promise<HaccRunnerWalletResponse>
    /** Recall of low-start runners by launch day, and pooled over the window (default the last 7 days). */
    recall(params?: HaccRunnerRecallParams): Promise<HaccRunnerRecallResponse>
    /** The stored weekly re-rank by list, pooled, with the stored score-basis decision (default the newest week). */
    rerank(params?: HaccRunnerRerankParams): Promise<HaccRunnerRerankResponse>
  }
  /**
   * The SOL census over every pool trade on the flow tape (Pro and Max, Solana): which tokens took
   * SOL in and kept it, and how much of it came in after Candle Data's first live signal.
   */
  flow: {
    /** One hour, day or week, tokens ranked by broad SOL (default the newest day, 100 rows). */
    census(params?: HaccFlowCensusParams): Promise<HaccFlowCensus>
    /** One token's hours over at most 35 UTC days (default the last 7), with its census places. */
    token(mint: string, params?: HaccFlowDaysParams): Promise<HaccFlowToken>
    /**
     * SOL recall over at most 120 UTC days (default the 7 to the newest): the share of the broad
     * SOL of each day's census tokens that came in after Candle Data's first live signal on the token. Not
     * `runners.recall`, which counts launches flagged, not SOL.
     */
    recall(params?: HaccFlowDaysParams): Promise<HaccFlowRecall>
  }
  lab: {
    ledgerExport(params?: HaccLedgerExportParams): Promise<HaccRecord>
    alphaExport(params?: HaccAlphaExportParams): Promise<HaccAlphaExportResponse>
    alphaExportLines(params?: Omit<HaccAlphaExportParams, "format">): AsyncIterable<HaccRecord>
    /**
     * One page of launch marks with their outcomes, oldest first:
     * `{ schema_version, rows, row_count, truncated, next_after_at?, next_after_mint? }`.
     * Pass `next_after_at` and `next_after_mint` back as `after_at` and `after_mint` while `truncated`.
     */
    launchMarksExport(params?: HaccLaunchMarksExportParams): Promise<HaccLaunchMarksExportPage>
  }
  /** Personal Candle Data account limits, followed wallets, and personal alert-rule signals. */
  me: {
    /** Effective plan and caps (`GET /v1/me/limits`). Works for any production key, Free included. */
    limits(): Promise<HaccMeLimits>
    /** Personal followed wallets (`candle_follows`, Pro/Max with production key). */
    follows: {
      list(): Promise<HaccMeFollowsListResponse>
      add(input: HaccCreateFollowInput): Promise<HaccCreateFollowResponse>
      remove(id: number): Promise<void>
    }
    /** Poll personal alert-rule signals (`GET /v1/me/signals`, Pro/Max). */
    signals(params?: HaccMeSignalsParams): Promise<HaccMeSignalsResponse>
  }
}

export function isHaccChain(value: unknown): value is HaccChain {
  return typeof value === "string" && (HACC_CHAINS as readonly string[]).includes(value)
}

export function isHaccRiskPattern(value: unknown): value is HaccRiskPattern {
  return typeof value === "string" && (HACC_RISK_PATTERNS as readonly string[]).includes(value)
}

export function isHaccSignalPattern(value: unknown): value is HaccSignalPattern {
  return typeof value === "string" && (HACC_SIGNAL_PATTERNS as readonly string[]).includes(value)
}

export function isHaccCatalogPattern(value: unknown): value is HaccCatalogPattern {
  return typeof value === "string" && (HACC_CATALOG_PATTERNS as readonly string[]).includes(value)
}

export function isHaccRiskSeverity(value: unknown): value is HaccRiskSeverity {
  return typeof value === "string" && (HACC_RISK_SEVERITIES as readonly string[]).includes(value)
}

export function isHaccStreamExcludeFlag(value: unknown): value is HaccStreamExcludeFlag {
  return typeof value === "string" && (HACC_STREAM_EXCLUDE_FLAGS as readonly string[]).includes(value)
}

export function isHaccMetaClusterWindow(value: unknown): value is HaccMetaClusterWindow {
  return typeof value === "string" && (HACC_META_CLUSTER_WINDOWS as readonly string[]).includes(value)
}

export function isHaccLaunchMarkOffset(value: unknown): value is HaccLaunchMarkOffset {
  return typeof value === "number" && (HACC_LAUNCH_MARK_OFFSETS as readonly number[]).includes(value)
}

export function isHaccPayerBurstState(value: unknown): value is HaccPayerBurstState {
  return typeof value === "string" && (HACC_PAYER_BURST_STATES as readonly string[]).includes(value)
}

export function isHaccHoodVenue(value: unknown): value is HaccHoodVenue {
  return typeof value === "string" && (HACC_HOOD_VENUES as readonly string[]).includes(value)
}

export function isHaccLeaderboardWindow(value: unknown): value is HaccLeaderboardWindow {
  return typeof value === "number" && (HACC_LEADERBOARD_WINDOWS as readonly number[]).includes(value)
}

export function isHaccLeaderboardSort(value: unknown): value is HaccLeaderboardSort {
  return typeof value === "string" && (HACC_LEADERBOARD_SORTS as readonly string[]).includes(value)
}

export function isHaccTradeSignalStatus(value: unknown): value is HaccTradeSignalStatus {
  return typeof value === "string" && (HACC_TRADE_SIGNAL_STATUSES as readonly string[]).includes(value)
}

export function isHaccTradeSignalSide(value: unknown): value is HaccTradeSignalSide {
  return typeof value === "string" && (HACC_TRADE_SIGNAL_SIDES as readonly string[]).includes(value)
}

export function isHaccAlphaExportFormat(value: unknown): value is HaccAlphaExportFormat {
  return typeof value === "string" && (HACC_ALPHA_EXPORT_FORMATS as readonly string[]).includes(value)
}

export function isHaccScorecardStatus(value: unknown): value is HaccScorecardStatus {
  return typeof value === "string" && (HACC_SCORECARD_STATUSES as readonly string[]).includes(value)
}

export function isHaccScorecardHorizon(value: unknown): value is HaccScorecardHorizon {
  return typeof value === "string" && (HACC_SCORECARD_HORIZONS as readonly string[]).includes(value)
}

export function isHaccScorecardEntry(value: unknown): value is HaccScorecardEntry {
  return typeof value === "string" && (HACC_SCORECARD_ENTRIES as readonly string[]).includes(value)
}

export function isHaccScorecardMeasure(value: unknown): value is HaccScorecardMeasure {
  return typeof value === "string" && (HACC_SCORECARD_MEASURES as readonly string[]).includes(value)
}

export function isHaccScorecardVeto(value: unknown): value is HaccScorecardVeto {
  return typeof value === "string" && (HACC_SCORECARD_VETOES as readonly string[]).includes(value)
}

export function isHaccRiskRole(value: unknown): value is HaccRiskRole {
  return typeof value === "string" && (HACC_RISK_ROLES as readonly string[]).includes(value)
}

export function isHaccGroupSort(value: unknown): value is HaccGroupSort {
  return typeof value === "string" && (HACC_GROUP_SORTS as readonly string[]).includes(value)
}

export function isHaccSignalEventKind(value: unknown): value is HaccSignalEventKind {
  return typeof value === "string" && (HACC_SIGNAL_EVENT_KINDS as readonly string[]).includes(value)
}

export function isHaccSignalQuality(value: unknown): value is HaccSignalQuality {
  return typeof value === "string" && (HACC_SIGNAL_QUALITIES as readonly string[]).includes(value)
}

export function isHaccSignalOrder(value: unknown): value is HaccSignalOrder {
  return typeof value === "string" && (HACC_SIGNAL_ORDERS as readonly string[]).includes(value)
}

export function isHaccSignalAge(value: unknown): value is HaccSignalAge {
  return typeof value === "string" && (HACC_SIGNAL_AGES as readonly string[]).includes(value)
}

export function isHaccSignalCollapse(value: unknown): value is HaccSignalCollapse {
  return typeof value === "string" && (HACC_SIGNAL_COLLAPSES as readonly string[]).includes(value)
}

export function isHaccRunnerRecallSet(value: unknown): value is HaccRunnerRecallSet {
  return typeof value === "string" && (HACC_RUNNER_RECALL_SETS as readonly string[]).includes(value)
}

export interface ResolveCandleDataUrlOptions {
  /** Explicit Candle Data base URL (highest priority when non-empty). */
  apiUrl?: string
  /** Environment map to read (`CANDLE_DATA_URL` -> `CANDLE_HACC_URL` -> `HACC_API_URL`). */
  env?: Record<string, string | undefined>
}

/**
 * Resolves the Candle Data base URL in precedence order:
 * explicit `apiUrl` -> `CANDLE_DATA_URL` -> `CANDLE_HACC_URL` -> `HACC_API_URL` -> `CANDLE_DATA_DEFAULT_URL`.
 * Does not read `process.env` implicitly; pass `env` when opting into environment resolution.
 */
export function resolveCandleDataUrl(options: ResolveCandleDataUrlOptions = {}): string {
  return (
    options.apiUrl?.trim() ||
    options.env?.CANDLE_DATA_URL?.trim() ||
    options.env?.CANDLE_HACC_URL?.trim() ||
    options.env?.HACC_API_URL?.trim() ||
    CANDLE_DATA_DEFAULT_URL
  )
}

/** Resolves the Candle Data base URL override from environment variables (CANDLE_DATA_URL, CANDLE_HACC_URL, then HACC_API_URL). */
export function resolveHaccApiUrl(env: Record<string, string | undefined>): string | undefined {
  return env.CANDLE_DATA_URL?.trim() || env.CANDLE_HACC_URL?.trim() || env.HACC_API_URL?.trim() || undefined
}

function isRecord(value: unknown): value is HaccRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function assertChain(chain: unknown, label = "chain"): asserts chain is HaccChain {
  if (!isHaccChain(chain)) {
    throw new HaccValidationError("INVALID_CHAIN", `${label} must be one of: ${HACC_CHAINS.join(", ")}.`)
  }
}

function assertNonEmptyString(value: unknown, code: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HaccValidationError(code, `${label} must be a non-empty string.`)
  }
  return value.trim()
}

function assertBatchList(values: readonly string[], label: string): string[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new HaccValidationError("BATCH_EMPTY", `${label} must contain at least 1 item.`)
  }
  if (values.length > HACC_BATCH_MAX) {
    throw new HaccValidationError(
      "BATCH_LIMIT_EXCEEDED",
      `${label} supports at most ${HACC_BATCH_MAX} items per request (received ${values.length}).`,
    )
  }
  return values.map((v, i) => assertNonEmptyString(v, "INVALID_ITEM", `${label}[${i}]`))
}

function assertRangeNumber(
  value: number | undefined,
  min: number,
  max: number,
  code: string,
  label: string,
  integer = false,
): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new HaccValidationError(
      code,
      `${label} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}.`,
    )
  }
}

function assertPositiveNumber(value: number | undefined, code: string, label: string): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value <= 0) {
    throw new HaccValidationError(code, `${label} must be a positive finite number.`)
  }
}

function assertCapAndAge(params: {
  min_mcap_usd?: number
  max_mcap_usd?: number
  min_age_minutes?: number
  max_age_minutes?: number
}): void {
  for (const name of ["min_mcap_usd", "max_mcap_usd"] as const) assertPositiveNumber(params[name], "INVALID_MCAP", name)
  for (const name of ["min_age_minutes", "max_age_minutes"] as const)
    assertRangeNumber(params[name], 0, Number.MAX_SAFE_INTEGER, "INVALID_AGE", name)
}

function normalizeExcludeFlags(
  value: HaccStreamExcludeFlag | readonly HaccStreamExcludeFlag[] | undefined,
): string[] | undefined {
  if (value === undefined) return undefined
  const rawList = Array.isArray(value) ? value : [value]
  const out: string[] = []
  for (const item of rawList) {
    for (const part of String(item)
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      if (!isHaccStreamExcludeFlag(part)) {
        throw new HaccValidationError(
          "INVALID_EXCLUDE_FLAGS",
          `exclude_flags must be one or more of: ${HACC_STREAM_EXCLUDE_FLAGS.join(", ")}.`,
        )
      }
      out.push(part)
    }
  }
  if (out.length === 0) {
    throw new HaccValidationError(
      "INVALID_EXCLUDE_FLAGS",
      `exclude_flags must be one or more of: ${HACC_STREAM_EXCLUDE_FLAGS.join(", ")}.`,
    )
  }
  return out
}

function assertStreamPatterns(value: HaccSignalPattern | readonly HaccSignalPattern[] | undefined): void {
  if (value === undefined) return
  const list = Array.isArray(value) ? value : [value]
  if (list.length === 0) {
    throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`)
  }
  for (const entry of list) {
    if (!isHaccSignalPattern(entry)) {
      throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`)
    }
  }
}

function assertId(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new HaccValidationError("INVALID_ID", `${label} must be a positive integer.`)
  }
  return value
}

function assertOneOf<T extends string>(value: T | undefined, allowed: readonly T[], code: string, label: string): void {
  if (value !== undefined && !allowed.includes(value)) {
    throw new HaccValidationError(code, `${label} must be one of: ${allowed.join(", ")}.`)
  }
}

function assertMoment(value: string | undefined, label: string): void {
  if (value === undefined) return
  if (!/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/.test(value) || Number.isNaN(Date.parse(value))) {
    throw new HaccValidationError("INVALID_AT", `${label} must be an ISO date or date-time.`)
  }
}

function assertIsoDay(value: string | undefined, label: string): void {
  if (value === undefined) return
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HaccValidationError("INVALID_DAY", `${label} must be YYYY-MM-DD.`)
  }
}

function assertPitAddress(value: unknown, label: string): string {
  const clean = assertNonEmptyString(value, "INVALID_ADDRESS", label)
  if (clean.length < HACC_PIT_ADDRESS_MIN || clean.length > HACC_PIT_ADDRESS_MAX) {
    throw new HaccValidationError(
      "INVALID_ADDRESS",
      `${label} must be ${HACC_PIT_ADDRESS_MIN} to ${HACC_PIT_ADDRESS_MAX} characters.`,
    )
  }
  return clean
}

function assertDatasetName(value: unknown): string {
  if (typeof value !== "string" || !DATASET_NAME.test(value)) {
    throw new HaccValidationError(
      "INVALID_DATASET",
      `dataset must be a dataset name such as ${HACC_DATASETS.join(", ")}.`,
    )
  }
  return value
}

function assertUtcDay(value: unknown, label = "day"): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new HaccValidationError("INVALID_DAY", `${label} must be a UTC day, YYYY-MM-DD.`)
  }
  const ms = Date.parse(`${value}T00:00:00.000Z`)
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new HaccValidationError("INVALID_DAY", `${label} must be a UTC day, YYYY-MM-DD.`)
  }
  return value
}

function assertRunnerChain(chain: unknown): void {
  if (chain !== undefined && !(HACC_RUNNER_CHAINS as readonly unknown[]).includes(chain)) {
    throw new HaccValidationError("INVALID_CHAIN", `runner scores are on ${HACC_RUNNER_CHAINS.join(", ")} only.`)
  }
}

/** A UTC hour as Candle Data names an hour file or an hour's census: `YYYY-MM-DDTHH`. */
function assertUtcHour(value: unknown, label = "hour"): string {
  const ms = typeof value === "string" && UTC_HOUR.test(value) ? Date.parse(`${value}:00:00.000Z`) : Number.NaN
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 13) !== value) {
    throw new HaccValidationError("INVALID_HOUR", `${label} must be a UTC hour, YYYY-MM-DDTHH.`)
  }
  return value as string
}

/** A `from`..`to` range of UTC days, at most `maxDays` long when both ends are given. */
function dayRange(
  params: { from?: string; to?: string },
  maxDays: number,
  what: string,
): { from: string | undefined; to: string | undefined } {
  const from = params.from !== undefined ? assertUtcDay(params.from, "from") : undefined
  const to = params.to !== undefined ? assertUtcDay(params.to, "to") : undefined
  if (from !== undefined && to !== undefined) {
    if (from > to) throw new HaccValidationError("INVALID_WINDOW", "from must not be after to.")
    if (Date.parse(to) - Date.parse(from) >= maxDays * 86_400_000) {
      throw new HaccValidationError("INVALID_WINDOW", `${what} is at most ${maxDays} days.`)
    }
  }
  return { from, to }
}

/** A runner read's chain and `from`..`to` window of UTC days, with the read's own filters after them. */
function runnerWindow(params: HaccRunnerWindowParams, extra: Record<string, string | undefined> = {}): string {
  assertRunnerChain(params.chain)
  return buildSearch({
    chain: params.chain,
    ...dayRange(params, HACC_RUNNER_MAX_DAYS, "a runner window"),
    ...extra,
  })
}

function assertFlowChain(chain: unknown): void {
  if (chain !== undefined && !(HACC_FLOW_CHAINS as readonly unknown[]).includes(chain)) {
    throw new HaccValidationError("INVALID_CHAIN", `flow is on ${HACC_FLOW_CHAINS.join(", ")} only.`)
  }
}

function assertFlowStart(params: HaccFlowCensusParams): string | undefined {
  if (params.start === undefined) return undefined
  if (params.period === "hour") return assertUtcHour(params.start, "start (period hour)")
  if (UTC_HOUR.test(params.start)) {
    throw new HaccValidationError(
      "INVALID_DAY",
      "start names an hour, which needs period hour; a day or a week starts at YYYY-MM-DD.",
    )
  }
  return assertUtcDay(params.start, "start")
}

const isDatasetFile = (f: unknown, period: "day" | "hour"): boolean =>
  isRecord(f) &&
  isHaccChain(f.chain) &&
  typeof f[period] === "string" &&
  (period === "day" || typeof f.reducer_version === "string") &&
  typeof f.schema_version === "string" &&
  typeof f.sha256 === "string" &&
  SHA256_HEX.test(f.sha256) &&
  Number.isSafeInteger(f.rows) &&
  Number.isSafeInteger(f.bytes) &&
  typeof f.url === "string"

/** The manifest as typed, or null when a file entry lacks what a download is checked against. */
function asManifest<P extends "day" | "hour">(
  body: HaccRecord,
  period: P,
): (P extends "hour" ? HaccDatasetHourManifest : HaccDatasetManifest) | null {
  if (!Array.isArray(body.datasets)) return null
  for (const d of body.datasets) {
    if (
      !isRecord(d) ||
      typeof d.dataset !== "string" ||
      !Array.isArray(d.files) ||
      !d.files.every((f) => isDatasetFile(f, period))
    ) {
      return null
    }
  }
  return body as unknown as P extends "hour" ? HaccDatasetHourManifest : HaccDatasetManifest
}

async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>))
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")
}

/** A body's bytes as they arrive; throws when the connection drops, stalls for `idleMs` or ends short of its length. */
async function* readBody(response: Response, idleMs: number, route: string): AsyncGenerator<Uint8Array> {
  const length = Number(response.headers.get("content-length") ?? Number.NaN)
  const reader = response.body?.getReader()
  let total = 0
  try {
    while (reader) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const stalled = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new HaccApiError(
                `Candle Data ${route} sent nothing for ${formatSeconds(idleMs)}.`,
                response.status,
                "DOWNLOAD_STALLED",
                undefined,
                route,
              ),
            ),
          idleMs,
        )
      })
      let next: Awaited<ReturnType<typeof reader.read>>
      try {
        next = await Promise.race([reader.read(), stalled])
      } catch (err) {
        if (err instanceof HaccApiError) throw err
        throw new HaccApiError(
          `Candle Data ${route} was cut off after ${total} bytes${err instanceof Error && err.message ? `: ${err.message}` : ""}.`,
          response.status,
          "DOWNLOAD_INTERRUPTED",
          undefined,
          route,
        )
      } finally {
        clearTimeout(timer)
      }
      if (next.done) break
      total += next.value.byteLength
      yield next.value
    }
  } finally {
    await reader?.cancel().catch(() => {})
  }
  if (Number.isSafeInteger(length) && length !== total) {
    throw new HaccApiError(
      `Candle Data ${route} was cut off at ${total} of ${length} bytes.`,
      response.status,
      "DOWNLOAD_INTERRUPTED",
      undefined,
      route,
    )
  }
}

async function readWhole(body: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of body) {
    chunks.push(chunk)
    total += chunk.byteLength
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const chunk of chunks) {
    out.set(chunk, at)
    at += chunk.byteLength
  }
  return out
}

const REDIRECTS = new Set([301, 302, 303, 307, 308])

function buildSearch(entries: Record<string, string | number | boolean | readonly string[] | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      if (value.length > 0) search.set(key, value.join(","))
    } else {
      search.set(key, String(value))
    }
  }
  return search.size ? `?${search}` : ""
}

type HttpMethod = "GET" | "POST" | "DELETE"

function routeOf(method: HttpMethod, path: string): string {
  const q = path.indexOf("?")
  return `${method} ${q === -1 ? path : path.slice(0, q)}`
}

function formatSeconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(3))} s`
}

function tryDecodeBase64Json(raw: string | null): HaccRecord | null {
  if (!raw || raw.trim().length === 0) return null
  const trimmed = raw.trim()
  // Allow raw JSON header or base64-encoded JSON header.
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  try {
    const decoded =
      typeof Buffer !== "undefined"
        ? Buffer.from(trimmed, "base64").toString("utf8")
        : atob(trimmed.replace(/-/g, "+").replace(/_/g, "/"))
    const parsed: unknown = JSON.parse(decoded)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function collectHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

async function parseX402Offer(response: Response, url: string, method: string): Promise<X402Offer> {
  const headers = collectHeaders(response.headers)
  const paymentRequiredHeader =
    headers["payment-required"] ?? headers["x-payment-required"] ?? headers["x-402-offer"] ?? null
  const rawText = await response.text().catch(() => "")
  let body: unknown
  if (rawText.length > 0) {
    try {
      body = JSON.parse(rawText)
    } catch {
      body = rawText
    }
  }
  const offer = tryDecodeBase64Json(paymentRequiredHeader) ?? (isRecord(body) ? body : null)
  return {
    status: 402,
    url,
    method,
    paymentRequiredHeader,
    offer,
    body,
    headers,
  }
}

function paymentErrorFromOffer(offer: X402Offer): PaymentRequiredError {
  const body = isRecord(offer.body) ? offer.body : null
  const code = body && typeof body.code === "string" ? body.code : "PAYMENT_REQUIRED"
  const message =
    body && typeof body.error === "string"
      ? body.error
      : body && typeof body.message === "string"
        ? body.message
        : "Payment required (HTTP 402). Supply onPaymentRequired to pay via x402."
  return new PaymentRequiredError(message, offer, code)
}

function extractEventId(event: HaccSignalStreamEvent): string | undefined {
  if (event.id !== undefined && event.id !== "") return event.id
  if (event.type === "signal") {
    const id = event.signal.id
    if (typeof id === "string" || typeof id === "number") return String(id)
  }
  if (event.type === "snapshot" && event.signals.length > 0) {
    const last = event.signals[event.signals.length - 1]
    const id = last?.id
    if (typeof id === "string" || typeof id === "number") return String(id)
  }
  if (event.type === "gap" && event.to_id !== undefined) {
    return String(event.to_id)
  }
  return undefined
}

/** Signal ids a reconnecting stream remembers, to drop a replayed one; far above the server's 1,000-row replay. */
const STREAM_SEEN_IDS = 20_000
const STREAM_BACKOFF_MAX_MS = 30_000
/** A connection open this long was healthy: the reconnect after it starts a new run of attempts. */
const STREAM_HEALTHY_MS = 60_000

/** The last `cap` ids, in arrival order. */
class RecentIds {
  private readonly ids = new Set<string>()
  constructor(private readonly cap: number) {}
  has(id: string): boolean {
    return this.ids.has(id)
  }
  add(id: string): void {
    if (this.ids.has(id)) return
    this.ids.add(id)
    if (this.ids.size > this.cap) this.ids.delete(this.ids.values().next().value as string)
  }
}

function signalIdOf(signal: HaccRecord): string | undefined {
  return typeof signal.id === "number" || typeof signal.id === "string" ? String(signal.id) : undefined
}

/** The event without signals already yielded, recording the new ones; null when nothing new is left. */
function unseen(event: HaccSignalStreamEvent, seen: RecentIds): HaccSignalStreamEvent | null {
  if (event.type === "signal") {
    const id = signalIdOf(event.signal) ?? event.id
    if (id === undefined) return event
    if (seen.has(id)) return null
    seen.add(id)
    return event
  }
  if (event.type === "snapshot") {
    const fresh = event.signals.filter((s) => {
      const id = signalIdOf(s)
      return id === undefined || !seen.has(id)
    })
    for (const s of fresh) {
      const id = signalIdOf(s)
      if (id !== undefined) seen.add(id)
    }
    if (fresh.length === event.signals.length) return event
    return fresh.length ? { ...event, signals: fresh } : null
  }
  return event
}

/** A failure a reconnect can outlast: the network, a timeout, a dropped socket, 429 or 5xx. */
function retryableStreamError(err: unknown): boolean {
  if (err instanceof HaccValidationError || err instanceof PaymentRequiredError) return false
  if (err instanceof HaccApiError) {
    if (err.status === 429 || err.status >= 500) return true
    return err.status === 0 && ["NETWORK_ERROR", "TIMEOUT", "WEBSOCKET_ERROR"].includes(err.code)
  }
  return true
}

/** Parses one SSE or WS payload into a typed `HaccSignalStreamEvent`. */
export function parseSignalStreamPayload(
  eventName: string | undefined,
  rawData: string,
  eventId?: string,
): HaccSignalStreamEvent | null {
  const trimmed = rawData.trim()
  if (trimmed.length === 0 && (!eventName || eventName === "message")) return null
  let parsed: unknown
  if (trimmed.length > 0) {
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      parsed = trimmed
    }
  }
  const kind = (
    eventName && eventName !== "message"
      ? eventName
      : isRecord(parsed) && typeof parsed.type === "string"
        ? parsed.type
        : isRecord(parsed) && typeof parsed.event === "string"
          ? parsed.event
          : undefined
  )?.toLowerCase()

  if (kind === "ping" || kind === "heartbeat") {
    return { type: kind, ...(eventId ? { id: eventId } : {}), ...(parsed !== undefined ? { raw: parsed } : {}) }
  }
  if (kind === "gap") {
    const rec = isRecord(parsed) ? parsed : { detail: parsed }
    return {
      type: "gap",
      ...(eventId ? { id: eventId } : {}),
      ...(typeof rec.from_id === "string" || typeof rec.from_id === "number" ? { from_id: rec.from_id } : {}),
      ...(typeof rec.to_id === "string" || typeof rec.to_id === "number" ? { to_id: rec.to_id } : {}),
      ...(typeof rec.dropped === "number" ? { dropped: rec.dropped } : {}),
      ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
      raw: rec,
    }
  }
  if (kind === "score") {
    const rec = isRecord(parsed) ? parsed : {}
    const score = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null)
    return {
      type: "score",
      ...(eventId ? { id: eventId } : {}),
      ...(typeof rec.signal_id === "string" || typeof rec.signal_id === "number" ? { signal_id: rec.signal_id } : {}),
      score_1h: score(rec.score_1h),
      score_24h: score(rec.score_24h),
      raw: rec,
    }
  }
  if (kind === "error") {
    const message =
      isRecord(parsed) && typeof parsed.error === "string"
        ? parsed.error
        : isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed === "string" && parsed.length > 0
            ? parsed
            : "Signal stream error."
    return { type: "error", ...(eventId ? { id: eventId } : {}), message, raw: parsed }
  }
  if (kind === "snapshot" || (isRecord(parsed) && Array.isArray(parsed.signals))) {
    const signals = isRecord(parsed) && Array.isArray(parsed.signals) ? parsed.signals.filter(isRecord) : []
    return { type: "snapshot", ...(eventId ? { id: eventId } : {}), signals }
  }
  if (isRecord(parsed)) {
    const signal = isRecord(parsed.signal) ? parsed.signal : parsed
    const id =
      eventId ??
      (typeof signal.id === "string" || typeof signal.id === "number"
        ? String(signal.id)
        : typeof parsed.id === "string" || typeof parsed.id === "number"
          ? String(parsed.id)
          : undefined)
    return { type: "signal", ...(id ? { id } : {}), signal }
  }
  return {
    type: "error",
    ...(eventId ? { id: eventId } : {}),
    message: "Unparseable signal stream frame.",
    raw: parsed,
  }
}

/** Incremental SSE frame parser over a ReadableStream<Uint8Array>. */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<HaccSignalStreamEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let eventName: string | undefined
  let eventId: string | undefined
  let dataLines: string[] = []

  const flush = (): HaccSignalStreamEvent | null => {
    if (dataLines.length === 0 && eventName === undefined && eventId === undefined) return null
    const data = dataLines.join("\n")
    const name = eventName
    const id = eventId
    eventName = undefined
    eventId = undefined
    dataLines = []
    return parseSignalStreamPayload(name, data, id)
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
          const ev = flush()
          if (ev) yield ev
          continue
        }
        if (line.startsWith(":")) continue
        const colon = line.indexOf(":")
        const field = colon === -1 ? line : line.slice(0, colon)
        let val = colon === -1 ? "" : line.slice(colon + 1)
        if (val.startsWith(" ")) val = val.slice(1)
        if (field === "event") eventName = val
        else if (field === "id" && !val.includes("\0")) eventId = val
        else if (field === "data") dataLines.push(val)
      }
    }
    buffer += decoder.decode()
    if (buffer.length > 0) {
      const colon = buffer.indexOf(":")
      if (!buffer.startsWith(":")) {
        const field = colon === -1 ? buffer : buffer.slice(0, colon)
        let val = colon === -1 ? "" : buffer.slice(colon + 1)
        if (val.startsWith(" ")) val = val.slice(1)
        if (field === "event") eventName = val
        else if (field === "id" && !val.includes("\0")) eventId = val
        else if (field === "data") dataLines.push(val)
      }
    }
    const trailing = flush()
    if (trailing) yield trailing
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Incremental NDJSON line parser over a ReadableStream<Uint8Array>. */
export async function* parseNdjsonStream(body: ReadableStream<Uint8Array>): AsyncIterable<HaccRecord> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          throw new HaccApiError("Malformed NDJSON row in alpha export.", 200, "BAD_RESPONSE", trimmed)
        }
        if (!isRecord(parsed)) {
          throw new HaccApiError("Expected JSON object row in alpha export.", 200, "BAD_RESPONSE", parsed)
        }
        yield parsed
      }
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail.length > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(tail)
      } catch {
        throw new HaccApiError("Malformed NDJSON row in alpha export.", 200, "BAD_RESPONSE", tail)
      }
      if (!isRecord(parsed)) {
        throw new HaccApiError("Expected JSON object row in alpha export.", 200, "BAD_RESPONSE", parsed)
      }
      yield parsed
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** A slice's member side, exactly one of a wallet list (1 to the cap, each up to 64 characters) or a predicate. */
function sliceMembers(input: { wallets?: readonly string[]; where?: unknown }): {
  wallets?: string[]
  where?: unknown
} {
  if ((input.wallets !== undefined) === (input.where !== undefined)) {
    throw new HaccValidationError("INVALID_SLICE", "A slice takes exactly one of wallets or where.")
  }
  if (input.wallets === undefined) return { where: input.where }
  const wallets = input.wallets
  if (!Array.isArray(wallets) || wallets.length === 0 || wallets.length > HACC_SLICE_WALLET_CAP) {
    throw new HaccValidationError("INVALID_WALLETS", `wallets must hold 1 to ${HACC_SLICE_WALLET_CAP} addresses.`)
  }
  return {
    wallets: wallets.map((w, i) => {
      const address = assertNonEmptyString(w, "INVALID_WALLETS", `wallets[${i}]`)
      if (address.length > 64) throw new HaccValidationError("INVALID_WALLETS", `wallets[${i}] is longer than 64.`)
      return address
    }),
  }
}

function ledgerWalletIds(ids: readonly number[] | undefined): string[] | undefined {
  if (ids === undefined) return undefined
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > HACC_LEDGER_EXPORT_WALLETS_MAX) {
    throw new HaccValidationError(
      "INVALID_WALLET_IDS",
      `wallet_ids must hold 1 to ${HACC_LEDGER_EXPORT_WALLETS_MAX} wallet ids.`,
    )
  }
  return ids.map((id, i) => String(assertId(id, `wallet_ids[${i}]`)))
}

/** A Solana address of 32 to 44 characters or a 0x Hood address, as Candle Data's ledger export reads them. */
const LEDGER_ADDRESS = /^(?:[1-9A-HJ-NP-Za-km-z]{32,44}|0x[0-9a-fA-F]{40})$/

function ledgerAddresses(addresses: readonly string[] | undefined): string[] | undefined {
  if (addresses === undefined) return undefined
  if (!Array.isArray(addresses) || addresses.length === 0 || addresses.length > HACC_LEDGER_EXPORT_WALLETS_MAX) {
    throw new HaccValidationError(
      "INVALID_ADDRESSES",
      `addresses must hold 1 to ${HACC_LEDGER_EXPORT_WALLETS_MAX} wallet addresses.`,
    )
  }
  return addresses.map((raw, i) => {
    const address = typeof raw === "string" ? raw.trim() : ""
    if (!LEDGER_ADDRESS.test(address)) {
      throw new HaccValidationError("INVALID_ADDRESSES", `addresses[${i}] is not a Solana or 0x wallet address.`)
    }
    return address
  })
}

export function createHaccClient(options: HaccClientOptions): HaccClient {
  const base = new URL(options.apiUrl ?? CANDLE_DATA_DEFAULT_URL)
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new HaccValidationError(
      "HACC_URL_INVALID",
      "Candle Data needs an HTTPS URL without credentials, query or fragment.",
    )
  }
  const root = base.toString().replace(/\/+$/, "")
  const wsRoot = root.replace(/^https:/, "wss:")
  const doFetch = options.fetch ?? globalThis.fetch
  const callMs = options.callTimeoutMs ?? HACC_CALL_TIMEOUT_MS
  const authMode = options.authHeader ?? "bearer"
  if (options.pay !== undefined && options.pay !== HACC_PAY_X402) {
    throw new HaccValidationError("INVALID_PAY", `pay takes only "${HACC_PAY_X402}".`)
  }
  const payHeaders: Record<string, string> = options.pay === HACC_PAY_X402 ? { [HACC_PAY_HEADER]: HACC_PAY_X402 } : {}

  function authHeaders(): Record<string, string> {
    return authMode === "x-api-key" ? { "x-api-key": options.apiKey } : { authorization: `Bearer ${options.apiKey}` }
  }

  async function fetchWithX402(
    method: HttpMethod,
    path: string,
    opts: {
      accept: string
      body?: unknown
      extraHeaders?: Record<string, string>
      timeoutMs?: number
      signal?: AbortSignal
      /** "manual" hands a redirect back to the caller; Candle Data's routes never redirect otherwise. */
      redirect?: "manual"
    },
  ): Promise<Response> {
    const url = `${root}${path}`
    const executeOnce = async (paymentHeader?: string): Promise<Response> => {
      const controller = new AbortController()
      let timedOut = false
      const onExternalAbort = () => controller.abort()
      if (opts.signal) {
        if (opts.signal.aborted) controller.abort()
        else opts.signal.addEventListener("abort", onExternalAbort, { once: true })
      }
      const timer =
        opts.timeoutMs !== undefined && opts.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true
              controller.abort()
            }, opts.timeoutMs)
          : undefined
      try {
        return await doFetch(url, {
          method,
          redirect: opts.redirect ?? "error",
          signal: controller.signal,
          headers: {
            ...authHeaders(),
            accept: opts.accept,
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(opts.extraHeaders ?? {}),
            ...payHeaders,
            ...(paymentHeader !== undefined ? { "X-PAYMENT": paymentHeader } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        })
      } catch (err) {
        const route = routeOf(method, path)
        if (timedOut) {
          throw new HaccApiError(
            `Candle Data ${route} timed out after ${formatSeconds(opts.timeoutMs ?? 0)}.`,
            0,
            "TIMEOUT",
            undefined,
            route,
          )
        }
        if (opts.signal?.aborted)
          throw new HaccApiError(`Candle Data ${route} was aborted.`, 0, "ABORTED", undefined, route)
        throw new HaccApiError(
          err instanceof Error && err.message
            ? `Could not reach Candle Data for ${route}: ${err.message}`
            : `Could not reach Candle Data for ${route}.`,
          0,
          "NETWORK_ERROR",
          undefined,
          route,
        )
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (opts.signal) opts.signal.removeEventListener("abort", onExternalAbort)
      }
    }

    let response = await executeOnce()
    if (response.status === 402) {
      const offer = await parseX402Offer(response, url, method)
      if (!options.onPaymentRequired) {
        throw paymentErrorFromOffer(offer)
      }
      const payment = await options.onPaymentRequired(offer)
      if (!payment || payment.trim().length === 0) {
        throw paymentErrorFromOffer(offer)
      }
      response = await executeOnce(payment.trim())
      if (response.status === 402) {
        const secondOffer = await parseX402Offer(response, url, method)
        throw paymentErrorFromOffer(secondOffer)
      }
    }
    return response
  }

  /** A short-lived download URL Candle Data redirected to: fetched with no key, since it carries its own grant. */
  async function fetchPresigned(url: string, accept: string, route: string): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), callMs)
    try {
      return await doFetch(url, { method: "GET", redirect: "error", signal: controller.signal, headers: { accept } })
    } catch (err) {
      throw new HaccApiError(
        controller.signal.aborted
          ? `The download Candle Data ${route} redirected to timed out after ${formatSeconds(callMs)}.`
          : `Could not reach the download Candle Data ${route} redirected to${err instanceof Error && err.message ? `: ${err.message}` : "."}`,
        0,
        controller.signal.aborted ? "TIMEOUT" : "NETWORK_ERROR",
        undefined,
        route,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  async function callJson(method: HttpMethod, path: string, body?: unknown): Promise<HaccRecord> {
    const route = routeOf(method, path)
    const response = await fetchWithX402(method, path, {
      accept: "application/json",
      body,
      timeoutMs: callMs,
    })
    const received: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
      const message =
        isRecord(received) && typeof received.error === "string"
          ? received.error
          : isRecord(received) && typeof received.message === "string"
            ? received.message
            : `Candle Data ${route} failed (${response.status}).`
      throw new HaccApiError(message, response.status, code, received, route)
    }
    if (!isRecord(received)) {
      throw new HaccApiError(
        `Candle Data ${route} returned an unreadable JSON response.`,
        response.status,
        "BAD_RESPONSE",
        received,
        route,
      )
    }
    return received
  }

  async function callNoContent(method: HttpMethod, path: string): Promise<void> {
    const route = routeOf(method, path)
    const response = await fetchWithX402(method, path, {
      accept: "application/json",
      timeoutMs: callMs,
    })
    if (response.status === 204) return
    const received: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
      const message =
        isRecord(received) && typeof received.error === "string"
          ? received.error
          : isRecord(received) && typeof received.message === "string"
            ? received.message
            : `Candle Data ${route} failed (${response.status}).`
      throw new HaccApiError(message, response.status, code, received, route)
    }
  }

  async function datasetManifest<P extends "day" | "hour">(search: string, period: P) {
    const body = await callJson("GET", `/v1/datasets${search}`)
    const manifest = asManifest(body, period)
    if (!manifest) {
      throw new HaccApiError(
        "Candle Data GET /v1/datasets returned a manifest without datasets and their files.",
        200,
        "BAD_RESPONSE",
        body,
        "GET /v1/datasets",
      )
    }
    return manifest
  }

  /** One dataset file's response, past any redirect and refusal, with its body still to read. */
  async function openDatasetFile(
    params: HaccDatasetFileParams,
  ): Promise<{ file: HaccDatasetStream; route: string; status: number }> {
    const dataset = assertDatasetName(params.dataset)
    assertChain(params.chain)
    if (params.hour !== undefined && params.day !== undefined) {
      throw new HaccValidationError("INVALID_DAY", "name a file by its day or its hour, not both.")
    }
    const hour = params.hour === undefined ? undefined : assertUtcHour(params.hour)
    const day = hour === undefined ? assertUtcDay(params.day) : hour.slice(0, 10)
    if (params.schema_version !== undefined && !/^[\w.-]{1,64}$/.test(params.schema_version)) {
      throw new HaccValidationError("INVALID_SCHEMA_VERSION", "schema_version must be 1 to 64 characters.")
    }
    const path = `/v1/datasets/${dataset}/${params.chain}/${hour ?? day}${buildSearch({
      schema_version: params.schema_version,
    })}`
    const route = routeOf("GET", path)
    const accept = "application/vnd.apache.parquet, application/octet-stream, application/json"
    let response = await fetchWithX402("GET", path, { accept, timeoutMs: callMs, redirect: "manual" })
    const headers = response.headers
    if (REDIRECTS.has(response.status)) {
      const location = headers.get("location")
      const target = location ? new URL(location, `${root}${path}`) : null
      if (target?.protocol !== "https:") {
        throw new HaccApiError(
          `Candle Data ${route} redirected to a download that is not https.`,
          response.status,
          "BAD_REDIRECT",
          undefined,
          route,
        )
      }
      response = await fetchPresigned(target.toString(), accept, route)
    }
    if (!response.ok) {
      const received: unknown = await response.json().catch(() => undefined)
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
      const message =
        isRecord(received) && typeof received.error === "string"
          ? received.error
          : `Candle Data ${route} failed (${response.status}).`
      throw new HaccApiError(message, response.status, code, received, route)
    }
    const whole = (value: string | null) => {
      const n = Number(value ?? Number.NaN)
      return Number.isSafeInteger(n) ? n : null
    }
    const reducer = headers.get("x-dataset-reducer-version")
    return {
      route,
      status: response.status,
      file: {
        dataset,
        chain: params.chain,
        day,
        ...(hour !== undefined ? { hour } : {}),
        schema_version: headers.get("x-dataset-schema-version") ?? params.schema_version ?? null,
        ...(reducer !== null ? { reducer_version: reducer } : {}),
        rows: whole(headers.get("x-dataset-rows")),
        sha256: headers.get("x-dataset-sha256")?.toLowerCase() ?? null,
        bytes: whole(response.headers.get("content-length")),
        body: readBody(response, callMs, route),
      },
    }
  }

  function streamQuery(opts: HaccSignalsStreamOptions, cursor: string | number | undefined): string {
    const query: Record<string, string | number | boolean | readonly string[] | undefined> = {}
    for (const name of HACC_SIGNALS_STREAM_FILTERS) {
      query[name] = name === "after_id" ? cursor : (opts[name] as string | number | readonly string[] | undefined)
    }
    return buildSearch(query)
  }

  /** One WebSocket connection's events; ends when the socket closes and throws its error. */
  async function* wsConnection(
    opts: HaccSignalsStreamOptions,
    cursor: string | number | undefined,
  ): AsyncIterable<HaccSignalStreamEvent> {
    const factory =
      opts.webSocket ??
      options.webSocket ??
      ((url: string, headers: Record<string, string>) => {
        const WsCtor = globalThis.WebSocket as unknown as new (
          url: string,
          init?: { headers?: Record<string, string> },
        ) => HaccWebSocketLike
        if (typeof WsCtor !== "function") {
          throw new HaccApiError("WebSocket is not available in this runtime.", 0, "WEBSOCKET_UNAVAILABLE")
        }
        return new WsCtor(url, { headers })
      })
    const path = opts.me ? "/v1/me/signals/stream" : "/v1/signals/stream"
    const ws = factory(`${wsRoot}${path}${streamQuery(opts, cursor)}`, authHeaders())

    const queue: Array<HaccSignalStreamEvent | { __done: true; error?: Error }> = []
    let wake: (() => void) | null = null
    const push = (item: HaccSignalStreamEvent | { __done: true; error?: Error }) => {
      queue.push(item)
      const fn = wake
      wake = null
      fn?.()
    }
    const onMessage = (rawEvent: unknown) => {
      const data = isRecord(rawEvent) && "data" in rawEvent ? rawEvent.data : rawEvent
      const text =
        typeof data === "string"
          ? data
          : data instanceof Uint8Array
            ? new TextDecoder().decode(data)
            : String(data ?? "")
      const parsed = parseSignalStreamPayload(undefined, text)
      if (parsed) push(parsed)
    }
    const onError = (err: unknown) => {
      const message =
        isRecord(err) && typeof err.message === "string" ? err.message : "Signal WebSocket connection error."
      push({ __done: true, error: new HaccApiError(message, 0, "WEBSOCKET_ERROR") })
    }
    const onClose = () => push({ __done: true })
    const onAbort = () => {
      ws.close(1000, "aborted")
      push({ __done: true })
    }
    ws.addEventListener("message", onMessage)
    ws.addEventListener("error", onError)
    ws.addEventListener("close", onClose)
    opts.signal?.addEventListener("abort", onAbort, { once: true })
    try {
      while (true) {
        if (queue.length === 0) {
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        }
        const next = queue.shift()
        if (!next) continue
        if ("__done" in next) {
          if (next.error) throw next.error
          return
        }
        yield next
      }
    } finally {
      opts.signal?.removeEventListener("abort", onAbort)
      ws.removeEventListener?.("message", onMessage)
      ws.removeEventListener?.("error", onError)
      ws.removeEventListener?.("close", onClose)
      ws.close(1000, "done")
    }
  }

  /** One SSE connection's events; ends when the server ends the body. */
  async function* sseConnection(
    opts: HaccSignalsStreamOptions,
    cursor: string | number | undefined,
  ): AsyncIterable<HaccSignalStreamEvent> {
    const path = opts.me ? "/v1/me/signals/events" : "/v1/signals/events"
    const response = await fetchWithX402("GET", `${path}${streamQuery(opts, cursor)}`, {
      accept: "text/event-stream",
      extraHeaders: cursor !== undefined ? { "last-event-id": String(cursor) } : undefined,
      signal: opts.signal,
    })
    if (!response.ok) {
      const received: unknown = await response.json().catch(() => undefined)
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
      const message =
        isRecord(received) && typeof received.error === "string"
          ? received.error
          : `Candle Data GET ${path} failed (${response.status}).`
      throw new HaccApiError(message, response.status, code, received, `GET ${path}`)
    }
    if (!response.body) {
      throw new HaccApiError("Signal stream response had no body.", response.status, "BAD_RESPONSE")
    }
    yield* parseSseStream(response.body, opts.signal)
  }

  /**
   * Opens connections until the caller stops: with `reconnect`, each ended or failed connection is
   * reopened after the last event id yielded, and a signal id yielded once is dropped after that.
   */
  async function* streamResumable(
    opts: HaccSignalsStreamOptions,
    connect: (cursor: string | number | undefined) => AsyncIterable<HaccSignalStreamEvent>,
  ): AsyncIterable<HaccSignalStreamEvent> {
    const maxEvents = opts.maxEvents
    const maxReconnects = opts.reconnect ? (opts.maxReconnects ?? HACC_STREAM_MAX_RECONNECTS) : 0
    const seen = opts.reconnect ? new RecentIds(STREAM_SEEN_IDS) : undefined
    const now = options.now ?? Date.now
    let emitted = 0
    let attempt = 0
    let cursor: string | number | undefined = opts.after_id

    while (true) {
      if (opts.signal?.aborted) return
      if (maxEvents !== undefined && emitted >= maxEvents) return
      let failure: Error | undefined
      const openedAt = now()
      try {
        for await (const raw of connect(cursor)) {
          const ev = seen ? unseen(raw, seen) : raw
          if (!ev) continue
          const nextId = extractEventId(ev)
          if (nextId !== undefined) cursor = nextId
          attempt = 0
          if (ev.type === "gap") opts.onGap?.(ev)
          yield ev
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) return
        }
      } catch (err) {
        if (opts.signal?.aborted) return
        if (!opts.reconnect || !retryableStreamError(err)) throw err
        failure = err instanceof Error ? err : new Error(String(err))
      }
      if (opts.signal?.aborted) return
      if (now() - openedAt >= STREAM_HEALTHY_MS) attempt = 0
      if (attempt >= maxReconnects) {
        if (failure) throw failure
        return
      }
      attempt++
      const delayMs = attempt === 1 && !failure ? 0 : Math.min(STREAM_BACKOFF_MAX_MS, 1_000 * 2 ** (attempt - 1))
      opts.onReconnect?.({
        attempt,
        ...(cursor !== undefined ? { after_id: cursor } : {}),
        delay_ms: delayMs,
        ...(failure ? { error: failure } : {}),
      })
      if (delayMs > 0) await sleep(delayMs, opts.signal)
    }
  }

  async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (options.sleep) return options.sleep(ms)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms)
      function done() {
        clearTimeout(timer)
        signal?.removeEventListener("abort", done)
        resolve()
      }
      signal?.addEventListener("abort", done, { once: true })
    })
  }

  function streamFor(opts: HaccSignalsStreamOptions): AsyncIterable<HaccSignalStreamEvent> {
    if (opts.chain !== undefined) assertChain(opts.chain)
    assertStreamPatterns(opts.pattern)
    const excludeFlags = normalizeExcludeFlags(opts.exclude_flags)
    assertRangeNumber(opts.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
    assertRangeNumber(opts.maxEvents, 1, Number.MAX_SAFE_INTEGER, "INVALID_MAX_EVENTS", "maxEvents", true)
    assertOneOf(opts.quality, HACC_SIGNAL_QUALITIES, "INVALID_QUALITY", "quality")
    assertCapAndAge(opts)
    if (
      opts.maxReconnects !== undefined &&
      opts.maxReconnects !== Number.POSITIVE_INFINITY &&
      !(Number.isSafeInteger(opts.maxReconnects) && opts.maxReconnects >= 0)
    ) {
      throw new HaccValidationError("INVALID_MAX_RECONNECTS", "maxReconnects must be a whole number or Infinity.")
    }
    const normalizedOpts: HaccSignalsStreamOptions =
      excludeFlags !== undefined ? { ...opts, exclude_flags: excludeFlags as readonly HaccStreamExcludeFlag[] } : opts
    return streamResumable(normalizedOpts, (cursor) =>
      normalizedOpts.transport === "ws" ? wsConnection(normalizedOpts, cursor) : sseConnection(normalizedOpts, cursor),
    )
  }

  return {
    signals: {
      list(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`,
          )
        }
        const excludeFlags = normalizeExcludeFlags(params.exclude_flags)
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        assertOneOf(params.quality, HACC_SIGNAL_QUALITIES, "INVALID_QUALITY", "quality")
        assertOneOf(params.order, HACC_SIGNAL_ORDERS, "INVALID_ORDER", "order")
        assertOneOf(params.age, HACC_SIGNAL_AGES, "INVALID_AGE", "age")
        assertOneOf(params.collapse, HACC_SIGNAL_COLLAPSES, "INVALID_COLLAPSE", "collapse")
        assertCapAndAge(params)
        assertRangeNumber(params.slice, 1, Number.MAX_SAFE_INTEGER, "INVALID_SLICE", "slice", true)
        if (params.collapse !== undefined && (params.group_by !== undefined || params.after_id !== undefined)) {
          throw new HaccValidationError("INVALID_COLLAPSE", "collapse cannot be combined with group_by or after_id.")
        }
        const query: Record<string, string | number | boolean | readonly string[] | undefined> = {}
        for (const name of HACC_SIGNALS_LIST_PARAMS) {
          query[name] =
            name === "exclude_flags"
              ? excludeFlags
              : name === "with_scores"
                ? params.with_scores || undefined
                : (params[name] as string | number | boolean | readonly string[] | undefined)
        }
        return callJson("GET", `/v1/signals${buildSearch(query)}`) as Promise<HaccSignalsListResponse>
      },

      risk(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.pattern !== undefined && !isHaccRiskPattern(params.pattern)) {
          throw new HaccValidationError("INVALID_PATTERN", `pattern must be one of: ${HACC_RISK_PATTERNS.join(", ")}.`)
        }
        if (params.severity !== undefined && !isHaccRiskSeverity(params.severity)) {
          throw new HaccValidationError(
            "INVALID_SEVERITY",
            `severity must be one of: ${HACC_RISK_SEVERITIES.join(", ")}.`,
          )
        }
        const excludeFlags = normalizeExcludeFlags(params.exclude_flags)
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/signals/risk${buildSearch({
            chain: params.chain,
            pattern: params.pattern,
            asset: params.asset,
            severity: params.severity,
            exclude_flags: excludeFlags,
            since: params.since,
            until: params.until,
            after: params.after,
            after_id: params.after_id,
            order: params.order,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },

      scores(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`,
          )
        }
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
        assertRangeNumber(params.signal_id, 1, Number.MAX_SAFE_INTEGER, "INVALID_SIGNAL_ID", "signal_id", true)
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/signals/scores${buildSearch({
            since: params.since,
            until: params.until,
            chain: params.chain,
            pattern: params.pattern,
            min_score_1h: params.min_score_1h,
            model_version: params.model_version,
            signal_id: params.signal_id,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },

      tradeSignals(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.status !== undefined && !isHaccTradeSignalStatus(params.status)) {
          throw new HaccValidationError(
            "INVALID_STATUS",
            `status must be one of: ${HACC_TRADE_SIGNAL_STATUSES.join(", ")}.`,
          )
        }
        if (params.side !== undefined && !isHaccTradeSignalSide(params.side)) {
          throw new HaccValidationError("INVALID_SIDE", `side must be one of: ${HACC_TRADE_SIGNAL_SIDES.join(", ")}.`)
        }
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/trade-signals${buildSearch({
            status: params.status,
            side: params.side,
            source_agent: params.source_agent,
            chain: params.chain,
            asset_address: params.asset_address,
            since: params.since,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },

      catalog(params = {}) {
        if (params.pattern !== undefined && !isHaccCatalogPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_CATALOG_PATTERNS.join(", ")}.`,
          )
        }
        return callJson(
          "GET",
          `/v1/signals/catalog${buildSearch({ pattern: params.pattern })}`,
        ) as Promise<HaccSignalCatalogResponse>
      },

      stream(opts = {}) {
        return streamFor(opts)
      },

      health() {
        return callJson("GET", "/v1/signals/health")
      },

      scorecard(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        assertOneOf(params.horizon, HACC_SCORECARD_HORIZONS, "INVALID_HORIZON", "horizon")
        assertOneOf(params.entry, HACC_SCORECARD_ENTRIES, "INVALID_ENTRY", "entry")
        assertOneOf(params.status, HACC_SCORECARD_STATUSES, "INVALID_STATUS", "status")
        assertOneOf(params.measure, HACC_SCORECARD_MEASURES, "INVALID_MEASURE", "measure")
        assertOneOf(params.veto, HACC_SCORECARD_VETOES, "INVALID_VETO", "veto")
        assertRangeNumber(params.rule_id, 1, Number.MAX_SAFE_INTEGER, "INVALID_RULE", "rule_id", true)
        assertRangeNumber(params.limit, 1, HACC_SCORECARD_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/signals/scorecard${buildSearch({
            pattern: params.pattern,
            rule_id: params.rule_id,
            wallet_group: params.wallet_group,
            age_band: params.age_band,
            mcap_band: params.mcap_band,
            chain: params.chain,
            horizon: params.horizon,
            entry: params.entry,
            status: params.status,
            measure: params.measure,
            veto: params.veto,
            limit: params.limit,
            offset: params.offset,
          })}`,
        ) as Promise<HaccScorecardResponse>
      },
    },

    slices: {
      count(input) {
        assertChain(input?.chain)
        if (
          input.at !== undefined &&
          (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(input.at) ||
            Number.isNaN(Date.parse(input.at)))
        ) {
          throw new HaccValidationError(
            "INVALID_AT",
            "at must be an ISO date-time with a zone, e.g. 2026-12-01T00:00:00Z.",
          )
        }
        const body = sliceMembers(input)
        return callJson("POST", "/v1/slices/count", {
          chain: input.chain,
          ...body,
          ...(input.at !== undefined ? { at: input.at } : {}),
        }) as Promise<HaccSliceCount>
      },

      create(input) {
        const name = assertNonEmptyString(input?.name, "INVALID_NAME", "name")
        if (name.length > HACC_NAME_MAX) {
          throw new HaccValidationError("INVALID_NAME", `name must be at most ${HACC_NAME_MAX} characters.`)
        }
        assertChain(input.chain)
        return callJson("POST", "/v1/slices", { name, chain: input.chain, ...sliceMembers(input) })
      },

      list() {
        return callJson("GET", "/v1/slices")
      },

      get(id, opts = {}) {
        const sliceId = assertId(id, "id")
        return callJson("GET", `/v1/slices/${sliceId}${buildSearch({ at: opts.at })}`)
      },

      delete(id) {
        const sliceId = assertId(id, "id")
        return callJson("DELETE", `/v1/slices/${sliceId}`)
      },

      coverage(id, opts = {}) {
        const sliceId = assertId(id, "id")
        return callJson("GET", `/v1/slices/${sliceId}/coverage${buildSearch({ from: opts.from, to: opts.to })}`)
      },

      backtest(id, input) {
        const sliceId = assertId(id, "id")
        const from = assertNonEmptyString(input?.from, "INVALID_WINDOW", "from")
        const to = assertNonEmptyString(input?.to, "INVALID_WINDOW", "to")
        if (!isRecord(input.exit)) throw new HaccValidationError("INVALID_EXIT", "exit must be an object.")
        if (input.exit.scale_out !== undefined) {
          const problem = haccScaleOutProblem(input.exit.scale_out, input.exit.take_profit_pct)
          if (problem) throw new HaccValidationError("INVALID_SCALE_OUT", problem)
        }
        if (input.sizing !== undefined) {
          if (!isRecord(input.sizing)) throw new HaccValidationError("INVALID_SIZING", "sizing must be an object.")
          assertRangeNumber(
            input.sizing.max_concurrent,
            1,
            Number.MAX_SAFE_INTEGER,
            "INVALID_SIZING",
            "sizing.max_concurrent",
            true,
          )
          assertPositiveNumber(input.sizing.usd_per_trade, "INVALID_SIZING", "sizing.usd_per_trade")
        }
        return callJson("POST", `/v1/slices/${sliceId}/backtest`, {
          from,
          to,
          exit: input.exit,
          ...(input.entry !== undefined ? { entry: input.entry } : {}),
          ...(input.sizing !== undefined ? { sizing: input.sizing } : {}),
          ...(input.cost !== undefined ? { cost: input.cost } : {}),
        })
      },

      scorecard(id) {
        const sliceId = assertId(id, "id")
        return callJson("POST", `/v1/slices/${sliceId}/scorecard`, {})
      },

      live(id, opts = {}) {
        const sliceId = assertId(id, "id")
        const groupName = opts.group_name?.trim()
        if (opts.group_name !== undefined && (!groupName || groupName.length > HACC_NAME_MAX)) {
          throw new HaccValidationError("INVALID_NAME", `group_name must be 1 to ${HACC_NAME_MAX} characters.`)
        }
        return callJson("POST", `/v1/slices/${sliceId}/live`, groupName ? { group_name: groupName } : {})
      },

      stream(id, opts = {}) {
        const sliceId = assertId(id, "id")
        return (async function* sliceStream() {
          const got = await callJson("GET", `/v1/slices/${sliceId}`)
          const slice = isRecord(got.slice) ? got.slice : {}
          const groupId = slice.group_id
          if (typeof groupId !== "number") {
            throw new HaccApiError(
              `Slice ${sliceId} is not live. Take it live first; its signals then arrive on your personal stream.`,
              409,
              "SLICE_NOT_LIVE",
              got,
              `GET /v1/slices/${sliceId}`,
            )
          }
          const mine = await callJson("GET", "/v1/me/groups")
          const groups = Array.isArray(mine.groups) ? mine.groups.filter(isRecord) : []
          const group = groups.find((g) => Number(g.id) === groupId)
          if (!group || typeof group.name !== "string") {
            throw new HaccApiError(
              `Slice ${sliceId}'s group ${groupId} is not among your groups.`,
              404,
              "SLICE_GROUP_NOT_FOUND",
              mine,
              "GET /v1/me/groups",
            )
          }
          yield* streamFor({ ...opts, me: true, group: group.name })
        })()
      },
    },

    groups: {
      list(params = {}) {
        if (params.q !== undefined && (params.q.length < 1 || params.q.length > HACC_NAME_MAX)) {
          throw new HaccValidationError("INVALID_QUERY", `q must be 1 to ${HACC_NAME_MAX} characters.`)
        }
        assertOneOf(params.sort, HACC_GROUP_SORTS, "INVALID_SORT", "sort")
        assertRangeNumber(params.limit, 1, HACC_GROUPS_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/groups${buildSearch({ q: params.q, sort: params.sort, limit: params.limit, offset: params.offset })}`,
        )
      },

      get(id) {
        const groupId = assertId(id, "id")
        return callJson("GET", `/v1/groups/${groupId}`)
      },

      mine() {
        return callJson("GET", "/v1/me/groups")
      },
    },

    pit: {
      attributes() {
        return callJson("GET", "/v1/pit/attributes")
      },

      wallet(address, opts = {}) {
        const clean = assertPitAddress(address, "address")
        if (opts.chain !== undefined) assertChain(opts.chain)
        assertMoment(opts.at, "at")
        return callJson(
          "GET",
          `/v1/pit/wallets/${encodeURIComponent(clean)}${buildSearch({ chain: opts.chain, as_of: opts.at })}`,
        )
      },

      firstBuyers(params) {
        if ((params.mint === undefined) === (params.wallet === undefined)) {
          throw new HaccValidationError("INVALID_FIRST_BUYERS", "first buyers take exactly one of mint or wallet.")
        }
        const mint = params.mint === undefined ? undefined : assertPitAddress(params.mint, "mint")
        const wallet = params.wallet === undefined ? undefined : assertPitAddress(params.wallet, "wallet")
        if (mint !== undefined && (params.since !== undefined || params.cursor !== undefined)) {
          throw new HaccValidationError(
            "INVALID_FIRST_BUYERS",
            "since and cursor page a wallet's entries; a launch has at most 20 buyers.",
          )
        }
        if (params.chain !== undefined) assertChain(params.chain)
        assertMoment(params.at, "at")
        assertMoment(params.since, "since")
        assertRangeNumber(params.limit, 1, HACC_FIRST_BUYERS_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        if (params.cursor !== undefined && (params.cursor.length < 1 || params.cursor.length > 1024)) {
          throw new HaccValidationError("INVALID_CURSOR", "cursor must be 1 to 1024 characters.")
        }
        return callJson(
          "GET",
          `/v1/pit/first-buyers${buildSearch({
            mint,
            wallet,
            chain: params.chain,
            as_of: params.at,
            since: params.since,
            limit: params.limit,
            cursor: params.cursor,
          })}`,
        )
      },
    },

    datasets: {
      async list(params = {}) {
        const dataset = params.dataset === undefined ? undefined : assertDatasetName(params.dataset)
        if (params.chain !== undefined) assertChain(params.chain)
        return datasetManifest(buildSearch({ dataset, chain: params.chain }), "day")
      },

      async hours(params = {}) {
        const dataset = params.dataset === undefined ? undefined : assertDatasetName(params.dataset)
        if (params.chain !== undefined) assertChain(params.chain)
        const { from, to } = dayRange(params, Number.POSITIVE_INFINITY, "a range")
        return datasetManifest(buildSearch({ period: "hour", dataset, chain: params.chain, from, to }), "hour")
      },

      async open(params) {
        return (await openDatasetFile(params)).file
      },

      async download(params) {
        const expected = params.sha256?.toLowerCase()
        if (expected !== undefined && !SHA256_HEX.test(expected)) {
          throw new HaccValidationError("INVALID_SHA256", "sha256 must be 64 hex characters.")
        }
        const { file, route, status } = await openDatasetFile(params)
        const { body, bytes: _bytes, sha256: sent, ...facts } = file
        const data = await readWhole(body)
        const sha256 = await sha256Hex(data)
        const want = expected ?? sent ?? undefined
        if (want !== undefined && sha256 !== want) {
          throw new HaccApiError(
            `Candle Data ${route} sent a file whose sha256 is ${sha256}, not ${want}.`,
            status,
            "DATASET_SHA256_MISMATCH",
            { expected: want, received: sha256, bytes: data.byteLength },
            route,
          )
        }
        return { ...facts, sha256, data }
      },
    },

    preflight: {
      get(chain, mint, opts = {}) {
        assertChain(chain)
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        assertPositiveNumber(opts.usd, "INVALID_USD", "usd")
        return callJson(
          "GET",
          `/v1/preflight/${encodeURIComponent(chain)}/${encodeURIComponent(cleanMint)}${buildSearch({
            usd: opts.usd,
            fresh: opts.fresh ? "true" : undefined,
          })}`,
        )
      },

      batch(items, opts = {}) {
        if (!Array.isArray(items) || items.length === 0) {
          throw new HaccValidationError("BATCH_EMPTY", "preflight batch requires at least 1 item.")
        }
        if (items.length > HACC_BATCH_MAX) {
          throw new HaccValidationError(
            "BATCH_LIMIT_EXCEEDED",
            `preflight batch supports at most ${HACC_BATCH_MAX} items per request (received ${items.length}).`,
          )
        }
        assertPositiveNumber(opts.usd, "INVALID_USD", "usd")
        const normalized = items.map((item, i) => {
          assertChain(item.chain, `items[${i}].chain`)
          const cleanMint = assertNonEmptyString(item.mint, "INVALID_MINT", `items[${i}].mint`)
          assertPositiveNumber(item.usd, "INVALID_USD", `items[${i}].usd`)
          return {
            chain: item.chain,
            mint: cleanMint,
            ...(item.usd !== undefined ? { usd: item.usd } : opts.usd !== undefined ? { usd: opts.usd } : {}),
          }
        })
        return callJson("POST", "/v1/preflight/batch", {
          items: normalized,
          ...(opts.fresh ? { fresh: true } : {}),
        })
      },
    },

    market: {
      prices(chain, addresses) {
        assertChain(chain)
        const list = assertBatchList(addresses, "addresses")
        return callJson("GET", `/v1/market/prices${buildSearch({ chain, addresses: list })}`)
      },

      tokensBatch(chain, addresses) {
        assertChain(chain)
        const list = assertBatchList(addresses, "addresses")
        return callJson("POST", "/v1/tokens/batch", { chain, addresses: list })
      },

      developerTrades(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        if (opts.chain !== undefined) assertChain(opts.chain)
        assertRangeNumber(opts.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        return callJson(
          "GET",
          `/v1/tokens/${encodeURIComponent(cleanMint)}/developer-trades${buildSearch({
            chain: opts.chain,
            limit: opts.limit,
          })}`,
        )
      },

      riskReport(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        if (opts.chain !== undefined) assertChain(opts.chain)
        return callJson(
          "GET",
          `/v1/tokens/${encodeURIComponent(cleanMint)}/risk-report${buildSearch({
            chain: opts.chain,
            fresh: opts.fresh ? "true" : undefined,
          })}`,
        )
      },

      tradeFee(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        if (opts.chain !== undefined) assertChain(opts.chain)
        return callJson(
          "GET",
          `/v1/tokens/${encodeURIComponent(cleanMint)}/trade-fee${buildSearch({ chain: opts.chain })}`,
        )
      },

      clusters(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        assertRangeNumber(params.min_size, 1, HACC_CLUSTER_MIN_SIZE_MAX, "INVALID_MIN_SIZE", "min_size", true)
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/discovery/clusters${buildSearch({
            chain: params.chain,
            wallet: params.wallet,
            min_size: params.min_size,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },

      regime(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        return callJson("GET", `/v1/market/regime${buildSearch({ chain: params.chain })}`)
      },

      regimeHistory(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        assertRangeNumber(params.limit, 1, HACC_REGIME_HISTORY_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        return callJson(
          "GET",
          `/v1/market/regime/history${buildSearch({
            chain: params.chain,
            since: params.since,
            until: params.until,
            limit: params.limit,
          })}`,
        )
      },

      metaClusters(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.window !== undefined && !isHaccMetaClusterWindow(params.window)) {
          throw new HaccValidationError(
            "INVALID_WINDOW",
            `window must be one of: ${HACC_META_CLUSTER_WINDOWS.join(", ")}.`,
          )
        }
        assertRangeNumber(
          params.min_cluster_size,
          HACC_META_CLUSTER_SIZE_MIN,
          HACC_META_CLUSTER_SIZE_MAX,
          "INVALID_MIN_SIZE",
          "min_cluster_size",
          true,
        )
        assertRangeNumber(params.limit, 1, HACC_INTEL_SHORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        return callJson(
          "GET",
          `/v1/launches/meta-clusters${buildSearch({
            chain: params.chain,
            window: params.window,
            min_cluster_size: params.min_cluster_size,
            limit: params.limit,
          })}`,
        )
      },

      launchMarks(params = {}) {
        if (params.offset_s !== undefined && !isHaccLaunchMarkOffset(params.offset_s)) {
          throw new HaccValidationError(
            "INVALID_OFFSET_S",
            `offset_s must be one of: ${HACC_LAUNCH_MARK_OFFSETS.join(", ")}.`,
          )
        }
        if (params.coverage !== undefined && params.coverage !== "full" && params.coverage !== "partial") {
          throw new HaccValidationError("INVALID_COVERAGE", "coverage must be one of: full, partial.")
        }
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/launches/marks${buildSearch({
            mint: params.mint,
            offset_s: params.offset_s,
            pool: params.pool,
            coverage: params.coverage,
            since: params.since,
            until: params.until,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },

      tokenLaunchMarks(mint) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        return callJson("GET", `/v1/tokens/${encodeURIComponent(cleanMint)}/launch-marks`)
      },

      holderQuality(mint) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        return callJson("GET", `/v1/tokens/${encodeURIComponent(cleanMint)}/holder-quality`)
      },

      runnerHours(params = {}) {
        return callJson(
          "GET",
          `/v1/market/runner-hours${buildSearch({ weeks: params.weeks })}`,
        ) as Promise<unknown> as Promise<HaccRunnerHours>
      },

      runnerHourTokens(params) {
        return callJson(
          "GET",
          `/v1/market/runner-hours/tokens${buildSearch({ hours: params.hours, limit: params.limit, offset: params.offset })}`,
        ) as Promise<unknown> as Promise<HaccRunnerHourTokens>
      },
    },

    hood: {
      equitySpreads(params = {}) {
        assertRangeNumber(params.min_abs_spread_bps, 0, 100_000, "INVALID_SPREAD_BPS", "min_abs_spread_bps", true)
        assertRangeNumber(
          params.dislocation_threshold_bps,
          1,
          50_000,
          "INVALID_DISLOCATION_BPS",
          "dislocation_threshold_bps",
          true,
        )
        assertRangeNumber(params.hours, 1, HACC_HOOD_HOURS_MAX, "INVALID_HOURS", "hours", true)
        assertRangeNumber(params.limit, 1, HACC_INTEL_SHORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        return callJson(
          "GET",
          `/v1/hood/equities/spreads${buildSearch({
            symbol: params.symbol,
            min_abs_spread_bps: params.min_abs_spread_bps,
            dislocated_only: params.dislocated_only,
            dislocation_threshold_bps: params.dislocation_threshold_bps,
            hours: params.hours,
            include_history: params.include_history,
            limit: params.limit,
          })}`,
        )
      },

      crossChainFlows(params = {}) {
        assertRangeNumber(params.hours, 1, HACC_HOOD_HOURS_MAX, "INVALID_HOURS", "hours", true)
        if (params.min_net_inflow_usd !== undefined && !Number.isFinite(params.min_net_inflow_usd)) {
          throw new HaccValidationError("INVALID_MIN_INFLOW", "min_net_inflow_usd must be a finite number.")
        }
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        return callJson(
          "GET",
          `/v1/hood/cross-chain-flows${buildSearch({
            hours: params.hours,
            token: params.token,
            exclude_payer_burst: params.exclude_payer_burst,
            min_net_inflow_usd: params.min_net_inflow_usd,
            include_mirrors: params.include_mirrors,
            limit: params.limit,
          })}`,
        )
      },

      venueMix(params = {}) {
        const effectiveHours = params.hours ?? params.window_hours
        assertRangeNumber(effectiveHours, 1, HACC_HOOD_VENUE_HOURS_MAX, "INVALID_HOURS", "hours", true)
        if (params.venue !== undefined && !isHaccHoodVenue(params.venue)) {
          throw new HaccValidationError("INVALID_VENUE", `venue must be one of: ${HACC_HOOD_VENUES.join(", ")}.`)
        }
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        return callJson(
          "GET",
          `/v1/hood/venue-mix${buildSearch({
            hours: effectiveHours,
            token: params.token,
            venue: params.venue,
            include_hooks: params.include_hooks,
            limit: params.limit,
          })}`,
        )
      },

      payerBurstDays(params = {}) {
        if (params.state !== undefined && !isHaccPayerBurstState(params.state)) {
          throw new HaccValidationError("INVALID_STATE", `state must be one of: ${HACC_PAYER_BURST_STATES.join(", ")}.`)
        }
        assertIsoDay(params.from_day, "from_day")
        assertIsoDay(params.to_day, "to_day")
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true)
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/hood/payer-burst-days${buildSearch({
            asset: params.asset,
            state: params.state,
            from_day: params.from_day,
            to_day: params.to_day,
            days: params.days,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },
    },

    wallet: {
      leaderboardPnl(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        const effectiveDays = params.days ?? params.window_days
        if (effectiveDays !== undefined && !isHaccLeaderboardWindow(effectiveDays)) {
          throw new HaccValidationError("INVALID_DAYS", `days must be one of: ${HACC_LEADERBOARD_WINDOWS.join(", ")}.`)
        }
        if (params.sort !== undefined && !isHaccLeaderboardSort(params.sort)) {
          throw new HaccValidationError("INVALID_SORT", `sort must be one of: ${HACC_LEADERBOARD_SORTS.join(", ")}.`)
        }
        const addresses = params.addresses !== undefined ? assertBatchList(params.addresses, "addresses") : undefined
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/leaderboard/pnl${buildSearch({
            chain: params.chain,
            days: effectiveDays,
            watch_level: params.watch_level,
            sort: params.sort,
            addresses,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },

      tokenPnl(address, wallets, opts = {}) {
        const cleanAddress = assertNonEmptyString(address, "INVALID_ADDRESS", "address")
        if (opts.chain !== undefined) assertChain(opts.chain)
        const list = assertBatchList(wallets, "wallets")
        return callJson(
          "GET",
          `/v1/market/token/${encodeURIComponent(cleanAddress)}/wallet-pnl${buildSearch({
            chain: opts.chain,
            wallets: list,
          })}`,
        )
      },

      clusters(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        assertIsoDay(params.as_of, "as_of")
        const wallet = params.wallet !== undefined ? assertPitAddress(params.wallet, "wallet") : undefined
        assertRangeNumber(params.min_size, 1, Number.MAX_SAFE_INTEGER, "INVALID_MIN_SIZE", "min_size", true)
        assertRangeNumber(params.limit, 1, HACC_INTEL_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/wallet-clusters${buildSearch({
            chain: params.chain,
            as_of: params.as_of,
            wallet,
            min_size: params.min_size,
            limit: params.limit,
            offset: params.offset,
          })}`,
        ) as Promise<HaccWalletClustersResponse>
      },
    },

    runners: {
      scores(params = {}) {
        assertRunnerChain(params.chain)
        assertIsoDay(params.as_of, "as_of")
        assertRangeNumber(params.limit, 1, HACC_RUNNER_TOP_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        return callJson(
          "GET",
          `/v1/runner-scores${buildSearch({ chain: params.chain, as_of: params.as_of, limit: params.limit })}`,
        ) as Promise<HaccRunnerScoresResponse>
      },

      wallet(address, params = {}) {
        const clean = assertPitAddress(address, "address")
        return callJson(
          "GET",
          `/v1/runner-scores/wallets/${encodeURIComponent(clean)}${runnerWindow(params)}`,
        ) as Promise<HaccRunnerWalletResponse>
      },

      recall(params = {}) {
        assertOneOf(params.set, HACC_RUNNER_RECALL_SETS, "INVALID_SET", "set")
        return callJson(
          "GET",
          `/v1/runner-scores/recall${runnerWindow(params, { set: params.set })}`,
        ) as Promise<HaccRunnerRecallResponse>
      },

      rerank(params = {}) {
        if (params.list !== undefined && (params.list.length < 1 || params.list.length > HACC_RUNNER_LIST_NAME_MAX)) {
          throw new HaccValidationError("INVALID_LIST", `list must be 1 to ${HACC_RUNNER_LIST_NAME_MAX} characters.`)
        }
        return callJson(
          "GET",
          `/v1/runner-scores/rerank${runnerWindow(params, { list: params.list })}`,
        ) as Promise<HaccRunnerRerankResponse>
      },
    },

    flow: {
      census(params = {}) {
        assertFlowChain(params.chain)
        assertOneOf(params.period, HACC_FLOW_PERIODS, "INVALID_PERIOD", "period")
        assertRangeNumber(params.limit, 1, HACC_FLOW_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        const start = assertFlowStart(params)
        return callJson(
          "GET",
          `/v1/flow/census${buildSearch({ period: params.period, start, limit: params.limit, chain: params.chain })}`,
        ) as Promise<unknown> as Promise<HaccFlowCensus>
      },

      token(mint, params = {}) {
        assertFlowChain(params.chain)
        const clean = typeof mint === "string" ? mint.trim() : ""
        if (!SOLANA_MINT.test(clean)) {
          throw new HaccValidationError("INVALID_ADDRESS", "mint must be a Solana token address.")
        }
        const range = dayRange(params, HACC_FLOW_TOKEN_MAX_DAYS, "a token's flow")
        return callJson(
          "GET",
          `/v1/flow/token/${clean}${buildSearch({ ...range, chain: params.chain })}`,
        ) as Promise<unknown> as Promise<HaccFlowToken>
      },

      recall(params = {}) {
        assertFlowChain(params.chain)
        const range = dayRange(params, HACC_FLOW_RECALL_MAX_DAYS, "a recall range")
        return callJson(
          "GET",
          `/v1/flow/recall${buildSearch({ ...range, chain: params.chain })}`,
        ) as Promise<unknown> as Promise<HaccFlowRecall>
      },
    },

    lab: {
      ledgerExport(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`,
          )
        }
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true)
        assertRangeNumber(params.limit, 1, HACC_LEDGER_EXPORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
        const walletIds = ledgerWalletIds(params.wallet_ids)
        const addresses = ledgerAddresses(params.addresses)
        const group = params.group === undefined ? undefined : params.group.trim()
        if (group !== undefined && (!group || group.length > HACC_NAME_MAX)) {
          throw new HaccValidationError("INVALID_GROUP", `group must be 1 to ${HACC_NAME_MAX} characters.`)
        }
        if (params.slice_id !== undefined) assertId(params.slice_id, "slice_id")
        if (
          params.min_max_x !== undefined &&
          !(
            Number.isFinite(params.min_max_x) &&
            params.min_max_x > 0 &&
            params.min_max_x <= HACC_LEDGER_EXPORT_MAX_X_MAX
          )
        ) {
          throw new HaccValidationError(
            "INVALID_MIN_MAX_X",
            `min_max_x must be above 0, up to ${HACC_LEDGER_EXPORT_MAX_X_MAX.toLocaleString("en-US")}.`,
          )
        }
        return callJson(
          "GET",
          `/v1/strategy-lab/ledger-export${buildSearch({
            days: params.days,
            limit: params.limit,
            after_at: params.after_at,
            after_key: params.after_key,
            chain: params.chain,
            source_kind: params.source_kind,
            pattern: params.pattern,
            min_score_1h: params.min_score_1h,
            wallet_ids: walletIds,
            addresses,
            group,
            slice_id: params.slice_id,
            min_max_x: params.min_max_x,
          })}`,
        )
      },

      async alphaExport(params = {}) {
        const format: HaccAlphaExportFormat = params.format ?? "ndjson"
        if (!isHaccAlphaExportFormat(format)) {
          throw new HaccValidationError(
            "INVALID_FORMAT",
            `format must be one of: ${HACC_ALPHA_EXPORT_FORMATS.join(", ")}.`,
          )
        }
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`,
          )
        }
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true)
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
        assertRangeNumber(params.after_id, 1, Number.MAX_SAFE_INTEGER, "INVALID_AFTER_ID", "after_id", true)
        assertRangeNumber(params.limit, 1, HACC_ALPHA_EXPORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        const response = await fetchWithX402(
          "GET",
          `/v1/strategy-lab/alpha-export${buildSearch({
            days: params.days,
            from: params.from,
            to: params.to,
            format,
            chain: params.chain,
            source_kind: params.source_kind,
            pattern: params.pattern,
            min_score_1h: params.min_score_1h,
            after_id: params.after_id,
            limit: params.limit,
          })}`,
          {
            accept:
              format === "parquet"
                ? "application/vnd.apache.parquet, application/octet-stream"
                : "application/x-ndjson, application/json",
            timeoutMs: callMs,
          },
        )
        if (!response.ok) {
          const received: unknown = await response.json().catch(() => undefined)
          const code =
            isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
          const message =
            isRecord(received) && typeof received.error === "string"
              ? received.error
              : `Candle Data GET /v1/strategy-lab/alpha-export failed (${response.status}).`
          throw new HaccApiError(message, response.status, code, received, "GET /v1/strategy-lab/alpha-export")
        }
        const contentType =
          response.headers.get("content-type") ??
          (format === "parquet" ? "application/octet-stream" : "application/x-ndjson")
        return {
          status: response.status,
          format,
          contentType,
          async bytes() {
            return new Uint8Array(await response.arrayBuffer())
          },
          async text() {
            return await response.text()
          },
          lines() {
            if (format !== "ndjson") {
              throw new HaccValidationError(
                "NOT_NDJSON",
                "alphaExport().lines() is only available when format is ndjson.",
              )
            }
            if (!response.body) {
              return (async function* empty() {
                const raw = await response.text()
                for (const line of raw.split(/\r?\n/)) {
                  const trimmed = line.trim()
                  if (!trimmed) continue
                  const parsed: unknown = JSON.parse(trimmed)
                  if (isRecord(parsed)) yield parsed
                }
              })()
            }
            return parseNdjsonStream(response.body)
          },
        }
      },

      async *alphaExportLines(params = {}) {
        const res = await this.alphaExport({ ...params, format: "ndjson" })
        for await (const row of res.lines()) {
          yield row
        }
      },

      async launchMarksExport(params = {}) {
        assertRangeNumber(params.limit, 1, HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        if ((params.after_at === undefined) !== (params.after_mint === undefined)) {
          throw new HaccValidationError("INVALID_CURSOR", "after_at and after_mint go together.")
        }
        const path = `/v1/strategy-lab/launch-marks-export${buildSearch({
          since: params.since,
          until: params.until,
          limit: params.limit,
          after_at: params.after_at,
          after_mint: params.after_mint,
        })}`
        const route = routeOf("GET", path)
        const response = await fetchWithX402("GET", path, {
          accept: "application/x-ndjson, application/json",
          timeoutMs: callMs,
        })
        if (!response.ok) {
          const received: unknown = await response.json().catch(() => undefined)
          const code =
            isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
          const message =
            isRecord(received) && typeof received.error === "string"
              ? received.error
              : `Candle Data ${route} failed (${response.status}).`
          throw new HaccApiError(message, response.status, code, received, route)
        }
        const rows: HaccRecord[] = []
        for (const line of (await response.text()).split(/\r?\n/)) {
          const trimmed = line.trim()
          if (!trimmed) continue
          let parsed: unknown
          try {
            parsed = JSON.parse(trimmed)
          } catch {
            throw new HaccApiError(
              `Candle Data ${route} sent a malformed NDJSON row.`,
              200,
              "BAD_RESPONSE",
              trimmed,
              route,
            )
          }
          if (isRecord(parsed)) rows.push(parsed)
        }
        const header = (name: string) => response.headers.get(`x-launch-marks-export-${name}`)
        const nextAt = header("next-after-at")
        const nextMint = header("next-after-mint")
        return {
          schema_version: header("schema-version"),
          row_count: rows.length,
          truncated: header("truncated") === "true",
          ...(nextAt && nextMint ? { next_after_at: nextAt, next_after_mint: nextMint } : {}),
          rows,
        }
      },
    },

    me: {
      async limits() {
        const body = await callJson("GET", "/v1/me/limits")
        if (typeof body.plan !== "string" || !isRecord(body.follows)) {
          throw new HaccApiError(
            "Candle Data GET /v1/me/limits returned an invalid limits payload.",
            200,
            "BAD_RESPONSE",
            body,
            "GET /v1/me/limits",
          )
        }
        return body as HaccMeLimits
      },

      follows: {
        async list() {
          const body = await callJson("GET", "/v1/me/follows")
          if (!Array.isArray(body.follows)) {
            throw new HaccApiError(
              "Candle Data GET /v1/me/follows returned an invalid follows payload.",
              200,
              "BAD_RESPONSE",
              body,
              "GET /v1/me/follows",
            )
          }
          return body as HaccMeFollowsListResponse
        },

        async add(input) {
          assertChain(input.chain)
          const trimmed = typeof input.address === "string" ? input.address.trim() : ""
          if (!trimmed) {
            throw new HaccValidationError("INVALID_ADDRESS", "address must be a non-empty string.")
          }
          const address = input.chain === "solana" ? trimmed : trimmed.toLowerCase()
          const body = await callJson("POST", "/v1/me/follows", { chain: input.chain, address })
          if (!isRecord(body.follow) || typeof body.already !== "boolean") {
            throw new HaccApiError(
              "Candle Data POST /v1/me/follows returned an invalid follow payload.",
              200,
              "BAD_RESPONSE",
              body,
              "POST /v1/me/follows",
            )
          }
          return body as HaccCreateFollowResponse
        },

        async remove(id) {
          if (!Number.isSafeInteger(id) || id <= 0) {
            throw new HaccValidationError("INVALID_ID", "follow id must be a positive integer.")
          }
          await callNoContent("DELETE", `/v1/me/follows/${encodeURIComponent(String(id))}`)
        },
      },

      async signals(params = {}) {
        assertRangeNumber(params.after, 1, Number.MAX_SAFE_INTEGER, "INVALID_AFTER", "after", true)
        assertRangeNumber(params.limit, 1, HACC_ME_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        const body = await callJson("GET", `/v1/me/signals${buildSearch({ after: params.after, limit: params.limit })}`)
        if (!Array.isArray(body.signals)) {
          throw new HaccApiError(
            "Candle Data GET /v1/me/signals returned an invalid signals payload.",
            200,
            "BAD_RESPONSE",
            body,
            "GET /v1/me/signals",
          )
        }
        return body as HaccMeSignalsResponse
      },
    },
  }
}
