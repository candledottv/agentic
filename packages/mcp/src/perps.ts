/**
 * Hyperliquid perps B (BE-646, spec 2026-10-01-hyperliquid-perps-tee-design.md, HL-ED-2, HL-ED-5,
 * HL-ED-11): the seven `candle_perps_*` tools, the MCP mirror of `candle perps`, and from perps C
 * (BE-647, HL-ED-8) `candle_perps_deposit`.
 *
 * Same discipline as the CLI and the SDK. Candle's server builds each action; this server
 * recomputes the action hash from the plaintext and checks the action type, Candle's builder and
 * the typed-data shape (`verifyPerpsBuild` in hyperliquid.ts, the SDK's file byte for byte) before
 * anything is signed; the relay signs; this server posts the signed action to Hyperliquid itself.
 * A build that fails the check is refused with nothing signed.
 *
 * Signing needs the key signer's private key, which an MCP server otherwise never holds. It reads
 * it from `CANDLE_KEY_SIGNER_PEM_FILE`, the plaintext PEM `candle tee signer new --out <pem>`
 * writes for exactly this kind of process. Without it the write tools refuse before any build, so
 * no claim is stamped and nothing is reserved. The reads need only the API key.
 *
 * `CANDLE_HYPERLIQUID_BUILDER` deliberately replaces this release's builder trust anchor; the
 * override is validated and shown in the preview. `CANDLE_HYPERLIQUID_NETWORK=testnet`
 * trades testnet.
 *
 * BE-1583 (spec 2026-10-17-hyperliquid-phase1-c-small-items-design.md): `candle_perps_fills` and
 * `candle_perps_funding` page history straight from Hyperliquid's `/info` (`perps-history.ts`, the
 * SDK's file byte for byte) and need only the API key; setup reads the account mode from
 * Hyperliquid first and checks Candle's answer, `ready` included; open and close take `clientId`,
 * and a retry under it returns the original operation with nothing signed.
 */

import { createPrivateKey, randomBytes, sign } from "node:crypto"
import { readFile } from "node:fs/promises"
import { z } from "zod"
import type { RequestConfig } from "./client"
import { hideEchoed, hideNotConfirmedMessage, hideSchema, isHideFlag } from "./hide"
import {
  HYPERLIQUID_EXCHANGE_URLS,
  HYPERLIQUID_STANDARD_ACCOUNT_MODES,
  type HyperliquidNetwork,
  type HyperliquidTypedData,
  hyperliquidAccountMode,
  hyperliquidCanonicalJson,
  hyperliquidClosePct,
  hyperliquidExchangeBody,
  hyperliquidExchangeOutcome,
  hyperliquidInfoRead,
  hyperliquidLandedWithRefusedLegs,
  hyperliquidRelayBody,
  hyperliquidSignatureHex,
  hyperliquidTrailingStopLostMessage,
  hyperliquidTrailingStopSeen,
  type PerpsIntentMethod,
  perpsSetupStatusProblem,
  resolveHyperliquidBuilder,
  type SpotIntentMethod,
  verifyPerpsBuild,
  verifyPerpsBuildAgainstVenue,
  verifySpotBuildAgainstVenue,
} from "./hyperliquid"
import {
  meteredFetcher,
  PERPS_FLATTEN_SCOPES,
  type PerpsFlattenBudget,
  type PerpsFlattenScope,
  type PerpsWeightMeter,
  PerpsWorkflowError,
  type PerpsWorkflowIo,
  perpsTpslParamsProblem,
  planPerpsFlatten,
  runPerpsFlatten,
  runPerpsTpsl,
} from "./hyperliquid-manage"
import { parsePerpDexs } from "./hyperliquid-markets"
import {
  type HyperliquidInfoFetcher,
  readHyperliquidClearinghouse,
  readHyperliquidDexClearinghouse,
} from "./hyperliquid-risk"
import type { FetchLike, ToolText } from "./orchestrate"
import { PERPS_HISTORY_MAX_LIMIT, PerpsHistoryError, readPerpsHistoryPage } from "./perps-history"
import { hyperliquidRefusedLegsMessage } from "./perps-legs"

import { engineInputs, executePerpsRisk, positionsAdditions } from "./perps-risk"

/** BE-1582 (spec A-12): the read-only risk tools; perps-risk.ts runs them. None signs. */
export const PERPS_RISK_TOOL_NAMES = [
  "candle_perps_account",
  "candle_perps_risk",
  "candle_perps_thresholds",
  "candle_perps_set_thresholds",
] as const
export type PerpsRiskToolName = (typeof PERPS_RISK_TOOL_NAMES)[number]

/**
 * BE-4217 (BE-4165 slice 03, BE-3771 HM2): Hyperliquid spot from the key's EVM TEE wallet, the MCP
 * mirror of `candle perps spot`. The order and cancel go through the same build, check, sign and
 * submit path as the perps writes, but the check is `verifySpotBuildAgainstVenue` (this machine's
 * own `spotMetaAndAssetCtxs` read), never the perps intent check, which refuses spot on purpose.
 */
export const PERPS_SPOT_TOOL_NAMES = [
  "candle_perps_spot_markets",
  "candle_perps_spot_balances",
  "candle_perps_spot_order",
  "candle_perps_spot_cancel",
] as const
export type PerpsSpotToolName = (typeof PERPS_SPOT_TOOL_NAMES)[number]

export const PERPS_TOOL_NAMES = [
  "candle_perps_setup",
  "candle_perps_open",
  "candle_perps_close",
  "candle_perps_cancel",
  "candle_perps_orders",
  "candle_perps_positions",
  "candle_perps_activity",
  "candle_perps_fills",
  "candle_perps_funding",
  "candle_perps_leverage",
  // Phase 1 D (BE-1584): management actions. Local only; the hosted server registers none of them.
  "candle_perps_modify",
  "candle_perps_margin",
  "candle_perps_tpsl",
  "candle_perps_schedule_cancel",
  "candle_perps_flatten",
  "candle_perps_flatten_plan",
  "candle_perps_reduce_only",
  // A reduce-only trailing stop Hyperliquid runs. Local only, never on the hosted server.
  "candle_perps_trailing_stop",
  ...PERPS_SPOT_TOOL_NAMES,
  ...PERPS_RISK_TOOL_NAMES,
] as const
export type PerpsToolName = (typeof PERPS_TOOL_NAMES)[number]

const isRiskTool = (tool: PerpsToolName): tool is PerpsRiskToolName =>
  (PERPS_RISK_TOOL_NAMES as readonly string[]).includes(tool)

const decimal = z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]+)?$/, "a plain decimal string")
const wallet = z
  .string()
  .optional()
  .describe(
    "embedded, or an EVM TEE wallet by id, address or label. Omitted: a position's own wallet, else the embedded wallet when this key may use it, else the key's only TEE wallet.",
  )
const submit = z
  .boolean()
  .optional()
  .describe(
    "false: build and check without venue submission. Embedded builds already carry the server signature. Default true.",
  )
const clientId = z
  .string()
  .regex(/^0x[0-9a-fA-F]{32}$/)
  .optional()
  .describe(
    "Optional client order id (0x + 32 hex) used as the order's cloid. Retrying with the same id and request returns " +
      "the original operation (replayed: true); embedded returns its stored signature and resumes submission. Another request under that id is refused (PERPS_CLIENT_ID_CONFLICT). Embedded open/close generate an id when omitted. Use a new id for a new order.",
  )
const epochMs = z.number().int().min(0)
const spotWallet = z
  .string()
  .refine((name) => name !== "embedded", "Hyperliquid spot signs only from the key's EVM TEE wallet")
  .optional()
  .describe(
    "The EVM TEE wallet by id, address or label. Defaults to the only one. Spot never uses the embedded wallet.",
  )
const spotCloid = z
  .string()
  .regex(/^0x[0-9a-fA-F]{32}$/)
  .describe("The cloid of a spot order Candle built for this wallet (from candle_perps_spot_order)")
const history = (max: number) => ({
  wallet,
  startTime: epochMs.optional().describe("Inclusive epoch milliseconds. Default: 7 days before endTime."),
  endTime: epochMs.optional().describe("Inclusive epoch milliseconds. Default: now, fixed into the cursor."),
  limit: z.number().int().min(1).max(max).optional().describe(`Rows per page (default 100, at most ${max}).`),
  cursor: z
    .string()
    .min(1)
    .max(200_000)
    .optional()
    .describe("nextCursor from the previous page. The window and limit must not change."),
})

