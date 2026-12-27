/**
 * Surface roles Phase 4: `candle bridge`, moving SOL, USDC, ETH or USDG between this key's own TEE
 * wallets on Solana and Hood. It is `candle swap`'s bridge and nothing else: the same build, checks,
 * signing, ids, `--dry-run`, status and recovery (`bridgeSwap` in swap.ts). The pair is checked here
 * from the words alone, before any request, so another asset never reaches the API; the destination
 * is this key's own TEE wallet on the other chain, and swap.ts refuses any other before it builds.
 */
import { parseArgs } from "../args"
import { BRIDGE_ASSETS, type BridgeAsset } from "../bridge"
import type { CommandContext } from "../deps"
import { safeText, TradingError, TradingUsage } from "../trading"
import { swap, swapStatus, tradingFailure, validClientId } from "./swap"

export const BRIDGE_USAGE =
  "Usage: candle bridge <from> <to> --amount <decimal> | --percent <n> [--wallet <tee>] [--to <tee>] [--wait] [--client-trade-id <id>] [--slippage-bps 50] [--rpc-url <url>] [--dry-run] [--yes]. One side is SOL or USDC on Solana, the other ETH or USDG on Hood, between two of this key's own TEE wallets."
export const BRIDGE_STATUS_USAGE =
  "Usage: candle bridge status <client-trade-id> [--wait] | candle bridge status --operation <operationId> [--wait]"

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

export async function bridge(args: string[], ctx: CommandContext): Promise<number> {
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
 * `candle bridge status <client-trade-id> [--wait]` is `candle swap status <id> --kind swap`, and
 * `--operation <operationId>` reads a Hood-origin bridge's legs as `candle swap status` does.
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
