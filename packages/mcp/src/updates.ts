import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import type { FetchLike } from "./orchestrate"

export type UpdateTier = "headline" | "notable"
/** The feed's surfaces, in its canonical order (landing-page `src/lib/updates.ts`). */
export const UPDATE_SURFACES = ["web", "cli", "sdk-api-mcp", "harness", "desktop"] as const
export type UpdateSurface = (typeof UPDATE_SURFACES)[number]
export type UpdateStatus = "published" | "withdrawn"
export type UpdateSurfaceFilter = "all" | UpdateSurface

export interface UpdateEntry {
  id: string
  slug: string
  title: string
  tier: UpdateTier
  /** The known surfaces, possibly none. */
  surfaces: UpdateSurface[]
  publishedAt: string
  promise: string
  summary: string
  ctaPath: string
  ctaLabel?: string
  media: {
    still?: string
    gif?: string
    video?: string
    og?: string
    alt?: string
  }
  status: UpdateStatus
  url: string
}

export interface UpdatesFeed {
  version: number
  generatedAt: string
  entries: UpdateEntry[]
}

export const DEFAULT_UPDATES_URL = "https://candle.tv/updates.json"
export const UPDATES_SITE_URL = "https://candle.tv/updates/"
export const UPDATES_URL_ENV = "CANDLE_UPDATES_URL"

export const updatesToolShape = {
  surface: z
    .enum(["all", ...UPDATE_SURFACES])
    .optional()
    .describe("Filter updates to those that changed this surface (default: all)."),
  tier: z.enum(["all", "headline", "notable"]).optional().describe("Filter by update tier (default: all)."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Maximum number of published updates to return (1 to 50; default: 10)."),
}

const VALID_SURFACES = new Set<string>(UPDATE_SURFACES)
const VALID_STATUSES = new Set<string>(["published", "withdrawn"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

export function resolveUpdatesUrl(
  env: Record<string, string | undefined>,
): { ok: true; url: string } | { ok: false; error: string } {
  const configured = env[UPDATES_URL_ENV]?.trim()
  if (!configured) return { ok: true, url: DEFAULT_UPDATES_URL }
  try {
    const parsed = new URL(configured)
    const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
      return { ok: false, error: `${UPDATES_URL_ENV} must use https:// (got ${configured})` }
    }
    return { ok: true, url: parsed.href }
  } catch {
    return { ok: false, error: `${UPDATES_URL_ENV} is not a valid URL: ${configured}` }
  }
}

export function parseUpdatesFeed(raw: unknown): UpdatesFeed | null {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) return null
  const version = typeof raw.version === "number" ? raw.version : 1
  const generatedAt =
    nonEmpty(raw.generatedAt) && !Number.isNaN(Date.parse(String(raw.generatedAt)))
      ? String(raw.generatedAt)
      : new Date(0).toISOString()

  const entries: UpdateEntry[] = []
  const seen = new Set<string>()
  for (const item of raw.entries) {
    if (!isRecord(item)) continue
    const id = nonEmpty(item.id)
    const slug = nonEmpty(item.slug)
    const title = nonEmpty(item.title)
    const publishedAt = nonEmpty(item.publishedAt)
    const summary = nonEmpty(item.summary)
    const promise = nonEmpty(item.promise) ?? summary
    const ctaPath = nonEmpty(item.ctaPath) ?? UPDATES_SITE_URL
    // Only an explicit headline gets headline treatment; a tier this build does not know reads as notable.
    const tier: UpdateTier = item.tier === "headline" ? "headline" : "notable"
    const surfaces = parseSurfaces(item.surfaces)
    const status =
      typeof item.status === "string" && VALID_STATUSES.has(item.status) ? (item.status as UpdateStatus) : null
    if (!id || !slug || !title || !publishedAt || Number.isNaN(Date.parse(publishedAt)) || !summary || !promise) {
      continue
    }
    if (status !== "published" || seen.has(id)) continue
    seen.add(id)

    const rawMedia = isRecord(item.media) ? item.media : {}
    const ctaLabel = nonEmpty(item.ctaLabel)
    entries.push({
      id,
      slug,
      title,
      tier,
      surfaces,
      publishedAt,
      promise,
      summary,
      ctaPath,
      ...(ctaLabel ? { ctaLabel } : {}),
      media: {
        ...(nonEmpty(rawMedia.still) ? { still: nonEmpty(rawMedia.still) } : {}),
        ...(nonEmpty(rawMedia.gif) ? { gif: nonEmpty(rawMedia.gif) } : {}),
        ...(nonEmpty(rawMedia.video) ? { video: nonEmpty(rawMedia.video) } : {}),
        ...(nonEmpty(rawMedia.og) ? { og: nonEmpty(rawMedia.og) } : {}),
        ...(nonEmpty(rawMedia.alt) ? { alt: nonEmpty(rawMedia.alt) } : {}),
      },
      status,
      url: `https://candle.tv/updates/${encodeURIComponent(slug)}/`,
    })
  }

  entries.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
  return { version, generatedAt, entries }
}

/**
 * The known surfaces an entry names, in feed order and once each, possibly none. An unknown value is
 * skipped, never the entry: a surface only labels an update, and a released client cannot learn a new one.
 */
function parseSurfaces(value: unknown): UpdateSurface[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value.filter((surface): surface is UpdateSurface => typeof surface === "string" && VALID_SURFACES.has(surface)),
    ),
  ]
}

