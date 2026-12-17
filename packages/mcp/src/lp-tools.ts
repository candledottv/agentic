/**
 * Meteora DAMM v2 LP tools on Candle's agent rail (`apps/api/src/routes/agent-lp.ts`).
 *
 * Read tools (`candle_lp_pools`, `candle_lp_positions`, `candle_lp_operation`) and one-shot
 * embedded-wallet write tools (`candle_lp_add`, `candle_lp_remove`, `candle_lp_claim`).
 *
 * When registered with `embeddedLpOnly: true` (Hosted MCP), `candle_lp_positions` omits and
 * rejects `linkedWalletId` / non-embedded `wallet` arguments and always reads `wallet=embedded`.
 * The write tools target `POST /api/v1/agent/lp/{add,remove,claim}` (embedded Solana wallet only)
 * and refuse `linkedWalletId` before any request; TEE LP builds (`/:action/build`, `/confirm`)
 * are never called here.
 */

import { randomUUID } from "node:crypto"
import { z } from "zod"
import type { RequestConfig } from "./client"
import { type FetchLike, type ToolText, transportError } from "./orchestrate"
import { noteVersionHeaders } from "./update-notice"

export const LP_TOOL_NAMES = [
  "candle_lp_pools",
  "candle_lp_positions",
  "candle_lp_add",
  "candle_lp_remove",
  "candle_lp_claim",
  "candle_lp_operation",
] as const

export type LpToolName = (typeof LP_TOOL_NAMES)[number]

export const isLpTool = (name: string): name is LpToolName => (LP_TOOL_NAMES as readonly string[]).includes(name)

export interface ExecuteLpOptions {
  /** Hosted MCP mode: omit/reject linkedWalletId and always target the embedded wallet. */
  embeddedLpOnly?: boolean
}

const solanaAddress = z.string().min(1).describe("Solana base58 address")
const slippageBps = z
  .number()
  .int()
  .min(0)
  .max(1000)
  .optional()
  .describe("Slippage tolerance in bps (integer 0 to 1000, default 100)")
const clientTradeIdOptional = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe(
    "Stable idempotency id (1 to 128 chars). Reuse the exact same id and body on retry, or pass it to candle_lp_operation after an uncertain result. Generated automatically when omitted.",
  )

const lpPositionsLocalShape = {
  wallet: z
    .literal("embedded")
    .optional()
    .describe('Pass "embedded" to read the embedded Solana wallet (default when linkedWalletId is omitted)'),
  linkedWalletId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Solana TEE wallet id to read positions for (mutually exclusive with wallet)"),
} as const

const lpPositionsEmbeddedShape = {} as const

export const lpShapes = {
  candle_lp_pools: {
    token: solanaAddress.describe("Solana token mint address (base58) to list Meteora DAMM v2 pools for"),
    page: z.number().int().min(1).optional().describe("Page number (positive integer, default 1)"),
  },
  candle_lp_positions: lpPositionsLocalShape,
  candle_lp_add: {
    pool: solanaAddress.describe("Meteora DAMM v2 pool address (base58, from candle_lp_pools)"),
    token: solanaAddress.describe("Solana token mint address (base58) whose deposit amount is given in amountRaw"),
    amountRaw: z
      .string()
      .regex(/^[1-9]\d{0,19}$/, "a positive u64 integer string")
      .describe("Deposit amount of token in raw base units (positive u64 integer string)"),
    position: solanaAddress
      .optional()
      .describe("Existing position NFT mint (base58) to add liquidity to; omit to open a new position"),
    slippageBps,
    clientTradeId: clientTradeIdOptional,
  },
  candle_lp_remove: {
    position: solanaAddress.describe("Position NFT mint address (base58, from candle_lp_positions)"),
    percent: z
      .number()
      .gt(0)
      .max(100)
      .optional()
      .describe("Percentage of liquidity to remove (0.01 to 100, at most 2 decimals; default 100)"),
    slippageBps,
    clientTradeId: clientTradeIdOptional,
  },
  candle_lp_claim: {
    position: solanaAddress.describe("Position NFT mint address (base58, from candle_lp_positions)"),
    slippageBps,
    clientTradeId: clientTradeIdOptional,
  },
  candle_lp_operation: {
    clientTradeId: z
      .string()
      .min(1)
      .max(128)
      .describe("The clientTradeId returned by candle_lp_add, candle_lp_remove, or candle_lp_claim"),
  },
} as const

export const embeddedLpShapes = {
  ...lpShapes,
  candle_lp_positions: lpPositionsEmbeddedShape,
} as const

export const LP_TOOL_TITLES: Record<LpToolName, string> = {
  candle_lp_pools: "List Solana LP pools",
  candle_lp_positions: "List Solana LP positions",
  candle_lp_add: "Add Solana LP liquidity",
  candle_lp_remove: "Remove Solana LP liquidity",
  candle_lp_claim: "Claim Solana LP fees",
  candle_lp_operation: "Read LP operation status",
}

