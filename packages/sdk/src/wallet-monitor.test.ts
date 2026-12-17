/**
 * Phase 3A exhaustive test suite for wallet monitoring read aggregation, single-writer safety,
 * outage semantics, plan transitions, concurrency, cross-account isolation, and task consolidation.
 */
import { describe, expect, test } from "bun:test"
import {
  aggregateWalletMonitoring,
  CANDLE_ACTIVITY_DELIVERY_MODES,
  CandleClient,
  createWalletMonitorClient,
  extractTokenInspectionFacts,
  fetchMemberFeeBps,
  type HaccFollowRow,
  type HaccMeLimits,
  HaccValidationError,
  monitoredWalletKey,
  normalizeMonitoredAddress,
  parsePreflightBatchInline,
  parsePreflightBatchText,
  resolvePreflightFreshOption,
  summarizeEvaluationAccess,
  type WatchlistEntry,
} from "./index"

const AGENT_URL = "https://api.alpha.candle.tv"
const DATA_URL = "https://data.candle.tv"
const LIVE_KEY = "cndl_live_phase3a_monitor_key"
const TEST_KEY = "cndl_test_phase3a_monitor_key"
const ACCOUNT_A = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa"
const ACCOUNT_B = "0xBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBb"

// Two distinct valid base58 Solana addresses differing ONLY in case on the final letter.
const SOL_CASE_A = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
const SOL_CASE_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFiN"
const SOL_ONLY_WATCH = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"
const SOL_ONLY_FOLLOW = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"
const HOOD_MIXED = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"
const HOOD_LOWER = HOOD_MIXED.toLowerCase()

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
}

