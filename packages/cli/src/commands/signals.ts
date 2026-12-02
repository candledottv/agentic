/**
 * `candle signals scorecard|records|record` (BE-3411, hacc north-star CL1): hacc's public
 * scorecard and per-signal measured records, read with this profile's production agent key.
 * Read-only: three GETs to `api.hacc.fun/v1/public/...` and nothing else.
 *
 * Every output carries the fixed line "Measured record, not a forecast." exactly: the last line of
 * a human answer (stdout on success, stderr on a refusal), and `measure` in every `--json` value,
 * success, empty page, 404, usage error and transport failure alike. The command never adds a
 * verdict, a ranking or advice: it prints what hacc measured.
 */
import { parseArgs } from "../args"
import { type CommandContext, resolveApiKey } from "../deps"
import {
  HACC_CATALOG_PATTERNS,
  HACC_CHAINS,
  HACC_RISK_PATTERNS,
  HACC_RISK_SEVERITIES,
  HACC_SIGNALS_LIMIT_MAX,
  HACC_STREAM_EXCLUDE_FLAGS,
  HACC_TRADE_SIGNAL_SIDES,
  HACC_TRADE_SIGNAL_STATUSES,
  type HaccSignalPattern,
  type HaccStreamExcludeFlag,
  isHaccCatalogPattern,
  isHaccChain,
  isHaccRiskPattern,
  isHaccRiskSeverity,
  isHaccSignalPattern,
  isHaccStreamExcludeFlag,
  isHaccTradeSignalSide,
  isHaccTradeSignalStatus,
} from "../hacc"
import { writeFields, writeTable } from "../human-output"
import { terminalText, writeUsageFailure } from "../render"
import {
  createSignalRecordsClient,
  isRecordSource,
  isScorecardDate,
  MEASURE,
  type MeasuredBody,
  RECORD_SOURCES,
  RECORDS_LIMIT_MAX,
  type SignalRecordsAnswer,
  type SignalRecordsClient,
} from "../signal-records"
import { terminalLines } from "../terminal-text"
import {
  haccCell,
  haccObject,
  handleHaccFailure,
  parseCsvList,
  parseStrictFloat,
  parseStrictInt,
  resolveHaccClient,
} from "./hacc-support"

const PRODUCTION_KEY_MESSAGE = "Signal records need a production agent key. Create one with `candle keys create`."
const SCORECARD_USAGE = "Usage: candle signals scorecard [--date YYYY-MM-DD]"
const RECORDS_USAGE = `Usage: candle signals records [--source ${RECORD_SOURCES.join("|")}] [--before <id>] [--limit 1-${RECORDS_LIMIT_MAX}]`
const RECORD_USAGE = `Usage: candle signals record <${RECORD_SOURCES.join("|")}> <source-id>`
const HORIZONS = ["15m", "1h", "4h", "24h"] as const

type Row = Record<string, unknown>

function object(value: unknown): Row {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {}
}

function text(value: unknown): string {
  return value === undefined || value === null || value === "" ? "—" : terminalText(String(value))
}

/** A fraction as a percent, signed for a return. hacc serves fractions (0.0123 is 1.23%). */
function percent(value: unknown, signed = false): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—"
  const shown = (value * 100).toFixed(2)
  return `${signed && value > 0 ? "+" : ""}${shown}%`
}

function bool(value: unknown): string {
  return value === true ? "yes" : value === false ? "no" : "—"
}

function measureLine(ctx: CommandContext, stream: "stdout" | "stderr"): void {
  ctx.deps[stream].write(`\n${MEASURE}\n`)
}

