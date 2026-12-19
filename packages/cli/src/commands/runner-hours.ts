/**
 * `candle runners hours`: Candle Data's runner hours (Pro and Max, Solana). With no hour, the hourly
 * series read by hour of day in one zone, and the latest settled hour against the same hour on prior
 * days. With hours, every token behind their counts, a page at a time. Read-only GETs to Candle Data;
 * `--json` prints its body unchanged.
 */
import {
  HACC_RUNNER_HOURS_WEEKS_DEFAULT,
  type HaccRunnerHour,
  type HaccRunnerHours,
  type HaccRunnerHourTokens,
} from "../../../sdk/src/hacc"
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeDataTable, writeTable } from "../human-output"
import { notice } from "../presentation"
import { writeLocalFailure, writeUsageFailure } from "../render"
import { haccCell, haccObject, handleHaccFailure, resolveHaccClient } from "./hacc-support"

const ZONES = { pt: { zone: "America/Los_Angeles", label: "PT" }, utc: { zone: "UTC", label: "UTC" } }
type ZoneKey = keyof typeof ZONES

const SERIES_USAGE = "candle runners hours [--weeks n] [--tz pt|utc]"
const TOKENS_USAGE = "candle runners hours <hour|latest> [<hour> ...] [--limit n] [--offset n]"
const USAGE = `Usage: ${SERIES_USAGE}\n       ${TOKENS_USAGE}\nAn hour is a UTC hour start such as 2026-12-17T20:00:00Z; latest names the newest published hour.`
const FOOTER = "Price paths before costs, not fills."
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const BASELINE_DAYS = 28
const RECENT_HOURS = 168
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function usage(ctx: CommandContext, message?: string): number {
  writeUsageFailure(ctx.deps, message ? `${message}\n${USAGE}` : USAGE, ctx.json)
  return 2
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0)
const count = (n: number) => n.toLocaleString("en-US")
const pct = (part: number, whole: number) => (whole > 0 ? `${((part / whole) * 100).toFixed(2)}%` : "-")
const rate = (part: number, hours: number, digits = 1) => (hours > 0 ? (part / hours).toFixed(digits) : "-")

/** A moment's wall clock in one zone: its local day (as days since 1970) and hour. */
interface Local {
  day: number
  hour: number
  month: number
  date: number
}

const clocks = new Map<string, Intl.DateTimeFormat>()

function local(ms: number, zone: ZoneKey): Local {
  const name = ZONES[zone].zone
  let clock = clocks.get(name)
  if (!clock) {
    clock = new Intl.DateTimeFormat("en-US", {
      timeZone: name,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      hourCycle: "h23",
    })
    clocks.set(name, clock)
  }
  const parts = Object.fromEntries(clock.formatToParts(ms).map((p) => [p.type, p.value]))
  const year = Number(parts.year)
  const month = Number(parts.month)
  const date = Number(parts.day)
  return { day: Date.UTC(year, month - 1, date) / DAY_MS, hour: Number(parts.hour) % 24, month, date }
}

function clockText(hour: number, zone: ZoneKey): string {
  if (zone === "utc") return `${String(hour).padStart(2, "0")}:00`
  if (hour === 0) return "midnight"
  if (hour === 12) return "noon"
  return hour < 12 ? `${hour} am` : `${hour - 12} pm`
}

const dayText = (at: Local) => `${MONTHS[at.month - 1]} ${at.date}`

/** "Dec 17, noon to 1 pm PT, settled through 3 pm": the hour and its settled time in one zone. */
function hourText(startMs: number, settledMs: number | null, zone: ZoneKey): string {
  const start = local(startMs, zone)
  const end = local(startMs + HOUR_MS, zone)
  const head = `${dayText(start)}, ${clockText(start.hour, zone)} to ${clockText(end.hour, zone)} ${ZONES[zone].label}`
  if (settledMs === null) return head
  const settled = local(settledMs, zone)
  return `${head}, settled through ${settled.day === start.day ? "" : `${dayText(settled)}, `}${clockText(settled.hour, zone)}`
}

