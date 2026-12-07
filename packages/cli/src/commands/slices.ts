/**
 * `candle slices` and `candle groups`: hacc custom wallet slices (a wallet list, or a typed predicate
 * over the point-in-time attributes) with their coverage, scorecard, backtest, live group and
 * stream, and hacc's wallet groups. A backtest spends one of the account's daily lab replays, a
 * scorecard read is a counted trial of the cube's round, and `live` follows the members.
 */
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import {
  HACC_CHAINS,
  HACC_GROUP_SORTS,
  HACC_GROUPS_LIMIT_MAX,
  HACC_NAME_MAX,
  HACC_SLICE_COVERAGE_MAX_DAYS,
  HACC_SLICE_WALLET_CAP,
  type HaccRecord,
  isHaccChain,
  isHaccGroupSort,
} from "../hacc"
import { haccFlag } from "../hacc-flags"
import { writeFields, writeTable } from "../human-output"
import { terminalText, writeUsageFailure } from "../render"
import {
  haccCell,
  haccClientFor,
  haccObject,
  handleHaccFailure,
  parseCsvList,
  parseStrictInt,
  resolveHaccClient,
} from "./hacc-support"
import { labConnection, labFailure, memberFee, replayOutput } from "./lab"
import { scorecardTable, writeStreamEvent } from "./signals"

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const GROUPS_DEFAULT_LIMIT = 50

export const SLICES_USAGE = {
  create:
    `Usage: candle slices create --name <name> --chain ${HACC_CHAINS.join("|")} ` +
    `(--wallets a,b,c | --wallets-file <path> | --where '<json predicate>')`,
  list: "Usage: candle slices list",
  get: "Usage: candle slices get <id> [--at <iso>]",
  coverage: `Usage: candle slices coverage <id> [--from <iso>] [--to <iso>] (at most ${HACC_SLICE_COVERAGE_MAX_DAYS} days)`,
  score: "Usage: candle slices score <id>",
  backtest:
    "Usage: candle slices backtest <id> --from <iso> --to <iso> " +
    "(--take-profit-pct n | --stop-loss-pct n | --max-hold-hours n | --exit '<json>') " +
    "[--entry '<json>'] [--fee-bps n] [--slippage-bps n] [--no-wait]",
  live: "Usage: candle slices live <id> [--group-name <name>]",
  stream: `Usage: candle slices stream <id> [--chain ${HACC_CHAINS.join("|")}] [--min-score <0-1>] [--after-id <id>] [--max-events n]`,
  delete: "Usage: candle slices delete <id>",
} as const
const GROUPS_LIST_USAGE = `Usage: candle groups list [--q <text>] [--sort ${HACC_GROUP_SORTS.join("|")}] [--limit 1-${HACC_GROUPS_LIMIT_MAX}] [--offset n]`
const GROUPS_GET_USAGE = "Usage: candle groups get <id>"
const GROUPS_MINE_USAGE = "Usage: candle groups mine"

function usage(ctx: CommandContext, message: string): number {
  writeUsageFailure(ctx.deps, message, ctx.json)
  return 2
}

function sliceId(positionals: string[]): number | undefined {
  if (positionals.length !== 1) return undefined
  return parseStrictInt(positionals[0], 1, Number.MAX_SAFE_INTEGER) ?? undefined
}

function jsonFlag(raw: string | undefined): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function share(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : "-"
}

function writeJson(ctx: CommandContext, body: unknown): void {
  ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
}

function sliceFields(slice: HaccRecord): Array<[string, string]> {
  return [
    ["Slice", haccCell(slice.id)],
    ["Name", haccCell(slice.name)],
    ["Chain", haccCell(slice.chain)],
    ["Kind", haccCell(slice.kind)],
    ...(slice.predicate ? [["Predicate", haccCell(slice.predicate)] as [string, string]] : []),
    ["Live group", haccCell(slice.group_id)],
    ["Created", haccCell(slice.created_at)],
  ]
}