export const perpsShapes = {
  candle_perps_setup: { wallet, submit },
  candle_perps_open: {
    coin: z.string().describe("A market on Hyperliquid's main perp exchange, e.g. BTC"),
    side: z.enum(["long", "short"]),
    size: decimal.describe('Size in the coin, decimal (e.g. "0.01")'),
    price: decimal.optional().describe("Limit price. Omit for a market order (IOC within slippageBps of the mid)."),
    tif: z.enum(["Gtc", "Alo", "Ioc"]).optional().describe("With price: time in force (default Gtc)"),
    slippageBps: z.number().int().min(1).optional(),
    takeProfit: decimal.optional().describe("Reduce-only take-profit trigger price"),
    stopLoss: decimal.optional().describe("Reduce-only stop-loss trigger price"),
    clientId,
    hide: hideSchema,
    wallet,
    submit,
  },
  candle_perps_close: {
    coin: z.string(),
    size: decimal.optional().describe("Part of the position to close; the whole position when omitted"),
    pct: z
      .string()
      .regex(/^(0|[1-9][0-9]{0,2})(\.[0-9]{1,4})?$/)
      .optional()
      .describe(
        "Instead of size: a percentage of the position (above 0, at most 100, at most 4 decimals), rounded down to the market's size step; a zero result is refused",
      ),
    slippageBps: z.number().int().min(1).optional(),
    clientId,
    hide: hideSchema,
    wallet,
    submit,
  },
  candle_perps_cancel: {
    cloid: z
      .string()
      .regex(/^0x[0-9a-fA-F]{32}$/)
      .describe("The cloid of an order Candle built (an open, or one of its take-profit / stop-loss legs)"),
    wallet,
    submit,
  },
  candle_perps_orders: { wallet, limit: z.number().int().min(1).max(200).optional() },
  candle_perps_positions: { wallet },
  candle_perps_activity: {
    wallet: wallet.describe(
      "The EVM TEE wallet by id, address or label. Its resting orders across the default and every builder perp dex, and withdrawals in flight.",
    ),
  },
  candle_perps_fills: history(PERPS_HISTORY_MAX_LIMIT.fills),
  candle_perps_funding: history(PERPS_HISTORY_MAX_LIMIT.funding),
  candle_perps_leverage: {
    coin: z.string(),
    leverage: z.number().int().min(1),
    mode: z.enum(["cross", "isolated"]).optional(),
    wallet,
    submit,
  },
  candle_perps_modify: {
    cloid: z
      .string()
      .regex(/^0x[0-9a-fA-F]{32}$/)
      .describe("The cloid of a resting order Candle built (not a take-profit / stop-loss leg)"),
    price: decimal.optional().describe("New limit price; the order's own when omitted"),
    size: decimal.optional().describe("New size; the order's own when omitted"),
    slippageBps: z.number().int().min(1).optional(),
    hide: hideSchema,
    wallet,
    submit,
  },
  candle_perps_margin: {
    coin: z.string(),
    amount: z
      .string()
      .regex(/^(0|[1-9][0-9]*)(\.[0-9]{1,6})?$/)
      .optional()
      .describe("Add this much USD of isolated margin to an isolated position (positive; never removes)"),
    mode: z
      .enum(["cross", "isolated"])
      .optional()
      .describe("Instead of amount: set the coin's margin mode (needs no position and no resting order in it)"),
    leverage: z.number().int().min(1).optional().describe("With mode: the leverage; the current one when omitted"),
    wallet,
    submit,
  },
  candle_perps_tpsl: {
    coin: z.string(),
    takeProfit: decimal.optional().describe("Attach or move the take-profit to this trigger price"),
    stopLoss: decimal.optional().describe("Attach or move the stop-loss to this trigger price"),
    removeTp: z.boolean().optional().describe("Remove the take-profit Candle built"),
    removeSl: z.boolean().optional().describe("Remove the stop-loss Candle built"),
    targetTp: z
      .string()
      .regex(/^0x[0-9a-fA-F]{32}$/)
      .optional()
      .describe("Which take-profit, when several match"),
    targetSl: z
      .string()
      .regex(/^0x[0-9a-fA-F]{32}$/)
      .optional()
      .describe("Which stop-loss, when several match"),
    hide: hideSchema,
    wallet,
    submit: submit.describe(
      "false: build and check only the first step (cancel for a replacement), returning steps[].preview.terms and fee warnings without signing or submitting",
    ),
  },
  candle_perps_schedule_cancel: {
    seconds: z.number().int().min(5).optional().describe("Set the timer this many seconds from now (at least 5)"),
    clear: z.boolean().optional().describe("true: clear the timer instead"),
    wallet,
    submit,
  },
  candle_perps_flatten: {
    wallet,
    submit,
    scope: z
      .enum(PERPS_FLATTEN_SCOPES as [PerpsFlattenScope, ...PerpsFlattenScope[]])
      .optional()
      .describe(
        "all (default): the main perp exchange and every builder-deployed (HIP-3) one. main-perps: the main one only; the rest is read and named, not touched. A client named candle-harness that sends no scope runs main-perps.",
      ),
  },
  candle_perps_flatten_plan: {
    wallet,
    scope: z
      .enum(PERPS_FLATTEN_SCOPES as [PerpsFlattenScope, ...PerpsFlattenScope[]])
      .optional()
      .describe("The scope a flatten would run: all (default) or main-perps"),
  },
  candle_perps_trailing_stop: {
    action: z
      .enum(["cancel", "list"])
      .optional()
      .describe(
        "Omitted: place one trailing stop on the position. cancel: one by its oid. list: the coin's trailing stops",
      ),
    coin: z.string().describe("The position's market, e.g. BTC or xyz:TSLA"),
    size: decimal.optional().describe("place: part of the position to protect; the whole position when omitted"),
    trailPct: z
      .string()
      .regex(/^(0|[1-9][0-9]*)(\.[0-9]{1,4})?$/, "a percentage with at most 4 decimals")
      .optional()
      .describe('place: the trailing distance as a percent of the price, e.g. "1.5" for 1.5%. Give this or trailPx'),
    trailPx: decimal.optional().describe("place: the trailing distance in price units instead of trailPct"),
    activationPx: decimal
      .optional()
      .describe(
        "place: start trailing only once the mark reaches this price (above the mark to close a long, below to close a short); at once when omitted",
      ),
    oid: z.number().int().min(0).optional().describe("cancel: the trailing stop's Hyperliquid order id, from list"),
    hide: hideSchema,
    wallet,
    submit,
  },
  candle_perps_spot_markets: {
    all: z.boolean().optional().describe("true: also list the pairs Candle refuses, each with its refusal"),
    limit: z.number().int().min(1).max(500).optional().describe("Rows (1 to 500, default 50), by 24 h volume"),
  },
  candle_perps_spot_balances: { wallet: spotWallet },
  candle_perps_spot_order: {
    pair: z
      .string()
      .regex(/^([A-Za-z0-9]{1,20}\/[A-Za-z0-9]{1,20}|@(0|[1-9][0-9]{0,5}))$/, "a pair such as HYPE/USDC, or @107")
      .describe("The spot pair, HYPE/USDC, or Hyperliquid's index, @107. Pairs quoted in USDC only."),
    side: z.enum(["buy", "sell"]),
    size: decimal.describe('Size in the base token, decimal (e.g. "1.5")'),
    price: decimal
      .optional()
      .describe("Limit price in USDC. Omit for a market order (IOC within slippageBps of the mid)."),
    tif: z
      .enum(["Gtc", "Alo", "Ioc"])
      .optional()
      .describe("Time in force. Gtc (default) and Alo need price; a market order is always Ioc."),
    slippageBps: z.number().int().min(1).optional(),
    clientId,
    hide: hideSchema,
    wallet: spotWallet,
    submit,
  },
  candle_perps_spot_cancel: { cloid: spotCloid, wallet: spotWallet, submit },
  candle_perps_reduce_only: {
    on: z
      .boolean()
      .optional()
      .describe("Omit to read. true turns this key's reduce-only on. false is refused: only the owner turns it off"),
  },
} as const

const PATHS: Record<Exclude<PerpsToolName, PerpsRiskToolName>, string> = {
  candle_perps_setup: "/api/v1/agent/perps/setup",
  candle_perps_open: "/api/v1/agent/perps/open",
  candle_perps_close: "/api/v1/agent/perps/close",
  candle_perps_cancel: "/api/v1/agent/perps/cancel",
  candle_perps_orders: "/api/v1/agent/perps/orders",
  candle_perps_positions: "/api/v1/agent/perps/positions",
  candle_perps_activity: "/api/v1/agent/perps/overview/activity",
  candle_perps_fills: "",
  candle_perps_funding: "",
  candle_perps_leverage: "/api/v1/agent/perps/leverage",
  candle_perps_modify: "/api/v1/agent/perps/modify",
  candle_perps_margin: "/api/v1/agent/perps/margin",
  candle_perps_tpsl: "/api/v1/agent/perps/tpsl",
  candle_perps_schedule_cancel: "/api/v1/agent/perps/schedule-cancel",
  candle_perps_flatten: "",
  candle_perps_flatten_plan: "",
  candle_perps_reduce_only: "/api/v1/agent/keys/self/perps-reduce-only",
  candle_perps_trailing_stop: "/api/v1/agent/perps/trailing-stop",
  candle_perps_spot_markets: "/api/v1/agent/perps/spot/markets",
  candle_perps_spot_balances: "/api/v1/agent/perps/spot/balances",
  candle_perps_spot_order: "/api/v1/agent/perps/spot/order",
  candle_perps_spot_cancel: "/api/v1/agent/perps/spot/cancel",
}

