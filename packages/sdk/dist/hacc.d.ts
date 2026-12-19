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
export declare const CANDLE_DATA_DEFAULT_URL = "https://data.candle.tv";
/** Compatibility alias for {@link CANDLE_DATA_DEFAULT_URL}. */
export declare const HACC_DEFAULT_URL = "https://data.candle.tv";
export declare const HACC_CALL_TIMEOUT_MS = 15000;
export declare const HACC_BATCH_MAX = 50;
export declare const HACC_SIGNALS_LIMIT_MAX = 200;
export declare const HACC_LEDGER_EXPORT_LIMIT_MAX = 500;
export declare const HACC_EXPORT_MAX_DAYS = 90;
/** Wallet ids or addresses one ledger export page may filter on, each. */
export declare const HACC_LEDGER_EXPORT_WALLETS_MAX = 50;
/** The largest `min_max_x` a ledger export accepts. */
export declare const HACC_LEDGER_EXPORT_MAX_X_MAX = 1000000;
/** The request header that asks Candle Data for an x402 offer past a plan's cap, and its one value. */
export declare const HACC_PAY_HEADER = "X-Hacc-Pay";
export declare const HACC_PAY_X402 = "x402";
export declare const HACC_CHAINS: readonly ["solana", "hood"];
export type HaccChain = (typeof HACC_CHAINS)[number];
export declare const HACC_RISK_PATTERNS: readonly ["dev_dumped", "dev_transferred_supply", "sell_route_refused", "farm_ring_detected", "payer_burst_detected", "pvp_leader_flipped", "bundle_share_high", "lp_draining"];
export type HaccRiskPattern = (typeof HACC_RISK_PATTERNS)[number];
/**
 * The scorecard's `veto` filter: a risk pattern, or the farm ring's third arm, a ring raised only before
 * the signal's hour against no ring at all.
 */
export declare const HACC_SCORECARD_VETOES: readonly ["dev_dumped", "dev_transferred_supply", "sell_route_refused", "farm_ring_detected", "payer_burst_detected", "pvp_leader_flipped", "bundle_share_high", "lp_draining", "farm_ring_detected:older"];
export type HaccScorecardVeto = (typeof HACC_SCORECARD_VETOES)[number];
export declare const HACC_SMART_MONEY_PATTERNS: readonly ["exit_confluence", "hidden_distribution", "capital_rotation", "smart_accumulation_silent", "retail_mania_smart_exit"];
export type HaccSmartMoneyPattern = (typeof HACC_SMART_MONEY_PATTERNS)[number];
export declare const HACC_SIGNAL_PATTERNS: readonly ["confluence", "deployer", "large_move", "dormancy", "intra_book", "new_ticker", "distribution", "kol_mention", "dev_dumped", "dev_transferred_supply", "sell_route_refused", "farm_ring_detected", "payer_burst_detected", "pvp_leader_flipped", "bundle_share_high", "lp_draining", "exit_confluence", "hidden_distribution", "capital_rotation", "smart_accumulation_silent", "retail_mania_smart_exit"];
export type HaccSignalPattern = (typeof HACC_SIGNAL_PATTERNS)[number];
export declare const HACC_CATALOG_PATTERNS: readonly ["confluence", "deployer", "large_move", "dormancy", "intra_book", "new_ticker", "distribution", "kol_mention", "dev_dumped", "dev_transferred_supply", "sell_route_refused", "farm_ring_detected", "payer_burst_detected", "pvp_leader_flipped", "bundle_share_high", "lp_draining", "exit_confluence", "hidden_distribution", "capital_rotation", "smart_accumulation_silent", "retail_mania_smart_exit", "discovery_promote", "discovery_dismiss", "winner_promote"];
export type HaccCatalogPattern = (typeof HACC_CATALOG_PATTERNS)[number];
export declare const HACC_RISK_SEVERITIES: readonly ["medium", "high", "critical"];
export type HaccRiskSeverity = (typeof HACC_RISK_SEVERITIES)[number];
/**
 * Every flag a signal's `context.flags` and `context.unknown` can name, and every name `exclude_flags`
 * takes on the list and the stream: the five standing flags, then the risk patterns. Per-flag rules
 * are in Candle Data's generated reference (Signal flags).
 */
export declare const HACC_SIGNAL_FLAGS: readonly ["serial_farm", "hood_payer_burst", "dev_dumped", "burst", "sell_refused", "dev_transferred_supply", "sell_route_refused", "farm_ring_detected", "payer_burst_detected", "pvp_leader_flipped", "bundle_share_high", "lp_draining"];
export type HaccSignalFlag = (typeof HACC_SIGNAL_FLAGS)[number];
/** The names `exclude_flags` accepts: every signal flag. */
export declare const HACC_STREAM_EXCLUDE_FLAGS: typeof HACC_SIGNAL_FLAGS;
export type HaccStreamExcludeFlag = HaccSignalFlag;
/** The values `context.unknown` can name besides a flag. */
export declare const HACC_SIGNAL_CONTEXT_VALUES: readonly ["mcap_usd", "liquidity_usd", "born_at", "age_minutes", "wallet"];
export type HaccSignalContextUnknown = (typeof HACC_SIGNAL_CONTEXT_VALUES)[number] | HaccSignalFlag;
export declare const HACC_SIGNAL_BORN_SOURCES: readonly ["launch", "first_seen"];
export type HaccSignalBornSource = (typeof HACC_SIGNAL_BORN_SOURCES)[number];
/**
 * What a signal's token and wallet carried when it fired, from facts dated and stored by then, so a
 * signal read live, replayed or later carries the same context. A value not known at the signal is
 * null and named in `unknown`: unknown is not known, never safe.
 */
export interface HaccSignalContext {
    /** The latest tick in the 5 minutes up to the signal that was stored by then. */
    mcap_usd: number | null;
    liquidity_usd: number | null;
    born_at: string | null;
    /** `launch` when the launch was on Candle Data's tape by the signal, else `first_seen`: never read `first_seen` as a launch. */
    born_source: HaccSignalBornSource | null;
    /** Minutes from `born_at` to the signal. */
    age_minutes: number | null;
    /** Flags known true at the signal. A flag absent here was known false, or is in `unknown`. */
    flags: HaccSignalFlag[];
    /** Values and flags that could not be known at the signal. */
    unknown: HaccSignalContextUnknown[];
    /**
     * The wallet's runner standing on the latest score day current at the signal; all null when unknown.
     * A rank is a stored measurement, not a measured edge on the newest data; `runners.rerank` reads how each ranked list did the following week.
     */
    wallet: {
        rank: number | null;
        eligible: boolean | null;
        early_wins: number | null;
    };
}
/**
 * The strict reading of a flag: true unless the context shows it was checked and false. A row is
 * kept by the strict recipe only when this is false for every flag it cares about. A row with no
 * `context` (a caller that does not see enrichment) is never shown clear.
 */
export declare function haccSignalFlagNotClear(row: {
    context?: HaccSignalContext | null;
}, flag: HaccSignalFlag): boolean;
export declare const HACC_SIGNAL_EVENT_KINDS: readonly ["swap", "transfer", "deploy", "risk"];
export type HaccSignalEventKind = (typeof HACC_SIGNAL_EVENT_KINDS)[number];
/**
 * `curated` keeps a `new_ticker` signal that is not a burst and whose wallet is in a group outside the
 * machine-built ones and does not carry the `low-signal` label, and passes every other pattern as it is; it does not
 * read a wallet's rank.
 */