/** "Dec 2, 3 pm PT": one moment on the hour in one zone. */
function momentText(ms: number, zone: ZoneKey): string {
  const at = local(ms, zone)
  return `${dayText(at)}, ${clockText(at.hour, zone)} ${ZONES[zone].label}`
}

interface Row {
  ms: number
  eligible: number
  held2: number
  held10: number
}

function seriesRows(body: HaccRunnerHours): Row[] {
  const hours: unknown[] = Array.isArray(body.hours) ? body.hours : []
  return hours.flatMap((raw) => {
    const h = haccObject(raw) as Partial<HaccRunnerHour>
    const ms = typeof h.hour === "string" ? Date.parse(h.hour) : Number.NaN
    return Number.isFinite(ms)
      ? [{ ms, eligible: num(h.eligible), held2: num(h.held_2x), held10: num(h.held_10x) }]
      : []
  })
}

const sum = (rows: readonly Row[], pick: (r: Row) => number) => rows.reduce((total, r) => total + pick(r), 0)

/**
 * The latest settled hour against the same local hour on the 28 days before it, and against the 168
 * hours before it, each pooled over the hours Candle Data published: a missing hour is uncovered,
 * never a zero.
 */
/**
 * The newest hour against the same local hour on the prior days and against the prior 7 days. A
 * baseline counts only the hours inside the window read, so a short window names fewer days rather
 * than calling the rest uncovered.
 */
function latestHourLine(rows: readonly Row[], settledThrough: string | null, weeks: number, zone: ZoneKey): string {
  const latest = rows.at(-1)
  if (!latest) return "Candle Data has published no runner hour yet."
  const settled = settledThrough === null ? null : Date.parse(settledThrough)
  const at = local(latest.ms, zone)
  const parts = [
    `${hourText(latest.ms, Number.isFinite(settled) ? settled : null, zone)}.`,
    `${count(latest.held2)} of ${count(latest.eligible)} held 2x${latest.eligible > 0 ? ` (${pct(latest.held2, latest.eligible)})` : ""}.`,
  ]
  const sameHour = (ms: number) => {
    const l = local(ms, zone)
    return l.hour === at.hour && l.day >= at.day - BASELINE_DAYS && l.day < at.day
  }
  const windowStart = latest.ms - (weeks * RECENT_HOURS - 1) * HOUR_MS
  const sameDays = new Set<number>()
  for (let ms = windowStart; ms < latest.ms; ms += HOUR_MS) if (sameHour(ms)) sameDays.add(local(ms, zone).day)
  const baseline = sameDays.size
  const same = rows.filter((r) => r.ms < latest.ms && sameHour(r.ms))
  const days = new Set(same.map((r) => local(r.ms, zone).day)).size
  parts.push(
    same.length === 0
      ? `Same hour, prior ${baseline} days: no hour covered.`
      : `Same hour, prior ${baseline} days: ${rate(
          sum(same, (r) => r.held2),
          same.length,
        )} runners, ` +
          `${pct(
            sum(same, (r) => r.held2),
            sum(same, (r) => r.eligible),
          )}${days < baseline ? ` (${days} of ${baseline} days covered)` : ""}.`,
  )
  const prior = Math.min(RECENT_HOURS, Math.round((latest.ms - windowStart) / HOUR_MS))
  const label = prior === RECENT_HOURS ? "Prior 7 days" : `Prior ${prior} hours`
  const recent = rows.filter((r) => r.ms < latest.ms && r.ms >= latest.ms - prior * HOUR_MS)
  parts.push(
    recent.length === 0
      ? `${label}: no hour covered.`
      : `${label}: ${pct(
          sum(recent, (r) => r.held2),
          sum(recent, (r) => r.eligible),
        )} (${recent.length} of ${prior} hours).`,
  )
  return parts.join(" ")
}

