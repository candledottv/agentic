/**
 * `candle preflight <chain> <mint> [--usd 500] [--fresh] [--json]`
 * `candle preflight --batch <file-or-csv> [--usd 500] [--fresh] [--json]`
 *
 * Single-call execution and safety preflight against hacc (`/v1/preflight/:chain/:mint` and
 * `/v1/preflight/batch`). Read-only; never signs or trades.
 */

import {
  HACC_BATCH_MAX,
  HACC_CHAINS,
  type HaccChain,
  type HaccPreflightBatchItem,
  isHaccChain,
} from "../../../sdk/src/hacc"
import { parseArgs, refuseUnexpandedTilde } from "../args"
import type { CommandContext } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeFields, writeTable } from "../human-output"
import { writeUsageFailure } from "../render"
import { haccCell, haccObject, handleHaccFailure, PAY_USAGE, payFlag, resolveHaccClient } from "./hacc-support"

const USAGE =
  `Usage: candle preflight <${HACC_CHAINS.join("|")}> <mint> [--usd <n>] [--fresh] [--pay x402]\n` +
  "       candle preflight --batch <file-or-csv> [--usd <n>] [--fresh] [--pay x402]"

function parseBatchItemToken(raw: string): HaccPreflightBatchItem | null {
  const token = raw.trim()
  if (!token) return null
  // Supports "solana:Mint", "solana,Mint", or "solana,Mint,500".
  const parts = token.includes(":") && !token.includes(",") ? token.split(":") : token.split(",")
  const chain = parts[0]?.trim()
  const mint = parts[1]?.trim()
  const usdRaw = parts[2]?.trim()
  if (!isHaccChain(chain) || !mint) return null
  if (usdRaw !== undefined && usdRaw.length > 0) {
    const usd = Number(usdRaw)
    if (!Number.isFinite(usd) || usd <= 0) return null
    return { chain, mint, usd }
  }
  return { chain, mint }
}

function parseBatchText(content: string): HaccPreflightBatchItem[] | null {
  const trimmed = content.trim()
  if (!trimmed) return []
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!Array.isArray(parsed)) return null
      const items: HaccPreflightBatchItem[] = []
      for (const entry of parsed) {
        const obj = haccObject(entry)
        if (!isHaccChain(obj.chain) || typeof obj.mint !== "string" || !obj.mint.trim()) return null
        const usd = obj.usd !== undefined ? Number(obj.usd) : undefined
        if (usd !== undefined && (!Number.isFinite(usd) || usd <= 0)) return null
        items.push({ chain: obj.chain, mint: obj.mint.trim(), ...(usd !== undefined ? { usd } : {}) })
      }
      return items
    } catch {
      return null
    }
  }
  const items: HaccPreflightBatchItem[] = []
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean || clean.startsWith("#")) continue
    if (/^chain\s*,\s*mint\b/i.test(clean)) continue
    const item = parseBatchItemToken(clean)
    if (!item) return null
    items.push(item)
  }
  return items
}

async function resolveBatchItems(raw: string, ctx: CommandContext): Promise<HaccPreflightBatchItem[] | null> {
  // Inline CSV of chain:mint pairs (e.g. "solana:MintA,hood:0x123").
  const inlineParts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
  if (inlineParts.length > 0 && inlineParts.every((p) => /^(?:solana|hood):.+/.test(p))) {
    const items: HaccPreflightBatchItem[] = []
    for (const part of inlineParts) {
      const item = parseBatchItemToken(part)
      if (!item) return null
      items.push(item)
    }
    return items
  }
  const tilde = refuseUnexpandedTilde("--batch", raw)
  if (tilde) {
    writeUsageFailure(ctx.deps, tilde, ctx.json)
    return null
  }
  try {
    const content = await ctx.deps.readFile(raw)
    return parseBatchText(content)
  } catch {
    return null
  }
}

