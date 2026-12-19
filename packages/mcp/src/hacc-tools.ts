/**
 * Full Candle Data intelligence, signals, preflight and dataset export MCP tools (Waves 2 + 3):
 * - `candle_signals` (`GET /v1/signals`, `/v1/signals/risk`, `/v1/signals/scores`, `/v1/trade-signals`,
 *   `/v1/signals/health`, `/v1/signals/scorecard`)
 * - `candle_signal_catalog` (`GET /v1/signals/catalog`)
 * - `candle_preflight` (`GET /v1/preflight/:chain/:mint` or `POST /v1/preflight/batch` <= 50)
 * - `candle_market_intel` (prices, tokens_batch, developer_trades, risk_report, trade_fee,
 *   clusters, leaderboard_pnl, token_pnl, regime, meta_clusters, hood_equities, hood_flows,
 *   hood_venues, hood_payer_bursts, launch_marks, holder_quality, regime_history, groups, group,
 *   my_groups, pit_attributes, pit_wallet, first_buyers, wallet_clusters, the runner kinds, runner
 *   hours (`GET /v1/market/runner-hours` and `/v1/market/runner-hours/tokens`) and the flow kinds:
 *   `GET /v1/flow/census`, `/v1/flow/token/:mint`, `/v1/flow/recall`)
 * - `candle_lab_export` (`GET /v1/strategy-lab/ledger-export`, `/alpha-export`, `/launch-marks-export`,
 *   or `/v1/datasets`, the manifest of day files or of the flow tape's hour files: their download
 *   routes, never a file's bytes)
 * - `candle_slices` (`/v1/slices`: create, list, get, coverage, scorecard, backtest, live, delete)
 *
 * Local only, like the strategy lab and signal record tools: the hosted server never registers
 * these handlers, which send the member's own key. A hosted Candle Data read goes through Candle's
 * own delegate key instead (`apps/api/src/mcp/candle-data.ts`), never through a member's key.
 * Uses `../../sdk/src/hacc`, the shared dependency-free Candle Data leaf module.
 */
import { z } from "zod"
import {
  CANDLE_DATA_DEFAULT_URL,
  createHaccClient,
  HACC_BATCH_MAX,
  HACC_CATALOG_PATTERNS,
  HACC_CHAINS,
  HACC_DATASETS,
  HACC_EXPORT_MAX_DAYS,
  HACC_FLOW_PERIODS,
  HACC_FLOW_RECALL_MAX_DAYS,
  HACC_FLOW_TOKEN_MAX_DAYS,
  HACC_GROUP_SORTS,
  HACC_HOOD_VENUES,
  HACC_HOUR_DATASETS,
  HACC_LEADERBOARD_SORTS,
  HACC_LEDGER_EXPORT_LIMIT_MAX,
  HACC_LEDGER_EXPORT_MAX_X_MAX,
  HACC_LEDGER_EXPORT_WALLETS_MAX,
  HACC_META_CLUSTER_WINDOWS,
  HACC_PAYER_BURST_STATES,
  HACC_PIT_ADDRESS_MAX,
  HACC_PIT_ADDRESS_MIN,
  HACC_RISK_SEVERITIES,
  HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX,
  HACC_RUNNER_HOURS_MAX,
  HACC_RUNNER_HOURS_WEEKS_DEFAULT,
  HACC_RUNNER_HOURS_WEEKS_MAX,
  HACC_RUNNER_LIST_NAME_MAX,
  HACC_RUNNER_RECALL_SETS,
  HACC_RUNNER_TOP_LIMIT_MAX,
  HACC_SCALE_OUT_MAX_STEPS,
  HACC_SCORECARD_ENTRIES,
  HACC_SCORECARD_HORIZONS,
  HACC_SCORECARD_MEASURES,
  HACC_SCORECARD_STATUSES,
  HACC_SCORECARD_VETOES,
  HACC_SIGNAL_AGES,
  HACC_SIGNAL_COLLAPSES,
  HACC_SIGNAL_EVENT_KINDS,
  HACC_SIGNAL_ORDERS,
  HACC_SIGNAL_PATTERNS,
  HACC_SIGNAL_QUALITIES,
  HACC_SIGNALS_LIMIT_MAX,
  HACC_SIGNALS_LIST_PARAMS,
  HACC_SLICE_COVERAGE_MAX_DAYS,
  HACC_SLICE_WALLET_CAP,
  HACC_STREAM_EXCLUDE_FLAGS,
  HACC_TRADE_SIGNAL_SIDES,
  HACC_TRADE_SIGNAL_STATUSES,
  HaccApiError,
  type HaccCatalogPattern,
  type HaccChain,
  type HaccClient,
  type HaccFlowChain,
  type HaccHoodVenue,
  type HaccLeaderboardSort,
  type HaccLeaderboardWindow,
  type HaccMetaClusterWindow,
  type HaccPayerBurstState,
  type HaccRiskPattern,
  type HaccRiskSeverity,
  type HaccSignalPattern,
  type HaccSignalsListParams,
  type HaccStreamExcludeFlag,
  type HaccTradeSignalSide,
  type HaccTradeSignalStatus,
  HaccValidationError,
  isHaccLeaderboardWindow,
  isHaccRiskPattern,
  PaymentRequiredError,
  resolveCandleDataUrl,
} from "../../sdk/src/hacc"
import type { RequestConfig } from "./client"
import type { FetchLike } from "./orchestrate"

export type HaccToolName =
  | "candle_signals"
  | "candle_signal_catalog"
  | "candle_preflight"
  | "candle_market_intel"
  | "candle_lab_export"
  | "candle_slices"

export interface HaccToolResult {
  text: string
  isError: boolean
}

export const HACC_PRODUCTION_KEY_MESSAGE =
  "Candle Data tools need a production agent key. Create one with `candle keys create`."

const KEY_NOTE = ` Needs a production agent key (cndl_live_), sent to Candle Data as a Bearer; read-only. Optional CANDLE_DATA_URL / CANDLE_HACC_URL overrides ${CANDLE_DATA_DEFAULT_URL} (https only).`

const chainEnum = z.enum(HACC_CHAINS as unknown as [HaccChain, ...HaccChain[]])
const signalPatternEnum = z.enum(HACC_SIGNAL_PATTERNS as unknown as [HaccSignalPattern, ...HaccSignalPattern[]])
const catalogPatternEnum = z.enum(HACC_CATALOG_PATTERNS as unknown as [HaccCatalogPattern, ...HaccCatalogPattern[]])
const riskSeverityEnum = z.enum(HACC_RISK_SEVERITIES as unknown as [HaccRiskSeverity, ...HaccRiskSeverity[]])
const streamExcludeFlagEnum = z.enum(
  HACC_STREAM_EXCLUDE_FLAGS as unknown as [HaccStreamExcludeFlag, ...HaccStreamExcludeFlag[]],
)
const tradeSignalStatusEnum = z.enum(
  HACC_TRADE_SIGNAL_STATUSES as unknown as [HaccTradeSignalStatus, ...HaccTradeSignalStatus[]],
)
const tradeSignalSideEnum = z.enum(
  HACC_TRADE_SIGNAL_SIDES as unknown as [HaccTradeSignalSide, ...HaccTradeSignalSide[]],
)
const metaClusterWindowEnum = z.enum(
  HACC_META_CLUSTER_WINDOWS as unknown as [HaccMetaClusterWindow, ...HaccMetaClusterWindow[]],
)
const hoodVenueEnum = z.enum(HACC_HOOD_VENUES as unknown as [HaccHoodVenue, ...HaccHoodVenue[]])
const payerBurstStateEnum = z.enum(
  HACC_PAYER_BURST_STATES as unknown as [HaccPayerBurstState, ...HaccPayerBurstState[]],
)
const leaderboardSortEnum = z.enum(HACC_LEADERBOARD_SORTS as unknown as [HaccLeaderboardSort, ...HaccLeaderboardSort[]])