function makeStatefulHarness(initial?: {
  account?: string
  plan?: "free" | "pro" | "max"
  followCapOverride?: number | null
  watchlistMax?: number
  watchlist?: WatchlistEntry[]
  follows?: HaccFollowRow[]
  agentDown?: boolean
  agentScopeMissing?: boolean
  dataDown?: boolean
  limitsDown?: boolean
  followsAccountOverride?: string
}) {
  const account = initial?.account ?? ACCOUNT_A
  let plan: "free" | "pro" | "max" = initial?.plan ?? "pro"
  let followCapOverride = initial?.followCapOverride ?? null
  const watchlistMax = initial?.watchlistMax ?? 200
  let watchlist: WatchlistEntry[] = [...(initial?.watchlist ?? [])]
  let follows: HaccFollowRow[] = [...(initial?.follows ?? [])]
  let nextWatchId = 100
  let nextFollowId = 500
  let agentDown = initial?.agentDown ?? false
  const agentScopeMissing = initial?.agentScopeMissing ?? false
  let dataDown = initial?.dataDown ?? false
  let limitsDown = initial?.limitsDown ?? false
  let followsAccountOverride = initial?.followsAccountOverride

  const calls: RecordedCall[] = []

  const effectiveFollowCap = () => {
    const tierDefault = plan === "max" ? 1000 : plan === "pro" ? 25 : 0
    if (plan === "free") return 0
    return followCapOverride !== null ? Math.max(followCapOverride, tierDefault) : tierDefault
  }

  const effectiveFollowRows = (): HaccFollowRow[] => {
    const cap = effectiveFollowCap()
    return follows.map((row, idx) => {
      const userAddress = followsAccountOverride ?? row.user_address
      if (row.heat === "live" && idx + 1 > cap) {
        return { ...row, user_address: userAddress, heat: "paused", paused_reason: "plan" }
      }
      return { ...row, user_address: userAddress }
    })
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = input instanceof Request ? input.url : String(input)
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const headersObj: Record<string, string> = {}
    for (const [k, v] of new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    ).entries()) {
      headersObj[k.toLowerCase()] = v
    }
    const body = typeof init?.body === "string" ? init.body : undefined
    calls.push({ url: urlStr, method, headers: headersObj, body })

    const parsed = new URL(urlStr)

    // Never allow unintended x402 billing header from wallet monitoring!
    if (parsed.origin === new URL(DATA_URL).origin) {
      if (dataDown) {
        return Response.json({ error: "Candle Data unavailable" }, { status: 503 })
      }
      if (parsed.pathname === "/v1/me/limits" && method === "GET") {
        if (limitsDown) return Response.json({ error: "limits unavailable" }, { status: 503 })
        const bodyOut: HaccMeLimits = {
          plan,
          follows: { cap: effectiveFollowCap(), used: follows.length },
          rules: { cap: plan === "max" ? 50 : plan === "pro" ? 10 : 0, used: 0 },
          groups: { cap: plan === "max" ? 20 : plan === "pro" ? 3 : 0, used: 0 },
          group_wallets: { cap: 1000 },
        }
        return Response.json(bodyOut, { status: 200 })
      }
      if (parsed.pathname === "/v1/me/follows" && method === "GET") {
        if (plan === "free") {
          return Response.json({ error: "Pro or Max plan required", code: "PLAN_REQUIRED" }, { status: 403 })
        }
        return Response.json({ follows: effectiveFollowRows() }, { status: 200 })
      }
      if (parsed.pathname === "/v1/me/follows" && method === "POST") {
        if (plan === "free") {
          return Response.json({ error: "Pro or Max plan required", code: "PLAN_REQUIRED" }, { status: 403 })
        }
        const payload = JSON.parse(body ?? "{}") as { chain: "solana" | "hood"; address: string }
        const norm = normalizeMonitoredAddress(payload.chain, payload.address)
        if (!norm.ok) return Response.json({ error: "invalid address" }, { status: 400 })
        const existing = follows.find((f) => f.chain === payload.chain && f.address === norm.address)
        if (existing) {
          return Response.json({ follow: existing, already: true }, { status: 200 })
        }
        const cap = effectiveFollowCap()
        if (follows.length >= cap) {
          return Response.json({ error: `follow cap reached (${follows.length} of ${cap})` }, { status: 429 })
        }
        const row: HaccFollowRow = {
          id: ++nextFollowId,
          user_address: account,
          wallet_id: nextFollowId + 1000,
          chain: payload.chain,
          address: norm.address,
          heat: "live",
          paused_reason: null,
          paused_at: null,
          created_at: "2026-12-15T00:00:00.000Z",
        }
        follows.push(row)
        return Response.json({ follow: row, already: false }, { status: 201 })
      }
      if (parsed.pathname.startsWith("/v1/me/follows/") && method === "DELETE") {
        if (plan === "free") {
          return Response.json({ error: "Pro or Max plan required", code: "PLAN_REQUIRED" }, { status: 403 })
        }
        const id = Number(parsed.pathname.split("/").pop())
        const before = follows.length
        follows = follows.filter((f) => f.id !== id)
        if (follows.length === before) return Response.json({ error: "follow not found" }, { status: 404 })
        return new Response(null, { status: 204 })
      }
      if (parsed.pathname === "/v1/me/signals" && method === "GET") {
        return Response.json({ signals: [{ id: 901, pattern: "smart_money_buy" }], next_after: 901 }, { status: 200 })
      }
    }

    if (parsed.origin === new URL(AGENT_URL).origin) {
      if (agentDown) {
        return Response.json({ success: false, error: { code: "UNAVAILABLE", message: "Agent down" } }, { status: 503 })
      }
      if (parsed.pathname === "/api/v1/agent/wallets/embedded" && method === "GET") {
        return Response.json({ success: true, account, username: "alice", wallets: { solana: null, evm: null } })
      }
      if (parsed.pathname === "/api/v1/agent/tracked-wallets" && method === "GET") {
        if (agentScopeMissing) {
          return Response.json(
            { success: false, error: { code: "SCOPE_MISSING", message: "account:read or launch:write required" } },
            { status: 403 },
          )
        }
        return Response.json(
          { success: true, wallets: watchlist, max: watchlistMax },
          { headers: { "X-Candle-Account-Id": account } },
        )
      }
      if (parsed.pathname === "/api/v1/agent/tracked-wallets" && method === "POST") {
        const payload = JSON.parse(body ?? "{}") as { chain: "solana" | "hood"; address: string; label?: string }
        const norm = normalizeMonitoredAddress(payload.chain, payload.address)
        if (!norm.ok) {
          return Response.json(
            { success: false, error: { code: "VALIDATION_FAILED", message: "bad address" } },
            { status: 400 },
          )
        }
        const existing = watchlist.find((w) => w.chain === payload.chain && w.address === norm.address)
        if (existing) {
          return Response.json({ success: true, id: existing.id, created: false, address: norm.address })
        }
        if (watchlist.length >= watchlistMax) {
          return Response.json(
            {
              success: false,
              error: { code: "VALIDATION_FAILED", message: `You can watch at most ${watchlistMax} wallets.` },
            },
            { status: 400 },
          )
        }
        const id = `tw_${++nextWatchId}`
        watchlist.push({
          id,
          chain: payload.chain,
          address: norm.address,
          ...(payload.label ? { label: payload.label } : {}),
          createdAt: 1_765_700_000_000,
        })
        return Response.json({ success: true, id, created: true, address: norm.address })
      }
      if (parsed.pathname === "/api/v1/agent/tracked-wallets/bulk" && method === "POST") {
        const payload = JSON.parse(body ?? "{}") as { chain: "solana" | "hood"; text: string; label?: string }
        const lines = payload.text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
        let added = 0
        let alreadyWatched = 0
        let skipped = 0
        const rejected: Array<{ line: number; raw: string; reason: string }> = []
        const seen = new Set<string>()
        let duplicates = 0
        lines.forEach((raw, idx) => {
          const norm = normalizeMonitoredAddress(payload.chain, raw)
          if (!norm.ok) {
            rejected.push({ line: idx + 1, raw, reason: norm.reason })
            return
          }
          if (seen.has(norm.address)) {
            duplicates += 1
            return
          }
          seen.add(norm.address)
          if (watchlist.some((w) => w.chain === payload.chain && w.address === norm.address)) {
            alreadyWatched += 1
            return
          }
          if (watchlist.length >= watchlistMax) {
            skipped += 1
            return
          }
          watchlist.push({
            id: `tw_${++nextWatchId}`,
            chain: payload.chain,
            address: norm.address,
            ...(payload.label ? { label: payload.label } : {}),
            createdAt: 1_765_700_000_000,
          })
          added += 1
        })
        return Response.json({
          success: true,
          added,
          alreadyWatched,
          skipped,
          found: seen.size,
          duplicates,
          truncated: false,
          rejected,
          max: watchlistMax,
        })
      }
      if (parsed.pathname === "/api/v1/agent/tracked-wallets/from-holdings" && method === "POST") {
        const payload = JSON.parse(body ?? "{}") as { mints: string[] }
        return Response.json({
          success: true,
          added: payload.mints.length,
          alreadyWatched: 0,
          skipped: 0,
          resolved: payload.mints.length,
          max: watchlistMax,
        })
      }
      if (parsed.pathname.startsWith("/api/v1/agent/tracked-wallets/") && method === "DELETE") {
        const id = decodeURIComponent(parsed.pathname.split("/").pop() ?? "")
        const before = watchlist.length
        watchlist = watchlist.filter((w) => w.id !== id)
        if (watchlist.length === before) {
          return Response.json(
            { success: false, error: { code: "VALIDATION_FAILED", message: "No such tracked wallet" } },
            { status: 404 },
          )
        }
        return Response.json({ success: true })
      }
    }

    return Response.json({ error: `Unhandled ${method} ${urlStr}` }, { status: 404 })
  }) as unknown as typeof fetch

  return {
    fetchImpl,
    calls,
    setPlan(next: "free" | "pro" | "max") {
      plan = next
    },
    setFollowCapOverride(cap: number | null) {
      followCapOverride = cap
    },
    setAgentDown(down: boolean) {
      agentDown = down
    },
    setDataDown(down: boolean) {
      dataDown = down
    },
    setLimitsDown(down: boolean) {
      limitsDown = down
    },
    setFollowsAccountOverride(addr: string | undefined) {
      followsAccountOverride = addr
    },
    getWatchlist: () => watchlist,
    getFollows: () => follows,
  }
}