export const LP_TOOL_DESCRIPTIONS: Record<LpToolName, string> = {
  candle_lp_pools:
    "List Meteora DAMM v2 liquidity pools for a Solana token mint (GET /api/v1/agent/lp/pools/:token). " +
    "Returns pool addresses, token pairs, liquidity, fee tier, 24h volume, and indexed APR estimates. " +
    "Needs an agent API key of any scope. Reads only; moves nothing.",
  candle_lp_positions:
    "List Meteora DAMM v2 LP positions and unclaimed fees (GET /api/v1/agent/lp/positions). " +
    "Reads the account's embedded Solana wallet by default (wallet=embedded), or a bound Solana TEE wallet via linkedWalletId. " +
    "Needs an agent API key of any scope. Reads only; moves nothing.",
  candle_lp_add:
    "MOVES REAL FUNDS: add liquidity to a Meteora DAMM v2 pool on Solana from the account's embedded Solana wallet " +
    "(POST /api/v1/agent/lp/add). Candle builds, signs with the delegated embedded wallet, broadcasts, and confirms in one call. " +
    "Needs lp:write and a delegated embedded Solana wallet. Supply or keep the returned clientTradeId: if the outcome is " +
    "uncertain (LP_UNCONFIRMED or timeout), check candle_lp_operation or retry with the exact same clientTradeId and body; " +
    "never invent a new clientTradeId before verifying the first.",
  candle_lp_remove:
    "MOVES REAL FUNDS: remove liquidity from a Meteora DAMM v2 position owned by the account's embedded Solana wallet " +
    "(POST /api/v1/agent/lp/remove). Removes percent (0.01 to 100, default 100) back into the embedded Solana wallet. " +
    "Needs lp:write and a delegated embedded Solana wallet. Keep the returned clientTradeId; check candle_lp_operation or " +
    "retry with the exact same clientTradeId on an uncertain result.",
  candle_lp_claim:
    "MOVES REAL FUNDS: claim accrued trading fees from a Meteora DAMM v2 position owned by the account's embedded Solana wallet " +
    "(POST /api/v1/agent/lp/claim) back into that wallet. Needs lp:write and a delegated embedded Solana wallet. " +
    "Keep the returned clientTradeId; check candle_lp_operation or retry with the exact same clientTradeId on an uncertain result.",
  candle_lp_operation:
    "Read the status of an LP operation by clientTradeId (GET /api/v1/agent/lp/operations/:clientTradeId), settling an " +
    "unconfirmed embedded operation from chain without sending a second transaction. Needs lp:write. Reads only; moves nothing.",
}

export const EMBEDDED_LP_POSITIONS_DESCRIPTION =
  "List Meteora DAMM v2 LP positions and unclaimed fees for the account's embedded Solana wallet " +
  "(GET /api/v1/agent/lp/positions?wallet=embedded). Reads only; moves nothing."

function lpValidationError(message: string): ToolText {
  return {
    text: JSON.stringify({ success: false, error: { code: "VALIDATION_FAILED", message } }),
    isError: true,
  }
}

export interface BuiltLpRequest {
  url: string
  init: RequestInit
  clientTradeId?: string
}

