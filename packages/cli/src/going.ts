/**
 * Surface roles Phase 4: the CLI commands that are going, and what replaces each. Trading and
 * research move to MCP and the SDK; setup, access, custody and transfers stay. A going command
 * still runs exactly as before, and stdout, the exit code and `--json` are untouched: `runCommand`
 * prints one line to stderr naming its replacement after the command exits 0, and none after a
 * failed or unconfirmed one, whose own words a caller reads from stderr. A command that runs until
 * stopped (`UNTIL_STOPPED`) may never reach a clean end, so it prints the line as it starts.
 * `candle mcp`'s runner calls command functions directly, so it never prints one, and status and
 * recovery for swap, launch and lp are not here.
 *
 * `going.test.ts` holds every name below to a tool in this repo's MCP or a method of its SDK, and
 * every routed subcommand of a going word to an entry here or in `STAYS_WITHOUT_EQUIVALENT`.
 */

import { BRIDGE_ASSETS } from "./bridge"
import type { TradeChain } from "./trading"

/**
 * One call that replaces a command: an MCP tool with the arguments that select what it does (a
 * value in angle brackets is the caller's own), an SDK factory and the method on what it returns,
 * or a CLI command that stays.
 */
export type GoingCall =
  | { mcp: string; args?: readonly (readonly [string, string])[]; note?: string }
  | { sdk: string; path: readonly string[] }
  | { cli: string }

export interface Going {
  /** What an agent calls instead: one call, or two in order. */
  use: readonly GoingCall[]
  /** What code calls instead, when `use` is a snapshot read of a live stream. */
  code?: GoingCall
  /** The MCP tool needs a Candle key, where the command also pays per use without one. */
  needsKey?: true
  /** The form names an agent wallet, which only `candle mcp` signs for: hosted MCP has none. */
  agentWallet?: true
}

/** The going commands that run until stopped. Each prints its line as it starts. */
export const UNTIL_STOPPED: ReadonlySet<string> = new Set([
  "stream firehose",
  "stream swaps",
  "signals stream",
  "slices stream",
])

/** The forms that spend from the wallet `--wallet` names, the embedded wallet when none is named. */
const WALLET_FORMS = new Set(["swap", "launch", "lp add", "lp remove", "lp claim"])
/** The perps forms that sign from the key's TEE wallet unless `--wallet` names the embedded wallet. */
const PERPS_WALLET_FORMS = new Set(["perps open", "perps modify", "perps leverage"])
/** The forms that always sign from an agent wallet: close finds the one holding the position, and spot has no other. */
const AGENT_WALLET_FORMS = new Set(["perps close", "perps spot buy", "perps spot sell", "perps spot cancel"])
/** The tools that write from an agent wallet `wallet` names, under `candle mcp`. */
export const AGENT_WALLET_WRITES: ReadonlySet<string> = new Set([
  "candle_swap",
  "candle_trade",
  "candle_launch_token",
  "candle_lp_add",
  "candle_lp_remove",
  "candle_lp_claim",
  "candle_perps_open",
  "candle_perps_close",
  "candle_perps_modify",
  "candle_perps_leverage",
  "candle_perps_spot_order",
  "candle_perps_spot_cancel",
])
const EMBEDDED_NAMES = new Set(["embedded", "main"])

/** The command words the goes column names. Each of their forms is in `GOING`, `STAYS` or `STAYS_WITHOUT_EQUIVALENT`. */
export const GOING_WORDS = [
  "swap",
  "launch",
  "lp",
  "perps",
  "signals",
  "slices",
  "lab",
  "groups",
  "stream",
  "monitor",
  "pit",
  "data",
  "preflight",
  "runners",
  "flow",
  "intel",
  "quant",
  "scan",
  "token",
] as const

const tool = (mcp: string, ...args: (readonly [string, string])[]): Going => ({
  use: [args.length ? { mcp, args } : { mcp }],
})
const intel = (kind: string): Going => tool("candle_market_intel", ["kind", kind])
const signals = (mode: string): Going => tool("candle_signals", ["mode", mode])
const slices = (action: string): Going => tool("candle_slices", ["action", action])
const monitor = (action: string): Going => tool("candle_wallet_monitor", ["action", action])
const withKey = (mcp: string): Going => ({ use: [{ mcp }], needsKey: true })

