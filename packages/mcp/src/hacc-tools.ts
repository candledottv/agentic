/**
 * Full hacc intelligence, signals, preflight and dataset export MCP tools (Waves 2 + 3):
 * - `candle_signals` (`GET /v1/signals`, `/v1/signals/risk`, `/v1/signals/scores`, `/v1/trade-signals`)
 * - `candle_signal_catalog` (`GET /v1/signals/catalog`)
 * - `candle_preflight` (`GET /v1/preflight/:chain/:mint` or `POST /v1/preflight/batch` <= 50)
 * - `candle_market_intel` (prices, tokens_batch, developer_trades, risk_report, trade_fee,
 *   clusters, leaderboard_pnl, token_pnl, regime, meta_clusters, hood_equities, hood_flows,
 *   hood_venues, hood_payer_bursts, launch_marks, holder_quality)
 * - `candle_lab_export` (`GET /v1/strategy-lab/ledger-export` or `GET /v1/strategy-lab/alpha-export`)
 *
 * Stdio only, like the strategy lab and signal record tools: the hosted server never registers
 * these because Candle's API does not proxy hacc for the member (`apps/api/src/mcp/hosted.ts`).
 * Uses `./hacc`, the byte-identical copy of `packages/sdk/src/hacc.ts` (`hacc.drift.test.ts`).
 */
import { z } from "zod"
import type { RequestConfig } from "./client"
import {
  createHaccClient,
  HACC_BATCH_MAX,
  HACC_CATALOG_PATTERNS,
  HACC_CHAINS,
  HACC_EXPORT_MAX_DAYS,
  HACC_HOOD_VENUES,
  HACC_LEADERBOARD_SORTS,
  HACC_LEDGER_EXPORT_LIMIT_MAX,
  HACC_META_CLUSTER_WINDOWS,
  HACC_PAYER_BURST_STATES,
  HACC_RISK_SEVERITIES,
  HACC_SIGNAL_PATTERNS,
  HACC_SIGNALS_LIMIT_MAX,
  HACC_STREAM_EXCLUDE_FLAGS,
  HACC_TRADE_SIGNAL_SIDES,
  HACC_TRADE_SIGNAL_STATUSES,
  HaccApiError,
  type HaccCatalogPattern,
  type HaccChain,
  type HaccClient,
  type HaccHoodVenue,
  type HaccLeaderboardSort,
  type HaccLeaderboardWindow,
  type HaccMetaClusterWindow,
  type HaccPayerBurstState,
  type HaccRiskPattern,
  type HaccRiskSeverity,
  type HaccSignalPattern,
  type HaccStreamExcludeFlag,
  type HaccTradeSignalSide,
  type HaccTradeSignalStatus,
  HaccValidationError,
  isHaccLeaderboardWindow,
  isHaccRiskPattern,
  PaymentRequiredError,
  resolveHaccApiUrl,
} from "./hacc"
import type { FetchLike } from "./orchestrate"

export type HaccToolName =
  | "candle_signals"
  | "candle_signal_catalog"
  | "candle_preflight"
  | "candle_market_intel"
  | "candle_lab_export"

export interface HaccToolResult {
  text: string
  isError: boolean
}

export const HACC_PRODUCTION_KEY_MESSAGE =
  "hacc tools need a production agent key. Create one with `candle keys create`."

const KEY_NOTE =
  " Needs a production agent key (cndl_live_), sent to hacc as a Bearer; read-only and stdio only. Optional CANDLE_HACC_URL overrides https://api.hacc.fun (https only)."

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

export const HACC_SIGNALS_MODES = ["list", "risk", "scores", "trade_signals"] as const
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
] as const
export type HaccMarketIntelKind = (typeof HACC_MARKET_INTEL_KINDS)[number]