function writeCoverage(ctx: CommandContext, report: HaccRecord, title: string): void {
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Members", haccCell(report.members)],
      ["Known to hacc", haccCell(report.known_members)],
      ["Mean coverage", share(report.mean_coverage)],
      ["Basis", haccCell(report.coverage_basis)],
    ],
    title,
  )
  const days = Array.isArray(report.coverage) ? report.coverage.map(haccObject) : []
  if (days.length) {
    ctx.deps.stdout.write("\n")
    writeTable(
      ctx.deps,
      "stdout",
      ["Day", "Members", "Ingested", "Share"],
      days.map((d) => [haccCell(d.day), haccCell(d.members), haccCell(d.ingested), share(d.share)]),
      [{}, {}, {}, {}],
    )
  }
}

export async function slicesCreate(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--name", "--chain", "--wallets", "--wallets-file", "--where"],
    pathFlags: ["--wallets-file"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SLICES_USAGE.create}`)
  const v = parsed.values
  const name = v["--name"]?.trim()
  const chain = v["--chain"]
  const sources = ["--wallets", "--wallets-file", "--where"].filter((f) => v[f] !== undefined)
  if (
    parsed.positionals.length ||
    !name ||
    name.length > HACC_NAME_MAX ||
    !chain ||
    !isHaccChain(chain) ||
    sources.length !== 1
  )
    return usage(ctx, SLICES_USAGE.create)
  let wallets: string[] | undefined
  let where: unknown
  if (v["--where"] !== undefined) {
    where = jsonFlag(v["--where"])
    if (!Array.isArray(where))
      return usage(ctx, `--where takes a JSON predicate such as '[">=","win_rate_lb_30d",0.6]'.`)
  } else {
    let raw = v["--wallets"] ?? ""
    if (v["--wallets-file"] !== undefined) {
      try {
        raw = await ctx.deps.readFile(v["--wallets-file"])
      } catch {
        return usage(ctx, "--wallets-file must name a readable file of addresses, one per line or comma separated.")
      }
    }
    wallets = [...new Set(parseCsvList(raw.replace(/\s+/g, ",")))]
    if (!wallets.length || wallets.length > HACC_SLICE_WALLET_CAP)
      return usage(ctx, `A wallet slice holds 1 to ${HACC_SLICE_WALLET_CAP} addresses.\n${SLICES_USAGE.create}`)
  }
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.slices.create(wallets ? { name, chain, wallets } : { name, chain, where })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    writeJson(ctx, body)
    return 0
  }
  writeFields(
    ctx.deps,
    "stdout",
    [...sliceFields(haccObject(body.slice)), ["Members now", haccCell(body.members_now)]],
    "Slice created",
  )
  const report = haccObject(body.report)
  if (Object.keys(report).length) {
    ctx.deps.stdout.write("\n")
    writeCoverage(ctx, report, "Coverage, last 14 days")
  }
  return 0
}

export async function slicesList(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed || parsed.positionals.length) return usage(ctx, SLICES_USAGE.list)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.slices.list()
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    writeJson(ctx, body)
    return 0
  }
  const slices = Array.isArray(body.slices) ? body.slices.map(haccObject) : []
  if (!slices.length) {
    ctx.deps.stdout.write("No slices yet: candle slices create makes one.\n")
    return 0
  }
  writeTable(
    ctx.deps,
    "stdout",
    ["Id", "Name", "Chain", "Kind", "Members", "Live group", "Created"],
    slices.map((s) => [
      haccCell(s.id),
      haccCell(s.name),
      haccCell(s.chain),
      haccCell(s.kind),
      haccCell(s.members),
      haccCell(s.group_id),
      haccCell(s.created_at),
    ]),
    Array.from({ length: 7 }, () => ({})),
  )
  return 0
}

export async function slicesGet(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--at"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SLICES_USAGE.get}`)
  const id = sliceId(parsed.positionals)
  const at = parsed.values["--at"]
  if (id === undefined || (at !== undefined && !ISO.test(at))) return usage(ctx, SLICES_USAGE.get)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.slices.get(id, at ? { at } : {})
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    writeJson(ctx, body)
    return 0
  }
  const members = Array.isArray(body.members) ? body.members.map(haccObject) : []
  writeFields(
    ctx.deps,
    "stdout",
    [...sliceFields(haccObject(body.slice)), ["As of", haccCell(body.as_of)], ["Members", String(members.length)]],
    "Slice",
  )
  if (members.length) {
    ctx.deps.stdout.write("\n")
    for (const m of members) ctx.deps.stdout.write(`${haccCell(m.address)}\n`)
  }
  return 0
}

