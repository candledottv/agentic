/**
 * `candle flow <top|token|recall>`: hacc's SOL census over every pool trade on the flow tape (Pro and
 * Max, Solana). Which tokens took SOL in and kept it, one token's hours, and SOL recall, read with
 * this profile's production agent key. Read-only GETs to Candle Data.
 */

import {
  HACC_FLOW_LIMIT_MAX,
  HACC_FLOW_PERIODS,
  HACC_FLOW_RECALL_MAX_DAYS,
  HACC_FLOW_TOKEN_MAX_DAYS,
  type HaccClient,
  type HaccFlowAge,
  type HaccFlowCensus,
  type HaccFlowCensusRow,
  type HaccFlowGaining,
  type HaccFlowPeggedReason,
  type HaccFlowPeriod,
  type HaccFlowRecall,
  type HaccFlowShares,
  type HaccFlowSplit,
  type HaccFlowToken,
} from "../../../sdk/src/hacc"
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeDataTable, writeFields, writeHeading } from "../human-output"
import { notice } from "../presentation"
import { writeUsageFailure } from "../render"
import { haccCell, handleHaccFailure, resolveHaccClient } from "./hacc-support"

const TOP_USAGE = `Usage: candle flow top [--period ${HACC_FLOW_PERIODS.join("|")}] [--start <YYYY-MM-DD, or YYYY-MM-DDTHH with --period hour>] [--limit 1-${HACC_FLOW_LIMIT_MAX}]`
const TOKEN_USAGE = `Usage: candle flow token <mint> [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] (at most ${HACC_FLOW_TOKEN_MAX_DAYS} days)`
const RECALL_USAGE = `Usage: candle flow recall [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>] (at most ${HACC_FLOW_RECALL_MAX_DAYS} days)`

/** `broad` is whether broad SOL is known: one token's can be while its range is provisional, when none of its own hours waits. */
const provisionalNote = (broad: boolean) =>
  `Provisional: an hour behind these numbers still values pools quoted in other tokens by a rate that can be wrong${broad ? "" : ", and does not name its wallets, so broad SOL and SOL recall are not known yet"}. Candle Data writes the numbers again once the hour is redone.`
const BROAD =
  "Accumulated is SOL that came in and stayed: the smaller of inflow (traders' buys minus their sells) and kept (pool reserve at the end minus the start). Broad is that less what the token's top wallet supplied; several wallets of one person count apart."

const AGES: Record<HaccFlowAge, string> = {
  under_1d: "under 1 day",
  "1d_7d": "1 to 7 days",
  "7d_30d": "7 to 30 days",
  over_30d: "over 30 days",
  unknown: "age unknown",
}

const PEGGED: Record<HaccFlowPeggedReason, string> = {
  stable: "a stablecoin or a share of a yield fund",
  staked_sol: "wrapped or staked SOL",
  other_chain: "another chain's coin",
  security: "a tokenized stock, fund or metal",
  leveraged: "a leveraged token or a perps pool share",
}

const count = (n: number) => n.toLocaleString("en-US")
/** Null is a figure hacc does not know yet, so never a 0. */
const sol = (n: number | null) =>
  n === null
    ? "-"
    : n.toLocaleString("en-US", {
        minimumFractionDigits: Math.abs(n) < 100 ? 2 : 0,
        maximumFractionDigits: Math.abs(n) < 100 ? 2 : 0,
      })
const share = (n: number | null) => (n === null ? "-" : `${(n * 100).toFixed(1)}%`)
const shareOf = (part: number | null, whole: number) => (part !== null && whole > 0 ? part / whole : null)
/** A UTC moment as hacc sent it, to the minute. */
const minute = (iso: string | null) => (iso === null ? null : haccCell(iso).replace("T", " ").slice(0, 16))

/** A token's age in its two largest units; null is an age hacc does not know. */
function age(seconds: number | null): string {
  if (seconds === null) return "unknown"
  const days = Math.floor(seconds / 86_400)
  const hours = Math.floor((seconds % 86_400) / 3_600)
  const minutes = Math.floor((seconds % 3_600) / 60)
  if (days >= 30) return `${count(days)} d`
  if (days > 0) return `${days} d ${hours} h`
  return hours > 0 ? `${hours} h ${minutes} m` : `${minutes} m`
}

