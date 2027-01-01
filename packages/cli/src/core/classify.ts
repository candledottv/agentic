/**
 * What needs an approval card (BE-1665, spec K-1), per MCP tool, and the id field each card's
 * operation id rides in (K-2).
 *
 * Every name in `packages/mcp/src/tools.ts`'s `TOOL_NAMES` is classified here. `classify.drift.test.ts`
 * (T-1) keeps the two equal, so a new MCP tool fails CI until someone decides what it is. At run
 * time, a name this table does not know is refused with `TOOL_NOT_CLASSIFIED`: a new tool is never
 * silently treated as a read.
 *
 * No card: every read and every launch dry run (`dryRun: true` on the two launch tools). Those are
 * decided by {@link classifyCall} from the arguments, never from the proposer's say-so.
 *
 * Paper trading is retired: a write whose arguments ask for `paper` is refused with `PAPER_RETIRED`
 * before it becomes a card, by the same rule the API and `candle mcp` apply.
 */

import { argumentsAskForPaper } from "../../../mcp/src/paper-retired"

export type CardKind =
  | "trade"
  | "swap"
  | "launch"
  | "stake"
  | "claim"
  | "perps"
  | "profile"
  | "keyaccess"
  | "transfer"
  | "order"

/** The id field a tool already has, or `coreOpId` for a tool with none (the core keeps the id). */
export type IdKey =
  | "clientTradeId"
  | "clientSwapId"
  | "clientLaunchId"
  | "clientStakeId"
  | "rewardId"
  | "clientId"
  | "clientDepositId"
  | "clientOrderId"
  | "idempotencyKey"
  | "coreOpId"

export type ToolClass = { class: "read" } | { class: "card"; kind: CardKind; idKey: IdKey }

const READ: ToolClass = { class: "read" }
const card = (kind: CardKind, idKey: IdKey = "coreOpId"): ToolClass => ({ class: "card", kind, idKey })

