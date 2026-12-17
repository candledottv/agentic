import { describe, expect, test } from "bun:test"
import { run } from "../index"
import { createCapture, createFakeStore, createTestDeps } from "../test-support"

const LIVE_KEY = "cndl_live_cli_monitor_fixture"
const TEST_KEY = "cndl_test_cli_monitor_fixture"
const ACCOUNT = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const SOL_ADDR = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
const HOOD_MIXED = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"
const HOOD_LOWER = HOOD_MIXED.toLowerCase()

function runMonitor(
  argv: string[],
  opts: {
    apiKey?: string
    dataDown?: boolean
    plan?: "free" | "pro" | "max"
    readFile?: (path: string) => Promise<string>
    accountHeader?: boolean
    whoamiDown?: boolean
  } = {},
) {
  const calls: Array<{ url: string; method: string; body?: string; headers: Record<string, string> }> = []
  const stdout = createCapture()
  const stderr = createCapture()
  const watchlist = [{ id: "tw_1", chain: "hood", address: HOOD_LOWER, label: "Desk", createdAt: 1000 }]
  const follows = [
    {
      id: 42,
      user_address: ACCOUNT,
      wallet_id: 420,
      chain: "hood",
      address: HOOD_LOWER,
      heat: "live",
      paused_reason: null,
      paused_at: null,
      created_at: "2026-12-14T00:00:00Z",
    },
  ]
  const plan = opts.plan ?? "pro"
  const deps = createTestDeps({
    stdout,
    stderr,
    store: createFakeStore(opts.apiKey !== undefined ? { api_key: opts.apiKey } : { api_key: LIVE_KEY }),
    env: { CANDLE_DATA_URL: "https://data.candle.test" },
    ...(opts.readFile ? { readFile: opts.readFile } : {}),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      const method = (init?.method ?? "GET").toUpperCase()
      const headers: Record<string, string> = {}
      for (const [k, v] of new Headers(init?.headers).entries()) headers[k.toLowerCase()] = v
      const body = typeof init?.body === "string" ? init.body : undefined
      calls.push({ url, method, body, headers })
      const u = new URL(url)
      if (u.origin === "https://data.candle.test") {
        if (opts.dataDown) return Response.json({ error: "down" }, { status: 503 })
        if (u.pathname === "/v1/me/limits") {
          return Response.json({
            plan,
            follows: { cap: plan === "max" ? 1000 : plan === "pro" ? 25 : 0, used: follows.length },
            rules: { cap: 10, used: 0 },
            groups: { cap: 3, used: 0 },
            group_wallets: { cap: 1000 },
          })
        }
        if (u.pathname === "/v1/me/follows" && method === "GET") {
          if (plan === "free") return Response.json({ error: "Pro required" }, { status: 403 })
          return Response.json({ follows })
        }
        if (u.pathname === "/v1/me/follows" && method === "POST") {
          const parsed = JSON.parse(body ?? "{}") as { chain: string; address: string }
          return Response.json(
            {
              follow: {
                id: 99,
                user_address: ACCOUNT,
                wallet_id: 990,
                chain: parsed.chain,
                address: parsed.address,
                heat: "live",
                paused_reason: null,
                paused_at: null,
                created_at: "2026-12-15T00:00:00Z",
              },
              already: false,
            },
            { status: 201 },
          )
        }
        if (u.pathname.startsWith("/v1/me/follows/") && method === "DELETE") {
          return new Response(null, { status: 204 })
        }
      }
      if (u.pathname === "/api/v1/agent/wallets/embedded") {
        if (opts.whoamiDown) return Response.json({ success: false }, { status: 503 })
        return Response.json({
          success: true,
          account: ACCOUNT,
          username: "alice",
          wallets: { solana: null, evm: null },
        })
      }
      if (u.pathname === "/api/v1/agent/tracked-wallets" && method === "GET") {
        return Response.json(
          { success: true, wallets: watchlist, max: 200 },
          opts.accountHeader === false ? undefined : { headers: { "X-Candle-Account-Id": ACCOUNT } },
        )
      }
      if (u.pathname === "/api/v1/agent/tracked-wallets" && method === "POST") {
        const parsed = JSON.parse(body ?? "{}") as { address: string }
        return Response.json({ success: true, id: "tw_2", created: true, address: parsed.address })
      }
      if (u.pathname === "/api/v1/agent/tracked-wallets/bulk" && method === "POST") {
        return Response.json({
          success: true,
          added: 1,
          alreadyWatched: 1,
          skipped: 0,
          found: 2,
          duplicates: 0,
          truncated: false,
          rejected: [],
          max: 200,
        })
      }
      if (u.pathname === "/api/v1/agent/tracked-wallets/from-holdings" && method === "POST") {
        return Response.json({ success: true, added: 1, alreadyWatched: 0, skipped: 0, resolved: 1, max: 200 })
      }
      if (u.pathname.startsWith("/api/v1/agent/tracked-wallets/") && method === "DELETE") {
        return Response.json({ success: true })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    }) as unknown as typeof fetch,
  })
  return run(["--no-verify-account", "--api-url", "https://api.candle.test", ...argv], deps).then((code) => ({
    code,
    stdout: stdout.text,
    stderr: stderr.text,
    calls,
  }))
}

