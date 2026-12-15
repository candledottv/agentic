/**
 * `candle runners <top|wallet|recall|rerank>`: hacc's runner scores (Pro and Max, Solana). Who is
 * early to launches that ran, one wallet's daily rank, how many low-start runners hacc flagged in
 * time, and what following each ranked list paid, read with this profile's production agent key.
 * Read-only GETs to Candle Data.
 */
import {
  HACC_RUNNER_MAX_DAYS,
  HACC_RUNNER_RECALL_SETS,
  HACC_RUNNER_TOP_LIMIT_MAX,
  isHaccRunnerRecallSet,
} from "../../../sdk/src/hacc"
import { MEASURE } from "../../../sdk/src/signal-records"
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeTable } from "../human-output"
import { notice } from "../presentation"
import { writeUsageFailure } from "../render"
import { haccCell, haccObject, handleHaccFailure, resolveHaccClient } from "./hacc-support"

const WINDOW = `[--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] (at most ${HACC_RUNNER_MAX_DAYS} days)`

/** Beside every printed rank: what a rank is, where its current numbers are, and the fixed line. */
function rankNote(ctx: CommandContext): void {
  notice(
    ctx.deps,
    "stdout",
    "note",
    "A rank is a stored measurement, not a measured edge on the newest data. `candle runners rerank` reads how each ranked list did the following week.",
  )
  ctx.deps.stdout.write(`${MEASURE}\n`)
}
const TOP_USAGE = `Usage: candle runners top [--as-of <YYYY-MM-DD>] [--limit 1-${HACC_RUNNER_TOP_LIMIT_MAX}]`
const WALLET_USAGE = `Usage: candle runners wallet <address> ${WINDOW}`
const RECALL_USAGE = `Usage: candle runners recall [--set ${HACC_RUNNER_RECALL_SETS.join("|")}] ${WINDOW}`
const RERANK_USAGE = `Usage: candle runners rerank [--list <name>] ${WINDOW}`

type Row = Record<string, unknown>

function usage(ctx: CommandContext, message: string): number {
  writeUsageFailure(ctx.deps, message, ctx.json)
  return 2
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(haccObject) : []
}

function fixed(value: unknown, digits = 2): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(digits) : "-"
}

function share(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "-"
}

function count(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "-"
}

function window(values: Record<string, string | undefined>): { from?: string; to?: string } {
  return {
    ...(values["--from"] !== undefined ? { from: values["--from"] } : {}),
    ...(values["--to"] !== undefined ? { to: values["--to"] } : {}),
  }
}