export const HACC_SIGNALS_MODES = ["list", "risk", "scores", "trade_signals", "health", "scorecard"] as const
export type HaccSignalsMode = (typeof HACC_SIGNALS_MODES)[number]

export const HACC_MARKET_INTEL_KINDS = [
  "prices",
  "tokens_batch",
  "developer_trades",
  "risk_report",
  "trade_fee",
  "clusters",
  "leaderboard_pnl",
  "token_pnl",
  "regime",
  "meta_clusters",
  "hood_equities",
  "hood_flows",
  "hood_venues",
  "hood_payer_bursts",
  "launch_marks",
  "holder_quality",
  "regime_history",
  "groups",
  "group",
  "my_groups",
  "pit_attributes",
  "pit_wallet",
  "first_buyers",
  "wallet_clusters",
  "runner_scores",
  "runner_wallet",
  "runner_recall",
  "runner_rerank",
  "runner_hours",
  "runner_hour_tokens",
  "flow_census",
  "flow_token",
  "flow_recall",
] as const
export type HaccMarketIntelKind = (typeof HACC_MARKET_INTEL_KINDS)[number]

export const HACC_SLICE_ACTIONS = [
  "create",
  "count",
  "list",
  "get",
  "coverage",
  "scorecard",
  "backtest",
  "live",
  "delete",
] as const
export type HaccSliceAction = (typeof HACC_SLICE_ACTIONS)[number]

const enumOf = <T extends string>(values: readonly T[]) => z.enum(values as unknown as [T, ...T[]])
const isoTime = z.string().datetime({ offset: true })