function periodText(period: HaccFlowPeriod, start: string, end: string): string {
  if (period === "hour") return `the hour from ${minute(start)} UTC`
  const last = new Date(Date.parse(end) - 1).toISOString().slice(0, 10)
  return period === "day" ? `the UTC day ${start.slice(0, 10)}` : `the seven UTC days ${start.slice(0, 10)} to ${last}`
}

/** Above the figures as well as below them: a long table scrolls one of the two away. */
const provisionalField = (provisional: boolean, broad: boolean): Array<[string, string]> =>
  provisional
    ? [["Provisional", `yes: ${broad ? "" : "broad SOL is not known yet, and "}these numbers will be written again`]]
    : []

/** When a set's SOL came in: SOL recall over broad SOL, or over all of it, said so, while broad is not known. */
function splitField(s: HaccFlowSplit): [string, string] {
  const broad = s.broad_sol !== null
  const part = (known: number | null, all: number) =>
    share(s.broad_sol !== null ? shareOf(known, s.broad_sol) : shareOf(all, s.accumulated_sol))
  return [
    broad ? "SOL recall" : "After signal",
    `${part(s.broad_after_signal_sol, s.after_signal_sol)} of ${broad ? "broad SOL" : "all accumulated SOL, top wallets included,"} came in after Candle Data's first live signal on the token, ` +
      `${part(s.broad_before_signal_sol, s.before_signal_sol)} before that signal, ${part(s.broad_never_flagged_sol, s.never_flagged_sol)} on tokens never flagged.`,
  ]
}

/** The whole market behind a census: every token that accumulated any SOL, before the cut to its ranks. */
const marketField = (g: HaccFlowGaining): [string, string] => [
  "Whole market",
  `${sol(g.accumulated_sol)} SOL accumulated by ${count(g.tokens)} tokens${
    g.broad_sol === null
      ? ""
      : `, ${sol(g.broad_sol)} of it broad: one wallet a token supplied ${share(g.share_top_wallet)}`
  }`,
]