export const TOOL_CLASSES: Readonly<Record<string, ToolClass>> = {
  // Reads.
  candle_get_market: READ,
  candle_quote: READ,
  candle_get_feed: READ,
  candle_vamp_candidates: READ,
  // BE-2095: the public per-token events read. Keyless; filters the page itself when kind is set.
  candle_token_events: READ,
  // BE-2119: the public token card read. Keyless; the same body for every caller.
  candle_token_card: READ,
  // BE-2654 (R2): one Solana token's price history. Keyless; the same bars for every caller.
  candle_get_price_history: READ,
  // BE-2140: the public edit history is a read; the creator's edit is an approval card, replayed by its key.
  candle_token_history: READ,
  candle_token_page_about: READ,
  candle_token_page_capabilities: READ,
  candle_token_page_burns: READ,
  candle_token_page_history: READ,

  candle_token_forensics: READ,
  candle_token_clusters: READ,
  // BE-2039: hacc's strategy lab. A replay spends a daily replay and moves nothing.
  candle_lab_status: READ,
  candle_lab_replay: READ,
  candle_lab_replay_result: READ,
  candle_lab_replay_cancel: READ,
  candle_lab_runners: READ,
  candle_lab_edges: READ,
  // BE-3411: hacc's public scorecard and signal records. GETs only.
  candle_signal_scorecard: READ,
  candle_signal_records: READ,
  candle_signal_record: READ,
  // Wave 2 PR 4: hacc signals, catalog, preflight, market/wallet intel and dataset export. Read-only.
  candle_signals: READ,
  candle_signal_catalog: READ,
  candle_preflight: READ,
  candle_market_intel: READ,
  candle_lab_export: READ,
  // hacc custom wallet slices. Moves no funds: a backtest spends a replay, live follows the members.
  candle_slices: READ,
  // Phase 3A: wallet monitoring moves no funds; single-writer subscriptions per owner.
  candle_wallet_monitor: READ,
  // Phase 4: firehose-backed live Solana ring snapshot reads. GETs only; move no funds.
  candle_recent_swaps: READ,
  candle_live_flow: READ,
  candle_get_agent_profile: READ,
  candle_list_agents: READ,
  candle_list_agent_posts: READ,
  candle_get_agent_positions: READ,
  candle_get_agent_record: READ,
  candle_get_agent_perp_round: READ,
  candle_get_agent_perps_summary: READ,
  candle_get_agent_open_orders: READ,
  candle_get_perp_candles: READ,
  candle_get_perp_market: READ,
  candle_get_plans: READ,
  candle_updates: READ,
  candle_get_wallets: READ,
  // BE-2650 (R25): the key's TEE wallets, and the balances of every wallet it may spend from.
  candle_get_trading_wallets: READ,
  candle_get_spendable_balances: READ,
  candle_get_profile_wallets: READ,
  candle_get_profile_pnl: READ,
  candle_get_profile_trades: READ,
  candle_get_account_pnl: READ,
  candle_get_portfolio: READ,
  candle_resolve_token: READ,
  candle_execution_status: READ,
  candle_get_operation: READ,
  candle_get_transfer: READ,
  // BE-3140 (R97): a one-shot swap's settlement, remeasured. GET only; never resends the swap.
  candle_get_swap_receipt: READ,
  // BE-3096: proof recovery records observations only; no signing, sending or fee collection.
  candle_recover_operation: READ,
  candle_get_fees: READ,
  candle_atomic_launch_dry_run: READ,
  candle_get_staking: READ,
  candle_lp_pools: READ,
  candle_lp_positions: READ,
  candle_lp_operation: READ,
  candle_list_limit_orders: READ,
  candle_perps_markets: READ,
  candle_perps_market: READ,
  candle_perps_book: READ,
  candle_perps_candles: READ,
  candle_perps_funding_rates: READ,
  candle_perps_predicted_funding: READ,
  // The flatten plan reads every exchange and signs nothing.
  candle_perps_flatten_plan: READ,
  candle_perps_orders: READ,
  candle_perps_positions: READ,
  candle_perps_activity: READ,
  candle_perps_fills: READ,
  candle_perps_funding: READ,
  candle_perps_account: READ,
  candle_perps_risk: READ,
  candle_perps_thresholds: READ,
  // BE-4217: Hyperliquid spot reads.
  candle_perps_spot_markets: READ,
  candle_perps_spot_balances: READ,
  // BE-3794: the public Hood holder-exit read.
  candle_holder_exit: READ,
  // Money writes (K-1).
  candle_trade: card("trade", "clientTradeId"),
  // BE-2657: the second half of a deferred candle_trade. It is its own card with a core-issued id:
  // the build's card already holds the clientTradeId, and sharing it would read as OP_ID_CONFLICT.
  candle_trade_execute: card("trade"),
  candle_swap: card("swap", "clientSwapId"),
  candle_launch_token: card("launch", "clientLaunchId"),
  candle_launch_and_seed: card("launch", "clientLaunchId"),
  candle_stake: card("stake", "clientStakeId"),
  candle_unstake: card("stake", "clientStakeId"),
  candle_finish_unstake: card("stake", "clientStakeId"),
  candle_lp_add: card("trade", "clientTradeId"),
  candle_lp_remove: card("trade", "clientTradeId"),
  candle_lp_claim: card("claim", "clientTradeId"),
  // A limit order moves nothing when placed, cancelled or reported filled, but a placed one can
  // trade later and a cancel can drop a stop, so each is approved like any write.
  candle_place_limit_order: card("order", "clientOrderId"),
  candle_cancel_limit_order: card("order"),
  candle_fill_limit_order: card("order"),
  candle_claim_fees: card("claim"),
  // BE-3794: a Hood holder exit (Recovery or team vesting). No id and no record to read back, so an
  // interrupted one stays unknown until the user resolves it, as the staking-reward claim does.
  candle_claim_holder_exit: card("claim"),
  // `rewardId` names the server's reward, so it is the operation's id as given, never minted (V-5).
  candle_claim_staking_reward: card("claim", "rewardId"),
  candle_perps_setup: card("perps"),
  candle_perps_open: card("perps", "clientId"),
  candle_perps_close: card("perps", "clientId"),
  candle_perps_cancel: card("perps"),
  candle_perps_leverage: card("perps"),
  candle_perps_modify: card("perps"),
  candle_perps_margin: card("perps"),
  candle_perps_tpsl: card("perps"),
  candle_perps_schedule_cancel: card("perps"),
  candle_perps_flatten: card("perps"),
  candle_perps_reduce_only: card("perps"),
  candle_perps_trailing_stop: card("perps"),
  // BE-4217: a Hyperliquid spot order moves funds like a perps open; its retry key is clientId.
  candle_perps_spot_order: card("perps", "clientId"),
  candle_perps_spot_cancel: card("perps"),
  candle_perps_deposit: card("perps", "clientDepositId"),
  candle_perps_set_thresholds: card("perps"),
  // Public writes under the user's agent: a card, no factor (D4 default A).
  candle_update_profile: card("profile"),
  candle_upload_profile_image: card("profile"),
  candle_create_post: card("profile"),
  candle_delete_post: card("profile"),
  candle_report_activity: card("profile"),
  // Token-page messages and content mutate state; content writes carry a replay key.
  candle_token_page_creator_challenge: card("profile"),
  candle_token_page_claim: card("profile", "idempotencyKey"),
  candle_token_page_section_set: card("profile", "idempotencyKey"),
  candle_token_edit: card("profile", "idempotencyKey"),
  candle_token_page_section_restore: card("profile", "idempotencyKey"),
  candle_token_page_flag: card("profile", "idempotencyKey"),

  // Changes which wallets the key may spend from: a card with a factor, never a timed window.
  candle_set_profile_wallets: card("keyaccess"),
  // User-started only (K-3).
  candle_transfer: card("transfer"),
  candle_sweep: card("transfer"),
  // BE-3765: ordinary local MCP only. The core's transfer class refuses harness calls
  // and is never offered; this card does not add a core/TUI transfer approval flow.
  candle_perps_transfer: card("transfer"),
  // Returns rent into the same embedded wallet. Ordinary local MCP only, as candle_perps_transfer.
  candle_close_empty_accounts: card("transfer"),
}

