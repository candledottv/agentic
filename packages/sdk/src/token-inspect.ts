/**
 * Dependency-free shared helpers for inspecting a token across SDK, CLI, and MCP (Phase 3A).
 *
 * Consolidates:
 * - Preflight batch input parsing (`solana:Mint`, CSV, JSON array) previously duplicated in CLI.
 * - Cached-first preflight freshness policy (`fresh: false` by default; explicit opt-in to refresh).
 * - Unified token fact extraction across public feed, market detail, token card, forensics, and
 *   cached preflight while keeping provenance, age, and missing/unknown fields explicit.
 */
import { HACC_CHAINS, type HaccChain, type HaccPreflightBatchItem, isHaccChain } from "./hacc"

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

/**
 * Parses one preflight batch entry in `"solana:Mint"`, `"solana,Mint"`, or `"solana,Mint,500"` form.
 * Preserves Solana base58 case and trims whitespace.
 */
export function parsePreflightBatchItem(raw: string): HaccPreflightBatchItem | null {
  const token = raw.trim()
  if (!token) return null
  const parts = token.includes(":") && !token.includes(",") ? token.split(":") : token.split(",")
  const chain = parts[0]?.trim()
  const mint = parts[1]?.trim()
  const usdRaw = parts[2]?.trim()
  if (!isHaccChain(chain) || !mint) return null
  if (usdRaw !== undefined && usdRaw.length > 0) {
    const usd = Number(usdRaw)
    if (!Number.isFinite(usd) || usd <= 0) return null
    return { chain, mint, usd }
  }
  return { chain, mint }
}

/**
 * Parses a preflight batch file body (JSON array or newline-separated CSV/colon items).
 * Comments starting with `#` and a `chain,mint` header row are ignored.
 */
export function parsePreflightBatchText(content: string): HaccPreflightBatchItem[] | null {
  const trimmed = content.trim()
  if (!trimmed) return []
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!Array.isArray(parsed)) return null
      const items: HaccPreflightBatchItem[] = []
      for (const entry of parsed) {
        const obj = asRecord(entry)
        if (!isHaccChain(obj.chain) || typeof obj.mint !== "string" || !obj.mint.trim()) return null
        const usd = obj.usd !== undefined ? Number(obj.usd) : undefined
        if (usd !== undefined && (!Number.isFinite(usd) || usd <= 0)) return null
        items.push({ chain: obj.chain, mint: obj.mint.trim(), ...(usd !== undefined ? { usd } : {}) })
      }
      return items
    } catch {
      return null
    }
  }
  const items: HaccPreflightBatchItem[] = []
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean || clean.startsWith("#")) continue
    if (/^chain\s*,\s*mint\b/i.test(clean)) continue
    const item = parsePreflightBatchItem(clean)
    if (!item) return null
    items.push(item)
  }
  return items
}

const INLINE_BATCH_ENTRY = new RegExp(`^(?:${HACC_CHAINS.join("|")}):.+$`)

/**
 * Parses an inline CSV of `chain:mint` pairs (e.g. `"solana:MintA,hood:0x123"`).
 * Returns `null` when the string is not an inline `chain:mint` list (so callers can treat it as a file path).
 */
export function parsePreflightBatchInline(raw: string): HaccPreflightBatchItem[] | null {
  const inlineParts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
  if (inlineParts.length === 0 || !inlineParts.every((p) => INLINE_BATCH_ENTRY.test(p))) {
    return null
  }
  const items: HaccPreflightBatchItem[] = []
  for (const part of inlineParts) {
    const item = parsePreflightBatchItem(part)
    if (!item) return null
    items.push(item)
  }
  return items
}

/**
 * Canonical cached-first freshness policy for token preflight: uses cached preflight unless
 * `fresh: true` is explicitly requested.
 */
export function resolvePreflightFreshOption(fresh?: boolean): { fresh: boolean; mode: "cached" | "refresh" } {
  const refresh = fresh === true
  return { fresh: refresh, mode: refresh ? "refresh" : "cached" }
}