export declare const HACC_SIGNAL_QUALITIES: readonly ["curated", "all"];
export type HaccSignalQuality = (typeof HACC_SIGNAL_QUALITIES)[number];
export declare const HACC_SIGNAL_ORDERS: readonly ["asc", "desc"];
export type HaccSignalOrder = (typeof HACC_SIGNAL_ORDERS)[number];
export declare const HACC_SIGNAL_AGES: readonly ["<1h", "1-24h", ">24h"];
export type HaccSignalAge = (typeof HACC_SIGNAL_AGES)[number];
/** `collapse=cluster`: the first signal per token per wallet cluster, over the window (default 24 h). */
export declare const HACC_SIGNAL_COLLAPSES: readonly ["cluster"];
export type HaccSignalCollapse = (typeof HACC_SIGNAL_COLLAPSES)[number];
/** The runner census's recall sets: launches under $50k at 60 s that ended the hour at $100k or more, at 1x, 5x and 10x. */
export declare const HACC_RUNNER_RECALL_SETS: readonly ["low_start", "low_start_5x", "low_start_10x"];
export type HaccRunnerRecallSet = (typeof HACC_RUNNER_RECALL_SETS)[number];
/** Runner scores are Solana only. */
export declare const HACC_RUNNER_CHAINS: readonly ["solana"];
export type HaccRunnerChain = (typeof HACC_RUNNER_CHAINS)[number];
/** Wallets one `GET /v1/runner-scores` read may return. */
export declare const HACC_RUNNER_TOP_LIMIT_MAX = 1000;
/** The longest `from`..`to` span a runner read accepts, in days. */
export declare const HACC_RUNNER_MAX_DAYS = 120;
export declare const HACC_RUNNER_LIST_NAME_MAX = 40;
/** Weeks of hours one `GET /v1/market/runner-hours` read may span, ending at the newest published hour. */
export declare const HACC_RUNNER_HOURS_WEEKS_MAX = 12;
/** The weeks Candle Data reads when `weeks` is absent. */
export declare const HACC_RUNNER_HOURS_WEEKS_DEFAULT = 8;
/** UTC hour starts one `GET /v1/market/runner-hours/tokens` read may name. */
export declare const HACC_RUNNER_HOURS_MAX = 64;
export declare const HACC_FLOW_CHAINS: readonly ["solana"];
export type HaccFlowChain = (typeof HACC_FLOW_CHAINS)[number];
/** A census period: one UTC hour, one UTC day, or any seven UTC days in a row, named by the first. */
export declare const HACC_FLOW_PERIODS: readonly ["hour", "day", "week"];
export type HaccFlowPeriod = (typeof HACC_FLOW_PERIODS)[number];
/** Rows one census read may return; an hour stores its top 100, a day or a week its top 1,000. */
export declare const HACC_FLOW_LIMIT_MAX = 1000;
/** Longest range, in UTC days, of one token's flow. */
export declare const HACC_FLOW_TOKEN_MAX_DAYS = 35;
/** Longest range, in UTC days, of one SOL recall read. */
export declare const HACC_FLOW_RECALL_MAX_DAYS = 120;
export declare const HACC_FLOW_AGES: readonly ["under_1d", "1d_7d", "7d_30d", "over_30d", "unknown"];
export type HaccFlowAge = (typeof HACC_FLOW_AGES)[number];
/** Why the census leaves a token out: its price is set outside its pools. */
export declare const HACC_FLOW_PEGGED_REASONS: readonly ["stable", "staked_sol", "other_chain", "security", "leveraged"];
export type HaccFlowPeggedReason = (typeof HACC_FLOW_PEGGED_REASONS)[number];
/** A reconnecting stream's default limit of reconnects in a row without progress. */
export declare const HACC_STREAM_MAX_RECONNECTS = 10;
/** Steps in a strategy exit's `scale_out`, and how far below 1 their fractions must stop. */
export declare const HACC_SCALE_OUT_MAX_STEPS = 4;
export declare const HACC_META_CLUSTER_WINDOWS: readonly ["15m", "1h", "6h"];
export type HaccMetaClusterWindow = (typeof HACC_META_CLUSTER_WINDOWS)[number];
export declare const HACC_LAUNCH_MARK_OFFSETS: readonly [60, 300, 900, 3600];
export type HaccLaunchMarkOffset = (typeof HACC_LAUNCH_MARK_OFFSETS)[number];
export declare const HACC_PAYER_BURST_STATES: readonly ["pending", "burst", "clear", "unread"];
export type HaccPayerBurstState = (typeof HACC_PAYER_BURST_STATES)[number];
export declare const HACC_HOOD_VENUES: readonly ["pons", "candle", "bankr", "pools-trade", "other"];
export type HaccHoodVenue = (typeof HACC_HOOD_VENUES)[number];
export declare const HACC_LEADERBOARD_WINDOWS: readonly [7, 14, 30];
export type HaccLeaderboardWindow = (typeof HACC_LEADERBOARD_WINDOWS)[number];
export declare const HACC_LEADERBOARD_SORTS: readonly ["pnl", "return_pct", "win_rate", "win_rate_lb", "all_in"];
export type HaccLeaderboardSort = (typeof HACC_LEADERBOARD_SORTS)[number];
export declare const HACC_TRADE_SIGNAL_STATUSES: readonly ["open", "consumed", "expired"];
export type HaccTradeSignalStatus = (typeof HACC_TRADE_SIGNAL_STATUSES)[number];
export declare const HACC_TRADE_SIGNAL_SIDES: readonly ["buy", "sell"];
export type HaccTradeSignalSide = (typeof HACC_TRADE_SIGNAL_SIDES)[number];
export declare const HACC_ALPHA_EXPORT_FORMATS: readonly ["ndjson", "parquet"];
export type HaccAlphaExportFormat = (typeof HACC_ALPHA_EXPORT_FORMATS)[number];
/** `retired`: the cell's rule stopped firing or was redefined before a confirmation week could test it, so it neither confirmed nor failed. */
export declare const HACC_SCORECARD_STATUSES: readonly ["proven", "candidate", "failed_confirmation", "retired", "unproven", "untested"];
export type HaccScorecardStatus = (typeof HACC_SCORECARD_STATUSES)[number];
export declare const HACC_SCORECARD_HORIZONS: readonly ["15m", "1h", "4h", "24h"];
export type HaccScorecardHorizon = (typeof HACC_SCORECARD_HORIZONS)[number];
export declare const HACC_SCORECARD_ENTRIES: readonly ["e60", "e30", "e120"];
export type HaccScorecardEntry = (typeof HACC_SCORECARD_ENTRIES)[number];
/**
 * Engine 4's measures, on buy patterns at e60: stored and shown, and counted trials only from the round
 * the scorecard's `method.measures` names (`run.measures_tested`); before it every one of their cells
 * reads `untested`.
 */
export declare const HACC_SCORECARD_ENGINE4_MEASURES: readonly ["hit_5x", "hit_20x", "trail", "veto"];
export declare const HACC_SCORECARD_MEASURES: readonly ["lift", "avoided_loss", "hit_5x", "hit_20x", "trail", "veto"];
export type HaccScorecardMeasure = (typeof HACC_SCORECARD_MEASURES)[number];
/** Hit-rate measures: shares of settled rows whose 24 h peak reached 5x (20x) the entry, not returns. */
export declare const HACC_SCORECARD_HIT_MEASURES: readonly ["hit_5x", "hit_20x"];
/** The multiples a hit cell's `runners` block counts, for the rows and for their matched baselines. */
export declare const HACC_SCORECARD_RUNNER_MULTIPLES: readonly [2, 5, 10, 20, 50, 100];
/** The first emission the ledger carries a trailed exit for: `trail` cells read signals from here on. */
export declare const HACC_SCORECARD_TRAIL_FROM = "2026-12-09T12:27:00Z";
/** `after_2x_72h` measures only 2x rows emitted from here on; earlier rows are counted at 2x and stay unmeasured. */
export declare const HACC_SCORECARD_AFTER_2X_FROM = "2026-12-08T21:50:00Z";
/** A risk pattern's role in the catalog: earned only while a cell it cites was confirmed, else `context`. */
export declare const HACC_RISK_ROLES: readonly ["veto", "exit", "context"];
export type HaccRiskRole = (typeof HACC_RISK_ROLES)[number];
/** Candle Data refuses a customer `limit` above 200 outside its lab routes (ledger export, replays, slices). */
export declare const HACC_CUSTOMER_ROWS_MAX = 200;
/**
 * Tokens a customer key reads in one runner-hours tokens page (default 100). The route takes up to
 * 500; Candle Data refuses a Candle key past 200 ("Customer results are limited to 200 rows").
 */
export declare const HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX = 200;
export declare const HACC_SCORECARD_LIMIT_MAX = 200;
export declare const HACC_SLICE_WALLET_CAP = 1000;
export declare const HACC_SLICE_COVERAGE_MAX_DAYS = 90;
export declare const HACC_GROUPS_LIMIT_MAX = 200;
export declare const HACC_GROUP_SORTS: readonly ["name", "recent"];
export type HaccGroupSort = (typeof HACC_GROUP_SORTS)[number];
export declare const HACC_REGIME_HISTORY_LIMIT_MAX = 200;
export declare const HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX = 200;
export declare const HACC_ALPHA_EXPORT_LIMIT_MAX = 200;
/** Rows on the intel reads (developer trades, clusters, launch marks, Hood flows and venues, payer bursts, leaderboard). */
export declare const HACC_INTEL_LIMIT_MAX = 200;
/** Rows on the intel reads Candle Data caps lower: meta-clusters and Hood equity spreads. */
export declare const HACC_INTEL_SHORT_LIMIT_MAX = 100;
export declare const HACC_CLUSTER_MIN_SIZE_MAX = 1000;
export declare const HACC_META_CLUSTER_SIZE_MIN = 2;
export declare const HACC_META_CLUSTER_SIZE_MAX = 50;
/** Look-back hours on Hood equity spreads and cross-chain flows, and on the venue mix. */
export declare const HACC_HOOD_HOURS_MAX = 168;
export declare const HACC_HOOD_VENUE_HOURS_MAX = 720;
/** Slice, user group and group search names. */
export declare const HACC_NAME_MAX = 80;
/** A point-in-time wallet read's address length, Solana or Hood. */
export declare const HACC_PIT_ADDRESS_MIN = 20;
export declare const HACC_PIT_ADDRESS_MAX = 80;
/** Rows on one page of a trader's first-20 entries; a launch has at most 20 buyers. */
export declare const HACC_FIRST_BUYERS_LIMIT_MAX = 500;
/** The first-buyer tape's retention: a trader's entries reach back at most this many days. */
export declare const HACC_FIRST_BUYERS_MAX_DAYS = 90;
/** The flow tape's datasets (Solana, Max and lab keys): one file per UTC hour. */
export declare const HACC_HOUR_DATASETS: readonly ["flow_trades", "flow_liquidity", "flow_transfers", "flow_pools"];
export type HaccHourDataset = (typeof HACC_HOUR_DATASETS)[number];
/**
 * The datasets Candle Data publishes as files: settled day files, then the flow tape's hour files. Candle Data may
 * add one; any name of this shape is passed through.
 */