export async function slicesCoverage(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--from", "--to"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SLICES_USAGE.coverage}`)
  const id = sliceId(parsed.positionals)
  const { "--from": from, "--to": to } = parsed.values
  if (id === undefined || (from !== undefined && !ISO.test(from)) || (to !== undefined && !ISO.test(to)))
    return usage(ctx, SLICES_USAGE.coverage)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.slices.coverage(id, { ...(from ? { from } : {}), ...(to ? { to } : {}) })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) writeJson(ctx, body)
  else
    writeCoverage(ctx, haccObject(body.report), `Slice ${id} coverage, ${haccCell(body.from)} to ${haccCell(body.to)}`)
  return 0
}

export async function slicesScore(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SLICES_USAGE.score}`)
  const id = sliceId(parsed.positionals)
  if (id === undefined) return usage(ctx, SLICES_USAGE.score)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.slices.scorecard(id)
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    writeJson(ctx, body)
    return 0
  }
  const round = haccObject(body.round)
  const trials = haccObject(body.trials)
  const discovery = haccObject(round.discovery)
  const confirmation = haccObject(round.confirmation)
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Slice", haccCell(body.slice_id)],
      ["Read", haccCell(body.read_id)],
      ["Round", haccCell(round.round)],
      ["Discovery week", `${haccCell(discovery.from)} to ${haccCell(discovery.to)}`],
      ["Confirmation week", `${haccCell(confirmation.from)} to ${haccCell(confirmation.to)}`],
      ["Rows read", haccCell(body.rows_read)],
      [
        "Trials",
        `${haccCell(trials.total)} (cube ${haccCell(trials.cube)}, earlier slice reads ${haccCell(trials.slice_reads_before)}, this read ${haccCell(trials.this_read)})`,
      ],
    ],
    "Slice scorecard",
  )
  const cells = Array.isArray(body.cells) ? body.cells.map(haccObject) : []
  ctx.deps.stdout.write("\n")
  if (!cells.length) ctx.deps.stdout.write("No cells: the slice's members emitted no scored signals this round.\n")
  else scorecardTable(ctx, cells, false)
  return 0
}

export async function slicesBacktest(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: [
      "--from",
      "--to",
      "--take-profit-pct",
      "--stop-loss-pct",
      "--max-hold-hours",
      "--exit",
      "--entry",
      "--fee-bps",
      "--slippage-bps",
    ],
    booleanFlags: ["--no-wait"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SLICES_USAGE.backtest}`)
  const v = parsed.values
  const id = sliceId(parsed.positionals)
  const from = v["--from"]
  const to = v["--to"]
  if (id === undefined || !from || !to || !ISO.test(from) || !ISO.test(to) || !(Date.parse(to) > Date.parse(from)))
    return usage(ctx, SLICES_USAGE.backtest)
  const takeProfit = haccFlag("slices backtest --take-profit-pct", v["--take-profit-pct"])
  const stopLoss = haccFlag("slices backtest --stop-loss-pct", v["--stop-loss-pct"])
  const maxHold = haccFlag("slices backtest --max-hold-hours", v["--max-hold-hours"])
  const fee = haccFlag("slices backtest --fee-bps", v["--fee-bps"])
  const slippage = haccFlag("slices backtest --slippage-bps", v["--slippage-bps"])
  const exitJson = jsonFlag(v["--exit"])
  const entry = jsonFlag(v["--entry"])
  const exitFlags = [takeProfit, stopLoss, maxHold].some((n) => n !== undefined)
  if (takeProfit === null || stopLoss === null || maxHold === null || fee === null || slippage === null)
    return usage(ctx, SLICES_USAGE.backtest)
  if (exitFlags === (v["--exit"] !== undefined))
    return usage(ctx, `Give the exit as flags or as --exit '<json>', one of the two.\n${SLICES_USAGE.backtest}`)
  const record = (x: unknown) => x !== null && typeof x === "object" && !Array.isArray(x)
  if ((v["--exit"] !== undefined && !record(exitJson)) || (v["--entry"] !== undefined && !record(entry)))
    return usage(ctx, `--exit and --entry take JSON objects.\n${SLICES_USAGE.backtest}`)
  const exit: HaccRecord = exitFlags
    ? {
        ...(takeProfit !== undefined ? { take_profit_pct: takeProfit } : {}),
        ...(stopLoss !== undefined ? { stop_loss_pct: stopLoss } : {}),
        ...(maxHold !== undefined ? { max_hold_hours: maxHold } : {}),
      }
    : (exitJson as HaccRecord)

  const connected = await labConnection(ctx)
  if (!connected) return 1
  const hacc = haccClientFor(ctx, connected.apiKey)
  if (!hacc) return 1
  const feeBps = fee ?? (await memberFee(ctx, connected.apiKey))
  let started: HaccRecord
  try {
    started = await hacc.slices.backtest(id, {
      from,
      to,
      exit,
      ...(entry !== undefined ? { entry: entry as HaccRecord } : {}),
      ...(feeBps !== undefined
        ? {
            cost: { fee_bps_per_side: feeBps, ...(slippage !== undefined ? { slippage_bps_per_side: slippage } : {}) },
          }
        : {}),
    })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  const jobId = started.job_id
  if (parsed.booleans.has("--no-wait") || (typeof jobId !== "number" && typeof jobId !== "string")) {
    if (ctx.json) writeJson(ctx, started)
    else
      writeFields(ctx.deps, "stdout", [
        ["Job", haccCell(jobId)],
        ["Slice", haccCell(started.slice_id)],
        ["Read it with", `candle lab replay get ${haccCell(jobId)}`],
      ])
    return 0
  }
  const result = await connected.lab.waitForReplay(jobId)
  if (!result.ok) return labFailure(result, ctx)
  const code = replayOutput(result.body, ctx)
  if (!ctx.json) {
    for (const report of Array.isArray(haccObject(result.body.result).slices)
      ? (haccObject(result.body.result).slices as unknown[]).map(haccObject)
      : []) {
      ctx.deps.stdout.write("\n")
      writeCoverage(ctx, report, `Slice ${haccCell(report.id)} coverage over the backtest`)
    }
  }
  return code
}