/** Shared fact summary extracted from overlapping token inspection sources. */
export interface TokenInspectionFacts {
  chain: HaccChain
  mint: string
  priceUsd: number | null
  clipUsd: number | null
  marketCapUsd: number | null
  liquidityUsd: number | null
  roundTripImpactPct: number | null
  sellable: boolean | null
  tradeFeeBuyBps: number | null
  tradeFeeSellBps: number | null
  devSoldPct: number | null
  holderQualityBand: string | null
  freshnessMs: number | null
  updatedAt: number | null
  /** Names the sources that contributed facts (e.g. `preflight`, `card`, `market`, `forensics`). */
  provenance: string[]
  /** Fields explicitly reported as unknown or unavailable by the underlying sources; never read as safe. */
  unknown: string[]
}

/**
 * Extracts overlapping token facts across cached preflight, token card, market detail, and
 * forensics while keeping provenance, age (`freshnessMs` / `updatedAt`), and `unknown` explicit.
 */
export function extractTokenInspectionFacts(input: {
  chain: HaccChain
  mint: string
  preflight?: Record<string, unknown> | null
  card?: Record<string, unknown> | null
  market?: Record<string, unknown> | null
  forensics?: Record<string, unknown> | null
}): TokenInspectionFacts {
  const preflight = asRecord(input.preflight)
  const quote = asRecord(preflight.quote)
  const fees = asRecord(preflight.trade_fee ?? preflight.fees)
  const preflightForensics = asRecord(preflight.forensics)
  const holders = asRecord(preflight.holder_quality)

  const card = asRecord(input.card)
  const cardMarket = asRecord(card.market)
  const market = asRecord(input.market)
  const forensics = asRecord(input.forensics)

  const provenance: string[] = []
  if (Object.keys(preflight).length > 0) provenance.push("preflight")
  if (Object.keys(card).length > 0) provenance.push("card")
  if (Object.keys(market).length > 0) provenance.push("market")
  if (Object.keys(forensics).length > 0) provenance.push("forensics")

  const unknownSet = new Set<string>()
  if (Array.isArray(preflight.unknown)) {
    for (const item of preflight.unknown) {
      if (typeof item === "string" && item.trim()) unknownSet.add(item.trim())
    }
  }
  const cardForensics = asRecord(card.forensics)
  if (cardForensics.state === "unavailable" || cardForensics.state === "not_covered") {
    unknownSet.add(`forensics:${String(cardForensics.state)}`)
  }
  const cardHacc = asRecord(card.hacc)
  if (cardHacc.state === "unavailable" || cardHacc.state === "off") {
    unknownSet.add(`hacc:${String(cardHacc.state)}`)
  }

  const sellableRaw = quote.sellable ?? preflight.sellable
  const holderBandRaw = holders.band ?? holders.calibration_status

  return {
    chain: input.chain,
    mint: input.mint,
    priceUsd:
      finiteNumber(preflight.price_usd) ??
      finiteNumber(quote.price_usd) ??
      finiteNumber(cardMarket.priceUsd) ??
      finiteNumber(market.priceUsd),
    clipUsd: finiteNumber(preflight.usd) ?? finiteNumber(quote.usd),
    marketCapUsd: finiteNumber(cardMarket.marketCapUsd) ?? finiteNumber(market.marketCapUsd),
    liquidityUsd: finiteNumber(cardMarket.liquidityUsd) ?? finiteNumber(market.liquidityUsd),
    roundTripImpactPct: finiteNumber(quote.round_trip_impact_pct) ?? finiteNumber(preflight.round_trip_impact_pct),
    sellable: typeof sellableRaw === "boolean" ? sellableRaw : null,
    tradeFeeBuyBps: finiteNumber(fees.buy_bps),
    tradeFeeSellBps: finiteNumber(fees.sell_bps),
    devSoldPct: finiteNumber(preflightForensics.dev_sold_pct) ?? finiteNumber(forensics.devSoldPct),
    holderQualityBand: typeof holderBandRaw === "string" && holderBandRaw.trim() ? holderBandRaw.trim() : null,
    freshnessMs: finiteNumber(preflight.freshness_ms),
    updatedAt: finiteNumber(cardMarket.updatedAt) ?? finiteNumber(card.generatedAt),
    provenance,
    unknown: [...unknownSet].sort(),
  }
}