export async function runnersTop(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--as-of", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${TOP_USAGE}`)
  const limit = haccFlag("runners top --limit", parsed.values["--limit"])
  if (parsed.positionals.length > 0 || limit === null) return usage(ctx, TOP_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.runners.scores({
      ...(parsed.values["--as-of"] !== undefined ? { as_of: parsed.values["--as-of"] } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      return 0
    }
    const book = haccObject(body.book)
    ctx.deps.stdout.write(
      `Runner scores for ${haccCell(body.as_of)} (${haccCell(body.window_days)}-day window, basis ${haccCell(body.score_basis)}): ` +
        `${count(book.eligible)} eligible of ${count(book.wallets)} wallets.\n`,
    )
    const wallets = rows(body.wallets)
    if (wallets.length === 0) ctx.deps.stdout.write("No ranked wallets that day.\n")
    else
      writeTable(
        ctx.deps,
        "stdout",
        ["Rank", "Wallet", "Score", "Signals", "Hits 5x", "Lift 5x", "Early buys", "Early wins", "Payoff"],
        wallets.map((w) => [
          haccCell(w.rank),
          haccCell(w.wallet),
          fixed(w.score),
          count(w.n_signals),
          count(w.hits_5x),
          fixed(w.lift_5x),
          count(w.early_buys),
          count(w.early_wins),
          fixed(w.payoff_mean),
        ]),
        [{}, { id: true }, {}, { priority: 3 }, { priority: 2 }, {}, {}, {}, { priority: 1 }],
      )
    rankNote(ctx)
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function runnersWallet(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--from", "--to"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${WALLET_USAGE}`)
  const address = parsed.positionals[0]
  if (address === undefined || parsed.positionals.length > 1) return usage(ctx, WALLET_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.runners.wallet(address, window(parsed.values))
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      return 0
    }
    const days = rows(body.days)
    ctx.deps.stdout.write(
      `${haccCell(body.wallet)}: ${days.length} scored days, ${haccCell(body.from)} to ${haccCell(body.to)}.\n`,
    )
    if (days.length > 0)
      writeTable(
        ctx.deps,
        "stdout",
        ["Day", "Rank", "Eligible", "Score", "Signals", "Hits 5x", "Lift 5x", "Early buys", "Early wins"],
        days.map((d) => [
          haccCell(d.as_of),
          haccCell(d.rank),
          d.eligible === true ? "yes" : "no",
          fixed(d.score),
          count(d.n_signals),
          count(d.hits_5x),
          fixed(d.lift_5x),
          count(d.early_buys),
          count(d.early_wins),
        ]),
        [{}, {}, { priority: 2 }, {}, { priority: 3 }, { priority: 1 }, {}, {}, {}],
      )
    rankNote(ctx)
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function runnersRecall(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--set", "--from", "--to"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${RECALL_USAGE}`)
  const set = parsed.values["--set"]
  if (parsed.positionals.length > 0 || (set !== undefined && !isHaccRunnerRecallSet(set)))
    return usage(ctx, RECALL_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.runners.recall({ ...window(parsed.values), ...(set !== undefined ? { set } : {}) })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      return 0
    }
    ctx.deps.stdout.write(`Low-start runners flagged in time, ${haccCell(body.from)} to ${haccCell(body.to)}:\n`)
    const sets = Object.entries(haccObject(body.sets))
    if (sets.length === 0) ctx.deps.stdout.write("No runners in that window.\n")
    else
      writeTable(
        ctx.deps,
        "stdout",
        ["Set", "Days", "Runners", "By 60 s", "By 5 min", "By 1 h", "3x ahead", "3 wallets by 5 min"],
        sets.map(([name, raw]) => {
          const s = haccObject(raw)
          return [
            name,
            count(s.days),
            count(s.runners),
            share(s.share_flagged_60s),
            share(s.share_flagged_5m),
            share(s.share_flagged_1h),
            share(s.share_flagged_3x_ahead),
            share(s.share_three_wallets_5m),
          ]
        }),
        [{}, { priority: 2 }, {}, {}, {}, {}, { priority: 3 }, { priority: 1 }],
      )
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function runnersRerank(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--list", "--from", "--to"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${RERANK_USAGE}`)
  if (parsed.positionals.length > 0) return usage(ctx, RERANK_USAGE)
  const list = parsed.values["--list"]
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.runners.rerank({ ...window(parsed.values), ...(list !== undefined ? { list } : {}) })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      return 0
    }
    ctx.deps.stdout.write(`Weekly re-rank, ${haccCell(body.from)} to ${haccCell(body.to)}, pooled by list:\n`)
    const pooled = rows(body.pooled)
    if (pooled.length === 0) ctx.deps.stdout.write("No stored re-rank in that window.\n")
    else
      writeTable(
        ctx.deps,
        "stdout",
        ["List", "Weeks", "Tokens", "Lift 5x", "Lift 20x", "Payoff", "Ladder"],
        pooled.map((p) => [
          haccCell(p.list),
          count(p.as_ofs),
          count(p.tokens),
          fixed(p.lift_5x),
          fixed(p.lift_20x),
          fixed(p.payoff_mean),
          fixed(p.ladder_mean),
        ]),
        [{}, { priority: 2 }, { priority: 3 }, {}, {}, {}, { priority: 1 }],
      )
    const decision = haccObject(body.basis_decision)
    if (Object.keys(decision).length > 0)
      ctx.deps.stdout.write(
        `Score basis: ${haccCell(decision.winner)} (${decision.qualified === true ? "qualified" : "not qualified"}, ` +
          `${haccCell(decision.as_of_from)} to ${haccCell(decision.as_of_to)}, effective ${haccCell(decision.effective_from)})\n`,
      )
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}