export declare const HACC_DATASETS: readonly ["ledger", "alpha", "launch_marks", "first_buyers", "flow_trades", "flow_liquidity", "flow_transfers", "flow_pools"];
export type HaccDataset = (typeof HACC_DATASETS)[number];
/** The widest plan window on dataset files (Max; Pro reads 30 days of day files and no hour files). */
export declare const HACC_DATASET_MAX_DAYS = 90;
export declare const HACC_DATASET_MAX_HOURS: number;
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
/** Candle Data's 429 past a daily lab allowance: `allowance` names it, `resets_at` is the next 00:00 UTC. */
export interface HaccLabQuota {
    error?: string;
    code: "lab_quota";
    allowance?: "replays" | "exports" | (string & {});
    quota?: number;
    cap?: number;
    used?: number;
    resets_at?: string;
}
/** True for the body of Candle Data's 429 `lab_quota`, from `HaccApiError.body` or a lab refusal's `body`. */
export declare function isHaccLabQuota(body: unknown): body is HaccLabQuota;
export declare class HaccApiError extends Error {
    readonly status: number;
    readonly code: string;
    readonly body: unknown;
    /** The request that failed, as `METHOD /path` without the query, when one was sent. */
    readonly route?: string;
    constructor(message: string, status: number, code: string, body?: unknown, route?: string);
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
export type CandleDataAuthHeader = "bearer" | "x-api-key";
export interface HaccClientOptions {
    apiKey: string;
    /** Pass CANDLE_DATA_URL, CANDLE_HACC_URL or HACC_API_URL here; must be HTTPS without credentials, query or fragment. */
    apiUrl?: string;
    /** Auth header format. `createHaccClient` defaults to `Authorization: Bearer <key>`. */
    authHeader?: CandleDataAuthHeader;
    fetch?: typeof fetch;
    /** Optional custom WebSocket factory (primarily for tests or custom Node/Bun WS clients). */
    webSocket?: HaccWebSocketFactory;
    callTimeoutMs?: number;
    /** Waits between stream reconnects (primarily for tests); default a timer. */
    sleep?: (ms: number) => Promise<void>;
    /** The clock a stream measures a healthy connection by (primarily for tests); default `Date.now`. */
    now?: () => number;
    /**
     * `"x402"` asks Candle Data for a payment offer past a plan's daily cap: every request carries
     * `X-Hacc-Pay: x402`. Without it a caller on a plan gets the 429 `lab_quota` and is never offered
     * a payment. Asking pays nothing by itself: an offer still needs `onPaymentRequired`.
     */
    pay?: typeof HACC_PAY_X402;
    /**
     * Optional x402 overflow hook. When Candle Data returns HTTP 402, this callback receives the parsed
     * offer. Returning a non-empty payment proof string retries the request once with `X-PAYMENT`.
     * Returning `null` (or omitting the callback) throws `PaymentRequiredError`.
     */
    onPaymentRequired?: (offer: X402Offer) => Promise<string | null>;
}
export interface HaccSignalsListParams {
    chain?: HaccChain;
    pattern?: HaccSignalPattern;
    /** A wallet group the caller's tier can see; for a Candle principal, one of its own user groups. */
    group?: string;
    /** One of the caller's own wallet slices (`POST /v1/slices`); without `since`, the last 24 hours. */
    slice?: number;
    asset?: string;
    min_score_1h?: number;
    exclude_flags?: HaccStreamExcludeFlag | readonly HaccStreamExcludeFlag[];
    event_kind?: HaccSignalEventKind | readonly HaccSignalEventKind[];
    after_id?: string | number;
    since?: string;
    until?: string;
    after?: string;
    order?: HaccSignalOrder;
    group_by?: "token";
    rank_by?: "wallets_effective";
    quality?: HaccSignalQuality;
    limit?: number;
    offset?: number;
    min_mcap_usd?: number;
    max_mcap_usd?: number;
    min_age_minutes?: number;
    max_age_minutes?: number;
    age?: HaccSignalAge;
    venues?: string | readonly string[];
    exclude_venues?: string | readonly string[];
    with_scores?: boolean;
    /** The first signal per token per wallet cluster; not with `group_by` or `after_id`. */
    collapse?: HaccSignalCollapse;
}
type Exhaustive<T, A extends readonly (keyof T)[]> = Exclude<keyof T, A[number]> extends never ? A : never;
declare const LIST_PARAMS: readonly ["chain", "pattern", "group", "slice", "asset", "min_score_1h", "exclude_flags", "event_kind", "after_id", "since", "until", "after", "order", "group_by", "rank_by", "quality", "limit", "offset", "min_mcap_usd", "max_mcap_usd", "min_age_minutes", "max_age_minutes", "age", "venues", "exclude_venues", "with_scores", "collapse"];
/** Every query parameter `signals.list` sends, one per option; the type fails to compile on a missing one. */
export declare const HACC_SIGNALS_LIST_PARAMS: Exhaustive<HaccSignalsListParams, typeof LIST_PARAMS>;
/** One signal as the list and the stream serve it. Fields Candle Data adds later pass through. */
export interface HaccSignalRow extends HaccRecord {
    id?: number | string;
    pattern?: string;
    event_kind?: string;
    summary?: string;
    created_at?: string;
    wallet_address?: string;
    wallet_chain?: string;
    wallet_groups?: string[];
    asset_address?: string;
    asset_symbol?: string;
    asset_chain?: string;
    /** The wallet's cluster in that day's build (shared first funder, co-buying within 60 s, or a shared entity); null when unbuilt. */
    cluster_id?: number | null;
    /** Wallets in that cluster; 1 is a wallet alone. */
    cluster_size?: number | null;
    /** Market cap when the signal fired; list rows only, null when no price preceded it. */
    mcap_at_signal_usd?: number | null;
    score_1h?: number | null;
    score_24h?: number | null;
    /** Stream frames for callers that see scores: the flags known true at the signal, as `context.flags`. */
    flags?: HaccSignalFlag[];
    /** Present only for callers that see enrichment (Pro, Max). */
    context?: HaccSignalContext;
}
/** `GET /v1/signals`: `signals` rows, or `tokens` with `group_by: "token"`. */
export interface HaccSignalsListResponse extends HaccRecord {
    signals?: HaccSignalRow[];
    tokens?: HaccRecord[];
}
export interface HaccSignalsRiskParams {
    chain?: HaccChain;
    pattern?: HaccRiskPattern;
    asset?: string;
    severity?: HaccRiskSeverity;
    exclude_flags?: HaccStreamExcludeFlag | readonly HaccStreamExcludeFlag[];
    since?: string;
    until?: string;
    after?: string;
    after_id?: string | number;
    order?: "asc" | "desc";
    limit?: number;
    offset?: number;
}
/** Filters on the scorecard cube (`GET /v1/signals/scorecard`). Bands are the ledger's band names or `all`. */
export interface HaccScorecardParams {
    pattern?: string;
    /** One rule's cells only, on the patterns scored per rule (`run.rule_axis`). */
    rule_id?: number;
    wallet_group?: string;
    age_band?: string;
    mcap_band?: string;
    chain?: HaccChain;
    horizon?: HaccScorecardHorizon;
    entry?: HaccScorecardEntry;
    status?: HaccScorecardStatus;
    measure?: HaccScorecardMeasure;
    /** One risk pattern's veto cells only (or `farm_ring_detected:older`). */
    veto?: HaccScorecardVeto;
    limit?: number;
    offset?: number;
}
type HaccRunnerCounts = Record<`x${(typeof HACC_SCORECARD_RUNNER_MULTIPLES)[number]}`, number>;
/** Of the rows at 2x by 24 h: how many, how many the ledger carried to 72 h, and how many of those reached each multiple. */
export type HaccScorecardAfter2x = {
    reached_2x: number;
    measured: number;
} & HaccRunnerCounts;
/** A hit cell's runner tails, shown and never tested. */
export interface HaccScorecardRunners {
    pairs: number;
    signal: HaccRunnerCounts;
    baseline: HaccRunnerCounts;
    time_to_peak_s: {
        signal_median: number | null;
        baseline_median: number | null;
        signal_x5_median: number | null;
        baseline_x5_median: number | null;
    };
    after_2x_72h?: {
        signal: HaccScorecardAfter2x;
        baseline: HaccScorecardAfter2x;
    };
}
/** One arm of a veto cell: tokens with a row of the risk pattern in the hour before the signal (flagged), or none. */
export interface HaccScorecardArm {
    n: number;
    n_tokens: number;
    n_wallets: number;
    mean_signal: number | null;
    mean_baseline: number | null;
    mean_lift: number | null;
    beat_share: number | null;
}
/** One week of a scorecard cell. On hit cells the means are shares, not returns. */
export interface HaccScorecardWindow extends HaccRecord {
    n: number;
    n_tokens: number;
    n_wallets: number;
    mean_signal: number | null;
    mean_baseline: number | null;
    mean_diff: number | null;
    runners?: HaccScorecardRunners;
    arms?: {
        flagged: HaccScorecardArm;
        reference: HaccScorecardArm;
    };
}
export interface HaccScorecardCell extends HaccRecord {
    pattern: string;
    /** The one rule the cell's rows came from; null where the pattern is scored whole, and on a pooled cell shown only for its confirmation. */
    rule_id?: number | null;
    /** Null too where the rule is scoped to a wallet group this key's tier cannot see. */
    rule_name?: string | null;
    rule_stops_at?: string | null;
    rule_changed_at?: string | null;
    kind: string;
    measure: HaccScorecardMeasure;
    /** The risk pattern a veto cell splits on, else null. */
    veto: HaccScorecardVeto | null;
    wallet_group: string;
    age_band: string;
    mcap_band: string;
    chain: HaccChain;
    horizon: HaccScorecardHorizon;
    entry: HaccScorecardEntry;
    status: HaccScorecardStatus;
    discovery: HaccScorecardWindow;
    confirmation: HaccScorecardWindow;
}
/** One family of a round's trials, corrected on its own: the round's main family, or one registered beside it. */
export interface HaccScorecardFamily {
    id: string;
    measures: HaccScorecardMeasure[];
    trials: number;
    raw_significant: number;
    expected_false_positives: number;
    selected: number;
}
export interface HaccScorecardRun extends HaccRecord {
    round: number;
    engine?: number;
    /** False until engine 4's measures are counted trials of the round's main family. */
    measures_tested?: boolean;
    /** Whether each measure's cells are counted trials this round, in whichever family tests them. */
    tested_by_measure?: Partial<Record<HaccScorecardMeasure, boolean>>;
    families?: HaccScorecardFamily[] | null;
    /** The previous round's families this run confirmed; `retired` are cells whose rule stopped, neither confirmed nor failed. */
    previous_families?: Array<{
        id: string;
        selected: number;
        confirmed: number;
        retired?: number;
    }> | null;
    /** The patterns scored per rule, from which round, and whether this one is; `off_axis` are others two rules emitted. */
    rule_axis?: HaccScorecardRuleAxis | null;
    by_measure?: Partial<Record<HaccScorecardMeasure, {
        trials: number;
        selected: number;
    }>> | null;
}
export interface HaccScorecardRuleAxis {
    from_round: number;
    patterns: string[];
    active: boolean;
    off_axis: Array<{
        pattern: string;
        rule_ids: number[];
    }>;
}
/** `GET /v1/signals/scorecard`, as Candle Data serves it. */
export interface HaccScorecardResponse extends HaccRecord {
    run: HaccScorecardRun | null;
    method?: HaccRecord & {
        record?: string;
        measures?: string;
        runners?: string;
        proven?: string;
    };
    cells: HaccScorecardCell[];
    note?: string;
}
/** One `GET /v1/signals/catalog` pattern entry. */
export interface HaccSignalCatalogEntry extends HaccRecord {
    pattern: string;
    kind: string;
    status: string;
    status_reasons: string[];
    /** The measures whose confirmed headline cell proved the pattern, with the rule where the cell is one rule's (`lift by rule 10 (its name)`); empty unless proven. */
    proven_by: string[];
    /** Risk patterns only, else null: veto or exit while a cell it cites in role_cells was confirmed, else context, which still fires. */
    role: HaccRiskRole | null;
    role_cells: string[];
}
export interface HaccSignalCatalogResponse extends HaccRecord {
    patterns?: HaccSignalCatalogEntry[];
}
/**
 * The round from which engine 4's measures are counted trials, while the run says they are not yet:
 * read from `method.measures` ("a counted trial from round N"), else the run's round plus one. Null
 * once `run.measures_tested` is true, so an untested label goes away when Candle Data starts testing them.
 */
export declare function haccScorecardTestedFromRound(body: HaccRecord): number | null;
/** The engine 4 measures whose cells the run does not count as trials: `run.tested_by_measure`, else `run.measures_tested`. */
export declare function haccScorecardUntestedMeasures(run: HaccRecord | null | undefined): HaccScorecardMeasure[];
/**
 * The label an engine 4 cell carries while its measure is not yet a counted trial, else null. A cell
 * with a verdict of its own, or whose measure the run already tests, keeps its own status.
 */
export declare function haccScorecardUntestedLabel(cell: HaccRecord, testedFrom: number | null, run?: HaccRecord | null): string | null;
/**
 * A slice's wallet side: a list of addresses, or `where`, a typed predicate tree over the
 * point-in-time wallet attributes (`GET /v1/pit/attributes` lists them), for example
 * `["and", [">=", "win_rate_lb_30d", 0.6], [">=", "round_trips_30d", 20]]`.
 */
export type HaccSliceCreateInput = {
    name: string;
    chain: HaccChain;
} & ({
    wallets: readonly string[];
    where?: never;
} | {
    where: unknown;
    wallets?: never;
});
/** A dry-run count's members: a list or a predicate, on a chain, as of `at` (default now). */
export type HaccSliceCountInput = {
    chain: HaccChain;
    at?: string;
} & ({
    wallets: readonly string[];
    where?: never;
} | {
    where: unknown;
    wallets?: never;
});
/** `POST /v1/slices/count`: how many members a slice would hold, and how many Candle Data does not track for you. */
export interface HaccSliceCount extends HaccRecord {
    chain: HaccChain;
    as_of: string;
    members: number;
    untracked: number;
    slice_wallet_cap: number;
    population: string;
}
/** Positions open at once (default 5) and dollars a trade (default 100), each defaulting on its own. */
export type HaccSliceSizing = {
    max_concurrent?: number;
    usd_per_trade?: number;
} & HaccRecord;
/**
 * One partial exit: sell `fraction` of everything bought the first time a fresh mark reaches
 * `at_multiple` times the entry. The rest rides the other exit rules.
 */
export interface HaccScaleOutStep {
    at_multiple: number;
    fraction: number;
}
/**
 * A strategy's exit, as Candle Data's strategy schema takes it (the authority; other fields pass through).
 * At least one of take_profit_pct, stop_loss_pct, max_hold_hours, exit_on_signal or trailing must
 * close the position: `scale_out` never sells the remainder. It takes 1 to 4 steps with rising
 * multiples above 1, each fraction above 0 and below 1, their sum below 1, every multiple below the
 * take-profit multiple, and only on a pattern, slice_pattern or conviction entry.
 */
export interface HaccStrategyExit extends HaccRecord {
    take_profit_pct?: number;
    stop_loss_pct?: number;
    max_hold_hours?: number;
    exit_on_signal?: boolean;
    trailing?: {
        arm_multiple: number;
        drop_pct: number;
    };
    scale_out?: HaccScaleOutStep[];
}
/** Why `scale_out` breaks Candle Data's strategy schema, or undefined when it holds. */
export declare function haccScaleOutProblem(steps: unknown, takeProfitPct?: unknown): string | undefined;
export interface HaccSliceBacktestInput {
    from: string;
    to: string;
    /** Default `{ source: "slice_pattern", pattern: "confluence" }`; a `pattern` entry is gated to the slice. */
    entry?: HaccRecord;
    exit: HaccStrategyExit;
    sizing?: HaccSliceSizing;
    cost?: {
        fee_bps_per_side?: number;
        slippage_bps_per_side?: number;
    };
}
export interface HaccSliceStreamOptions extends Omit<HaccSignalsStreamOptions, "me" | "group" | "webSocket" | "transport"> {
    transport?: "sse" | "ws";
}
export interface HaccGroupsListParams {
    q?: string;
    sort?: HaccGroupSort;
    limit?: number;
    offset?: number;
}
export interface HaccRegimeHistoryParams {
    chain?: HaccChain;
    since?: string;
    until?: string;
    limit?: number;
}
export interface HaccLaunchMarksExportPage {
    schema_version: string | null;
    row_count: number;
    truncated: boolean;
    next_after_at?: string;
    next_after_mint?: string;
    rows: HaccRecord[];
}
export interface HaccLaunchMarksExportParams {
    since?: string;
    until?: string;
    limit?: number;
    after_at?: string;
    after_mint?: string;
}
export interface HaccSignalsScoresParams {
    since?: string;
    until?: string;
    chain?: HaccChain;
    pattern?: HaccSignalPattern;
    min_score_1h?: number;
    model_version?: string;
    signal_id?: number;
    limit?: number;
    offset?: number;
}
export interface HaccTradeSignalsParams {
    status?: HaccTradeSignalStatus;
    side?: HaccTradeSignalSide;
    source_agent?: string;
    chain?: HaccChain;
    asset_address?: string;
    since?: string;
    limit?: number;
    offset?: number;
}
export interface HaccSignalsCatalogParams {
    pattern?: HaccCatalogPattern;
}
export type HaccSignalStreamEvent = {
    type: "signal";
    id?: string;
    signal: HaccSignalRow;
} | {
    type: "snapshot";
    id?: string;
    signals: HaccSignalRow[];
} | {
    type: "gap";
    id?: string;
    from_id?: string | number;
    to_id?: string | number;
    dropped?: number;
    reason?: string;
    raw: HaccRecord;
} | {
    type: "score";
    id?: string;
    signal_id?: string | number;
    score_1h: number | null;
    score_24h: number | null;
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
    /** When true, stream personal alert-rule signals from `/v1/me/signals/events` (SSE) or `/v1/me/signals/stream` (WS). */
    me?: boolean;
    chain?: HaccChain;
    pattern?: HaccSignalPattern | readonly HaccSignalPattern[];
    group?: string;
    asset?: string;
    min_score_1h?: number;
    exclude_flags?: HaccStreamExcludeFlag | readonly HaccStreamExcludeFlag[];
    event_kind?: HaccSignalEventKind | readonly HaccSignalEventKind[] | string | readonly string[];
    quality?: HaccSignalQuality;
    /** Market cap at or above, by `context.mcap_usd`; drops every signal whose cap was not known yet. */
    min_mcap_usd?: number;
    /** Market cap strictly below, by `context.mcap_usd`; drops every signal whose cap was not known yet. */
    max_mcap_usd?: number;
    /** Token age at least, by `context.age_minutes`. */
    min_age_minutes?: number;
    /** Token age at most, by `context.age_minutes`. */
    max_age_minutes?: number;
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
    /**
     * When true, a stream the server ends (every deploy does), a dropped connection, or a connect that
     * fails with a network error, 429 or 5xx is reopened with the last event id yielded as `after_id`,
     * and a signal id already yielded is never yielded again. Default false: the iterator ends with
     * the stream and throws the failure.
     */
    reconnect?: boolean;
    /**
     * With `reconnect`, the most reconnects in a row with no progress between them: no event yielded
     * and no connection open a minute or more. Default 10 (about three minutes of backoff), and
     * `Infinity` never gives up. The first reconnect after an ended stream is immediate; otherwise
     * reconnect n of a run waits 2^(n-1) seconds, at most 30.
     */
    maxReconnects?: number;
    /** Invoked before each reconnect with its attempt number in the run, the cursor and the failure, if any. */
    onReconnect?: (info: HaccStreamReconnect) => void;
    /** Override WebSocket factory for this stream call. */
    webSocket?: HaccWebSocketFactory;
}
export interface HaccStreamReconnect {
    attempt: number;
    after_id?: string | number;
    delay_ms: number;
    error?: Error;
}
declare const STREAM_FILTERS: readonly ["chain", "pattern", "group", "asset", "min_score_1h", "exclude_flags", "event_kind", "quality", "min_mcap_usd", "max_mcap_usd", "min_age_minutes", "max_age_minutes", "after_id"];
declare const STREAM_CONTROLS: readonly ["transport", "me", "maxEvents", "reconnect", "maxReconnects"];
declare const STREAM_HOOKS: readonly ["signal", "onGap", "onReconnect", "webSocket"];
declare const STREAM_OPTIONS: readonly ["chain", "pattern", "group", "asset", "min_score_1h", "exclude_flags", "event_kind", "quality", "min_mcap_usd", "max_mcap_usd", "min_age_minutes", "max_age_minutes", "after_id", "transport", "me", "maxEvents", "reconnect", "maxReconnects", "signal", "onGap", "onReconnect", "webSocket"];
/** The stream's server-side filters: every one is a query parameter on both transports. */
export declare const HACC_SIGNALS_STREAM_FILTERS: typeof STREAM_FILTERS;
/** Options that shape the connection rather than filter it. */
export declare const HACC_SIGNALS_STREAM_CONTROLS: typeof STREAM_CONTROLS;
/** Callbacks and handles only a program can pass. */
export declare const HACC_SIGNALS_STREAM_HOOKS: typeof STREAM_HOOKS;
/** The three lists together, every stream option; the type fails to compile on a missing one. */
export declare const HACC_SIGNALS_STREAM_OPTIONS: Exhaustive<HaccSignalsStreamOptions, typeof STREAM_OPTIONS>;
export interface HaccPreflightOptions {
    usd?: number;
    fresh?: boolean;
}
/**
 * `GET /v1/runner-scores`: the top of one day's ranking (default the newest day). A rank is a stored measurement, not a measured edge on the newest data;
 * `runners.rerank` reads how each ranked list did the following week.
 */
export interface HaccRunnerScoresParams {
    chain?: HaccRunnerChain;
    as_of?: string;
    limit?: number;
}
/** A runner read's window of UTC days, at most 120 long. */
export interface HaccRunnerWindowParams {
    chain?: HaccRunnerChain;
    from?: string;
    to?: string;
}
export interface HaccRunnerRecallParams extends HaccRunnerWindowParams {
    set?: HaccRunnerRecallSet;
}
export interface HaccRunnerRerankParams extends HaccRunnerWindowParams {
    /** One list, e.g. `top_100`, `all`, `bottom_30pct_lift_5x` or `group:<name>`; absent reads every list. */
    list?: string;
}
/** One wallet's runner score on one UTC day. `rank` counts eligible wallets only, 1 is best. */
export interface HaccRunnerScore extends HaccRecord {
    as_of: string;
    rank: number | null;
    eligible: boolean;
    score: number | null;
    score_basis: string;
    window_days: number;
    n_signals: number;
    n_priced: number;
    hits_5x: number;
    hits_10x: number;
    hits_20x: number;
    hits_50x: number;
    lift_5x: number | null;
    lift_5x_lo: number | null;
    lift_5x_hi: number | null;
    early_buys: number;
    early_wins: number;
    early_win_lift: number | null;
    payoff_mean: number | null;
    payoff_lo: number | null;
}
export interface HaccRunnerScoresResponse extends HaccRecord {
    chain: string;
    as_of: string;
    cut_at: string;
    score_basis: string;
    window_days: number;
    book: HaccRecord;
    wallets: Array<HaccRunnerScore & {
        wallet: string;
    }>;
}
export interface HaccRunnerWalletResponse extends HaccRecord {
    chain: string;
    wallet: string;
    from: string;
    to: string;
    days: HaccRunnerScore[];
}
export interface HaccRunnerRecallResponse extends HaccRecord {
    chain: string;
    from: string;
    to: string;
    sets: Record<string, HaccRecord>;
    days: HaccRecord[];
}
export interface HaccRunnerRerankResponse extends HaccRecord {
    chain: string;
    from: string;
    to: string;
    pooled: HaccRecord[];
    measured: HaccRecord[];
    /** The stored score-basis decision (`winner`, `qualified`, `effective_from`, its pooled lists), null before one is made. */
    basis_decision: HaccRecord | null;
}
/** `GET /v1/market/runner-hours`: the published hours of the last `weeks` weeks (1 to 12, default 8), ending at the newest. */
export interface HaccRunnerHoursParams {
    weeks?: number;
}
/** `GET /v1/market/runner-hours/tokens`: every eligible token of the hours named, one page at a time. */
export interface HaccRunnerHourTokensParams {
    /** UTC hour starts as the series names them, such as `2026-12-17T20:00:00Z`, up to 64; sent joined with commas. */
    hours: readonly string[];
    /** Tokens returned (default 100): the route takes up to 500, a Candle key up to 200. */
    limit?: number;
    /** Tokens skipped, in the list order (default 0). */
    offset?: number;
}
/** What counts as eligible and as a runner. Changing any of it is a new `version`, computed beside the old. */
export interface HaccRunnerHoursDefinition {
    version: number;
    /** Minutes after the qualifying minute in which an outcome counts. */
    horizon_min: number;
    /** Consecutive clock minutes a close must stay above a multiple for the token to have held it. */
    hold_min: number;
    /** The multiples of the qualifying close counted as held_2x, held_5x and held_10x. */
    thresholds: number[];
    /** Trades in the qualifying minute, over all of the token's launchpad pools quoted in SOL. */
    min_trades: number;
    /** Qualifying close times one billion tokens, in SOL. */
    min_mcap_sol: number;
    /** Hours after its last qualifying minute before a token can qualify again. */
    requalify_after_h: number;
}
/** One published UTC hour: the tokens that first qualified in it, and how many of them held 2x, 5x and 10x. */
export interface HaccRunnerHour {
    /** UTC start of the hour. */
    hour: string;
    eligible: number;
    held_2x: number;
    held_5x: number;
    held_10x: number;
}
/** The hourly series. An hour the tape does not cover is absent, never zero; a covered hour with no eligible token is a real zero. */
export interface HaccRunnerHours {
    definition: HaccRunnerHoursDefinition;
    /** End of the tape the newest published hour read: its start plus three hours. Null before any hour is published. */
    settled_through: string | null;
    /** Published hours, oldest first. */
    hours: HaccRunnerHour[];
}
/** One eligible token and how far it went inside the horizon. Multiples are of the qualifying close: price paths before costs, not fills. */
export interface HaccRunnerHourToken {
    mint: string;
    /** UTC start of the qualifying minute. */
    qualified_at: string;
    /** Kind of the pool that traded most in the qualifying minute. */
    venue: string;
    /** That pool; its close is the reference price. */
    pool: string;
    /** The qualifying close, SOL per token; times 1e9 it is the market cap the token qualified at, in SOL. */
    ref_price_sol: number;
    /** Trades in the qualifying minute. */
    trades: number;
    /** Highest low of any held window inside the horizon. Null when no window had a trade every minute. */
    best_multiple: number | null;
    /** Minutes from the qualifying minute's close to the close of the first window held above 2x. Null: not held. */
    minutes_to_2x: number | null;
    minutes_to_5x: number | null;
    minutes_to_10x: number | null;
    /** Lowest minute close inside the horizon. Null with no later trade. */
    worst_multiple: number | null;
    /** Last minute close inside the horizon. Null with no later trade. */
    last_multiple: number | null;
    /** UTC start of that last minute. */
    last_trade_at: string | null;
}
/** One page of tokens, with the counts over all of them. */
export interface HaccRunnerHourTokens {
    /** Eligible tokens over the hours named. */
    total: number;
    held_2x: number;
    held_5x: number;
    held_10x: number;
    /** Offset of the next page. Null on the last. */
    next_offset: number | null;
    /** By best_multiple, highest first and nulls last, then by qualified_at and mint. Failures included. */
    tokens: HaccRunnerHourToken[];
}
/** `GET /v1/flow/census`: one period of the SOL census, the newest written by default. */
export interface HaccFlowCensusParams {
    /** Default `day`. An hour stores its top 100 tokens, a day or a week its top 1,000. */
    period?: HaccFlowPeriod;
    /** The period's UTC start: `YYYY-MM-DDTHH` for an hour, `YYYY-MM-DD` for a day, the first of its seven days for a week. */
    start?: string;
    /** Rows by rank, default 100. `totals` covers every stored rank whatever this is. */
    limit?: number;
    chain?: HaccFlowChain;
}
/** A flow read's range of UTC days, the last seven by default. */
export interface HaccFlowDaysParams {
    from?: string;
    to?: string;
    chain?: HaccFlowChain;
}
/**
 * Summed over a set of tokens, and split by when the SOL came in against Candle Data's first live signal on
 * the token. `broad_sol` is `accumulated_sol` less what each token's top wallet supplied; every
 * `broad_` figure is null while the period is provisional, when only the accumulated ones are known.
 */
export interface HaccFlowSplit {
    tokens: number;
    /** Tokens with a live signal before the end of the period. */
    flagged_tokens: number;
    broad_sol: number | null;
    broad_after_signal_sol: number | null;
    /** Came in before the signal, on a token flagged later in the period. */
    broad_before_signal_sol: number | null;
    broad_never_flagged_sol: number | null;
    /** The same sums with the top wallets included. */
    accumulated_sol: number;
    after_signal_sol: number;
    /** Came in before the signal, on a token flagged later in the period. */
    before_signal_sol: number;
    never_flagged_sol: number;
}
/** The split as shares of `broad_sol` and, as `_all`, of `accumulated_sol` over the same tokens; null over nothing. */
export interface HaccFlowShares extends HaccFlowSplit {
    /** SOL recall: the share of broad SOL that came in after Candle Data's first live signal on the token. Null while provisional. */
    share_after_signal: number | null;
    share_before_signal: number | null;
    share_never_flagged: number | null;
    /** The same shares with the top wallets included, known while provisional. Not SOL recall. */
    share_after_signal_all: number | null;
    share_before_signal_all: number | null;
    share_never_flagged_all: number | null;
    /** The part of `accumulated_sol` that one wallet per token supplied. These tokens rank by broad SOL, so `gaining` has the whole market's. */
    share_top_wallet: number | null;
}
/** Every token that accumulated any SOL, before the cut to the stored ranks. */
export interface HaccFlowGaining {
    tokens: number;
    broad_sol: number | null;
    accumulated_sol: number;
    share_top_wallet: number | null;
}
export interface HaccFlowCensusRow {
    /** By `broad_sol`, or by `accumulated_sol` while the period is provisional. Under 0.01 SOL ranks nowhere. */
    rank: number;
    mint: string;
    symbol: string | null;
    name: string | null;
    /** `accumulated_sol` less `top_wallet_sol`, never below 0. Null while the period is provisional. */
    broad_sol: number | null;
    /**
     * The largest net buy of any one wallet over the period; it can pass `accumulated_sol` when others
     * sold. Several wallets of one person count apart. Null while the period is provisional.
     */
    top_wallet_sol: number | null;
    /** SOL that came in and stayed: the smaller of `inflow_sol` and `kept_sol`, never below 0. */
    accumulated_sol: number;
    /** Traders' buys minus their sells. */
    inflow_sol: number;
    /** SOL in the token's pools at the end minus at the start; liquidity moves count as well as trades. */
    kept_sol: number;
    peak_added_sol: number;
    reserve_start_sol: number;
    reserve_end_sol: number;
    lp_net_sol: number;
    /** Distinct buyers in the hour. For a day or a week, those of its busiest hour: a floor. */
    buyers: number;
    /** Seconds from launch to the end of the period; null when the age is not known. */
    age_s: number | null;
    venue: string;
    in_launch_census: boolean;
    /** Null when the census of launches did not measure the token. */
    low_start_runner: boolean | null;
    /** Candle Data's first live signal on the token, when it came before the end of the period. */
    first_signal_at: string | null;
    /** The part of `accumulated_sol` from the 5 minute mark after `first_signal_at`; can understate by up to 5 minutes of flow. */
    accumulated_after_signal_sol: number;
    /** The part of `broad_sol` from the same mark. */
    broad_after_signal_sol: number | null;
}
export interface HaccFlowCensus {
    chain: string;
    period: HaccFlowPeriod;
    period_start: string;
    period_end: string;
    computed_at: string;
    /** True while an hour behind these numbers is waiting to be rewritten by the current reducer: no `broad_` figure is known yet. */
    provisional: boolean;
    /** Hours of the period the source never published. */
    missing_hours: number;
    gaining: HaccFlowGaining;
    /** Gaining tokens left out: priced outside their pools, or given an impossible size by a pool quoted in another token. */
    excluded: {
        pegged: number;
        unpriced: number;
    };
    totals: HaccFlowSplit;
    rows: HaccFlowCensusRow[];
}
export interface HaccFlowTokenHour {
    hour: string;
    inflow_sol: number;
    kept_sol: number;
    buy_sol: number;
    sell_sol: number;
    lp_add_sol: number;
    lp_remove_sol: number;
    reserve_open_sol: number;
    reserve_close_sol: number;
    reserve_high_sol: number;
    reserve_low_sol: number;
    /** The pool reserve at each of the hour's twelve 5 minute marks; the last is the close. */
    reserve_5m_sol: number[];
    trades: number;
    buyers: number;
    sellers: number;
    pools: number;
    venue: string;
    cap_close_sol: number | null;
}
export interface HaccFlowTokenPlace {
    period: HaccFlowPeriod;
    period_start: string;
    rank: number;
    broad_sol: number | null;
    broad_after_signal_sol: number | null;
    accumulated_sol: number;
    accumulated_after_signal_sol: number;
    first_signal_at: string | null;
}
export interface HaccFlowToken {
    chain: string;
    mint: string;
    symbol: string | null;
    name: string | null;
    from: string;
    to: string;
    provisional: boolean;
    /** Why the census leaves this token out, or null. */
    excluded: HaccFlowPeggedReason | null;
    launched_at: string | null;
    in_launch_census: boolean;
    low_start_runner: boolean | null;
    first_signal_at: string | null;
    /** The range measured as one period; null when no hour of it has a row. */
    totals: {
        hours: number;
        inflow_sol: number;
        kept_sol: number;
        peak_added_sol: number;
        /**
         * Null when an hour the token traded in is provisional, which `provisional` (any hour of the range)
         * does not say by itself. Under 0.01 when the token kept no SOL (`accumulated_sol` is too), or when one wallet's net buys
         * cover all it kept: rounding can leave a few ten-thousandths there instead of 0.
         */
        broad_sol: number | null;
        top_wallet_sol: number | null;
        broad_after_signal_sol: number | null;
        accumulated_sol: number;
        accumulated_after_signal_sol: number;
        lp_net_sol: number;
    } | null;
    /** Oldest first; only hours that moved at least 5 SOL of trades or 2 SOL of reserve. */
    hours: HaccFlowTokenHour[];
    /**
     * The token's census places for periods that start in the range, newest first. Empty when it kept no
     * SOL, one wallet funded it, it ranked below the stored cut, or `excluded` is set.
     */
    census: HaccFlowTokenPlace[];
}
export interface HaccFlowRecall {
    chain: string;
    from: string;
    to: string;
    provisional: boolean;
    /** Every day's census in the range, pooled: a token counts once for each day it placed. */
    overall: {
        days: number;
        gaining: HaccFlowGaining;
    } & HaccFlowShares;
    by_age: Array<{
        age: HaccFlowAge;
    } & HaccFlowShares>;
    by_venue: Array<{
        venue: string;
    } & HaccFlowShares>;
    days: Array<{
        day: string;
        computed_at: string;
        provisional: boolean;
        missing_hours: number;
        gaining: HaccFlowGaining;
    } & HaccFlowShares>;
}
/** `GET /v1/wallet-clusters`: one day's clusters, largest first, or the one holding `wallet`. */
export interface HaccWalletClustersParams {
    chain?: HaccChain;
    as_of?: string;
    wallet?: string;
    min_size?: number;
    limit?: number;
    offset?: number;
}
export interface HaccWalletCluster extends HaccRecord {
    cluster_id: number;
    size: number;
    basis: string[];
    members: Array<{
        wallet_id: number;
        address: string;
        basis: string[];
    }>;
}
export interface HaccWalletClustersResponse extends HaccRecord {
    chain: string;
    as_of: string;
    build: HaccRecord;
    clusters: HaccWalletCluster[];
    next_offset: number | null;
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
export interface HaccMarketRegimeParams {
    chain?: HaccChain;
}
export interface HaccMetaClustersParams {
    chain?: HaccChain;
    window?: HaccMetaClusterWindow;
    min_cluster_size?: number;
    limit?: number;
}
export interface HaccLaunchMarksParams {
    mint?: string;
    offset_s?: HaccLaunchMarkOffset;
    pool?: string;
    coverage?: "full" | "partial";
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
}
export interface HaccHoodEquitySpreadsParams {
    symbol?: string;
    min_abs_spread_bps?: number;
    dislocated_only?: boolean;
    dislocation_threshold_bps?: number;
    hours?: number;
    include_history?: boolean;
    limit?: number;
}
export interface HaccHoodCrossChainFlowsParams {
    hours?: number;
    token?: string;
    exclude_payer_burst?: boolean;
    min_net_inflow_usd?: number;
    include_mirrors?: boolean;
    limit?: number;
}
export interface HaccHoodVenueMixParams {
    hours?: number;
    /** Convenience alias mapped to `hours` on the wire (`GET /v1/hood/venue-mix`). */
    window_hours?: number;
    token?: string;
    venue?: HaccHoodVenue;
    include_hooks?: boolean;
    limit?: number;
}
export interface HaccHoodPayerBurstDaysParams {
    asset?: string;
    state?: HaccPayerBurstState;
    from_day?: string;
    to_day?: string;
    days?: number;
    limit?: number;
    offset?: number;
}
export interface HaccLeaderboardPnlParams {
    chain?: HaccChain;
    days?: HaccLeaderboardWindow;
    /** Convenience alias mapped to `days` on the wire (`GET /v1/leaderboard/pnl`). */
    window_days?: HaccLeaderboardWindow;
    watch_level?: string | readonly string[];
    sort?: HaccLeaderboardSort;
    addresses?: readonly string[];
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
    /** Rows from any of these wallets, by Candle Data wallet id or address (up to 50 each). */
    wallet_ids?: readonly number[];
    addresses?: readonly string[];
    /** Rows whose wallet was in this group (a shared group or one of yours) when the signal fired. */
    group?: string;
    /** Rows whose wallet was a member of this slice of yours on the signal's UTC day. */
    slice_id?: number;
    /** Rows whose 24-hour peak multiple `path.max_x` is at least this. */
    min_max_x?: number;
}
export interface HaccAlphaExportParams {
    days?: number;
    from?: string;
    to?: string;
    format?: HaccAlphaExportFormat;
    chain?: HaccChain;
    source_kind?: string;
    pattern?: HaccSignalPattern;
    min_score_1h?: number;
    after_id?: number;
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
export interface HaccPitWalletOptions {
    chain?: HaccChain;
    /** An ISO date or date-time. A moment after now reads as now. */
    at?: string;
}
/**
 * The first-buyer tape as rows: exactly one of `mint` (that launch's first 20 buyers by rank) or
 * `wallet` (that trader's first-20 entries, newest first, paged by `cursor`). `chain` defaults from
 * the address (0x is hood); `at` reads the tape as of a past moment.
 */
export interface HaccFirstBuyersParams {
    mint?: string;
    wallet?: string;
    chain?: HaccChain;
    /** An ISO date or date-time. A moment after now reads as now. */
    at?: string;
    /** wallet only: the window's start, at most 90 days before `at` (default 30 days). */
    since?: string;
    /** wallet only: rows a page, 1 to 500 (default 100). */
    limit?: number;
    /** wallet only: the previous page's `next_cursor`, with the same wallet, chain, at and since. */
    cursor?: string;
}
export interface HaccDatasetsListParams {
    /** One day dataset's entry only (`ledger`, `alpha`, `launch_marks`, `first_buyers`, or a newer one). */
    dataset?: string;
    chain?: HaccChain;
}
/** `GET /v1/datasets?period=hour`: the flow tape's hour files, all of the plan's window by default. */
export interface HaccDatasetsHoursParams {
    /** One hour dataset's entry only (`flow_trades`, `flow_liquidity`, `flow_transfers`, `flow_pools`, or a newer one). */
    dataset?: string;
    chain?: HaccChain;
    /** Only hours of this UTC day, `YYYY-MM-DD`, or later. */
    from?: string;
    /** Only hours of this UTC day or earlier. */
    to?: string;
}
export interface HaccDatasetColumn {
    name: string;
    type: string;
    nullable: boolean;
    /** When the value first existed against the row's event, e.g. `emitted_at + 24h`. */
    known_at: string;
    /** True only for a column known at the event itself: the only kind safe as a model feature. */
    feature: boolean;
}
export interface HaccDatasetFile {
    chain: HaccChain;
    day: string;
    schema_version: string;
    rows: number;
    bytes: number;
    sha256: string;
    published_at: string;
    /** The download route, relative to the Candle Data URL. */
    url: string;
}
/** One hour file. An hour Candle Data's reducer rewrites is listed again with its new `reducer_version` and `sha256`. */
export interface HaccDatasetHourFile extends Omit<HaccDatasetFile, "day"> {
    /** The UTC hour, `YYYY-MM-DDTHH`. */
    hour: string;
    reducer_version: string;
}
/** One schema version of a dataset: the current one, or a superseded one with why and when its files leave. */
export interface HaccDatasetVersion {
    schema_version: string;
    status: "current" | "superseded" | (string & {});
    first_published_at: string;
    superseded_at: string | null;
    removed_after: string | null;
    /** One line: what the next version changed. Null on the current one. */
    reason: string | null;
}
export interface HaccDatasetEntry {
    dataset: string;
    /** The current version, whose columns `columns` lists. */
    schema_version: string;
    source: HaccRecord;
    event_column: string;
    chains: HaccChain[];
    /** The current version first, then each superseded one. */
    versions?: HaccDatasetVersion[];
    columns: HaccDatasetColumn[];
    files: HaccDatasetFile[];
}
/** `GET /v1/datasets`: every settled day file in the caller's plan window. */
export interface HaccDatasetManifest {
    plan: string;
    window_days: number;
    today: string;
    oldest_day: string;
    newest_settled_day: string;
    issues_per_file_per_day: number;
    export_pages_spent: number;
    note: string;
    /** The datasets `datasets.hours` lists instead, and the plans that read them. */
    hour_datasets?: {
        datasets: string[];
        plans: string[];
        url: string;
    };
    datasets: HaccDatasetEntry[];
}
export interface HaccDatasetHourEntry extends Omit<HaccDatasetEntry, "files"> {
    files: HaccDatasetHourFile[];
}
/** `GET /v1/datasets?period=hour`: the flow tape's hour files in the caller's plan window. */
export interface HaccDatasetHourManifest {
    plan: string;
    period: "hour";
    window_days: number;
    today: string;
    oldest_day: string;
    /** The newest hour a file could be listed for; it has not ended yet, so the newest listed one is behind it. */
    newest_hour: string;
    issues_per_file_per_day: number;
    export_pages_spent: number;
    note: string;
    datasets: HaccDatasetHourEntry[];
}
/** One file, named by its UTC `day` (`YYYY-MM-DD`) or, for a flow tape dataset, its UTC `hour` (`YYYY-MM-DDTHH`). */
export type HaccDatasetFileParams = {
    dataset: string;
    chain: HaccChain;
    /** A schema version the manifest lists; default the newest one that has the file. */
    schema_version?: string;
} & ({
    day: string;
    hour?: undefined;
} | {
    hour: string;
    day?: undefined;
});
export type HaccDatasetDownloadParams = HaccDatasetFileParams & {
    /** The manifest's sha256 for the file. A body that hashes to anything else is refused. */
    sha256?: string;
};
interface HaccDatasetFileFacts {
    dataset: string;
    chain: HaccChain;
    /** The file's UTC day; for an hour file, the day its hour is in. */
    day: string;
    /** An hour file's UTC hour. */
    hour?: string;
    schema_version: string | null;
    /** The reducer that wrote an hour file. */
    reducer_version?: string;
    rows: number | null;
}
/** One verified file: `data` hashes to `sha256`, which matched the manifest's (or the response's) sha256. */
export interface HaccDatasetDownload extends HaccDatasetFileFacts {
    sha256: string;
    data: Uint8Array;
}
/** One file as it arrives. Nothing here hashes `body`: hash what you keep and compare it with the manifest's sha256. */
export interface HaccDatasetStream extends HaccDatasetFileFacts {
    /** The sha256 Candle Data says the body has. */
    sha256: string | null;
    bytes: number | null;
    /** Throws when the connection drops, stalls or ends short of `bytes`. */
    body: AsyncIterable<Uint8Array>;
}
/** Whether a personal Candle Data follow is currently active on live ingest or paused. */
export type HaccFollowHeat = "live" | "paused";
/** Why a personal Candle Data follow is paused rather than live on ingest. */
export type HaccFollowPausedReason = "capacity" | "budget" | "plan" | "plumbing";
/** One personal follow row returned by `GET /v1/me/follows` or `POST /v1/me/follows`. */
export interface HaccFollowRow extends HaccRecord {
    id: number;
    user_address: string;
    wallet_id: number;
    chain: HaccChain;
    address: string;
    heat: HaccFollowHeat;
    paused_reason: HaccFollowPausedReason | null;
    paused_at: string | null;
    created_at: string;
}
/** `GET /v1/me/follows`. */
export interface HaccMeFollowsListResponse extends HaccRecord {
    follows: HaccFollowRow[];
}
/** `POST /v1/me/follows` input. */
export interface HaccCreateFollowInput {
    chain: HaccChain;
    address: string;
}
/** `POST /v1/me/follows` response (`201` with `already: false`, or `200` with `already: true`). */
export interface HaccCreateFollowResponse extends HaccRecord {
    follow: HaccFollowRow;
    already: boolean;
}
/** One used/cap counter in `GET /v1/me/limits`. */
export interface HaccAccountLimitCounter {
    cap: number;
    used: number;
}
/**
 * `GET /v1/me/limits`: effective account plan and caps (Pro defaults to 25 follows, Max to 1,000,
 * Free to 0, plus any per-account override). Available to any production `cndl_live_` key, Free included.
 */
export interface HaccMeLimits extends HaccRecord {
    plan: string;
    follows: HaccAccountLimitCounter;
    rules: HaccAccountLimitCounter;
    groups: HaccAccountLimitCounter;
    group_wallets: {
        cap: number;
    };
}
/** Maximum rows per `GET /v1/me/signals` page. */
export declare const HACC_ME_SIGNALS_LIMIT_MAX = 200;
/** `GET /v1/me/signals` query parameters. */
export interface HaccMeSignalsParams {
    after?: number;
    limit?: number;
}
/** `GET /v1/me/signals` response. */
export interface HaccMeSignalsResponse extends HaccRecord {
    signals: HaccRecord[];
    next_after: number | null;
}
/** Distinct delivery guarantees across Candle Data activity surfaces (Phase 3A). */
export interface CandleActivityDeliveryMode {
    mode: "list" | "sse" | "ws" | "datasets";
    paths: readonly string[];
    resumeCursor: string;
    guarantee: string;
    recommendedFor: string;
}
/**
 * Shared delivery-guarantee definitions for following activity across SDK, CLI, and MCP.
 * Keeps list polling, resumable SSE, raw WebSocket frames, and settled Parquet files distinct.
 */
export declare const CANDLE_ACTIVITY_DELIVERY_MODES: readonly CandleActivityDeliveryMode[];
export interface HaccClient {
    signals: {
        list(params?: HaccSignalsListParams): Promise<HaccSignalsListResponse>;
        risk(params?: HaccSignalsRiskParams): Promise<HaccRecord>;
        scores(params?: HaccSignalsScoresParams): Promise<HaccRecord>;
        tradeSignals(params?: HaccTradeSignalsParams): Promise<HaccRecord>;
        catalog(params?: HaccSignalsCatalogParams): Promise<HaccSignalCatalogResponse>;
        stream(opts?: HaccSignalsStreamOptions): AsyncIterable<HaccSignalStreamEvent>;
        /** Each pattern's last-24h health and every invariant on it; `ok` is false while any is red. */
        health(): Promise<HaccRecord>;
        /**
         * The scorecard cube: per cell and measure, the conservative lift against the matched baseline (or, on
         * hit cells, the difference of hit shares), with trial counts per measure.
         */
        scorecard(params?: HaccScorecardParams): Promise<HaccScorecardResponse>;
    };
    slices: {
        create(input: HaccSliceCreateInput): Promise<HaccRecord>;
        /** A dry run: members and untracked members a slice would hold; stores nothing and counts no trial. */
        count(input: HaccSliceCountInput): Promise<HaccSliceCount>;
        list(): Promise<HaccRecord>;
        get(id: number, opts?: {
            at?: string;
        }): Promise<HaccRecord>;
        delete(id: number): Promise<HaccRecord>;
        coverage(id: number, opts?: {
            from?: string;
            to?: string;
        }): Promise<HaccRecord>;
        /** Queues the slice's entry rule as a replay (202 `{ job_id, slice_id, sizing, poll }`); poll with the lab client. */
        backtest(id: number, input: HaccSliceBacktestInput): Promise<HaccRecord>;
        /** The slice on the scorecard cube; every read is a counted trial of the cube's round. */
        scorecard(id: number): Promise<HaccRecord>;
        /** Saves the slice as your user group and follows its members (Candle accounts); `refused` names each member not followed, with why. */
        live(id: number, opts?: {
            group_name?: string;
        }): Promise<HaccRecord>;
        /** The live slice's signals: your personal stream filtered to the slice's group. */
        stream(id: number, opts?: HaccSliceStreamOptions): AsyncIterable<HaccSignalStreamEvent>;
    };
    groups: {
        /** Candle Data's shared wallet groups: public, pro and max tiers. A user group is never listed here; see `mine`. */
        list(params?: HaccGroupsListParams): Promise<HaccRecord>;
        get(id: number): Promise<HaccRecord>;
        /** Your own user groups (a live slice's group among them), each with its wallets: `{ groups }`. */
        mine(): Promise<HaccRecord>;
    };
    /** Point-in-time wallet data: what Candle Data knew about a wallet at a past moment, and what a predicate is written against. */
    pit: {
        /** The wallet attribute catalogue, the quantile slice settings, and how far back each history reaches. */
        attributes(): Promise<HaccRecord>;
        /** One wallet's attributes and quantile slices as of `at` (default now); `chain` defaults from the address. */
        wallet(address: string, opts?: HaccPitWalletOptions): Promise<HaccRecord>;
        /**
         * A launch's first 20 buyers, or a trader's first-20 entries a page at a time:
         * `{ chain, as_of, mint | wallet, since?, entries, next_cursor, tape }`. A peak shows once its
         * launch settles (24 h), and stays null for launches live before 2026-12-08.
         */
        firstBuyers(params: HaccFirstBuyersParams): Promise<HaccRecord>;
    };
    /**
     * Settled history as files: one Parquet file per dataset, chain and UTC day. Day D publishes at
     * D+2 00:40 UTC or later and is never rewritten. The flow tape's datasets are one file per UTC
     * hour (Max and lab keys), published within about an hour of the hour's end and listed again with a new
     * sha256 when the reducer rewrites it. Downloads spend no export pages; Candle Data issues one file to an
     * account at most `issues_per_file_per_day` times a UTC day.
     */
    datasets: {
        /** The day files in your plan's window (Max 90 days, Pro 30), with each column's `known_at`. */
        list(params?: HaccDatasetsListParams): Promise<HaccDatasetManifest>;
        /** The flow tape's hour files in your plan's window (Max 90 days), with each column's `known_at`. */
        hours(params?: HaccDatasetsHoursParams): Promise<HaccDatasetHourManifest>;
        /** One day or hour file, read whole and checked against its sha256; a mismatch or a cut-off body throws. */
        download(params: HaccDatasetDownloadParams): Promise<HaccDatasetDownload>;
        /** One day or hour file as it arrives, for writing a large one to disk: an hour of `flow_trades` is 30 to 120 MB. */
        open(params: HaccDatasetFileParams): Promise<HaccDatasetStream>;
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
        regime(params?: HaccMarketRegimeParams): Promise<HaccRecord>;
        regimeHistory(params?: HaccRegimeHistoryParams): Promise<HaccRecord>;
        metaClusters(params?: HaccMetaClustersParams): Promise<HaccRecord>;
        launchMarks(params?: HaccLaunchMarksParams): Promise<HaccRecord>;
        tokenLaunchMarks(mint: string): Promise<HaccRecord>;
        holderQuality(mint: string): Promise<HaccRecord>;
        /**
         * Runner hours (Pro and Max, Solana): how many launchpad tokens became eligible in each published
         * UTC hour and how many of them held 2x, 5x and 10x, over `weeks` weeks ending at the newest
         * hour. Candle Data checks the parameters; its refusal comes back as a `HaccApiError` carrying its `error` text.
         */
        runnerHours(params?: HaccRunnerHoursParams): Promise<HaccRunnerHours>;
        /** Every eligible token of the hours named, runners and failures alike, best first; pass `next_offset` back as `offset`. */
        runnerHourTokens(params: HaccRunnerHourTokensParams): Promise<HaccRunnerHourTokens>;
    };
    hood: {
        equitySpreads(params?: HaccHoodEquitySpreadsParams): Promise<HaccRecord>;
        crossChainFlows(params?: HaccHoodCrossChainFlowsParams): Promise<HaccRecord>;
        venueMix(params?: HaccHoodVenueMixParams): Promise<HaccRecord>;
        payerBurstDays(params?: HaccHoodPayerBurstDaysParams): Promise<HaccRecord>;
    };
    wallet: {
        leaderboardPnl(params?: HaccLeaderboardPnlParams): Promise<HaccRecord>;
        tokenPnl(address: string, wallets: readonly string[], opts?: {
            chain?: HaccChain;
        }): Promise<HaccRecord>;
        /**
         * One day's wallet clusters, largest first, or with `wallet` the one cluster holding it (404
         * when the wallet is in no cluster that day). A signal's `cluster_id` names one of these.
         */
        clusters(params?: HaccWalletClustersParams): Promise<HaccWalletClustersResponse>;
    };
    /** Runner scores (Pro and Max, Solana): who is early to launches that ran, and what following them paid. */
    runners: {
        /** The top of one day's ranking (default the newest day), eligible wallets by rank, with the day's book. */
        scores(params?: HaccRunnerScoresParams): Promise<HaccRunnerScoresResponse>;
        /** One wallet's daily scores over a window (default the last 30 days): its rank, early buys and early wins. */
        wallet(address: string, params?: HaccRunnerWindowParams): Promise<HaccRunnerWalletResponse>;
        /** Recall of low-start runners by launch day, and pooled over the window (default the last 7 days). */
        recall(params?: HaccRunnerRecallParams): Promise<HaccRunnerRecallResponse>;
        /** The stored weekly re-rank by list, pooled, with the stored score-basis decision (default the newest week). */
        rerank(params?: HaccRunnerRerankParams): Promise<HaccRunnerRerankResponse>;
    };
    /**
     * The SOL census over every pool trade on the flow tape (Pro and Max, Solana): which tokens took
     * SOL in and kept it, and how much of it came in after Candle Data's first live signal.
     */
    flow: {
        /** One hour, day or week, tokens ranked by broad SOL (default the newest day, 100 rows). */
        census(params?: HaccFlowCensusParams): Promise<HaccFlowCensus>;
        /** One token's hours over at most 35 UTC days (default the last 7), with its census places. */
        token(mint: string, params?: HaccFlowDaysParams): Promise<HaccFlowToken>;
        /**
         * SOL recall over at most 120 UTC days (default the 7 to the newest): the share of the broad
         * SOL of each day's census tokens that came in after Candle Data's first live signal on the token. Not
         * `runners.recall`, which counts launches flagged, not SOL.
         */
        recall(params?: HaccFlowDaysParams): Promise<HaccFlowRecall>;
    };
    lab: {
        ledgerExport(params?: HaccLedgerExportParams): Promise<HaccRecord>;
        alphaExport(params?: HaccAlphaExportParams): Promise<HaccAlphaExportResponse>;
        alphaExportLines(params?: Omit<HaccAlphaExportParams, "format">): AsyncIterable<HaccRecord>;
        /**
         * One page of launch marks with their outcomes, oldest first:
         * `{ schema_version, rows, row_count, truncated, next_after_at?, next_after_mint? }`.
         * Pass `next_after_at` and `next_after_mint` back as `after_at` and `after_mint` while `truncated`.
         */
        launchMarksExport(params?: HaccLaunchMarksExportParams): Promise<HaccLaunchMarksExportPage>;
    };
    /** Personal Candle Data account limits, followed wallets, and personal alert-rule signals. */
    me: {
        /** Effective plan and caps (`GET /v1/me/limits`). Works for any production key, Free included. */
        limits(): Promise<HaccMeLimits>;
        /** Personal followed wallets (`candle_follows`, Pro/Max with production key). */
        follows: {
            list(): Promise<HaccMeFollowsListResponse>;
            add(input: HaccCreateFollowInput): Promise<HaccCreateFollowResponse>;
            remove(id: number): Promise<void>;
        };
        /** Poll personal alert-rule signals (`GET /v1/me/signals`, Pro/Max). */
        signals(params?: HaccMeSignalsParams): Promise<HaccMeSignalsResponse>;
    };
}
export declare function isHaccChain(value: unknown): value is HaccChain;
export declare function isHaccRiskPattern(value: unknown): value is HaccRiskPattern;
export declare function isHaccSignalPattern(value: unknown): value is HaccSignalPattern;
export declare function isHaccCatalogPattern(value: unknown): value is HaccCatalogPattern;
export declare function isHaccRiskSeverity(value: unknown): value is HaccRiskSeverity;
export declare function isHaccStreamExcludeFlag(value: unknown): value is HaccStreamExcludeFlag;
export declare function isHaccMetaClusterWindow(value: unknown): value is HaccMetaClusterWindow;
export declare function isHaccLaunchMarkOffset(value: unknown): value is HaccLaunchMarkOffset;
export declare function isHaccPayerBurstState(value: unknown): value is HaccPayerBurstState;
export declare function isHaccHoodVenue(value: unknown): value is HaccHoodVenue;
export declare function isHaccLeaderboardWindow(value: unknown): value is HaccLeaderboardWindow;
export declare function isHaccLeaderboardSort(value: unknown): value is HaccLeaderboardSort;
export declare function isHaccTradeSignalStatus(value: unknown): value is HaccTradeSignalStatus;
export declare function isHaccTradeSignalSide(value: unknown): value is HaccTradeSignalSide;
export declare function isHaccAlphaExportFormat(value: unknown): value is HaccAlphaExportFormat;
export declare function isHaccScorecardStatus(value: unknown): value is HaccScorecardStatus;
export declare function isHaccScorecardHorizon(value: unknown): value is HaccScorecardHorizon;
export declare function isHaccScorecardEntry(value: unknown): value is HaccScorecardEntry;
export declare function isHaccScorecardMeasure(value: unknown): value is HaccScorecardMeasure;
export declare function isHaccScorecardVeto(value: unknown): value is HaccScorecardVeto;
export declare function isHaccRiskRole(value: unknown): value is HaccRiskRole;
export declare function isHaccGroupSort(value: unknown): value is HaccGroupSort;
export declare function isHaccSignalEventKind(value: unknown): value is HaccSignalEventKind;
export declare function isHaccSignalQuality(value: unknown): value is HaccSignalQuality;
export declare function isHaccSignalOrder(value: unknown): value is HaccSignalOrder;
export declare function isHaccSignalAge(value: unknown): value is HaccSignalAge;
export declare function isHaccSignalCollapse(value: unknown): value is HaccSignalCollapse;
export declare function isHaccRunnerRecallSet(value: unknown): value is HaccRunnerRecallSet;
export interface ResolveCandleDataUrlOptions {
    /** Explicit Candle Data base URL (highest priority when non-empty). */
    apiUrl?: string;
    /** Environment map to read (`CANDLE_DATA_URL` -> `CANDLE_HACC_URL` -> `HACC_API_URL`). */
    env?: Record<string, string | undefined>;
}
/**
 * Resolves the Candle Data base URL in precedence order:
 * explicit `apiUrl` -> `CANDLE_DATA_URL` -> `CANDLE_HACC_URL` -> `HACC_API_URL` -> `CANDLE_DATA_DEFAULT_URL`.
 * Does not read `process.env` implicitly; pass `env` when opting into environment resolution.
 */
export declare function resolveCandleDataUrl(options?: ResolveCandleDataUrlOptions): string;
/** Resolves the Candle Data base URL override from environment variables (CANDLE_DATA_URL, CANDLE_HACC_URL, then HACC_API_URL). */
export declare function resolveHaccApiUrl(env: Record<string, string | undefined>): string | undefined;
/** Parses one SSE or WS payload into a typed `HaccSignalStreamEvent`. */
export declare function parseSignalStreamPayload(eventName: string | undefined, rawData: string, eventId?: string): HaccSignalStreamEvent | null;
/** Incremental SSE frame parser over a ReadableStream<Uint8Array>. */
export declare function parseSseStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncIterable<HaccSignalStreamEvent>;
/** Incremental NDJSON line parser over a ReadableStream<Uint8Array>. */
export declare function parseNdjsonStream(body: ReadableStream<Uint8Array>): AsyncIterable<HaccRecord>;
export declare function createHaccClient(options: HaccClientOptions): HaccClient;
export {};
//# sourceMappingURL=hacc.d.ts.map