export const haccShapes = {
  candle_signals: {
    mode: z
      .enum(HACC_SIGNALS_MODES as unknown as [HaccSignalsMode, ...HaccSignalsMode[]])
      .optional()
      .describe(
        "Query mode: list (default, /v1/signals), risk (negative/abstain risk signals, /v1/signals/risk), scores (calibrated ML scores, /v1/signals/scores), trade_signals (curated analyst calls, /v1/trade-signals), health (each pattern's health and the red invariants, /v1/signals/health), or scorecard (the scorecard cube: run, trial counts and cells, /v1/signals/scorecard)",
      ),
    pattern: signalPatternEnum
      .optional()
      .describe(
        "Signal pattern filter (supports all 21 Wave 2 + Wave 3 patterns; risk mode takes the 8 risk patterns)",
      ),
    chain: chainEnum.optional().describe("Chain filter: solana or hood"),
    group: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe("Wallet group filter (mode=list); for a Candle account, one of its own user groups too"),
    slice: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "mode=list: signals from one of your own wallet slices (candle_slices), the last 24 hours unless since",
      ),
    asset: z.string().min(1).optional().describe("Asset id or mint (mode=list, risk or trade_signals)"),
    min_score_1h: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe("Minimum 1h scorer probability 0 to 1 (mode=list or scores)"),
    exclude_flags: z
      .array(streamExcludeFlagEnum)
      .min(1)
      .optional()
      .describe(
        "mode=list or risk: drop a signal when a named flag was known true at it. A flag not known then keeps the signal and is named in its context.unknown; to drop those too, keep a row only when the flag is in neither context.flags nor context.unknown",
      ),
    severity: riskSeverityEnum.optional().describe("Risk severity filter for mode=risk (medium, high, critical)"),
    signal_id: z.number().int().positive().optional().describe("Specific signal id for mode=scores"),
    model_version: z.string().min(1).max(80).optional().describe("ML model version filter for mode=scores"),
    status: tradeSignalStatusEnum
      .optional()
      .describe("Call status filter for mode=trade_signals (open, consumed, expired)"),
    side: tradeSignalSideEnum.optional().describe("Call side filter for mode=trade_signals (buy, sell)"),
    source_agent: z.string().min(1).max(80).optional().describe("Source analyst agent filter for mode=trade_signals"),
    asset_address: z.string().min(1).optional().describe("Asset address filter for mode=trade_signals"),
    after_id: z
      .union([z.string().min(1), z.number().int().positive()])
      .optional()
      .describe("Resume cursor signal id (mode=list or risk)"),
    since: z.string().min(1).optional().describe("Start timestamp (ISO 8601)"),
    until: z.string().min(1).optional().describe("End timestamp (ISO 8601)"),
    group_by: z.enum(["token"]).optional().describe("One row per token instead of listing signals (mode=list)"),
    rank_by: z
      .enum(["wallets_effective"])
      .optional()
      .describe("Rank tokens by effective wallets (mode=list; implies group_by token)"),
    rule_id: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        "One rule's scorecard cells (mode=scorecard): from run.rule_axis.from_round, confluence, exit_confluence and distribution cells are each one rule's, named in rule_id and rule_name",
      ),
    wallet_group: z.string().min(1).max(120).optional().describe("Scorecard cube wallet group (mode=scorecard)"),
    age_band: z.string().min(1).max(40).optional().describe("Scorecard cube token age band (mode=scorecard)"),
    mcap_band: z.string().min(1).max(40).optional().describe("Scorecard cube market-cap band (mode=scorecard)"),
    horizon: enumOf(HACC_SCORECARD_HORIZONS).optional().describe("Scorecard cube horizon (mode=scorecard)"),
    entry: enumOf(HACC_SCORECARD_ENTRIES).optional().describe("Scorecard cube entry delay (mode=scorecard)"),
    measure: enumOf(HACC_SCORECARD_MEASURES)
      .optional()
      .describe(
        "Scorecard cube measure (mode=scorecard): lift, avoided_loss, or engine 4's hit_5x, hit_20x (differences of hit shares, not returns), trail or veto; run.tested_by_measure says which are counted trials this round",
      ),
    veto: enumOf(HACC_SCORECARD_VETOES)
      .optional()
      .describe("One risk pattern's veto cells only (mode=scorecard), or farm_ring_detected:older"),
    cell_status: enumOf(HACC_SCORECARD_STATUSES)
      .optional()
      .describe(
        "Scorecard cube cell status: proven, candidate, failed_confirmation, retired (its rule stopped or was redefined before a confirmation week could test it), unproven or untested",
      ),
    offset: z.number().int().min(0).optional().describe("Rows to skip (mode=list or scorecard)"),
    quality: enumOf(HACC_SIGNAL_QUALITIES)
      .optional()
      .describe(
        "Signal feed quality tier (mode=list): curated, the default for public keys, or all. curated keeps a new_ticker signal that is not a burst and whose wallet is in a group outside the machine-built ones and does not carry the low-signal label, and does not read a wallet's rank",
      ),
    event_kind: z
      .array(enumOf(HACC_SIGNAL_EVENT_KINDS))
      .min(1)
      .optional()
      .describe(`Only signals fired by these event kinds (mode=list): ${HACC_SIGNAL_EVENT_KINDS.join(", ")}`),
    after: z.string().min(1).optional().describe("Signals after this ISO time (mode=list)"),
    order: enumOf(HACC_SIGNAL_ORDERS).optional().describe("asc or desc by time (mode=list)"),
    min_mcap_usd: z.number().positive().optional().describe("Market cap at the signal at least this, USD (mode=list)"),
    max_mcap_usd: z.number().positive().optional().describe("Market cap at the signal at most this, USD (mode=list)"),
    min_age_minutes: z
      .number()
      .min(0)
      .optional()
      .describe("Token age at the signal at least this, minutes (mode=list)"),
    max_age_minutes: z.number().min(0).optional().describe("Token age at the signal at most this, minutes (mode=list)"),
    age: enumOf(HACC_SIGNAL_AGES).optional().describe("Token age band at the signal (mode=list)"),
    venues: z.array(z.string().min(1)).min(1).optional().describe("Only tokens launched on these venues (mode=list)"),
    exclude_venues: z
      .array(z.string().min(1))
      .min(1)
      .optional()
      .describe("Drop tokens launched on these venues (mode=list; not with venues)"),
    with_scores: z.boolean().optional().describe("Attach each signal's latest score_1h (mode=list)"),
    collapse: enumOf(HACC_SIGNAL_COLLAPSES)
      .optional()
      .describe(
        "cluster: the first signal per token per wallet cluster, over the last 24 hours unless since or after (mode=list; not with group_by, rank_by or after_id). Every row carries cluster_id and cluster_size",
      ),
    limit: z.number().int().min(1).max(HACC_SIGNALS_LIMIT_MAX).optional().describe("Maximum rows (1 to 200)"),
  },
  candle_signal_catalog: {
    pattern: catalogPatternEnum.optional().describe("One pattern entry; absent returns the full catalog"),
  },
  candle_preflight: {
    chain: chainEnum.optional().describe("Chain for single preflight: solana or hood"),
    mint: z.string().min(1).optional().describe("Token mint/address for single preflight"),
    usd: z.number().positive().optional().describe("Clip size in USD for two-sided quote impact"),
    fresh: z.boolean().optional().describe("Request fresh quote/safety data instead of cached snapshot"),
    items: z
      .array(
        z.object({
          chain: chainEnum,
          mint: z.string().min(1),
          usd: z.number().positive().optional(),
        }),
      )
      .min(1)
      .max(HACC_BATCH_MAX)
      .optional()
      .describe("Batch preflight list (1 to 50 items); mutually exclusive with chain + mint"),
  },
  candle_market_intel: {
    kind: z
      .enum(HACC_MARKET_INTEL_KINDS as unknown as [HaccMarketIntelKind, ...HaccMarketIntelKind[]])
      .describe(
        "Dataset to query: prices, tokens_batch, developer_trades, risk_report, trade_fee, clusters, leaderboard_pnl, token_pnl, regime, meta_clusters, hood_equities, hood_flows, hood_venues, hood_payer_bursts, launch_marks, holder_quality, regime_history, groups, group, my_groups, pit_attributes, pit_wallet, first_buyers, wallet_clusters (one day's wallet clusters, largest first, or the one holding wallet; a signal's cluster_id names one), runner_scores (one day's runner ranking, Pro and Max), runner_wallet (one wallet's daily runner scores), runner_recall (launch-count recall: low-start runners flagged in time), runner_rerank (what following each ranked list paid, with the score-basis decision), runner_hours (per published UTC hour, Solana launchpad tokens that became eligible and how many held 2x, 5x and 10x), runner_hour_tokens (every eligible token of the hour_starts named, runners and failures alike, best first), flow_census (Solana tokens by broad SOL over one period: taken in and kept, less the top wallet's part), flow_token (one token's SOL in and out by the hour, with its census places) or flow_recall (SOL recall: the share of broad SOL that came in after Candle Data's first signal, not runner_recall's launch count)",
      ),
    chain: chainEnum.optional().describe("Chain: solana or hood (required for prices and tokens_batch)"),
    mint: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Token mint/address (required for developer_trades, risk_report, trade_fee, token_pnl, holder_quality, flow_token; optional for launch_marks, hood_flows, hood_venues, hood_payer_bursts; first_buyers: the launch whose first 20 buyers to read, instead of wallet)",
      ),
    addresses: z
      .array(z.string().min(1))
      .min(1)
      .max(HACC_BATCH_MAX)
      .optional()
      .describe("1 to 50 token addresses (required for prices and tokens_batch; optional filter for leaderboard_pnl)"),
    wallets: z
      .array(z.string().min(1))
      .min(1)
      .max(HACC_BATCH_MAX)
      .optional()
      .describe("1 to 50 wallet addresses (required for token_pnl)"),
    wallet: z
      .string()
      .min(1)
      .optional()
      .describe(
        `Wallet address: the funding clusters involving it (clusters), the one wallet cluster holding it (wallet_clusters), the wallet to read (pit_wallet, runner_wallet), or the trader whose first-20 entries to page (first_buyers, instead of mint); ${HACC_PIT_ADDRESS_MIN} to ${HACC_PIT_ADDRESS_MAX} characters for pit_wallet and first_buyers, whose chain defaults to hood for 0x, else solana`,
      ),
    at: z
      .string()
      .min(1)
      .optional()
      .describe(
        "The moment to read pit_wallet or first_buyers as of: an ISO date or date-time; default now, and a moment after now reads as now",
      ),
    days: z
      .number()
      .int()
      .min(1)
      .max(HACC_EXPORT_MAX_DAYS)
      .optional()
      .describe("Look-back window in days (7, 14 or 30 for leaderboard_pnl; 1 to 90 for hood_payer_bursts)"),
    sort: leaderboardSortEnum
      .optional()
      .describe("Sort metric for leaderboard_pnl (pnl, return_pct, win_rate, win_rate_lb, all_in)"),
    min_size: z
      .number()
      .int()
      .min(1)
      .max(1_000)
      .optional()
      .describe("Minimum cluster size (clusters and wallet_clusters: 1-1000; meta_clusters: 2-50)"),
    window: metaClusterWindowEnum.optional().describe("Rolling window for meta_clusters (15m, 1h, 6h)"),
    symbol: z.string().min(1).max(20).optional().describe("Equity ticker filter for hood_equities (e.g. NVDA, TSLA)"),
    dislocated_only: z.boolean().optional().describe("Return only dislocated equities (hood_equities)"),
    include_history: z.boolean().optional().describe("Include historical spread series (hood_equities)"),
    hours: z
      .number()
      .int()
      .min(1)
      .max(720)
      .optional()
      .describe("Look-back window in hours (1-168 for hood_equities and hood_flows; 1-720 for hood_venues)"),
    exclude_payer_burst: z
      .boolean()
      .optional()
      .describe("Exclude sybil payer-burst fills in hood_flows (default true)"),
    venue: hoodVenueEnum
      .optional()
      .describe("Hood launchpad venue filter for hood_venues (pons, candle, bankr, pools-trade, other)"),
    state: payerBurstStateEnum
      .optional()
      .describe("Payer-burst state filter for hood_payer_bursts (pending, burst, clear, unread)"),
    from_day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe(
        `Start UTC day YYYY-MM-DD (hood_payer_bursts; runner_wallet, runner_recall and runner_rerank, at most 120 days; flow_token, at most ${HACC_FLOW_TOKEN_MAX_DAYS} days, default the last 7; flow_recall, at most ${HACC_FLOW_RECALL_MAX_DAYS} days, default the newest 7 written)`,
      ),
    to_day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe(
        "End UTC day YYYY-MM-DD (hood_payer_bursts, runner_wallet, runner_recall, runner_rerank, flow_token, flow_recall)",
      ),
    period: enumOf(HACC_FLOW_PERIODS)
      .optional()
      .describe("flow_census: the period's length (default day); a week is any seven UTC days in a row"),
    start: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}(T\d{2})?$/)
      .optional()
      .describe(
        "flow_census: the period's UTC start, YYYY-MM-DDTHH for an hour, else YYYY-MM-DD, a week's first day (default the newest written)",
      ),
    offset_s: z
      .union([z.literal(60), z.literal(300), z.literal(900), z.literal(3600)])
      .optional()
      .describe("Solana launch mark offset in seconds (launch_marks: 60, 300, 900 or 3600)"),
    pool: z.string().min(1).max(64).optional().describe("Launch pool filter (launch_marks)"),
    coverage: z.enum(["full", "partial"]).optional().describe("Launch mark coverage filter (launch_marks)"),
    since: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Window start: an ISO date-time for regime_history; for first_buyers with wallet, an ISO date or date-time at most 90 days before at (default 30 days)",
      ),
    until: isoTime.optional().describe("Window end (regime_history)"),
    as_of: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("UTC day YYYY-MM-DD (runner_scores, wallet_clusters; default the newest)"),
    set: enumOf(HACC_RUNNER_RECALL_SETS).optional().describe("One runner set (runner_recall)"),
    list: z
      .string()
      .min(1)
      .max(HACC_RUNNER_LIST_NAME_MAX)
      .optional()
      .describe("One ranked list, e.g. top_100, all, bottom_30pct_lift_5x or group:<name> (runner_rerank)"),
    q: z.string().min(1).max(80).optional().describe("Group name search (groups)"),
    group_sort: enumOf(HACC_GROUP_SORTS).optional().describe("Group order: name or recent (groups)"),
    group_id: z.number().int().positive().optional().describe("Group id (group)"),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Rows to skip (groups, wallet_clusters, runner_hour_tokens: pass back next_offset)"),
    weeks: z
      .number()
      .int()
      .min(1)
      .max(HACC_RUNNER_HOURS_WEEKS_MAX)
      .optional()
      .describe(
        `runner_hours: weeks of hours ending at the newest published hour, 1 to ${HACC_RUNNER_HOURS_WEEKS_MAX} (default ${HACC_RUNNER_HOURS_WEEKS_DEFAULT})`,
      ),
    hour_starts: z
      .array(z.string().min(1))
      .min(1)
      .max(HACC_RUNNER_HOURS_MAX)
      .optional()
      .describe(
        `runner_hour_tokens (required): UTC hour starts as runner_hours names them, such as 2026-12-17T20:00:00Z, 1 to ${HACC_RUNNER_HOURS_MAX}`,
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(HACC_RUNNER_TOP_LIMIT_MAX)
      .optional()
      .describe(
        `Maximum rows to return, 1 to 200 (groups default 50; first_buyers with wallet default 100; runner_hour_tokens 1 to ${HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX}, default 100); runner_scores and flow_census 1 to ${HACC_RUNNER_TOP_LIMIT_MAX}, default 100`,
      ),
    cursor: z
      .string()
      .min(1)
      .max(1024)
      .optional()
      .describe("first_buyers with wallet: the next_cursor of the previous page"),
    fresh: z.boolean().optional().describe("Request fresh risk report when permitted (risk_report)"),
  },
  candle_lab_export: {
    mode: z
      .enum(["ledger", "alpha", "launch_marks", "datasets"])
      .optional()
      .describe(
        "Export mode: ledger (paged forward-return ledger, default), alpha (point-in-time feature rows), launch_marks (launch marks with outcomes, cursor after_at + after_mint) or datasets (the manifest of Parquet files: each file's rows, sha256 and download route, never its bytes; takes only dataset, chain, period, from_day and to_day)",
      ),
    dataset: enumOf(HACC_DATASETS)
      .optional()
      .describe(`datasets mode: one dataset (${HACC_DATASETS.join(", ")}), with its columns and when each was known`),
    period: enumOf(["day", "hour"] as const)
      .optional()
      .describe(
        `datasets mode: the settled day files, or the flow tape's hour files (${HACC_HOUR_DATASETS.join(", ")}; Max only). Default day, or hour for a flow dataset`,
      ),
    from_day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("datasets mode, hour files: the first UTC day to list, YYYY-MM-DD (default yesterday)"),
    to_day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("datasets mode, hour files: the last UTC day to list, YYYY-MM-DD"),
    days: z.number().int().min(1).max(HACC_EXPORT_MAX_DAYS).optional().describe("Look-back days (1 to 90)"),
    chain: chainEnum.optional().describe("Chain filter: solana or hood"),
    pattern: signalPatternEnum.optional().describe("Signal pattern filter"),
    source_kind: z.string().min(1).optional().describe("Source kind filter (e.g. pattern, quant_call)"),
    min_score_1h: z.number().min(0).max(1).optional().describe("Minimum 1h scorer probability (0 to 1)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(HACC_LEDGER_EXPORT_LIMIT_MAX)
      .optional()
      .describe("Maximum rows (ledger 1 to 500; alpha and launch_marks 1 to 200)"),
    after_at: z.string().min(1).optional().describe("Cursor timestamp from previous ledger export page"),
    after_key: z.string().min(1).optional().describe("Cursor key from previous ledger export page"),
    since: isoTime.optional().describe("Window start (launch_marks; default the last 24 h, at most 90 days)"),
    until: isoTime.optional().describe("Window end (launch_marks)"),
    after_mint: z.string().min(1).optional().describe("Cursor mint from the previous launch_marks page, with after_at"),
    wallet_ids: z
      .array(z.number().int().positive())
      .min(1)
      .max(HACC_LEDGER_EXPORT_WALLETS_MAX)
      .optional()
      .describe("Ledger rows from these Candle Data wallet ids (ledger; with addresses, rows from either)"),
    addresses: z
      .array(z.string().min(32).max(44))
      .min(1)
      .max(HACC_LEDGER_EXPORT_WALLETS_MAX)
      .optional()
      .describe("Ledger rows from these wallet addresses (ledger; 0x is Hood unless chain says)"),
    group: z
      .string()
      .min(1)
      .max(80)
      .optional()
      .describe("Ledger rows whose wallet was in this group, shared or yours, when the signal fired (ledger)"),
    slice_id: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Ledger rows whose wallet was a member of your slice on the signal's UTC day (ledger)"),
    min_max_x: z
      .number()
      .positive()
      .max(HACC_LEDGER_EXPORT_MAX_X_MAX)
      .optional()
      .describe("Ledger rows whose 24-hour peak multiple (path.max_x) is at least this (ledger)"),
  },
  candle_slices: {
    action: enumOf(HACC_SLICE_ACTIONS).describe(
      "create, count (a dry run: members and untracked a list or predicate would hold; stores nothing, counts no trial), list, get, coverage, scorecard (a counted trial of the cube round, at most 20 a day), backtest (spends a daily lab replay; poll the job_id with candle_lab_replay_result), live (saves the slice as your user group, follows its members and names the ones refused) or delete",
    ),
    id: z.number().int().positive().optional().describe("Slice id (every action but create and list)"),
    name: z.string().min(1).max(80).optional().describe("Slice name (create)"),
    chain: chainEnum.optional().describe("Slice chain (create, count)"),
    wallets: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(HACC_SLICE_WALLET_CAP)
      .optional()
      .describe("Member addresses for a list slice (create, count; exactly one of wallets or where)"),
    where: z
      .array(z.unknown())
      .min(1)
      .optional()
      .describe(
        'Typed predicate over the point-in-time wallet attributes (create, count), e.g. ["and", [">=", "win_rate_lb_30d", 0.6], [">=", "round_trips_30d", 20]]; ops and, or, not, <, <=, >, >=, =, !=, between, in, is, tag, known',
      ),
    at: isoTime.optional().describe("Members as of this moment (get, count)"),
    from: isoTime
      .optional()
      .describe(`Window start (coverage, at most ${HACC_SLICE_COVERAGE_MAX_DAYS} days; backtest, required)`),
    to: isoTime.optional().describe("Window end (coverage; backtest, required)"),
    entry: z
      .record(z.unknown())
      .optional()
      .describe('Backtest entry; default {"source":"slice_pattern","pattern":"confluence"}'),
    exit: z
      .record(z.unknown())
      .optional()
      .describe(
        `Backtest exit (required): take_profit_pct, stop_loss_pct, max_hold_hours, exit_on_signal, trailing, and scale_out: 1 to ${HACC_SCALE_OUT_MAX_STEPS} partial sells [{at_multiple, fraction}], multiples rising above 1 and below the take-profit multiple, fractions above 0 summing below 1; scale_out never sells the rest, so another exit rule must close it`,
      ),
    sizing: z
      .object({
        max_concurrent: z.number().int().min(1).optional().describe("Positions open at once (default 5)"),
        usd_per_trade: z.number().positive().optional().describe("Dollars a trade (default 100)"),
      })
      .passthrough()
      .optional()
      .describe("Backtest sizing, each field defaulting on its own; the 202 echoes the sizing the replay runs with"),
    fee_bps_per_side: z.number().int().min(0).max(1_000).optional().describe("Backtest fee per side in bps"),
    slippage_bps_per_side: z.number().int().min(0).max(1_000).optional().describe("Backtest slippage per side"),
    group_name: z.string().min(1).max(80).optional().describe("User group name (live; default the slice's name)"),
  },
} satisfies Record<HaccToolName, z.ZodRawShape>

