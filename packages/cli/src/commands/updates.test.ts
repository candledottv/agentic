import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { run } from "../index"
import { createCapture, createTestDeps, jsonResponse } from "../test-support"

const SAMPLE_FEED = {
  version: 1,
  generatedAt: "2026-11-30T08:00:00Z",
  entries: [
    {
      id: "2026-11-29-the-new-candle-tv",
      slug: "the-new-candle-tv",
      title: "The new candle.tv",
      tier: "headline",
      surfaces: ["web"],
      publishedAt: "2026-11-29T17:00:00Z",
      promise: "Your agent trades, you set the limits.",
      summary: "A redesigned candle.tv is live across web, app, and CLI.",
      ctaPath: "/",
      media: { still: "https://candle.tv/_landing/updates/the-new-candle-tv/still.png" },
      status: "published",
    },
    {
      id: "2026-11-26-developer-cli-api-updates",
      slug: "developer-cli-api-updates",
      title: "CLI structured refusals and request IDs",
      tier: "notable",
      surfaces: ["cli", "sdk-api-mcp"],
      publishedAt: "2026-11-26T22:00:00Z",
      promise: "Structured 422 preflight errors and traceable API requests.",
      summary: "Preflight refusals now answer 422 instead of 500.",
      ctaPath: "https://docs.candle.tv/developers/cli/",
      media: {},
      status: "published",
    },
    {
      id: "2026-11-25-withdrawn-entry",
      slug: "withdrawn-entry",
      title: "Withdrawn item",
      tier: "headline",
      surfaces: ["web"],
      publishedAt: "2026-11-25T10:00:00Z",
      promise: "Should never appear.",
      summary: "Should never appear.",
      ctaPath: "/",
      media: {},
      status: "withdrawn",
    },
  ],
}

function makeHarness(opts: { fetch?: typeof fetch; env?: Record<string, string | undefined> } = {}) {
  const stdout = createCapture()
  const stderr = createCapture()
  const defaultFetch = (async () => {
    throw new Error("unexpected fetch")
  }) as unknown as typeof fetch
  const deps = createTestDeps({
    stdout,
    stderr,
    fetch: opts.fetch ?? defaultFetch,
    ...(opts.env ? { env: opts.env } : {}),
  })
  return { deps, out: () => stdout.text, err: () => stderr.text }
}

describe("candle updates", () => {
  test("renders readable formatted output from updates.json without requiring auth", async () => {
    const requestedUrls: string[] = []
    const { deps, out, err } = makeHarness({
      fetch: (async (url: string | URL) => {
        requestedUrls.push(String(url))
        return jsonResponse(200, SAMPLE_FEED)
      }) as unknown as typeof fetch,
    })

    const code = await run(["updates"], deps)
    expect(code).toBe(0)
    expect(err()).toBe("")
    expect(requestedUrls).toEqual(["https://candle.tv/updates.json"])
    const stdout = out()
    expect(stdout).toContain("Product Updates")
    expect(stdout).toContain("The new candle.tv")
    expect(stdout).toContain("https://candle.tv/updates/the-new-candle-tv/")
    expect(stdout).toContain("CLI structured refusals and request IDs")
    expect(stdout).not.toContain("Withdrawn item")
  })

  test("supports --json, --limit, and --surface filtering", async () => {
    const { deps, out } = makeHarness({
      fetch: (async () => jsonResponse(200, SAMPLE_FEED)) as unknown as typeof fetch,
    })

    const code = await run(["updates", "--surface", "cli", "--limit", "1", "--json"], deps)
    expect(code).toBe(0)
    const parsed = JSON.parse(out()) as {
      surface: string
      limit: number
      totalPublished: number
      entries: Array<{ slug: string; url: string; surfaces: string[] }>
    }
    expect(parsed.surface).toBe("cli")
    expect(parsed.limit).toBe(1)
    expect(parsed.totalPublished).toBe(2)
    expect(parsed.entries).toHaveLength(1)
    expect(parsed.entries[0]?.slug).toBe("developer-cli-api-updates")
    expect(parsed.entries[0]?.url).toBe("https://candle.tv/updates/developer-cli-api-updates/")
  })

  test("rejects invalid --limit or --surface with exit code 2", async () => {
    const badLimit = makeHarness()
    expect(await run(["updates", "--limit", "0"], badLimit.deps)).toBe(2)

    const badSurface = makeHarness()
    expect(await run(["updates", "--surface", "mars"], badSurface.deps)).toBe(2)
  })

  test("degrades gracefully when offline, HTTP error, or malformed JSON is returned", async () => {
    const offline = makeHarness({
      fetch: (async () => {
        throw new Error("ENETUNREACH")
      }) as unknown as typeof fetch,
    })
    expect(await run(["updates", "--json"], offline.deps)).toBe(1)
    expect(JSON.parse(offline.out()).code).toBe("UPDATES_UNREACHABLE")

    const malformed = makeHarness({
      fetch: (async () => jsonResponse(200, { bad: true })) as unknown as typeof fetch,
    })
    expect(await run(["updates", "--json"], malformed.deps)).toBe(1)
    expect(JSON.parse(malformed.out()).code).toBe("UPDATES_MALFORMED")
  })

  test("honors CANDLE_UPDATES_URL override and rejects non-HTTPS remote URLs", async () => {
    const badEnv = makeHarness({
      env: { CANDLE_UPDATES_URL: "http://example.com/updates.json" },
    })
    expect(await run(["updates", "--json"], badEnv.deps)).toBe(1)
    expect(JSON.parse(badEnv.out()).code).toBe("INVALID_UPDATES_URL")
  })
})

