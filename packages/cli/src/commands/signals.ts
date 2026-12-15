/**
 * `candle signals scorecard|records|record` (BE-3411, hacc north-star CL1): hacc's scorecard cube
 * (`/v1/signals/scorecard`), its daily public scorecard (`--daily`) and per-signal measured
 * records, read with this profile's production agent key. `candle signals health` reads each
 * pattern's health. Read-only GETs to Candle Data and nothing else.
 *
 * Every output carries the fixed line "Measured record, not a forecast." exactly: the last line of
 * a human answer (stdout on success, stderr on a refusal), and `measure` in every `--json` value,
 * success, empty page, 404, usage error and transport failure alike. The command never adds a
 * verdict, a ranking or advice: it prints what hacc measured.
 */

import {
  HACC_CATALOG_PATTERNS,
  HACC_CHAINS,
  HACC_RISK_PATTERNS,
  HACC_RISK_SEVERITIES,
  HACC_SCORECARD_AFTER_2X_FROM,
  HACC_SCORECARD_ENGINE4_MEASURES,
  HACC_SCORECARD_ENTRIES,
  HACC_SCORECARD_HIT_MEASURES,
  HACC_SCORECARD_HORIZONS,
  HACC_SCORECARD_LIMIT_MAX,
  HACC_SCORECARD_MEASURES,
  HACC_SCORECARD_RUNNER_MULTIPLES,
  HACC_SCORECARD_STATUSES,
  HACC_SCORECARD_TRAIL_FROM,
  HACC_SCORECARD_VETOES,
  HACC_SIGNAL_AGES,
  HACC_SIGNAL_COLLAPSES,
  HACC_SIGNAL_EVENT_KINDS,
  HACC_SIGNAL_FLAGS,
  HACC_SIGNAL_ORDERS,
  HACC_SIGNAL_QUALITIES,
  HACC_SIGNALS_LIMIT_MAX,
  type HACC_SIGNALS_LIST_PARAMS,
  type HACC_SIGNALS_STREAM_CONTROLS,
  type HACC_SIGNALS_STREAM_FILTERS,
  HACC_STREAM_EXCLUDE_FLAGS,
  HACC_TRADE_SIGNAL_SIDES,
  HACC_TRADE_SIGNAL_STATUSES,
  type HaccScorecardParams,
  type HaccSignalEventKind,
  type HaccSignalPattern,
  type HaccSignalStreamEvent,
  type HaccStreamExcludeFlag,
  type HaccStreamReconnect,
  haccScorecardTestedFromRound,
  haccScorecardUntestedLabel,
  haccScorecardUntestedMeasures,
  isHaccCatalogPattern,
  isHaccChain,
  isHaccRiskPattern,
  isHaccRiskSeverity,
  isHaccScorecardEntry,
  isHaccScorecardHorizon,
  isHaccScorecardMeasure,
  isHaccScorecardStatus,
  isHaccScorecardVeto,
  isHaccSignalAge,
  isHaccSignalCollapse,
  isHaccSignalEventKind,
  isHaccSignalOrder,
  isHaccSignalPattern,
  isHaccSignalQuality,
  isHaccStreamExcludeFlag,
  isHaccTradeSignalSide,
  isHaccTradeSignalStatus,
  resolveCandleDataUrl,
} from "../../../sdk/src/hacc"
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
} from "../../../sdk/src/signal-records"
import { parseArgs } from "../args"
import { type CommandContext, resolveApiKey } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeDataTable, writeFields } from "../human-output"
import { type TableColumn, terminalText, writeUsageFailure } from "../render"
import { terminalLines } from "../terminal-text"
import { formatUsd } from "../usd"
import { haccCell, haccObject, handleHaccFailure, parseCsvList, resolveHaccClient } from "./hacc-support"

const PRODUCTION_KEY_MESSAGE = "Signal records need a production agent key. Create one with `candle keys create`."
const SCORECARD_USAGE =
  "Usage: candle signals scorecard [--pattern <p>] [--rule <id>] [--wallet-group <g>] [--age-band <b>] [--mcap-band <b>] " +
  `[--chain ${HACC_CHAINS.join("|")}] [--horizon ${HACC_SCORECARD_HORIZONS.join("|")}] [--entry ${HACC_SCORECARD_ENTRIES.join("|")}] ` +
  `[--status ${HACC_SCORECARD_STATUSES.join("|")}] [--measure ${HACC_SCORECARD_MEASURES.join("|")}] ` +
  `[--veto ${HACC_SCORECARD_VETOES.join("|")}] [--limit 1-${HACC_SCORECARD_LIMIT_MAX}] [--offset n]\n       candle signals scorecard --daily [--date YYYY-MM-DD]`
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
      apiUrl: resolveCandleDataUrl({ env: ctx.deps.env }),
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

const CUBE_FLAGS = {
  "--pattern": "pattern",
  "--wallet-group": "wallet_group",
  "--age-band": "age_band",
  "--mcap-band": "mcap_band",
  "--chain": "chain",
  "--horizon": "horizon",
  "--entry": "entry",
  "--status": "status",
  "--measure": "measure",
  "--veto": "veto",
} as const

/** A signed fraction as a percent with its sign, as hacc serves lifts. */
function lift(value: unknown): string {
  return percent(value, true)
}

/** A difference of two shares in percentage points, signed. */
function points(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-"
  return `${value > 0 ? "+" : ""}${(value * 100).toFixed(2)} pp`
}