const isSpotTool = (tool: PerpsToolName): tool is PerpsSpotToolName =>
  (PERPS_SPOT_TOOL_NAMES as readonly string[]).includes(tool)

/** Spot signs only from the key's EVM TEE wallet: refused before any request. */
const SPOT_TEE_ONLY =
  "Hyperliquid spot signs only from the key's EVM TEE wallet; the embedded wallet is not offered for spot. Nothing was requested."

export function fail(code: string, message: string, extra: Record<string, unknown> = {}): ToolText {
  return { text: JSON.stringify({ success: false, error: { code, message }, ...extra }), isError: true }
}

interface WalletRow {
  id: string
  address: string
  label?: string
  chain: string
  privyWalletId?: string
}

export class Refusal extends Error {
  constructor(readonly tool: ToolText) {
    super("refused")
  }
}

export async function call(
  cfg: RequestConfig,
  fetch: FetchLike,
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const res = await fetch(`${cfg.apiUrl.replace(/\/$/, "")}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(cfg.apiKey ? { "x-api-key": cfg.apiKey } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = text
  }
  if (!res.ok) {
    // An API that predates the perps router answers a bare 404.
    if (res.status === 404 && (typeof parsed !== "object" || parsed === null))
      throw new Refusal(fail("PERPS_NOT_ENABLED", "This Candle deployment does not serve perps routes."))
    throw Object.assign(
      new Refusal({ text: typeof parsed === "string" ? parsed : JSON.stringify(parsed), isError: true }),
      { httpStatus: res.status },
    )
  }
  if (typeof parsed !== "object" || parsed === null) throw new Refusal(fail("INVALID_RESPONSE", "Not a JSON object"))
  return parsed as Record<string, unknown>
}

/**
 * With no wallet named, what the wallet is for: a position (one coin's, or any) is acted on, or
 * read, in the wallet that holds it. `teeOnly` is for actions the embedded wallet does not offer.
 */
export interface WalletChoice {
  /** `anyExchange`: a perps position on the main exchange or any builder-deployed one (flatten). */
  holding?: { coin?: string; network: HyperliquidNetwork; anyExchange?: boolean; meter?: PerpsWeightMeter }
  teeOnly?: boolean
}

/** Whether `address` holds a perps position on any exchange: one `perpDexs` read, shared, then 2 a dex. */
async function holdsPositionAnywhere(
  fetch: FetchLike,
  holding: NonNullable<WalletChoice["holding"]>,
  address: string,
  dexes: { list?: Promise<string[]> },
): Promise<boolean> {
  const fetcher = meteredFetcher(fetch as never, holding.meter ?? { used: 0 })
  dexes.list ??= hyperliquidInfoRead(fetcher, holding.network, { type: "perpDexs" }).then((value) =>
    parsePerpDexs(value).map((d) => d.name),
  )
  const names = ["", ...(await dexes.list)]
  const states = await Promise.all(
    names.map((dex) =>
      hyperliquidInfoRead(fetcher, holding.network, {
        type: "clearinghouseState",
        user: address.toLowerCase(),
        ...(dex ? { dex } : {}),
      }),
    ),
  )
  return states.some((state) => {
    const rows = (state as { assetPositions?: unknown } | null)?.assetPositions
    if (!Array.isArray(rows)) throw new Error("Hyperliquid returned an unreadable account state")
    return rows.some((r) => {
      const szi = (r as { position?: { szi?: unknown } })?.position?.szi
      return typeof szi === "string" && !/^-?0+(\.0+)?$/.test(szi)
    })
  })
}

async function holdsPosition(
  fetch: FetchLike,
  holding: NonNullable<WalletChoice["holding"]>,
  address: string,
): Promise<boolean> {
  const fetcher = fetch as unknown as HyperliquidInfoFetcher
  const dex = holding.coin?.includes(":") ? holding.coin.split(":")[0] : undefined
  const state = dex
    ? await readHyperliquidDexClearinghouse(fetcher, holding.network, address, dex as string)
    : await readHyperliquidClearinghouse(fetcher, holding.network, address)
  return state.positions.some(
    (p) => (holding.coin === undefined || p.coin === holding.coin) && !/^-?0+(\.0+)?$/.test(p.szi),
  )
}

/**
 * The wallet a perps tool acts on. A named wallet (`embedded`, or a TEE wallet's id, label or
 * address) is that wallet. With none named, a position is the wallet that holds it; otherwise the
 * embedded wallet when this key may use it, then the key's only EVM TEE wallet.
 */
export async function walletFor(
  cfg: RequestConfig,
  fetch: FetchLike,
  name: string | undefined,
  scope?: string,
  choice: WalletChoice = {},
): Promise<{ row: WalletRow; appId: string }> {
  const embedded = async () => {
    const found = await call(cfg, fetch, "GET", "/api/v1/agent/wallets/embedded")
    const evm = (found.wallets as { evm?: { address?: string } | null } | undefined)?.evm
    if (!evm?.address || (scope && found.embeddedWalletPermission === "denied"))
      throw new Refusal(fail("AGENT_WALLET_MISSING", "Embedded EVM wallet unavailable"))
    return { row: { id: "embedded", address: evm.address.toLowerCase(), chain: "evm" }, appId: "" }
  }
  if (name === "embedded") return embedded()
  const listed = await call(cfg, fetch, "GET", "/api/v1/agent/wallets/trading")
  if (scope && !(Array.isArray(listed.scopes) && listed.scopes.includes(scope)))
    throw new Refusal(fail("SCOPE_MISSING", `The key needs ${scope}.`))
  const rows = (Array.isArray(listed.page) ? listed.page : []) as WalletRow[]
  const evm = rows.filter((row) => row.chain === "evm")
  const appId = typeof listed.privyAppId === "string" ? listed.privyAppId : ""
  const named = (wallets: WalletRow[]) => wallets.map((row) => row.label ?? row.id).join(", ")
  const teeRequired = () =>
    new Refusal(
      fail(
        "TEE_WALLET_REQUIRED",
        evm.length === 0
          ? "This key has no EVM TEE wallet bound to it."
          : `Name exactly one EVM TEE wallet: ${named(evm)}`,
      ),
    )
  if (name !== undefined) {
    const matches = evm.filter(
      (row) => row.id === name || row.label === name || row.address.toLowerCase() === name.toLowerCase(),
    )
    if (matches.length !== 1) throw teeRequired()
    return { row: matches[0] as WalletRow, appId }
  }
  const own = choice.teeOnly ? null : await embedded().catch(() => null)
  const candidates = [...(own ? [own] : []), ...evm.map((row) => ({ row, appId }))]
  if (choice.holding && candidates.length > 1) {
    const holders: typeof candidates = []
    const dexes: { list?: Promise<string[]> } = {}
    try {
      for (const candidate of candidates)
        if (
          choice.holding.anyExchange
            ? await holdsPositionAnywhere(fetch, choice.holding, candidate.row.address, dexes)
            : await holdsPosition(fetch, choice.holding, candidate.row.address)
        )
          holders.push(candidate)
    } catch {
      throw new Refusal(
        fail(
          "PERPS_UNAVAILABLE",
          `Could not read which wallet holds the position. Name one with wallet: ${named(candidates.map((c) => c.row))}. Nothing was requested.`,
        ),
      )
    }
    if (holders.length === 1) return holders[0] as { row: WalletRow; appId: string }
    if (holders.length > 1)
      throw new Refusal(
        fail(
          "PERPS_WALLET_AMBIGUOUS",
          `${choice.holding.coin ? `A ${choice.holding.coin} position is` : "Positions are"} open on more than one wallet: ${named(holders.map((h) => h.row))}. Name one with wallet. Nothing was requested.`,
        ),
      )
  }
  if (own) return own
  if (evm.length === 1) return { row: evm[0] as WalletRow, appId }
  throw teeRequired()
}

/** The key's EVM TEE wallet for spot: never the embedded wallet, even as a fallback. */
async function spotWalletFor(
  cfg: RequestConfig,
  fetch: FetchLike,
  name: string | undefined,
  scope?: string,
): Promise<{ row: WalletRow; appId: string }> {
  if (name === "embedded") throw new Refusal(fail("TEE_WALLET_REQUIRED", SPOT_TEE_ONLY))
  const found = await walletFor(cfg, fetch, name, scope, { teeOnly: true })
  if (found.row.id === "embedded")
    throw new Refusal(
      fail("TEE_WALLET_REQUIRED", "This key has no EVM TEE wallet bound to it. Spot signs only from one."),
    )
  return found
}

function builderPin(env: Record<string, string | undefined>) {
  try {
    return resolveHyperliquidBuilder(env.CANDLE_HYPERLIQUID_BUILDER)
  } catch (error) {
    throw new Refusal(fail("PERPS_BUILD_REFUSED", (error as Error).message))
  }
}

export interface ExecutePerpsOptions {
  /**
   * Hosted MCP mode: force walletId="embedded", omit/reject non-embedded wallet selection fields,
   * and skip local PEM signer checks (the server signs embedded perps orders and executes embedded
   * deposits in one shot).
   */
  embeddedPerpsOnly?: boolean
  /**
   * Under candle mcp with no PEM, one of the five writes its CLI signs from the keychain once a TEE
   * wallet is named: a TEE wallet chosen with none named is refused with that next step.
   */
  keychainRunner?: boolean
  /** The MCP client's own name from initialize (`clientInfo.name`): a flatten from candle-harness with no scope runs main-perps. */
  clientName?: string
  /** Hosted MCP: the process-wide budget a flatten's optional order reads wait on. */
  flattenBudget?: PerpsFlattenBudget
}

/** The harness that runs flatten as its main-perps safety card, through candle mcp, from 0.8.0. */
export const HARNESS_CLIENT_NAME = "candle-harness"

/**
 * The scope a flatten runs: the one sent, else `all`, except that a client naming itself
 * candle-harness and sending none runs `main-perps`, which is what every harness release asks for.
 */
export function perpsFlattenScopeFor(args: Record<string, unknown>, clientName: string | undefined): PerpsFlattenScope {
  if (args.scope === "all" || args.scope === "main-perps") return args.scope
  return clientName === HARNESS_CLIENT_NAME ? "main-perps" : "all"
}

const EMBEDDED_PERPS_WALLET_FIELDS = [
  "wallet",
  "walletId",
  "payerWalletId",
  "destinationWalletId",
  "perpsWallet",
  "perpsWalletId",
  "linkedWalletId",
] as const

/** Strip wallet-selection keys from a perps tool schema when registered in embedded-only mode. */
export function embeddedPerpsShape<T extends Record<string, unknown>>(shape: T): Omit<T, "wallet" | "perpsWallet"> {
  const { wallet: _w, perpsWallet: _p, ...rest } = shape
  return rest
}

function embeddedPerpsWalletRefusal(args: Record<string, unknown>): ToolText | null {
  for (const field of EMBEDDED_PERPS_WALLET_FIELDS) {
    const value = args[field]
    if (value !== undefined && value !== "embedded") {
      return fail("VALIDATION_FAILED", `Only the embedded wallet is supported here; omit ${field} or pass "embedded".`)
    }
  }
  return null
}

/** Run one `candle_perps_*` tool. */
export async function executePerps(
  tool: PerpsToolName,
  args: Record<string, unknown>,
  cfg: RequestConfig,
  env: Record<string, string | undefined>,
  fetch: FetchLike,
  options: ExecutePerpsOptions = {},
): Promise<ToolText> {
  if (!cfg.apiKey) return fail("MCP_VALIDATION", "CANDLE_AGENT_API_KEY is required for this tool.")
  const embeddedOnly = options.embeddedPerpsOnly === true
  if (embeddedOnly) {
    const refused = embeddedPerpsWalletRefusal(args)
    if (refused) return refused
  }
  if (isRiskTool(tool)) {
    const riskArgs = embeddedOnly ? { ...args, wallet: "embedded" } : args
    return executePerpsRisk(tool, riskArgs, cfg, env, fetch)
  }
  const network: HyperliquidNetwork = env.CANDLE_HYPERLIQUID_NETWORK === "testnet" ? "testnet" : "mainnet"
  const name = embeddedOnly ? "embedded" : typeof args.wallet === "string" ? args.wallet : undefined
  try {
    if (tool === "candle_perps_orders" || tool === "candle_perps_positions") {
      const { row } = await walletFor(
        cfg,
        fetch,
        name,
        undefined,
        tool === "candle_perps_positions" ? { holding: { network } } : {},
      )
      const query = new URLSearchParams({ walletId: row.id })
      if (typeof args.limit === "number") query.set("limit", String(args.limit))
      const result = await call(cfg, fetch, "GET", `${PATHS[tool]}?${query}`)
      // BE-1582 (spec A-3): positions keeps the server's fields and adds rows, accountLine and risk
      // from a direct read of Hyperliquid by this server.
      if (tool === "candle_perps_positions")
        return { text: JSON.stringify({ ...result, ...(await positionsAdditions(cfg, fetch, env, row)) }) }
      return { text: JSON.stringify(result) }
    }
    if (tool === "candle_perps_flatten_plan") {
      // What candle_perps_flatten would touch, by the same scan and the same wallet rule. A read: no
      // signer, no build, nothing recorded.
      const meter: PerpsWeightMeter = { used: 0 }
      const { row } = await walletFor(cfg, fetch, name, undefined, {
        holding: { network, anyExchange: true, meter },
      })
      const scope: PerpsFlattenScope = args.scope === "main-perps" ? "main-perps" : "all"
      const plan = await planPerpsFlatten(
        { network, walletId: row.id, address: row.address, fetcher: fetch as never, now: Date.now },
        { scope, meter },
      )
      return { text: JSON.stringify(plan) }
    }
    if (tool === "candle_perps_activity") {
      // BE-3758: the owner-side activity read (open orders across every perp dex, withdrawals in
      // flight) for one of the account's EVM TEE wallets. Read-only; needs account:read.
      const { row } = await walletFor(cfg, fetch, name, undefined, { teeOnly: true })
      const result = await call(
        cfg,
        fetch,
        "GET",
        `/api/v1/agent/perps/overview/activity?walletId=${encodeURIComponent(row.id)}`,
      )
      return { text: JSON.stringify(result) }
    }
    if (tool === "candle_perps_fills" || tool === "candle_perps_funding") {
      // Candle resolves only which EVM TEE wallet is this key's; the history comes straight from
      // Hyperliquid, and the API key never goes there.
      const { row } = await walletFor(cfg, fetch, name)
      try {
        const page = await readPerpsHistoryPage({
          kind: tool === "candle_perps_fills" ? "fills" : "funding",
          network,
          walletId: row.id,
          address: row.address,
          options: {
            ...(typeof args.startTime === "number" ? { startTime: args.startTime } : {}),
            ...(typeof args.endTime === "number" ? { endTime: args.endTime } : {}),
            ...(typeof args.limit === "number" ? { limit: args.limit } : {}),
            ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}),
          },
          fetch: fetch as never,
          now: Date.now,
        })
        return { text: JSON.stringify(page) }
      } catch (error) {
        if (error instanceof PerpsHistoryError)
          return fail(error.code, error.message, {
            ...(error.extra.field ? { field: error.extra.field } : {}),
            ...(error.extra.retryable ? { retryable: true } : {}),
            ...(error.extra.retryAfterMs !== undefined ? { retryAfterMs: error.extra.retryAfterMs } : {}),
          })
        throw error
      }
    }

    if (tool === "candle_perps_reduce_only") return await executeReduceOnly(args, cfg, fetch)
    if (tool === "candle_perps_trailing_stop" && args.action === "list") {
      const { row } = await walletFor(cfg, fetch, name, undefined, { holding: { coin: String(args.coin), network } })
      const query = new URLSearchParams({ walletId: row.id, coin: String(args.coin) })
      return { text: JSON.stringify(await call(cfg, fetch, "GET", `${PATHS[tool]}?${query}`)) }
    }

    // BE-4217: spot reads. Markets names no wallet; balances is the EVM TEE wallet's, never embedded.
    if (isSpotTool(tool) && name === "embedded") return fail("TEE_WALLET_REQUIRED", SPOT_TEE_ONLY)
    if (tool === "candle_perps_spot_markets") {
      const query = new URLSearchParams()
      if (typeof args.limit === "number") query.set("limit", String(args.limit))
      if (args.all === true) query.set("all", "true")
      return { text: JSON.stringify(await call(cfg, fetch, "GET", `${PATHS[tool]}${query.size ? `?${query}` : ""}`)) }
    }
    if (tool === "candle_perps_spot_balances") {
      const { row } = await spotWalletFor(cfg, fetch, name)
      return {
        text: JSON.stringify(
          await call(cfg, fetch, "GET", `${PATHS[tool]}?${new URLSearchParams({ walletId: row.id })}`),
        ),
      }
    }

    // A write. Inputs are checked first, then the signer, both before any build, so a request that
    // cannot be signed stamps nothing.
    const {
      wallet: _w,
      walletId: _wid,
      payerWalletId: _pid,
      destinationWalletId: _did,
      perpsWallet: _pw,
      perpsWalletId: _pwid,
      linkedWalletId: _lwid,
      submit: _s,
      hide: hideArg,
      ...rest
    } = args
    const trailingCancel = tool === "candle_perps_trailing_stop" && args.action === "cancel"
    // BE-3996: sent as `hide: true` only when asked, so no other body carries the word.
    const hide =
      isHideFlag(hideArg) &&
      [
        "candle_perps_open",
        "candle_perps_close",
        "candle_perps_modify",
        "candle_perps_tpsl",
        "candle_perps_spot_order",
        "candle_perps_trailing_stop",
      ].includes(tool) &&
      !trailingCancel
    let clientId = typeof rest.clientId === "string" ? rest.clientId.toLowerCase() : undefined
    let fields: Record<string, unknown> = {
      ...rest,
      ...(clientId !== undefined ? { clientId } : {}),
      ...(hide ? { hide: true } : {}),
    }
    let path = PATHS[tool]
    let method = path.split("/").at(-1) as PerpsIntentMethod | SpotIntentMethod
    if (tool === "candle_perps_spot_order") {
      // The route's field is `market`; the order type is explicit, as the CLI sends it.
      const { pair, ...order } = fields
      if (order.tif !== undefined && order.tif !== "Ioc" && order.price === undefined)
        return fail("MCP_VALIDATION", "tif Gtc or Alo needs price; a market order is always Ioc.")
      fields = { market: pair, ...order, type: order.price === undefined ? "market" : "limit" }
      if (order.price === undefined) delete fields.tif
      method = "spotOrder"
    }
    if (tool === "candle_perps_spot_cancel") {
      fields = { cloid: String(fields.cloid).toLowerCase() }
      method = "spotCancel"
    }
    if (tool === "candle_perps_close") {
      if (fields.pct !== undefined && fields.size !== undefined)
        return fail("MCP_VALIDATION", "Give size or pct, not both.")
      if (fields.pct !== undefined && hyperliquidClosePct(fields.pct) === null)
        return fail("MCP_VALIDATION", "pct must be above 0 and at most 100, with at most 4 decimals.")
    }
    if (tool === "candle_perps_modify") {
      if (fields.price === undefined && fields.size === undefined)
        return fail("MCP_VALIDATION", "Give price, size, or both.")
      fields = { ...fields, cloid: String(fields.cloid).toLowerCase() }
    }
    if (tool === "candle_perps_margin") {
      if ((fields.amount === undefined) === (fields.mode === undefined))
        return fail("MCP_VALIDATION", "Give amount or mode, exactly one.")
      if (fields.amount !== undefined) {
        if (fields.leverage !== undefined) return fail("MCP_VALIDATION", "leverage goes with mode.")
        if (/^0+(\.0+)?$/.test(String(fields.amount))) return fail("MCP_VALIDATION", "amount must be positive.")
        fields = { coin: fields.coin, amount: fields.amount }
        method = "margin"
      } else {
        path = PATHS.candle_perps_leverage
        method = "leverage"
        fields = {
          coin: fields.coin,
          mode: fields.mode,
          ...(fields.leverage !== undefined ? { leverage: fields.leverage } : {}),
        }
      }
    }
    if (tool === "candle_perps_schedule_cancel") {
      const clear = fields.clear === true
      if (clear === (fields.seconds !== undefined)) return fail("MCP_VALIDATION", "Give seconds, or clear: true.")
      fields = clear ? { clear: true } : { seconds: fields.seconds }
      method = "scheduleCancel"
    }
    if (tool === "candle_perps_tpsl") {
      const problem = perpsTpslParamsProblem(fields as never)
      if (problem) return fail("MCP_VALIDATION", problem)
    }
    if (tool === "candle_perps_trailing_stop") {
      const { action: _a, oid, coin, size, trailPct, trailPx, activationPx } = fields
      if (trailingCancel) {
        if (oid === undefined) return fail("MCP_VALIDATION", "cancel needs the trailing stop's oid.")
        if ([size, trailPct, trailPx, activationPx].some((v) => v !== undefined))
          return fail("MCP_VALIDATION", "cancel takes coin and oid only.")
        path = `${path}/cancel`
        method = "cancel"
        fields = { coin, oid }
      } else {
        if (oid !== undefined) return fail("MCP_VALIDATION", "oid goes with action cancel.")
        if ((trailPct === undefined) === (trailPx === undefined))
          return fail("MCP_VALIDATION", "Give one trailing distance: trailPct or trailPx.")
        method = "trailingStop"
        fields = {
          coin,
          ...(size !== undefined ? { size } : {}),
          ...(trailPct !== undefined ? { trailPct } : {}),
          ...(trailPx !== undefined ? { trailPx } : {}),
          ...(activationPx !== undefined ? { activationPx } : {}),
          ...(hide ? { hide: true } : {}),
        }
      }
    }
    // A flatten counts the reads that chose its wallet toward its own weight cap.
    const flattenMeter: PerpsWeightMeter = { used: 0 }
    const holding =
      tool === "candle_perps_close" || tool === "candle_perps_tpsl" || tool === "candle_perps_trailing_stop"
        ? { holding: { coin: String(fields.coin), network } }
        : tool === "candle_perps_flatten"
          ? { holding: { network, anyExchange: true, meter: flattenMeter } }
          : {}
    const { row, appId } = isSpotTool(tool)
      ? await spotWalletFor(cfg, fetch, name, "perps:write")
      : await walletFor(cfg, fetch, name, "perps:write", holding)
    if (row.id === "embedded" && ["open", "close"].includes(method) && clientId === undefined) {
      clientId = `0x${randomBytes(16).toString("hex")}`
      fields.clientId = clientId
    }
    const willSubmit = args.submit !== false
    const pemFile = env.CANDLE_KEY_SIGNER_PEM_FILE?.trim()
    let signerPem: string | null = null
    if (willSubmit && row.id !== "embedded") {
      if (!pemFile)
        return fail(
          "SIGNER_UNAVAILABLE",
          options.keychainRunner && name === undefined
            ? `Name this wallet in wallet ("${row.label ?? row.address}") and candle mcp signs it with this machine's keychain. Nothing was signed.`
            : "Set CANDLE_KEY_SIGNER_PEM_FILE to the key signer PEM (candle tee signer new --out <pem>) to sign perps actions.",
        )
      try {
        signerPem = await readFile(pemFile, "utf8")
        createPrivateKey(signerPem)
      } catch {
        return fail("SIGNER_UNAVAILABLE", "CANDLE_KEY_SIGNER_PEM_FILE does not hold a readable private key PEM.")
      }
    }
    const builder = builderPin(env)
    let embeddedSignature: unknown
    const relaySign = async (typedData: HyperliquidTypedData): Promise<string> => {
      if (row.id === "embedded") return hyperliquidSignatureHex(embeddedSignature)
      if (signerPem === null || !appId || !row.privyWalletId)
        throw new Refusal(fail("SIGNER_UNAVAILABLE", "The server did not return its relay identifiers."))
      const body = hyperliquidRelayBody(typedData)
      const payload = hyperliquidCanonicalJson({
        body,
        headers: { "privy-app-id": appId },
        method: "POST",
        url: `https://api.privy.io/v1/wallets/${row.privyWalletId}/rpc`,
        version: 1,
      })
      const authorizationSignature = sign("sha256", Buffer.from(payload), signerPem).toString("base64")
      const relay = await call(cfg, fetch, "POST", `/api/v1/agent/wallets/${encodeURIComponent(row.id)}/sign`, {
        authorizationSignature,
        body,
      })
      if (typeof relay.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(relay.signature))
        throw new Refusal(fail("INVALID_RESPONSE", "The relay did not return a signature."))
      return relay.signature
    }

    // Candle learns what a submit did only by reading Hyperliquid back, so a confirmed write asks once.
    // Best effort: null when the read-back failed, never a failed submit.
    const settleBack = async (): Promise<unknown[] | null> => {
      const answer = await call(cfg, fetch, "POST", "/api/v1/agent/perps/reconcile", { walletId: row.id }).catch(
        () => null,
      )
      return Array.isArray(answer?.settled) ? answer.settled : null
    }

    if (tool === "candle_perps_tpsl" || tool === "candle_perps_flatten") {
      // Calling the tool is the caller's intent: no prompt is invented (spec D, section 3).
      // The workflow retains previews/terms and fee warnings in this tool's JSON result, even
      // with submit:false, so agents can inspect a build before invoking submission separately.
      const reduceOnly = await call(cfg, fetch, "GET", "/api/v1/agent/keys/self/perps-reduce-only").catch(() => null)
      const io: PerpsWorkflowIo = {
        network,
        walletId: row.id,
        address: row.address,
        builder,
        keyReduceOnly: reduceOnly === null ? true : reduceOnly.perpsReduceOnly === true,
        fetcher: fetch as never,
        now: Date.now,
        build: async (p, body) => {
          const build = await call(cfg, fetch, "POST", p, body)
          embeddedSignature = build.signature
          return build
        },
        read: (p) => call(cfg, fetch, "GET", p),
        sign: relaySign,
        mode: willSubmit ? "submit" : "no-submit",
        cloid: () => `0x${randomBytes(16).toString("hex")}`,
        ...(options.flattenBudget ? { budget: options.flattenBudget } : {}),
      }
      try {
        const result =
          tool === "candle_perps_tpsl"
            ? await runPerpsTpsl(io, fields as never)
            : await runPerpsFlatten(io, {
                scope: perpsFlattenScopeFor(args, options.clientName),
                meter: flattenMeter,
                widerScope: `Call candle_perps_flatten with scope "all"${row.id === "embedded" ? "" : ` and wallet "${row.label ?? row.address}"`} to reach them.`,
              })
        const failed = willSubmit ? !result.complete : result.steps.some((s) => s.status === "rejected")
        const settled = result.steps.some((s) => s.status === "confirmed") ? { settled: await settleBack() } : {}
        return { text: JSON.stringify({ ...result, ...settled }), ...(failed ? { isError: true } : {}) }
      } catch (error) {
        if (error instanceof PerpsWorkflowError) return fail(error.code, error.message, error.details)
        throw error
      }
    }

    // Setup (spec 2026-10-17 C, section 5): the mode is read from Hyperliquid before Candle is asked.
    let mode: string | undefined
    if (method === "setup") {
      try {
        mode = await hyperliquidAccountMode(fetch as never, network, row.address)
      } catch (error) {
        return fail(
          "PERPS_UNAVAILABLE",
          `${error instanceof Error ? error.message : "Cannot read the account mode"}. Nothing was requested.`,
        )
      }
      // Unified is Candle's account mode: a unified wallet and a standard one setup has not
      // switched yet both continue. Any other mode is refused before anything is requested.
      if (!HYPERLIQUID_STANDARD_ACCOUNT_MODES.includes(mode) && mode !== "unifiedAccount")
        return fail(
          "PERPS_ACCOUNT_MODE",
          `This Hyperliquid account is in ${mode} mode. Candle trades a unified account and does not change from this mode; switch it back to standard mode on Hyperliquid, then run setup again and it switches the account to unified. This is not a missing fee approval. Nothing was requested or signed.`,
          { mode },
        )
    }
    let build: Record<string, unknown>
    try {
      build = await call(cfg, fetch, "POST", path, {
        walletId: row.id,
        ...fields,
        ...(tool === "candle_perps_open" ? { type: fields.price === undefined ? "market" : "limit" } : {}),
      })
    } catch (error) {
      const status = error instanceof Refusal ? Number((error as Refusal & { httpStatus?: number }).httpStatus) : NaN
      if (row.id !== "embedded" || !clientId || (status >= 400 && status < 500)) throw error
      throw new Refusal(
        fail(
          "PERPS_MAYBE_LANDED",
          "The build answer was lost. Retry the same clientId; read orders and reconcile before continuing.",
          { clientId, cloid: clientId, exchangeBody: null },
        ),
      )
    }
    // BE-3996: `hide` fails closed. An API that predates it would place the order publicly, so a
    // build without the `hide: true` echo is refused before anything is signed or submitted.
    if (hide && !hideEchoed(build))
      return fail("HIDE_NOT_CONFIRMED", hideNotConfirmedMessage(tool), { clientId: clientId ?? null })
    // Candle's server signs the embedded wallet's build when it builds it, so a refusal from here on
    // stops the send, and the ids let the caller finish it (a retry under the same clientId replays
    // it) or drop it. Any other wallet signs on this machine, after every check.
    const unsent = row.id === "embedded" ? "Nothing was sent." : "Nothing was signed."
    const builtIds = { clientId: clientId ?? null, cloid: build.cloid ?? null, perpOrderId: build.perpOrderId ?? null }
    build.preview = {
      ...(build.preview as Record<string, unknown> | undefined),
      builderTrust: {
        address: builder,
        source: env.CANDLE_HYPERLIQUID_BUILDER === undefined ? "release" : "override",
      },
    }
    if (method === "setup") {
      const problem = perpsSetupStatusProblem(build, { network, address: row.address, builder, mode: mode as string })
      if (problem) return fail("PERPS_BUILD_REFUSED", `Refused this setup answer: ${problem}. ${unsent}`, builtIds)
    }
    if (build.ready === true) return { text: JSON.stringify(build) }
    // A retry under a client order id: the original operation, and nothing signed or sent.
    if (build.replayed === true && row.id !== "embedded") {
      if (clientId === undefined || build.clientId !== clientId || build.walletId !== row.id)
        return fail(
          "PERPS_BUILD_REFUSED",
          "Refused a replay that does not name this request's client id and wallet. Nothing was signed.",
        )
      return { text: JSON.stringify(build) }
    }
    // An API that predates client ids drops the field and builds under a random cloid: refused.
    if (clientId !== undefined && (build.clientId !== clientId || build.cloid !== clientId))
      return fail(
        "PERPS_CLIENT_ID_UNSUPPORTED",
        `This Candle API did not echo the client order id, so a retry could not be recognized. ${unsent}`,
        builtIds,
      )
    // BE-1584 (spec D, section 4): every method is checked against this server's own read of
    // Hyperliquid, and against the key's reduce-only setting as the build reports it.
    const verifyOpts = {
      builder,
      network,
      address: row.address,
      keyReduceOnly: build.perpsReduceOnly === true,
    }
    // BE-4217: a spot build is checked on its own path, against this machine's own read of the
    // pair (`spotMetaAndAssetCtxs`), and for a cancel the order Hyperliquid shows for the cloid.
    const check =
      method === "spotOrder" || method === "spotCancel"
        ? await verifySpotBuildAgainstVenue(build as never, {
            ...verifyOpts,
            intent: { method, params: fields },
            fetcher: fetch as never,
          })
        : method === "setup"
          ? verifyPerpsBuild(build as never, { ...verifyOpts, intent: { method, params: fields } })
          : await verifyPerpsBuildAgainstVenue(build as never, {
              ...verifyOpts,
              intent: { method, params: fields },
              fetcher: fetch as never,
            })
    if (!check.ok)
      return fail(
        "PERPS_BUILD_REFUSED",
        `${row.id === "embedded" ? "Refused to send this build" : "Refused to sign this build"}: ${check.reason}. ${unsent}`,
        builtIds,
      )
    if (!willSubmit || (signerPem === null && row.id !== "embedded"))
      return { text: JSON.stringify({ ...build, signed: row.id === "embedded", submitted: false }) }

    embeddedSignature = build.signature
    const signature = await relaySign(build.typedData as HyperliquidTypedData)
    const exchangeBody = hyperliquidExchangeBody(
      build.action as Record<string, unknown>,
      build.nonce as number,
      signature,
    )
    const trailingStopLost = async (failure: string, answer: unknown): Promise<ToolText> => {
      const seen = await hyperliquidTrailingStopSeen(
        fetch as never,
        network,
        row.address,
        String(fields.coin),
        build.action as Record<string, unknown>,
        build.nonce as number,
      )
      const ids = { perpOrderId: build.perpOrderId, exchangeBody, ...(answer === null ? {} : { exchange: answer }) }
      if (seen.seen === "resting" || seen.seen === "finished")
        return {
          text: JSON.stringify({
            success: true,
            perpOrderId: build.perpOrderId,
            kind: build.kind,
            oid: seen.oid,
            ...(seen.seen === "finished" ? { venueStatus: seen.status } : {}),
            note: hyperliquidTrailingStopLostMessage(seen, failure),
            settled: await settleBack(),
          }),
        }
      return fail("PERPS_SUBMIT_FAILED", hyperliquidTrailingStopLostMessage(seen, failure), {
        ...ids,
        landed: seen.seen === "not_seen" ? false : null,
      })
    }
    let exchange: unknown
    try {
      const res = await fetch(HYPERLIQUID_EXCHANGE_URLS[network], {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(exchangeBody),
      })
      const text = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      exchange = JSON.parse(text)
    } catch (error) {
      const failure = `Signed, but the submit to Hyperliquid failed (${error instanceof Error ? error.message : "unknown"})`
      // A trailing stop carries no cloid, so its open orders are read before anything else is said.
      if (method === "trailingStop") return await trailingStopLost(failure, null)
      // The signature stays valid until the nonce leaves the two-day window: hand it back.
      return fail("PERPS_SUBMIT_FAILED", `${failure}. POST exchangeBody to Hyperliquid's /exchange to resubmit.`, {
        clientId: clientId ?? null,
        cloid: build.cloid ?? null,
        perpOrderId: build.perpOrderId,
        exchangeBody,
      })
    }
    // Judged per leg (spec D, section 3): HTTP 200 alone is not confirmation.
    const outcome = hyperliquidExchangeOutcome(exchange)
    if (outcome.status === "unknown" && method === "trailingStop")
      return await trailingStopLost(`Hyperliquid's answer could not be read (${outcome.error})`, exchange)
    const accepted = outcome.status === "confirmed"
    const extra: Record<string, unknown> = {}
    if (accepted && method === "scheduleCancel") {
      const ack = await call(cfg, fetch, "POST", "/api/v1/agent/perps/schedule-cancel/ack", {
        walletId: row.id,
        perpOrderId: build.perpOrderId,
        exchange,
      }).catch(() => null)
      Object.assign(extra, { time: build.time ?? null, acknowledged: ack?.acknowledged === true, verified: false })
    }
    if (accepted && method === "leverage" && typeof fields.mode === "string") {
      let confirmedMode: string | null = null
      try {
        const res = await fetch(HYPERLIQUID_EXCHANGE_URLS[network].replace("/exchange", "/info"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "activeAssetData", user: row.address, coin: String(fields.coin) }),
        })
        const type = (JSON.parse(await res.text()) as { leverage?: { type?: unknown } })?.leverage?.type
        confirmedMode = type === "cross" || type === "isolated" ? type : null
      } catch {
        confirmedMode = null
      }
      Object.assign(extra, { requestedMode: fields.mode, confirmedMode })
    }
    if (accepted) extra.settled = await settleBack()
    // An open that landed is never reported as refused because a take-profit or stop-loss leg was.
    const partial = method === "open" ? hyperliquidLandedWithRefusedLegs(build.action, outcome) : null
    if (partial)
      return fail("PERPS_LEG_REFUSED", hyperliquidRefusedLegsMessage(String(fields.coin), partial), {
        landed: partial.landed,
        refusedLegs: partial.refused,
        clientId: clientId ?? null,
        cloid: build.cloid ?? null,
        ...(build.childCloids ? { childCloids: build.childCloids } : {}),
        perpOrderId: build.perpOrderId,
        exchange,
        settled: await settleBack(),
      })
    if (outcome.status === "rejected" && method === "scheduleCancel")
      return fail("PERPS_SCHEDULE_CANCEL_REJECTED", `Hyperliquid refused the scheduled cancel: ${outcome.error}`, {
        limit: "scheduleCancel",
        perpOrderId: build.perpOrderId,
        exchange,
      })
    if (outcome.status === "unknown")
      return fail(
        "PERPS_SUBMIT_FAILED",
        `Hyperliquid's answer could not be read (${outcome.error}); reconcile before acting again.`,
        {
          clientId: clientId ?? null,
          cloid: build.cloid ?? null,
          perpOrderId: build.perpOrderId,
          exchangeBody,
          exchange,
        },
      )
    return {
      text: JSON.stringify({
        success: accepted,
        perpOrderId: build.perpOrderId,
        kind: build.kind,
        network: build.network,
        address: row.address,
        ...(build.cloid ? { cloid: build.cloid } : {}),
        ...(build.childCloids ? { childCloids: build.childCloids } : {}),
        nonce: build.nonce,
        signature,
        exchange,
        outcome,
        ...extra,
        preview: { builderTrust: (build.preview as Record<string, unknown>).builderTrust },
      }),
      ...(accepted ? {} : { isError: true }),
    }
  } catch (error) {
    if (error instanceof Refusal) return error.tool
    return fail("MCP_TRANSPORT", error instanceof Error ? error.message : "The perps call failed.")
  }
}

