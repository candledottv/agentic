/**
 * Firehose-backed bounded snapshot MCP tools (`candle_recent_swaps`, `candle_live_flow`).
 *
 * Reads directly from Candle Data's live in-memory FirehoseHub ring buffer (`GET /v1/firehose/swaps`
 * and `GET /v1/firehose/flow`) with zero Birdeye lag/credits and zero Postgres queries on the hot path.
 *
 * Imports the shared dependency-free leaf module `../../sdk/src/firehose-stream` directly so
 * `packages/mcp/dist/index.js` keeps zero workspace imports and zero added dependencies.
 *
 * Stdio sends the member's own key. The hosted server reuses these handlers through Candle's
 * delegate to hacc (`apps/api/src/mcp/candle-data.ts`); the member's key never leaves.
 */

import { z } from "zod"
import {
  createCandleDataFirehoseClient,
  FIREHOSE_FLOW_MINTS_MAX,
  FIREHOSE_FLOW_WINDOW_DEFAULT,
  FIREHOSE_FLOW_WINDOW_MAX,
  FIREHOSE_FLOW_WINDOW_MIN,
  FIREHOSE_SWAPS_LIMIT_DEFAULT,
  FIREHOSE_SWAPS_LIMIT_MAX,
  FIREHOSE_VENUES_CAP,
} from "../../sdk/src/firehose-stream"
import { CANDLE_DATA_DEFAULT_URL, HaccApiError, HaccValidationError, resolveCandleDataUrl } from "../../sdk/src/hacc"
import { CrossOriginRedirectError, type RequestConfig } from "./client"
import type { FetchLike } from "./orchestrate"

export type FirehoseToolName = "candle_recent_swaps" | "candle_live_flow"

export interface FirehoseToolResult {
  text: string
  isError: boolean
}

export const FIREHOSE_PRODUCTION_KEY_MESSAGE =
  "Candle Data firehose tools need a production agent key (cndl_live_). Create one with `candle keys create`."

const KEY_NOTE = ` Needs a production agent key (cndl_live_, Pro/Max or read key) sent via x-api-key; read-only and stdio only. Optional CANDLE_DATA_URL / CANDLE_HACC_URL overrides ${CANDLE_DATA_DEFAULT_URL} (https only).`