/** Seconds as the two largest units: 45s, 12m 30s, 3h 05m. */
function seconds(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "-"
  const s = Math.round(value)
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`
}

const isHit = (cell: Row) => (HACC_SCORECARD_HIT_MEASURES as readonly unknown[]).includes(cell.measure)

/** The Measure column: the measure, and on a veto cell the risk pattern it splits on. */
function measureCell(cell: Row): string {
  if (cell.measure === undefined || cell.measure === null) return "lift"
  return cell.measure === "veto" ? `veto ${text(cell.veto)}` : text(cell.measure)
}

/** The Status column: an engine 4 cell's untested label while its measure is not yet a counted trial. */
function statusCell(cell: Row, testedFrom: number | null, run?: Row): string {
  return haccScorecardUntestedLabel(cell, testedFrom, run) ?? text(cell.status)
}

/** A rule's name up to its first colon, and at most 40 characters: the id beside it is what names the rule. */
function shortRule(name: string): string {
  const head = name.split(":")[0] as string
  return head.length > 40 ? `${head.slice(0, 39).trimEnd()}\u2026` : head
}

/**
 * The Rule column, on tables with a cell scored per rule: the rule's id and short name, and `pooled` on
 * a cell of such a pattern that names none (the previous round's, shown while this one confirms it).
 */
function ruleColumn(cells: Row[], run?: Row): { headers: string[]; of: (cell: Row) => string[] } {
  const axis = object(run?.rule_axis)
  const perRule = axis.active === true && Array.isArray(axis.patterns) ? axis.patterns : []
  const named = (cell: Row) => typeof cell.rule_id === "number"
  if (!cells.some((cell) => named(cell) || perRule.includes(cell.pattern))) return { headers: [], of: () => [] }
  return {
    headers: ["Rule"],
    of: (cell) => [
      named(cell)
        ? `${text(cell.rule_id)}${typeof cell.rule_name === "string" ? ` ${shortRule(text(cell.rule_name))}` : ""}`
        : perRule.includes(cell.pattern)
          ? "pooled"
          : "-",
    ],
  }
}

const utcMinute = (iso: unknown) => `${text(iso).slice(0, 16).replace("T", " ")} UTC`

/** Each retired rule among the cells, with when it stopped or was redefined. */
function retiredRules(cells: Row[]): string[] {
  const rules = new Map<string, string>()
  for (const cell of cells) {
    if (cell.status !== "retired") continue
    const when = [
      ...(cell.rule_stops_at ? [`stopped ${utcMinute(cell.rule_stops_at)}`] : []),
      ...(cell.rule_changed_at ? [`redefined ${utcMinute(cell.rule_changed_at)}`] : []),
    ]
    rules.set(text(cell.rule_id), when.join(", ") || "no longer in hacc's rules")
  }
  return [...rules].map(([id, when]) => `rule ${id} ${when}`)
}

const SCORECARD_DROP: Record<string, TableColumn> = {
  Pattern: { id: true },
  Rule: { id: true },
  Group: { priority: 5 },
  "Age/Mcap": { priority: 4 },
  Chain: { priority: 6 },
  Lift: { signed: true },
  "Hit share diff": { signed: true },
  "Signal share": { priority: 8 },
  "Baseline share": { priority: 8 },
  "95% CI": { priority: 2 },
  q: { priority: 3 },
  "Confirm n": { priority: 1 },
  "Confirm lift": { signed: true, priority: 7 },
  "Confirm diff": { signed: true, priority: 7 },
}

/**
 * Scorecard cells (the cube's, or one slice's when `bands` is false). Return cells (lift, avoided loss,
 * trail, veto) print as lifts; hit cells, whose means are shares of rows that reached 5x (20x), print
 * apart as percentage-point differences beside both shares, never under a Lift header.
 */
export function scorecardTable(
  ctx: CommandContext,
  cells: Row[],
  bands: boolean,
  testedFrom: number | null = null,
  run?: Row,
): void {
  const hits = cells.filter(isHit)
  const returns = cells.filter((cell) => !isHit(cell))
  const rule = ruleColumn(cells, run)
  const lead = (cell: Row) => [
    text(cell.pattern),
    ...rule.of(cell),
    measureCell(cell),
    ...(bands ? [text(cell.wallet_group), `${text(cell.age_band)}/${text(cell.mcap_band)}`] : []),
    text(cell.chain),
    `${text(cell.horizon)} ${text(cell.entry)}`,
    statusCell(cell, testedFrom, run),
  ]
  const leadHeaders = [
    "Pattern",
    ...rule.headers,
    "Measure",
    ...(bands ? ["Group", "Age/Mcap"] : []),
    "Chain",
    "Horizon",
    "Status",
  ]
  const q = (d: Row) => (typeof d.q === "number" ? d.q.toPrecision(2) : "-")
  if (returns.length) {
    const headers = [...leadHeaders, "n", "Lift", "95% CI", "q", "Confirm n", "Confirm lift"]
    const rows = returns.map((cell) => {
      const d = object(cell.discovery)
      const c = object(cell.confirmation)
      const ci = object(object(d.ci).token)
      return [
        ...lead(cell),
        text(d.n),
        lift(d.mean_diff),
        `${lift(ci.lower)} to ${lift(ci.upper)}`,
        q(d),
        text(c.n),
        lift(c.mean_diff),
      ]
    })
    writeDataTable(
      ctx.deps,
      "stdout",
      headers,
      rows,
      headers.map((h) => SCORECARD_DROP[h] ?? {}),
    )
  }
  if (hits.length) {
    if (returns.length) ctx.deps.stdout.write("\n")
    ctx.deps.stdout.write(
      "Hit cells, as the share of settled rows whose 24 h peak reached 5x (hit_5x) or 20x (hit_20x) the entry minus their matched baselines' share, not as returns:\n",
    )
    const headers = [
      ...leadHeaders,
      "n",
      "Hit share diff",
      "Signal share",
      "Baseline share",
      "95% CI",
      "q",
      "Confirm n",
      "Confirm diff",
    ]
    const rows = hits.map((cell) => {
      const d = object(cell.discovery)
      const c = object(cell.confirmation)
      const ci = object(object(d.ci).token)
      return [
        ...lead(cell),
        text(d.n),
        points(d.mean_diff),
        percent(d.mean_signal),
        percent(d.mean_baseline),
        `${points(ci.lower)} to ${points(ci.upper)}`,
        q(d),
        text(c.n),
        points(c.mean_diff),
      ]
    })
    writeDataTable(
      ctx.deps,
      "stdout",
      headers,
      rows,
      headers.map((h) => SCORECARD_DROP[h] ?? {}),
    )
  }
  runnersTable(ctx, hits, bands, run)
  vetoArmsTable(ctx, cells, bands, run)
  if (cells.some((cell) => cell.measure === "trail"))
    ctx.deps.stdout.write(
      `\nTrail cells read only signals emitted from ${HACC_SCORECARD_TRAIL_FROM.slice(0, 16).replace("T", " ")} UTC, the first the ledger carries a trailed exit for, so they cover a shorter history than the other measures.\n`,
    )
  if (cells.some((cell) => haccScorecardUntestedLabel(cell, testedFrom, run)))
    ctx.deps.stdout.write(
      `\n${haccScorecardUntestedMeasures(run).join(", ")} cells are stored and shown, untested until round ${testedFrom}: none is a counted trial before it.\n`,
    )
  const retired = retiredRules(cells)
  if (retired.length)
    ctx.deps.stdout.write(
      `\nRetired cells neither confirmed nor failed: their rule stopped or was redefined before a confirmation week could test them (${retired.join("; ")}).\n`,
    )
}

/** Which patterns are scored per rule, and any other that two rules emitted and the cube still pools. */
function ruleAxisRows(run: Row): [string, string][] {
  const axis = object(run.rule_axis)
  if (!Array.isArray(axis.patterns)) return []
  const pooled = Array.isArray(axis.off_axis) ? axis.off_axis.map(object) : []
  return [
    [
      "Per rule",
      `${axis.patterns.map(text).join(", ")}${axis.active === true ? "" : `, from round ${text(axis.from_round)}`}`,
    ],
    ...(pooled.length
      ? [
          [
            "Pooled rules",
            pooled
              .map((p) => `${text(p.pattern)} (${Array.isArray(p.rule_ids) ? p.rule_ids.map(text).join(", ") : "-"})`)
              .join("; "),
          ] as [string, string],
        ]
      : []),
  ]
}

/** The run's engine 4 measures, each under whether it is a counted trial this round. */
function testedRows(run: Row, testedFrom: number | null): [string, string][] {
  if (run.measures_tested === undefined) return []
  const untested: readonly string[] = testedFrom === null ? [] : haccScorecardUntestedMeasures(run)
  const tested = HACC_SCORECARD_ENGINE4_MEASURES.filter((m) => !untested.includes(m))
  const rows: [string, string][] = [
    [tested.join(", "), "counted trials"],
    [untested.join(", "), `stored and shown, untested until round ${testedFrom}`],
  ]
  return rows.filter(([measures]) => measures)
}

/** Each family on its own, when the round or the one it confirms has more than the main family, or retired cells. */
function familyRows(run: Row): [string, string][] {
  const several = (value: unknown) => (Array.isArray(value) && value.length > 1 ? value.map(object) : [])
  const previous = Array.isArray(run.previous_families) ? run.previous_families.map(object) : []
  const retired = (f: Row) => (typeof f.retired === "number" && f.retired > 0 ? `, ${f.retired} retired` : "")
  return [
    ...several(run.families).map((f): [string, string] => [
      `Family ${text(f.id)}`,
      `${Array.isArray(f.measures) ? f.measures.map(text).join(", ") : "-"}: ${text(f.trials)} trials, ${typeof f.expected_false_positives === "number" ? f.expected_false_positives.toFixed(1) : "-"} expected false positives, ${text(f.selected)} selected`,
    ]),
    ...(previous.length > 1 || previous.some(retired) ? previous : []).map((f): [string, string] => [
      `Confirming ${text(f.id)}`,
      `${text(f.confirmed)} of ${text(f.selected)} confirmed${retired(f)}`,
    ]),
  ]
}

const WEEKS = [
  ["discovery", "discovery"],
  ["confirm", "confirmation"],
] as const

/** Hit cells' runner tails per week: signal against baseline at each multiple and the median time to the peak. */
function runnersTable(ctx: CommandContext, hits: Row[], bands: boolean, run?: Row): void {
  const rule = ruleColumn(hits, run)
  const rows: string[][] = []
  const after: string[][] = []
  for (const cell of hits)
    for (const [week, key] of WEEKS) {
      const runners = object(object(cell[key]).runners)
      if (!Object.keys(runners).length) continue
      const signal = object(runners.signal)
      const baseline = object(runners.baseline)
      const peak = object(runners.time_to_peak_s)
      const lead = [
        text(cell.pattern),
        ...rule.of(cell),
        text(cell.measure),
        ...(bands ? [text(cell.wallet_group), `${text(cell.age_band)}/${text(cell.mcap_band)}`] : []),
        text(cell.chain),
        week,
      ]
      rows.push([
        ...lead,
        text(runners.pairs),
        ...HACC_SCORECARD_RUNNER_MULTIPLES.map((x) => `${text(signal[`x${x}`])}/${text(baseline[`x${x}`])}`),
        `${seconds(peak.signal_median)}/${seconds(peak.baseline_median)}`,
        `${seconds(peak.signal_x5_median)}/${seconds(peak.baseline_x5_median)}`,
      ])
      const tail = object(runners.after_2x_72h)
      for (const side of ["signal", "baseline"] as const) {
        const t = object(tail[side])
        if (!Object.keys(t).length) continue
        after.push([
          ...lead,
          side,
          text(t.reached_2x),
          text(t.measured),
          ...HACC_SCORECARD_RUNNER_MULTIPLES.map((x) => text(t[`x${x}`])),
        ])
      }
    }
  if (!rows.length) return
  const leadHeaders = ["Pattern", ...rule.headers, "Measure", ...(bands ? ["Group", "Age/Mcap"] : []), "Chain", "Week"]
  const multiples = HACC_SCORECARD_RUNNER_MULTIPLES.map((x) => `${x}x`)
  const keep = (h: string): TableColumn =>
    h === "Pattern" || h === "Rule" ? { id: true } : h === "Group" ? { priority: 1 } : {}
  ctx.deps.stdout.write(
    "\nRunners on hit cells, shown, never tested: settled pairs, and signal/baseline counts that reached each multiple of the entry within 24 h, with the median time to the peak over every pair and over those at 5x:\n",
  )
  const headers = [...leadHeaders, "Pairs", ...multiples, "To peak", "To peak at 5x"]
  writeDataTable(ctx.deps, "stdout", headers, rows, headers.map(keep))
  if (!after.length) return
  ctx.deps.stdout.write(
    `\nAfter 2x, to 72 h, shown, never tested: of the rows at 2x by 24 h, how many the ledger carried to 72 h (measured, only rows emitted from ${HACC_SCORECARD_AFTER_2X_FROM.slice(0, 16).replace("T", " ")} UTC) and how many of those reached each multiple by then:\n`,
  )
  const afterHeaders = [...leadHeaders, "Side", "At 2x by 24 h", "Measured", ...multiples]
  writeDataTable(ctx.deps, "stdout", afterHeaders, after, afterHeaders.map(keep))
}

/** Veto cells' two arms per week: tokens with a row of the risk pattern in the hour before the signal, and without. */
function vetoArmsTable(ctx: CommandContext, cells: Row[], bands: boolean, run?: Row): void {
  const rule = ruleColumn(
    cells.filter((cell) => cell.measure === "veto"),
    run,
  )
  const rows: string[][] = []
  for (const cell of cells) {
    if (cell.measure !== "veto") continue
    for (const [week, key] of WEEKS) {
      const arms = object(object(cell[key]).arms)
      for (const arm of ["flagged", "reference"] as const) {
        const a = object(arms[arm])
        if (!Object.keys(a).length) continue
        rows.push([
          text(cell.pattern),
          ...rule.of(cell),
          text(cell.veto),
          ...(bands ? [text(cell.wallet_group), `${text(cell.age_band)}/${text(cell.mcap_band)}`] : []),
          `${text(cell.horizon)} ${text(cell.entry)}`,
          week,
          arm,
          text(a.n),
          text(a.n_tokens),
          text(a.n_wallets),
          percent(a.mean_signal, true),
          percent(a.mean_baseline, true),
          lift(a.mean_lift),
          percent(a.beat_share),
        ])
      }
    }
  }
  if (!rows.length) return
  ctx.deps.stdout.write(
    "\nVeto arms: flagged is tokens with a row of the risk pattern in the hour before the signal, reference those with none; the cell's lift is the reference arm's minus the flagged arm's:\n",
  )
  const headers = [
    "Pattern",
    ...rule.headers,
    "Veto",
    ...(bands ? ["Group", "Age/Mcap"] : []),
    "Horizon",
    "Week",
    "Arm",
    "n",
    "Tokens",
    "Wallets",
    "Signal mean",
    "Baseline mean",
    "Lift",
    "Beat share",
  ]
  writeDataTable(
    ctx.deps,
    "stdout",
    headers,
    rows,
    headers.map((h) =>
      h === "Pattern" || h === "Rule"
        ? { id: true }
        : h === "Lift"
          ? { signed: true }
          : h === "Group"
            ? { priority: 1 }
            : h === "Wallets"
              ? { priority: 2 }
              : {},
    ),
  )
}

const EXCLUSIONS = [
  ["unpriced_at_emission", "Unpriced at signal"],
  ["unexitable", "No exit price"],
  ["baseline_unexitable", "Baseline no exit price"],
] as const

/** Risk and exit cells' rows left unscored, per week and reason, beside the n they did score. */
export function exclusionsTable(ctx: CommandContext, cells: Row[], bands: boolean, run?: Row): void {
  const rule = ruleColumn(
    cells.filter((cell) => cell.measure === "avoided_loss"),
    run,
  )
  const rows: string[][] = []
  for (const cell of cells)
    for (const [week, raw] of [
      ["discovery", cell.discovery],
      ["confirm", cell.confirmation],
    ] as const) {
      const window = object(raw)
      const excluded = object(window.excluded)
      if (!Object.keys(excluded).length) continue
      rows.push([
        text(cell.pattern),
        ...rule.of(cell),
        ...(bands ? [text(cell.wallet_group)] : []),
        text(cell.chain),
        `${text(cell.horizon)} ${text(cell.entry)}`,
        week,
        text(window.n),
        ...EXCLUSIONS.map(([key]) => text(excluded[key])),
      ])
    }
  if (!rows.length) return
  ctx.deps.stdout.write(
    "\nRisk and exit cells score only tokens priced when the signal fired that have a trade to sell into by the entry; the rest are excluded, not scored:\n",
  )
  const headers = [
    "Pattern",
    ...rule.headers,
    ...(bands ? ["Group"] : []),
    "Chain",
    "Horizon",
    "Week",
    "Scored n",
    ...EXCLUSIONS.map(([, label]) => label),
  ]
  writeDataTable(
    ctx.deps,
    "stdout",
    headers,
    rows,
    headers.map((h) => (h === "Pattern" || h === "Rule" ? { id: true } : {})),
  )
}

/** Cells under the row floors: never scored, so listed with their rows per week rather than dropped. */
function suppressedTable(ctx: CommandContext, body: Row): void {
  const listed = Array.isArray(body.suppressed) ? body.suppressed.map(object) : []
  if (!listed.length) return
  const total = typeof body.suppressed_count === "number" ? body.suppressed_count : listed.length
  ctx.deps.stdout.write(
    `\n${total} suppressed cell${total === 1 ? "" : "s"} under the row floors, listed, not scored${listed.length < total ? ` (first ${listed.length}; --limit lists more)` : ""}:\n`,
  )
  const rule = ruleColumn(listed, object(body.run))
  const headers = [
    "Pattern",
    ...rule.headers,
    "Group",
    "Age/Mcap",
    "Chain",
    "Horizon",
    "Entry",
    "Reason",
    "Discovery n",
    "Confirm n",
  ]
  writeDataTable(
    ctx.deps,
    "stdout",
    headers,
    listed.map((cell) => [
      text(cell.pattern),
      ...rule.of(cell),
      text(cell.wallet_group),
      `${text(cell.age_band)}/${text(cell.mcap_band)}`,
      text(cell.chain),
      cell.horizon === null ? "every" : text(cell.horizon),
      cell.entry === null ? "every" : text(cell.entry),
      text(cell.reason),
      text(cell.discovery_n),
      text(cell.confirmation_n),
    ]),
    headers.map((h) => (h === "Pattern" || h === "Rule" ? { id: true } : {})),
  )
  const floors = object(object(body.method).floors)
  if (typeof floors.cell_rows === "number")
    ctx.deps.stdout.write(
      `Floors: ${text(floors.cell_rows)} rows a cell over both weeks (rows_under_floor), ${text(floors.settled_rows)} settled, paired rows each horizon and entry (settled_under_floor).\n`,
    )
}

async function signalsCube(parsed: { values: Record<string, string | undefined> }, ctx: CommandContext) {
  const v = parsed.values
  const limit = haccFlag("signals scorecard --limit", v["--limit"])
  const offset = haccFlag("signals scorecard --offset", v["--offset"])
  const rule = haccFlag("signals scorecard --rule", v["--rule"])
  if (
    limit === null ||
    offset === null ||
    rule === null ||
    (v["--chain"] !== undefined && !isHaccChain(v["--chain"])) ||
    (v["--horizon"] !== undefined && !isHaccScorecardHorizon(v["--horizon"])) ||
    (v["--entry"] !== undefined && !isHaccScorecardEntry(v["--entry"])) ||
    (v["--status"] !== undefined && !isHaccScorecardStatus(v["--status"])) ||
    (v["--measure"] !== undefined && !isHaccScorecardMeasure(v["--measure"])) ||
    (v["--veto"] !== undefined && !isHaccScorecardVeto(v["--veto"]))
  )
    return usage(ctx, SCORECARD_USAGE)
  const params: Record<string, string | number> = {}
  for (const [flag, key] of Object.entries(CUBE_FLAGS)) if (v[flag] !== undefined) params[key] = v[flag] as string
  if (limit !== undefined) params.limit = limit
  if (offset !== undefined) params.offset = offset
  if (rule !== undefined) params.rule_id = rule
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: Row
  try {
    body = await hacc.signals.scorecard(params as HaccScorecardParams)
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify({ ...body, measure: MEASURE })}\n`)
    return 0
  }
  const run = object(body.run)
  if (!body.run) {
    ctx.deps.stdout.write(`${text(body.note ?? "The scorecard cube has not run yet.")}\n`)
    measureLine(ctx, "stdout")
    return 0
  }
  const discovery = object(run.discovery)
  const confirmation = object(run.confirmation)
  const testedFrom = haccScorecardTestedFromRound(body)
  const byMeasure = object(run.by_measure)
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Round", text(run.round)],
      ...(run.engine !== undefined ? [["Engine", text(run.engine)] as [string, string]] : []),
      ["Computed", text(run.computed_at)],
      ["Discovery week", `${text(discovery.from)} to ${text(discovery.to)}`],
      ["Confirmation week", `${text(confirmation.from)} to ${text(confirmation.to)}`],
      ["Cells", text(run.cells)],
      ["Trials", text(run.trials)],
      ...(run.slice_trials !== undefined ? [["Slice trials", text(run.slice_trials)] as [string, string]] : []),
      ["Raw significant", text(run.raw_significant)],
      ["Expected false positives", text(run.expected_false_positives)],
      ["Selected", text(run.selected)],
      ["Confirmed", text(run.confirmed)],
      ...(Object.keys(byMeasure).length
        ? [
            [
              "By measure",
              Object.entries(byMeasure)
                .map(([m, n]) => `${text(m)} ${text(object(n).trials)} trials, ${text(object(n).selected)} selected`)
                .join("; "),
            ] as [string, string],
          ]
        : []),
      ...testedRows(run, testedFrom),
      ...ruleAxisRows(run),
      ...familyRows(run),
    ],
    "hacc scorecard cube",
  )
  ctx.deps.stdout.write("\n")
  const cells = Array.isArray(body.cells) ? body.cells.map(object) : []
  if (!cells.length) ctx.deps.stdout.write("No scored cells matched.\n")
  else {
    scorecardTable(ctx, cells, true, testedFrom, run)
    exclusionsTable(ctx, cells, true, run)
  }
  suppressedTable(ctx, body)
  measureLine(ctx, "stdout")
  return 0
}

