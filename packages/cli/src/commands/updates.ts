import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { writeFields } from "../human-output"
import { notice, terminalStyle } from "../presentation"
import { renderTable, terminalText } from "../render"
import {
  filterUpdates,
  isValidSurfaceFilter,
  parseUpdatesFeed,
  resolveUpdatePermalink,
  resolveUpdatesUrl,
  UPDATES_SITE_URL,
  type UpdateSurfaceFilter,
  VALID_SURFACE_FILTERS,
} from "../updates"
import {
  writeScreenLocalFailure as writeLocalFailure,
  writeScreenUsageFailure as writeUsageFailure,
} from "./key-output"

const USAGE = `Usage: candle updates [--limit <n>] [--surface ${VALID_SURFACE_FILTERS.join("|")}] [--json]`
const DEFAULT_LIMIT = 10
const MAX_LIMIT = 50

function formatShortDate(iso: string): string {
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso.slice(0, 10)
  return new Date(ts).toISOString().slice(0, 10)
}

export async function updates(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--limit", "--surface"] })
  if ("error" in parsed || parsed.positionals.length > 0) {
    writeUsageFailure(ctx.deps, "error" in parsed ? `${parsed.error}\n${USAGE}` : USAGE, ctx.json)
    return 2
  }

  let limit = DEFAULT_LIMIT
  const rawLimit = parsed.values["--limit"]
  if (rawLimit !== undefined) {
    if (!/^\d+$/.test(rawLimit)) {
      writeUsageFailure(ctx.deps, `--limit must be a positive integer between 1 and ${MAX_LIMIT}\n${USAGE}`, ctx.json)
      return 2
    }
    limit = Number(rawLimit)
    if (limit < 1 || limit > MAX_LIMIT) {
      writeUsageFailure(ctx.deps, `--limit must be between 1 and ${MAX_LIMIT}\n${USAGE}`, ctx.json)
      return 2
    }
  }

  let surface: UpdateSurfaceFilter = "all"
  const rawSurface = parsed.values["--surface"]
  if (rawSurface !== undefined) {
    const normalized = rawSurface.trim().toLowerCase()
    if (!isValidSurfaceFilter(normalized)) {
      writeUsageFailure(
        ctx.deps,
        `--surface must be one of ${VALID_SURFACE_FILTERS.join(", ")} (got ${rawSurface})\n${USAGE}`,
        ctx.json,
      )
      return 2
    }
    surface = normalized
  }

  const resolved = resolveUpdatesUrl(ctx.deps.env)
  if (!resolved.ok) {
    writeLocalFailure(ctx.deps, { code: "INVALID_UPDATES_URL", message: resolved.error }, ctx.json)
    return 1
  }

  let rawJson: unknown
  try {
    const res = await ctx.deps.fetch(resolved.url, {
      method: "GET",
      headers: { Accept: "application/json" },
    })
    if (!res.ok) {
      writeLocalFailure(
        ctx.deps,
        {
          code: "UPDATES_FETCH_FAILED",
          message: `Could not read product updates from ${resolved.url} (HTTP ${res.status}). Visit ${UPDATES_SITE_URL}.`,
        },
        ctx.json,
      )
      return 1
    }
    rawJson = (await res.json()) as unknown
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    writeLocalFailure(
      ctx.deps,
      {
        code: "UPDATES_UNREACHABLE",
        message: `Could not reach ${resolved.url} (${detail}). Visit ${UPDATES_SITE_URL} when online.`,
      },
      ctx.json,
    )
    return 1
  }

  const feed = parseUpdatesFeed(rawJson)
  if (!feed) {
    writeLocalFailure(
      ctx.deps,
      {
        code: "UPDATES_MALFORMED",
        message: `Product updates feed at ${resolved.url} returned an unexpected format.`,
      },
      ctx.json,
    )
    return 1
  }

  const items = filterUpdates(feed.entries, { surface, limit })
  if (ctx.json) {
    ctx.deps.stdout.write(
      `${JSON.stringify({
        version: feed.version,
        generatedAt: feed.generatedAt,
        source: resolved.url,
        surface,
        limit,
        totalPublished: feed.entries.length,
        entries: items.map((entry) => ({
          ...entry,
          url: resolveUpdatePermalink(entry.slug),
        })),
      })}\n`,
    )
    return 0
  }

  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Source", resolved.url],
      ["Surface", surface],
      ["Showing", `${items.length} of ${feed.entries.length}`],
    ],
    "Product Updates",
  )

  if (items.length === 0) {
    notice(
      ctx.deps,
      "stdout",
      "note",
      `No published updates matched surface "${surface}". Full log: ${UPDATES_SITE_URL}`,
    )
    return 0
  }

  const rows = items.map((entry) => [
    formatShortDate(entry.publishedAt),
    entry.tier === "headline" ? "headline" : entry.surfaces.join(", ") || "notable",
    entry.title,
    resolveUpdatePermalink(entry.slug),
  ])

  const style = terminalStyle(ctx.deps, "stdout")
  ctx.deps.stdout.write(
    `${renderTable(
      ["Date", "Tag", "Update", "Link"].map(terminalText),
      rows.map((row) => row.map(terminalText)),
      {
        style,
        width: style.width,
        indent: 2,
        rule: false,
      },
    )}\n`,
  )

  for (const entry of items) {
    ctx.deps.stdout.write(`  - ${terminalText(entry.title)}: ${terminalText(entry.promise)}\n`)
  }
  notice(ctx.deps, "stdout", "note", `Full changelog: ${UPDATES_SITE_URL}`)
  return 0
}