describe("Wallet monitoring address normalization and join keys", () => {
  test("preserves exact Solana base58 case while normalizing Hood/EVM addresses to lowercase", () => {
    const a = normalizeMonitoredAddress("solana", ` ${SOL_CASE_A} `)
    const b = normalizeMonitoredAddress("solana", SOL_CASE_B)
    expect(a).toEqual({ ok: true, address: SOL_CASE_A })
    expect(b).toEqual({ ok: true, address: SOL_CASE_B })
    expect(monitoredWalletKey("solana", SOL_CASE_A)).not.toBe(monitoredWalletKey("solana", SOL_CASE_B))

    const hood = normalizeMonitoredAddress("hood", `  ${HOOD_MIXED}  `)
    expect(hood).toEqual({ ok: true, address: HOOD_LOWER })
    expect(normalizeMonitoredAddress("hood", "not-an-evm-address")).toEqual({ ok: false, reason: "bad_evm_address" })
    expect(normalizeMonitoredAddress("solana", "0x1111111111111111111111111111111111111111")).toEqual({
      ok: false,
      reason: "bad_solana_address",
    })
  })
})

describe("Read-time aggregated wallet monitoring across watchlist and follows", () => {
  test("joins watchlist-only, follows-only, both, mixed Solana case, and case-insensitive EVM addresses", async () => {
    const harness = makeStatefulHarness({
      plan: "max",
      watchlistMax: 200,
      watchlist: [
        { id: "tw_1", chain: "solana", address: SOL_ONLY_WATCH, label: "Dev Alpha", createdAt: 1000 },
        { id: "tw_2", chain: "solana", address: SOL_CASE_A, label: "Case A", createdAt: 1001 },
        { id: "tw_3", chain: "hood", address: HOOD_MIXED, label: "Hood Trader", createdAt: 1002 },
      ],
      follows: [
        {
          id: 10,
          user_address: ACCOUNT_A.toLowerCase(),
          wallet_id: 1010,
          chain: "solana",
          address: SOL_CASE_B, // Different case from SOL_CASE_A -> MUST NOT merge!
          heat: "live",
          paused_reason: null,
          paused_at: null,
          created_at: "2026-12-14T10:00:00Z",
        },
        {
          id: 11,
          user_address: ACCOUNT_A,
          wallet_id: 1011,
          chain: "solana",
          address: SOL_ONLY_FOLLOW,
          heat: "paused",
          paused_reason: "capacity",
          paused_at: "2026-12-14T11:00:00Z",
          created_at: "2026-12-14T10:05:00Z",
        },
        {
          id: 12,
          user_address: ACCOUNT_A,
          wallet_id: 1012,
          chain: "hood",
          address: HOOD_LOWER, // Lowercase twin of HOOD_MIXED -> MUST merge!
          heat: "live",
          paused_reason: null,
          paused_at: null,
          created_at: "2026-12-14T10:10:00Z",
        },
      ],
    })

    const client = createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: LIVE_KEY,
      fetch: harness.fetchImpl,
    })
    const snapshot = await client.read()

    expect(snapshot.accountVerified).toBe(true)
    expect(snapshot.account).toBe(ACCOUNT_A.toLowerCase())
    expect(snapshot.owners.watchlist).toEqual({ status: "available", used: 3, max: 200 })
    expect(snapshot.owners.follows).toMatchObject({
      status: "available",
      plan: "max",
      used: 3,
      cap: 1000,
      liveCount: 2,
      pausedCount: 1,
      limitsStatus: "available",
    })

    // 5 entries total: HOOD merged, SOL_CASE_A and SOL_CASE_B kept distinct, plus SOL_ONLY_WATCH and SOL_ONLY_FOLLOW.
    expect(snapshot.wallets).toHaveLength(5)
    const byKey = new Map(snapshot.wallets.map((w) => [w.key, w]))

    // In BOTH (joined case-insensitively on Hood):
    const hoodEntry = byKey.get(`hood:${HOOD_LOWER}`)
    expect(hoodEntry?.label).toBe("Hood Trader")
    expect(hoodEntry?.watchlist.state).toBe("subscribed")
    expect(hoodEntry?.follows).toMatchObject({ state: "subscribed", id: 12, heat: "live", pausedReason: null })

    // Watchlist only:
    expect(byKey.get(`solana:${SOL_ONLY_WATCH}`)?.watchlist.state).toBe("subscribed")
    expect(byKey.get(`solana:${SOL_ONLY_WATCH}`)?.follows).toEqual({ state: "not_subscribed" })

    // Follows only (paused on capacity):
    expect(byKey.get(`solana:${SOL_ONLY_FOLLOW}`)?.watchlist).toEqual({ state: "not_subscribed" })
    expect(byKey.get(`solana:${SOL_ONLY_FOLLOW}`)?.follows).toMatchObject({
      state: "subscribed",
      heat: "paused",
      pausedReason: "capacity",
    })

    // Mixed Solana case stays strictly separate:
    expect(byKey.get(`solana:${SOL_CASE_A}`)?.watchlist.state).toBe("subscribed")
    expect(byKey.get(`solana:${SOL_CASE_A}`)?.follows).toEqual({ state: "not_subscribed" })
    expect(byKey.get(`solana:${SOL_CASE_B}`)?.watchlist).toEqual({ state: "not_subscribed" })
    expect(byKey.get(`solana:${SOL_CASE_B}`)?.follows.state).toBe("subscribed")

    // Zero unintended x402 billing headers sent on any call.
    expect(harness.calls.every((c) => c.headers["x-hacc-pay"] === undefined)).toBe(true)
  })

  test("handles plan changes (Free <-> Pro <-> Max) including account overrides and legacy paused memberships", async () => {
    // Start on Max with 27 follows and 1 watchlist entry.
    const maxFollows: HaccFollowRow[] = Array.from({ length: 27 }, (_, i) => ({
      id: i + 1,
      user_address: ACCOUNT_A,
      wallet_id: 2000 + i,
      chain: "hood" as const,
      address: `0x${(i + 1).toString(16).padStart(40, "0")}`,
      heat: "live" as const,
      paused_reason: null,
      paused_at: null,
      created_at: "2026-12-14T00:00:00Z",
    }))
    const harness = makeStatefulHarness({
      plan: "max",
      followCapOverride: 1500,
      watchlist: [{ id: "tw_legacy", chain: "solana", address: SOL_ONLY_WATCH, createdAt: 0 }],
      follows: maxFollows,
    })

    const client = createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: LIVE_KEY,
      fetch: harness.fetchImpl,
    })

    // 1. Max with account override (1,500 cap > 1,000 default): all 27 live.
    const onMax = await client.read()
    expect(onMax.owners.follows).toMatchObject({
      status: "available",
      plan: "max",
      cap: 1500,
      liveCount: 27,
      pausedCount: 0,
    })

    // 2. Downgrade Max -> Pro (without override -> 25 cap): first 25 live, last 2 paused on "plan".
    harness.setFollowCapOverride(null)
    harness.setPlan("pro")
    const onPro = await client.read()
    expect(onPro.owners.follows).toMatchObject({
      status: "available",
      plan: "pro",
      cap: 25,
      liveCount: 25,
      pausedCount: 2,
    })
    const pausedEntries = onPro.wallets.filter(
      (w) => w.follows.state === "subscribed" && w.follows.heat === "paused" && w.follows.pausedReason === "plan",
    )
    expect(pausedEntries).toHaveLength(2)

    // 3. Downgrade Pro -> Free: watchlist still works; Data follows marked plan_gated (NOT empty!), surfacing 27 legacy rows on record!
    harness.setPlan("free")
    const onFree = await client.read()
    expect(onFree.owners.watchlist).toEqual({ status: "available", used: 1, max: 200 })
    expect(onFree.owners.follows).toMatchObject({
      status: "plan_gated",
      plan: "free",
      reason: "plan_required",
      cap: 0,
      used: 27,
    })
    expect(onFree.wallets).toHaveLength(1)
    expect(onFree.wallets[0]?.follows).toEqual({ state: "plan_gated", reason: "plan_required" })

    // 4. Re-upgrade Free -> Max: all 27 follows resume live under 1,000 Max default cap!
    harness.setPlan("max")
    const backOnMax = await client.read()
    expect(backOnMax.owners.follows).toMatchObject({
      status: "available",
      plan: "max",
      cap: 1000,
      liveCount: 27,
      pausedCount: 0,
    })
  })

  test("single-service outages explicitly report unknown (distinct from empty) and retain the available owner", async () => {
    const harness = makeStatefulHarness({
      plan: "pro",
      watchlist: [{ id: "tw_1", chain: "solana", address: SOL_ONLY_WATCH, label: "Watch", createdAt: 10 }],
      follows: [
        {
          id: 77,
          user_address: ACCOUNT_A,
          wallet_id: 770,
          chain: "solana",
          address: SOL_ONLY_FOLLOW,
          heat: "live",
          paused_reason: null,
          paused_at: null,
          created_at: "2026-12-14T00:00:00Z",
        },
      ],
    })
    const client = createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: LIVE_KEY,
      fetch: harness.fetchImpl,
    })

    // Case A: Candle Data is down (503) -> Agent watchlist preserved, follows marked unknown!
    harness.setDataDown(true)
    const dataOutage = await client.read()
    expect(dataOutage.owners.watchlist).toEqual({ status: "available", used: 1, max: 200 })
    expect(dataOutage.owners.follows).toMatchObject({ status: "unknown", reason: "unavailable", used: null, cap: null })
    expect(dataOutage.wallets).toHaveLength(1)
    expect(dataOutage.wallets[0]?.follows).toEqual({ state: "unknown", reason: "unavailable" })

    // Case B: Agent API is down (503), Data API is up -> Data follows preserved, watchlist marked unknown!
    harness.setDataDown(false)
    harness.setAgentDown(true)
    const agentOutage = await client.read()
    expect(agentOutage.owners.watchlist).toMatchObject({
      status: "unknown",
      reason: "unavailable",
      used: null,
      max: null,
    })
    expect(agentOutage.owners.follows).toMatchObject({ status: "available", plan: "pro", used: 1, cap: 25 })
    expect(agentOutage.wallets).toHaveLength(1)
    expect(agentOutage.wallets[0]?.watchlist).toEqual({ state: "unknown", reason: "unavailable" })
    expect(agentOutage.wallets[0]?.follows.state).toBe("subscribed")

    // Case C: /v1/me/limits is down while /v1/me/follows is up -> follows still preserved with limitsStatus: unknown!
    harness.setAgentDown(false)
    harness.setLimitsDown(true)
    const limitsOutage = await client.read()
    expect(limitsOutage.owners.follows).toMatchObject({
      status: "available",
      used: 1,
      cap: null,
      limitsStatus: "unknown",
    })
  })

  test("preserves Privy session and cndl_test_ keys for watchlist with zero Data HTTP calls", async () => {
    const harness = makeStatefulHarness({
      watchlist: [{ id: "tw_test", chain: "solana", address: SOL_ONLY_WATCH, label: "TestKey", createdAt: 10 }],
    })

    // cndl_test_ key: Agent watchlist works, Data follows gated locally with ZERO requests to Data origin.
    const testClient = createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: TEST_KEY,
      fetch: harness.fetchImpl,
    })
    const testSnapshot = await testClient.read()
    expect(testSnapshot.owners.watchlist).toEqual({ status: "available", used: 1, max: 200 })
    expect(testSnapshot.owners.follows).toMatchObject({ status: "plan_gated", reason: "test_key_unsupported" })
    expect(harness.calls.filter((c) => c.url.startsWith(DATA_URL))).toHaveLength(0)
    await expect(testClient.follows.add({ chain: "solana", address: SOL_ONLY_WATCH })).rejects.toBeInstanceOf(
      HaccValidationError,
    )
    expect(harness.calls.filter((c) => c.url.startsWith(DATA_URL))).toHaveLength(0)

    // Privy session bearer token: Agent watchlist works with verifiedAccount, zero Data calls.
    harness.calls.length = 0
    const sessionClient = createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      agentAuth: { kind: "bearer", token: "privy_session_jwt" },
      verifiedAccount: ACCOUNT_A,
      fetch: harness.fetchImpl,
    })
    const sessionSnapshot = await sessionClient.read()
    expect(sessionSnapshot.accountVerified).toBe(true)
    expect(sessionSnapshot.owners.watchlist).toEqual({ status: "available", used: 1, max: 200 })
    expect(sessionSnapshot.owners.follows).toMatchObject({ status: "plan_gated", reason: "production_key_required" })
    expect(harness.calls[0]?.headers.authorization).toBe("Bearer privy_session_jwt")
    expect(harness.calls.filter((c) => c.url.startsWith(DATA_URL))).toHaveLength(0)
  })

  test("rejects cross-account reads fail-closed with zero foreign rows merged", async () => {
    const harness = makeStatefulHarness({
      plan: "pro",
      watchlist: [{ id: "tw_1", chain: "solana", address: SOL_ONLY_WATCH, createdAt: 10 }],
      follows: [
        {
          id: 99,
          user_address: ACCOUNT_B, // Different account from ACCOUNT_A!
          wallet_id: 999,
          chain: "solana",
          address: SOL_ONLY_FOLLOW,
          heat: "live",
          paused_reason: null,
          paused_at: null,
          created_at: "2026-12-14T00:00:00Z",
        },
      ],
    })
    const client = createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: LIVE_KEY,
      fetch: harness.fetchImpl,
    })

    const snapshot = await client.read()
    expect(snapshot.owners.watchlist).toEqual({ status: "available", used: 1, max: 200 })
    expect(snapshot.owners.follows).toMatchObject({ status: "unknown", reason: "account_mismatch", used: null })
    // Foreign follow SOL_ONLY_FOLLOW must NEVER enter snapshot.wallets!
    expect(snapshot.wallets.map((w) => w.address)).toEqual([SOL_ONLY_WATCH])
    expect(snapshot.wallets[0]?.follows).toEqual({ state: "unknown", reason: "account_mismatch" })

    // Also test pure aggregator rejecting mixed accounts inside a single Data follows array:
    const mixed = aggregateWalletMonitoring({
      verifiedAccount: null,
      watchlist: { ok: false, reason: "unavailable", error: "down" },
      follows: {
        ok: true,
        follows: [
          {
            id: 1,
            user_address: ACCOUNT_A,
            wallet_id: 1,
            chain: "solana",
            address: SOL_CASE_A,
            heat: "live",
            paused_reason: null,
            paused_at: null,
            created_at: "2026-12-14T00:00:00Z",
          },
          {
            id: 2,
            user_address: ACCOUNT_B,
            wallet_id: 2,
            chain: "solana",
            address: SOL_CASE_B,
            heat: "live",
            paused_reason: null,
            paused_at: null,
            created_at: "2026-12-14T00:00:00Z",
          },
        ],
      },
    })
    expect(mixed.owners.follows).toMatchObject({ status: "unknown", reason: "account_mismatch" })
    expect(mixed.wallets).toEqual([])
  })
})

