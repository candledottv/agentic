/**
 * `candle data`: hacc's settled history as Parquet day files. `list` prints the manifest for the
 * plan's window with each column's `known_at`; `pull` downloads one dataset's days for a chain into
 * `<out>/<dataset>/<schema_version>/<chain>/<day>.parquet`.
 *
 * A pull hashes every local file first and asks hacc only for the days that are missing or do not
 * match the manifest's sha256, so a rerun on a complete folder sends the manifest request and
 * nothing else, and never spends hacc's 3-a-day issue guard. Each download is checked against the
 * manifest; a cut-off or mismatched one is fetched once more before that day fails. A file is
 * written beside its target and renamed into place only once it matches, and a damaged copy the
 * pull cannot replace is removed, so every file a pull leaves at a day's path matches the manifest.
 */
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import {
  HACC_CHAINS,
  HACC_DATASETS,
  HaccApiError,
  type HaccChain,
  type HaccClient,
  type HaccDatasetEntry,
  type HaccDatasetFile,
  type HaccDatasetManifest,
  isHaccChain,
} from "../hacc"
import { haccFlag } from "../hacc-flags"
import { writeFields, writeHeading, writeTable } from "../human-output"
import { notice } from "../presentation"
import { terminalText, writeLocalFailure, writeUsageFailure } from "../render"
import { haccCell, handleHaccFailure, resolveHaccClient } from "./hacc-support"

const CHAINS = HACC_CHAINS.join("|")