/** mode=list sends every `signals.list` parameter from the argument of the same name; one missing from the shape does not compile. */
const SIGNALS_LIST_ARGS: readonly (keyof typeof haccShapes.candle_signals)[] = HACC_SIGNALS_LIST_PARAMS

export const HACC_TOOL_TITLES: Record<HaccToolName, string> = {
  candle_signals: "Candle Data signals",
  candle_signal_catalog: "Candle Data signal catalog",
  candle_preflight: "Candle Data execution & safety preflight",
  candle_market_intel: "Candle Data market & wallet intelligence",
  candle_lab_export: "Candle Data strategy lab dataset export",
  candle_slices: "Candle Data custom wallet slices",
}

export const HACC_TOOL_DESCRIPTIONS: Record<HaccToolName, string> = {
  candle_signals:
    "Query Candle Data signals on Solana and Hood Chain: list (every pattern, with exclude_flags, after_id, market cap and token age at the signal, a slice or user group of your own, venues, event kinds, collapse cluster for the first signal per token per wallet cluster, and rank_by wallets_effective for tokens ranked by effective wallets; every row names its wallet's cluster_id and cluster_size, and for Pro and Max carries context: mcap_usd, liquidity_usd, born_at, born_source, age_minutes, flags known true at the signal, unknown naming what could not be known then (never read as safe) and the wallet's runner rank, a stored measurement, not a measured edge on the newest data), risk (negative/abstain risk signals), scores (calibrated ML scores with 14d percentiles/quintiles), trade_signals (curated analyst calls), health (each pattern's rows, mints, tradeable and scored shares, and the red invariants), and scorecard (the cube: each pattern's lift by wallet group, age and market-cap band, chain, horizon and entry, selected on a discovery week over every counted trial and proven only when the next week confirms it; risk and exit cells score only tokens priced when the signal fired that have a trade to sell into by the entry, counting the rest per window in excluded, and a cell under the row floors is listed in suppressed with its n per week, suppressed_count in all, never dropped; engine 4 adds hit_5x and hit_20x cells, differences of the shares of rows whose 24 h peak reached 5x or 20x with runners tails shown and never tested, trail cells on signals emitted from 2026-12-09 12:27 UTC, and veto cells with both arms, each stored and shown untested until run.measures_tested, with run.by_measure counting trials per measure). Facts about what wallets did, not advice." +
    KEY_NOTE,
  candle_signal_catalog:
    "What each Candle Data signal pattern means and how it measures: status (measured from data, with its reasons), proven_by (the measures whose confirmed cell proved it, and the rule where the cell is one rule's), and on a risk pattern its role (veto or exit only while a cell it cites in role_cells was confirmed, else context, which still fires), definition, inputs, delay, coverage and what its record shows. Read it before choosing a pattern to follow, backtest or explain." +
    KEY_NOTE,
  candle_preflight:
    "Single-call (chain + mint) or batch (items, up to 50) execution and safety preflight on hacc: two-sided executable quote and round-trip impact, trade fees, launch forensics, holder quality and freshness." +
    KEY_NOTE,
  candle_market_intel:
    "Query Candle Data market, Hood alpha and wallet intelligence datasets: batch token prices (<= 50), batch token summaries (<= 50), developer trades, cached RugCheck risk reports, multi-DEX trade fees, funding clusters, snapshot leaderboard PnL (/v1/leaderboard/pnl), per-token wallet PnL (<= 50 wallets), rolling market regime, launch meta-clusters, Hood tokenized equity spreads, Solana/Hood cross-chain bridge flows, Hood launchpad venue mix and v4 hook safety, Hood payer-burst days, Solana launch marks, token holder quality, stored market regime history, wallet groups (groups lists Candle Data's shared groups, group reads one by id, my_groups lists your own user groups with their wallets, a live slice's among them), and point-in-time wallet data (pit_attributes: the attribute catalogue a slice predicate is written against, among them first20_hit_rate_2x_30d and first20_hit_rate_5x_30d, Wilson 95% lower bounds on the share of a wallet's first-20 entries that reached 2x or 5x, the quantile slice settings and how far back each history reaches; pit_wallet: one wallet's attributes and quantile slices as of a moment, from the latest daily cut at or before it; first_buyers: the first-buyer tape as of a moment, a launch's first 20 buyers by mint or a trader's first-20 entries by wallet, paged by cursor, each with its entry, 2x and 5x times and, once the launch settles, its 24-hour peak; a launch live before 2026-12-08 01:33 UTC has no peak, by design), wallet_clusters (one day's clusters of wallets that share a first funder, co-buy within 60 s or share an entity, largest first, or the one holding wallet), and runner scores (runner_scores: one day's ranking of who is early to launches that ran (a rank is a stored measurement, not a measured edge on the newest data; runner_rerank reads how each ranked list did the following week); runner_wallet: one wallet's daily rank, early buys and early wins; runner_recall: how many low-start runners Candle Data flagged by 60 s, 5 minutes and 1 hour, counted in launches; runner_rerank: what following each ranked list paid against the book, with the stored score-basis decision), runner hours on every trade of the flow tape (runner_hours: per published UTC hour over weeks, the Solana launchpad tokens that became eligible, from 20 trades in a minute at a market cap of 30 SOL or more, and how many held 2x, 5x and 10x for 3 minutes in a row within 120 minutes; an hour the tape did not cover is absent, never zero, so pool rates over the hours present; runner_hour_tokens: every eligible token of the hour_starts named, best held multiple first, failures included, with the market cap it qualified at as ref_price_sol times 1e9, minutes to 2x, 5x and 10x, worst and last multiple; page with offset while next_offset is set; price paths before costs, not fills), and the SOL census on Solana, measured on every pool trade Candle Data's feed carried (flow_census: an hour's, a UTC day's or any seven days' tokens ranked by broad_sol, which is accumulated_sol (the smaller of buys minus sells and the rise in the token's pool reserves) less top_wallet_sol (the largest net buy of any one wallet), with totals over every stored rank whatever limit is and gaining over the whole market; flow_token: one mint's hourly rows over at most 35 days and its census places; flow_recall: SOL recall, share_after_signal, the share of broad SOL that came in after Candle Data's first live signal on the token, by age, venue and day; the _all shares count every wallet). In a day's or a week's census buyers is a floor, the distinct buyers of the token's busiest hour; age_s null is an age Candle Data does not know; excluded counts the tokens left out (pegged: priced outside their pools; unpriced: an impossible size); provisional true means the numbers can still move and a broad figure or SOL recall that is null is not known yet: read the accumulated ones there and say so. my_groups, pit_attributes, pit_wallet, first_buyers and the runner and flow kinds need Pro or Max; each returns the route's body unchanged." +
    KEY_NOTE,
  candle_lab_export:
    "Export filtered strategy lab datasets from hacc: paged forward-return ledger rows (mode: ledger, default), 90-day point-in-time alpha-mining feature rows (mode: alpha, NDJSON bounded by limit), launch marks with outcomes (mode: launch_marks, paged by after_at + after_mint), or the datasets manifest (mode: datasets): Candle Data's settled history as one Parquet file per dataset (ledger, alpha, launch_marks on Solana, first_buyers), chain and UTC day, Max 90 days and Pro 30, day D published at D+2 00:40 UTC or later and never rewritten, each file listed with its rows, sha256, download route and every column's known_at; period hour lists the flow tape instead (flow_trades, flow_liquidity, flow_transfers, flow_pools: every Solana pool trade, liquidity move, transfer and pool, Max only), one file per UTC hour, listed from yesterday unless from_day says otherwise, where an hour Candle Data's reducer writes again is listed again with a new sha256. This tool never returns a file's bytes: download and verify the files with `candle data pull`, which spends no export pages, and split train and test by time, never at random. Ledger rows name their wallet_address and filter by wallet_ids, addresses, group, slice_id or min_max_x. Export pages have their own daily allowance, the size of the replay one (candle_lab_status shows both); past it Candle Data answers 429 lab_quota with resets_at, and nothing is charged. Backtests and historical datasets model the past and never trade." +
    KEY_NOTE,
  candle_slices:
    "Custom wallet slices on Candle Data: a list of up to 1,000 addresses or a typed predicate over point-in-time wallet attributes. create (returns members now and how many Candle Data does not track), count (the same members as a dry run, optionally as of a moment, against the 1,000-member cap; stores nothing, counts no trial), list, get (members, optionally as of a moment), coverage (per-day ingest share, so no signals can be told from no data), scorecard (the slice on the scorecard cube with the trial count it adds), backtest (the slice's entry rule as a lab replay, sized by sizing, its exit optionally scaling out in up to 4 partial sells; returns a job_id for candle_lab_replay_result, whose result carries the slice coverage and each trade's held and 24-hour peaks), live (saves the slice as your user group and follows its members, listing in refused each member not followed and why: known_infra, exchange or plumbing; its signals then arrive on candle_signals with group set to that name) and delete. Never trades." +
    KEY_NOTE.replace("read-only and ", ""),
}