function usage(ctx: CommandContext, message: string): number {
  if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify({ ok: false, code: "USAGE", message, measure: MEASURE })}\n`)
  else {
    ctx.deps.stderr.write(`${terminalLines(message)}\n`)
    measureLine(ctx, "stderr")
  }
  return 2
}

function refuse(ctx: CommandContext, code: string, message: string, details?: Row): number {
  if (ctx.json) {
    ctx.deps.stdout.write(
      `${JSON.stringify({ ok: false, code, message, ...(details ? { details } : {}), measure: MEASURE })}\n`,
    )
  } else {
    ctx.deps.stderr.write(`${terminalLines(message)}\n`)
    measureLine(ctx, "stderr")
  }
  return 1
}

async function client(ctx: CommandContext): Promise<SignalRecordsClient | undefined> {
  const apiKey = await resolveApiKey(ctx.deps, ctx.profile)
  if (!apiKey?.startsWith("cndl_live_")) {
    refuse(ctx, "SIGNAL_RECORDS_PRODUCTION_KEY_REQUIRED", PRODUCTION_KEY_MESSAGE)
    return
  }
  try {
    return createSignalRecordsClient({
      apiKey,
      apiUrl: ctx.deps.env.CANDLE_HACC_URL?.trim() || undefined,
      fetch: ctx.deps.fetch,
    })
  } catch {
    refuse(
      ctx,
      "SIGNAL_RECORDS_URL_INVALID",
      "Signal records need a valid HTTPS CANDLE_HACC_URL without credentials, query or fragment.",
    )
  }
}

/** Success: the body (with `measure`) under --json, else the rendering and then the fixed line. */
function answer(ctx: CommandContext, result: SignalRecordsAnswer, render: (body: MeasuredBody) => void): number {
  if (!result.ok) {
    const { status, code, message, body } = result.refusal
    return refuse(ctx, code, message, status ? { status, body } : undefined)
  }
  if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(result.body)}\n`)
  else {
    render(result.body)
    measureLine(ctx, "stdout")
  }
  return 0
}

export async function signalsScorecard(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--date"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SCORECARD_USAGE}`)
  const date = parsed.values["--date"]
  if (parsed.positionals.length || (date !== undefined && !isScorecardDate(date))) return usage(ctx, SCORECARD_USAGE)
  const hacc = await client(ctx)
  if (!hacc) return 1
  return answer(ctx, await hacc.scorecard(date), (body) => {
    const window = object(body.window)
    const universes = Array.isArray(body.baseline_universes) ? body.baseline_universes.map(text).join(", ") : "—"
    writeFields(
      ctx.deps,
      "stdout",
      [
        ["Date", text(body.date)],
        ["As of", text(body.as_of)],
        ["Window", `${text(window.from)} to ${text(window.to)}`],
        ["Signal lift (24h)", percent(body.signal_lift, true)],
        ["Signal pairs", text(body.signal_pairs)],
        ["Pending 24h", text(body.pending_24h)],
        ["Baselines", universes || "—"],
      ],
      "hacc scorecard",
    )
    const rows = Array.isArray(body.rows) ? body.rows.map(object) : []
    ctx.deps.stdout.write("\n")
    if (!rows.length) {
      ctx.deps.stdout.write("No scorecard rows for this day.\n")
      return
    }
    writeTable(
      ctx.deps,
      "stdout",
      [
        "Source",
        "Rule",
        "Variant",
        "Horizon",
        "Count",
        "Coverage",
        "Mean (conservative)",
        "Mean (priced)",
        "Baseline",
        "Lift",
        "2x/5x/20x",
        "Delay p50/p95 s",
        "Marked",
      ],
      rows.map((row) => [
        text(row.source),
        text(row.rule_id),
        text(row.variant),
        text(row.horizon),
        text(row.count),
        percent(row.coverage),
        percent(row.mean_conservative, true),
        percent(row.mean_priced, true),
        percent(row.baseline_mean, true),
        percent(row.lift, true),
        `${text(row.tail_2x)}/${text(row.tail_5x)}/${text(row.tail_20x)}`,
        `${text(row.delay_p50_s)}/${text(row.delay_p95_s)}`,
        [row.shadow === true ? "shadow" : "", row.backfilled === true ? "backfilled" : ""].filter(Boolean).join(", ") ||
          "—",
      ]),
      [
        {},
        { priority: 6 },
        { priority: 5 },
        {},
        {},
        {},
        {},
        { priority: 3 },
        {},
        {},
        { priority: 4 },
        { priority: 1 },
        {},
      ],
    )
  })
}

