/** Spec B: local-only tools. No signer; any configured Candle agent key suffices. */
import { z } from "zod"
import type { RequestConfig } from "./client"
import {
  PERPS_CANDLE_INTERVALS,
  type PerpsBookOptions,
  type PerpsCandlesOptions,
  type PerpsFundingHistoryOptions,
  PerpsMarketError,
  PerpsMarketReader,
  type PerpsMarketsOptions,
} from "./hyperliquid-markets"
import type { FetchLike, ToolText } from "./orchestrate"

export const PERPS_MARKET_TOOL_NAMES = [
  "candle_perps_markets",
  "candle_perps_market",
  "candle_perps_book",
  "candle_perps_candles",
  "candle_perps_funding_rates",
  "candle_perps_predicted_funding",
] as const
export type PerpsMarketToolName = (typeof PERPS_MARKET_TOOL_NAMES)[number]
export const perpsMarketShapes = {
  candle_perps_markets: {
    sort: z.enum(["volume", "oi", "funding", "change", "name"]).optional(),
    limit: z.number().int().min(1).max(500).optional(),
    all: z.boolean().optional(),
    // BE-3755: one builder-deployed (HIP-3) dex such as xyz, or all; absent lists the main exchange.
    dex: z
      .string()
      .regex(/^([A-Za-z0-9]{1,12}|all)$/)
      .optional()
      .describe("Builder-deployed (HIP-3) dex to list, such as xyz, or all; absent lists the main exchange"),
  },
  candle_perps_market: {
    coin: z.string().describe("Market name: BTC on the main exchange, or dex:COIN on a builder dex, such as xyz:TSLA"),
  },
  candle_perps_book: {
    coin: z.string(),
    depth: z.number().int().min(1).max(20).optional(),
    sigFigs: z.number().int().min(2).max(5).optional(),
  },
  candle_perps_candles: {
    coin: z.string(),
    interval: z.enum(PERPS_CANDLE_INTERVALS).optional(),
    count: z.number().int().min(1).max(5000).optional(),
    end: z.union([z.string(), z.number()]).optional(),
  },
  candle_perps_funding_rates: {
    coin: z.string().describe("Market name: BTC on the main exchange, or dex:COIN on a builder dex, such as xyz:TSLA"),
    start: z
      .union([z.string(), z.number()])
      .optional()
      .describe("ISO 8601 time or epoch milliseconds; default 24 hours before end. The window is at most 30 days."),
    end: z.union([z.string(), z.number()]).optional().describe("ISO 8601 time or epoch milliseconds; default now"),
  },
  candle_perps_predicted_funding: {},
}
export function createPerpsMarketExecutor(
  getConfig: () => RequestConfig,
  env: Record<string, string | undefined>,
  fetcher: FetchLike,
  now = Date.now,
) {
  let previous: RequestConfig | undefined
  let reader: PerpsMarketReader | undefined
  return async (tool: PerpsMarketToolName, args: Record<string, unknown>): Promise<ToolText> => {
    try {
      const cfg = getConfig()
      if (!reader || previous?.apiUrl !== cfg.apiUrl || previous?.apiKey !== cfg.apiKey) {
        previous = { ...cfg }
        reader = new PerpsMarketReader({
          apiKey: cfg.apiKey,
          network: env.CANDLE_HYPERLIQUID_NETWORK === "testnet" ? "testnet" : "mainnet",
          fetcher,
          now,
          readConfig: async () => {
            const response = await fetcher(`${cfg.apiUrl.replace(/\/+$/, "")}/api/v1/agent/perps/config`, {
              method: "GET",
              headers: { "x-api-key": cfg.apiKey as string },
              signal: AbortSignal.timeout(5000),
              redirect: "error",
            })
            if (!response.ok) throw new Error("config unavailable")
            return JSON.parse(await response.text())
          },
        })
      }
      if (!cfg.apiKey?.trim())
        throw new PerpsMarketError(
          "PERPS_KEY_REQUIRED",
          "Configure a Candle agent key (any scope) to read perps markets.",
        )
      const parsed = z.object(perpsMarketShapes[tool]).strict().safeParse(args)
      if (!parsed.success)
        return {
          text: JSON.stringify({ success: false, error: { code: "MCP_VALIDATION", message: parsed.error.message } }),
          isError: true,
        }
      const result =
        tool === "candle_perps_markets"
          ? await reader.markets(parsed.data as PerpsMarketsOptions)
          : tool === "candle_perps_market"
            ? await reader.market(args.coin as string)
            : tool === "candle_perps_book"
              ? await reader.book(args.coin as string, parsed.data as PerpsBookOptions)
              : tool === "candle_perps_candles"
                ? await reader.candles(args.coin as string, parsed.data as PerpsCandlesOptions)
                : tool === "candle_perps_funding_rates"
                  ? await reader.fundingHistory(args.coin as string, parsed.data as PerpsFundingHistoryOptions)
                  : await reader.predictedFunding()
      return { text: JSON.stringify(result) }
    } catch (error) {
      return {
        text: JSON.stringify({
          success: false,
          error: {
            code: error instanceof PerpsMarketError ? error.code : "PERPS_UNAVAILABLE",
            message: error instanceof Error ? error.message : "Market read failed.",
            retryable: error instanceof PerpsMarketError ? error.retryable : true,
          },
        }),
        isError: true,
      }
    }
  }
}
