/**
 * Surface roles 2.3: the runner `candle mcp` hands its in-process MCP server for agent (TEE) wallet
 * calls. A call becomes the matching `candle swap`, `candle launch` or `candle lp` invocation and
 * runs through that command's own function, so the build request, the signature from the key
 * signer in this machine's keychain, the submit and the operation journal are the command's own:
 * an id retried here or from the CLI is the same operation. The server sees only the JSON the
 * command prints; the signer never leaves this module's callees.
 *
 * Nothing here can prompt. The MCP client owns stdin, so a command that would ask is refused with
 * its own plain next step, and every call passes `--yes` because the tool call is the decision.
 *
 * Every argument a tool accepts is either sent on the command line or refused by name, never dropped,
 * and every answer names the operation id under the tool's own id argument, generated or given, so a
 * lost send can be retried with the same id.
 *
 * Calls run side by side, as separate `candle swap` processes did (3b): output is captured per call,
 * each id has its own operation claim file, and no command keeps state between calls. A call waits
 * only behind one under the same operation id, so one id never runs twice at once, and behind one on
 * the same EVM wallet, which holds one sequenced operation at a time. Its MCP request's cancellation
 * (or its client's input ending) while it waits means it never runs; once running, a cancellation
 * stops it before its first signature (`SignGate`), never after.
 */
import { randomBytes, randomUUID } from "node:crypto"
import {
  type AgentWalletCall,
  type AgentWalletOutcome,
  type AgentWalletPerpsTool,
  type AgentWalletRunner,
  type AgentWalletSwapJobReader,
  type AgentWalletTool,
  isAgentWalletPerpsTool,
} from "../../../mcp/src/agent-wallets"
import { paperIsOff } from "../../../mcp/src/paper-retired"
import { isEvmChainSlug } from "../chain-registry"
import type { CommandContext, Deps } from "../deps"
import { LAUNCH_DEFINITION } from "../launch-definition"
import { launchFlagFields } from "../launch-options"
import {
  baseAsset,
  CANCELLED_EXIT,
  classifyAsset,
  decimalAmount,
  listTradingWallets,
  matchesName,
  SignGate,
  safeText,
  tradingKey,
  tradingSolanaClient,
} from "../trading"
import { launch } from "./launch"
import { lpAdd, lpClaim, lpRemove } from "./lp"
import { perpsCancel, perpsClose, perpsLeverage, perpsOpen } from "./perps"
import {
  perpsFlatten,
  perpsMargin,
  perpsModify,
  perpsScheduleCancel,
  perpsTpsl,
  perpsTrailingStop,
} from "./perps-manage"
import { perpsSpot } from "./perps-spot"
import { decimalsFor, swap, swapStatus, validClientId } from "./swap"

/** The slippage the MCP tools document as the server's default, sent explicitly. */
const MCP_DEFAULT_SLIPPAGE_BPS = 100

class Unsupported extends Error {}

type Args = Record<string, unknown>
type Command = (args: string[], ctx: CommandContext) => Promise<number>
/** Runs a tool's command line. The commands themselves unless a test records the line instead. */
export type AgentWalletExecute = (tool: AgentWalletTool, argv: string[], ctx: CommandContext) => Promise<number>
type FlagTool = Exclude<AgentWalletTool, "candle_launch_token">

/** Each tool's arguments this runner sends. Launch reads its own from the launch definition. */
const ACCEPTED: Record<FlagTool, readonly string[]> = {
  candle_trade: [
    "wallet",
    "mint",
    "side",
    "amount",
    "percent",
    "quoteAsset",
    "maxSlippageBps",
    "clientTradeId",
    "hide",
    "deferExecution",
    "paper",
  ],
  candle_swap: [
    "wallet",
    "toWallet",
    "from",
    "to",
    "amount",
    "amountRaw",
    "percent",
    "maxSlippageBps",
    "clientSwapId",
    "hide",
  ],
  candle_lp_add: ["wallet", "pool", "token", "amountRaw", "position", "slippageBps", "clientTradeId"],
  candle_lp_remove: ["wallet", "position", "percent", "slippageBps", "clientTradeId"],
  candle_lp_claim: ["wallet", "position", "clientTradeId"],
  candle_perps_open: [
    "wallet",
    "coin",
    "side",
    "size",
    "price",
    "tif",
    "slippageBps",
    "takeProfit",
    "stopLoss",
    "clientId",
    "hide",
    "submit",
  ],
  candle_perps_close: ["wallet", "coin", "size", "pct", "slippageBps", "clientId", "hide", "submit"],
  candle_perps_cancel: ["wallet", "cloid", "submit"],
  candle_perps_modify: ["wallet", "cloid", "price", "size", "slippageBps", "hide", "submit"],
  candle_perps_leverage: ["wallet", "coin", "leverage", "mode", "submit"],
  candle_perps_margin: ["wallet", "coin", "amount", "mode", "leverage", "submit"],
  candle_perps_tpsl: [
    "wallet",
    "coin",
    "takeProfit",
    "stopLoss",
    "removeTp",
    "removeSl",
    "targetTp",
    "targetSl",
    "hide",
    "submit",
  ],
  candle_perps_schedule_cancel: ["wallet", "seconds", "clear", "submit"],
  candle_perps_flatten: ["wallet", "submit", "scope"],
  candle_perps_spot_order: [
    "wallet",
    "pair",
    "side",
    "size",
    "price",
    "tif",
    "slippageBps",
    "clientId",
    "hide",
    "submit",
  ],
  candle_perps_spot_cancel: ["wallet", "cloid", "submit"],
  candle_perps_trailing_stop: [
    "wallet",
    "action",
    "coin",
    "size",
    "trailPct",
    "trailPx",
    "activationPx",
    "oid",
    "hide",
    "submit",
  ],
}