/** The 24 hours of the day in one zone: hours covered of those elapsed in the window, and the pooled rates. */
function hourOfDayRows(rows: readonly Row[], weeks: number, zone: ZoneKey): string[][] {
  const newest = rows.at(-1)?.ms
  const elapsed = Array<number>(24).fill(0)
  if (newest !== undefined)
    for (let ms = newest - (weeks * RECENT_HOURS - 1) * HOUR_MS; ms <= newest; ms += HOUR_MS)
      elapsed[local(ms, zone).hour] = (elapsed[local(ms, zone).hour] ?? 0) + 1
  const buckets: Row[][] = Array.from({ length: 24 }, () => [])
  for (const r of rows) buckets[local(r.ms, zone).hour]?.push(r)
  return buckets.map((bucket, hour) => {
    const eligible = sum(bucket, (r) => r.eligible)
    const held2 = sum(bucket, (r) => r.held2)
    return [
      `${String(hour).padStart(2, "0")}:00`,
      `${bucket.length} of ${elapsed[hour]}`,
      rate(eligible, bucket.length),
      rate(held2, bucket.length),
      rate(
        sum(bucket, (r) => r.held10),
        bucket.length,
        2,
      ),
      bucket.length > 0 ? pct(held2, eligible) : "-",
    ]
  })
}

function definitionLine(body: HaccRunnerHours): string {
  const d = haccObject(body.definition)
  return (
    `Definition ${haccCell(d.version)}: a Solana launchpad token is eligible from ${haccCell(d.min_trades)} trades in a minute ` +
    `at a market cap of ${haccCell(d.min_mcap_sol)} SOL or more, at most once in ${haccCell(d.requalify_after_h)} hours; it held kx ` +
    `when ${haccCell(d.hold_min)} minutes in a row within ${haccCell(d.horizon_min)} minutes each closed above k times the qualifying ` +
    "close. candle runners --help gives the whole rule."
  )
}

async function series(ctx: CommandContext, weeks: number | undefined, zone: ZoneKey): Promise<number> {
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.runnerHours(weeks !== undefined ? { weeks } : {})
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      return 0
    }
    const rows = seriesRows(body)
    const out = ctx.deps.stdout
    const span = weeks ?? HACC_RUNNER_HOURS_WEEKS_DEFAULT
    out.write(
      `${latestHourLine(rows, typeof body.settled_through === "string" ? body.settled_through : null, span, zone)}\n`,
    )
    const newest = rows.at(-1)
    if (newest) {
      const label = ZONES[zone].label
      out.write(
        `\nBy hour of day (${label}), over the ${span} week${span === 1 ? "" : "s"} ending ${momentText(newest.ms + HOUR_MS, zone)}: ` +
          `${count(rows.length)} of ${count(span * RECENT_HOURS)} hours covered.\n\n`,
      )
      writeTable(
        ctx.deps,
        "stdout",
        [`Hour (${label})`, "Covered", "Eligible per hour", "2x per hour", "10x per hour", "2x per token"],
        hourOfDayRows(rows, span, zone),
        [{}, {}, {}, {}, { priority: 1 }, {}],
      )
    }
    notice(
      ctx.deps,
      "stdout",
      "note",
      `An hour Candle Data did not publish is uncovered, never zero: each rate pools the hours covered. ${definitionLine(body)}`,
    )
    out.write(`${FOOTER}\n`)
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

const minute = (value: unknown) =>
  typeof value === "string" && Number.isFinite(Date.parse(value))
    ? new Date(Date.parse(value)).toISOString().slice(0, 16).replace("T", " ")
    : "-"
/** A multiple of the qualifying close; under 0.1, two significant digits, so a collapse never reads 0.00x. */
const multiple = (value: unknown) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-"
  return `${value >= 0.1 || value === 0 ? value.toFixed(2) : String(Number(value.toPrecision(2)))}x`
}

/** The market cap a token qualified at, in SOL: its qualifying close times one billion tokens. */
function capSol(refPriceSol: unknown): string {
  if (typeof refPriceSol !== "number" || !Number.isFinite(refPriceSol)) return "-"
  const cap = refPriceSol * 1e9
  return cap >= 100 ? count(Math.round(cap)) : cap.toFixed(1)
}