/** Keyed by the command as typed: `word` for a bare form, `word sub` for a subcommand. */
export const GOING: Record<string, Going> = {
  swap: tool("candle_swap"),
  launch: tool("candle_launch_token"),
  "lp pools": tool("candle_lp_pools"),
  "lp add": tool("candle_lp_add"),
  "lp positions": tool("candle_lp_positions"),
  "lp remove": tool("candle_lp_remove"),
  "lp claim": tool("candle_lp_claim"),
  "perps markets": tool("candle_perps_markets"),
  "perps market": tool("candle_perps_market"),
  "perps book": tool("candle_perps_book"),
  "perps candles": tool("candle_perps_candles"),
  "perps open": tool("candle_perps_open"),
  "perps close": tool("candle_perps_close"),
  "perps modify": tool("candle_perps_modify"),
  "perps leverage": tool("candle_perps_leverage"),
  "perps spot markets": tool("candle_perps_spot_markets"),
  "perps spot balances": tool("candle_perps_spot_balances"),
  "perps spot buy": tool("candle_perps_spot_order", ["side", "buy"]),
  "perps spot sell": tool("candle_perps_spot_order", ["side", "sell"]),
  "perps spot cancel": tool("candle_perps_spot_cancel"),
  "signals health": signals("health"),
  "signals scorecard": signals("scorecard"),
  "signals records": tool("candle_signal_records"),
  "signals record": tool("candle_signal_record"),
  "signals list": signals("list"),
  "signals risk": signals("risk"),
  "signals scores": signals("scores"),
  "signals trade-calls": signals("trade_signals"),
  "signals catalog": tool("candle_signal_catalog"),
  "signals stream": { ...signals("list"), code: { sdk: "createHaccClient", path: ["signals", "stream"] } },
  "slices create": slices("create"),
  "slices count": slices("count"),
  "slices list": slices("list"),
  "slices get": slices("get"),
  "slices coverage": slices("coverage"),
  "slices score": slices("scorecard"),
  "slices backtest": slices("backtest"),
  "slices live": slices("live"),
  "slices stream": {
    ...tool("candle_signals", ["mode", "list"], ["slice", "<id>"]),
    code: { sdk: "createHaccClient", path: ["slices", "stream"] },
  },
  "slices delete": slices("delete"),
  "lab status": tool("candle_lab_status"),
  "lab replay": tool("candle_lab_replay"),
  "lab runners": tool("candle_lab_runners"),
  "lab edges": tool("candle_lab_edges"),
  "lab export": tool("candle_lab_export"),
  "groups list": intel("groups"),
  "groups get": intel("group"),
  "groups mine": intel("my_groups"),
  "stream firehose": {
    ...tool("candle_live_flow"),
    code: { sdk: "createCandleDataClient", path: ["firehose", "stream"] },
  },
  "stream swaps": {
    ...tool("candle_recent_swaps"),
    code: { sdk: "createCandleDataClient", path: ["swaps", "stream"] },
  },
  monitor: monitor("list"),
  "monitor list": monitor("list"),
  "monitor watch": monitor("watchlist_add"),
  "monitor unwatch": monitor("watchlist_remove"),
  "monitor import": monitor("watchlist_bulk_import"),
  "monitor from-holdings": monitor("watchlist_from_holdings"),
  "monitor follow": monitor("follow_add"),
  "monitor unfollow": monitor("follow_remove"),
  "pit attributes": intel("pit_attributes"),
  "pit wallet": intel("pit_wallet"),
  "pit first-buyers": intel("first_buyers"),
  preflight: tool("candle_preflight"),
  "runners top": intel("runner_scores"),
  "runners wallet": intel("runner_wallet"),
  "runners recall": intel("runner_recall"),
  "runners rerank": intel("runner_rerank"),
  "runners hours": intel("runner_hours"),
  "flow top": intel("flow_census"),
  "flow token": intel("flow_token"),
  "flow recall": intel("flow_recall"),
  "intel prices": intel("prices"),
  "intel tokens": intel("tokens_batch"),
  "intel dev-trades": intel("developer_trades"),
  "intel risk": intel("risk_report"),
  "intel trade-fee": intel("trade_fee"),
  "intel clusters": intel("clusters"),
  "intel wallet-clusters": intel("wallet_clusters"),
  "intel leaderboard": intel("leaderboard_pnl"),
  "intel token-pnl": intel("token_pnl"),
  "intel regime": intel("regime"),
  "intel meta-clusters": intel("meta_clusters"),
  "intel hood-equities": intel("hood_equities"),
  "intel hood-flows": intel("hood_flows"),
  "intel hood-venues": intel("hood_venues"),
  "intel hood-payer-bursts": intel("hood_payer_bursts"),
  "intel launch-marks": intel("launch_marks"),
  "intel holder-quality": intel("holder_quality"),
  "quant ask": {
    use: [
      { sdk: "createQuantKeyClient", path: ["sendTurn"] },
      { sdk: "createQuantKeyClient", path: ["events"] },
    ],
  },
  scan: tool("candle_token_card"),
  "token clusters": tool("candle_token_clusters"),
  "token events": tool("candle_token_events"),
  "token forensics": withKey("candle_token_forensics"),
  "token vamp-candidates": withKey("candle_vamp_candidates"),
}