const ID_FLAG = "--client-trade-id"

/**
 * The argument a tool takes its operation id in, which every answer names, and the flag that sends
 * it. A perps open, close or spot order carries a client id, given or generated, and a retry under it
 * returns the order it names and places no other. A perps cancel, modify, leverage, margin, tpsl,
 * scheduled cancel, flatten or spot cancel has none, so sending one again is a new request: a cancel
 * finds its order gone, a modify finds the order it replaced no longer open (refused before anything
 * is signed), a leverage or a margin mode sets the same value again and a tpsl finds its legs in
 * place, but a margin amount is added again, a scheduled cancel restarts its countdown and a flatten
 * also closes whatever was opened since.
 */
const ID: Record<AgentWalletTool, { field: string; flag: string } | undefined> = {
  candle_trade: { field: "clientTradeId", flag: ID_FLAG },
  candle_swap: { field: "clientSwapId", flag: ID_FLAG },
  candle_launch_token: { field: "clientLaunchId", flag: ID_FLAG },
  candle_lp_add: { field: "clientTradeId", flag: ID_FLAG },
  candle_lp_remove: { field: "clientTradeId", flag: ID_FLAG },
  candle_lp_claim: { field: "clientTradeId", flag: ID_FLAG },
  candle_perps_open: { field: "clientId", flag: "--client-id" },
  candle_perps_close: { field: "clientId", flag: "--client-id" },
  candle_perps_cancel: undefined,
  candle_perps_modify: undefined,
  candle_perps_leverage: undefined,
  candle_perps_margin: undefined,
  candle_perps_tpsl: undefined,
  candle_perps_schedule_cancel: undefined,
  candle_perps_flatten: undefined,
  candle_perps_spot_order: { field: "clientId", flag: "--client-id" },
  candle_perps_spot_cancel: undefined,
  candle_perps_trailing_stop: undefined,
}

const QUOTE_DECIMALS: Record<string, number> = LAUNCH_DEFINITION.quoteDecimals
const HOOD = /^0x[0-9a-fA-F]{40}$/

/** A value placed after a flag or as a positional; one that reads as a flag is refused. */
function text(name: string, value: unknown): string {
  const out = typeof value === "number" ? String(value) : value
  if (typeof out !== "string" || out.length === 0) throw new Unsupported(`${name} must be a non-empty value.`)
  if (out.startsWith("-")) throw new Unsupported(`${name} cannot start with "-".`)
  return out
}

function rawText(name: string, value: unknown): string {
  const raw = text(name, value)
  if (!/^\d+$/.test(raw)) throw new Unsupported(`${name} must be raw base units.`)
  return raw
}

function optional(flag: string, name: string, value: unknown): string[] {
  return value === undefined ? [] : [flag, text(name, value)]
}

function slippage(value: unknown): string[] {
  return ["--slippage-bps", text("maxSlippageBps", value ?? MCP_DEFAULT_SLIPPAGE_BPS)]
}

function refuseUnaccepted(tool: FlagTool, args: Args): void {
  if (tool === "candle_lp_claim" && args.slippageBps !== undefined)
    throw new Unsupported(
      "slippageBps does not apply to a fee claim from an agent wallet: a claim trades nothing. Omit it.",
    )
  if (tool === "candle_trade" && args.paper !== undefined && !paperIsOff(args.paper))
    throw new Unsupported("paper is retired: an agent wallet trade is always real. Omit paper.")
  const unknown = Object.keys(args).filter((key) => args[key] !== undefined && !ACCEPTED[tool].includes(key))
  if (unknown.length > 0) throw new Unsupported(`${unknown.join(", ")} cannot be sent from an agent wallet here.`)
}