export function buildLpRequest(
  name: LpToolName,
  args: Record<string, unknown>,
  cfg: RequestConfig,
  options: ExecuteLpOptions = {},
): BuiltLpRequest {
  if (!cfg.apiKey) {
    throw new Error("CANDLE_AGENT_API_KEY is required for this tool. Set it in the environment or MCP client config.")
  }
  const base = cfg.apiUrl.replace(/\/$/, "")
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-api-key": cfg.apiKey,
  }

  switch (name) {
    case "candle_lp_pools": {
      const token = String(args.token ?? "")
      const page = args.page
      const query = page !== undefined ? `?${new URLSearchParams({ page: String(page) })}` : ""
      return {
        url: `${base}/api/v1/agent/lp/pools/${encodeURIComponent(token)}${query}`,
        init: { method: "GET", headers },
      }
    }

    case "candle_lp_positions": {
      const wallet = args.wallet
      const linkedWalletId = args.linkedWalletId
      if (options.embeddedLpOnly) {
        if (linkedWalletId !== undefined) {
          throw new LpValidationError("Only the embedded wallet is supported here; omit linkedWalletId.")
        }
        if (wallet !== undefined && wallet !== "embedded") {
          throw new LpValidationError('Only the embedded wallet is supported here; wallet must be "embedded".')
        }
        return {
          url: `${base}/api/v1/agent/lp/positions?wallet=embedded`,
          init: { method: "GET", headers },
        }
      }
      if (wallet !== undefined && linkedWalletId !== undefined) {
        throw new LpValidationError("Pass exactly one of linkedWalletId and wallet.")
      }
      if (linkedWalletId !== undefined) {
        return {
          url: `${base}/api/v1/agent/lp/positions?${new URLSearchParams({ linkedWalletId: String(linkedWalletId) })}`,
          init: { method: "GET", headers },
        }
      }
      if (wallet !== undefined && wallet !== "embedded") {
        throw new LpValidationError('wallet must be "embedded".')
      }
      return {
        url: `${base}/api/v1/agent/lp/positions?wallet=embedded`,
        init: { method: "GET", headers },
      }
    }

    case "candle_lp_add": {
      if (args.linkedWalletId !== undefined) {
        throw new LpValidationError("candle_lp_add uses the embedded wallet only; omit linkedWalletId.")
      }
      if (args.wallet !== undefined && args.wallet !== "embedded") {
        throw new LpValidationError('candle_lp_add uses the embedded wallet only; omit wallet or pass "embedded".')
      }
      const clientTradeId =
        typeof args.clientTradeId === "string" && args.clientTradeId.length > 0 ? args.clientTradeId : randomUUID()
      const { pool, token, amountRaw, position, slippageBps: slippage } = args
      const body: Record<string, unknown> = {
        clientTradeId,
        pool,
        token,
        amountRaw,
        ...(position !== undefined ? { position } : {}),
        ...(slippage !== undefined ? { slippageBps: slippage } : {}),
      }
      return {
        url: `${base}/api/v1/agent/lp/add`,
        init: { method: "POST", headers, body: JSON.stringify(body) },
        clientTradeId,
      }
    }

    case "candle_lp_remove": {
      if (args.linkedWalletId !== undefined) {
        throw new LpValidationError("candle_lp_remove uses the embedded wallet only; omit linkedWalletId.")
      }
      if (args.wallet !== undefined && args.wallet !== "embedded") {
        throw new LpValidationError('candle_lp_remove uses the embedded wallet only; omit wallet or pass "embedded".')
      }
      const clientTradeId =
        typeof args.clientTradeId === "string" && args.clientTradeId.length > 0 ? args.clientTradeId : randomUUID()
      const { position, percent, slippageBps: slippage } = args
      const body: Record<string, unknown> = {
        clientTradeId,
        position,
        ...(percent !== undefined ? { percent } : {}),
        ...(slippage !== undefined ? { slippageBps: slippage } : {}),
      }
      return {
        url: `${base}/api/v1/agent/lp/remove`,
        init: { method: "POST", headers, body: JSON.stringify(body) },
        clientTradeId,
      }
    }

    case "candle_lp_claim": {
      if (args.linkedWalletId !== undefined) {
        throw new LpValidationError("candle_lp_claim uses the embedded wallet only; omit linkedWalletId.")
      }
      if (args.wallet !== undefined && args.wallet !== "embedded") {
        throw new LpValidationError('candle_lp_claim uses the embedded wallet only; omit wallet or pass "embedded".')
      }
      const clientTradeId =
        typeof args.clientTradeId === "string" && args.clientTradeId.length > 0 ? args.clientTradeId : randomUUID()
      const { position, slippageBps: slippage } = args
      const body: Record<string, unknown> = {
        clientTradeId,
        position,
        ...(slippage !== undefined ? { slippageBps: slippage } : {}),
      }
      return {
        url: `${base}/api/v1/agent/lp/claim`,
        init: { method: "POST", headers, body: JSON.stringify(body) },
        clientTradeId,
      }
    }

    case "candle_lp_operation": {
      const clientTradeId = String(args.clientTradeId ?? "")
      return {
        url: `${base}/api/v1/agent/lp/operations/${encodeURIComponent(clientTradeId)}`,
        init: { method: "GET", headers },
      }
    }
  }
}

class LpValidationError extends Error {}

export async function executeLpTool(
  name: LpToolName,
  args: Record<string, unknown>,
  cfg: RequestConfig,
  doFetch: FetchLike,
  options: ExecuteLpOptions = {},
): Promise<ToolText> {
  if (!cfg.apiKey) {
    return {
      text: JSON.stringify({
        success: false,
        error: {
          code: "MCP_VALIDATION",
          message: "CANDLE_AGENT_API_KEY is required for this tool. Set it in the environment or MCP client config.",
        },
      }),
      isError: true,
    }
  }
  let built: BuiltLpRequest
  try {
    built = buildLpRequest(name, args, cfg, options)
  } catch (error) {
    if (error instanceof LpValidationError) return lpValidationError(error.message)
    return lpValidationError(error instanceof Error ? error.message : String(error))
  }

  let res: Awaited<ReturnType<FetchLike>>
  try {
    res = await doFetch(built.url, built.init)
  } catch (thrown) {
    if (built.clientTradeId) return transportError("clientTradeId", built.clientTradeId, thrown)
    return {
      text: JSON.stringify({
        success: false,
        error: {
          code: "MCP_TRANSPORT",
          message: thrown instanceof Error ? thrown.message : String(thrown),
        },
      }),
      isError: true,
    }
  }

  noteVersionHeaders(res)
  let text = await res.text()
  if (built.clientTradeId) {
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && !("clientTradeId" in parsed)) {
        text = JSON.stringify({ clientTradeId: built.clientTradeId, ...(parsed as Record<string, unknown>) })
      }
    } catch {
      // Non-JSON response body: relay verbatim.
    }
  }
  return { text, ...(res.ok ? {} : { isError: true }) }
}