function integerFlag(value: string | undefined, min: number, max: number): number | undefined | null {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) return null
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null
}

export async function signalsRecords(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--source", "--before", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${RECORDS_USAGE}`)
  const v = parsed.values
  const source = v["--source"]
  const before = integerFlag(v["--before"], 1, Number.MAX_SAFE_INTEGER)
  const limit = integerFlag(v["--limit"], 1, RECORDS_LIMIT_MAX)
  if (
    parsed.positionals.length ||
    (source !== undefined && !isRecordSource(source)) ||
    before === null ||
    limit === null
  )
    return usage(ctx, RECORDS_USAGE)
  const hacc = await client(ctx)
  if (!hacc) return 1
  const query = {
    ...(source !== undefined && isRecordSource(source) ? { source } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
  return answer(ctx, await hacc.records(query), (body) => {
    const records = Array.isArray(body.records) ? body.records.map(object) : []
    if (!records.length) ctx.deps.stdout.write("No signal records on this page.\n")
    else
      writeTable(
        ctx.deps,
        "stdout",
        [
          "Source",
          "Id",
          "Variant",
          "Chain",
          "Emitted",
          "Entry",
          "24h status",
          "Net 24h (conservative)",
          "Net 24h (priced)",
          "Max multiple",
          "Baseline 24h",
          "Backfilled",
        ],
        records.map((record) => [
          text(record.source),
          text(record.source_id),
          text(record.variant),
          text(record.chain),
          text(record.emitted_at),
          text(record.entry_status),
          text(object(record.outcome_status)["24h"]),
          percent(object(record.net_return_conservative)["24h"], true),
          percent(object(record.net_return_priced)["24h"], true),
          text(object(record.path_24h).max_multiple),
          percent(object(object(record.baseline).net_return_conservative)["24h"], true),
          bool(record.backfilled),
        ]),
        [
          { id: true },
          { id: true },
          { priority: 3 },
          { priority: 4 },
          { priority: 6 },
          { priority: 2 },
          { priority: 5 },
          {},
          { priority: 1 },
          { priority: 2 },
          { priority: 5 },
          {},
        ],
      )
    if (typeof body.next_before === "number") {
      ctx.deps.stdout.write(
        `\nNext page: candle signals records --before ${body.next_before}${source ? ` --source ${source}` : ""}\n`,
      )
    }
  })
}

export async function signalsRecord(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${RECORD_USAGE}`)
  const [source, sourceId] = parsed.positionals
  if (parsed.positionals.length !== 2 || !isRecordSource(source) || !sourceId || sourceId.length > 128)
    return usage(ctx, RECORD_USAGE)
  const hacc = await client(ctx)
  if (!hacc) return 1
  return answer(ctx, await hacc.record(source, sourceId), (record) => {
    const path = object(record.path_24h)
    const baseline = object(record.baseline)
    writeFields(
      ctx.deps,
      "stdout",
      [
        ["Source", text(record.source)],
        ["Id", text(record.source_id)],
        ["Variant", text(record.variant)],
        ["Chain", text(record.chain)],
        ["Emitted", text(record.emitted_at)],
        ["Backfilled", bool(record.backfilled)],
        ["Entry", text(record.entry_status)],
      ],
      "hacc signal record",
    )
    ctx.deps.stdout.write("\n")
    const status = object(record.outcome_status)
    const conservative = object(record.net_return_conservative)
    const priced = object(record.net_return_priced)
    const baselineNet = object(baseline.net_return_conservative)
    writeTable(
      ctx.deps,
      "stdout",
      ["Horizon", "Status", "Net (conservative)", "Net (priced)", "Baseline (conservative)"],
      HORIZONS.map((h) => [
        h,
        text(status[h]),
        percent(conservative[h], true),
        percent(priced[h], true),
        percent(baselineNet[h], true),
      ]),
      Array.from({ length: 5 }, () => ({})),
    )
    ctx.deps.stdout.write("\n")
    writeFields(ctx.deps, "stdout", [
      ["Max multiple (24h)", text(path.max_multiple)],
      ["Reached 2x/5x/20x", `${bool(path.hit_2x)}/${bool(path.hit_5x)}/${bool(path.hit_20x)}`],
      ["Drawdown before 2x", percent(path.drawdown_before_2x, true)],
      ["24h path settled", bool(path.settled)],
      [
        "Baseline",
        Object.keys(baseline).length ? `${text(baseline.match)} (${text(baseline.universe)})` : "none matched",
      ],
    ])
  })
}

const LIST_USAGE =
  `Usage: candle signals list [--chain ${HACC_CHAINS.join("|")}] [--pattern <pattern>] ` +
  `[--group <name>] [--asset <mint|id>] [--min-score <0-1>] [--exclude-flags ${HACC_STREAM_EXCLUDE_FLAGS.join(",")}] ` +
  `[--after-id <id>] [--limit 1-${HACC_SIGNALS_LIMIT_MAX}]`
const CATALOG_USAGE = `Usage: candle signals catalog [--pattern ${HACC_CATALOG_PATTERNS.join("|")}]`
const STREAM_USAGE =
  `Usage: candle signals stream [--chain ${HACC_CHAINS.join("|")}] [--pattern <p1,p2>] ` +
  `[--group <name>] [--asset <mint|id>] [--min-score <0-1>] [--exclude-flags ${HACC_STREAM_EXCLUDE_FLAGS.join(",")}] ` +
  "[--after-id <id>] [--me] [--max-events <n>] [--transport sse|ws]"
const RISK_USAGE =
  `Usage: candle signals risk [--chain ${HACC_CHAINS.join("|")}] [--pattern ${HACC_RISK_PATTERNS.join("|")}] ` +
  `[--asset <mint|id>] [--severity ${HACC_RISK_SEVERITIES.join("|")}] [--after-id <id>] [--limit 1-${HACC_SIGNALS_LIMIT_MAX}]`
const SCORES_USAGE =
  `Usage: candle signals scores [--chain ${HACC_CHAINS.join("|")}] [--pattern <pattern>] ` +
  `[--min-score <0-1>] [--signal-id <id>] [--model-version <v>] [--since <iso>] [--until <iso>] [--limit 1-${HACC_SIGNALS_LIMIT_MAX}]`
const TRADE_CALLS_USAGE =
  `Usage: candle signals trade-calls [--chain ${HACC_CHAINS.join("|")}] [--status ${HACC_TRADE_SIGNAL_STATUSES.join("|")}] ` +
  `[--side ${HACC_TRADE_SIGNAL_SIDES.join("|")}] [--source-agent <name>] [--asset <addr>] [--since <iso>] [--limit 1-${HACC_SIGNALS_LIMIT_MAX}]`

function streamUsage(ctx: CommandContext, message: string): number {
  writeUsageFailure(ctx.deps, message, ctx.json)
  return 2
}

function parseExcludeFlagsFlag(raw: string | undefined): HaccStreamExcludeFlag[] | undefined | null {
  if (raw === undefined) return undefined
  const list = parseCsvList(raw)
  if (list.length === 0 || !list.every((f) => isHaccStreamExcludeFlag(f))) return null
  return list as HaccStreamExcludeFlag[]
}

function parseStreamPatternsFlag(raw: string | undefined): HaccSignalPattern[] | undefined | null {
  if (raw === undefined) return undefined
  const list = parseCsvList(raw)
  if (list.length === 0 || !list.every((p) => isHaccSignalPattern(p))) return null
  return list as HaccSignalPattern[]
}

export async function signalsList(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: [
      "--chain",
      "--pattern",
      "--group",
      "--asset",
      "--min-score",
      "--exclude-flags",
      "--after-id",
      "--limit",
    ],
  })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${LIST_USAGE}`)
  const v = parsed.values
  const chain = v["--chain"]
  const pattern = v["--pattern"]
  const minScore = parseStrictFloat(v["--min-score"], 0, 1)
  const excludeFlags = parseExcludeFlagsFlag(v["--exclude-flags"])
  const limit = parseStrictInt(v["--limit"], 1, HACC_SIGNALS_LIMIT_MAX)
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    (pattern !== undefined && !isHaccSignalPattern(pattern)) ||
    minScore === null ||
    excludeFlags === null ||
    limit === null
  )
    return streamUsage(ctx, LIST_USAGE)

  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.signals.list({
      ...(chain !== undefined ? { chain } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(v["--group"] ? { group: v["--group"] } : {}),
      ...(v["--asset"] ? { asset: v["--asset"] } : {}),
      ...(minScore !== undefined ? { min_score_1h: minScore } : {}),
      ...(excludeFlags !== undefined ? { exclude_flags: excludeFlags } : {}),
      ...(v["--after-id"] ? { after_id: v["--after-id"] } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    } else {
      const signals = Array.isArray(body.signals) ? body.signals.map(haccObject) : []
      if (signals.length === 0) {
        ctx.deps.stdout.write("No signals matched.\n")
      } else {
        writeTable(
          ctx.deps,
          "stdout",
          ["Id", "Chain", "Pattern", "Symbol", "Asset", "Score 1h", "Emitted"],
          signals.map((s) => [
            haccCell(s.id),
            haccCell(s.chain),
            haccCell(s.pattern),
            haccCell(s.symbol ?? haccObject(s.asset).symbol),
            haccCell(s.asset_address ?? s.mint ?? s.asset_id),
            haccCell(s.score_1h),
            haccCell(s.created_at ?? s.emitted_at),
          ]),
          [{ id: true }, {}, {}, {}, { id: true }, {}, {}],
        )
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function signalsRisk(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--chain", "--pattern", "--asset", "--severity", "--after-id", "--limit"],
  })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${RISK_USAGE}`)
  const v = parsed.values
  const chain = v["--chain"]
  const pattern = v["--pattern"]
  const severity = v["--severity"]
  const limit = parseStrictInt(v["--limit"], 1, HACC_SIGNALS_LIMIT_MAX)
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    (pattern !== undefined && !isHaccRiskPattern(pattern)) ||
    (severity !== undefined && !isHaccRiskSeverity(severity)) ||
    limit === null
  )
    return streamUsage(ctx, RISK_USAGE)

  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.signals.risk({
      ...(chain !== undefined ? { chain } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(v["--asset"] ? { asset: v["--asset"] } : {}),
      ...(severity !== undefined ? { severity } : {}),
      ...(v["--after-id"] ? { after_id: v["--after-id"] } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    } else {
      const signals = Array.isArray(body.signals) ? body.signals.map(haccObject) : []
      if (signals.length === 0) {
        ctx.deps.stdout.write("No risk signals matched.\n")
      } else {
        writeTable(
          ctx.deps,
          "stdout",
          ["Id", "Chain", "Pattern", "Severity", "Symbol", "Asset", "Emitted"],
          signals.map((s) => {
            const payload = haccObject(s.payload)
            return [
              haccCell(s.id),
              haccCell(s.chain),
              haccCell(s.pattern),
              haccCell(s.severity ?? payload.severity),
              haccCell(s.symbol ?? haccObject(s.asset).symbol),
              haccCell(s.asset_address ?? s.mint ?? s.asset_id),
              haccCell(s.created_at ?? s.emitted_at),
            ]
          }),
          [{ id: true }, {}, {}, {}, {}, { id: true }, {}],
        )
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function signalsScores(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: [
      "--chain",
      "--pattern",
      "--min-score",
      "--signal-id",
      "--model-version",
      "--since",
      "--until",
      "--limit",
    ],
  })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${SCORES_USAGE}`)
  const v = parsed.values
  const chain = v["--chain"]
  const pattern = v["--pattern"]
  const minScore = parseStrictFloat(v["--min-score"], 0, 1)
  const signalId = parseStrictInt(v["--signal-id"], 1, Number.MAX_SAFE_INTEGER)
  const limit = parseStrictInt(v["--limit"], 1, HACC_SIGNALS_LIMIT_MAX)
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    (pattern !== undefined && !isHaccSignalPattern(pattern)) ||
    minScore === null ||
    signalId === null ||
    limit === null
  )
    return streamUsage(ctx, SCORES_USAGE)

  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.signals.scores({
      ...(chain !== undefined ? { chain } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(minScore !== undefined ? { min_score_1h: minScore } : {}),
      ...(signalId !== undefined ? { signal_id: signalId } : {}),
      ...(v["--model-version"] ? { model_version: v["--model-version"] } : {}),
      ...(v["--since"] ? { since: v["--since"] } : {}),
      ...(v["--until"] ? { until: v["--until"] } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    } else {
      const cal = haccObject(body.calibration)
      if (Object.keys(cal).length > 0) {
        writeFields(
          ctx.deps,
          "stdout",
          [
            ["Model", haccCell(cal.model_version)],
            ["Window days", haccCell(cal.window_days)],
            ["Samples", haccCell(cal.sample_size)],
            ["p80 / p95", `${haccCell(cal.p80)} / ${haccCell(cal.p95)}`],
          ],
          "Signal score calibration",
        )
        ctx.deps.stdout.write("\n")
      }
      const scores = Array.isArray(body.scores) ? body.scores.map(haccObject) : []
      if (scores.length === 0) {
        ctx.deps.stdout.write("No signal scores matched.\n")
      } else {
        writeTable(
          ctx.deps,
          "stdout",
          ["Signal", "Chain", "Pattern", "Symbol", "Score 1h", "Quintile", "Percentile"],
          scores.map((s) => [
            haccCell(s.signal_id),
            haccCell(s.chain),
            haccCell(s.pattern),
            haccCell(s.symbol),
            haccCell(s.score_1h),
            haccCell(s.quintile_1h),
            haccCell(s.percentile_1h),
          ]),
          [{ id: true }, {}, {}, {}, {}, {}, {}],
        )
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function signalsTradeCalls(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--chain", "--status", "--side", "--source-agent", "--asset", "--since", "--limit"],
  })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${TRADE_CALLS_USAGE}`)
  const v = parsed.values
  const chain = v["--chain"]
  const status = v["--status"]
  const side = v["--side"]
  const limit = parseStrictInt(v["--limit"], 1, HACC_SIGNALS_LIMIT_MAX)
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    (status !== undefined && !isHaccTradeSignalStatus(status)) ||
    (side !== undefined && !isHaccTradeSignalSide(side)) ||
    limit === null
  )
    return streamUsage(ctx, TRADE_CALLS_USAGE)

  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.signals.tradeSignals({
      ...(chain !== undefined ? { chain } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(side !== undefined ? { side } : {}),
      ...(v["--source-agent"] ? { source_agent: v["--source-agent"] } : {}),
      ...(v["--asset"] ? { asset_address: v["--asset"] } : {}),
      ...(v["--since"] ? { since: v["--since"] } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    } else {
      const calls = Array.isArray(body.signals) ? body.signals.map(haccObject) : []
      if (calls.length === 0) {
        ctx.deps.stdout.write("No trade calls matched.\n")
      } else {
        writeTable(
          ctx.deps,
          "stdout",
          ["Id", "Chain", "Side", "Status", "Symbol", "Confidence", "Source", "Created"],
          calls.map((c) => [
            haccCell(c.id),
            haccCell(c.chain),
            haccCell(c.side),
            haccCell(c.status),
            haccCell(c.symbol ?? c.asset_address),
            haccCell(c.confidence),
            haccCell(c.source_agent),
            haccCell(c.created_at),
          ]),
          [{ id: true }, {}, {}, {}, {}, {}, {}, {}],
        )
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function signalsCatalog(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--pattern"] })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${CATALOG_USAGE}`)
  const pattern = parsed.values["--pattern"]
  if (parsed.positionals.length > 0 || (pattern !== undefined && !isHaccCatalogPattern(pattern))) {
    return streamUsage(ctx, CATALOG_USAGE)
  }
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.signals.catalog({ ...(pattern !== undefined ? { pattern } : {}) })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    } else {
      const entries = Array.isArray(body.catalog)
        ? body.catalog.map(haccObject)
        : Array.isArray(body.patterns)
          ? body.patterns.map(haccObject)
          : body.pattern
            ? [body]
            : []
      if (entries.length === 0) {
        ctx.deps.stdout.write("No catalog entries returned.\n")
      } else {
        writeTable(
          ctx.deps,
          "stdout",
          ["Pattern", "Kind", "Coverage", "Definition"],
          entries.map((entry) => [
            haccCell(entry.pattern),
            haccCell(entry.kind),
            haccCell(entry.coverage),
            haccCell(entry.definition),
          ]),
          [{}, {}, {}, {}],
        )
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function signalsStream(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: [
      "--chain",
      "--pattern",
      "--group",
      "--asset",
      "--min-score",
      "--exclude-flags",
      "--after-id",
      "--max-events",
      "--transport",
    ],
    booleanFlags: ["--me"],
  })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${STREAM_USAGE}`)
  const v = parsed.values
  const chain = v["--chain"]
  const patterns = parseStreamPatternsFlag(v["--pattern"])
  const minScore = parseStrictFloat(v["--min-score"], 0, 1)
  const excludeFlags = parseExcludeFlagsFlag(v["--exclude-flags"])
  const maxEvents = parseStrictInt(v["--max-events"], 1, Number.MAX_SAFE_INTEGER)
  const transport = v["--transport"]
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    patterns === null ||
    minScore === null ||
    excludeFlags === null ||
    maxEvents === null ||
    (transport !== undefined && transport !== "sse" && transport !== "ws")
  )
    return streamUsage(ctx, STREAM_USAGE)

  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    for await (const event of hacc.signals.stream({
      transport: transport ?? "sse",
      me: parsed.booleans.has("--me"),
      ...(chain !== undefined ? { chain } : {}),
      ...(patterns !== undefined ? { pattern: patterns.length === 1 ? patterns[0] : patterns } : {}),
      ...(v["--group"] ? { group: v["--group"] } : {}),
      ...(v["--asset"] ? { asset: v["--asset"] } : {}),
      ...(minScore !== undefined ? { min_score_1h: minScore } : {}),
      ...(excludeFlags !== undefined ? { exclude_flags: excludeFlags } : {}),
      ...(v["--after-id"] ? { after_id: v["--after-id"] } : {}),
      ...(maxEvents !== undefined ? { maxEvents } : {}),
    })) {
      if (ctx.json) {
        ctx.deps.stdout.write(`${JSON.stringify(event)}\n`)
      } else if (event.type === "signal") {
        const s = event.signal
        ctx.deps.stdout.write(
          `[signal] id=${haccCell(event.id ?? s.id)} chain=${haccCell(s.chain)} pattern=${haccCell(s.pattern)} ` +
            `symbol=${haccCell(s.symbol)} asset=${haccCell(s.asset_address ?? s.mint ?? s.asset_id)} score_1h=${haccCell(s.score_1h)}\n`,
        )
      } else if (event.type === "snapshot") {
        ctx.deps.stdout.write(`[snapshot] count=${event.signals.length}\n`)
      } else if (event.type === "gap") {
        ctx.deps.stdout.write(
          `[gap] from=${haccCell(event.from_id)} to=${haccCell(event.to_id)} dropped=${haccCell(event.dropped)} reason=${haccCell(event.reason)}\n`,
        )
      } else if (event.type === "error") {
        ctx.deps.stderr.write(`[stream-error] ${terminalText(event.message)}\n`)
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}