function tradeArgv(args: Args): string[] {
  refuseUnaccepted("candle_trade", args)
  if (args.deferExecution === true)
    throw new Unsupported(
      "deferExecution is for the embedded wallet. An agent wallet trade builds, signs and sends in one call.",
    )
  const mint = text("mint", args.mint)
  const quote = text("quoteAsset", args.quoteAsset ?? (HOOD.test(mint) ? "ETH" : "SOL")).toUpperCase()
  const id = text("clientTradeId", args.clientTradeId ?? `trade-${randomUUID()}`)
  const shared = [
    "--wallet",
    text("wallet", args.wallet),
    ID_FLAG,
    id,
    ...slippage(args.maxSlippageBps),
    ...(args.hide === true ? ["--hide"] : []),
  ]
  if (args.side === "buy") {
    if (args.percent !== undefined) throw new Unsupported("percent is for sells; a buy takes amount.")
    return [quote, mint, "--amount", text("amount", args.amount), ...shared]
  }
  if (args.side !== "sell") throw new Unsupported('side must be "buy" or "sell".')
  if (args.amount !== undefined && args.percent !== undefined)
    throw new Unsupported("Pass exactly one of amount or percent.")
  const size =
    args.amount !== undefined
      ? ["--amount", text("amount", args.amount)]
      : ["--percent", text("percent", args.percent ?? 100)]
  return [mint, quote, ...size, ...shared]
}

function swapArgv(args: Args): string[] {
  refuseUnaccepted("candle_swap", args)
  const from = text("from", args.from)
  const to = text("to", args.to)
  if ([args.amount, args.amountRaw, args.percent].filter((value) => value !== undefined).length !== 1)
    throw new Unsupported("Pass exactly one of amount, amountRaw or percent.")
  const decimals = QUOTE_DECIMALS[from.toLowerCase()]
  if (decimals === undefined) throw new Unsupported(`${from} is not a base asset.`)
  // percent is sized by the command itself, from the paying wallet's balance as it runs.
  const size =
    args.percent !== undefined
      ? ["--percent", text("percent", args.percent)]
      : [
          "--amount",
          args.amount !== undefined
            ? text("amount", args.amount)
            : decimalAmount(rawText("amountRaw", args.amountRaw), decimals),
        ]
  return [
    from,
    to,
    ...size,
    "--wallet",
    text("wallet", args.wallet),
    ...optional("--to", "toWallet", args.toWallet),
    ID_FLAG,
    text("clientSwapId", args.clientSwapId ?? `swap-${randomUUID()}`),
    ...slippage(args.maxSlippageBps),
    ...(args.hide === true ? ["--hide"] : []),
  ]
}

function valueAt(args: Args, key: string): unknown {
  let value: unknown = args
  for (const part of key.split(".")) {
    if (!value || typeof value !== "object") return undefined
    value = (value as Args)[part]
  }
  return value
}

/** Every leaf of the launch arguments, one level of grouping deep, as the MCP schema nests them. */
function leaves(args: Args): string[] {
  return Object.entries(args).flatMap(([key, value]) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.keys(value as Args).map((inner) => `${key}.${inner}`)
      : value === undefined
        ? []
        : [key],
  )
}

/** A chain's default launch quote: its first fixed pair, sol on Solana and eth on Hood. */
function chainQuote(chain: unknown): string | undefined {
  return LAUNCH_DEFINITION.quoteSelection.fixedPairs.find((pair) => pair.chain === chain)?.id
}

/** The quote asset a launch settles in, for the raw amounts the CLI takes as decimals. */
function launchQuote(args: Args): string | undefined {
  return typeof args.quoteAsset === "string" ? args.quoteAsset.toLowerCase() : chainQuote(args.chain)
}

function rawAsDecimal(name: string, raw: unknown, args: Args): string | undefined {
  const quote = launchQuote(args)
  const decimals = quote === undefined ? undefined : QUOTE_DECIMALS[quote]
  if (decimals === undefined)
    throw new Unsupported(`${name} from an agent wallet needs quoteAsset or chain, to read its units.`)
  const value = rawText(name, raw)
  return BigInt(value) === 0n ? undefined : decimalAmount(value, decimals)
}

/**
 * The path `candle launch --allowlist` reads a launch's allowlist from when it arrives as a list: a
 * name in the command's memory files, never on the disk, so the list is checked as the CLI's file
 * is (the same parse and the same 1MB limit) and nothing is written.
 */
