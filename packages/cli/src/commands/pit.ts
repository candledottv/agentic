/**
 * `candle pit`: hacc's point-in-time wallet data. `attributes` is the catalogue a slice predicate is
 * written against; `wallet` is one wallet's attributes and quantile slices as hacc knew them at a
 * past moment; `first-buyers` is the first-buyer tape those attributes count, by launch or by
 * trader. `--json` prints the route's body unchanged.
 */

import { HACC_CHAINS, type HaccRecord, isHaccChain } from "../../../sdk/src/hacc"
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeFields, writeHeading, writeTable } from "../human-output"
import { notice } from "../presentation"
import { writeUsageFailure } from "../render"
import { haccCell, haccObject, handleHaccFailure, resolveHaccClient } from "./hacc-support"

export const PIT_USAGE = {
  attributes: "Usage: candle pit attributes",
  wallet: `Usage: candle pit wallet <address> [--chain ${HACC_CHAINS.join("|")}] [--at <iso date or date-time>]`,
  "first-buyers": `Usage: candle pit first-buyers (--mint <mint> | --trader <address>) [--chain ${HACC_CHAINS.join("|")}] [--at <iso>] [--since <iso>] [--limit <n>] [--cursor <c>]`,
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

const usdCell = (value: unknown) => (typeof value === "number" ? value.toFixed(2) : "-")

const timeCell = (value: unknown) =>
  typeof value === "string" ? haccCell(value.replace("T", " ").replace(/\.\d+Z$/, "Z")) : "-"

/** hacc follows a launch's peak from its create only for launches from here on (wallet-track #1780). */
const PEAKS_TRACKED_FROM = Date.parse("2026-12-08T01:33:00.000Z")

const untracked = (entry: HaccRecord) =>
  typeof entry.launched_at === "string" && Date.parse(entry.launched_at) < PEAKS_TRACKED_FROM

/** A launch's 24-hour peak multiple: pending until it settles, untracked for a launch hacc did not follow. */
function peakCell(entry: HaccRecord): string {
  if (untracked(entry)) return "untracked"
  if (entry.peak_settled !== true) return "pending"
  return typeof entry.peak_multiple_24h === "number" ? `${Number(entry.peak_multiple_24h.toPrecision(4))}x` : "-"
}

export async function pitFirstBuyers(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--mint", "--trader", "--chain", "--at", "--since", "--limit", "--cursor"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${PIT_USAGE["first-buyers"]}`)
  const v = parsed.values
  const mint = v["--mint"]
  const trader = v["--trader"]
  const chain = v["--chain"]
  const limit = haccFlag("pit first-buyers --limit", v["--limit"])
  if (
    parsed.positionals.length ||
    (mint === undefined) === (trader === undefined) ||
    (mint !== undefined && (v["--since"] !== undefined || v["--cursor"] !== undefined)) ||
    (chain !== undefined && !isHaccChain(chain)) ||
    limit === null
  )
    return usage(ctx, PIT_USAGE["first-buyers"])
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.pit.firstBuyers({
      ...(mint !== undefined ? { mint } : { wallet: trader }),
      ...(chain !== undefined ? { chain } : {}),
      ...(v["--at"] !== undefined ? { at: v["--at"] } : {}),
      ...(v["--since"] !== undefined ? { since: v["--since"] } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(v["--cursor"] !== undefined ? { cursor: v["--cursor"] } : {}),
    })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    return 0
  }
  const entries = Array.isArray(body.entries) ? body.entries.map(haccObject) : []
  const tape = haccObject(body.tape)
  const byLaunch = mint !== undefined
  const first = entries[0] ?? {}
  const scope: Array<[string, string]> = byLaunch
    ? [
        ["Mint", haccCell(body.mint)],
        ["Launched", timeCell(first.launched_at)],
        ["Coverage", haccCell(first.coverage)],
      ]
    : [
        ["Trader", haccCell(body.wallet)],
        ["Since", timeCell(body.since)],
      ]
  writeFields(ctx.deps, "stdout", [
    ["Chain", haccCell(body.chain)],
    ...scope,
    ["As of", timeCell(body.as_of)],
    ["Entries", String(entries.length)],
    ["Tape", `from ${timeCell(tape.from)}, kept ${haccCell(tape.retention_days)} days`],
  ])
  if (entries.length) {
    ctx.deps.stdout.write("\n")
    writeTable(
      ctx.deps,
      "stdout",
      byLaunch
        ? ["Rank", "Wallet", "Entry s", "Bought", "USD", "Deployer", "2x at", "5x at", "Peak 24h"]
        : ["Bought", "Mint", "Rank", "Entry s", "USD", "2x at", "5x at", "Peak 24h"],
      entries.map((e) => {
        const tail = [timeCell(e.reached_2x_at), timeCell(e.reached_5x_at), peakCell(e)]
        return byLaunch
          ? [
              haccCell(e.rank),
              haccCell(e.wallet),
              haccCell(e.entry_s),
              timeCell(e.bought_at),
              usdCell(e.quote_usd),
              haccCell(e.deployer),
              ...tail,
            ]
          : [
              timeCell(e.bought_at),
              haccCell(e.mint),
              haccCell(e.rank),
              haccCell(e.entry_s),
              usdCell(e.quote_usd),
              ...tail,
            ]
      }),
      byLaunch
        ? [
            {},
            { id: true },
            { priority: 3 },
            { priority: 2 },
            { priority: 4 },
            { priority: 1 },
            { priority: 5 },
            { priority: 5 },
            {},
          ]
        : [{}, { id: true }, { priority: 3 }, { priority: 2 }, { priority: 1 }, { priority: 4 }, { priority: 4 }, {}],
    )
  }
  if (typeof body.next_cursor === "string")
    ctx.deps.stdout.write(`\nNext page: --cursor ${haccCell(body.next_cursor)}\n`)
  if (entries.some(untracked))
    notice(
      ctx.deps,
      "stdout",
      "note",
      "An untracked peak is a launch live before 2026-12-08 01:33 UTC, whose peak hacc did not follow from its create. Its 2x and 5x times stand.",
    )
  return 0
}