/**
 * `candle_perps_reduce_only` (spec D, section 9): read the key's setting, or turn it on for this key.
 * The MCP server holds only the agent credential, so off is refused here as well as by the server.
 */
async function executeReduceOnly(
  args: Record<string, unknown>,
  cfg: RequestConfig,
  fetch: FetchLike,
): Promise<ToolText> {
  if (args.on === false)
    return fail(
      "LOOSEN_REQUIRES_SESSION",
      "This tool holds only the agent credential, which may turn reduce-only on and never off. The owner turns it off: candle perps reduce-only off --key <prefix>.",
    )
  if (args.on === true) {
    const result = await call(cfg, fetch, "PUT", "/api/v1/agent/keys/self/perps-reduce-only", { perpsReduceOnly: true })
    return { text: JSON.stringify(result) }
  }
  return { text: JSON.stringify(await call(cfg, fetch, "GET", "/api/v1/agent/keys/self/perps-reduce-only")) }
}

// ── candle_perps_deposit (Perps C, BE-647, HL-ED-8) ──────────────────────────────────────────

/** Relay's chain and currency for Hyperliquid perps USDC: what every deposit build must name. */
const HYPERLIQUID_RELAY_CHAIN_ID = 1337
const HYPERLIQUID_RELAY_USDC = "0x00000000000000000000000000000000"
const DEPOSIT_ASSETS = {
  SOL: { chain: "solana", decimals: 9 },
  USDC: { chain: "solana", decimals: 6 },
  ETH: { chain: "evm", decimals: 18 },
  USDG: { chain: "evm", decimals: 6 },
} as const
type DepositAsset = keyof typeof DEPOSIT_ASSETS