const ALLOWLIST_IN_MEMORY = "launchRules.allowlist"

/** The files a call's command reads from memory: a launch's allowlist, as the text of its file. */
function memoryFilesFor(call: AgentWalletCall): ReadonlyMap<string, string> | undefined {
  if (call.tool !== "candle_launch_token") return undefined
  const list = valueAt(call.args, ALLOWLIST_IN_MEMORY)
  if (list === undefined) return undefined
  if (
    !Array.isArray(list) ||
    list.some((entry) => typeof entry !== "string" || entry.trim() === "" || /[,\r\n]/.test(entry))
  )
    throw new Unsupported(`${ALLOWLIST_IN_MEMORY} is a list of single wallet addresses.`)
  return new Map([[ALLOWLIST_IN_MEMORY, list.join("\n")]])
}

function launchArgv(args: Args): string[] {
  if (args.check === true)
    throw new Unsupported(
      "check answers for the embedded wallet. From an agent wallet, pass dryRun: true with the same wallet: it validates the launch and spends nothing.",
    )
  if (args.imageChecked === true || args.bannerChecked === true)
    throw new Unsupported(
      "A dry run from an agent wallet takes imageUrl and bannerUrl. A local image is checked by the embedded wallet's dry run: omit wallet.",
    )
  const argv: string[] = []
  const used = new Set<string>(["chain", "check", "imageChecked", "bannerChecked"])
  for (const field of launchFlagFields) {
    const key = field.surfaces.mcp && "key" in field.surfaces.mcp ? field.surfaces.mcp.key : undefined
    if (!key) continue
    const value = valueAt(args, key)
    if (value === undefined) continue
    used.add(key)
    if (field.type === "boolean") {
      if (value === true) argv.push(field.cli.flag)
      continue
    }
    if (key === ALLOWLIST_IN_MEMORY) {
      argv.push(field.cli.flag, ALLOWLIST_IN_MEMORY)
      continue
    }
    if (field.type === "file") throw new Unsupported(`${key} cannot be sent from an agent wallet.`)
    if (key.endsWith("Raw")) {
      const decimal = rawAsDecimal(key, value, args)
      if (decimal !== undefined) argv.push(field.cli.flag, decimal)
      continue
    }
    argv.push(field.cli.flag, text(key, Array.isArray(value) ? value.join(",") : value))
  }
  const endBps = valueAt(args, "poolFee.endBps")
  if (endBps !== undefined) {
    used.add("poolFee.endBps")
    argv.push("--pool-fee", text("poolFee.endBps", endBps))
  }
  const defaultQuote = args.quoteAsset === undefined ? chainQuote(args.chain) : undefined
  if (defaultQuote !== undefined) argv.push("--quote-asset", defaultQuote)
  if (args.buyAmount !== undefined) {
    used.add("buyAmount")
    const buy = rawAsDecimal("buyAmount", args.buyAmount, args)
    if (buy !== undefined) argv.push("--buy", buy)
  }
  const unknown = leaves(args).filter((key) => !used.has(key))
  if (unknown.length > 0) throw new Unsupported(`${unknown.join(", ")} cannot be sent from an agent wallet here.`)
  if (!argv.includes(ID_FLAG)) argv.push(ID_FLAG, `launch-${randomUUID()}`)
  return argv
}

async function lpArgv(tool: FlagTool, args: Args, ctx: CommandContext): Promise<string[]> {
  refuseUnaccepted(tool, args)
  const shared = [
    "--wallet",
    text("wallet", args.wallet),
    ID_FLAG,
    text("clientTradeId", args.clientTradeId ?? `lp-${randomUUID()}`),
    ...optional("--slippage-bps", "slippageBps", args.slippageBps),
  ]
  if (tool === "candle_lp_add") {
    const token = text("token", args.token)
    const raw = rawText("amountRaw", args.amountRaw)
    const decimals = await decimalsFor(ctx, baseAsset(token) ?? token, () => tradingSolanaClient(ctx))
    return [
      text("pool", args.pool),
      token,
      "--amount",
      decimalAmount(raw, decimals),
      ...optional("--position", "position", args.position),
      ...shared,
    ]
  }
  if (tool === "candle_lp_remove")
    return [text("position", args.position), "--percent", text("percent", args.percent ?? 100), ...shared]
  return [text("position", args.position), ...shared]
}

/** A fresh Hyperliquid client order id, as `candle perps` takes one: 0x and 32 hex digits. */
const freshCloid = () => `0x${randomBytes(16).toString("hex")}`