/**
 * Commands of a going word that stay, and the reason, so a later removal has to face each one.
 * Status and recovery stay for every operation a going command can start (invariant 4).
 */
export const STAYS: Record<string, string> = {
  "swap status": "status and recovery outlive the command that starts a swap",
  "swap recover": "status and recovery outlive the command that starts a swap",
  "swap receipt": "status and recovery outlive the command that starts a swap",
  "swap cancel": "status and recovery outlive the command that starts a swap",
  "launch status": "status and recovery outlive the command that starts a launch",
  "lp status": "status and recovery outlive the command that starts an LP operation",
  "perps deposit": "a transfer into the perps account",
  "perps withdraw": "a transfer out of the perps account",
  "perps transfer": "a transfer between the perps account's own balances",
  "perps account": "the account's own state",
  "perps positions": "the account's own state",
  "perps risk": "the account's own risk limits",
  "perps thresholds": "the account's own risk limits",
  "perps setup": "not on the going list: approves Candle's builder fee once",
  "perps cancel": "reduces risk, and the keychain runner signs it",
  "perps tpsl": "reduces risk, and the keychain runner signs it",
  "perps schedule-cancel": "reduces risk, and the keychain runner signs it",
  "perps flatten": "reduces risk, and the keychain runner signs it",
  "perps reduce-only": "access: the key's own reduce-only restriction",
  "perps margin": "not on the going list: adds isolated margin or sets the margin mode",
  "perps orders": "not on the going list: reads the account's own orders",
  "perps activity": "not on the going list: reads the account's own activity",
  "perps fills": "not on the going list: reads the account's own fills",
  "perps funding": "not on the going list: reads the account's own funding",
  "perps watch": "not on the going list: watches the account's own positions",
  "token about": "a token page command",
  "token claim": "a token page command",
  "token section": "a token page command",
  "token history": "a token page command",
  "token flag": "a token page command",
  "token edit": "a token page command",
  "token update": "a token page command",
  "token comment": "a token page command",
  "token comments": "a token page command",
  "token post": "a token page command",
  "token exit": "a holder's own exit from a Hood launch that did not migrate",
}

/** Commands that stay because nothing in MCP or the SDK replaces them yet, and why. */
export const STAYS_WITHOUT_EQUIVALENT: Record<string, string> = {
  "data list": "how a person finds the files data pull downloads",
  "data pull": "no MCP tool or SDK method downloads and verifies the settled files",
  "swap --dry-run": "a base swap's check of a TEE payer and its preview build; candle_quote prices tokens only",
  "quant terms": "a person's typed acceptance; the SDK's acceptTerms() takes code, and no MCP tool accepts",
}

const SWAP_VALUE_FLAGS = new Set([
  "--amount",
  "--percent",
  "--wallet",
  "--to",
  "--client-trade-id",
  "--slippage-bps",
  "--rpc-url",
])
const RUNNER_HOURS_VALUE_FLAGS = new Set(["--weeks", "--tz", "--limit", "--offset"])
const BRIDGE_CHAINS: Record<string, TradeChain> = Object.fromEntries(
  Object.entries(BRIDGE_ASSETS).map(([asset, { chain }]) => [asset, chain]),
)
const BASES: Record<string, TradeChain> = { ...BRIDGE_CHAINS, CNDL: "solana" }

/** The words of `args` that are not flags or flag values. */
function positionals(args: readonly string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === "--") return [...out, ...args.slice(i + 1)]
    if (valueFlags.has(arg)) i++
    else if (!arg.startsWith("-")) out.push(arg)
  }
  return out
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const at = args.indexOf(flag)
  return at === -1 ? undefined : args[at + 1]
}

/**
 * `candle swap` replaced by what its words ask for: a bridge between two own wallets is
 * `candle bridge`; two base assets on one chain are `candle_swap`; a token is `candle_trade`, and a
 * check of one `candle_quote`. A percent the tool cannot take (`candle_swap` takes one only from an
 * agent wallet, `candle_trade` only on a sell) is two calls: the balance, then an amount from it.
 * A base swap's `--dry-run` has none (`STAYS_WITHOUT_EQUIVALENT`), so it prints nothing.
 */