describe("Single-writer boundaries, partial bulk imports, independent removals, and concurrent retries", () => {
  test("never mirrors writes across lists and supports independent removals and partial /bulk imports", async () => {
    const harness = makeStatefulHarness({ plan: "pro", watchlistMax: 2 })
    const client = createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: LIVE_KEY,
      fetch: harness.fetchImpl,
    })

    // Add to watchlist only -> zero Data writes.
    const addedWatch = await client.watchlist.add({ chain: "hood", address: HOOD_MIXED, label: "Desk" })
    expect(addedWatch.created).toBe(true)
    expect(harness.getFollows()).toHaveLength(0)

    // Partial /bulk import: 1 alreadyWatched, 1 added, 1 skipped over cap (max=2), 1 rejected, 1 duplicate.
    const bulk = await client.watchlist.importBulk({
      chain: "hood",
      text: [
        HOOD_MIXED, // already watched
        "0x1111111111111111111111111111111111111111", // added (now 2/2)
        "0x1111111111111111111111111111111111111111", // duplicate
        "0x2222222222222222222222222222222222222222", // skipped over cap
        "not-valid", // rejected
      ].join("\n"),
      label: "Batch",
    })
    expect(bulk).toMatchObject({
      added: 1,
      alreadyWatched: 1,
      skipped: 1,
      duplicates: 1,
      max: 2,
    })
    expect(bulk.rejected).toHaveLength(1)
    expect(harness.getFollows()).toHaveLength(0) // Zero mirroring to Data follows!

    // Add to Data follows only -> zero Agent watchlist writes.
    const addedFollow = await client.follows.add({ chain: "hood", address: HOOD_MIXED })
    expect(addedFollow.already).toBe(false)
    expect(harness.getWatchlist()).toHaveLength(2)

    // Independent removal: remove from watchlist keeps Data follow alive!
    await client.watchlist.remove(addedWatch.id)
    expect(harness.getWatchlist().some((w) => w.address === HOOD_LOWER)).toBe(false)
    expect(harness.getFollows().some((f) => f.address === HOOD_LOWER)).toBe(true)

    // Independent removal: remove from Data follows leaves other watchlist rows untouched!
    await client.follows.remove(addedFollow.follow.id)
    expect(harness.getFollows()).toHaveLength(0)
    expect(harness.getWatchlist()).toHaveLength(1)
  })

  test("reconcile-before-retry avoids duplicate writes and coalesces concurrent retries", async () => {
    const harness = makeStatefulHarness({ plan: "pro" })
    const client = createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: LIVE_KEY,
      fetch: harness.fetchImpl,
    })

    // Fire 5 concurrent reconcileAdd calls for the same wallet on watchlist and follows.
    const [watchResults, followResults] = await Promise.all([
      Promise.all(
        Array.from({ length: 5 }, () =>
          client.watchlist.reconcileAdd({ chain: "solana", address: SOL_CASE_A, label: "Burst" }),
        ),
      ),
      Promise.all(
        Array.from({ length: 5 }, () => client.follows.reconcileAdd({ chain: "solana", address: SOL_CASE_A })),
      ),
    ])

    // All 5 callers resolved identically, and ONLY ONE POST reached each owner!
    expect(watchResults.every((r) => r.reconciled && !r.alreadyInDesiredState)).toBe(true)
    expect(followResults.every((r) => r.reconciled && !r.alreadyInDesiredState)).toBe(true)
    expect(harness.calls.filter((c) => c.method === "POST" && c.url.endsWith("/tracked-wallets"))).toHaveLength(1)
    expect(harness.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/me/follows"))).toHaveLength(1)

    // Subsequent retry reconciles with owner and issues ZERO additional POSTs!
    harness.calls.length = 0
    const watchRetry = await client.watchlist.reconcileAdd({ chain: "solana", address: SOL_CASE_A })
    const followRetry = await client.follows.reconcileAdd({ chain: "solana", address: SOL_CASE_A })
    expect(watchRetry.alreadyInDesiredState).toBe(true)
    expect(followRetry.alreadyInDesiredState).toBe(true)
    expect(harness.calls.filter((c) => c.method === "POST")).toHaveLength(0)

    // Concurrent reconcileRemove issues ONLY ONE DELETE per owner, then subsequent retry sends ZERO DELETEs!
    harness.calls.length = 0
    await Promise.all([
      ...Array.from({ length: 4 }, () => client.watchlist.reconcileRemove({ chain: "solana", address: SOL_CASE_A })),
      ...Array.from({ length: 4 }, () => client.follows.reconcileRemove({ chain: "solana", address: SOL_CASE_A })),
    ])
    expect(harness.calls.filter((c) => c.method === "DELETE")).toHaveLength(2)

    harness.calls.length = 0
    const watchRemoveRetry = await client.watchlist.reconcileRemove({ chain: "solana", address: SOL_CASE_A })
    const followRemoveRetry = await client.follows.reconcileRemove({ chain: "solana", address: SOL_CASE_A })
    expect(watchRemoveRetry.alreadyInDesiredState).toBe(true)
    expect(followRemoveRetry.alreadyInDesiredState).toBe(true)
    expect(harness.calls.filter((c) => c.method === "DELETE")).toHaveLength(0)
  })

  test("CandleClient exposes walletMonitor, trackedWallets helpers, and data.me.{limits, follows, signals}", async () => {
    const harness = makeStatefulHarness({ plan: "pro" })
    const candle = new CandleClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: LIVE_KEY,
      fetch: harness.fetchImpl,
    })

    await candle.addTrackedWallet({ chain: "solana", address: SOL_CASE_A, label: "SDK" })
    const list = await candle.listTrackedWallets()
    expect(list.wallets).toHaveLength(1)
    expect(list.max).toBe(200)

    const limits = await candle.data.me.limits()
    expect(limits.plan).toBe("pro")
    expect(limits.follows.cap).toBe(25)

    const followed = await candle.data.me.follows.add({ chain: "solana", address: SOL_CASE_A })
    expect(followed.already).toBe(false)

    const meSignals = await candle.data.me.signals({ limit: 10 })
    expect(meSignals.signals).toHaveLength(1)

    const view = await candle.walletMonitor.getWallet("solana", SOL_CASE_A)
    expect(view.wallet.watchlist.state).toBe("subscribed")
    expect(view.wallet.follows.state).toBe("subscribed")
  })
})