async function tokens(
  ctx: CommandContext,
  named: readonly string[],
  limit: number | undefined,
  offset: number | undefined,
): Promise<number> {
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    let hours = [...named]
    if (hours.includes("latest")) {
      const newest = seriesRows(await hacc.market.runnerHours({ weeks: 1 })).at(-1)
      if (!newest) {
        writeLocalFailure(
          ctx.deps,
          {
            code: "RUNNER_HOURS_EMPTY",
            message: "Candle Data has published no runner hour yet, so latest names none.",
          },
          ctx.json,
        )
        return 1
      }
      const iso = new Date(newest.ms).toISOString().replace(".000Z", "Z")
      hours = hours.map((h) => (h === "latest" ? iso : h))
    }
    const body: HaccRunnerHourTokens = await hacc.market.runnerHourTokens({
      hours,
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      return 0
    }
    const out = ctx.deps.stdout
    const total = num(body.total)
    const list: unknown[] = Array.isArray(body.tokens) ? body.tokens : []
    out.write(`Tokens that qualified in ${[...new Set(hours)].map(minute).join(", ")} UTC.\n`)
    out.write(
      `${count(num(body.held_2x))} of ${count(total)} held 2x, ${count(num(body.held_5x))} held 5x, ${count(num(body.held_10x))} held 10x.\n`,
    )
    if (list.length > 0) {
      out.write("\n")
      writeDataTable(
        ctx.deps,
        "stdout",
        ["Mint", "Qualified (UTC)", "Venue", "Cap (SOL)", "Best", "To 2x", "Worst", "Last", "Last at (UTC)"],
        list.map((raw) => {
          const t = haccObject(raw)
          return [
            haccCell(t.mint),
            minute(t.qualified_at),
            haccCell(t.venue),
            capSol(t.ref_price_sol),
            multiple(t.best_multiple),
            typeof t.minutes_to_2x === "number" ? `${t.minutes_to_2x} min` : "-",
            multiple(t.worst_multiple),
            multiple(t.last_multiple),
            minute(t.last_trade_at),
          ]
        }),
        [{ id: true }, {}, { priority: 2 }, {}, {}, {}, { priority: 1 }, {}, { priority: 3 }],
      )
      const first = (offset ?? 0) + 1
      out.write(
        `\nRows ${count(first)} to ${count(first + list.length - 1)} of ${count(total)}, best held multiple first, failures included.\n`,
      )
    } else if (total === 0) out.write("No token qualified in those hours.\n")
    else out.write(`No rows at offset ${count(offset ?? 0)}: there are ${count(total)}.\n`)
    const next = body.next_offset
    if (typeof next === "number")
      out.write(
        `Next page: candle runners hours ${hours.join(" ")} --offset ${next}${limit !== undefined ? ` --limit ${limit}` : ""}\n`,
      )
    if (list.length > 0)
      notice(
        ctx.deps,
        "stdout",
        "note",
        "Multiples are of the qualifying close. Best is the highest one held (- when no window traded every minute); worst and last are minute closes (- with no later trade).",
      )
    out.write(`${FOOTER}\n`)
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function runnersHours(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--weeks", "--tz", "--limit", "--offset"] })
  if ("error" in parsed) return usage(ctx, parsed.error)
  const { values, positionals } = parsed
  if (positionals.length === 0) {
    if (values["--limit"] !== undefined || values["--offset"] !== undefined)
      return usage(ctx, "--limit and --offset page the tokens of named hours.")
    const weeks = haccFlag("runners hours --weeks", values["--weeks"])
    const zone = values["--tz"] ?? "pt"
    if (weeks === null || !Object.hasOwn(ZONES, zone)) return usage(ctx)
    return series(ctx, weeks, zone as ZoneKey)
  }
  if (values["--weeks"] !== undefined || values["--tz"] !== undefined)
    return usage(ctx, "--weeks and --tz read the hourly series: name no hour.")
  const limit = haccFlag("runners hours --limit", values["--limit"])
  const offset = haccFlag("runners hours --offset", values["--offset"])
  if (limit === null || offset === null) return usage(ctx)
  return tokens(ctx, positionals, limit, offset)
}
