/**
 * `candle data pull` for the flow tape's hour files, into
 * `<out>/<dataset>/<schema_version>/<chain>/<YYYY-MM-DDTHH>.parquet`.
 *
 * An hour of trades is 30 to 120 MB, hacc reads every hour file from its archive, which serves at
 * most 4 at once for everyone, and one account may be issued one file 3 times a UTC day. So a pull:
 *
 * - hashes the files already here first, then asks only for the hours that are missing or differ;
 * - streams at most 2 at once and asks for each file once a run, never again after a failure;
 * - writes beside the target, hashes what is on disk and renames it into place only when it matches
 *   the listing, so a rerun after any interruption carries on from the finished hours;
 * - starts nothing more after hacc's first 429, nor after anything the next hour would fail on too:
 *   a refused key, an unreachable archive, a disk that cannot be written.
 *
 * An hour hacc rewrites is listed again with a new sha256, so a copy that no longer matches is most
 * often an older version, not a damaged one. It stays until the new file replaces it, and every run
 * that leaves one names it in `outdated` and exits 1.
 */
import { mkdir, open, rename, rm, stat } from "node:fs/promises"
import { dirname, join } from "node:path"
import {
  HACC_DATASET_MAX_HOURS,
  HACC_HOUR_DATASETS,
  HaccApiError,
  type HaccChain,
  type HaccClient,
  type HaccDatasetHourFile,
  type HaccDatasetHourManifest,
} from "../../../sdk/src/hacc"
import type { CommandContext } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeFields, writeTable } from "../human-output"
import { notice, terminalStyle } from "../presentation"
import { commandSteps } from "../progress"
import { terminalText, writeLocalFailure, writeUsageFailure } from "../render"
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
import { haccCell, haccObject, handleHaccFailure, resetText } from "./hacc-support"

export const HOURS_USAGE = `Usage: candle data pull --dataset <${HACC_HOUR_DATASETS.join("|")}> --chain solana (--hours <n> | --from <YYYY-MM-DDTHH> [--to <YYYY-MM-DDTHH>]) --out <dir>`

const HOUR_MS = 3_600_000
const STREAMS = 2
const HASHES = 4
const REDRAW_MS = 500
/** Requests in a row that never reached hacc before the pull gives up on the connection. */
const UNREACHABLE_MAX = 3

/** The newest `hours` published, or every hour from `from` to `to` (default the newest published). */
export type HourRange = { hours: number } | { from: string; to?: string }

const hourAt = (ms: number) => new Date(ms).toISOString().slice(0, 13)
const startOf = (hour: string) => Date.parse(`${hour}:00:00.000Z`)
const addHours = (hour: string, n: number) => hourAt(startOf(hour) + n * HOUR_MS)
/** The hours from `from` to `to`, both counted. */
const spanOf = (from: string, to: string) => (startOf(to) - startOf(from)) / HOUR_MS + 1

const dayOf = (hour: string) => hour.slice(0, 10)

