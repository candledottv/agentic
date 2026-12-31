/**
 * Surface roles Phase 5: the CLI's trading and research commands are removed. A removed form keeps
 * its name: `run` answers it before it reads config, a credential or the network, with one line
 * naming its replacement (`removedMessage`), and exits 1. `--help` on it says the same. `candle
 * mcp`'s runner calls the command functions directly, so every agent-wallet write still runs there,
 * and an operation one of them started is read, resumed or recovered there or by a command that
 * stays (`candle bridge status|recover|cancel` for a Hood TEE operation).
 *
 * What stays: moving and protecting funds and access, reads of what the account holds, the way out
 * of a perps position (`perps flatten`), the paid lookups for a caller with no Candle key
 * (`KEYLESS_ONLY`) and the forms nothing replaces (`STAYS_WITHOUT_EQUIVALENT`).
 *
 * `going.test.ts` holds every name below to a tool in this repo's MCP, a method of its SDK or a CLI
 * command that stays, and every routed form of a going word to an entry here.
 */

import { BRIDGE_ASSETS } from "./bridge"
import { LAUNCH_IMAGE_FLAG } from "./launch-options"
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

type CliCall = Extract<GoingCall, { cli: string }>

export interface Going {
  /** What an agent calls instead: one call, or two in order. */
  use: readonly GoingCall[]
  /** What code calls instead, when `use` is a snapshot read of a live stream. */
  code?: GoingCall
  /** The MCP tool needs a Candle key, where the command also pays per use without one. */
  needsKey?: true
  /** The form names an agent wallet, which only `candle mcp` signs for: hosted MCP has none. */
  agentWallet?: true
  /**
   * The form names no wallet, so 0.13.113 chose one from the account, and the choice could be either
   * kind: what replaces the form from the other kind. `tee` and `embedded` are the same calls from
   * that wallet; `{ cli }` is the command a TEE wallet runs instead.
   */
  otherWallet?: "tee" | "embedded" | { cli: string }
  /** The launch uploads a local image or banner file, which an MCP launch reads only inside CANDLE_IMAGE_DIR. */
  localImage?: true
  /** A CLI command that stays and does the same, for the caller who reads it in a terminal. */
  or?: CliCall
  /** One already started finishes when the tool runs again with the same id, from the same machine's records. */
  resumes?: true
}

/** The forms that spend from the wallet `--wallet` names, the embedded wallet when none is named. */
const WALLET_FORMS = new Set(["swap", "launch", "lp add", "lp remove", "lp claim"])
/**
 * The forms of those whose payer, when no `--wallet` is named, 0.13.113 chose from the account: the
 * embedded wallet when the key had no TEE wallet there, or the TEE wallet (`launch` and `lp add`
 * required `--wallet`).
 */
const CHOSEN_PAYER_FORMS = new Set(["swap", "lp remove", "lp claim"])
/**
 * The perps forms that sign from the key's EVM TEE wallet unless `--wallet` names the embedded
 * wallet; with none named, 0.13.113 used the embedded wallet when the key had no EVM TEE wallet.
 */
const PERPS_WALLET_FORMS = new Set([
  "perps open",
  "perps close",
  "perps cancel",
  "perps modify",
  "perps leverage",
  "perps margin",
  "perps tpsl",
  "perps schedule-cancel",
])
/** The forms that always sign from an agent wallet: Hyperliquid spot offers no other. */
const AGENT_WALLET_FORMS = new Set(["perps spot buy", "perps spot sell", "perps spot cancel"])
/** The perps writes `--no-submit` stopped before submitting: their MCP tools take `submit: false`. */
const SUBMIT_FORMS = new Set([
  "perps open",
  "perps close",
  "perps cancel",
  "perps modify",
  "perps leverage",
  "perps margin",
  "perps tpsl",
  "perps schedule-cancel",
  "perps spot buy",
  "perps spot sell",
  "perps spot cancel",
])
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
  "candle_perps_cancel",
  "candle_perps_modify",
  "candle_perps_leverage",
  "candle_perps_margin",
  "candle_perps_tpsl",
  "candle_perps_schedule_cancel",
  "candle_perps_spot_order",
  "candle_perps_spot_cancel",
])
const EMBEDDED_NAMES = new Set(["embedded", "main"])
const namesEmbedded = (wallet: string) => EMBEDDED_NAMES.has(wallet.toLowerCase())