function swapGoing(args: readonly string[]): Going | undefined {
  const [from, to] = positionals(args, SWAP_VALUE_FLAGS).map((word) => word.toUpperCase())
  if (from === undefined || to === undefined) return GOING.swap
  const fromChain = BRIDGE_CHAINS[from]
  const toChain = BRIDGE_CHAINS[to]
  if (fromChain && toChain && fromChain !== toChain) return { use: [{ cli: "candle bridge" }] }
  const token = !(BASES[from] && BASES[to])
  if (args.includes("--dry-run")) return token ? tool("candle_quote") : undefined
  const mcp = token ? "candle_trade" : "candle_swap"
  if (!args.includes("--percent")) return tool(mcp)
  const wallet = flagValue(args, "--wallet")
  const agentWallet = wallet !== undefined && wallet !== "embedded"
  if (token ? !BASES[from] : agentWallet) return tool(mcp)
  return {
    use: [
      { mcp: "candle_get_spendable_balances" },
      { mcp, args: [["amount", "<n>"]], note: "with an amount worked out from that balance" },
    ],
  }
}

/** What replaces the command `word sub` (or `word` alone, for a bare form) run with `args`. */
export function goingFor(
  word: string,
  sub: string | undefined,
  args: readonly string[],
): { path: string; going: Going } | undefined {
  const found = goingForm(word, sub, args)
  const spender = found?.going.use.at(-1)
  if (!found || !spender || !("mcp" in spender) || !AGENT_WALLET_WRITES.has(spender.mcp)) return found
  const wallet = flagValue(args, "--wallet")
  const embedded = wallet !== undefined && EMBEDDED_NAMES.has(wallet)
  const agent =
    AGENT_WALLET_FORMS.has(found.path) ||
    (PERPS_WALLET_FORMS.has(found.path) && !embedded) ||
    (WALLET_FORMS.has(found.path) && wallet !== undefined && !embedded)
  return agent ? { ...found, going: { ...found.going, agentWallet: true } } : found
}

function goingForm(
  word: string,
  sub: string | undefined,
  args: readonly string[],
): { path: string; going: Going } | undefined {
  if (word === "swap" && sub === undefined) {
    const going = swapGoing(args)
    return going ? { path: "swap", going } : undefined
  }
  if (word === "perps" && sub === "spot") {
    const path = `perps spot ${args[0] ?? ""}`
    return GOING[path] ? { path, going: GOING[path] } : undefined
  }
  if (word === "runners" && sub === "hours" && positionals(args, RUNNER_HOURS_VALUE_FLAGS).length > 0)
    return { path: "runners hours", going: intel("runner_hour_tokens") }
  if (word === "intel" && sub === "regime" && args.includes("--history"))
    return { path: "intel regime", going: intel("regime_history") }
  const path = sub === undefined ? word : `${word} ${sub}`
  return Object.hasOwn(GOING, path) ? { path, going: GOING[path] as Going } : undefined
}

function callText(call: GoingCall): string {
  if ("cli" in call) return call.cli
  if ("sdk" in call) return `${call.sdk}().${call.path.join(".")}()`
  if (call.note) return `${call.mcp} ${call.note}`
  const args = (call.args ?? []).map(([name, value]) => `${name} ${value.replace(/^<(.*)>$/, "$1")}`)
  return args.length ? `${call.mcp} with ${args.join(" and ")}` : call.mcp
}

/** Where a going command's user goes instead, in words. */
export function replacementText(going: Going): string {
  const [first, second] = going.use as [GoingCall, GoingCall | undefined]
  const key = going.needsKey ? ", which needs a Candle key" : ""
  if ("cli" in first) return `use ${first.cli}`
  if ("sdk" in first) {
    const then = second && "sdk" in second ? `, then ${second.path.join(".")}()` : ""
    return `use the SDK's ${callText(first)}${then}`
  }
  const calls = second
    ? `call the MCP tool ${callText(first)}, then ${callText(second)}`
    : `use the MCP tool ${callText(first)}`
  const code = going.code ? `, or in code the SDK's ${callText(going.code)}` : ""
  const wallet = going.agentWallet ? `${second ? "," : ""} under candle mcp, with wallet set to the agent wallet` : ""
  return `${calls}${wallet}${key}${code}`
}

/** The one line a going command prints to stderr. */
export function goingNotice(path: string, going: Going): string {
  return `Notice: candle ${path} is being retired. Instead, ${replacementText(going)}. This command still works for now.`
}