/** A UTC hour, or a UTC day read as its first or last hour; null when it is neither. */
function hourBound(value: string, whenDay: "T00" | "T23"): string | null {
  const hour = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}${whenDay}` : value
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour)) return null
  const ms = startOf(hour)
  return Number.isFinite(ms) && hourAt(ms) === hour ? hour : null
}

/** The hours a pull's flags ask for: undefined when none was given, null when they do not make a range. */
export function hourRange(values: Record<string, string | undefined>): HourRange | undefined | null {
  const hours = haccFlag("data pull --hours", values["--hours"])
  const { "--from": rawFrom, "--to": rawTo } = values
  if (hours === null) return null
  if (hours !== undefined) return rawFrom === undefined && rawTo === undefined ? { hours } : null
  if (rawFrom === undefined) return rawTo === undefined ? undefined : null
  const from = hourBound(rawFrom, "T00")
  const to = rawTo === undefined ? undefined : hourBound(rawTo, "T23")
  if (from === null || to === null || (to !== undefined && from > to)) return null
  return { from, ...(to !== undefined ? { to } : {}) }
}

type Local = "absent" | "present" | "outdated"

/** The copy at `path` against the listing. A wrong length settles it without reading the file. */
async function localCopy(path: string, file: HaccDatasetHourFile): Promise<Local> {
  const bytes = await stat(path).then(
    (s) => s.size,
    (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null
      throw err
    },
  )
  if (bytes === null) return "absent"
  if (bytes !== file.bytes) return "outdated"
  return (await fileSha256(path)) === file.sha256 ? "present" : "outdated"
}

/** Runs `work` over `items` in order, `width` at a time. */
async function eachOf<T>(items: readonly T[], width: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) await work(items[next++] as T)
    }),
  )
}

interface PullState {
  /** Asked at the last moment before a request: false once the pull has ended. */
  asking(): boolean
  received(bytes: number): void
  /** Told of a failure before the partial file is cleared, so the other stream starts nothing meanwhile. */
  failed(err: unknown): void
}

/** Asks for one file once and leaves it at `path` verified, or throws and leaves `path` as it was. False: not asked. */
async function fetchHour(
  hacc: HaccClient,
  dataset: string,
  file: HaccDatasetHourFile,
  path: string,
  on: PullState,
): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true })
  const partial = `${path}.partial`
  const fh = await open(partial, "w")
  try {
    try {
      if (!on.asking()) return false
      const got = await hacc.datasets.open({
        dataset,
        chain: file.chain,
        hour: file.hour,
        schema_version: file.schema_version,
      })
      let at = 0
      for await (const chunk of got.body) {
        if (got.sha256 !== null && got.sha256 !== file.sha256) {
          throw new HaccApiError(
            `Candle Data rewrote ${dataset} ${file.hour} after listing it. Run the pull again for the new file.`,
            200,
            "DATASET_REWRITTEN",
            { listed: file.sha256, serving: got.sha256 },
          )
        }
        for (let sent = 0; sent < chunk.byteLength; ) {
          const { bytesWritten } = await fh.write(chunk, sent, chunk.byteLength - sent, at)
          sent += bytesWritten
          at += bytesWritten
        }
        on.received(chunk.byteLength)
      }
      await fh.sync()
    } catch (err) {
      on.failed(err)
      throw err
    } finally {
      await fh.close()
    }
    const sha256 = await fileSha256(partial)
    if (sha256 !== file.sha256) {
      throw new HaccApiError(
        `${dataset} ${file.hour} arrived with sha256 ${sha256}, not the listed ${file.sha256}.`,
        200,
        "DATASET_SHA256_MISMATCH",
        { expected: file.sha256, received: sha256 },
      )
    }
    await rename(partial, path)
    return true
  } finally {
    await rm(partial, { force: true })
  }
}

/** Whether the next hour would fail the same way, so asking for it only spends one of its 3 issues. */
function endsPull(err: unknown): boolean {
  if (!(err instanceof HaccApiError)) return true
  return err.status === 429 || err.code === "archive_unavailable" || refusesAccount(err)
}

interface HourResult {
  hour: string
  schema_version: string
  reducer_version: string
  path: string
  rows: number
  bytes: number
  sha256: string
  result: "present" | "fetched" | "replaced" | "failed"
  requests: number
  error?: FileFailure
}

/** Hours as runs, the way a person reads a gap: `2026-12-05T00 to 2026-12-05T18, 2026-12-06T03`. */
function runsOf(hours: readonly string[], most = 4): string {
  const runs: Array<[string, string]> = []
  for (const hour of hours) {
    const last = runs.at(-1)
    if (last && addHours(last[1], 1) === hour) last[1] = hour
    else runs.push([hour, hour])
  }
  const shown = runs.slice(0, most).map(([a, b]) => (a === b ? a : `${a} to ${b}`))
  return `${shown.join(", ")}${runs.length > most ? `, and ${count(runs.length - most)} more gaps` : ""}`
}

function stopText(stopped: { hour: string } & FileFailure, nowMs: number): string {
  const body = haccObject(stopped.body)
  if (stopped.code === "archive_busy")
    return `Candle Data's archive was already serving as many files as it can, so the pull stopped at ${stopped.hour}. That spent none of the file's issues: run the same pull again in ${haccCell(body.retry_after_s ?? 10)} s or more.`
  if (stopped.code === "dataset_issue_limit")
    return `hacc has issued ${stopped.hour} to this account ${haccCell(body.limit ?? 3)} times today, so the pull stopped there. The count resets ${resetText(body.resets_at, nowMs)}.`
  return `The pull stopped at ${stopped.hour}: ${terminalText(stopped.message)}`
}

export async function pullHours(
  ctx: CommandContext,
  hacc: HaccClient,
  ask: { dataset: string; chain: HaccChain; root: string; range: HourRange },
): Promise<number> {
  const { dataset, chain, root, range } = ask
  if ("from" in range && spanOf(range.from, range.to ?? hourAt(ctx.deps.now())) > HACC_DATASET_MAX_HOURS) {
    writeUsageFailure(
      ctx.deps,
      `Ask for at most ${count(HACC_DATASET_MAX_HOURS)} hours at once: hacc lists the last ${HACC_DATASET_MAX_HOURS / 24} days.\n${HOURS_USAGE}`,
      ctx.json,
    )
    return 2
  }
  let manifest: HaccDatasetHourManifest
  try {
    manifest = await hacc.datasets.hours({
      dataset,
      chain,
      ...("from" in range ? { from: dayOf(range.from) } : {}),
      ...("to" in range && range.to !== undefined ? { to: dayOf(range.to) } : {}),
    })
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
  const entry = publishedEntry(ctx, manifest.datasets, dataset, chain)
  if (!entry) return 1
  const published = entry.files.filter((f) => f.chain === chain).map((f) => f.hour)
  const newest = published.sort().at(-1) ?? ""
  const asked = "to" in range && range.to !== undefined ? range.to : newest
  const to = [asked, manifest.newest_hour].sort()[0] as string
  const from = "hours" in range ? (newest ? addHours(to, -(range.hours - 1)) : "") : range.from
  if (!asked || from > to) {
    writeLocalFailure(
      ctx.deps,
      {
        code: "HOURS_NOT_PUBLISHED",
        message: newest
          ? `The newest ${terminalText(dataset)} hour Candle Data has published is ${newest} (UTC), before ${from}.`
          : `Candle Data has published no ${terminalText(dataset)} hour in that range yet. candle data list --period hour shows what it has.`,
      },
      ctx.json,
    )
    return 1
  }
  const files = filesFor(entry, chain, (f) => f.hour, from, to)
  const folder = (version: string) => join(root, dataset, version, chain)
  const pathOf = (f: HaccDatasetHourFile) => join(folder(f.schema_version), `${f.hour}.parquet`)

  const local = new Map<string, Local>()
  const results = new Map<string, HourResult>()
  const record = (f: HaccDatasetHourFile, result: HourResult["result"], requests: number, error?: FileFailure) =>
    results.set(f.hour, {
      hour: f.hour,
      schema_version: f.schema_version,
      reducer_version: f.reducer_version,
      path: pathOf(f),
      rows: f.rows,
      bytes: f.bytes,
      sha256: f.sha256,
      result,
      requests,
      ...(error ? { error } : {}),
    })
  using steps = commandSteps(ctx)
  if (files.length) steps.start(`Checking ${count(files.length)} hours against the listing`)
  await eachOf(files, HASHES, async (f) => {
    const state = await localCopy(pathOf(f), f)
    local.set(f.hour, state)
    if (state === "present") record(f, "present", 0)
  })

  const wanted = files.filter((f) => local.get(f.hour) !== "present")
  const total = wanted.reduce((n, f) => n + f.bytes, 0)
  const redraws = terminalStyle(ctx.deps, "stderr", ctx.json).motion
  let received = 0
  let drawnAt = 0
  const progress = (bytes: number) => {
    received += bytes
    if (!redraws || ctx.deps.now() - drawnAt < REDRAW_MS) return
    drawnAt = ctx.deps.now()
    steps.start(`Fetching: ${size(received)} of ${size(total)}`)
  }
  steps.stop()
  if (wanted.length)
    steps.start(
      `${count(files.length - wanted.length)} already here, fetching ${count(wanted.length)} (${size(total)}), at most ${STREAMS} at once`,
    )
  let stopped: ({ hour: string } & FileFailure) | null = null
  let unreachable = 0
  let finished = 0
  await eachOf(wanted, STREAMS, async (f) => {
    if (stopped) return
    let requests = 0
    const failed = (err: unknown) => {
      if (endsPull(err) || unreachable >= UNREACHABLE_MAX) stopped ??= { hour: f.hour, ...failureOf(err) }
    }
    try {
      const fetched = await fetchHour(hacc, dataset, f, pathOf(f), {
        asking: () => {
          if (stopped) return false
          requests = 1
          return true
        },
        received: (bytes) => {
          unreachable = 0
          progress(bytes)
        },
        failed: (err) => {
          unreachable = err instanceof HaccApiError && err.status === 0 ? unreachable + 1 : 0
          failed(err)
        },
      })
      if (!fetched) return
      record(f, local.get(f.hour) === "outdated" ? "replaced" : "fetched", requests)
      local.set(f.hour, "present")
      steps.done(`${f.hour}  ${size(f.bytes)}  ${count(++finished)} of ${count(wanted.length)}`)
    } catch (err) {
      failed(err)
      const error = failureOf(err)
      record(f, "failed", requests, error)
      steps.fail(`${f.hour}  ${terminalText(error.message)}`)
    }
  })
  steps.stop()
  const stop = stopped as ({ hour: string } & FileFailure) | null

  const done = files.flatMap((f) => results.get(f.hour) ?? [])
  const held = done.filter((r) => r.result !== "failed")
  await writeSchemas(
    root,
    entry,
    manifest.note,
    held.map((r) => r.schema_version),
  )
  const listed = new Set(files.map((f) => f.hour))
  const outsideWindow: string[] = []
  const unpublished: string[] = []
  for (let hour = from; hour <= to; hour = addHours(hour, 1)) {
    if (dayOf(hour) < manifest.oldest_day) outsideWindow.push(hour)
    else if (!listed.has(hour)) unpublished.push(hour)
  }
  const failed = done.filter((r) => r.result === "failed")
  const notAttempted = files.filter((f) => !results.has(f.hour)).map((f) => f.hour)
  const outdated = files.filter((f) => local.get(f.hour) === "outdated").map((f) => f.hour)
  const requests = done.reduce((n, r) => n + r.requests, 0)
  const ok = held.length === files.length
  if (ctx.json) {
    ctx.deps.stdout.write(
      `${JSON.stringify({
        ok,
        dataset,
        chain,
        period: "hour",
        plan: manifest.plan,
        window_days: manifest.window_days,
        from,
        to,
        out: root,
        requests,
        files: done,
        stopped: stop,
        not_attempted: notAttempted,
        outdated,
        outside_window: outsideWindow,
        not_published: unpublished,
      })}\n`,
    )
    return ok ? 0 : 1
  }

  writeFields(ctx.deps, "stdout", [
    ["Dataset", `${terminalText(dataset)} on ${chain}`],
    [
      "Hours",
      `${from} to ${to} UTC (${count(spanOf(from, to))} asked, ${count(files.length)} published in your window)`,
    ],
    ["Folder", terminalText(files.length ? folder(entry.schema_version) : root)],
  ])
  const days = [...new Set(files.map((f) => dayOf(f.hour)))]
  if (days.length) {
    ctx.deps.stdout.write("\n")
    writeTable(
      ctx.deps,
      "stdout",
      ["Day", "Hours here", "Fetched", "Rows", "Size"],
      days.map((day) => {
        const here = held.filter((r) => dayOf(r.hour) === day)
        return [
          day,
          `${count(here.length)} of ${count(files.filter((f) => dayOf(f.hour) === day).length)}`,
          count(here.filter((r) => r.result !== "present").length),
          count(here.reduce((n, r) => n + r.rows, 0)),
          size(here.reduce((n, r) => n + r.bytes, 0)),
        ]
      }),
      [{}, {}, { priority: 2 }, { priority: 1 }, { priority: 3 }],
    )
  }
  const tally = (result: HourResult["result"]) => count(done.filter((r) => r.result === result).length)
  ctx.deps.stdout.write(
    `\n${count(held.length)} of ${count(files.length)} files match the listing (${tally("fetched")} fetched, ${tally("replaced")} replaced, ${tally("present")} already here, ${count(requests)} file requests)\n`,
  )
  const notes: string[] = []
  if (stop) notes.push(stopText(stop, ctx.deps.now()))
  if (notAttempted.length) notes.push(`Not asked for: ${runsOf(notAttempted)}.`)
  if (failed.length > (stop ? 1 : 0)) notes.push(`Failed: ${runsOf(failed.map((r) => r.hour))}.`)
  if (outdated.length)
    notes.push(
      `The copy here is not the listed one, so do not read it as current: ${runsOf(outdated)}. Candle Data rewrites an hour when its reducer changes.`,
    )
  if (outsideWindow.length)
    notes.push(
      `${count(outsideWindow.length)} of the hours asked are before ${manifest.oldest_day}, outside the ${manifest.window_days}-day window of the ${manifest.plan} plan.`,
    )
  if (unpublished.length)
    notes.push(
      `Not published: ${runsOf(unpublished)}. An hour is published once its copy in Candle Data's archive verifies, usually within the hour after it ends.`,
    )
  if (!ok && stop?.status !== 401 && stop?.status !== 403)
    notes.push("Run the same pull again: it asks only for the hours that are still missing.")
  notes.push(
    `Downloads spend no export pages. hacc issues each file to an account at most ${haccCell(manifest.issues_per_file_per_day)} times a UTC day; a file already here costs none.`,
  )
  notice(ctx.deps, "stdout", ok ? "note" : "warning", notes.join(" "))
  return ok ? 0 : 1
}