const LEDGER_FILTERS = ["wallet_ids", "addresses", "group", "slice_id", "min_max_x"] as const
const DATASETS_ONLY = ["dataset", "period", "from_day", "to_day"] as const
const DATASETS_REFUSES = [
  ...LEDGER_FILTERS,
  "days",
  "pattern",
  "source_kind",
  "min_score_1h",
  "limit",
  "after_at",
  "after_key",
  "since",
  "until",
  "after_mint",
] as const

function refusal(code: string, error: string, extra?: Record<string, unknown>): HaccToolResult {
  return { text: JSON.stringify({ error, code, ...(extra ?? {}) }), isError: true }
}

function errorToResult(err: unknown): HaccToolResult {
  if (err instanceof HaccValidationError) {
    return refusal(err.code, err.message)
  }
  if (err instanceof PaymentRequiredError) {
    return refusal(err.code, err.message, {
      status: 402,
      offer: err.offer.offer,
      ...(err.body !== undefined ? { body: err.body } : {}),
    })
  }
  if (err instanceof HaccApiError) {
    return refusal(err.code, err.message, {
      ...(err.status ? { status: err.status } : {}),
      ...(err.route ? { route: err.route } : {}),
      ...(err.body !== undefined ? { body: err.body } : {}),
    })
  }
  return refusal("HACC_ERROR", err instanceof Error ? err.message : "Unexpected Candle Data error.")
}