export const perpsDepositShape = {
  asset: z
    .enum(["SOL", "USDC", "ETH", "USDG"])
    .describe("What to deposit: SOL or USDC from a Solana wallet, ETH or USDG from a Hood one."),
  amount: decimal.describe('Amount of the asset, decimal (e.g. "25")'),
  wallet: z
    .string()
    .optional()
    .describe(
      "The paying wallet: `embedded`, or a TEE wallet by id, address or label. Omit for the embedded wallet when the account has one on that chain and this key may use it, otherwise the key's only TEE wallet there.",
    ),
  perpsWallet: z
    .string()
    .optional()
    .describe(
      "From a Solana TEE wallet only: the EVM TEE wallet whose Hyperliquid account receives it. Omit when the key has one. An embedded deposit lands on the embedded wallet's own account.",
    ),
  clientDepositId: z
    .string()
    .regex(/^[A-Za-z0-9._:-]{1,128}$/)
    .optional()
    .describe("Idempotency id; the same id answers the deposit it already built. Default: a new one."),
  maxSlippageBps: z.number().int().min(1).max(1000).optional().describe("Relay slippage (default 100)"),
  submit,
} as const

function rawUnits(amount: string, decimals: number): string | null {
  const [whole = "", fraction = ""] = amount.split(".")
  if (fraction.length > decimals) return null
  const raw = BigInt(whole + fraction.padEnd(decimals, "0"))
  return raw > 0n ? raw.toString() : null
}