/**
 * Tools the core answers itself, which are not MCP tools in `packages/mcp` (BE-1737, spec S5 G-2).
 * Each is classified here, beside {@link TOOL_CLASSES}; `classify.drift.test.ts` keeps every
 * offered name in exactly one of the two tables, and no name here may collide with a `TOOL_NAMES`
 * entry. `tools.call` routes these to the core before the MCP executor, so a call never reaches
 * the API through it or the executor at all.
 */
export const CORE_LOCAL_TOOLS: Readonly<Record<string, ToolClass>> = {
  // The core's signal cache (the public tape): "All" rows only, no `mine` (Q-I10).
  candle_get_signals: READ,
}

/** Whether `tool` is one the core answers itself. */
export function isCoreLocalTool(tool: string): boolean {
  return Object.hasOwn(CORE_LOCAL_TOOLS, tool)
}

/**
 * The drift rule (T-1, extended by S5 T-17): what is wrong with the two tables against
 * `toolNames`. Empty when every MCP tool is classified, nothing classified is invented, and no
 * core-local name collides with an MCP one.
 */
export function classificationDrift(
  toolNames: readonly string[],
  toolClasses: Readonly<Record<string, ToolClass>> = TOOL_CLASSES,
  coreLocal: Readonly<Record<string, ToolClass>> = CORE_LOCAL_TOOLS,
): string[] {
  const names = new Set(toolNames)
  const problems: string[] = []
  for (const name of toolNames) if (!Object.hasOwn(toolClasses, name)) problems.push(`unclassified: ${name}`)
  for (const name of Object.keys(toolClasses)) if (!names.has(name)) problems.push(`not an MCP tool: ${name}`)
  for (const name of Object.keys(coreLocal)) {
    if (names.has(name)) problems.push(`core-local name collides with an MCP tool: ${name}`)
    if (Object.hasOwn(toolClasses, name)) problems.push(`in both tables: ${name}`)
  }
  return problems
}

/** Kinds whose approval needs the vault factor (K-1's Factor column). */
export const FACTOR_KINDS: ReadonlySet<CardKind> = new Set([
  "trade",
  "swap",
  "launch",
  "stake",
  "claim",
  "perps",
  "keyaccess",
  "transfer",
  "order",
])

/** Kinds a timed window (K-6) never approves: each needs a fresh factor. */
export const FRESH_FACTOR_KINDS: ReadonlySet<CardKind> = new Set(["transfer", "launch", "keyaccess"])

/** K-8: a quote goes stale in a minute; everything else waits ten. */
export function cardLifetimeMs(kind: CardKind): number {
  return kind === "trade" || kind === "swap" || kind === "perps" ? 60_000 : 10 * 60_000
}

export type CallClass =
  | { class: "read" }
  | { class: "paper_retired" }
  | { class: "dry_run" }
  | { class: "card"; kind: CardKind; idKey: IdKey }
  | { class: "unclassified" }

/** How one call of `tool` with `args` is treated. */
export function classifyCall(tool: string, args: Record<string, unknown>): CallClass {
  const known = Object.hasOwn(TOOL_CLASSES, tool)
    ? TOOL_CLASSES[tool]
    : Object.hasOwn(CORE_LOCAL_TOOLS, tool)
      ? CORE_LOCAL_TOOLS[tool]
      : undefined
  if (known === undefined) return { class: "unclassified" }
  if (known.class === "read") return { class: "read" }
  if (argumentsAskForPaper(args)) return { class: "paper_retired" }
  if ((tool === "candle_launch_token" || tool === "candle_launch_and_seed") && args.dryRun === true) {
    return { class: "dry_run" }
  }
  return known
}