export const firehoseShapes = {
  candle_recent_swaps: {
    mint: z.string().min(32).max(44).describe("Solana base58 token mint address"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(FIREHOSE_SWAPS_LIMIT_MAX)
      .default(FIREHOSE_SWAPS_LIMIT_DEFAULT)
      .optional()
      .describe(
        `Maximum number of recent swaps to return from the live ring (1..${FIREHOSE_SWAPS_LIMIT_MAX}, default ${FIREHOSE_SWAPS_LIMIT_DEFAULT})`,
      ),
    since: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Optional firehose sequence cursor; returns only swaps with seq > since"),
    venues: z
      .array(z.string().min(1).max(32))
      .min(1)
      .max(FIREHOSE_VENUES_CAP)
      .optional()
      .describe(`Optional lowercase venue slugs filter (max ${FIREHOSE_VENUES_CAP})`),
    min_usd: z.number().min(0).optional().describe("Optional minimum USD trade size filter (>= 0)"),
    min_sol: z.number().min(0).optional().describe("Optional minimum SOL trade size filter (>= 0)"),
  },
  candle_live_flow: {
    mints: z
      .array(z.string().min(32).max(44))
      .min(1)
      .max(FIREHOSE_FLOW_MINTS_MAX)
      .describe(`Solana base58 token mint addresses to aggregate (1..${FIREHOSE_FLOW_MINTS_MAX} mints)`),
    window_seconds: z
      .number()
      .int()
      .min(FIREHOSE_FLOW_WINDOW_MIN)
      .max(FIREHOSE_FLOW_WINDOW_MAX)
      .default(FIREHOSE_FLOW_WINDOW_DEFAULT)
      .optional()
      .describe(
        `Rolling lookback window in seconds (${FIREHOSE_FLOW_WINDOW_MIN}..${FIREHOSE_FLOW_WINDOW_MAX}, default ${FIREHOSE_FLOW_WINDOW_DEFAULT})`,
      ),
    venues: z
      .array(z.string().min(1).max(32))
      .min(1)
      .max(FIREHOSE_VENUES_CAP)
      .optional()
      .describe(`Optional lowercase venue slugs filter (max ${FIREHOSE_VENUES_CAP})`),
  },
} satisfies Record<FirehoseToolName, z.ZodRawShape>

export const FIREHOSE_TOOL_TITLES: Record<FirehoseToolName, string> = {
  candle_recent_swaps: "Recent live Solana swaps from the firehose ring",
  candle_live_flow: "Live multi-mint Solana buy/sell flow from the firehose ring",
}

export const FIREHOSE_TOOL_DESCRIPTIONS: Record<FirehoseToolName, string> = {
  candle_recent_swaps:
    "Read bounded recent Solana swaps for one mint directly from Candle's live in-memory firehose ring buffer " +
    "(GET /v1/firehose/swaps, zero Birdeye lag/credits, newest-first). Preserves strict #1858 null semantics for unstated pool-state fields " +
    "(created_by, mayhem, signed virtual_tokens_in_pool, price_quote, reserves; never fabricates 0 or false)." +
    KEY_NOTE,
  candle_live_flow:
    "Aggregate live Solana buy/sell volume, net USD/SOL flow, unique traders/buyers/sellers, price change, and latest #1858 pool state " +
    "across 1..50 mints over a 5..300 second rolling window directly from Candle's live in-memory firehose ring buffer " +
    "(GET /v1/firehose/flow, zero Birdeye lag/credits). Unstated amounts and prices remain strictly null." +
    KEY_NOTE,
}

function refusal(code: string, error: string, extra?: Record<string, unknown>): FirehoseToolResult {
  return { text: JSON.stringify({ error, code, ...(extra ?? {}) }), isError: true }
}

function errorToResult(err: unknown): FirehoseToolResult {
  if (err instanceof CrossOriginRedirectError) {
    return refusal("CROSS_ORIGIN_REDIRECT", err.message)
  }
  if (err instanceof HaccValidationError) {
    return refusal(err.code, err.message)
  }
  if (err instanceof HaccApiError) {
    return refusal(err.code, err.message, {
      ...(err.status ? { status: err.status } : {}),
      ...(err.route ? { route: err.route } : {}),
      ...(err.body !== undefined ? { body: err.body } : {}),
    })
  }
  return refusal("FIREHOSE_ERROR", err instanceof Error ? err.message : "Unexpected firehose error.")
}

export async function executeFirehoseTool(
  name: FirehoseToolName,
  args: Record<string, unknown>,
  cfg: RequestConfig,
  env: Record<string, string | undefined>,
  doFetch: FetchLike = fetch,
): Promise<FirehoseToolResult> {
  const apiKey = cfg.apiKey?.trim() ?? ""
  if (!apiKey.startsWith("cndl_live_")) {
    return refusal("PRODUCTION_KEY_REQUIRED", FIREHOSE_PRODUCTION_KEY_MESSAGE)
  }

  let apiUrl: string
  try {
    apiUrl = resolveCandleDataUrl({ env })
  } catch (err) {
    return errorToResult(err)
  }

  try {
    const client = createCandleDataFirehoseClient({
      apiKey,
      apiUrl,
      authHeader: "x-api-key",
      fetch: doFetch as unknown as typeof fetch,
    })

    if (name === "candle_recent_swaps") {
      const result = await client.swaps({
        mint: String(args.mint ?? ""),
        ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
        ...(typeof args.since === "number" ? { since: args.since } : {}),
        ...(Array.isArray(args.venues) ? { venues: args.venues.map(String) } : {}),
        ...(typeof args.min_usd === "number" ? { min_usd: args.min_usd } : {}),
        ...(typeof args.min_sol === "number" ? { min_sol: args.min_sol } : {}),
      })
      return { text: JSON.stringify(result), isError: false }
    }

    const result = await client.flow({
      mints: Array.isArray(args.mints) ? args.mints.map(String) : [],
      ...(typeof args.window_seconds === "number" ? { window_seconds: args.window_seconds } : {}),
      ...(Array.isArray(args.venues) ? { venues: args.venues.map(String) } : {}),
    })
    return { text: JSON.stringify(result), isError: false }
  } catch (err) {
    return errorToResult(err)
  }
}
