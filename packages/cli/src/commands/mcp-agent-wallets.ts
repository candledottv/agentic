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
 */
import { randomUUID } from "node:crypto"
import type {
  AgentWalletCall,
  AgentWalletOutcome,
  AgentWalletRunner,
  AgentWalletSwapJobReader,
  AgentWalletTool,
} from "../../../mcp/src/agent-wallets"
import { paperIsOff } from "../../../mcp/src/paper-retired"
import type { CommandContext, Deps } from "../deps"
import { LAUNCH_DEFINITION } from "../launch-definition"
import { launchFlagFields } from "../launch-options"
import { baseAsset, decimalAmount, tradingSolanaClient } from "../trading"
import { launch } from "./launch"
import { lpAdd, lpClaim, lpRemove } from "./lp"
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
  candle_swap: ["wallet", "toWallet", "from", "to", "amount", "amountRaw", "maxSlippageBps", "clientSwapId", "hide"],
  candle_lp_add: ["wallet", "pool", "token", "amountRaw", "position", "slippageBps", "clientTradeId"],
  candle_lp_remove: ["wallet", "position", "percent", "slippageBps", "clientTradeId"],
  candle_lp_claim: ["wallet", "position", "clientTradeId"],
}

/** The argument each tool takes its operation id in, which every answer names. */
const ID_ARGUMENT: Record<AgentWalletTool, string> = {
  candle_trade: "clientTradeId",
  candle_swap: "clientSwapId",
  candle_launch_token: "clientLaunchId",
  candle_lp_add: "clientTradeId",
  candle_lp_remove: "clientTradeId",
  candle_lp_claim: "clientTradeId",
}
const ID_FLAG = "--client-trade-id"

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

function refuseUnaccepted(tool: FlagTool, args: Args, command: string): void {
  if (tool === "candle_lp_claim" && args.slippageBps !== undefined)
    throw new Unsupported(
      "slippageBps does not apply to a fee claim from an agent wallet: candle lp claim trades nothing. Omit it.",
    )
  if (tool === "candle_trade" && args.paper !== undefined && !paperIsOff(args.paper))
    throw new Unsupported("paper is retired: an agent wallet trade is always real. Omit paper.")
  const unknown = Object.keys(args).filter((key) => args[key] !== undefined && !ACCEPTED[tool].includes(key))
  if (unknown.length > 0)
    throw new Unsupported(`${unknown.join(", ")} cannot be sent from an agent wallet here; use ${command}.`)
}

function tradeArgv(args: Args): string[] {
  refuseUnaccepted("candle_trade", args, "candle swap")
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
  refuseUnaccepted("candle_swap", args, "candle swap")
  const from = text("from", args.from)
  const to = text("to", args.to)
  if ((args.amount === undefined) === (args.amountRaw === undefined))
    throw new Unsupported("Pass exactly one of amount or amountRaw.")
  const decimals = QUOTE_DECIMALS[from.toLowerCase()]
  if (decimals === undefined) throw new Unsupported(`${from} is not a base asset.`)
  const amount = args.amount !== undefined ? text("amount", args.amount) : rawText("amountRaw", args.amountRaw)
  return [
    from,
    to,
    "--amount",
    args.amount !== undefined ? amount : decimalAmount(amount, decimals),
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

function launchArgv(args: Args): string[] {
  if (args.check === true)
    throw new Unsupported(
      "check answers for the embedded wallet. From an agent wallet, pass dryRun: true with the same wallet: it validates the launch and spends nothing.",
    )
  if (args.imageChecked === true || args.bannerChecked === true)
    throw new Unsupported(
      "A dry run from an agent wallet takes imageUrl and bannerUrl. A local image is checked by the embedded wallet's dry run (omit wallet) or by candle launch --image --dry-run.",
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
    if (field.type === "file")
      throw new Unsupported(`${key} from an agent wallet: run candle launch ${field.cli.flag} <file> instead.`)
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
  if (unknown.length > 0)
    throw new Unsupported(`${unknown.join(", ")} cannot be sent from an agent wallet here; use candle launch.`)
  if (!argv.includes(ID_FLAG)) argv.push(ID_FLAG, `launch-${randomUUID()}`)
  return argv
}

async function lpArgv(tool: FlagTool, args: Args, ctx: CommandContext): Promise<string[]> {
  refuseUnaccepted(tool, args, "candle lp")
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

const COMMANDS: Record<AgentWalletTool, Command> = {
  candle_trade: swap,
  candle_swap: swap,
  candle_launch_token: launch,
  candle_lp_add: lpAdd,
  candle_lp_remove: lpRemove,
  candle_lp_claim: lpClaim,
}

/** The command line a call runs as, `--yes` not yet added; a call this runner cannot send throws. */
async function argvFor(call: AgentWalletCall, ctx: CommandContext): Promise<string[]> {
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

/** One agent-wallet call at a time: each is a money-moving command with its own operation claim. */
export function agentWalletRunner(ctx: CommandContext, execute: AgentWalletExecute = runCommand): AgentWalletRunner {
  let queue: Promise<unknown> = Promise.resolve()
  return (call) => {
    const next = queue.then(() => runOne(ctx, call, execute))
    queue = next.catch(() => undefined)
    return next
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * 1.1: the build/submit swap job under an id, read as `candle swap status <id> --kind swap --json`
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
          message: "candle swap refuses this id, so no swap it sent is recorded under it.",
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

/** The command's last JSON line, naming the id under `field` when the command's own answer does not. */
function namingId(output: string, field: string, id: string): string | undefined {
  const lines = output.trimEnd().split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let answer: unknown
    try {
      answer = JSON.parse(lines[index] ?? "")
    } catch {
      continue
    }
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) continue
    if (!(field in answer)) lines[index] = JSON.stringify({ ...answer, [field]: id })
    return `${lines.join("\n")}\n`
  }
  return undefined
}

async function runOne(
  ctx: CommandContext,
  call: AgentWalletCall,
  execute: AgentWalletExecute,
): Promise<AgentWalletOutcome> {
  const stdout: string[] = []
  const quiet: CommandContext = { ...ctx, json: true, deps: quietDeps(ctx.deps, stdout) }
  let argv: string[]
  try {
    argv = await argvFor(call, quiet)
  } catch (error) {
    const refused = error instanceof Unsupported
    const code = refused ? "USAGE" : "AGENT_WALLET_FAILED"
    return { exitCode: refused ? 2 : 1, output: JSON.stringify({ ok: false, code, message: messageOf(error) }) }
  }
  const field = ID_ARGUMENT[call.tool]
  const id = argv[argv.indexOf(ID_FLAG) + 1] as string
  const lost = (message: string) => ({
    exitCode: 1,
    output: JSON.stringify({
      ok: false,
      code: "AGENT_WALLET_FAILED",
      message: `${message} Read operation ${id} before trying again; a retry with the same ${field} never sends twice.`,
      [field]: id,
    }),
  })
  let exitCode: number
  try {
    exitCode = await execute(call.tool, [...argv, "--yes"], quiet)
  } catch (error) {
    return lost(messageOf(error))
  }
  const output = namingId(stdout.join(""), field, id)
  return output === undefined ? lost("The command printed no answer.") : { exitCode, output }
}
