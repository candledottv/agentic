/**
 * `candle data`: hacc's history as Parquet files, one per settled UTC day, or per UTC hour for the
 * flow tape. `list` prints the manifest for the plan's window with each column's `known_at`; `pull`
 * downloads one dataset's files for a chain into
 * `<out>/<dataset>/<schema_version>/<chain>/<day or hour>.parquet`. Hour files are `data-hours.ts`.
 *
 * A day pull hashes every local file first and asks hacc only for the days that are missing or do not
 * match the manifest's sha256, so a rerun on a complete folder sends the manifest request and
 * nothing else, and never spends hacc's 3-a-day issue guard. Each download is checked against the
 * manifest; a cut-off or mismatched one is fetched once more before that day fails. A file is
 * written beside its target and renamed into place only once it matches, and a damaged copy the
 * pull cannot replace is removed, so every file a pull leaves at a day's path matches the manifest.
 */
import { mkdir, open, rename, rm } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import {
  HACC_CHAINS,
  HACC_DATASETS,
  HACC_HOUR_DATASETS,
  HaccApiError,
  type HaccClient,
  type HaccDatasetFile,
  type HaccDatasetHourManifest,
  type HaccDatasetManifest,
  isHaccChain,
} from "../../../sdk/src/hacc"
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeFields, writeHeading, writeTable } from "../human-output"
import { notice } from "../presentation"
import { terminalText, writeUsageFailure } from "../render"
import {
  count,
  type FileFailure,
  failureOf,
  fileSha256,
  filesFor,
  publishedEntry,
  refusesAccount,
  size,
  writeSchemas,
} from "./data-files"
import { HOURS_USAGE, hourRange, pullHours } from "./data-hours"
import { haccCell, handleHaccFailure, resolveHaccClient } from "./hacc-support"

const CHAINS = HACC_CHAINS.join("|")

const isHourDataset = (name: string | undefined) =>
  (HACC_HOUR_DATASETS as readonly (string | undefined)[]).includes(name)
const DAY_DATASETS = HACC_DATASETS.filter((name) => !isHourDataset(name))

export const DATA_USAGE = {
  list: `Usage: candle data list [--dataset <${HACC_DATASETS.join("|")}>] [--chain ${CHAINS}] [--period day|hour]`,
  pull: `Usage: candle data pull --dataset <${DAY_DATASETS.join("|")}> --chain ${CHAINS} --days <n> --out <dir>\n${HOURS_USAGE}`,
} as const

const DATASET_NAME = /^[a-z][a-z0-9_]{0,31}$/
const DAY_MS = 86_400_000

/** Errors worth one more request: the body was cut off, stalled or damaged, or hacc failed. */
const RETRYABLE = new Set([
  "DATASET_SHA256_MISMATCH",
  "DOWNLOAD_INTERRUPTED",
  "DOWNLOAD_STALLED",
  "NETWORK_ERROR",
  "TIMEOUT",
])
const ATTEMPTS = 2

function usage(ctx: CommandContext, message: string): number {
  writeUsageFailure(ctx.deps, message, ctx.json)
  return 2
}

const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10)