/**
 * A perps write as its `candle perps` command line. An open, close or spot order without a client id
 * gets one, so its answer names it and a retry under it never places a second order.
 */
function perpsArgv(tool: AgentWalletPerpsTool, args: Args): string[] {
  refuseUnaccepted(tool, args)
  const flag = (name: string, value: unknown) => (value === true ? [name] : [])
  const shared = ["--wallet", text("wallet", args.wallet), ...(args.submit === false ? ["--no-submit"] : [])]
  const order = [
    ...optional("--price", "price", args.price),
    ...optional("--tif", "tif", args.tif),
    ...optional("--slippage-bps", "slippageBps", args.slippageBps),
  ]
  switch (tool) {
    case "candle_perps_open":
      return [
        text("coin", args.coin),
        text("side", args.side),
        text("size", args.size),
        ...order,
        ...optional("--tp", "takeProfit", args.takeProfit),
        ...optional("--sl", "stopLoss", args.stopLoss),
        "--client-id",
        text("clientId", args.clientId ?? freshCloid()),
        ...flag("--hide", args.hide),
        ...shared,
      ]
    case "candle_perps_modify":
      return [
        "--cloid",
        text("cloid", args.cloid),
        ...optional("--price", "price", args.price),
        ...optional("--size", "size", args.size),
        ...optional("--slippage-bps", "slippageBps", args.slippageBps),
        ...flag("--hide", args.hide),
        ...shared,
      ]
    case "candle_perps_leverage":
      if (args.mode !== undefined && args.mode !== "cross" && args.mode !== "isolated")
        throw new Unsupported("mode is cross or isolated.")
      return [
        text("coin", args.coin),
        text("leverage", args.leverage),
        ...(args.mode === "isolated" ? ["--isolated"] : []),
        ...shared,
      ]
    case "candle_perps_margin":
      return [
        text("coin", args.coin),
        ...optional("--amount", "amount", args.amount),
        ...optional("--mode", "mode", args.mode),
        ...optional("--leverage", "leverage", args.leverage),
        ...shared,
      ]
    case "candle_perps_spot_order":
      if (args.side !== "buy" && args.side !== "sell") throw new Unsupported("side is buy or sell.")
      return [
        args.side,
        text("pair", args.pair),
        text("size", args.size),
        ...order,
        "--client-id",
        text("clientId", args.clientId ?? freshCloid()),
        ...flag("--hide", args.hide),
        ...shared,
      ]
    case "candle_perps_spot_cancel":
      return ["cancel", text("cloid", args.cloid), ...shared]
    case "candle_perps_close":
      return [
        text("coin", args.coin),
        ...optional("--size", "size", args.size),
        ...optional("--pct", "pct", args.pct),
        ...optional("--slippage-bps", "slippageBps", args.slippageBps),
        "--client-id",
        text("clientId", args.clientId ?? freshCloid()),
        ...flag("--hide", args.hide),
        ...shared,
      ]
    case "candle_perps_cancel":
      return [text("cloid", args.cloid), ...shared]
    case "candle_perps_tpsl":
      return [
        text("coin", args.coin),
        ...optional("--take-profit", "takeProfit", args.takeProfit),
        ...optional("--stop-loss", "stopLoss", args.stopLoss),
        ...flag("--remove-tp", args.removeTp),
        ...flag("--remove-sl", args.removeSl),
        ...optional("--target-tp", "targetTp", args.targetTp),
        ...optional("--target-sl", "targetSl", args.targetSl),
        ...flag("--hide", args.hide),
        ...shared,
      ]
    case "candle_perps_schedule_cancel":
      return [
        ...flag("--clear", args.clear),
        ...(args.seconds === undefined ? [] : [text("seconds", args.seconds)]),
        ...shared,
      ]
    case "candle_perps_trailing_stop":
      if (args.action === "cancel" || args.action === "list") {
        const only = args.action === "cancel" ? ["oid"] : []
        for (const field of ["size", "trailPct", "trailPx", "activationPx", "hide", "oid"])
          if (args[field] !== undefined && !only.includes(field))
            throw new Unsupported(`${field} goes with placing a trailing stop, not action ${args.action}.`)
        return args.action === "cancel"
          ? ["cancel", text("coin", args.coin), text("oid", args.oid), ...shared]
          : ["list", text("coin", args.coin), "--wallet", text("wallet", args.wallet)]
      }
      if (args.action !== undefined) throw new Unsupported("action is cancel or list, or omitted to place one.")
      if (args.oid !== undefined) throw new Unsupported("oid goes with action cancel.")
      return [
        text("coin", args.coin),
        ...optional("--size", "size", args.size),
        ...optional("--trail-pct", "trailPct", args.trailPct),
        ...optional("--trail-px", "trailPx", args.trailPx),
        ...optional("--activation-px", "activationPx", args.activationPx),
        ...flag("--hide", args.hide),
        ...shared,
      ]
    case "candle_perps_flatten":
      // The MCP server has already resolved the scope (all, or main-perps for candle-harness): the
      // CLI's own default is main-perps, so it is always sent.
      if (args.scope !== "all" && args.scope !== "main-perps") throw new Unsupported("scope is all or main-perps.")
      return ["--scope", args.scope, ...shared]
  }
}