export async function signalsScorecard(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--date", "--limit", "--offset", "--rule", ...Object.keys(CUBE_FLAGS)],
    booleanFlags: ["--daily"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SCORECARD_USAGE}`)
  if (parsed.positionals.length) return usage(ctx, SCORECARD_USAGE)
  const date = parsed.values["--date"]
  const daily = parsed.booleans.has("--daily") || date !== undefined
  const cubeFlags = ["--limit", "--offset", "--rule", ...Object.keys(CUBE_FLAGS)].filter(
    (f) => parsed.values[f] !== undefined,
  )
  if (daily && cubeFlags.length) return usage(ctx, `--daily takes only --date.\n${SCORECARD_USAGE}`)
  if (!daily) return signalsCube(parsed, ctx)
  if (date !== undefined && !isScorecardDate(date)) return usage(ctx, SCORECARD_USAGE)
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
    writeDataTable(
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

export async function signalsRecords(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--source", "--before", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${RECORDS_USAGE}`)
  const v = parsed.values
  const source = v["--source"]
  const before = haccFlag("signals records --before", v["--before"])
  const limit = haccFlag("signals records --limit", v["--limit"])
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
      writeDataTable(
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
    writeDataTable(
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

/**
 * The flag for each `signals.list` parameter. Typed over the SDK's parameter list, so a parameter
 * the SDK gains does not compile here until the command takes it.
 */
export const SIGNALS_LIST_FLAGS = {
  chain: "--chain",
  pattern: "--pattern",
  group: "--group",
  slice: "--slice",
  asset: "--asset",
  min_score_1h: "--min-score",
  exclude_flags: "--exclude-flags",
  event_kind: "--event-kind",
  after_id: "--after-id",
  since: "--since",
  until: "--until",
  after: "--after",
  order: "--order",
  group_by: "--group-by",
  rank_by: "--rank-by",
  quality: "--quality",
  limit: "--limit",
  offset: "--offset",
  min_mcap_usd: "--min-mcap",
  max_mcap_usd: "--max-mcap",
  min_age_minutes: "--min-age",
  max_age_minutes: "--max-age",
  age: "--age",
  venues: "--venues",
  exclude_venues: "--exclude-venues",
  with_scores: "--with-scores",
  collapse: "--collapse",
} as const satisfies Record<(typeof HACC_SIGNALS_LIST_PARAMS)[number], `--${string}`>

/** The flag for each stream filter and control the SDK takes; its callbacks are for programs only. */
export const SIGNALS_STREAM_FLAGS = {
  chain: "--chain",
  pattern: "--pattern",
  group: "--group",
  asset: "--asset",
  min_score_1h: "--min-score",
  exclude_flags: "--exclude-flags",
  event_kind: "--event-kind",
  quality: "--quality",
  min_mcap_usd: "--min-mcap",
  max_mcap_usd: "--max-mcap",
  min_age_minutes: "--min-age",
  max_age_minutes: "--max-age",
  after_id: "--after-id",
  transport: "--transport",
  me: "--me",
  maxEvents: "--max-events",
  reconnect: "--reconnect",
  maxReconnects: "--max-reconnects",
} as const satisfies Record<
  (typeof HACC_SIGNALS_STREAM_FILTERS)[number] | (typeof HACC_SIGNALS_STREAM_CONTROLS)[number],
  `--${string}`
>

const LIST_BOOLEANS: readonly string[] = [SIGNALS_LIST_FLAGS.with_scores]
const STREAM_BOOLEANS: readonly string[] = [SIGNALS_STREAM_FLAGS.me, SIGNALS_STREAM_FLAGS.reconnect]

const LIST_USAGE =
  `Usage: candle signals list [--chain ${HACC_CHAINS.join("|")}] [--pattern <pattern>] ` +
  `[--group <name>] [--slice <id>] [--asset <mint|id>] [--min-score <0-1>] [--exclude-flags ${HACC_STREAM_EXCLUDE_FLAGS.join(",")}] ` +
  `[--event-kind ${HACC_SIGNAL_EVENT_KINDS.join(",")}] [--quality ${HACC_SIGNAL_QUALITIES.join("|")}] ` +
  "[--min-mcap <usd>] [--max-mcap <usd>] [--min-age <minutes>] [--max-age <minutes>] " +
  `[--age ${HACC_SIGNAL_AGES.join("|")}] [--venues <v1,v2> | --exclude-venues <v1,v2>] ` +
  `[--collapse ${HACC_SIGNAL_COLLAPSES.join("|")}] [--after-id <id>] [--since <iso>] [--until <iso>] [--after <iso>] ` +
  `[--order ${HACC_SIGNAL_ORDERS.join("|")}] [--group-by token] [--rank-by wallets_effective] [--with-scores] ` +
  `[--limit 1-${HACC_SIGNALS_LIMIT_MAX}] [--offset <n>]`
const HEALTH_USAGE = "Usage: candle signals health"
const CATALOG_USAGE = `Usage: candle signals catalog [--pattern ${HACC_CATALOG_PATTERNS.join("|")}]`
const STREAM_USAGE =
  `Usage: candle signals stream [--chain ${HACC_CHAINS.join("|")}] [--pattern <p1,p2>] ` +
  `[--group <name>] [--asset <mint|id>] [--min-score <0-1>] [--exclude-flags ${HACC_STREAM_EXCLUDE_FLAGS.join(",")}] ` +
  `[--event-kind ${HACC_SIGNAL_EVENT_KINDS.join(",")}] [--quality ${HACC_SIGNAL_QUALITIES.join("|")}] ` +
  "[--min-mcap <usd>] [--max-mcap <usd>] [--min-age <minutes>] [--max-age <minutes>] " +
  "[--after-id <id>] [--me] [--max-events <n>] [--reconnect] [--max-reconnects <n>] [--transport sse|ws]"
const RISK_USAGE =
  `Usage: candle signals risk [--chain ${HACC_CHAINS.join("|")}] [--pattern ${HACC_RISK_PATTERNS.join("|")}] ` +
  `[--asset <mint|id>] [--severity ${HACC_RISK_SEVERITIES.join("|")}] [--exclude-flags ${HACC_STREAM_EXCLUDE_FLAGS.join(",")}] ` +
  `[--after-id <id>] [--limit 1-${HACC_SIGNALS_LIMIT_MAX}]`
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

function parseEventKindsFlag(raw: string | undefined): HaccSignalEventKind[] | undefined | null {
  if (raw === undefined) return undefined
  const list = parseCsvList(raw)
  if (list.length === 0 || !list.every((k) => isHaccSignalEventKind(k))) return null
  return list as HaccSignalEventKind[]
}

function parseNameListFlag(raw: string | undefined): string[] | undefined | null {
  if (raw === undefined) return undefined
  const list = parseCsvList(raw)
  return list.length === 0 ? null : list
}

function oneOf<T extends string>(raw: string | undefined, is: (v: unknown) => v is T): T | undefined | null {
  if (raw === undefined) return undefined
  return is(raw) ? raw : null
}

/** The wallet's cluster as `id (size)`, `-` before the day's build has one. */
export function clusterCell(row: Record<string, unknown>): string {
  if (typeof row.cluster_id !== "number") return "-"
  return typeof row.cluster_size === "number" ? `${row.cluster_id} (${row.cluster_size})` : String(row.cluster_id)
}

function mcapCell(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? formatUsd(value, { compact: true }) : "-"
}

/** A row's `context` flags: the known-true ones, then `?` before each flag not known at the signal;
 * `none` when every flag was checked and false, `-` for a caller that sees no context. */
export function flagsCell(row: { context?: unknown }): string {
  if (!row.context || typeof row.context !== "object") return "-"
  const context = haccObject(row.context)
  const names = (value: unknown) => (Array.isArray(value) ? value.map(String) : [])
  const flags = HACC_SIGNAL_FLAGS as readonly string[]
  const cells = [
    ...names(context.flags),
    ...names(context.unknown)
      .filter((name) => flags.includes(name))
      .map((name) => `?${name}`),
  ]
  return cells.length ? cells.join(",") : "none"
}

/** The stream line's context fields, empty for a caller that sees none. */
function contextFields(row: { context?: unknown }): string {
  if (!row.context || typeof row.context !== "object") return ""
  const context = haccObject(row.context)
  const age = typeof context.age_minutes === "number" ? `${Math.round(context.age_minutes)}m` : "-"
  return (
    ` mcap=${mcapCell(context.mcap_usd)} age=${age} born=${haccCell(context.born_source)} ` +
    `flags=${flagsCell(row)} rank=${haccCell(haccObject(context.wallet).rank)}`
  )
}

export async function signalsList(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: Object.values(SIGNALS_LIST_FLAGS).filter((f) => !LIST_BOOLEANS.includes(f)),
    booleanFlags: [...LIST_BOOLEANS],
  })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${LIST_USAGE}`)
  const v = parsed.values
  const F = SIGNALS_LIST_FLAGS
  const chain = v[F.chain]
  const pattern = v[F.pattern]
  const minScore = haccFlag("signals list --min-score", v[F.min_score_1h])
  const excludeFlags = parseExcludeFlagsFlag(v[F.exclude_flags])
  const eventKinds = parseEventKindsFlag(v[F.event_kind])
  const quality = oneOf(v[F.quality], isHaccSignalQuality)
  const order = oneOf(v[F.order], isHaccSignalOrder)
  const age = oneOf(v[F.age], isHaccSignalAge)
  const collapse = oneOf(v[F.collapse], isHaccSignalCollapse)
  const venues = parseNameListFlag(v[F.venues])
  const excludeVenues = parseNameListFlag(v[F.exclude_venues])
  const limit = haccFlag("signals list --limit", v[F.limit])
  const offset = haccFlag("signals list --offset", v[F.offset])
  const minMcap = haccFlag("signals list --min-mcap", v[F.min_mcap_usd])
  const maxMcap = haccFlag("signals list --max-mcap", v[F.max_mcap_usd])
  const minAge = haccFlag("signals list --min-age", v[F.min_age_minutes])
  const maxAge = haccFlag("signals list --max-age", v[F.max_age_minutes])
  const slice = haccFlag("signals list --slice", v[F.slice])
  const rankBy = v[F.rank_by]
  const groupBy = v[F.group_by] ?? (rankBy !== undefined ? "token" : undefined)
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    (pattern !== undefined && !isHaccSignalPattern(pattern)) ||
    [minScore, excludeFlags, eventKinds, quality, order, age, collapse, venues, excludeVenues].includes(null) ||
    [limit, offset, minMcap, maxMcap, minAge, maxAge, slice].includes(null) ||
    (venues !== undefined && excludeVenues !== undefined) ||
    (collapse !== undefined && (groupBy !== undefined || v[F.after_id] !== undefined)) ||
    (groupBy !== undefined && groupBy !== "token") ||
    (rankBy !== undefined && rankBy !== "wallets_effective")
  )
    return streamUsage(ctx, LIST_USAGE)

  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.signals.list({
      ...(chain !== undefined ? { chain } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(v[F.group] ? { group: v[F.group] } : {}),
      ...(slice != null ? { slice } : {}),
      ...(v[F.asset] ? { asset: v[F.asset] } : {}),
      ...(minScore != null ? { min_score_1h: minScore } : {}),
      ...(excludeFlags ? { exclude_flags: excludeFlags } : {}),
      ...(eventKinds ? { event_kind: eventKinds } : {}),
      ...(quality ? { quality } : {}),
      ...(v[F.after_id] ? { after_id: v[F.after_id] } : {}),
      ...(v[F.since] ? { since: v[F.since] } : {}),
      ...(v[F.until] ? { until: v[F.until] } : {}),
      ...(v[F.after] ? { after: v[F.after] } : {}),
      ...(order ? { order } : {}),
      ...(groupBy === "token" ? { group_by: groupBy } : {}),
      ...(rankBy === "wallets_effective" ? { rank_by: rankBy } : {}),
      ...(limit != null ? { limit } : {}),
      ...(offset != null ? { offset } : {}),
      ...(minMcap != null ? { min_mcap_usd: minMcap } : {}),
      ...(maxMcap != null ? { max_mcap_usd: maxMcap } : {}),
      ...(minAge != null ? { min_age_minutes: minAge } : {}),
      ...(maxAge != null ? { max_age_minutes: maxAge } : {}),
      ...(age ? { age } : {}),
      ...(venues ? { venues } : {}),
      ...(excludeVenues ? { exclude_venues: excludeVenues } : {}),
      ...(parsed.booleans.has(F.with_scores) ? { with_scores: true } : {}),
      ...(collapse ? { collapse } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    } else if (groupBy === "token") {
      const tokens = Array.isArray(body.tokens) ? body.tokens.map(haccObject) : []
      if (tokens.length === 0) ctx.deps.stdout.write("No tokens matched.\n")
      else
        writeDataTable(
          ctx.deps,
          "stdout",
          ["Rank", "Chain", "Symbol", "Address", "Signals", "Wallets", "Effective", "Patterns", "Last signal"],
          tokens.map((t, i) => [
            String(i + 1),
            haccCell(t.chain),
            haccCell(t.symbol),
            haccCell(t.address ?? t.asset_id),
            haccCell(t.signals),
            haccCell(t.wallets),
            haccCell(t.wallets_effective),
            terminalText(
              Object.entries(haccObject(t.patterns))
                .map(([pattern, n]) => `${pattern} ${n}`)
                .join(", ") || "-",
            ),
            haccCell(t.last_signal_at),
          ]),
          [
            {},
            { priority: 3 },
            { priority: 4 },
            { id: true },
            {},
            { priority: 5 },
            {},
            { priority: 1 },
            { priority: 2 },
          ],
        )
    } else {
      const signals = Array.isArray(body.signals) ? body.signals.map(haccObject) : []
      if (signals.length === 0) {
        ctx.deps.stdout.write("No signals matched.\n")
      } else {
        writeDataTable(
          ctx.deps,
          "stdout",
          ["Id", "Chain", "Pattern", "Symbol", "Asset", "Mcap", "Cluster", "Flags", "Score 1h", "Emitted"],
          signals.map((s) => [
            haccCell(s.id),
            haccCell(s.chain ?? s.asset_chain),
            haccCell(s.pattern),
            haccCell(s.symbol ?? s.asset_symbol ?? haccObject(s.asset).symbol),
            haccCell(s.asset_address ?? s.mint ?? s.asset_id),
            mcapCell(s.mcap_at_signal_usd),
            clusterCell(s),
            flagsCell(s),
            haccCell(s.score_1h),
            haccCell(s.created_at ?? s.emitted_at),
          ]),
          [
            { id: true },
            { priority: 1 },
            {},
            {},
            { id: true },
            { priority: 2 },
            { priority: 3 },
            { priority: 0 },
            {},
            {},
          ],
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
    valueFlags: ["--chain", "--pattern", "--asset", "--severity", "--exclude-flags", "--after-id", "--limit"],
  })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${RISK_USAGE}`)
  const v = parsed.values
  const chain = v["--chain"]
  const pattern = v["--pattern"]
  const severity = v["--severity"]
  const excludeFlags = parseExcludeFlagsFlag(v["--exclude-flags"])
  const limit = haccFlag("signals risk --limit", v["--limit"])
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    (pattern !== undefined && !isHaccRiskPattern(pattern)) ||
    (severity !== undefined && !isHaccRiskSeverity(severity)) ||
    excludeFlags === null ||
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
      ...(excludeFlags !== undefined ? { exclude_flags: excludeFlags } : {}),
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
        writeDataTable(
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
  const minScore = haccFlag("signals scores --min-score", v["--min-score"])
  const signalId = haccFlag("signals scores --signal-id", v["--signal-id"])
  const limit = haccFlag("signals scores --limit", v["--limit"])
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
        writeDataTable(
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
  const limit = haccFlag("signals trade-calls --limit", v["--limit"])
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
        writeDataTable(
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

/** A risk pattern's role, with the confirmed cells that earned it. */
function roleCell(entry: Row): string {
  const cells = Array.isArray(entry.role_cells) ? entry.role_cells : []
  return `${haccCell(entry.role)}${cells.length ? ` (${terminalText(cells.join(", "))})` : ""}`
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
        const risk = entries.some((entry) => entry.kind === "risk")
        const headers = [
          "Pattern",
          "Kind",
          "Status",
          "Proven by",
          ...(risk ? ["Role"] : []),
          "Why",
          "Coverage",
          "Definition",
        ]
        writeDataTable(
          ctx.deps,
          "stdout",
          headers,
          entries.map((entry) => [
            haccCell(entry.pattern),
            haccCell(entry.kind),
            haccCell(entry.status),
            Array.isArray(entry.proven_by) && entry.proven_by.length ? terminalText(entry.proven_by.join(", ")) : "-",
            ...(risk ? [entry.kind === "risk" ? roleCell(entry) : "-"] : []),
            Array.isArray(entry.status_reasons) ? terminalText(entry.status_reasons.join("; ")) : "-",
            haccCell(entry.coverage),
            haccCell(entry.definition),
          ]),
          headers.map(() => ({})),
        )
        if (risk)
          ctx.deps.stdout.write(
            "\nA risk pattern's role is veto or exit only while a scorecard cell it cites (role_cells in --json) was confirmed; otherwise context, and it still fires.\n",
          )
        measureLine(ctx, "stdout")
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function signalsStream(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: Object.values(SIGNALS_STREAM_FLAGS).filter((f) => !STREAM_BOOLEANS.includes(f)),
    booleanFlags: [...STREAM_BOOLEANS],
  })
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${STREAM_USAGE}`)
  const v = parsed.values
  const F = SIGNALS_STREAM_FLAGS
  const chain = v[F.chain]
  const patterns = parseStreamPatternsFlag(v[F.pattern])
  const minScore = haccFlag("signals stream --min-score", v[F.min_score_1h])
  const excludeFlags = parseExcludeFlagsFlag(v[F.exclude_flags])
  const eventKinds = parseEventKindsFlag(v[F.event_kind])
  const quality = oneOf(v[F.quality], isHaccSignalQuality)
  const maxEvents = haccFlag("signals stream --max-events", v[F.maxEvents])
  const maxReconnects = haccFlag("signals stream --max-reconnects", v[F.maxReconnects])
  const minMcap = haccFlag("signals stream --min-mcap", v[F.min_mcap_usd])
  const maxMcap = haccFlag("signals stream --max-mcap", v[F.max_mcap_usd])
  const minAge = haccFlag("signals stream --min-age", v[F.min_age_minutes])
  const maxAge = haccFlag("signals stream --max-age", v[F.max_age_minutes])
  const reconnect = parsed.booleans.has(F.reconnect) || maxReconnects !== undefined
  const transport = v[F.transport]
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    [patterns, minScore, excludeFlags, eventKinds, quality, maxEvents, maxReconnects].includes(null) ||
    [minMcap, maxMcap, minAge, maxAge].includes(null) ||
    (transport !== undefined && transport !== "sse" && transport !== "ws")
  )
    return streamUsage(ctx, STREAM_USAGE)

  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    for await (const event of hacc.signals.stream({
      transport: transport === "ws" ? "ws" : "sse",
      me: parsed.booleans.has(F.me),
      ...(chain !== undefined ? { chain } : {}),
      ...(patterns ? { pattern: patterns.length === 1 ? patterns[0] : patterns } : {}),
      ...(v[F.group] ? { group: v[F.group] } : {}),
      ...(v[F.asset] ? { asset: v[F.asset] } : {}),
      ...(minScore != null ? { min_score_1h: minScore } : {}),
      ...(excludeFlags ? { exclude_flags: excludeFlags } : {}),
      ...(eventKinds ? { event_kind: eventKinds } : {}),
      ...(quality ? { quality } : {}),
      ...(minMcap != null ? { min_mcap_usd: minMcap } : {}),
      ...(maxMcap != null ? { max_mcap_usd: maxMcap } : {}),
      ...(minAge != null ? { min_age_minutes: minAge } : {}),
      ...(maxAge != null ? { max_age_minutes: maxAge } : {}),
      ...(v[F.after_id] ? { after_id: v[F.after_id] } : {}),
      ...(maxEvents != null ? { maxEvents } : {}),
      ...(reconnect
        ? {
            reconnect,
            ...(maxReconnects != null ? { maxReconnects } : {}),
            onReconnect: (info: HaccStreamReconnect) => writeReconnect(ctx, info),
          }
        : {}),
    })) {
      writeStreamEvent(ctx, event)
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

/** A reconnect, on stderr so stdout stays one event per line. */
function writeReconnect(ctx: CommandContext, info: HaccStreamReconnect): void {
  const why = info.error ? terminalText(info.error.message) : "stream ended"
  ctx.deps.stderr.write(
    `[reconnect] attempt=${info.attempt} after_id=${haccCell(info.after_id)} wait=${info.delay_ms / 1000}s reason=${why}\n`,
  )
}

/** One stream event: a JSON line under --json, else a tagged line (errors on stderr). */
export function writeStreamEvent(ctx: CommandContext, event: HaccSignalStreamEvent): void {
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(event)}\n`)
  } else if (event.type === "signal") {
    const s = event.signal
    ctx.deps.stdout.write(
      `[signal] id=${haccCell(event.id ?? s.id)} chain=${haccCell(s.chain ?? s.asset_chain)} pattern=${haccCell(s.pattern)} ` +
        `symbol=${haccCell(s.symbol ?? s.asset_symbol)} asset=${haccCell(s.asset_address ?? s.mint ?? s.asset_id)} ` +
        `cluster=${haccCell(s.cluster_id)} cluster_size=${haccCell(s.cluster_size)} score_1h=${haccCell(s.score_1h)}` +
        `${contextFields(s)}\n`,
    )
  } else if (event.type === "score") {
    ctx.deps.stdout.write(
      `[score] signal=${haccCell(event.signal_id)} score_1h=${haccCell(event.score_1h)} score_24h=${haccCell(event.score_24h)}\n`,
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

function share(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(0)}%` : "-"
}

export async function signalsHealth(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return streamUsage(ctx, `${parsed.error}\n${HEALTH_USAGE}`)
  if (parsed.positionals.length) return streamUsage(ctx, HEALTH_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: Row
  try {
    body = await hacc.signals.health()
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    return 0
  }
  const failures = Array.isArray(body.failures) ? body.failures.map(object) : []
  const invariants = Array.isArray(body.invariants) ? body.invariants.length : 0
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Healthy", body.ok === true ? "yes" : "no"],
      ["Computed", text(body.computed_at)],
      ["Stale", bool(body.stale)],
      ["Red invariants", `${failures.length} of ${invariants}`],
    ],
    "hacc signal health",
  )
  if (failures.length) {
    ctx.deps.stdout.write("\n")
    writeDataTable(
      ctx.deps,
      "stdout",
      ["Invariant", "Scope", "Value", "Limit"],
      failures.map((f) => [text(f.invariant), text(f.scope), haccCell(f.value), haccCell(f.threshold)]),
      [{}, {}, {}, {}],
    )
  }
  const patterns = Array.isArray(body.patterns) ? body.patterns.map(object) : []
  if (patterns.length) {
    ctx.deps.stdout.write("\n")
    writeDataTable(
      ctx.deps,
      "stdout",
      ["Pattern", "Chain", "Kind", "Rows 24h", "Mints", "Rows/mint", "Tradeable", "Scored", "Newest s"],
      patterns.map((r) => [
        text(r.pattern),
        text(r.chain),
        text(r.kind),
        haccCell(r.rows_24h),
        haccCell(r.distinct_mints),
        typeof r.rows_per_mint === "number" ? r.rows_per_mint.toFixed(2) : "-",
        share(r.tradeable_share),
        share(r.scored_share),
        haccCell(r.newest_age_s === null || r.newest_age_s === undefined ? null : Math.round(Number(r.newest_age_s))),
      ]),
      Array.from({ length: 9 }, () => ({})),
    )
  }
  return 0
}