describe("CLI candle monitor commands", () => {
  test("list aggregates both owners, preserves caps, and degrades explicitly on Data outage or test key", async () => {
    const ok = await runMonitor(["monitor", "list", "--json"])
    expect(ok.code).toBe(0)
    const body = JSON.parse(ok.stdout)
    expect(body.owners.watchlist).toEqual({ status: "available", used: 1, max: 200 })
    expect(body.owners.follows).toMatchObject({ status: "available", plan: "pro", used: 1, cap: 25 })
    expect(body.wallets).toHaveLength(1)
    expect(body.wallets[0].watchlist.state).toBe("subscribed")
    expect(body.wallets[0].follows.state).toBe("subscribed")
    expect(body.join).toEqual({ status: "joined", account: ACCOUNT })
    expect(ok.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`).sort()).toEqual([
      "GET /api/v1/agent/tracked-wallets",
      "GET /v1/me/follows",
      "GET /v1/me/limits",
    ])

    const outage = await runMonitor(["monitor", "--json"], { dataDown: true })
    expect(outage.code).toBe(0)
    const outageBody = JSON.parse(outage.stdout)
    expect(outageBody.owners.watchlist.status).toBe("available")
    expect(outageBody.owners.follows).toMatchObject({ status: "unknown", reason: "unavailable" })
    expect(outageBody.wallets[0].follows).toEqual({ state: "unknown", reason: "unavailable" })

    const testKey = await runMonitor(["monitor", "list", "--json"], { apiKey: TEST_KEY })
    expect(testKey.code).toBe(0)
    const testBody = JSON.parse(testKey.stdout)
    expect(testBody.owners.follows).toMatchObject({ status: "plan_gated", reason: "test_key_unsupported" })
    expect(testKey.calls.filter((c) => c.url.startsWith("https://data.candle.test"))).toHaveLength(0)
  })

  test("list shows an unavailable join plainly and reports follows under their own credential", async () => {
    const unknownAgent = { accountHeader: false, whoamiDown: true }
    const json = await runMonitor(["monitor", "list", "--json"], unknownAgent)
    expect(json.code).toBe(0)
    const body = JSON.parse(json.stdout)
    expect(body.account).toBeNull()
    expect(body.wallets).toEqual([
      expect.objectContaining({ follows: { state: "unknown", reason: "account_unverified" } }),
    ])
    expect(body.join).toMatchObject({
      status: "unavailable",
      reason: "agent_account_unknown",
      follows: {
        account: ACCOUNT,
        wallets: [expect.objectContaining({ follows: expect.objectContaining({ id: 42 }) })],
      },
    })

    const human = await runMonitor(["monitor", "list"], unknownAgent)
    expect(human.code).toBe(0)
    expect(human.stdout).toContain("not combined (agent_account_unknown)")
    expect(human.stdout).toContain("Candle Data follows, reported separately (not merged)")
    expect(human.stdout).toContain(ACCOUNT)

    const otherChain = await runMonitor(["monitor", "list", "--chain", "solana", "--json"], unknownAgent)
    expect(JSON.parse(otherChain.stdout).join.follows.wallets).toEqual([])
  })

  test("single-writer commands route exclusively to their owner without cross-mirroring", async () => {
    const watched = await runMonitor(["monitor", "watch", "solana", SOL_ADDR, "--label", "Alpha", "--json"])
    expect(watched.code).toBe(0)
    expect(watched.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/v1/agent/tracked-wallets",
    ])

    const imported = await runMonitor(["monitor", "import", "hood", "--text", `${HOOD_MIXED}\n`, "--json"])
    expect(imported.code).toBe(0)
    expect(imported.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/v1/agent/tracked-wallets/bulk",
    ])

    const holdings = await runMonitor(["monitor", "from-holdings", SOL_ADDR, "--json"])
    expect(holdings.code).toBe(0)
    expect(holdings.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "POST /api/v1/agent/tracked-wallets/from-holdings",
    ])

    const unwatched = await runMonitor(["monitor", "unwatch", "tw_1", "--json"])
    expect(unwatched.code).toBe(0)
    expect(unwatched.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "DELETE /api/v1/agent/tracked-wallets/tw_1",
    ])

    const followed = await runMonitor(["monitor", "follow", "hood", HOOD_MIXED, "--json"])
    expect(followed.code).toBe(0)
    expect(followed.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(["POST /v1/me/follows"])

    const unfollowed = await runMonitor(["monitor", "unfollow", "42", "--json"])
    expect(unfollowed.code).toBe(0)
    expect(unfollowed.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual(["DELETE /v1/me/follows/42"])
  })
})
