/**
 * Dependency-free shared helpers for inspecting a token across SDK, CLI, and MCP (Phase 3A).
 *
 * Consolidates:
 * - Preflight batch input parsing (`solana:Mint`, CSV, JSON array) previously duplicated in CLI.
 * - Cached-first preflight freshness policy (`fresh: false` by default; explicit opt-in to refresh).
 * - Unified token fact extraction across public feed, market detail, token card, forensics, and
 *   cached preflight while keeping provenance, age, and missing/unknown fields explicit.
 */
import { type HaccChain, type HaccPreflightBatchItem } from "./hacc";
/**
 * Parses one preflight batch entry in `"solana:Mint"`, `"solana,Mint"`, or `"solana,Mint,500"` form.
 * Preserves Solana base58 case and trims whitespace.
 */
export declare function parsePreflightBatchItem(raw: string): HaccPreflightBatchItem | null;
/**
 * Parses a preflight batch file body (JSON array or newline-separated CSV/colon items).
 * Comments starting with `#` and a `chain,mint` header row are ignored.
 */
export declare function parsePreflightBatchText(content: string): HaccPreflightBatchItem[] | null;
/**
 * Parses an inline CSV of `chain:mint` pairs (e.g. `"solana:MintA,hood:0x123"`).
 * Returns `null` when the string is not an inline `chain:mint` list (so callers can treat it as a file path).
 */
export declare function parsePreflightBatchInline(raw: string): HaccPreflightBatchItem[] | null;
/**
 * Canonical cached-first freshness policy for token preflight: uses cached preflight unless
 * `fresh: true` is explicitly requested.
 */
export declare function resolvePreflightFreshOption(fresh?: boolean): {
    fresh: boolean;
    mode: "cached" | "refresh";
};
/** Shared fact summary extracted from overlapping token inspection sources. */
export interface TokenInspectionFacts {
    chain: HaccChain;
    mint: string;
    priceUsd: number | null;
    clipUsd: number | null;
    marketCapUsd: number | null;
    liquidityUsd: number | null;
    roundTripImpactPct: number | null;
    sellable: boolean | null;
    tradeFeeBuyBps: number | null;
    tradeFeeSellBps: number | null;
    devSoldPct: number | null;
    holderQualityBand: string | null;
    freshnessMs: number | null;
    updatedAt: number | null;
    /** Names the sources that contributed facts (e.g. `preflight`, `card`, `market`, `forensics`). */
    provenance: string[];
    /** Fields explicitly reported as unknown or unavailable by the underlying sources; never read as safe. */
    unknown: string[];
}
/**
 * Extracts overlapping token facts across cached preflight, token card, market detail, and
 * forensics while keeping provenance, age (`freshnessMs` / `updatedAt`), and `unknown` explicit.
 */
export declare function extractTokenInspectionFacts(input: {
    chain: HaccChain;
    mint: string;
    preflight?: Record<string, unknown> | null;
    card?: Record<string, unknown> | null;
    market?: Record<string, unknown> | null;
    forensics?: Record<string, unknown> | null;
}): TokenInspectionFacts;
//# sourceMappingURL=token-inspect.d.ts.map