/** The command words Phases 4 and 5's goes columns name. Each of their forms is in one table below. */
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

/** The going words with nothing left that runs: none of them is routed, and every form is in `REMOVED`. */
export const REMOVED_WORDS: ReadonlySet<string> = new Set([
  "swap",
  "launch",
  "signals",
  "slices",
  "lab",
  "groups",
  "stream",
  "monitor",
  "pit",
  "preflight",
  "runners",
  "flow",
  "intel",
  "scan",
])

const tool = (mcp: string, ...args: (readonly [string, string])[]): Going => ({
  use: [args.length ? { mcp, args } : { mcp }],
})
const intel = (kind: string): Going => tool("candle_market_intel", ["kind", kind])
const signals = (mode: string): Going => tool("candle_signals", ["mode", mode])
const slices = (action: string): Going => tool("candle_slices", ["action", action])
const monitor = (action: string): Going => tool("candle_wallet_monitor", ["action", action])
const withKey = (mcp: string): Going => ({ use: [{ mcp }], needsKey: true })

/** The removed forms, keyed by the command as typed: `word` for a bare form, `word sub` for a subcommand. */
export const REMOVED: Record<string, Going> = {
  swap: tool("candle_swap"),
  "swap status": tool("candle_get_operation", ["clientId", "<the same id>"], ["kind", "<trade, swap or launch>"]),
  "swap receipt": tool("candle_get_swap_receipt"),
  "swap recover": { use: [{ cli: "candle bridge recover --operation <id>" }] },
  "swap cancel": { use: [{ cli: "candle bridge cancel --operation <id>" }] },
  launch: tool("candle_launch_token"),
  "launch status": tool("candle_get_operation", ["clientId", "<the same id>"], ["kind", "launch"]),
  "lp pools": tool("candle_lp_pools"),
  "lp add": tool("candle_lp_add"),
  "lp remove": { ...tool("candle_lp_remove"), resumes: true },
  "lp claim": { ...tool("candle_lp_claim"), resumes: true },
  "lp status": tool("candle_lp_operation", ["clientTradeId", "<the same id>"]),
  "perps markets": tool("candle_perps_markets"),
  "perps market": tool("candle_perps_market"),
  "perps book": tool("candle_perps_book"),
  "perps candles": tool("candle_perps_candles"),
  "perps open": tool("candle_perps_open"),
  "perps close": tool("candle_perps_close"),
  "perps cancel": tool("candle_perps_cancel"),
  "perps modify": tool("candle_perps_modify"),
  "perps leverage": tool("candle_perps_leverage"),
  "perps margin": tool("candle_perps_margin"),
  "perps tpsl": tool("candle_perps_tpsl"),
  "perps schedule-cancel": tool("candle_perps_schedule_cancel"),
  "perps spot markets": tool("candle_perps_spot_markets"),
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
 * The removed forms that still run, as before, for a caller with no Candle key: they pay per use
 * from a vault key, which nothing outside the CLI does. With a key they are removed like the rest.
 */
export const KEYLESS_ONLY: ReadonlySet<string> = new Set(["token forensics", "token vamp-candidates"])

/**
 * Commands of a going word that stay, and the reason, so a later removal has to face each one.
 * Every operation a removed command could start is read and finished elsewhere (invariant 4).
 */
export const STAYS: Record<string, string> = {
  "lp positions":
    "reads the account's own positions, and candle_lp_remove and candle_lp_claim need a position's address",
  "perps deposit": "a transfer into the perps account",
  "perps withdraw": "a transfer out of the perps account",
  "perps transfer": "a transfer between the perps account's own balances",
  "perps account": "the account's own state",
  "perps positions": "the account's own state",
  "perps spot balances": "reads the account's own spot balances",
  "perps risk": "the account's own risk limits",
  "perps thresholds": "the account's own risk limits",
  "perps setup": "not on the going list: approves Candle's builder fee once",
  "perps flatten":
    "the way out: closes perp positions (main exchange by default, every exchange with --scope all) so the account can be withdrawn",
  "perps reduce-only": "access: the key's own reduce-only restriction",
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
 * `candle swap` replaced by what its words ask for: a bridge from a TEE wallet `--wallet` names is
 * `candle bridge`, which moves only between this key's TEE wallets; any other pair of base assets,
 * a bridge from the embedded wallet included, is `candle_swap`; a token is `candle_trade`, and a
 * check of one `candle_quote`. A percent the tool cannot take (`candle_swap` takes one only from an
 * agent wallet, `candle_trade` only on a sell) is two calls: the balance, then an amount from it.
 * A base swap's `--dry-run` is `candle bridge --dry-run`, the same check.
 */
function swapGoing(args: readonly string[]): Going | undefined {
  const [from, to] = positionals(args, SWAP_VALUE_FLAGS).map((word) => word.toUpperCase())
  if (from === undefined || to === undefined) return REMOVED.swap
  const wallet = flagValue(args, "--wallet")
  const agentWallet = wallet !== undefined && !namesEmbedded(wallet)
  const fromChain = BRIDGE_CHAINS[from]
  const toChain = BRIDGE_CHAINS[to]
  const bridge = fromChain !== undefined && toChain !== undefined && fromChain !== toChain
  if (bridge && agentWallet && !args.includes("--dry-run")) return { use: [{ cli: "candle bridge" }] }
  const token = !(BASES[from] && BASES[to])
  if (args.includes("--dry-run"))
    return token ? tool("candle_quote") : { use: [{ cli: "candle bridge <base> <base> --dry-run" }] }
  const mcp = token ? "candle_trade" : "candle_swap"
  const fromTee: Pick<Going, "otherWallet"> =
    bridge && wallet === undefined ? { otherWallet: { cli: "candle bridge" } } : {}
  if (!args.includes("--percent") || (token ? !BASES[from] : agentWallet)) return { ...tool(mcp), ...fromTee }
  return {
    use: [
      { mcp: "candle_get_spendable_balances" },
      { mcp, args: [["amount", "<n>"]], note: "with an amount worked out from that balance" },
    ],
    ...fromTee,
  }
}

/**
 * `candle swap status` replaced by the read its words name: a Hood TEE operation by its operationId,
 * else the job under its client id on the rail `--kind` names, or whichever of the three holds it.
 * A swap's job, a bridge's included, and any Hood TEE operation also read with `candle bridge status`.
 */
function swapStatusGoing(args: readonly string[]): Going {
  if (args.includes("--operation"))
    return {
      ...tool("candle_get_operation", ["operationId", "<the same id>"]),
      or: { cli: "candle bridge status --operation <id>" },
    }
  const kind = flagValue(args, "--kind")
  if (kind === "trade" || kind === "launch")
    return tool("candle_get_operation", ["clientId", "<the same id>"], ["kind", kind])
  if (kind === "swap")
    return {
      ...tool("candle_get_operation", ["clientId", "<the same id>"], ["kind", "swap"]),
      or: { cli: "candle bridge status <id>" },
    }
  return REMOVED["swap status"] as Going
}

type Found = { path: string; going: Going }

/** The removed form `word sub` (or `word` alone, for a bare form) run with `args` is. */
function formIn(word: string, sub: string | undefined, args: readonly string[]): Found | undefined {
  if (word === "swap" && sub === undefined) {
    const going = swapGoing(args)
    return going ? { path: "swap", going } : undefined
  }
  if (word === "swap" && sub === "status") return { path: "swap status", going: swapStatusGoing(args) }
  if (word === "perps" && sub === "spot") {
    const path = `perps spot ${args[0] ?? ""}`
    return Object.hasOwn(REMOVED, path) ? { path, going: REMOVED[path] as Going } : undefined
  }
  if (word === "runners" && sub === "hours" && positionals(args, RUNNER_HOURS_VALUE_FLAGS).length)
    return { path: "runners hours", going: intel("runner_hour_tokens") }
  if (word === "intel" && sub === "regime" && args.includes("--history"))
    return { path: "intel regime", going: intel("regime_history") }
  if (word === "lab" && sub === "replay" && (args[0] === "get" || args[0] === "cancel"))
    return {
      path: "lab replay",
      going: tool(args[0] === "get" ? "candle_lab_replay_result" : "candle_lab_replay_cancel"),
    }
  if (word === "launch" && sub === undefined && (args.includes("--check") || args.includes("--dry-run")))
    return {
      path: "launch",
      going: tool("candle_launch_token", args.includes("--check") ? ["check", "true"] : ["dryRun", "true"]),
    }
  if (word === "signals" && sub === "scorecard" && (args.includes("--daily") || args.includes("--date")))
    return { path: "signals scorecard", going: tool("candle_signal_scorecard") }
  const path = sub === undefined ? word : `${word} ${sub}`
  return Object.hasOwn(REMOVED, path) ? { path, going: REMOVED[path] as Going } : undefined
}

/**
 * A form that spends from an agent wallet `--wallet` names says so: only `candle mcp` signs for one.
 * One that names no wallet, where 0.13.113 chose either kind, also says what the other kind calls.
 * A perps write's `--no-submit` is the tool's `submit: false`.
 */
function withAgentWallet(found: Found | undefined, args: readonly string[]): Found | undefined {
  const spender = found?.going.use.at(-1)
  if (!found || !spender || !("mcp" in spender) || !AGENT_WALLET_WRITES.has(spender.mcp)) return found
  const wallet = flagValue(args, "--wallet")
  const embedded = wallet !== undefined && namesEmbedded(wallet)
  const perps = PERPS_WALLET_FORMS.has(found.path)
  const agent =
    AGENT_WALLET_FORMS.has(found.path) ||
    (perps && !embedded) ||
    (WALLET_FORMS.has(found.path) && wallet !== undefined && !embedded)
  const other =
    found.going.otherWallet ??
    (wallet === undefined && perps
      ? "embedded"
      : wallet === undefined && CHOSEN_PAYER_FORMS.has(found.path)
        ? "tee"
        : undefined)
  const unsubmitted =
    SUBMIT_FORMS.has(found.path) && args.includes("--no-submit")
      ? {
          use: [
            ...found.going.use.slice(0, -1),
            { ...spender, args: [...(spender.args ?? []), ["submit", "false"] as const] },
          ],
        }
      : {}
  return {
    ...found,
    going: {
      ...found.going,
      ...unsubmitted,
      ...(agent ? { agentWallet: true as const } : {}),
      ...(other ? { otherWallet: other } : {}),
    },
  }
}

/**
 * A launch with `--image <path>`, or a `--banner` that is no URL, uploaded the file. An agent wallet's
 * dry run takes URLs only, and a check reads no image, so those keep their answer.
 */
function withLocalImage(found: Found | undefined, args: readonly string[]): Found | undefined {
  if (found?.path !== "launch" || args.includes("--check")) return found
  if (found.going.agentWallet && args.includes("--dry-run")) return found
  const banner = flagValue(args, "--banner")
  const local =
    flagValue(args, LAUNCH_IMAGE_FLAG) !== undefined || (banner !== undefined && !/^https?:\/\//i.test(banner))
  return local ? { ...found, going: { ...found.going, localImage: true } } : found
}

/**
 * The removed form `word sub` (or `word` alone, for a bare form) run with `args` is, and its
 * replacement. A removed word answers for any subcommand, or none: the word itself is gone, and a
 * word that is no subcommand of it is read as the bare form's (`candle swap SOL USDC`).
 */
export function removedFor(word: string, sub: string | undefined, args: readonly string[]): Found | undefined {
  const found = withLocalImage(withAgentWallet(formIn(word, sub, args), args), args)
  if (found || !REMOVED_WORDS.has(word)) return found
  if (sub !== undefined && Object.hasOwn(REMOVED, word)) return removedFor(word, undefined, [sub, ...args])
  return Object.hasOwn(REMOVED, word)
    ? { path: word, going: REMOVED[word] as Going }
    : { path: word, going: wordGoing(word) }
}

/** Every distinct call a removed word's forms name, for the word typed alone or with a subcommand it never had. */
function wordGoing(word: string): Going {
  const named = new Map<string, GoingCall>()
  let code: GoingCall | undefined
  for (const [path, going] of Object.entries(REMOVED)) {
    if (path.split(" ")[0] !== word) continue
    for (const call of going.use) named.set(callName(call), "mcp" in call ? { mcp: call.mcp } : call)
    if (going.code && "sdk" in going.code) code = { sdk: going.code.sdk, path: [] }
  }
  return { use: [...named.values()], ...(code ? { code } : {}) }
}

const callName = (call: GoingCall) => ("mcp" in call ? call.mcp : "cli" in call ? call.cli : call.sdk)

function callText(call: GoingCall): string {
  if ("cli" in call) return call.cli
  if ("sdk" in call) return call.path.length ? `${call.sdk}().${call.path.join(".")}()` : `${call.sdk}()`
  if (call.note) return `${call.mcp} ${call.note}`
  const args = (call.args ?? []).map(([name, value]) => `${name} ${value.replace(/^<(.*)>$/, "$1")}`)
  return args.length ? `${call.mcp} with ${args.join(" and ")}` : call.mcp
}

function list(items: readonly string[]): string {
  return items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

/** Where a going or removed command's user goes instead, in words. */
export function replacementText(going: Going): string {
  const [first, second] = going.use as [GoingCall, GoingCall | undefined]
  const key = going.needsKey ? ", which needs a Candle key" : ""
  if ("cli" in first) return `use ${callText(first)}`
  if ("sdk" in first) {
    const then = second && "sdk" in second ? `, then ${second.path.join(".")}()` : ""
    return `use the SDK's ${callText(first)}${then}`
  }
  const code = going.code ? `, or in code the SDK's ${callText(going.code)}` : ""
  if (going.use.length > 2 || (second && "mcp" in second && !second.args && !second.note)) {
    const tools = going.use.filter((call) => "mcp" in call).map(callText)
    const sdks = going.use.filter((call) => "sdk" in call).map(callText)
    const sdk = sdks.length ? `, or in code the SDK's ${list(sdks)}` : ""
    return `use the MCP tools ${list(tools)}${sdk}${code}`
  }
  const calls = second
    ? `call the MCP tool ${callText(first)}, then ${callText(second)}`
    : `use the MCP tool ${callText(first)}`
  const wallet = going.agentWallet ? `${second ? "," : ""} under candle mcp, with wallet set to the agent wallet` : ""
  const files = going.localImage
    ? "; a local image or banner file is imagePath or bannerPath, inside the directory CANDLE_IMAGE_DIR names in candle mcp's environment"
    : ""
  const resumes = going.resumes
    ? "; to finish one already started, rerun it with the same clientTradeId on the same machine"
    : ""
  const or = going.or ? `, or run ${callText(going.or)}` : ""
  return `${calls}${wallet}${key}${code}${or}${otherWalletText(going.otherWallet)}${resumes}${files}`
}

function otherWalletText(other: Going["otherWallet"]): string {
  if (other === undefined) return ""
  if (other === "embedded") return "; from the embedded wallet, the same with wallet left out"
  if (other === "tee") return "; from a TEE wallet, the same under candle mcp, with wallet set to it"
  return `; from a TEE wallet, use ${other.cli}`
}

/**
 * The one line a removed form answers with. `stillRuns` names the word whose other commands still
 * run, for its bare form; a keyless-only form says it still runs without a key.
 */
export function removedMessage(path: string, going: Going, stillRuns?: string): string {
  const instead = `Instead, ${replacementText(going)}.`
  if (KEYLESS_ONLY.has(path))
    return `candle ${path} no longer runs with a Candle key. ${instead} Without a key it still runs, paid per use.`
  const rest = stillRuns ? ` candle help ${stillRuns} shows what still runs.` : ""
  return `candle ${path} has been removed. ${instead}${rest}`
}
