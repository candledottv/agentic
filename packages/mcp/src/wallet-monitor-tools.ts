/**
 * MCP wallet monitoring tool (`candle_wallet_monitor`, Phase 3A).
 *
 * Uses the shared dependency-free leaf module `../../sdk/src/wallet-monitor` directly so MCP
 * stays free of workspace imports and added dependencies (`packages/mcp/dist/index.js` stays clean).
 *
 * Local stdio only: never registered on the hosted MCP server.
 */
import { z } from "zod"
import { CANDLE_DATA_DEFAULT_URL, HaccApiError, HaccValidationError, resolveCandleDataUrl } from "../../sdk/src/hacc"
import {
  createWalletMonitorClient,
  filterJoinWallets,
  MONITORED_CHAINS,
  type MonitoredChain,
  type MonitoredWalletEntry,
  WatchlistApiError,
} from "../../sdk/src/wallet-monitor"
import type { RequestConfig } from "./client"
import type { FetchLike } from "./orchestrate"

export type WalletMonitorToolName = "candle_wallet_monitor"

export interface WalletMonitorToolResult {
  text: string
  isError: boolean
}

export const WALLET_MONITOR_ACTIONS = [
  "list",
  "get",
  "watchlist_add",
  "watchlist_remove",
  "watchlist_bulk_import",
  "watchlist_from_holdings",
  "follow_add",
  "follow_remove",
] as const

export type WalletMonitorAction = (typeof WALLET_MONITOR_ACTIONS)[number]

const chainEnum = z.enum(MONITORED_CHAINS as unknown as [MonitoredChain, ...MonitoredChain[]])
const actionEnum = z.enum(WALLET_MONITOR_ACTIONS as unknown as [WalletMonitorAction, ...WalletMonitorAction[]])

export const walletMonitorShapes = {
  candle_wallet_monitor: {
    action: actionEnum
      .default("list")
      .describe(
        "list (read-time aggregated view across Agent watchlist and Data follows with each owner's status and limits), get (one wallet across both owners), watchlist_add, watchlist_remove, watchlist_bulk_import, watchlist_from_holdings (Agent watchlist only), follow_add, or follow_remove (Candle Data follows only; never mirrors across lists)",
      ),
    chain: chainEnum.optional().describe("Wallet chain: solana (base58 case preserved) or hood (lowercased 0x EVM)"),
    address: z.string().min(1).max(128).optional().describe("Wallet address for get, watchlist_add, or follow_add"),
    label: z
      .string()
      .max(64)
      .optional()
      .describe("Optional watchlist label for watchlist_add or watchlist_bulk_import"),
    id: z.string().min(1).max(128).optional().describe("Tracked wallet id for watchlist_remove"),
    follow_id: z.number().int().positive().optional().describe("Candle Data follow id for follow_remove"),
    text: z
      .string()
      .min(1)
      .optional()
      .describe("Raw pasted addresses (CSV, TSV, JSON, or lines) for watchlist_bulk_import"),
    mints: z
      .array(z.string().min(1))
      .min(1)
      .max(40)
      .optional()
      .describe("Held Solana token mints for watchlist_from_holdings"),
    reconcile: z
      .boolean()
      .optional()
      .describe("When true on add/remove actions, reads the single owner first before issuing a retry write"),
  },
} satisfies Record<WalletMonitorToolName, z.ZodRawShape>

export const WALLET_MONITOR_TITLES: Record<WalletMonitorToolName, string> = {
  candle_wallet_monitor: "Candle wallet monitoring (watchlist + personal follows)",
}

export const WALLET_MONITOR_DESCRIPTIONS: Record<WalletMonitorToolName, string> = {
  candle_wallet_monitor:
    "Read-time aggregated wallet monitoring and single-writer management across two distinct subscriptions: " +
    "(1) Agent watchlist & webhooks (/api/v1/agent/tracked-wallets; owns labels, adds, removals, /bulk paste imports, /from-holdings; Free/Pro/Max, uses returned max, currently 200) and " +
    "(2) Candle Data personal follows (/v1/me/follows, /v1/me/limits; owns live/paused admission and personal signal stream /v1/me/signals/events; Pro/Max with cndl_live_ key; 25 Pro / 1,000 Max defaults plus account overrides). " +
    "Reads join by chain and normalized address (Solana base58 case preserved, Hood/EVM lowercased) only when both credentials are verified for one Candle account (join.status joined); otherwise join.status is unavailable with a reason, wallets holds only rows verified for account, and a follows read that could not be attributed is reported under its own credential in join.follows. " +
    "An unavailable or plan-gated owner is marked explicitly as unknown or plan_gated rather than empty. " +
    "Writes strictly target the chosen single owner and never mirror across lists or trigger x402 billing. " +
    `Optional CANDLE_DATA_URL / CANDLE_HACC_URL overrides ${CANDLE_DATA_DEFAULT_URL} (https only). Moves no funds.`,
}

function refusal(code: string, error: string, extra?: Record<string, unknown>): WalletMonitorToolResult {
  return { text: JSON.stringify({ error, code, ...(extra ?? {}) }), isError: true }
}