export function renderUpdatesMarkdown(entries: readonly UpdateEntry[]): string {
  if (entries.length === 0) {
    return `No published updates matched this filter. Full changelog: ${UPDATES_SITE_URL}`
  }
  const lines = ["# Candle Product Updates", ""]
  for (const entry of entries) {
    const date = entry.publishedAt.slice(0, 10)
    lines.push(
      `- **${entry.title}** (${date}, ${[entry.tier, ...entry.surfaces].join(", ")}): ${entry.promise} (${entry.url})`,
    )
  }
  lines.push("", `Full changelog: ${UPDATES_SITE_URL}`)
  return lines.join("\n")
}

export async function readCandleUpdates(
  args: { surface?: UpdateSurfaceFilter; tier?: "all" | "headline" | "notable"; limit?: number },
  env: Record<string, string | undefined>,
  fetchFn: FetchLike = globalThis.fetch,
): Promise<CallToolResult> {
  const surface: UpdateSurfaceFilter = args.surface ?? "all"
  const tier = args.tier ?? "all"
  const limit = args.limit ?? 10

  const resolved = resolveUpdatesUrl(env)
  if (!resolved.ok) {
    return {
      isError: true,
      content: [
        { type: "text", text: JSON.stringify({ error: { code: "INVALID_UPDATES_URL", message: resolved.error } }) },
      ],
    }
  }

  let raw: unknown
  try {
    const res = await fetchFn(resolved.url, {
      method: "GET",
      headers: { Accept: "application/json" },
    })
    if (!res.ok) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: {
                code: "UPDATES_FETCH_FAILED",
                message: `Could not fetch updates from ${resolved.url} (HTTP ${res.status}).`,
              },
            }),
          },
        ],
      }
    }
    raw = JSON.parse(await res.text()) as unknown
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: {
              code: "UPDATES_UNREACHABLE",
              message: `Could not reach ${resolved.url} (${detail}).`,
            },
          }),
        },
      ],
    }
  }

  const feed = parseUpdatesFeed(raw)
  if (!feed) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: {
              code: "UPDATES_MALFORMED",
              message: `Updates feed at ${resolved.url} returned an unexpected shape.`,
            },
          }),
        },
      ],
    }
  }

  const filtered = feed.entries
    .filter(
      (entry) => (surface === "all" || entry.surfaces.includes(surface)) && (tier === "all" || entry.tier === tier),
    )
    .slice(0, limit)

  const payload = {
    version: feed.version,
    generatedAt: feed.generatedAt,
    source: resolved.url,
    surface,
    tier,
    limit,
    totalPublished: feed.entries.length,
    entries: filtered,
  }

  return {
    content: [
      { type: "text", text: JSON.stringify(payload) },
      { type: "text", text: renderUpdatesMarkdown(filtered) },
    ],
  }
}