export async function dataList(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--dataset", "--chain", "--period"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${DATA_USAGE.list}`)
  const dataset = parsed.values["--dataset"]
  const chain = parsed.values["--chain"]
  const period = parsed.values["--period"] ?? (isHourDataset(dataset) ? "hour" : "day")
  if (parsed.positionals.length || (dataset !== undefined && !DATASET_NAME.test(dataset)))
    return usage(ctx, DATA_USAGE.list)
  if ((chain !== undefined && !isHaccChain(chain)) || (period !== "day" && period !== "hour"))
    return usage(ctx, DATA_USAGE.list)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  const filter = { ...(dataset !== undefined ? { dataset } : {}), ...(chain !== undefined ? { chain } : {}) }
  let manifest: HaccDatasetManifest | HaccDatasetHourManifest
  try {
    manifest = period === "hour" ? await hacc.datasets.hours(filter) : await hacc.datasets.list(filter)
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(manifest)}\n`)
    return 0
  }
  const hourly = "newest_hour" in manifest
  const hourDatasets = "hour_datasets" in manifest ? manifest.hour_datasets?.datasets : undefined
  writeFields(ctx.deps, "stdout", [
    ["Plan", `${haccCell(manifest.plan)}, ${haccCell(manifest.window_days)}-day window`],
    "newest_hour" in manifest
      ? ["Hours", `${haccCell(manifest.oldest_day)} to ${haccCell(manifest.newest_hour)} (UTC), one file an hour`]
      : ["Days", `${haccCell(manifest.oldest_day)} to ${haccCell(manifest.newest_settled_day)}`],
    ["Issue guard", `each file ${haccCell(manifest.issues_per_file_per_day)} times per account per UTC day`],
    ["Export pages", `${haccCell(manifest.export_pages_spent)} spent by downloads`],
    ...(hourDatasets?.length
      ? ([["Hour files", `${haccCell(hourDatasets.join(", "))}: candle data list --period hour`]] as const)
      : []),
  ])
  const rows: string[][] = []
  for (const d of manifest.datasets) {
    for (const c of chain ? [chain] : d.chains) {
      const files = (d.files as Array<(typeof d.files)[number]>).filter((f) => f.chain === c)
      const times = files.map((f) => ("hour" in f ? f.hour : f.day)).sort()
      rows.push([
        haccCell(d.dataset),
        [...new Set(files.map((f) => f.schema_version))].join(", ") || haccCell(d.schema_version),
        haccCell(c),
        count(files.length),
        times.length ? `${times[0]} to ${times.at(-1)}` : "-",
        count(files.reduce((n, f) => n + f.rows, 0)),
        size(files.reduce((n, f) => n + f.bytes, 0)),
      ])
    }
  }
  ctx.deps.stdout.write("\n")
  writeTable(
    ctx.deps,
    "stdout",
    ["Dataset", "Version", "Chain", "Files", hourly ? "Hours" : "Days", "Rows", "Size"],
    rows,
    [{}, { priority: 2 }, {}, {}, { priority: 3 }, { priority: 1 }, { priority: 4 }],
  )
  if (dataset !== undefined) {
    for (const d of manifest.datasets) {
      if (d.versions?.length) {
        writeHeading(ctx.deps, "stdout", `${terminalText(d.dataset)} versions`)
        for (const v of d.versions)
          writeFields(ctx.deps, "stdout", [
            ["Version", `${haccCell(v.schema_version)} (${haccCell(v.status)})`],
            ["Published", haccCell(v.first_published_at)],
            ...(v.superseded_at ? ([["Superseded", haccCell(v.superseded_at)]] as const) : []),
            ...(v.removed_after ? ([["Removed after", haccCell(v.removed_after)]] as const) : []),
            ...(v.reason ? ([["Why", haccCell(v.reason)]] as const) : []),
          ])
      }
      writeHeading(ctx.deps, "stdout", `${terminalText(d.dataset)} columns (event: ${haccCell(d.event_column)})`)
      writeTable(
        ctx.deps,
        "stdout",
        ["Column", "Type", "Known at", "Feature"],
        d.columns.map((c) => [haccCell(c.name), haccCell(c.type), haccCell(c.known_at), c.feature ? "yes" : "no"]),
        [{ id: true }, { priority: 1 }, {}, {}],
      )
    }
  }
  if (typeof manifest.note === "string") notice(ctx.deps, "stdout", "note", terminalText(manifest.note))
  return 0
}

type Result = "present" | "fetched" | "repaired" | "failed"

interface DayResult {
  day: string
  schema_version: string
  path: string
  rows: number
  bytes: number
  sha256: string
  result: Result
  requests: number
  removed_damaged_copy?: true
  error?: FileFailure
}

async function writeVerified(path: string, data: Uint8Array, sha256: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const partial = `${path}.partial`
  try {
    const fh = await open(partial, "w")
    try {
      await fh.writeFile(data)
      await fh.sync()
    } finally {
      await fh.close()
    }
    if ((await fileSha256(partial)) !== sha256) {
      throw new HaccApiError(`The copy written to ${partial} does not match its sha256.`, 0, "LOCAL_WRITE_MISMATCH")
    }
    await rename(partial, path)
  } finally {
    await rm(partial, { force: true })
  }
}

async function pullDay(
  hacc: HaccClient,
  dataset: string,
  file: HaccDatasetFile,
  path: string,
): Promise<{ result: DayResult; stop: boolean }> {
  const base = {
    day: file.day,
    schema_version: file.schema_version,
    path,
    rows: file.rows,
    bytes: file.bytes,
    sha256: file.sha256,
  }
  const local = await fileSha256(path)
  if (local === file.sha256) return { result: { ...base, result: "present", requests: 0 }, stop: false }
  let requests = 0
  for (;;) {
    requests++
    try {
      const got = await hacc.datasets.download({
        dataset,
        chain: file.chain,
        day: file.day,
        schema_version: file.schema_version,
        sha256: file.sha256,
      })
      await writeVerified(path, got.data, file.sha256)
      return { result: { ...base, result: local === null ? "fetched" : "repaired", requests }, stop: false }
    } catch (err) {
      const retry = err instanceof HaccApiError && (RETRYABLE.has(err.code) || err.status >= 500)
      if (retry && requests < ATTEMPTS) continue
      let removed = false
      if (local !== null) {
        await rm(path, { force: true })
        removed = true
      }
      return {
        result: {
          ...base,
          result: "failed",
          requests,
          ...(removed ? { removed_damaged_copy: true as const } : {}),
          error: failureOf(err),
        },
        stop: refusesAccount(err),
      }
    }
  }
}

const RESULT_TEXT: Record<Result, string> = {
  present: "already here",
  fetched: "fetched",
  repaired: "replaced a damaged copy",
  failed: "failed",
}

export async function dataPull(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--dataset", "--chain", "--days", "--hours", "--from", "--to", "--out"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${DATA_USAGE.pull}`)
  const dataset = parsed.values["--dataset"]
  const chain = parsed.values["--chain"]
  const out = parsed.values["--out"]
  const days = haccFlag("data pull --days", parsed.values["--days"])
  if (
    parsed.positionals.length ||
    dataset === undefined ||
    !DATASET_NAME.test(dataset) ||
    chain === undefined ||
    !isHaccChain(chain) ||
    out === undefined ||
    !out.trim() ||
    days === null
  )
    return usage(ctx, DATA_USAGE.pull)
  const range = hourRange(parsed.values)
  if (range === null || (range === undefined) === (days === undefined)) return usage(ctx, DATA_USAGE.pull)
  if (range === undefined && isHourDataset(dataset))
    return usage(ctx, `${dataset} is one file per hour: ask for --hours <n> or --from <hour>.\n${HOURS_USAGE}`)
  if (range !== undefined && (DAY_DATASETS as readonly string[]).includes(dataset))
    return usage(ctx, `${dataset} is one file per day: ask for --days <n>.\n${DATA_USAGE.pull}`)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  const root = resolve(out)
  if (range !== undefined) return pullHours(ctx, hacc, { dataset, chain, root, range })
  if (days === undefined) return usage(ctx, DATA_USAGE.pull)
  let manifest: HaccDatasetManifest
  try {
    manifest = await hacc.datasets.list({ dataset, chain })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  const entry = publishedEntry(ctx, manifest.datasets, dataset, chain)
  if (!entry) return 1
  const to = manifest.newest_settled_day
  const from = addDays(to, -(days - 1))
  const windowStart = typeof manifest.oldest_day === "string" && manifest.oldest_day > from ? manifest.oldest_day : from
  const files = filesFor(entry, chain, (f) => f.day, windowStart, to)
  const folder = (version: string) => join(root, dataset, version, chain)
  const results: DayResult[] = []
  let stopped = false
  for (const file of files) {
    if (stopped) break
    const { result, stop } = await pullDay(
      hacc,
      dataset,
      file,
      join(folder(file.schema_version), `${file.day}.parquet`),
    )
    results.push(result)
    stopped = stop
  }
  await writeSchemas(
    root,
    entry,
    manifest.note,
    results.filter((r) => r.result !== "failed").map((r) => r.schema_version),
  )
  const listed = new Set(files.map((f) => f.day))
  const unlisted: string[] = []
  for (let day = from; day <= to; day = addDays(day, 1)) if (!listed.has(day)) unlisted.push(day)
  const outsideWindow = unlisted.filter((d) => typeof manifest.oldest_day === "string" && d < manifest.oldest_day)
  const unpublished = unlisted.filter((d) => !outsideWindow.includes(d))
  const failed = results.filter((r) => r.result === "failed")
  const skipped = files.length - results.length
  const requests = results.reduce((n, r) => n + r.requests, 0)
  const ok = failed.length === 0 && skipped === 0
  if (ctx.json) {
    ctx.deps.stdout.write(
      `${JSON.stringify({
        ok,
        dataset,
        chain,
        plan: manifest.plan,
        window_days: manifest.window_days,
        from,
        to,
        out: root,
        requests,
        files: results,
        not_attempted: files.slice(results.length).map((f) => f.day),
        outside_window: outsideWindow,
        not_published: unpublished,
      })}\n`,
    )
    return ok ? 0 : 1
  }
  writeFields(ctx.deps, "stdout", [
    ["Dataset", `${terminalText(dataset)} on ${chain}`],
    ["Days", `${from} to ${to} (${count(days)} asked, ${count(files.length)} published in your window)`],
    ["Folder", terminalText(files.length ? folder(entry.schema_version) : root)],
  ])
  if (results.length) {
    ctx.deps.stdout.write("\n")
    writeTable(
      ctx.deps,
      "stdout",
      ["Day", "Version", "Rows", "Size", "sha256", "Result"],
      results.map((r) => [
        r.day,
        terminalText(r.schema_version),
        count(r.rows),
        size(r.bytes),
        `${r.sha256.slice(0, 12)}...`,
        r.error ? `failed: ${terminalText(r.error.message)}` : RESULT_TEXT[r.result],
      ]),
      [{}, { priority: 2 }, { priority: 3 }, { priority: 4 }, { priority: 1 }, {}],
    )
  }
  const tally = (result: Result) => results.filter((r) => r.result === result).length
  ctx.deps.stdout.write(
    `\n${count(results.length - failed.length)} of ${count(files.length)} files match the manifest (${count(tally("fetched"))} fetched, ${count(tally("repaired"))} replaced, ${count(tally("present"))} already here, ${count(requests)} file requests)\n`,
  )
  const notes: string[] = []
  if (outsideWindow.length)
    notes.push(
      `${count(outsideWindow.length)} of the days asked are before ${manifest.oldest_day}, outside the ${manifest.window_days}-day window of the ${manifest.plan} plan.`,
    )
  if (unpublished.length)
    notes.push(
      `Not published: ${unpublished.join(", ")}. Day D publishes at D+2 00:40 UTC or later and is never rewritten.`,
    )
  if (skipped) notes.push(`Candle Data refused this account, so ${count(skipped)} more days were not asked for.`)
  if (failed.some((r) => r.removed_damaged_copy))
    notes.push("A local copy that did not match the manifest and could not be replaced was removed.")
  if (failed.length) notes.push("Run the same pull again: it asks only for the days that are still missing.")
  notes.push(
    `Downloads spend no export pages. hacc issues each file to an account at most ${haccCell(manifest.issues_per_file_per_day)} times a UTC day; a file already here costs none.`,
  )
  notice(ctx.deps, "stdout", ok ? "note" : "warning", notes.join(" "))
  return ok ? 0 : 1
}