const COMMANDS: Record<AgentWalletTool, Command> = {
  candle_trade: swap,
  candle_swap: swap,
  candle_launch_token: launch,
  candle_lp_add: lpAdd,
  candle_lp_remove: lpRemove,
  candle_lp_claim: lpClaim,
  candle_perps_open: perpsOpen,
  candle_perps_close: perpsClose,
  candle_perps_cancel: perpsCancel,
  candle_perps_modify: perpsModify,
  candle_perps_leverage: perpsLeverage,
  candle_perps_margin: perpsMargin,
  candle_perps_tpsl: perpsTpsl,
  candle_perps_schedule_cancel: perpsScheduleCancel,
  candle_perps_flatten: perpsFlatten,
  candle_perps_spot_order: perpsSpot,
  candle_perps_spot_cancel: perpsSpot,
  candle_perps_trailing_stop: perpsTrailingStop,
}

/** The command line a call runs as, `--yes` not yet added; a call this runner cannot send throws. */
async function argvFor(call: AgentWalletCall, ctx: CommandContext): Promise<string[]> {
  if (isAgentWalletPerpsTool(call.tool)) return perpsArgv(call.tool, call.args)
  switch (call.tool) {
    case "candle_trade":
      return tradeArgv(call.args)
    case "candle_swap":
      return swapArgv(call.args)
    case "candle_launch_token":
      return launchArgv(call.args)
    default:
      return lpArgv(call.tool, call.args, ctx)
  }
}

const refuse = (what: string) => () =>
  Promise.reject(new Error(`${what} is not available under candle mcp: the MCP client owns this process's input.`))

/** The command's environment under MCP: output captured, no terminal, nothing read from stdin. */
function quietDeps(deps: Deps, stdout: string[]): Deps {
  return {
    ...deps,
    stdout: { write: (chunk) => void stdout.push(chunk) },
    stderr: { write: () => {} },
    isTTY: { stdin: false, stdout: false, stderr: false },
    promptLine: refuse("A prompt"),
    promptSecret: refuse("A hidden prompt"),
    readStdin: refuse("Reading stdin"),
  }
}

const runCommand: AgentWalletExecute = (tool, argv, ctx) => COMMANDS[tool](argv, ctx)

/** The runner `candle mcp` hands its server: calls side by side, each waiting only on its own lanes. */
export function agentWalletRunner(ctx: CommandContext, execute: AgentWalletExecute = runCommand): AgentWalletRunner {
  const lanes = new Lanes()
  return (call) => runOne(ctx, call, execute, lanes)
}

/**
 * One holder per lane at a time, in arrival order. A call joins every lane it names in one step, so
 * a call only ever waits on calls that arrived before it, and two calls can never wait on each other.
 * A waiter that is cancelled leaves at once, and the calls behind it wait only for those ahead of it.
 */
class Lanes {
  readonly #tails = new Map<string, Promise<void>>()