function pickWallet(rows: WalletRow[], chain: string, name: string | undefined, what: string): WalletRow {
  const onChain = rows.filter((row) => row.chain === chain)
  const matches =
    name === undefined
      ? onChain
      : onChain.filter(
          (row) => row.id === name || row.label === name || row.address.toLowerCase() === name.toLowerCase(),
        )
  if (matches.length !== 1)
    throw new Refusal(
      fail(
        "TEE_WALLET_REQUIRED",
        onChain.length === 0
          ? `This key has no ${what} bound to it.`
          : `Name exactly one ${what}: ${onChain.map((row) => row.label ?? row.id).join(", ")}`,
      ),
    )
  return matches[0] as WalletRow
}

/** Why the deposit build must not be signed, or null. */
function depositProblem(
  build: Record<string, unknown>,
  expect: { walletId: string; asset: DepositAsset; amountRaw: string; account: string; hood: boolean },
): string | null {
  const destination = (build.destination ?? {}) as Record<string, unknown>
  const fee = (build.fee ?? {}) as Record<string, unknown>
  const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase()
  if (build.walletId !== expect.walletId) return "the build names another paying wallet"
  if (build.asset !== expect.asset || build.amountRaw !== expect.amountRaw) return "the build is for another amount"
  if (destination.chainId !== HYPERLIQUID_RELAY_CHAIN_ID) return "the build does not land on Hyperliquid"
  if (destination.currency !== HYPERLIQUID_RELAY_USDC) return "the build does not deliver Hyperliquid USDC"
  if (!same(destination.address, expect.account)) return "the build lands on another account"
  if (fee.bps !== 0 || fee.feeRaw !== "0") return "the build carries a Candle fee"
  if (expect.hood !== (build.chain === "hood")) return "the build pays from the wrong chain"
  if (!expect.hood && !(Array.isArray(build.transactionsBase64) && build.transactionsBase64.length === 1))
    return "the build is not one Solana deposit"
  return null
}

