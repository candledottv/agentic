/**
 * `candle pit`: hacc's point-in-time wallet data. `attributes` is the catalogue a slice predicate is
 * written against; `wallet` is one wallet's attributes and quantile slices as hacc knew them at a
 * past moment. `--json` prints the route's body unchanged.
 */
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { HACC_CHAINS, type HaccRecord, isHaccChain } from "../hacc"
import { writeFields, writeHeading, writeTable } from "../human-output"
import { writeUsageFailure } from "../render"
import { haccCell, haccObject, handleHaccFailure, resolveHaccClient } from "./hacc-support"

export const PIT_USAGE = {
  attributes: "Usage: candle pit attributes",
  wallet: `Usage: candle pit wallet <address> [--chain ${HACC_CHAINS.join("|")}] [--at <iso date or date-time>]`,
} as const

function usage(ctx: CommandContext, message: string): number {
  writeUsageFailure(ctx.deps, message, ctx.json)
  return 2
}

function historyFields(history: HaccRecord): Array<[string, string]> {
  const snapshots = haccObject(history.snapshots)
  return [
    ["Daily cuts", `${haccCell(snapshots.first_cut)} to ${haccCell(snapshots.last_cut)}`],
    ["Rebuilt cuts", haccCell(snapshots.rebuilt_cuts)],
    ["Watch level from", haccCell(history.watch_level_history_from)],
    ["Group history from", haccCell(history.group_history_from)],
  ]
}

export async function pitAttributes(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${PIT_USAGE.attributes}`)
  if (parsed.positionals.length) return usage(ctx, PIT_USAGE.attributes)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.pit.attributes()
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    return 0
  }
  const attributes = Array.isArray(body.attributes) ? body.attributes.map(haccObject) : []
  writeTable(
    ctx.deps,
    "stdout",
    ["Name", "Type", "Unit", "Window", "Resolution", "Quantile", "Description"],
    attributes.map((a) => [
      haccCell(a.name),
      haccCell(a.type),
      haccCell(a.unit),
      a.window_days == null ? "-" : `${haccCell(a.window_days)}d`,
      haccCell(a.resolution),
      haccCell(a.quantile),
      haccCell(a.description),
    ]),
    Array.from({ length: 7 }, () => ({})),
  )
  const slices = haccObject(body.slices)
  writeHeading(ctx.deps, "stdout", "Quantile slices")
  writeFields(ctx.deps, "stdout", [
    ["Attributes", Array.isArray(slices.attributes) ? slices.attributes.map(haccCell).join(", ") : "-"],
    ["Quantiles", Array.isArray(slices.quantiles) ? slices.quantiles.map(haccCell).join(", ") : "-"],
    ["Min population", haccCell(slices.min_population)],
  ])
  writeHeading(ctx.deps, "stdout", "History")
  writeFields(ctx.deps, "stdout", historyFields(haccObject(body.history)))
  return 0
}

export async function pitWallet(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain", "--at"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${PIT_USAGE.wallet}`)
  const [address] = parsed.positionals
  const chain = parsed.values["--chain"]
  const at = parsed.values["--at"]
  if (parsed.positionals.length !== 1 || !address?.trim() || (chain !== undefined && !isHaccChain(chain)))
    return usage(ctx, PIT_USAGE.wallet)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.pit.wallet(address, {
      ...(chain !== undefined ? { chain } : {}),
      ...(at !== undefined ? { at } : {}),
    })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    return 0
  }
  const snapshot = haccObject(body.snapshot)
  const slices = Array.isArray(body.slices) ? body.slices.map(haccCell) : []
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Address", haccCell(body.address)],
      ["Chain", haccCell(body.chain)],
      ["Wallet id", haccCell(body.wallet_id)],
      ["As of", haccCell(body.as_of)],
      [
        "Daily cut",
        body.snapshot == null
          ? "none at or before this moment"
          : `${haccCell(snapshot.as_of)} (${haccCell(snapshot.basis)})`,
      ],
      ["Slices", slices.length ? slices.join(", ") : "none"],
    ],
    "Wallet as of a moment",
  )
  const attributes = haccObject(body.attributes)
  writeHeading(ctx.deps, "stdout", "Attributes")
  writeFields(
    ctx.deps,
    "stdout",
    Object.entries(attributes).map(([name, value]) => [name, haccCell(value)] as [string, string]),
  )
  return 0
}