  /** The release once every lane is this call's, or undefined if a signal aborted first. */
  async enter(names: readonly string[], signals: readonly AbortSignal[]): Promise<(() => void) | undefined> {
    let release = () => {}
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    const ahead: Promise<void>[] = []
    for (const name of names) {
      const before = this.#tails.get(name) ?? Promise.resolve()
      ahead.push(before)
      const tail = before.then(() => mine)
      this.#tails.set(name, tail)
      void tail.then(() => {
        if (this.#tails.get(name) === tail) this.#tails.delete(name)
      })
    }
    if (await untilAborted(Promise.all(ahead), signals)) return release
    release()
    return undefined
  }
}

/** True once `work` settles, false as soon as any signal aborts. */
async function untilAborted(work: Promise<unknown>, signals: readonly AbortSignal[]): Promise<boolean> {
  if (signals.some((signal) => signal.aborted)) return false
  let stop = () => {}
  const aborted = new Promise<false>((resolve) => {
    stop = () => resolve(false)
    for (const signal of signals) signal.addEventListener("abort", stop, { once: true })
  })
  try {
    return await Promise.race([work.then(() => true as const), aborted])
  } finally {
    for (const signal of signals) signal.removeEventListener("abort", stop)
  }
}

/**
 * Which family of wallet a call pays from, where its arguments decide it: the token's or the swap's
 * origin asset says, and a launch may leave it to the wallet.
 */
function payingFamily(call: AgentWalletCall): "solana" | "evm" | undefined {
  const family = (chain: string) => (isEvmChainSlug(chain) ? "evm" : "solana")
  if (isAgentWalletPerpsTool(call.tool)) return "evm"
  switch (call.tool) {
    case "candle_trade":
      return HOOD.test(String(call.args.mint)) ? "evm" : "solana"
    case "candle_swap":
      try {
        return family(classifyAsset(String(call.args.from)).chain)
      } catch {
        return undefined
      }
    case "candle_launch_token":
      return typeof call.args.chain === "string" ? family(call.args.chain) : undefined
    default:
      return "solana"
  }
}

/**
 * The lane of the EVM wallet a call pays from, or undefined when it pays on Solana. On chain an EVM
 * agent wallet holds one sequenced operation at a time (`evm`); on Hyperliquid one signer's writes
 * go one at a time, so two never race on the venue's nonce (`perps`), and neither waits on the
 * other. A wallet named by label or id is read from this key's listing, so two names for one wallet
 * share its lane; a name the listing does not settle keeps a lane of its own when the call pays on EVM.
 */
async function walletLane(call: AgentWalletCall, ctx: CommandContext): Promise<string | undefined> {
  const name = call.args.wallet
  const family = payingFamily(call)
  const lane = isAgentWalletPerpsTool(call.tool) ? "perps" : "evm"
  if (typeof name !== "string" || family === "solana") return undefined
  if (HOOD.test(name)) return `${lane} ${name.toLowerCase()}`
  try {
    const matches = (await listTradingWallets(ctx, await tradingKey(ctx))).rows.filter((row) => matchesName(row, name))
    const row = matches.length === 1 ? matches[0] : undefined
    if (row) return row.chain === "evm" ? `${lane} ${row.address.toLowerCase()}` : undefined
  } catch {}
  return family === "evm" ? `${lane} name ${name}` : undefined
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * 1.1: the build/submit swap job under an id, read as `candle bridge status <id> --json`
 * reads it, with this CLI's key and this machine's bridge record. Not queued behind the runner: a
 * read sends nothing, and it must answer while a swap is still running. An id `candle swap` refuses
 * cannot name a swap it sent, so that is answered as no job without a read.
 */
export function agentWalletSwapJobReader(ctx: CommandContext, execute: Command = swapStatus): AgentWalletSwapJobReader {
  return async (id) => {
    if (!validClientId(id))
      return {
        exitCode: 1,
        output: JSON.stringify({
          ok: false,
          code: "JOB_NOT_FOUND",
          message: "candle_swap refuses this id, so no swap it sent is recorded under it.",
        }),
      }
    const stdout: string[] = []
    const quiet: CommandContext = { ...ctx, json: true, deps: quietDeps(ctx.deps, stdout) }
    try {
      return { exitCode: await execute([id, "--kind", "swap"], quiet), output: stdout.join("") }
    } catch (error) {
      return {
        exitCode: 1,
        output: JSON.stringify({ ok: false, code: "AGENT_WALLET_FAILED", message: messageOf(error) }),
      }
    }
  }
}

/** The command's last JSON line, naming the id under its field when the command's own answer does not. */
function namingId(output: string, naming: { field: string; id: string } | undefined): string | undefined {
  const lines = output.trimEnd().split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let answer: unknown
    try {
      answer = JSON.parse(lines[index] ?? "")
    } catch {
      continue
    }
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) continue
    if (naming && !(naming.field in answer)) lines[index] = JSON.stringify({ ...answer, [naming.field]: naming.id })
    return `${lines.join("\n")}\n`
  }
  return undefined
}

const SETUP_IN_A_TERMINAL =
  "candle mcp does not run setup, deposits, withdrawals or transfers: they are the owner's, in a terminal."

/**
 * A wallet's name as one word of a command to paste into a terminal: a label may hold a space or a
 * shell character, so anything but a plain word is single-quoted.
 */