/**
 * With no wallet named, a deposit pays from the embedded wallet when the account has one on the
 * asset's chain and this key may use it. An unreadable answer keeps the TEE path.
 */
async function embeddedPaysDeposit(
  cfg: RequestConfig,
  fetch: FetchLike,
  args: Record<string, unknown>,
  chain: "solana" | "evm",
): Promise<boolean> {
  if (args.wallet !== undefined || (args.perpsWallet !== undefined && args.perpsWallet !== "embedded")) return false
  try {
    const found = await call(cfg, fetch, "GET", "/api/v1/agent/wallets/embedded")
    const wallets = found.wallets as Record<string, { address?: unknown } | null | undefined> | undefined
    return typeof wallets?.[chain]?.address === "string" && found.embeddedWalletPermission !== "denied"
  } catch {
    return false
  }
}

/**
 * Run `candle_perps_deposit`: Relay moves the asset from the embedded wallet, or the key's Hood or
 * Solana TEE wallet, onto Hyperliquid perps USDC at that wallet's (or the key's EVM TEE wallet's) own address. Candle builds and checks Relay's
 * steps; this server checks the build names that account on chain 1337 with no Candle fee, then
 * relay-signs the Solana deposit, or each Hood leg in turn, and submits it to Candle.
 */
export async function executePerpsDeposit(
  args: Record<string, unknown>,
  cfg: RequestConfig,
  env: Record<string, string | undefined>,
  fetch: FetchLike,
  options: ExecutePerpsOptions = {},
): Promise<ToolText> {
  if (!cfg.apiKey) return fail("MCP_VALIDATION", "CANDLE_AGENT_API_KEY is required for this tool.")
  const embeddedOnly = options.embeddedPerpsOnly === true
  if (embeddedOnly) {
    const refused = embeddedPerpsWalletRefusal(args)
    if (refused) return refused
  }
  const asset = args.asset as DepositAsset
  const spec = DEPOSIT_ASSETS[asset]
  if (!spec) return fail("MCP_VALIDATION", "asset must be SOL, USDC, ETH or USDG.")
  const amountRaw = typeof args.amount === "string" ? rawUnits(args.amount, spec.decimals) : null
  if (!amountRaw)
    return fail("MCP_VALIDATION", `amount must be a positive ${asset} amount with at most ${spec.decimals} decimals.`)
  const hood = spec.chain === "evm"
  const clientDepositId =
    typeof args.clientDepositId === "string" ? args.clientDepositId : `deposit-${crypto.randomUUID()}`
  const willSubmit = args.submit !== false
  if (embeddedOnly || args.wallet === "embedded" || (await embeddedPaysDeposit(cfg, fetch, args, spec.chain))) {
    if (args.perpsWallet !== undefined && args.perpsWallet !== "embedded")
      return fail("MCP_VALIDATION", "Embedded deposits land only on their own Hyperliquid account")
    try {
      const result = await call(cfg, fetch, "POST", "/api/v1/agent/perps/deposit", {
        clientDepositId,
        walletId: "embedded",
        asset,
        amountRaw,
        ...(typeof args.maxSlippageBps === "number" ? { maxSlippageBps: args.maxSlippageBps } : {}),
        ...(willSubmit ? {} : { preview: true }),
      })
      return { text: JSON.stringify(result) }
    } catch (error) {
      if (error instanceof Refusal) return error.tool
      return fail("MCP_TRANSPORT", error instanceof Error ? error.message : "The deposit call failed.", {
        clientDepositId,
      })
    }
  }
  let signerPem: string | null = null
  if (willSubmit) {
    const pemFile = env.CANDLE_KEY_SIGNER_PEM_FILE?.trim()
    if (!pemFile)
      return fail(
        "SIGNER_UNAVAILABLE",
        "Set CANDLE_KEY_SIGNER_PEM_FILE to the key signer PEM (candle tee signer new --out <pem>) to sign a deposit.",
      )
    try {
      signerPem = await readFile(pemFile, "utf8")
      createPrivateKey(signerPem)
    } catch {
      return fail("SIGNER_UNAVAILABLE", "CANDLE_KEY_SIGNER_PEM_FILE does not hold a readable private key PEM.")
    }
  }
  try {
    const listed = await call(cfg, fetch, "GET", "/api/v1/agent/wallets/trading")
    if (!(Array.isArray(listed.scopes) && listed.scopes.includes("swap:write")))
      throw new Refusal(fail("SCOPE_MISSING", "A deposit needs swap:write on the key."))
    const rows = (Array.isArray(listed.page) ? listed.page : []) as WalletRow[]
    const appId = typeof listed.privyAppId === "string" ? listed.privyAppId : ""
    const name = typeof args.wallet === "string" ? args.wallet : undefined
    const source = pickWallet(rows, spec.chain, name, `${hood ? "Hood" : "Solana"} TEE wallet`)
    if (hood && args.perpsWallet !== undefined)
      return fail(
        "MCP_VALIDATION",
        "From a Hood TEE wallet the deposit lands on that wallet's own account; omit perpsWallet.",
      )
    const account = hood
      ? source
      : pickWallet(rows, "evm", typeof args.perpsWallet === "string" ? args.perpsWallet : undefined, "EVM TEE wallet")
    const build = await call(cfg, fetch, "POST", "/api/v1/agent/perps/deposit", {
      clientDepositId,
      walletId: source.id,
      asset,
      amountRaw,
      ...(typeof args.maxSlippageBps === "number" ? { maxSlippageBps: args.maxSlippageBps } : {}),
      ...(hood ? {} : { perpsWalletId: account.id }),
      // BE-1747: submit false is a preview, which locks no wallet and reserves no USD window.
      ...(willSubmit ? {} : { preview: true }),
    })
    if (build.job !== undefined) return { text: JSON.stringify(build) }
    const problem = depositProblem(build, { walletId: source.id, asset, amountRaw, account: account.address, hood })
    if (problem) return fail("PERPS_BUILD_REFUSED", `Refused to sign this deposit: ${problem}. Nothing was signed.`)
    if (!willSubmit || signerPem === null)
      return { text: JSON.stringify({ ...build, signed: false, submitted: false }) }
    if (build.preview === true || typeof build.depositId !== "string")
      return fail("PERPS_BUILD_REFUSED", "Refused to sign this deposit: Candle answered a preview. Nothing was signed.")
    if (!appId || !source.privyWalletId)
      return fail("SIGNER_UNAVAILABLE", "The server did not return its relay identifiers.")
    const pem = signerPem
    const relaySign = async (body: Record<string, unknown>) => {
      const payload = hyperliquidCanonicalJson({
        body,
        headers: { "privy-app-id": appId },
        method: "POST",
        url: `https://api.privy.io/v1/wallets/${source.privyWalletId}/rpc`,
        version: 1,
      })
      const authorizationSignature = sign("sha256", Buffer.from(payload), pem).toString("base64")
      const relay = await call(cfg, fetch, "POST", `/api/v1/agent/wallets/${encodeURIComponent(source.id)}/sign`, {
        authorizationSignature,
        body,
      })
      if (typeof relay.signedTransaction !== "string")
        throw new Refusal(fail("INVALID_RESPONSE", "The relay did not return a signed transaction."))
      return relay.signedTransaction
    }
    const ids = { clientDepositId, depositId: build.depositId }
    const submitPath = "/api/v1/agent/perps/deposit/submit"

    if (!hood) {
      const transaction = (build.transactionsBase64 as string[])[0] as string
      const signed = await relaySign({ method: "signTransaction", params: { encoding: "base64", transaction } })
      return {
        text: JSON.stringify(
          await call(cfg, fetch, "POST", submitPath, { ...ids, signedTransactionsBase64: [signed] }),
        ),
      }
    }

    const allowed = asset === "USDG" ? ["approval", "bridgeDeposit"] : ["bridgeDeposit"]
    const planned = build.plannedLegCount
    const hex = (value: unknown) => `0x${BigInt(String(value)).toString(16)}`
    const signedKinds = new Set<string>()
    let body = build
    while (body.mode === "sequenced") {
      const leg = body.nextLeg as Record<string, unknown> | undefined
      const kind = String(body.legKind)
      if (
        !leg ||
        body.operationId !== build.operationId ||
        body.plannedLegCount !== planned ||
        typeof planned !== "number" ||
        planned > allowed.length ||
        !allowed.includes(kind) ||
        signedKinds.has(kind) ||
        leg.chainId !== 4663
      )
        return fail(
          "PERPS_BUILD_REFUSED",
          `Refused to sign deposit leg ${kind}: it is not the plan this deposit was built with.`,
          { clientDepositId, operationId: build.operationId },
        )
      signedKinds.add(kind)
      // Privy's eth_signTransaction wire, keys in RFC 8785 order.
      const signed = await relaySign({
        method: "eth_signTransaction",
        params: {
          transaction: {
            chain_id: leg.chainId,
            data: leg.data,
            from: source.address,
            gas_limit: hex(leg.gas),
            max_fee_per_gas: hex(leg.maxFeePerGas),
            max_priority_fee_per_gas: hex(leg.maxPriorityFeePerGas),
            nonce: leg.nonce,
            to: leg.to,
            type: 2,
            value: hex(leg.value),
          },
        },
      })
      body = await call(cfg, fetch, "POST", submitPath, {
        ...ids,
        operationId: build.operationId,
        signedTransaction: signed,
      })
    }
    return { text: JSON.stringify({ ...body, clientDepositId }) }
  } catch (error) {
    if (error instanceof Refusal) return error.tool
    return fail("MCP_TRANSPORT", error instanceof Error ? error.message : "The deposit call failed.")
  }
}