describe("candle updates reads the feed's surfaces", () => {
  const LIVE_FEED = JSON.parse(
    readFileSync(join(import.meta.dir, "../../test-fixtures/updates/feed-2026-12-03.json"), "utf8"),
  ) as { entries: { id: string; slug: string; surfaces: string[] }[] }
  const live = () => makeHarness({ fetch: (async () => jsonResponse(200, LIVE_FEED)) as unknown as typeof fetch })
  const slugs = (out: string) => (JSON.parse(out) as { entries: { slug: string }[] }).entries.map((e) => e.slug)

  test("lists every entry of the live feed with the surfaces it was served with", async () => {
    const { deps, out } = live()
    expect(await run(["updates", "--json"], deps)).toBe(0)
    const parsed = JSON.parse(out()) as { totalPublished: number; entries: { id: string; surfaces: string[] }[] }
    expect(parsed.totalPublished).toBe(7)
    expect(parsed.entries.map((e) => [e.id, e.surfaces])).toEqual(LIVE_FEED.entries.map((e) => [e.id, e.surfaces]))
  })

  test("--surface keeps the updates that changed that surface", async () => {
    const cli = live()
    expect(await run(["updates", "--surface", "cli", "--json"], cli.deps)).toBe(0)
    expect(slugs(cli.out())).toEqual(["the-new-candle-tv", "developer-cli-api-updates"])

    const sdk = live()
    expect(await run(["updates", "--surface", "SDK-API-MCP", "--json"], sdk.deps)).toBe(0)
    expect(slugs(sdk.out())).toEqual(["developer-cli-api-updates"])

    const web = live()
    expect(await run(["updates", "--surface", "web", "--json"], web.deps)).toBe(0)
    expect(slugs(web.out())).toEqual([
      "agent-profiles-live-stats",
      "the-new-candle-tv",
      "hyperliquid-perps-browse",
      "stock-token-launches-tslax",
      "simplified-referral-program",
      "withdrawal-address-delay",
    ])
  })

  test("the table tags a notable update with its surfaces", async () => {
    const { deps, out } = live()
    expect(await run(["updates", "--surface", "sdk-api-mcp"], deps)).toBe(0)
    expect(out()).toContain("cli, sdk-api-mcp")
  })

  test("the old audience names and the retired harness and desktop surfaces are no longer filters", async () => {
    for (const name of ["traders", "developers", "agents", "mcp", "tui", "harness", "desktop"]) {
      const { deps, err } = live()
      expect(await run(["updates", "--surface", name], deps)).toBe(2)
      expect(err()).toContain(`--surface must be one of all, web, cli, sdk-api-mcp (got ${name})`)
    }
  })

  test("an unknown surface or tier is read past, never dropping the entry; status still decides", async () => {
    const { surfaces: _surfaces, ...base } = LIVE_FEED.entries[0] as Record<string, unknown>
    const probe = (id: string, publishedAt: string, fields: Record<string, unknown>) => ({
      ...base,
      id,
      slug: id,
      publishedAt,
      ...fields,
    })
    const feed = {
      version: 1,
      generatedAt: "2026-12-03T00:00:00Z",
      entries: [
        probe("new-surface", "2026-12-03T06:00:00Z", { surfaces: ["mobile", "cli", "cli"] }),
        probe("only-unknown", "2026-12-03T05:00:00Z", { surfaces: ["mobile", "harness", "desktop"] }),
        probe("old-shape", "2026-12-03T04:00:00Z", { audience: "traders" }),
        probe("spotlight", "2026-12-03T03:00:00Z", { surfaces: ["web"], tier: "spotlight" }),
        probe("withdrawn", "2026-12-03T02:00:00Z", { surfaces: ["web"], status: "withdrawn" }),
        probe("draft", "2026-12-03T01:00:00Z", { surfaces: ["web"], status: "draft" }),
      ],
    }
    const serve = () => makeHarness({ fetch: (async () => jsonResponse(200, feed)) as unknown as typeof fetch })

    const all = serve()
    expect(await run(["updates", "--json"], all.deps)).toBe(0)
    const parsed = JSON.parse(all.out()) as { entries: { slug: string; tier: string; surfaces: string[] }[] }
    expect(parsed.entries.map((e) => [e.slug, e.tier, e.surfaces])).toEqual([
      ["new-surface", "notable", ["cli"]],
      ["only-unknown", "notable", []],
      ["old-shape", "notable", []],
      ["spotlight", "notable", ["web"]],
    ])

    const cli = serve()
    expect(await run(["updates", "--surface", "cli", "--json"], cli.deps)).toBe(0)
    expect(slugs(cli.out())).toEqual(["new-surface"])

    const table = serve()
    expect(await run(["updates", "--surface", "all"], table.deps)).toBe(0)
    expect(table.out()).toContain("notable")
  })
})