function errorToResult(err: unknown): WalletMonitorToolResult {
  if (err instanceof WatchlistApiError) {
    return refusal(err.code, err.message, {
      ...(err.status ? { status: err.status } : {}),
      ...(err.route ? { route: err.route } : {}),
      ...(err.body !== undefined ? { body: err.body } : {}),
    })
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
  return refusal("WALLET_MONITOR_ERROR", err instanceof Error ? err.message : "Unexpected wallet monitoring error.")
}

export async function executeWalletMonitorTool(
  _name: WalletMonitorToolName,
  args: Record<string, unknown>,
  cfg: RequestConfig,
  env: Record<string, string | undefined>,
  doFetch: FetchLike,
): Promise<WalletMonitorToolResult> {
  const apiKey = cfg.apiKey?.trim()
  if (!apiKey) {
    return refusal("AUTH_REQUIRED", "Wallet monitoring requires a Candle API key (CANDLE_API_KEY).")
  }
  let dataApiUrl: string
  try {
    dataApiUrl = resolveCandleDataUrl({ env })
  } catch (err) {
    return refusal("DATA_URL_INVALID", err instanceof Error ? err.message : "Invalid Candle Data URL.")
  }

  let client: ReturnType<typeof createWalletMonitorClient>
  try {
    client = createWalletMonitorClient({
      apiUrl: cfg.apiUrl,
      dataApiUrl,
      apiKey,
      fetch: doFetch as unknown as typeof fetch,
      dataFetch: doFetch as unknown as typeof fetch,
    })
  } catch (err) {
    return errorToResult(err)
  }

  const a = args as z.infer<z.ZodObject<typeof walletMonitorShapes.candle_wallet_monitor>>
  const action = a.action ?? "list"

  try {
    switch (action) {
      case "list": {
        const snapshot = await client.read()
        const onChain = (w: MonitoredWalletEntry) => w.chain === a.chain
        const filtered = a.chain
          ? { ...snapshot, wallets: snapshot.wallets.filter(onChain), join: filterJoinWallets(snapshot.join, onChain) }
          : snapshot
        return { text: JSON.stringify(filtered), isError: false }
      }
      case "get": {
        if (!a.chain || !a.address) {
          return refusal("INVALID_INPUT", "action=get requires chain and address.")
        }
        const result = await client.getWallet(a.chain, a.address)
        return { text: JSON.stringify(result), isError: false }
      }
      case "watchlist_add": {
        if (!a.chain || !a.address) {
          return refusal("INVALID_INPUT", "action=watchlist_add requires chain and address.")
        }
        const body = a.reconcile
          ? await client.watchlist.reconcileAdd({
              chain: a.chain,
              address: a.address,
              ...(a.label !== undefined ? { label: a.label } : {}),
            })
          : await client.watchlist.add({
              chain: a.chain,
              address: a.address,
              ...(a.label !== undefined ? { label: a.label } : {}),
            })
        return { text: JSON.stringify(body), isError: false }
      }
      case "watchlist_remove": {
        if (!a.id) {
          return refusal("INVALID_INPUT", "action=watchlist_remove requires id.")
        }
        const body = a.reconcile
          ? await client.watchlist.reconcileRemove({ id: a.id })
          : await client.watchlist.remove(a.id)
        return { text: JSON.stringify(body), isError: false }
      }
      case "watchlist_bulk_import": {
        if (!a.chain || !a.text) {
          return refusal("INVALID_INPUT", "action=watchlist_bulk_import requires chain and text.")
        }
        const body = await client.watchlist.importBulk({
          chain: a.chain,
          text: a.text,
          ...(a.label !== undefined ? { label: a.label } : {}),
        })
        return { text: JSON.stringify(body), isError: false }
      }
      case "watchlist_from_holdings": {
        if (!a.mints || a.mints.length === 0) {
          return refusal("INVALID_INPUT", "action=watchlist_from_holdings requires mints.")
        }
        const body = await client.watchlist.addFromHoldings({ mints: a.mints })
        return { text: JSON.stringify(body), isError: false }
      }
      case "follow_add": {
        if (!a.chain || !a.address) {
          return refusal("INVALID_INPUT", "action=follow_add requires chain and address.")
        }
        const body = a.reconcile
          ? await client.follows.reconcileAdd({ chain: a.chain, address: a.address })
          : await client.follows.add({ chain: a.chain, address: a.address })
        return { text: JSON.stringify(body), isError: false }
      }
      case "follow_remove": {
        if (a.follow_id === undefined) {
          return refusal("INVALID_INPUT", "action=follow_remove requires follow_id.")
        }
        if (a.reconcile) {
          const body = await client.follows.reconcileRemove({ id: a.follow_id })
          return { text: JSON.stringify(body), isError: false }
        }
        await client.follows.remove(a.follow_id)
        return { text: JSON.stringify({ success: true, id: a.follow_id }), isError: false }
      }
    }
  } catch (err) {
    return errorToResult(err)
  }
}