async function read<T>(
  ctx: CommandContext,
  call: (hacc: HaccClient) => Promise<T>,
  print: (body: T) => void,
): Promise<number> {
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await call(hacc)
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else print(body)
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

function usage(ctx: CommandContext, message: string): number {
  writeUsageFailure(ctx.deps, message, ctx.json)
  return 2
}

const days = (values: Record<string, string | undefined>) => ({
  ...(values["--from"] !== undefined ? { from: values["--from"] } : {}),
  ...(values["--to"] !== undefined ? { to: values["--to"] } : {}),
})

const isPeriod = (value: string): value is HaccFlowPeriod => (HACC_FLOW_PERIODS as readonly string[]).includes(value)

export async function flowTop(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--period", "--start", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${TOP_USAGE}`)
  const { "--period": period, "--start": start } = parsed.values
  const limit = haccFlag("flow top --limit", parsed.values["--limit"])
  if (parsed.positionals.length > 0 || limit === null || (period !== undefined && !isPeriod(period)))
    return usage(ctx, TOP_USAGE)
  return read(
    ctx,
    (hacc) =>
      hacc.flow.census({
        ...(period !== undefined ? { period } : {}),
        ...(start !== undefined ? { start } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    (body) => printCensus(ctx, body),
  )
}

function printCensus(ctx: CommandContext, body: HaccFlowCensus): void {
  const { totals, gaining, excluded } = body
  const broad = totals.broad_sol !== null
  ctx.deps.stdout.write(
    `SOL census for ${periodText(body.period, body.period_start, body.period_end)}: the top ${count(totals.tokens)} of ${count(gaining.tokens)} Solana tokens that took SOL in and kept it, by ${broad ? "broad" : "accumulated"} SOL.\n\n`,
  )
  writeFields(ctx.deps, "stdout", [
    ...provisionalField(body.provisional, broad),
    broad
      ? [
          "Broad",
          `${sol(totals.broad_sol)} of the ${sol(totals.accumulated_sol)} SOL those ${count(totals.tokens)} accumulated`,
        ]
      : ["Accumulated", `${sol(totals.accumulated_sol)} SOL in those ${count(totals.tokens)}`],
    marketField(gaining),
    splitField(totals),
    ["Flagged", `${count(totals.flagged_tokens)} of ${count(totals.tokens)} tokens`],
    [
      "Left out",
      `${count(excluded.pegged)} pegged (priced outside their pools), ${count(excluded.unpriced)} unpriced (an impossible size from a pool quoted in another token)`,
    ],
    ["Written", `${minute(body.computed_at)} UTC`],
    ...(body.missing_hours
      ? ([["Missing", `${count(body.missing_hours)} of its hours, which the source never published`]] as const)
      : []),
  ])
  ctx.deps.stdout.write("\n")
  if (body.rows.length === 0) ctx.deps.stdout.write("No token accumulated SOL in that period.\n")
  else {
    type Column = [header: string, cell: (row: HaccFlowCensusRow) => string, spec: { id?: boolean; priority?: number }]
    const afterSignal: Column = [
      "After signal",
      (r) =>
        r.first_signal_at === null ? "-" : sol(broad ? r.broad_after_signal_sol : r.accumulated_after_signal_sol),
      { priority: 9 },
    ]
    const accumulated = (priority?: number): Column => [
      "Accumulated",
      (r) => sol(r.accumulated_sol),
      priority === undefined ? {} : { priority },
    ]
    const columns: Column[] = [
      ["Rank", (r) => count(r.rank), {}],
      ["Token", (r) => haccCell(r.symbol), { priority: 10 }],
      ["Mint", (r) => haccCell(r.mint), { id: true }],
      ...(broad
        ? ([
            ["Broad", (r) => sol(r.broad_sol), {}],
            ["Top wallet", (r) => sol(r.top_wallet_sol), { priority: 11 }],
            afterSignal,
            accumulated(8),
          ] satisfies Column[])
        : [accumulated(), afterSignal]),
      ["Inflow", (r) => sol(r.inflow_sol), { priority: 3 }],
      ["Kept", (r) => sol(r.kept_sol), { priority: 2 }],
      ["Peak added", (r) => sol(r.peak_added_sol), { priority: 1 }],
      [body.period === "hour" ? "Buyers" : "Buyers (at least)", (r) => count(r.buyers), { priority: 5 }],
      ["Age", (r) => age(r.age_s), { priority: 7 }],
      ["Venue", (r) => haccCell(r.venue), { priority: 4 }],
      ["First signal (UTC)", (r) => minute(r.first_signal_at) ?? "never flagged", { priority: 6 }],
    ]
    writeDataTable(
      ctx.deps,
      "stdout",
      columns.map(([header]) => header),
      body.rows.map((row) => columns.map(([, cell]) => cell(row))),
      columns.map(([, , spec]) => spec),
    )
  }
  if (body.provisional) notice(ctx.deps, "stdout", "warning", provisionalNote(broad))
  notice(
    ctx.deps,
    "stdout",
    "note",
    `All figures are SOL. ${BROAD}${broad ? " Top wallet is the largest net buy of any one wallet, and can pass accumulated when others sold. After signal is the part of broad." : ""}${
      body.period === "hour"
        ? ""
        : " Buyers is a floor: the distinct buyers of the token's busiest hour, not of the whole period."
    }`,
  )
}

export async function flowToken(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--from", "--to"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${TOKEN_USAGE}`)
  const mint = parsed.positionals[0]
  if (mint === undefined || parsed.positionals.length > 1) return usage(ctx, TOKEN_USAGE)
  return read(
    ctx,
    (hacc) => hacc.flow.token(mint, days(parsed.values)),
    (body) => printToken(ctx, body),
  )
}

/** Less than this ranks nowhere in hacc's census; rounding can leave a token one wallet funded just above 0. */
const RANK_FLOOR_SOL = 0.01

/** Why a token the census does not exclude holds no place: no broad SOL alone does not mean one wallet funded it. */
function unplaced(t: NonNullable<HaccFlowToken["totals"]>, provisional: boolean): string {
  if (t.accumulated_sol < RANK_FLOOR_SOL) return `it kept less than ${RANK_FLOOR_SOL} SOL over these days`
  if (t.broad_sol !== null && t.broad_sol < RANK_FLOOR_SOL)
    return `one wallet's net buys cover all the SOL it kept over these days, to within ${RANK_FLOOR_SOL} SOL`
  const below = `it ranked below the top 100 of every hour, and below the top ${count(HACC_FLOW_LIMIT_MAX)} of every day and week, that starts in this range`
  return provisional ? `${below}, or a provisional period left it out as unpriced` : below
}

function printToken(ctx: CommandContext, body: HaccFlowToken): void {
  const t = body.totals
  const broad = t !== null && t.broad_sol !== null
  const sinceSignal = (all: number | null, after: number | null) =>
    `${sol(all)} SOL${body.first_signal_at === null ? "" : `, ${sol(after)} of it after the first signal`}`
  ctx.deps.stdout.write(
    `${body.symbol === null ? "" : `${haccCell(body.symbol)} `}${haccCell(body.mint)}, UTC days ${haccCell(body.from)} to ${haccCell(body.to)}.\n\n`,
  )
  writeFields(ctx.deps, "stdout", [
    ...provisionalField(body.provisional, broad),
    ["Launched", body.launched_at === null ? "age unknown" : `${minute(body.launched_at)} UTC`],
    ["First signal", body.first_signal_at === null ? "never flagged" : `${minute(body.first_signal_at)} UTC`],
    [
      "Launch census",
      body.in_launch_census
        ? `measured${body.low_start_runner === null ? "" : body.low_start_runner ? ", a low-start runner" : ", not a low-start runner"}`
        : "not measured",
    ],
    ...(body.excluded === null
      ? []
      : ([
          ["Left out", `the census leaves this token out: ${PEGGED[body.excluded] ?? haccCell(body.excluded)}`],
        ] as const)),
    ...(t === null
      ? []
      : ([
          ...(t.broad_sol === null
            ? ([["Broad", "not known yet: an hour the token traded in is provisional"]] as const)
            : ([
                ["Broad", sinceSignal(t.broad_sol, t.broad_after_signal_sol)],
                ["Top wallet", `${sol(t.top_wallet_sol)} SOL, the largest net buy of any one wallet`],
              ] as const)),
          ["Accumulated", sinceSignal(t.accumulated_sol, t.accumulated_after_signal_sol)],
          ["Inflow", `${sol(t.inflow_sol)} SOL of buys minus sells`],
          ["Kept", `${sol(t.kept_sol)} SOL more in its pools at the end, ${sol(t.peak_added_sol)} at the peak`],
          ["Liquidity", `${sol(t.lp_net_sol)} SOL added minus removed`],
        ] as const)),
  ])
  if (body.hours.length === 0)
    ctx.deps.stdout.write("\nNo hour in that range moved 5 SOL of trades or 2 SOL of reserve.\n")
  else {
    writeHeading(ctx.deps, "stdout", `Hours (UTC): ${count(body.hours.length)} with a row`)
    writeDataTable(
      ctx.deps,
      "stdout",
      ["Hour", "Inflow", "Kept", "Reserve", "Buys", "Sells", "LP net", "Buyers", "Sellers", "Trades", "Venue", "Cap"],
      body.hours.map((h) => [
        minute(h.hour) ?? "-",
        sol(h.inflow_sol),
        sol(h.kept_sol),
        sol(h.reserve_close_sol),
        sol(h.buy_sol),
        sol(h.sell_sol),
        sol(h.lp_add_sol - h.lp_remove_sol),
        count(h.buyers),
        count(h.sellers),
        count(h.trades),
        haccCell(h.venue),
        h.cap_close_sol === null ? "-" : sol(h.cap_close_sol),
      ]),
      [
        {},
        {},
        {},
        {},
        { priority: 6 },
        { priority: 5 },
        { priority: 4 },
        { priority: 8 },
        { priority: 3 },
        { priority: 7 },
        { priority: 2 },
        { priority: 1 },
      ],
    )
  }
  if (body.census.length > 0) {
    writeHeading(ctx.deps, "stdout", "Places in the census, newest first")
    writeDataTable(
      ctx.deps,
      "stdout",
      ["Period", "Start (UTC)", "Rank", "Broad", "After signal", "Accumulated", "After signal, all"],
      body.census.map((c) => [
        c.period,
        (c.period === "hour" ? minute(c.period_start) : haccCell(c.period_start).slice(0, 10)) ?? "-",
        count(c.rank),
        sol(c.broad_sol),
        c.first_signal_at === null ? "-" : sol(c.broad_after_signal_sol),
        sol(c.accumulated_sol),
        c.first_signal_at === null ? "-" : sol(c.accumulated_after_signal_sol),
      ]),
      [{}, {}, {}, {}, {}, { priority: 2 }, { priority: 1 }],
    )
  } else if (t !== null && body.excluded === null)
    ctx.deps.stdout.write(`\nNo place in the census: ${unplaced(t, body.provisional)}.\n`)
  if (body.provisional) notice(ctx.deps, "stdout", "warning", provisionalNote(broad))
  notice(
    ctx.deps,
    "stdout",
    "note",
    `All figures are SOL. ${BROAD} Only hours that moved at least 5 SOL of trades or 2 SOL of reserve have a row.`,
  )
}

export async function flowRecall(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--from", "--to"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${RECALL_USAGE}`)
  if (parsed.positionals.length > 0) return usage(ctx, RECALL_USAGE)
  return read(
    ctx,
    (hacc) => hacc.flow.recall(days(parsed.values)),
    (body) => printRecall(ctx, body),
  )
}

const SHARE_HEADERS = [
  "Tokens",
  "Flagged",
  "Broad",
  "SOL recall",
  "Before signal",
  "Never flagged",
  "Accumulated",
  "After signal, all",
  "Top wallet",
]
const shareCells = (s: HaccFlowShares) => [
  count(s.tokens),
  count(s.flagged_tokens),
  sol(s.broad_sol),
  share(s.share_after_signal),
  share(s.share_before_signal),
  share(s.share_never_flagged),
  sol(s.accumulated_sol),
  share(s.share_after_signal_all),
  share(s.share_top_wallet),
]
const SHARE_COLUMNS = [
  { priority: 1 },
  { priority: 2 },
  {},
  {},
  { priority: 3 },
  { priority: 5 },
  { priority: 4 },
  { priority: 7 },
  { priority: 6 },
]

function printRecall(ctx: CommandContext, body: HaccFlowRecall): void {
  const { overall } = body
  const broad = overall.broad_sol !== null
  ctx.deps.stdout.write(
    `SOL recall, UTC days ${haccCell(body.from)} to ${haccCell(body.to)}: ${broad ? (overall.share_after_signal === null ? "nothing accumulated" : share(overall.share_after_signal)) : "not known yet"}.\n\n`,
  )
  writeFields(ctx.deps, "stdout", [
    ...provisionalField(body.provisional, broad),
    [
      broad ? "Broad" : "Accumulated",
      `${broad ? `${sol(overall.broad_sol)} of the ${sol(overall.accumulated_sol)} SOL accumulated` : `${sol(overall.accumulated_sol)} SOL`} by each day's census tokens, ${count(overall.days)} of its days written`,
    ],
    marketField(overall.gaining),
    splitField(overall),
    ["Flagged", `${count(overall.flagged_tokens)} of ${count(overall.tokens)} token days`],
  ])
  for (const [title, label, rows] of [
    [
      "By token age at the end of each day",
      "Age",
      body.by_age.map((r) => [AGES[r.age] ?? haccCell(r.age), ...shareCells(r)]),
    ],
    ["By venue", "Venue", body.by_venue.map((r) => [haccCell(r.venue), ...shareCells(r)])],
    [
      "By day",
      "Day",
      body.days.map((r) => [
        `${haccCell(r.day)}${r.provisional ? " (provisional)" : ""}${r.missing_hours ? ` (${r.missing_hours} h missing)` : ""}`,
        ...shareCells(r),
      ]),
    ],
  ] as const) {
    if (rows.length === 0) continue
    writeHeading(ctx.deps, "stdout", title)
    writeDataTable(ctx.deps, "stdout", [label, ...SHARE_HEADERS], rows, [{}, ...SHARE_COLUMNS])
  }
  if (body.provisional) notice(ctx.deps, "stdout", "warning", provisionalNote(broad))
  notice(
    ctx.deps,
    "stdout",
    "note",
    "SOL recall is the share of the census tokens' broad SOL that came in after Candle Data's first live signal on the token. It can understate by up to 5 minutes of flow a token. Broad SOL is accumulated SOL less what each token's top wallet supplied; the last columns count all of it, and the part one wallet supplied. It is not `candle runners recall`, which counts launches: how many low-start runners Candle Data flagged in time.",
  )
}
