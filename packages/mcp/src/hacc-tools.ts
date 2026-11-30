/**
 * Full hacc intelligence, signals, preflight and dataset export MCP tools (Wave 2 PR 4):
 * - `candle_signals` (`GET /v1/signals`)
 * - `candle_signal_catalog` (`GET /v1/signals/catalog`)
 * - `candle_preflight` (`GET /v1/preflight/:chain/:mint` or `POST /v1/preflight/batch` <= 50)
 * - `candle_market_intel` (prices, tokens_batch, developer_trades, risk_report, trade_fee,
 *   clusters, leaderboard_pnl, token_pnl)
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
  HACC_LEDGER_EXPORT_LIMIT_MAX,
  HACC_SIGNAL_PATTERNS,
  HACC_SIGNALS_LIMIT_MAX,
  HaccApiError,
  type HaccCatalogPattern,
  type HaccChain,
  type HaccClient,
  type HaccSignalPattern,
  HaccValidationError,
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

export const HACC_MARKET_INTEL_KINDS = [
  "prices",
  "tokens_batch",
  "developer_trades",
  "risk_report",
  "trade_fee",
  "clusters",
  "leaderboard_pnl",
  "token_pnl",
] as const
export type HaccMarketIntelKind = (typeof HACC_MARKET_INTEL_KINDS)[number]

export const haccShapes = {
  candle_signals: {
    pattern: signalPatternEnum.optional().describe("Signal pattern filter"),
    chain: chainEnum.optional().describe("Chain filter: solana or hood"),
    group: z.string().min(1).max(80).optional().describe("Wallet group filter"),
    asset: z.string().min(1).optional().describe("Asset id or mint"),
    min_score_1h: z.number().min(0).max(1).optional().describe("Minimum 1h scorer probability (0 to 1)"),
    after_id: z
      .union([z.string().min(1), z.number().int().positive()])
      .optional()
      .describe("Resume cursor signal id"),
    since: z.string().min(1).optional().describe("Start timestamp (ISO 8601)"),
    until: z.string().min(1).optional().describe("End timestamp (ISO 8601)"),
    group_by: z.enum(["token"]).optional().describe("Rank tokens by signal count instead of listing signals"),
    quality: z.enum(["curated", "all"]).optional().describe("Signal feed quality tier"),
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
        "Dataset to query: prices, tokens_batch, developer_trades, risk_report, trade_fee, clusters, leaderboard_pnl, or token_pnl",
      ),
    chain: chainEnum.optional().describe("Chain: solana or hood (required for prices and tokens_batch)"),
    mint: z
      .string()
      .min(1)
      .optional()
      .describe("Token mint/address (required for developer_trades, risk_report, trade_fee, token_pnl)"),
    addresses: z
      .array(z.string().min(1))
      .min(1)
      .max(HACC_BATCH_MAX)
      .optional()
      .describe("1 to 50 token addresses (required for prices and tokens_batch)"),
    wallets: z
      .array(z.string().min(1))
      .min(1)
      .max(HACC_BATCH_MAX)
      .optional()
      .describe("1 to 50 wallet addresses (required for token_pnl)"),
    wallet: z.string().min(1).optional().describe("Filter funding clusters involving this wallet"),
    days: z
      .number()
      .int()
      .min(1)
      .max(HACC_EXPORT_MAX_DAYS)
      .optional()
      .describe("Look-back window in days (leaderboard_pnl)"),
    min_size: z.number().int().min(1).max(1_000).optional().describe("Minimum cluster wallet count (clusters)"),
    limit: z.number().int().min(1).max(500).optional().describe("Maximum rows to return"),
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
    "Recent hacc signals: tracked-wallet patterns on Solana and Hood Chain (confluence, deployer, large_move, dormancy, intra_book, new_ticker, distribution, kol_mention) with server-side filters (chain, pattern, group, asset, min_score_1h, after_id). Facts about what wallets did, not advice." +
    KEY_NOTE,
  candle_signal_catalog:
    "What each hacc signal pattern means: definition, inputs, delay, coverage and what its record shows. Read it before choosing a pattern to follow, backtest or explain." +
    KEY_NOTE,
  candle_preflight:
    "Single-call (chain + mint) or batch (items, up to 50) execution and safety preflight on hacc: two-sided executable quote and round-trip impact, trade fees, launch forensics, holder quality and freshness." +
    KEY_NOTE,
  candle_market_intel:
    "Query hacc market and wallet intelligence datasets: batch token prices (<= 50), batch token summaries (<= 50), developer trades, cached RugCheck risk reports, multi-DEX trade fees, funding clusters, leaderboard PnL, and per-token wallet PnL (<= 50 wallets)." +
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
        const body = await hacc.signals.list(a)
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
            const body = await hacc.wallet.leaderboardPnl({
              chain: a.chain,
              days: a.days,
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
