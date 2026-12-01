import { afterEach, describe, expect, test } from "bun:test"
import { registerTools, TOOL_NAMES } from "./tools"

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
      id: "2026-11-25-withdrawn",
      slug: "withdrawn",
      title: "Withdrawn item",
      tier: "headline",
      audience: "traders",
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
    const res = await tool.handler({ surface: "mcp", limit: 5 })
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