export async function slicesLive(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--group-name"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SLICES_USAGE.live}`)
  const id = sliceId(parsed.positionals)
  const groupName = parsed.values["--group-name"]?.trim()
  if (
    id === undefined ||
    (parsed.values["--group-name"] !== undefined && (!groupName || groupName.length > HACC_NAME_MAX))
  )
    return usage(ctx, SLICES_USAGE.live)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.slices.live(id, groupName ? { group_name: groupName } : {})
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    writeJson(ctx, body)
    return 0
  }
  const follows = haccObject(body.follows)
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Slice", haccCell(body.slice_id)],
      ["Group", haccCell(body.group_id)],
      ["As of", haccCell(body.as_of)],
      ["Members", haccCell(Array.isArray(body.members) ? body.members.length : body.members)],
      ["Following live", haccCell(follows.live)],
      ["Paused", haccCell(follows.paused)],
      ["Already followed", haccCell(follows.already)],
      ["Refused", haccCell(follows.refused)],
      ["Not followed (cap)", haccCell(follows.not_followed)],
      ...(body.follow_cap ? [["Follow cap", haccCell(body.follow_cap)] as [string, string]] : []),
    ],
    "Slice live",
  )
  ctx.deps.stdout.write(`\nIts signals arrive on candle slices stream ${id}.\n`)
  return 0
}