export async function executeHaccTool(
  name: HaccToolName,
  args: Record<string, unknown>,
  cfg: RequestConfig,
  env: Record<string, string | undefined>,
  doFetch: FetchLike,
): Promise<HaccToolResult> {
  const apiKey = cfg.apiKey
  if (!apiKey?.startsWith("cndl_live_")) {
    return refusal("HACC_PRODUCTION_KEY_REQUIRED", HACC_PRODUCTION_KEY_MESSAGE)
  }
  let hacc: HaccClient
  try {
    hacc = createHaccClient({
      apiKey,
      apiUrl: resolveCandleDataUrl({ env }),
      fetch: doFetch as unknown as typeof fetch,
    })
  } catch {
    return refusal(
      "HACC_URL_INVALID",
      "Candle Data tools need a valid HTTPS CANDLE_HACC_URL without credentials, query or fragment.",
    )
  }

  try {
    switch (name) {
      case "candle_signals": {
        const a = args as z.infer<z.ZodObject<typeof haccShapes.candle_signals>>
        const mode = a.mode ?? "list"
        if (mode === "health") return { text: JSON.stringify(await hacc.signals.health()), isError: false }
        if (mode === "scorecard") {
          const body = await hacc.signals.scorecard({
            pattern: a.pattern,
            rule_id: a.rule_id,
            wallet_group: a.wallet_group,
            age_band: a.age_band,
            mcap_band: a.mcap_band,
            chain: a.chain,
            horizon: a.horizon,
            entry: a.entry,
            status: a.cell_status,
            measure: a.measure,
            veto: a.veto,
            limit: a.limit,
            offset: a.offset,
          })
          return { text: JSON.stringify(body), isError: false }
        }
        if (mode === "risk") {
          if (a.pattern !== undefined && !isHaccRiskPattern(a.pattern)) {
            return refusal(
              "INVALID_PATTERN",
              "mode=risk requires one of the 8 risk patterns when pattern is specified.",
            )
          }
          const body = await hacc.signals.risk({
            chain: a.chain,
            pattern: a.pattern as HaccRiskPattern | undefined,
            asset: a.asset,
            severity: a.severity,
            exclude_flags: a.exclude_flags,
            since: a.since,
            until: a.until,
            after_id: a.after_id,
            limit: a.limit,
          })
          return { text: JSON.stringify(body), isError: false }
        }
        if (mode === "scores") {
          const body = await hacc.signals.scores({
            since: a.since,
            until: a.until,
            chain: a.chain,
            pattern: a.pattern,
            min_score_1h: a.min_score_1h,
            model_version: a.model_version,
            signal_id: a.signal_id,
            limit: a.limit,
          })
          return { text: JSON.stringify(body), isError: false }
        }
        if (mode === "trade_signals") {
          const body = await hacc.signals.tradeSignals({
            status: a.status,
            side: a.side,
            source_agent: a.source_agent,
            chain: a.chain,
            asset_address: a.asset_address ?? a.asset,
            since: a.since,
            limit: a.limit,
          })
          return { text: JSON.stringify(body), isError: false }
        }
        const params: Record<string, unknown> = {}
        for (const key of SIGNALS_LIST_ARGS) params[key] = a[key]
        params.group_by = a.group_by ?? (a.rank_by ? "token" : undefined)
        const body = await hacc.signals.list(params as HaccSignalsListParams)
        return { text: JSON.stringify(body), isError: false }
      }
      case "candle_signal_catalog": {
        const a = args as z.infer<z.ZodObject<typeof haccShapes.candle_signal_catalog>>
        const body = await hacc.signals.catalog(a)
        return { text: JSON.stringify(body), isError: false }
      }
      case "candle_preflight": {
        const a = args as z.infer<z.ZodObject<typeof haccShapes.candle_preflight>>
        if (a.items !== undefined) {
          if (a.chain !== undefined || a.mint !== undefined) {
            return refusal("INVALID_ARGUMENTS", "Pass either items (batch) or chain + mint (single), not both.")
          }
          const body = await hacc.preflight.batch(a.items, { usd: a.usd, fresh: a.fresh })
          return { text: JSON.stringify(body), isError: false }
        }
        if (!a.chain || !a.mint) {
          return refusal("INVALID_ARGUMENTS", "Pass chain and mint for single preflight, or items for batch preflight.")
        }
        const body = await hacc.preflight.get(a.chain, a.mint, { usd: a.usd, fresh: a.fresh })
        return { text: JSON.stringify(body), isError: false }
      }
      case "candle_market_intel": {
        const a = args as z.infer<z.ZodObject<typeof haccShapes.candle_market_intel>>
        switch (a.kind) {
          case "prices": {
            if (!a.chain || !a.addresses) {
              return refusal("INVALID_ARGUMENTS", "kind=prices requires chain and addresses (1 to 50).")
            }
            const body = await hacc.market.prices(a.chain, a.addresses)
            return { text: JSON.stringify(body), isError: false }
          }
          case "tokens_batch": {
            if (!a.chain || !a.addresses) {
              return refusal("INVALID_ARGUMENTS", "kind=tokens_batch requires chain and addresses (1 to 50).")
            }
            const body = await hacc.market.tokensBatch(a.chain, a.addresses)
            return { text: JSON.stringify(body), isError: false }
          }
          case "developer_trades": {
            if (!a.mint) return refusal("INVALID_ARGUMENTS", "kind=developer_trades requires mint.")
            const body = await hacc.market.developerTrades(a.mint, { chain: a.chain, limit: a.limit })
            return { text: JSON.stringify(body), isError: false }
          }
          case "risk_report": {
            if (!a.mint) return refusal("INVALID_ARGUMENTS", "kind=risk_report requires mint.")
            const body = await hacc.market.riskReport(a.mint, { chain: a.chain, fresh: a.fresh })
            return { text: JSON.stringify(body), isError: false }
          }
          case "trade_fee": {
            if (!a.mint) return refusal("INVALID_ARGUMENTS", "kind=trade_fee requires mint.")
            const body = await hacc.market.tradeFee(a.mint, { chain: a.chain })
            return { text: JSON.stringify(body), isError: false }
          }
          case "clusters": {
            const body = await hacc.market.clusters({
              chain: a.chain,
              wallet: a.wallet,
              min_size: a.min_size,
              limit: a.limit,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "leaderboard_pnl": {
            if (a.days !== undefined && !isHaccLeaderboardWindow(a.days)) {
              return refusal("INVALID_DAYS", "kind=leaderboard_pnl requires days to be 7, 14, or 30.")
            }
            const body = await hacc.wallet.leaderboardPnl({
              chain: a.chain,
              days: a.days as HaccLeaderboardWindow | undefined,
              sort: a.sort,
              addresses: a.addresses,
              limit: a.limit,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "token_pnl": {
            if (!a.mint || !a.wallets) {
              return refusal("INVALID_ARGUMENTS", "kind=token_pnl requires mint and wallets (1 to 50).")
            }
            const body = await hacc.wallet.tokenPnl(a.mint, a.wallets, { chain: a.chain })
            return { text: JSON.stringify(body), isError: false }
          }
          case "regime": {
            const body = await hacc.market.regime({ chain: a.chain })
            return { text: JSON.stringify(body), isError: false }
          }
          case "meta_clusters": {
            const body = await hacc.market.metaClusters({
              chain: a.chain,
              window: a.window,
              min_cluster_size: a.min_size,
              limit: a.limit,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "hood_equities": {
            const body = await hacc.hood.equitySpreads({
              symbol: a.symbol,
              dislocated_only: a.dislocated_only,
              hours: a.hours,
              include_history: a.include_history,
              limit: a.limit,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "hood_flows": {
            const body = await hacc.hood.crossChainFlows({
              hours: a.hours,
              token: a.mint,
              exclude_payer_burst: a.exclude_payer_burst,
              limit: a.limit,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "hood_venues": {
            const body = await hacc.hood.venueMix({
              hours: a.hours,
              token: a.mint,
              venue: a.venue,
              limit: a.limit,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "hood_payer_bursts": {
            const body = await hacc.hood.payerBurstDays({
              asset: a.mint,
              state: a.state,
              from_day: a.from_day,
              to_day: a.to_day,
              days: a.days,
              limit: a.limit,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "launch_marks": {
            const hasListFilters =
              a.offset_s !== undefined || a.pool !== undefined || a.coverage !== undefined || a.limit !== undefined
            const body =
              a.mint && !hasListFilters
                ? await hacc.market.tokenLaunchMarks(a.mint)
                : await hacc.market.launchMarks({
                    mint: a.mint,
                    offset_s: a.offset_s,
                    pool: a.pool,
                    coverage: a.coverage,
                    limit: a.limit,
                  })
            return { text: JSON.stringify(body), isError: false }
          }
          case "holder_quality": {
            if (!a.mint) return refusal("INVALID_ARGUMENTS", "kind=holder_quality requires mint.")
            const body = await hacc.market.holderQuality(a.mint)
            return { text: JSON.stringify(body), isError: false }
          }
          case "regime_history": {
            if (a.since !== undefined && !isoTime.safeParse(a.since).success)
              return refusal("INVALID_ARGUMENTS", "kind=regime_history takes since as an ISO date-time.")
            const body = await hacc.market.regimeHistory({
              chain: a.chain,
              since: a.since,
              until: a.until,
              limit: a.limit,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "groups": {
            const body = await hacc.groups.list({ q: a.q, sort: a.group_sort, limit: a.limit ?? 50, offset: a.offset })
            return { text: JSON.stringify(body), isError: false }
          }
          case "group": {
            if (!a.group_id) return refusal("INVALID_ARGUMENTS", "kind=group requires group_id.")
            return { text: JSON.stringify(await hacc.groups.get(a.group_id)), isError: false }
          }
          case "my_groups":
            return { text: JSON.stringify(await hacc.groups.mine()), isError: false }
          case "pit_attributes":
            return { text: JSON.stringify(await hacc.pit.attributes()), isError: false }
          case "pit_wallet": {
            if (!a.wallet) return refusal("INVALID_ARGUMENTS", "kind=pit_wallet requires wallet.")
            const body = await hacc.pit.wallet(a.wallet, { chain: a.chain, at: a.at })
            return { text: JSON.stringify(body), isError: false }
          }
          case "first_buyers": {
            if ((a.mint === undefined) === (a.wallet === undefined))
              return refusal("INVALID_ARGUMENTS", "kind=first_buyers takes exactly one of mint or wallet.")
            const body = await hacc.pit.firstBuyers({
              mint: a.mint,
              wallet: a.wallet,
              chain: a.chain,
              at: a.at,
              since: a.since,
              limit: a.limit,
              cursor: a.cursor,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "wallet_clusters": {
            const body = await hacc.wallet.clusters({
              chain: a.chain,
              as_of: a.as_of,
              wallet: a.wallet,
              min_size: a.min_size,
              limit: a.limit,
              offset: a.offset,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "runner_scores": {
            const body = await hacc.runners.scores({ as_of: a.as_of, limit: a.limit })
            return { text: JSON.stringify(body), isError: false }
          }
          case "runner_wallet": {
            if (!a.wallet) return refusal("INVALID_ARGUMENTS", "kind=runner_wallet requires wallet.")
            const body = await hacc.runners.wallet(a.wallet, { from: a.from_day, to: a.to_day })
            return { text: JSON.stringify(body), isError: false }
          }
          case "runner_recall": {
            const body = await hacc.runners.recall({ from: a.from_day, to: a.to_day, set: a.set })
            return { text: JSON.stringify(body), isError: false }
          }
          case "flow_census": {
            const body = await hacc.flow.census({
              period: a.period,
              start: a.start,
              limit: a.limit,
              chain: a.chain as HaccFlowChain | undefined,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "flow_token": {
            if (!a.mint) return refusal("INVALID_ARGUMENTS", "kind=flow_token requires mint.")
            const body = await hacc.flow.token(a.mint, {
              from: a.from_day,
              to: a.to_day,
              chain: a.chain as HaccFlowChain | undefined,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "flow_recall": {
            const body = await hacc.flow.recall({
              from: a.from_day,
              to: a.to_day,
              chain: a.chain as HaccFlowChain | undefined,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          case "runner_rerank": {
            const body = await hacc.runners.rerank({ from: a.from_day, to: a.to_day, list: a.list })
            return { text: JSON.stringify(body), isError: false }
          }
          case "runner_hours": {
            const body = await hacc.market.runnerHours({ weeks: a.weeks })
            return { text: JSON.stringify(body), isError: false }
          }
          case "runner_hour_tokens": {
            if (!a.hour_starts)
              return refusal("INVALID_ARGUMENTS", "kind=runner_hour_tokens requires hour_starts (UTC hour starts).")
            const body = await hacc.market.runnerHourTokens({ hours: a.hour_starts, limit: a.limit, offset: a.offset })
            return { text: JSON.stringify(body), isError: false }
          }
        }
        return refusal("INVALID_ARGUMENTS", `Unknown kind: ${String(a.kind)}`)
      }
      case "candle_lab_export": {
        const a = args as z.infer<z.ZodObject<typeof haccShapes.candle_lab_export>>
        if (a.mode === "datasets") {
          const others = DATASETS_REFUSES.filter((key) => a[key] !== undefined)
          if (others.length)
            return refusal(
              "INVALID_ARGUMENTS",
              `mode=datasets takes only dataset, chain, period, from_day and to_day, not ${others.join(", ")}.`,
            )
          const hourly = (HACC_HOUR_DATASETS as readonly (string | undefined)[]).includes(a.dataset)
          const period = a.period ?? (hourly ? "hour" : "day")
          if (a.dataset !== undefined && hourly !== (period === "hour"))
            return refusal("INVALID_ARGUMENTS", `${a.dataset} is listed under period=${hourly ? "hour" : "day"}.`)
          if (period === "hour") {
            const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
            const body = await hacc.datasets.hours({
              dataset: a.dataset,
              chain: a.chain,
              from: a.from_day ?? [a.to_day ?? yesterday, yesterday].sort()[0],
              to: a.to_day,
            })
            return { text: JSON.stringify(body), isError: false }
          }
          if (a.from_day !== undefined || a.to_day !== undefined)
            return refusal("INVALID_ARGUMENTS", "from_day and to_day are for period=hour.")
          return {
            text: JSON.stringify(await hacc.datasets.list({ dataset: a.dataset, chain: a.chain })),
            isError: false,
          }
        }
        const datasetsOnly = DATASETS_ONLY.filter((key) => a[key] !== undefined)
        if (datasetsOnly.length)
          return refusal("INVALID_ARGUMENTS", `${datasetsOnly.join(", ")}: for mode=datasets only.`)
        const ledgerOnly = LEDGER_FILTERS.filter((key) => a[key] !== undefined)
        if (a.mode && a.mode !== "ledger" && ledgerOnly.length)
          return refusal("INVALID_ARGUMENTS", `${ledgerOnly.join(", ")} filter ledger exports only.`)
        if (a.mode === "launch_marks") {
          const page = await hacc.lab.launchMarksExport({
            since: a.since,
            until: a.until,
            limit: a.limit,
            after_at: a.after_at,
            after_mint: a.after_mint,
          })
          return { text: JSON.stringify({ mode: "launch_marks", ...page }), isError: false }
        }
        if (a.mode === "alpha") {
          const maxRows = a.limit ?? 200
          const rows: Record<string, unknown>[] = []
          let truncated = false
          for await (const row of hacc.lab.alphaExportLines({
            days: a.days,
            chain: a.chain,
            source_kind: a.source_kind,
            pattern: a.pattern,
            min_score_1h: a.min_score_1h,
            limit: maxRows,
          })) {
            if (rows.length >= maxRows) {
              truncated = true
              break
            }
            rows.push(row)
          }
          return {
            text: JSON.stringify({ mode: "alpha", count: rows.length, truncated, rows }),
            isError: false,
          }
        }
        const body = await hacc.lab.ledgerExport({
          days: a.days,
          limit: a.limit,
          after_at: a.after_at,
          after_key: a.after_key,
          chain: a.chain,
          source_kind: a.source_kind,
          pattern: a.pattern,
          min_score_1h: a.min_score_1h,
          wallet_ids: a.wallet_ids,
          addresses: a.addresses,
          group: a.group,
          slice_id: a.slice_id,
          min_max_x: a.min_max_x,
        })
        return { text: JSON.stringify(body), isError: false }
      }
      case "candle_slices": {
        const a = args as z.infer<z.ZodObject<typeof haccShapes.candle_slices>>
        if (a.action === "list") return { text: JSON.stringify(await hacc.slices.list()), isError: false }
        if (a.action === "create") {
          if (!a.name || !a.chain) return refusal("INVALID_ARGUMENTS", "action=create requires name and chain.")
          if ((a.wallets === undefined) === (a.where === undefined)) {
            return refusal("INVALID_ARGUMENTS", "action=create takes exactly one of wallets or where.")
          }
          const body = await hacc.slices.create(
            a.wallets
              ? { name: a.name, chain: a.chain, wallets: a.wallets }
              : { name: a.name, chain: a.chain, where: a.where },
          )
          return { text: JSON.stringify(body), isError: false }
        }
        if (a.action === "count") {
          if (!a.chain) return refusal("INVALID_ARGUMENTS", "action=count requires chain.")
          if ((a.wallets === undefined) === (a.where === undefined)) {
            return refusal("INVALID_ARGUMENTS", "action=count takes exactly one of wallets or where.")
          }
          const members = a.wallets ? { wallets: a.wallets } : { where: a.where }
          const body = await hacc.slices.count({ chain: a.chain, ...members, ...(a.at ? { at: a.at } : {}) })
          return { text: JSON.stringify(body), isError: false }
        }
        if (a.id === undefined) return refusal("INVALID_ARGUMENTS", `action=${a.action} requires id.`)
        const id = a.id
        const run = async (): Promise<unknown> => {
          switch (a.action) {
            case "get":
              return hacc.slices.get(id, { at: a.at })
            case "coverage":
              return hacc.slices.coverage(id, { from: a.from, to: a.to })
            case "scorecard":
              return hacc.slices.scorecard(id)
            case "live":
              return hacc.slices.live(id, { group_name: a.group_name })
            case "delete":
              return hacc.slices.delete(id)
            case "backtest": {
              if (!a.from || !a.to || !a.exit) return null
              const cost =
                a.fee_bps_per_side !== undefined || a.slippage_bps_per_side !== undefined
                  ? { fee_bps_per_side: a.fee_bps_per_side, slippage_bps_per_side: a.slippage_bps_per_side }
                  : undefined
              return hacc.slices.backtest(id, {
                from: a.from,
                to: a.to,
                exit: a.exit,
                ...(a.entry ? { entry: a.entry } : {}),
                ...(a.sizing ? { sizing: a.sizing } : {}),
                ...(cost ? { cost } : {}),
              })
            }
          }
        }
        const body = await run()
        if (body === null) return refusal("INVALID_ARGUMENTS", "action=backtest requires from, to and exit.")
        return { text: JSON.stringify(body), isError: false }
      }
    }
  } catch (err) {
    return errorToResult(err)
  }
}
