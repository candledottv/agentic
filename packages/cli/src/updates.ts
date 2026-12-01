export type UpdateTier = "headline" | "notable"
export type UpdateAudience = "traders" | "developers" | "agents"
export type UpdateStatus = "published" | "withdrawn"

export type UpdateSurfaceFilter = "all" | "traders" | "developers" | "agents" | "web" | "cli" | "mcp" | "tui"

export interface UpdateModal {
  approved: boolean
  headline: string
  steps: string[]
  ctaLabel?: string
  ctaHref?: string
  ctaPath?: string
  mediaUrl: string
  expiresAt?: string
}

export interface UpdateEntry {
  id: string
  slug: string
  title: string
  tier: UpdateTier
  audience: UpdateAudience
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
  modal?: UpdateModal
}

export interface UpdatesFeed {
  version: number
  generatedAt: string
  entries: UpdateEntry[]
}

export const DEFAULT_UPDATES_URL = "https://candle.tv/updates.json"
export const UPDATES_SITE_URL = "https://candle.tv/updates/"
export const UPDATES_URL_ENV = "CANDLE_UPDATES_URL"
export const VALID_SURFACE_FILTERS: readonly UpdateSurfaceFilter[] = [
  "all",
  "traders",
  "developers",
  "agents",
  "web",
  "cli",
  "mcp",
  "tui",
] as const

const VALID_TIERS = new Set<string>(["headline", "notable"])
const VALID_AUDIENCES = new Set<string>(["traders", "developers", "agents"])
const VALID_STATUSES = new Set<string>(["published", "withdrawn"])
const VALID_SURFACE_SET = new Set<string>(VALID_SURFACE_FILTERS)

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

export function resolveUpdatePermalink(slug: string): string {
  return `https://candle.tv/updates/${encodeURIComponent(slug)}/`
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
    const tier = typeof item.tier === "string" && VALID_TIERS.has(item.tier) ? (item.tier as UpdateTier) : null
    const audience =
      typeof item.audience === "string" && VALID_AUDIENCES.has(item.audience) ? (item.audience as UpdateAudience) : null
    const status =
      typeof item.status === "string" && VALID_STATUSES.has(item.status) ? (item.status as UpdateStatus) : null
    if (!id || !slug || !title || !publishedAt || Number.isNaN(Date.parse(publishedAt)) || !summary || !promise) {
      continue
    }
    if (!tier || !audience || !status || status !== "published" || seen.has(id)) continue
    seen.add(id)

    const rawMedia = isRecord(item.media) ? item.media : {}
    const ctaLabel = nonEmpty(item.ctaLabel)
    const rawModal = isRecord(item.modal) ? item.modal : undefined
    const modal: UpdateModal | undefined =
      rawModal && typeof rawModal.approved === "boolean" && nonEmpty(rawModal.headline)
        ? {
            approved: rawModal.approved,
            headline: String(rawModal.headline),
            steps: Array.isArray(rawModal.steps)
              ? rawModal.steps.map(nonEmpty).filter((s): s is string => Boolean(s))
              : [],
            ...(nonEmpty(rawModal.ctaLabel) ? { ctaLabel: nonEmpty(rawModal.ctaLabel) } : {}),
            ...(nonEmpty(rawModal.ctaHref) ? { ctaHref: nonEmpty(rawModal.ctaHref) } : {}),
            ...(nonEmpty(rawModal.ctaPath) ? { ctaPath: nonEmpty(rawModal.ctaPath) } : {}),
            mediaUrl: nonEmpty(rawModal.mediaUrl) ?? "",
            ...(nonEmpty(rawModal.expiresAt) ? { expiresAt: nonEmpty(rawModal.expiresAt) } : {}),
          }
        : undefined

    entries.push({
      id,
      slug,
      title,
      tier,
      audience,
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
      ...(modal ? { modal } : {}),
    })
  }

  entries.sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
  return { version, generatedAt, entries }
}

export function isValidSurfaceFilter(value: string): value is UpdateSurfaceFilter {
  return VALID_SURFACE_SET.has(value)
}

export function audienceForSurface(surface: UpdateSurfaceFilter): UpdateAudience | null {
  if (surface === "all") return null
  if (surface === "web" || surface === "traders") return "traders"
  if (surface === "cli" || surface === "mcp" || surface === "tui" || surface === "developers") return "developers"
  return "agents"
}

export function filterUpdates(
  entries: readonly UpdateEntry[],
  opts: { surface?: UpdateSurfaceFilter; limit?: number },
): UpdateEntry[] {
  const audience = opts.surface ? audienceForSurface(opts.surface) : null
  const filtered = audience ? entries.filter((entry) => entry.audience === audience) : entries.slice()
  if (opts.limit !== undefined) {
    return filtered.slice(0, Math.max(0, opts.limit))
  }
  return filtered
}
