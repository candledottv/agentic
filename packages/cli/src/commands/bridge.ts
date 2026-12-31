/**
 * Surface roles Phase 4: `candle bridge`, moving SOL, USDC, ETH or USDG between this key's own TEE
 * wallets on Solana and Hood. It is `candle swap`'s bridge and nothing else: the same build, checks,
 * signing and ids (`bridgeSwap` in swap.ts). The pair is checked here from the words alone, before
 * any request, so another asset never reaches the API; the destination is this key's own TEE wallet
 * on the other chain, and swap.ts refuses any other before it builds.
 *
 * Phase 5: `candle swap` is gone, so what stays of it lives here. `--dry-run` checks any pair of base
 * assets, one chain or two, as `candle swap --dry-run` did. `status`, `recover` and `cancel` take any
 * Hood TEE operation by its operationId (a trade or swap `candle mcp` opened included), as `candle
 * swap status|recover|cancel` did, with the same code and checks.
 */
import { parseArgs } from "../args"
import { BRIDGE_ASSETS, type BridgeAsset } from "../bridge"
import type { CommandContext } from "../deps"
import { safeText, TradingError, TradingUsage } from "../trading"
import {
  BRIDGE_RECOVER_USAGE,
  BRIDGE_STATUS_USAGE,
  swap,
  swapCancel,
  swapRecover,
  swapStatus,
  tradingFailure,
  validClientId,
} from "./swap"

export const BRIDGE_USAGE =
  "Usage: candle bridge <from> <to> --amount <decimal> | --percent <n> [--wallet <tee>] [--to <tee>] [--wait] [--client-trade-id <id>] [--slippage-bps 50] [--rpc-url <url>] [--yes]. One side is SOL or USDC on Solana, the other ETH or USDG on Hood, between two of this key's own TEE wallets. candle bridge <base> <base> --amount <n> [--wallet <tee>] --dry-run checks any pair of SOL, USDC, CNDL, ETH or USDG, one chain or two, and sends nothing."
export { BRIDGE_RECOVER_USAGE, BRIDGE_STATUS_USAGE }
export const BRIDGE_CANCEL_USAGE = "Usage: candle bridge cancel --operation <operationId>"

const isBridgeAsset = (value: string): value is BridgeAsset => Object.hasOwn(BRIDGE_ASSETS, value)

/** Why these two words are not a bridge, or null when they are one. */
export function bridgeRefusal(from: string, to: string): TradingError | null {
  for (const word of [from, to])
    if (!isBridgeAsset(word.toUpperCase()))
      return new TradingError(
        "BRIDGE_ASSET_UNSUPPORTED",
        `candle bridge moves SOL, USDC, ETH or USDG, and ${safeText(word)} is not one of them. Nothing was built.`,
      )
  const origin = from.toUpperCase() as BridgeAsset
  const destination = to.toUpperCase() as BridgeAsset
  if (BRIDGE_ASSETS[origin].chain === BRIDGE_ASSETS[destination].chain)
    return new TradingError(
      "BRIDGE_ASSET_UNSUPPORTED",
      `${origin} and ${destination} are on one chain: a bridge goes from SOL or USDC on Solana to ETH or USDG on Hood, or back. Nothing was built.`,
    )
  return null
}

/** The base assets `--dry-run` checks a pair of, as `candle swap <base> <base> --dry-run` did. */
const DRY_RUN_BASES: ReadonlySet<string> = new Set([...Object.keys(BRIDGE_ASSETS), "CNDL"])

/**
 * Both words base assets, or why not. A token pair is candle mcp's candle_quote, so the pairs this
 * checks are the ones `candle swap --dry-run` checked in 0.14.0, and no more.
 */
function dryRunRefusal(words: readonly string[]): TradingError | null {
  const odd = words.find((word) => !DRY_RUN_BASES.has(word.toUpperCase()))
  return odd === undefined
    ? null
    : new TradingError(
        "PAIR_UNSUPPORTED",
        `candle bridge --dry-run checks a pair of SOL, USDC, CNDL, ETH or USDG, and ${safeText(odd)} is not one of them; quote a token with candle mcp's candle_quote. Nothing was built.`,
      )
}

export async function bridge(args: string[], ctx: CommandContext): Promise<number> {
  if (args.includes("--dry-run")) {
    const parsed = parseArgs(args, {
      valueFlags: ["--amount", "--percent", "--wallet", "--to", "--client-trade-id", "--slippage-bps", "--rpc-url"],
      booleanFlags: ["--yes", "--wait", "--dry-run", "--hide"],
    })
    if ("error" in parsed || parsed.positionals.length !== 2) return tradingFailure(ctx, new TradingUsage(BRIDGE_USAGE))
    const refused = dryRunRefusal(parsed.positionals)
    // A dry run builds nothing that is recorded: swap's own check of the pair and its TEE payer.
    return refused ? tradingFailure(ctx, refused) : swap(args, ctx)
  }
  const parsed = parseArgs(args, {
    valueFlags: ["--amount", "--percent", "--wallet", "--to", "--client-trade-id", "--slippage-bps", "--rpc-url"],
    booleanFlags: ["--yes", "--wait", "--dry-run"],
  })
  const id = "error" in parsed ? undefined : parsed.values["--client-trade-id"]
  if (
    "error" in parsed ||
    parsed.positionals.length !== 2 ||
    Boolean(parsed.values["--amount"]) === Boolean(parsed.values["--percent"]) ||
    (id !== undefined && !validClientId(id))
  )
    return tradingFailure(ctx, new TradingUsage(BRIDGE_USAGE))
  const refused = bridgeRefusal(parsed.positionals[0] as string, parsed.positionals[1] as string)
  if (refused) return tradingFailure(ctx, refused)
  return swap(args, ctx)
}

/**
 * `candle bridge status <client-trade-id> [--wait]` reads a build/submit swap job, a bridge's
 * included, and `--operation <operationId>` any Hood TEE operation's legs.
 */
export async function bridgeStatus(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--operation"], booleanFlags: ["--wait"] })
  if ("error" in parsed) return tradingFailure(ctx, new TradingUsage(BRIDGE_STATUS_USAGE))
  const wait = parsed.booleans.has("--wait") ? ["--wait"] : []
  const operation = parsed.values["--operation"]
  if (operation !== undefined && parsed.positionals.length === 0)
    return swapStatus(["--operation", operation, ...wait], ctx)
  if (operation !== undefined || parsed.positionals.length !== 1)
    return tradingFailure(ctx, new TradingUsage(BRIDGE_STATUS_USAGE))
  return swapStatus([parsed.positionals[0] as string, "--kind", "swap", ...wait], ctx)
}

/**
 * `candle bridge recover --operation <operationId> [--hash <0x…>]`: settles a legacy Hood leg of any
 * Hood TEE operation from a verified transaction proof (a hash is only a locator). Exit 3 while
 * recovery is still required.
 */
export const bridgeRecover = (args: string[], ctx: CommandContext): Promise<number> => swapRecover(args, ctx)

/**
 * `candle bridge cancel --operation <operationId>`: releases any Hood TEE trade, swap or bridge
 * operation this key opened and never signed a leg of. Exit 0 released or already ended, 3 when a
 * leg may have been signed (do not repeat the trade), 1 any other refusal.
 */
export const bridgeCancel = (args: string[], ctx: CommandContext): Promise<number> => swapCancel(args, ctx)
