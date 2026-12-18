import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"
import { registerTools, TOOL_NAMES } from "./tools"
import { updatesToolShape } from "./updates"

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
      id: "2026-11-25-withdrawn",
      slug: "withdrawn",
      title: "Withdrawn item",
      tier: "headline",
      surfaces: ["web"],
      publishedAt: "2026-11-25T10:00:00Z",
      promise: "Should not appear.",
      summary: "Should not appear.",
      ctaPath: "/",
      media: {},
      status: "withdrawn",
    },
  ],
}

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>

function registered(env: Record<string, string | undefined>) {
  const tools: Record<string, { description: string; annotations?: { readOnlyHint?: boolean }; handler: Handler }> = {}
  const server = {
    registerTool(
      name: string,
      config: { description?: string; annotations?: { readOnlyHint?: boolean } },
      handler: Handler,
    ) {
      tools[name] = { description: config.description ?? "", annotations: config.annotations, handler }
    },
  }
  registerTools(server as never, env)
  return tools
}

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

describe("candle_updates MCP tool", () => {
  test("is registered in TOOL_NAMES as a read-only keyless tool", () => {
    expect(TOOL_NAMES).toContain("candle_updates")
    const tools = registered({ CANDLE_MCP_TOOLS: "candle_updates" })
    expect(tools.candle_updates).toBeDefined()
    expect(tools.candle_updates?.annotations?.readOnlyHint).toBe(true)
  })

  test("fetches candle.tv/updates.json without credentials, filters by surface/limit/tier, and omits withdrawn items", async () => {
    let seenUrl = ""
    let seenHeaders: Record<string, string> = {}
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      seenUrl = String(url)
      seenHeaders = (init?.headers ?? {}) as Record<string, string>
      return new Response(JSON.stringify(SAMPLE_FEED), { status: 200 })
    }) as unknown as typeof fetch

    const tool = registered({ CANDLE_API_KEY: "cndl_live_secret" }).candle_updates
    expect(tool).toBeDefined()
    if (!tool) return
    const res = await tool.handler({ surface: "sdk-api-mcp", limit: 5 })
    expect(res.isError).toBeUndefined()
    expect(seenUrl).toBe("https://candle.tv/updates.json")
    expect(seenHeaders["x-api-key"]).toBeUndefined()

    const payload = JSON.parse(res.content[0]?.text ?? "")
    expect(payload.totalPublished).toBe(2)
    expect(payload.entries).toHaveLength(1)
    expect(payload.entries[0].slug).toBe("developer-cli-api-updates")
    expect(payload.entries[0].url).toBe("https://candle.tv/updates/developer-cli-api-updates/")
    expect(res.content[1]?.text).toContain("CLI structured refusals and request IDs")
  })

  test("degrades gracefully on network failure or malformed feed", async () => {
    globalThis.fetch = (async () => {
      throw new Error("offline")
    }) as unknown as typeof fetch
    const tool = registered({}).candle_updates
    expect(tool).toBeDefined()
    if (!tool) return
    const offline = await tool.handler({})
    expect(offline.isError).toBe(true)
    expect(JSON.parse(offline.content[0]?.text ?? "").error.code).toBe("UPDATES_UNREACHABLE")

    globalThis.fetch = (async () => new Response('{"entries":"bad"}', { status: 200 })) as unknown as typeof fetch
    const malformed = await tool.handler({})
    expect(malformed.isError).toBe(true)
    expect(JSON.parse(malformed.content[0]?.text ?? "").error.code).toBe("UPDATES_MALFORMED")
  })
})

describe("candle_updates reads the feed's surfaces", () => {
  const LIVE_FEED = JSON.parse(
    readFileSync(join(import.meta.dir, "../../cli/test-fixtures/updates/feed-2026-12-03.json"), "utf8"),
  ) as { entries: { id: string; slug: string; surfaces: string[] }[] }
  const serve = (feed: unknown) => {
    globalThis.fetch = (async () => new Response(JSON.stringify(feed), { status: 200 })) as unknown as typeof fetch
    const tool = registered({}).candle_updates
    if (!tool) throw new Error("candle_updates is not registered")
    return tool
  }

  test("lists every entry of the live feed with the surfaces it was served with", async () => {
    const res = await serve(LIVE_FEED).handler({ limit: 50 })
    const payload = JSON.parse(res.content[0]?.text ?? "")
    expect(payload.totalPublished).toBe(7)
    expect(payload.entries.map((e: { id: string; surfaces: string[] }) => [e.id, e.surfaces])).toEqual(
      LIVE_FEED.entries.map((e) => [e.id, e.surfaces]),
    )
    expect(res.content[1]?.text).toContain("(2026-11-26, notable, cli, sdk-api-mcp)")
  })

  test("surface keeps the updates that changed that surface", async () => {
    const res = await serve(LIVE_FEED).handler({ surface: "cli" })
    const payload = JSON.parse(res.content[0]?.text ?? "")
    expect(payload.entries.map((e: { slug: string }) => e.slug)).toEqual([
      "the-new-candle-tv",
      "developer-cli-api-updates",
    ])
  })

  test("the input schema takes the feed's surfaces and no longer the old audience names", () => {
    const shape = z.object(updatesToolShape)
    for (const surface of ["all", "web", "cli", "sdk-api-mcp"]) {
      expect(shape.safeParse({ surface }).success).toBe(true)
    }
    for (const surface of ["traders", "developers", "agents", "mcp", "tui", "harness", "desktop"]) {
      expect(shape.safeParse({ surface }).success).toBe(false)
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

    const all = await serve(feed).handler({})
    const payload = JSON.parse(all.content[0]?.text ?? "")
    expect(
      payload.entries.map((e: { slug: string; tier: string; surfaces: string[] }) => [e.slug, e.tier, e.surfaces]),
    ).toEqual([
      ["new-surface", "notable", ["cli"]],
      ["only-unknown", "notable", []],
      ["old-shape", "notable", []],
      ["spotlight", "notable", ["web"]],
    ])
    expect(all.content[1]?.text).toContain("(2026-12-03, notable): ")
    expect(all.content[1]?.text).toContain("(2026-12-03, notable, cli): ")

    const cli = await serve(feed).handler({ surface: "cli" })
    expect(JSON.parse(cli.content[0]?.text ?? "").entries.map((e: { slug: string }) => e.slug)).toEqual(["new-surface"])
  })
})
