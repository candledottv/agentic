import { describe, expect, test } from "bun:test"
import type { FetchLike } from "./orchestrate"
import { TOOL_NAMES } from "./tools"
import { executeWalletMonitorTool } from "./wallet-monitor-tools"

const LIVE_KEY = "cndl_live_mcp_monitor_fixture"
const TEST_KEY = "cndl_test_mcp_monitor_fixture"
const ACCOUNT = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const SOL_ADDR = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
const HOOD_MIXED = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"
const HOOD_LOWER = HOOD_MIXED.toLowerCase()

function fakeFetch(
  opts: {
    plan?: "free" | "pro" | "max"
    dataDown?: boolean
    foreignFollow?: boolean
    accountHeader?: boolean
    whoamiDown?: boolean
  } = {},
) {
  const seen: Array<{ url: string; method: string; headers: Record<string, string> }> = []
  const plan = opts.plan ?? "pro"
  const doFetch: FetchLike = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase()
    const headers: Record<string, string> = {}
    for (const [k, v] of new Headers(init?.headers).entries()) headers[k.toLowerCase()] = v
    seen.push({ url, method, headers })
    const u = new URL(url)
    if (u.origin === "https://data.candle.test") {
      if (opts.dataDown)
        return Response.json({ error: "down" }, { status: 503 }) as unknown as Awaited<ReturnType<FetchLike>>
      if (u.pathname === "/v1/me/limits") {
        return Response.json({
          plan,
          follows: { cap: plan === "max" ? 1000 : plan === "pro" ? 25 : 0, used: 1 },
          rules: { cap: 10, used: 0 },
          groups: { cap: 3, used: 0 },
          group_wallets: { cap: 1000 },
        }) as unknown as Awaited<ReturnType<FetchLike>>
      }
      if (u.pathname === "/v1/me/follows" && method === "GET") {
        if (plan === "free") {
          return Response.json({ error: "Pro required" }, { status: 403 }) as unknown as Awaited<ReturnType<FetchLike>>
        }
        return Response.json({
          follows: [
            {
              id: 51,
              user_address: opts.foreignFollow ? "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" : ACCOUNT,
              wallet_id: 510,
              chain: "hood",
              address: HOOD_LOWER,
              heat: "live",
              paused_reason: null,
              paused_at: null,
              created_at: "2026-12-14T00:00:00Z",
            },
          ],
        }) as unknown as Awaited<ReturnType<FetchLike>>
      }
      if (u.pathname === "/v1/me/follows" && method === "POST") {
        return Response.json(
          {
            follow: {
              id: 52,
              user_address: ACCOUNT,
              wallet_id: 520,
              chain: "solana",
              address: SOL_ADDR,
              heat: "live",
              paused_reason: null,
              paused_at: null,
              created_at: "2026-12-15T00:00:00Z",
            },
            already: false,
          },
          { status: 201 },
        ) as unknown as Awaited<ReturnType<FetchLike>>
      }
      if (u.pathname === "/v1/me/follows/51" && method === "DELETE") {
        return new Response(null, { status: 204 }) as unknown as Awaited<ReturnType<FetchLike>>
      }
    }
    if (u.pathname === "/api/v1/agent/wallets/embedded") {
      if (opts.whoamiDown) {
        return Response.json({ success: false }, { status: 503 }) as unknown as Awaited<ReturnType<FetchLike>>
      }
      return Response.json({
        success: true,
        account: ACCOUNT,
        username: "alice",
        wallets: { solana: null, evm: null },
      }) as unknown as Awaited<ReturnType<FetchLike>>
    }
    if (u.pathname === "/api/v1/agent/tracked-wallets" && method === "GET") {
      return Response.json(
        {
          success: true,
          wallets: [{ id: "tw_1", chain: "hood", address: HOOD_LOWER, label: "Whale", createdAt: 1000 }],
          max: 200,
        },
        opts.accountHeader === false ? undefined : { headers: { "X-Candle-Account-Id": ACCOUNT } },
      ) as unknown as Awaited<ReturnType<FetchLike>>
    }
    if (u.pathname === "/api/v1/agent/tracked-wallets" && method === "POST") {
      return Response.json({ success: true, id: "tw_2", created: true, address: SOL_ADDR }) as unknown as Awaited<
        ReturnType<FetchLike>
      >
    }
    if (u.pathname === "/api/v1/agent/tracked-wallets/bulk" && method === "POST") {
      return Response.json({
        success: true,
        added: 1,
        alreadyWatched: 0,
        skipped: 0,
        found: 1,
        duplicates: 0,
        truncated: false,
        rejected: [],
        max: 200,
      }) as unknown as Awaited<ReturnType<FetchLike>>
    }
    if (u.pathname === "/api/v1/agent/tracked-wallets/from-holdings" && method === "POST") {
      return Response.json({
        success: true,
        added: 1,
        alreadyWatched: 0,
        skipped: 0,
        resolved: 1,
        max: 200,
      }) as unknown as Awaited<ReturnType<FetchLike>>
    }
    if (u.pathname === "/api/v1/agent/tracked-wallets/tw_1" && method === "DELETE") {
      return Response.json({ success: true }) as unknown as Awaited<ReturnType<FetchLike>>
    }
    return Response.json({ error: "not found" }, { status: 404 }) as unknown as Awaited<ReturnType<FetchLike>>
  }
  return { seen, doFetch }
}