export const haccShapes = {
  candle_signals: {
    mode: z
      .enum(HACC_SIGNALS_MODES as unknown as [HaccSignalsMode, ...HaccSignalsMode[]])
      .optional()
      .describe(
        "Query mode: list (default, /v1/signals), risk (negative/abstain risk signals, /v1/signals/risk), scores (calibrated ML scores, /v1/signals/scores), or trade_signals (curated analyst calls, /v1/trade-signals)",
      ),
    pattern: signalPatternEnum
      .optional()
      .describe(
        "Signal pattern filter (supports all 21 Wave 2 + Wave 3 patterns; risk mode takes the 8 risk patterns)",
      ),
    chain: chainEnum.optional().describe("Chain filter: solana or hood"),
    group: z.string().min(1).max(80).optional().describe("Wallet group filter (mode=list)"),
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
      .describe("Exclude flags for mode=list (serial_farm, hood_payer_burst, dev_dumped, burst, sell_refused)"),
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
    group_by: z
      .enum(["token"])
      .optional()
      .describe("Rank tokens by signal count instead of listing signals (mode=list)"),
    quality: z.enum(["curated", "all"]).optional().describe("Signal feed quality tier (mode=list)"),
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
        "Dataset to query: prices, tokens_batch, developer_trades, risk_report, trade_fee, clusters, leaderboard_pnl, token_pnl, regime, meta_clusters, hood_equities, hood_flows, hood_venues, hood_payer_bursts, launch_marks, or holder_quality",
      ),
    chain: chainEnum.optional().describe("Chain: solana or hood (required for prices and tokens_batch)"),
    mint: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Token mint/address (required for developer_trades, risk_report, trade_fee, token_pnl, holder_quality; optional for launch_marks, hood_flows, hood_venues, hood_payer_bursts)",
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
    wallet: z.string().min(1).optional().describe("Filter funding clusters involving this wallet (clusters)"),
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
      .describe("Minimum cluster size (clusters: 1-1000; meta_clusters: 2-50)"),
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
      .describe("Start UTC day YYYY-MM-DD (hood_payer_bursts)"),
    to_day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe("End UTC day YYYY-MM-DD (hood_payer_bursts)"),
    offset_s: z
      .union([z.literal(60), z.literal(300), z.literal(900), z.literal(3600)])
      .optional()
      .describe("Solana launch mark offset in seconds (launch_marks: 60, 300, 900 or 3600)"),
    pool: z.string().min(1).max(64).optional().describe("Launch pool filter (launch_marks)"),
    coverage: z.enum(["full", "partial"]).optional().describe("Launch mark coverage filter (launch_marks)"),
    limit: z.number().int().min(1).max(200).optional().describe("Maximum rows to return"),
    fresh: z.boolean().optional().describe("Request fresh risk report when permitted (risk_report)"),
  },
  candle_lab_export: {
    mode: z
      .enum(["ledger", "alpha"])
      .optional()
      .describe("Export mode: ledger (paged forward-return ledger, default) or alpha (point-in-time feature rows)"),
    days: z.number().int().min(1).max(HACC_EXPORT_MAX_DAYS).optional().describe("Look-back days (1 to 90)"),
    chain: chainEnum.optional().describe("Chain filter: solana or hood"),
    pattern: signalPatternEnum.optional().describe("Signal pattern filter"),
    source_kind: z.string().min(1).optional().describe("Source kind filter (e.g. pattern, quant_call)"),
    min_score_1h: z.number().min(0).max(1).optional().describe("Minimum 1h scorer probability (0 to 1)"),
    limit: z.number().int().min(1).max(HACC_LEDGER_EXPORT_LIMIT_MAX).optional().describe("Maximum rows (1 to 500)"),
    after_at: z.string().min(1).optional().describe("Cursor timestamp from previous ledger export page"),
    after_key: z.string().min(1).optional().describe("Cursor key from previous ledger export page"),
  },
} satisfies Record<HaccToolName, z.ZodRawShape>

export const HACC_TOOL_TITLES: Record<HaccToolName, string> = {
  candle_signals: "hacc signals",
  candle_signal_catalog: "hacc signal catalog",
  candle_preflight: "hacc execution & safety preflight",
  candle_market_intel: "hacc market & wallet intelligence",
  candle_lab_export: "hacc strategy lab dataset export",
}

export const HACC_TOOL_DESCRIPTIONS: Record<HaccToolName, string> = {
  candle_signals:
    "Query hacc signals on Solana and Hood Chain across four modes: list (all 21 Wave 2 + Wave 3 patterns including risk/abstain triggers and smart-money divergence patterns, with exclude_flags and after_id), risk (negative/abstain risk signals), scores (calibrated ML scores with 14d percentiles/quintiles), and trade_signals (curated analyst calls). Facts about what wallets did, not advice." +
    KEY_NOTE,
  candle_signal_catalog:
    "What each hacc signal pattern means: definition, inputs, delay, coverage and what its record shows. Read it before choosing a pattern to follow, backtest or explain." +
    KEY_NOTE,
  candle_preflight:
    "Single-call (chain + mint) or batch (items, up to 50) execution and safety preflight on hacc: two-sided executable quote and round-trip impact, trade fees, launch forensics, holder quality and freshness." +
    KEY_NOTE,
  candle_market_intel:
    "Query hacc market, Hood alpha and wallet intelligence datasets: batch token prices (<= 50), batch token summaries (<= 50), developer trades, cached RugCheck risk reports, multi-DEX trade fees, funding clusters, snapshot leaderboard PnL (/v1/leaderboard/pnl), per-token wallet PnL (<= 50 wallets), rolling market regime, launch meta-clusters, Hood tokenized equity spreads, Solana/Hood cross-chain bridge flows, Hood launchpad venue mix and v4 hook safety, Hood payer-burst days, Solana launch marks, and token holder quality." +
    KEY_NOTE,
  candle_lab_export:
    "Export filtered strategy lab datasets from hacc: paged forward-return ledger rows (mode: ledger, default) or 90-day point-in-time alpha-mining feature rows (mode: alpha, NDJSON bounded by limit). Backtests and historical datasets model the past and never trade." +
    KEY_NOTE,
}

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
      ...(err.body !== undefined ? { body: err.body } : {}),
    })
  }
  return refusal("HACC_ERROR", err instanceof Error ? err.message : "Unexpected hacc error.")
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
      apiUrl: resolveHaccApiUrl(env),
      fetch: doFetch as unknown as typeof fetch,
    })
  } catch {
    return refusal(
      "HACC_URL_INVALID",
      "hacc tools need a valid HTTPS CANDLE_HACC_URL without credentials, query or fragment.",
    )
  }

  try {
    switch (name) {
      case "candle_signals": {
        const a = args as z.infer<z.ZodObject<typeof haccShapes.candle_signals>>
        const mode = a.mode ?? "list"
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
        const body = await hacc.signals.list({
          pattern: a.pattern,
          chain: a.chain,
          group: a.group,
          asset: a.asset,
          min_score_1h: a.min_score_1h,
          exclude_flags: a.exclude_flags,
          after_id: a.after_id,
          since: a.since,
          until: a.until,
          group_by: a.group_by,
          quality: a.quality,
          limit: a.limit,
        })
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
        }
        return refusal("INVALID_ARGUMENTS", `Unknown kind: ${String(a.kind)}`)
      }
      case "candle_lab_export": {
        const a = args as z.infer<z.ZodObject<typeof haccShapes.candle_lab_export>>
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
        })
        return { text: JSON.stringify(body), isError: false }
      }
    }
  } catch (err) {
    return errorToResult(err)
  }
}