describe("Phase 3A task consolidation helpers (inspect token, follow activity, evaluate/backtest)", () => {
  test("token-inspect parses preflight batches, defaults to cached preflight, and keeps provenance & unknown explicit", () => {
    expect(resolvePreflightFreshOption()).toEqual({ fresh: false, mode: "cached" })
    expect(resolvePreflightFreshOption(true)).toEqual({ fresh: true, mode: "refresh" })

    const inline = parsePreflightBatchInline(`solana:${SOL_CASE_A},hood:${HOOD_MIXED}`)
    expect(inline).toEqual([
      { chain: "solana", mint: SOL_CASE_A },
      { chain: "hood", mint: HOOD_MIXED },
    ])
    expect(parsePreflightBatchInline("./tokens.csv")).toBeNull()

    const csv = parsePreflightBatchText(`# comment\nchain,mint\nsolana,${SOL_CASE_A},500\nhood:${HOOD_LOWER}\n`)
    expect(csv).toEqual([
      { chain: "solana", mint: SOL_CASE_A, usd: 500 },
      { chain: "hood", mint: HOOD_LOWER },
    ])

    const facts = extractTokenInspectionFacts({
      chain: "solana",
      mint: SOL_CASE_A,
      preflight: {
        price_usd: 0.42,
        usd: 500,
        quote: { round_trip_impact_pct: 1.8, sellable: true },
        trade_fee: { buy_bps: 30, sell_bps: 30 },
        forensics: { dev_sold_pct: 12.5 },
        holder_quality: { band: "A" },
        freshness_ms: 4200,
        unknown: ["bundle_share"],
      },
      card: {
        generatedAt: 1_765_700_000_000,
        market: { marketCapUsd: 250_000, liquidityUsd: 45_000, updatedAt: 1_765_699_995_000 },
        forensics: { state: "unavailable" },
        hacc: { state: "ok" },
      },
    })
    expect(facts).toEqual({
      chain: "solana",
      mint: SOL_CASE_A,
      priceUsd: 0.42,
      clipUsd: 500,
      marketCapUsd: 250_000,
      liquidityUsd: 45_000,
      roundTripImpactPct: 1.8,
      sellable: true,
      tradeFeeBuyBps: 30,
      tradeFeeSellBps: 30,
      devSoldPct: 12.5,
      holderQualityBand: "A",
      freshnessMs: 4200,
      updatedAt: 1_765_699_995_000,
      provenance: ["preflight", "card"],
      unknown: ["bundle_share", "forensics:unavailable"],
    })
  })

  test("evaluation access summary, memberFeeBps, and activity delivery modes share one authoritative definition", async () => {
    const fee = await fetchMemberFeeBps({
      apiUrl: AGENT_URL,
      apiKey: LIVE_KEY,
      fetch: (async () => Response.json({ feeBps: 40 })) as unknown as typeof fetch,
    })
    expect(fee).toBe(40)

    const access = summarizeEvaluationAccess(
      {
        plan: "pro",
        allowed: true,
        replays: { cap: 5, used: 1, resets_at: "2026-12-16T00:00:00Z" },
        exports: { cap: 5, used: 0, resets_at: "2026-12-16T00:00:00Z" },
        active_job_id: null,
      },
      { window_days: 30, oldest_day: "2026-11-15", newest_settled_day: "2026-12-13" },
    )
    expect(access.plan).toBe("pro")
    expect(access.datasetWindowDays).toBe(30)
    expect(access.bulkHistoryGuidance).toContain("GET /v1/datasets")

    expect(CANDLE_ACTIVITY_DELIVERY_MODES.map((m) => m.mode)).toEqual(["list", "sse", "ws", "datasets"])
  })
})