function renderSinglePreflight(
  ctx: CommandContext,
  body: Record<string, unknown>,
  chain: HaccChain,
  mint: string,
): void {
  const quote = haccObject(body.quote)
  const fees = haccObject(body.trade_fee ?? body.fees)
  const forensics = haccObject(body.forensics)
  const holders = haccObject(body.holder_quality)
  const unknown = Array.isArray(body.unknown) ? body.unknown.map(String).join(", ") : "-"
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Chain", haccCell(body.chain ?? chain)],
      ["Mint", haccCell(body.mint ?? mint)],
      ["Price USD", haccCell(body.price_usd ?? quote.price_usd)],
      ["Clip USD", haccCell(body.usd ?? quote.usd)],
      ["Round-trip impact %", haccCell(quote.round_trip_impact_pct ?? body.round_trip_impact_pct)],
      ["Sellable", haccCell(quote.sellable ?? body.sellable)],
      ["Trade fee (buy/sell bps)", `${haccCell(fees.buy_bps)}/${haccCell(fees.sell_bps)}`],
      ["Dev sold %", haccCell(forensics.dev_sold_pct)],
      ["Holder quality", haccCell(holders.band ?? holders.calibration_status)],
      ["Freshness ms", haccCell(body.freshness_ms)],
      ["Unknown", unknown || "-"],
    ],
    "hacc preflight",
  )
}

export async function preflight(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--usd", "--batch", "--pay"],
    booleanFlags: ["--fresh"],
  })
  if ("error" in parsed) {
    writeUsageFailure(ctx.deps, `${parsed.error}\n${USAGE}`, ctx.json)
    return 2
  }
  const usd = haccFlag("preflight --usd", parsed.values["--usd"])
  if (usd === null) {
    writeUsageFailure(ctx.deps, `--usd must be a positive number.\n${USAGE}`, ctx.json)
    return 2
  }
  const pay = payFlag(parsed.values["--pay"])
  if (!pay) {
    writeUsageFailure(ctx.deps, `${PAY_USAGE}\n${USAGE}`, ctx.json)
    return 2
  }
  const fresh = parsed.booleans.has("--fresh")
  const batchArg = parsed.values["--batch"]

  if (batchArg !== undefined) {
    if (parsed.positionals.length > 0) {
      writeUsageFailure(ctx.deps, `Do not pass positional <chain> <mint> with --batch.\n${USAGE}`, ctx.json)
      return 2
    }
    const items = await resolveBatchItems(batchArg, ctx)
    if (!items) {
      writeUsageFailure(
        ctx.deps,
        `--batch must be inline chain:mint CSV or a readable JSON/CSV file of 1-${HACC_BATCH_MAX} items.\n${USAGE}`,
        ctx.json,
      )
      return 2
    }
    if (items.length === 0 || items.length > HACC_BATCH_MAX) {
      writeUsageFailure(
        ctx.deps,
        `--batch requires 1 to ${HACC_BATCH_MAX} items (got ${items.length}).\n${USAGE}`,
        ctx.json,
      )
      return 2
    }
    const hacc = await resolveHaccClient(ctx, pay)
    if (!hacc) return 1
    try {
      const body = await hacc.preflight.batch(items, { ...(usd !== undefined ? { usd } : {}), fresh })
      if (ctx.json) {
        ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      } else {
        const results = Array.isArray(body.results)
          ? body.results.map(haccObject)
          : Array.isArray(body.items)
            ? body.items.map(haccObject)
            : []
        if (results.length === 0) {
          ctx.deps.stdout.write("No preflight results returned.\n")
        } else {
          writeTable(
            ctx.deps,
            "stdout",
            ["Chain", "Mint", "Price USD", "Round-trip %", "Sellable", "Freshness ms"],
            results.map((r) => {
              const q = haccObject(r.quote)
              return [
                haccCell(r.chain),
                haccCell(r.mint),
                haccCell(r.price_usd ?? q.price_usd),
                haccCell(q.round_trip_impact_pct ?? r.round_trip_impact_pct),
                haccCell(q.sellable ?? r.sellable),
                haccCell(r.freshness_ms),
              ]
            }),
            [{}, { id: true }, {}, {}, {}, {}],
          )
        }
      }
      return 0
    } catch (err) {
      return handleHaccFailure(ctx, err)
    }
  }

  const [chain, mint] = parsed.positionals
  if (parsed.positionals.length !== 2 || !isHaccChain(chain) || !mint?.trim()) {
    writeUsageFailure(ctx.deps, USAGE, ctx.json)
    return 2
  }
  const hacc = await resolveHaccClient(ctx, pay)
  if (!hacc) return 1
  try {
    const body = await hacc.preflight.get(chain, mint.trim(), { ...(usd !== undefined ? { usd } : {}), fresh })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else renderSinglePreflight(ctx, body, chain, mint.trim())
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}
