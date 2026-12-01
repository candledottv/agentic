import { describe, expect, test } from "bun:test"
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
      audience: "traders",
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
      audience: "developers",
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
      audience: "traders",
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
      entries: Array<{ slug: string; url: string; audience: string }>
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