describe("MCP candle_wallet_monitor tool", () => {
  const env = { CANDLE_DATA_URL: "https://data.candle.test" }
  const cfg = { apiUrl: "https://api.candle.test", apiKey: LIVE_KEY }

  test("is registered in TOOL_NAMES and aggregates both owners with explicit outage and cross-account guards", async () => {
    expect(TOOL_NAMES as readonly string[]).toContain("candle_wallet_monitor")

    const { doFetch, seen } = fakeFetch({ plan: "max" })
    const res = await executeWalletMonitorTool("candle_wallet_monitor", { action: "list" }, cfg, env, doFetch)
    expect(res.isError).toBe(false)
    const body = JSON.parse(res.text)
    expect(body.owners.watchlist).toEqual({ status: "available", used: 1, max: 200 })
    expect(body.owners.follows).toMatchObject({ status: "available", plan: "max", cap: 1000, used: 1 })
    expect(body.wallets).toHaveLength(1)
    expect(body.join).toEqual({ status: "joined", account: ACCOUNT })
    expect(seen).toHaveLength(3)
    expect(seen.every((s) => s.headers["x-hacc-pay"] === undefined)).toBe(true)

    const mismatch = fakeFetch({ foreignFollow: true })
    const mismatchRes = await executeWalletMonitorTool(
      "candle_wallet_monitor",
      { action: "list" },
      cfg,
      env,
      mismatch.doFetch,
    )
    expect(mismatchRes.isError).toBe(false)
    const mismatchBody = JSON.parse(mismatchRes.text)
    expect(mismatchBody.owners.follows).toMatchObject({ status: "unknown", reason: "account_mismatch" })
    expect(mismatchBody.join).toMatchObject({
      status: "unavailable",
      reason: "account_mismatch",
      follows: {
        account: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        wallets: [expect.objectContaining({ key: `hood:${HOOD_LOWER}` })],
      },
    })
  })

  test("reports an unavailable join plainly when the Agent account cannot be confirmed", async () => {
    const unknownAgent = fakeFetch({ accountHeader: false, whoamiDown: true })
    const res = await executeWalletMonitorTool(
      "candle_wallet_monitor",
      { action: "list" },
      cfg,
      env,
      unknownAgent.doFetch,
    )
    expect(res.isError).toBe(false)
    const body = JSON.parse(res.text)
    expect(body.account).toBeNull()
    expect(body.wallets).toEqual([
      expect.objectContaining({ follows: { state: "unknown", reason: "account_unverified" } }),
    ])
    expect(body.join).toMatchObject({
      status: "unavailable",
      reason: "agent_account_unknown",
      follows: {
        account: ACCOUNT,
        wallets: [expect.objectContaining({ follows: expect.objectContaining({ id: 51 }) })],
      },
    })
    expect(unknownAgent.seen.map((s) => new URL(s.url).pathname).sort()).toEqual([
      "/api/v1/agent/tracked-wallets",
      "/api/v1/agent/wallets/embedded",
      "/v1/me/follows",
      "/v1/me/limits",
    ])

    const got = await executeWalletMonitorTool(
      "candle_wallet_monitor",
      { action: "get", chain: "solana", address: SOL_ADDR },
      cfg,
      env,
      fakeFetch({ accountHeader: false, whoamiDown: true }).doFetch,
    )
    expect(JSON.parse(got.text).join).toMatchObject({ status: "unavailable", follows: { wallets: [] } })
  })

  test("routes single-writer actions strictly to one owner and rejects test keys on follow writes locally", async () => {
    const f1 = fakeFetch()
    const wAdd = await executeWalletMonitorTool(
      "candle_wallet_monitor",
      { action: "watchlist_add", chain: "solana", address: SOL_ADDR, label: "Scout" },
      cfg,
      env,
      f1.doFetch,
    )
    expect(wAdd.isError).toBe(false)
    expect(f1.seen.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual(["POST /api/v1/agent/tracked-wallets"])

    const f2 = fakeFetch()
    const fAdd = await executeWalletMonitorTool(
      "candle_wallet_monitor",
      { action: "follow_add", chain: "solana", address: SOL_ADDR },
      cfg,
      env,
      f2.doFetch,
    )
    expect(fAdd.isError).toBe(false)
    expect(f2.seen.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual(["POST /v1/me/follows"])

    const f3 = fakeFetch()
    const testRefusal = await executeWalletMonitorTool(
      "candle_wallet_monitor",
      { action: "follow_add", chain: "solana", address: SOL_ADDR },
      { apiUrl: "https://api.candle.test", apiKey: TEST_KEY },
      env,
      f3.doFetch,
    )
    expect(testRefusal.isError).toBe(true)
    expect(JSON.parse(testRefusal.text).code).toBe("TEST_KEY_UNSUPPORTED")
    expect(f3.seen).toHaveLength(0)

    const f4 = fakeFetch()
    const bulk = await executeWalletMonitorTool(
      "candle_wallet_monitor",
      { action: "watchlist_bulk_import", chain: "hood", text: HOOD_MIXED },
      cfg,
      env,
      f4.doFetch,
    )
    expect(bulk.isError).toBe(false)
    expect(f4.seen.map((s) => `${s.method} ${new URL(s.url).pathname}`)).toEqual([
      "POST /api/v1/agent/tracked-wallets/bulk",
    ])
  })
})