function shellWord(value: string): string {
  return /^[A-Za-z0-9._@%+=:,/-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}

/**
 * A perps write refused because the wallet is not set up on Hyperliquid, answered with the command
 * that sets it up, for this wallet. The command's own answer names no command (the API's hint is
 * not carried), and an agent here cannot run one: the owner does, in a terminal.
 */
function withSetupStep(output: string, wallet: unknown): string {
  const lines = output.trimEnd().split("\n")
  const last = lines.at(-1) ?? ""
  let answer: Record<string, unknown>
  try {
    answer = JSON.parse(last)
  } catch {
    return output
  }
  const name = typeof wallet === "string" ? shellWord(safeText(wallet)) : "<wallet>"
  const setup = `candle perps setup --wallet ${name}`
  const step: Record<string, string> = {
    PERPS_SETUP_REQUIRED: `Run ${setup} in a terminal, then try again. ${SETUP_IN_A_TERMINAL}`,
    PERPS_ACCOUNT_MODE: `After switching the account on Hyperliquid, run ${setup} in a terminal, then try again. ${SETUP_IN_A_TERMINAL}`,
    PERPS_DEPOSIT_REQUIRED: `Deposit first with candle perps deposit <amount> <SOL|USDC|ETH|USDG> --to ${name}, then run ${setup}, both in a terminal, then try again. ${SETUP_IN_A_TERMINAL}`,
  }
  const next = typeof answer.code === "string" ? step[answer.code] : undefined
  if (!next) return output
  lines[lines.length - 1] = JSON.stringify({ ...answer, suggestion: next })
  return `${lines.join("\n")}\n`
}

/** A call that never ran: cancelled, or its client gone, before it left its wait. */
function neverRan(field: string | undefined, id: unknown): AgentWalletOutcome {
  return {
    exitCode: CANCELLED_EXIT,
    output: JSON.stringify({
      ok: false,
      code: "CANCELLED",
      message: `Cancelled before it started: nothing was built, signed or sent. ${field ? `A retry with the same ${field} runs it.` : "Sending it again runs it."}`,
      ...(field && typeof id === "string" ? { [field]: id } : {}),
    }),
  }
}

async function runOne(
  ctx: CommandContext,
  call: AgentWalletCall,
  execute: AgentWalletExecute,
  lanes: Lanes,
): Promise<AgentWalletOutcome> {
  const naming = ID[call.tool]
  const field = naming?.field
  const waitEnds = [call.signal, call.hungUp]
  if (waitEnds.some((signal) => signal.aborted)) return neverRan(field, field ? call.args[field] : undefined)
  const stdout: string[] = []
  const quiet: CommandContext = { ...ctx, json: true, deps: quietDeps(ctx.deps, stdout) }
  let argv: string[]
  let memoryFiles: ReadonlyMap<string, string> | undefined
  try {
    argv = await argvFor(call, quiet)
    memoryFiles = memoryFilesFor(call)
  } catch (error) {
    const refused = error instanceof Unsupported
    const code = refused ? "USAGE" : "AGENT_WALLET_FAILED"
    return { exitCode: refused ? 2 : 1, output: JSON.stringify({ ok: false, code, message: messageOf(error) }) }
  }
  const id = naming ? (argv[argv.indexOf(naming.flag) + 1] as string) : undefined
  const wallet = await walletLane(call, quiet)
  const release = await lanes.enter([...(id ? [`id ${id}`] : []), ...(wallet ? [wallet] : [])], waitEnds)
  if (!release) return neverRan(field, id)
  // Checked in the same step that starts the call and writes its "started": a cancellation that
  // arrived while its turn came round still wins, and one that arrives after finds it started.
  if (waitEnds.some((signal) => signal.aborted)) {
    release()
    return neverRan(field, id)
  }
  const lost = (message: string) => ({
    exitCode: 1,
    output: JSON.stringify({
      ok: false,
      code: "AGENT_WALLET_FAILED",
      message:
        field && id
          ? isAgentWalletPerpsTool(call.tool)
            ? `${message} Read the wallet's perps orders and positions before trying again, and retry only with the same ${field} ${id}: it returns the order it names and never places a second.`
            : `${message} Read operation ${id} before trying again; a retry with the same ${field} never sends twice.`
          : `${message} Read the wallet's perps orders and positions before acting again.`,
      ...(field && id ? { [field]: id } : {}),
    }),
  })
  let exitCode: number
  try {
    await call.started()
    const deps = memoryFiles ? { ...quiet.deps, memoryFiles } : quiet.deps
    exitCode = await execute(call.tool, [...argv, "--yes"], { ...quiet, deps, signGate: new SignGate(call.signal) })
  } catch (error) {
    return lost(messageOf(error))
  } finally {
    release()
  }
  const output = namingId(stdout.join(""), field && id ? { field, id } : undefined)
  if (output === undefined) return lost("The command printed no answer.")
  return { exitCode, output: isAgentWalletPerpsTool(call.tool) ? withSetupStep(output, call.args.wallet) : output }
}