export const DATA_USAGE = {
  list: `Usage: candle data list [--dataset <${HACC_DATASETS.join("|")}>] [--chain ${CHAINS}]`,
  pull: `Usage: candle data pull --dataset <${HACC_DATASETS.join("|")}> --chain ${CHAINS} --days <n> --out <dir>`,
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

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

const count = (n: number) => n.toLocaleString("en-US")

export async function dataList(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--dataset", "--chain"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${DATA_USAGE.list}`)
  const dataset = parsed.values["--dataset"]
  const chain = parsed.values["--chain"]
  if (parsed.positionals.length || (dataset !== undefined && !DATASET_NAME.test(dataset)))
    return usage(ctx, DATA_USAGE.list)
  if (chain !== undefined && !isHaccChain(chain)) return usage(ctx, DATA_USAGE.list)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let manifest: HaccDatasetManifest
  try {
    manifest = await hacc.datasets.list({
      ...(dataset !== undefined ? { dataset } : {}),
      ...(chain !== undefined ? { chain } : {}),
    })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(manifest)}\n`)
    return 0
  }
  writeFields(ctx.deps, "stdout", [
    ["Plan", `${haccCell(manifest.plan)}, ${haccCell(manifest.window_days)}-day window`],
    ["Days", `${haccCell(manifest.oldest_day)} to ${haccCell(manifest.newest_settled_day)}`],
    ["Issue guard", `each file ${haccCell(manifest.issues_per_file_per_day)} times per account per UTC day`],
    ["Export pages", `${haccCell(manifest.export_pages_spent)} spent by downloads`],
  ])
  const rows: string[][] = []
  for (const d of manifest.datasets) {
    for (const c of chain ? [chain] : d.chains) {
      const files = d.files.filter((f) => f.chain === c)
      const days = files.map((f) => f.day).sort()
      rows.push([
        haccCell(d.dataset),
        [...new Set(files.map((f) => f.schema_version))].join(", ") || haccCell(d.schema_version),
        haccCell(c),
        count(files.length),
        days.length ? `${days[0]} to ${days.at(-1)}` : "-",
        count(files.reduce((n, f) => n + f.rows, 0)),
        size(files.reduce((n, f) => n + f.bytes, 0)),
      ])
    }
  }
  ctx.deps.stdout.write("\n")
  writeTable(ctx.deps, "stdout", ["Dataset", "Version", "Chain", "Files", "Days", "Rows", "Size"], rows, [
    {},
    { priority: 2 },
    {},
    {},
    { priority: 3 },
    { priority: 1 },
    { priority: 4 },
  ])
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
  error?: { code: string; message: string; status?: number; body?: unknown }
}

/** The file's sha256, or null when it is not there. */
async function fileSha256(path: string): Promise<string | null> {
  const hash = createHash("sha256")
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw err
  }
  return hash.digest("hex")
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

/** One file per day: the dataset's current version where the day has it, else the latest published. */
function filesFor(entry: HaccDatasetEntry, chain: HaccChain, from: string, to: string): HaccDatasetFile[] {
  const byDay = new Map<string, HaccDatasetFile>()
  for (const f of entry.files) {
    if (f.chain !== chain || f.day < from || f.day > to) continue
    const held = byDay.get(f.day)
    const better =
      !held ||
      (f.schema_version === entry.schema_version && held.schema_version !== entry.schema_version) ||
      (held.schema_version !== entry.schema_version && f.published_at > held.published_at)
    if (better) byDay.set(f.day, f)
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day))
}

function failureOf(err: unknown): NonNullable<DayResult["error"]> {
  if (err instanceof HaccApiError)
    return {
      code: err.code,
      message: err.message,
      ...(err.status ? { status: err.status } : {}),
      ...(err.body !== undefined ? { body: err.body } : {}),
    }
  return { code: "HACC_ERROR", message: err instanceof Error ? err.message : String(err) }
}

/** hacc refused the account itself (a key or plan problem), so no other day can succeed either. */
const refusesAccount = (err: unknown) =>
  err instanceof HaccApiError && (err.status === 401 || (err.status === 403 && err.code !== "dataset_window"))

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
  const parsed = parseArgs(args, { valueFlags: ["--dataset", "--chain", "--days", "--out"] })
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
    days === undefined ||
    days === null
  )
    return usage(ctx, DATA_USAGE.pull)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  let manifest: HaccDatasetManifest
  try {
    manifest = await hacc.datasets.list({ dataset, chain })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  const entry = manifest.datasets.find((d) => d.dataset === dataset)
  if (!entry?.chains.includes(chain)) {
    const named = manifest.datasets.map((d) => d.dataset)
    writeLocalFailure(
      ctx.deps,
      {
        code: "DATASET_NOT_PUBLISHED",
        message: terminalText(
          entry
            ? `hacc publishes ${dataset} for ${entry.chains.join(" and ")} only.`
            : `hacc publishes no dataset named ${dataset}${named.length ? `; it publishes ${named.join(", ")}` : ""}. candle data list shows them.`,
        ),
      },
      ctx.json,
    )
    return 1
  }
  const to = manifest.newest_settled_day
  const from = addDays(to, -(days - 1))
  const windowStart = typeof manifest.oldest_day === "string" && manifest.oldest_day > from ? manifest.oldest_day : from
  const files = filesFor(entry, chain, windowStart, to)
  const root = resolve(out)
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
  for (const version of new Set(results.filter((r) => r.result !== "failed").map((r) => r.schema_version))) {
    const { files: _files, ...schema } = entry
    const target = join(root, dataset, version, "schema.json")
    const text = `${JSON.stringify({ ...schema, schema_version: version, note: manifest.note }, null, 2)}\n`
    if ((await readFile(target, "utf8").catch(() => null)) !== text) {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, text)
    }
  }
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
  if (skipped) notes.push(`hacc refused this account, so ${count(skipped)} more days were not asked for.`)
  if (failed.some((r) => r.removed_damaged_copy))
    notes.push("A local copy that did not match the manifest and could not be replaced was removed.")
  if (failed.length) notes.push("Run the same pull again: it asks only for the days that are still missing.")
  notes.push(
    `Downloads spend no export pages. hacc issues each file to an account at most ${haccCell(manifest.issues_per_file_per_day)} times a UTC day; a file already here costs none.`,
  )
  notice(ctx.deps, "stdout", ok ? "note" : "warning", notes.join(" "))
  return ok ? 0 : 1
}