export async function slicesStream(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain", "--min-score", "--after-id", "--max-events"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SLICES_USAGE.stream}`)
  const v = parsed.values
  const id = sliceId(parsed.positionals)
  const chain = v["--chain"]
  const minScore = haccFlag("slices stream --min-score", v["--min-score"])
  const maxEvents = haccFlag("slices stream --max-events", v["--max-events"])
  if (id === undefined || (chain !== undefined && !isHaccChain(chain)) || minScore === null || maxEvents === null)
    return usage(ctx, SLICES_USAGE.stream)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    for await (const event of hacc.slices.stream(id, {
      ...(chain !== undefined ? { chain } : {}),
      ...(minScore !== undefined ? { min_score_1h: minScore } : {}),
      ...(v["--after-id"] ? { after_id: v["--after-id"] } : {}),
      ...(maxEvents !== undefined ? { maxEvents } : {}),
    }))
      writeStreamEvent(ctx, event)
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function slicesDelete(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${SLICES_USAGE.delete}`)
  const id = sliceId(parsed.positionals)
  if (id === undefined) return usage(ctx, SLICES_USAGE.delete)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.slices.delete(id)
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) writeJson(ctx, body)
  else ctx.deps.stdout.write(`Slice ${id} deleted.\n`)
  return 0
}

export async function groupsList(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--q", "--sort", "--limit", "--offset"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${GROUPS_LIST_USAGE}`)
  const v = parsed.values
  const q = v["--q"]?.trim()
  const sort = v["--sort"]
  const limit = haccFlag("groups list --limit", v["--limit"])
  const offset = haccFlag("groups list --offset", v["--offset"])
  if (
    parsed.positionals.length ||
    (v["--q"] !== undefined && (!q || q.length > HACC_NAME_MAX)) ||
    (sort !== undefined && !isHaccGroupSort(sort)) ||
    limit === null ||
    offset === null
  )
    return usage(ctx, GROUPS_LIST_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.groups.list({
      ...(q ? { q } : {}),
      ...(sort !== undefined ? { sort } : {}),
      limit: limit ?? GROUPS_DEFAULT_LIMIT,
      ...(offset !== undefined ? { offset } : {}),
    })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    writeJson(ctx, body)
    return 0
  }
  const groups = Array.isArray(body.groups) ? body.groups.map(haccObject) : []
  if (!groups.length) {
    ctx.deps.stdout.write("No groups matched.\n")
    return 0
  }
  writeTable(
    ctx.deps,
    "stdout",
    ["Id", "Name", "Kind", "Wallets", "Visibility", "Last added"],
    groups.map((g) => [
      haccCell(g.id),
      haccCell(g.name),
      haccCell(g.kind),
      haccCell(g.wallet_count),
      haccCell(g.visibility),
      haccCell(g.last_added_at),
    ]),
    Array.from({ length: 6 }, () => ({})),
  )
  if (groups.length === (limit ?? GROUPS_DEFAULT_LIMIT))
    ctx.deps.stdout.write(`\nMore may follow: --offset ${(offset ?? 0) + groups.length}.\n`)
  return 0
}

export async function groupsMine(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${GROUPS_MINE_USAGE}`)
  if (parsed.positionals.length) return usage(ctx, GROUPS_MINE_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.groups.mine()
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    writeJson(ctx, body)
    return 0
  }
  const groups = Array.isArray(body.groups) ? body.groups.map(haccObject) : []
  if (!groups.length) {
    ctx.deps.stdout.write("No user groups yet; candle slices live <id> saves a slice as one.\n")
    return 0
  }
  writeTable(
    ctx.deps,
    "stdout",
    ["Id", "Name", "Wallets", "Created", "Description"],
    groups.map((g) => [
      haccCell(g.id),
      haccCell(g.name),
      haccCell(Array.isArray(g.wallets) ? g.wallets.length : undefined),
      haccCell(g.created_at),
      haccCell(g.description),
    ]),
    Array.from({ length: 5 }, () => ({})),
  )
  return 0
}

export async function groupsGet(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${GROUPS_GET_USAGE}`)
  const id = sliceId(parsed.positionals)
  if (id === undefined) return usage(ctx, GROUPS_GET_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let body: HaccRecord
  try {
    body = await hacc.groups.get(id)
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    writeJson(ctx, body)
    return 0
  }
  const group = Object.keys(haccObject(body.group)).length ? haccObject(body.group) : body
  const wallets = Array.isArray(body.wallets) ? body.wallets : Array.isArray(group.wallets) ? group.wallets : []
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Group", haccCell(group.id)],
      ["Name", haccCell(group.name)],
      ["Kind", haccCell(group.kind)],
      ["Visibility", haccCell(group.visibility)],
      ["Wallets", haccCell(group.wallet_count ?? wallets.length)],
      ["Created", haccCell(group.created_at)],
    ],
    "Wallet group",
  )
  if (wallets.length) {
    ctx.deps.stdout.write("\n")
    for (const w of wallets) {
      const row = haccObject(w)
      ctx.deps.stdout.write(`${terminalText(String(typeof w === "string" ? w : (row.address ?? row.wallet ?? "")))}\n`)
    }
  }
  return 0
}
