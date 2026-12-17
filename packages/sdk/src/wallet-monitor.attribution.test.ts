/**
 * Wallet monitoring attribution table: the real monitor client against two synthetic servers
 * (Candle Agent and Candle Data) that resolve each credential to its own account. Every case
 * asserts that no row is filed under an account it was not verified for, that every successful
 * read is still reported, that a combined result appears only when both accounts are known and
 * equal, and how many requests the read made.
 */
import { describe, expect, test } from "bun:test"
import {
  createWalletMonitorClient,
  type HaccFollowRow,
  type MonitoredWalletEntry,
  type WalletMonitoringSnapshot,
  type WatchlistEntry,
} from "./index"

const AGENT_URL = "https://agent.attribution.test"
const DATA_URL = "https://data.attribution.test"
const ACCOUNT_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
const ACCOUNT_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
const CREDENTIALS: Record<string, string> = {
  cndl_live_fixture_a: ACCOUNT_A,
  cndl_live_fixture_a2: ACCOUNT_A,
  cndl_live_fixture_b: ACCOUNT_B,
}
const SHARED_HOOD = "0x1111111111111111111111111111111111111111"

function follow(id: number, account: string, chain: "solana" | "hood", address: string): HaccFollowRow {
  return {
    id,
    user_address: account,
    wallet_id: id * 10,
    chain,
    address,
    heat: "live",
    paused_reason: null,
    paused_at: null,
    created_at: "2026-12-16T00:00:00.000Z",
  }
}

const WATCHLISTS: Record<string, WatchlistEntry[]> = {
  [ACCOUNT_A]: [
    { id: "tw_a_shared", chain: "hood", address: SHARED_HOOD, label: "A desk", createdAt: 1 },
    { id: "tw_a_only", chain: "solana", address: "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T", createdAt: 2 },
  ],
  [ACCOUNT_B]: [
    { id: "tw_b_shared", chain: "hood", address: SHARED_HOOD, label: "B desk", createdAt: 3 },
    { id: "tw_b_only", chain: "solana", address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", createdAt: 4 },
  ],
}

const FOLLOWS: Record<string, HaccFollowRow[]> = {
  [ACCOUNT_A]: [
    follow(101, ACCOUNT_A, "hood", SHARED_HOOD),
    follow(102, ACCOUNT_A, "solana", "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"),
  ],
  [ACCOUNT_B]: [
    follow(201, ACCOUNT_B, "hood", SHARED_HOOD),
    follow(202, ACCOUNT_B, "solana", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFiN"),
  ],
}

type FollowsResponse = "rows" | "empty" | "multi_account" | "free_plan" | "gated" | "unavailable"
type Credentials = "shared" | "separate_same_account" | "separate_other_account"

interface AttributionCase {
  name: string
  header: boolean
  whoami: 200 | 503
  watchlist: 200 | 503
  credentials: Credentials
  follows: FollowsResponse
}

const CREDENTIAL_PAIRS: Record<Credentials, { agent: string; data: string }> = {
  shared: { agent: "cndl_live_fixture_a", data: "cndl_live_fixture_a" },
  separate_same_account: { agent: "cndl_live_fixture_a", data: "cndl_live_fixture_a2" },
  separate_other_account: { agent: "cndl_live_fixture_a", data: "cndl_live_fixture_b" },
}

const CASES: AttributionCase[] = []
for (const header of [true, false]) {
  for (const whoami of [200, 503] as const) {
    for (const watchlist of [200, 503] as const) {
      for (const credentials of Object.keys(CREDENTIAL_PAIRS) as Credentials[]) {
        for (const follows of ["rows", "empty", "multi_account", "free_plan", "gated", "unavailable"] as const) {
          const released =
            !header &&
            whoami === 503 &&
            watchlist === 200 &&
            credentials === "separate_other_account" &&
            follows === "rows"
          CASES.push({
            name: `header=${header ? "present" : "absent"} whoami=${whoami} watchlist=${watchlist} credentials=${credentials} follows=${follows}${released ? " (0.6.67 merged under the Data account)" : ""}`,
            header,
            whoami,
            watchlist,
            credentials,
            follows,
          })
        }
      }
    }
  }
}

function syntheticServers(c: AttributionCase) {
  const calls: string[] = []
  const plan = c.follows === "free_plan" ? "free" : "pro"
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const method = (init?.method ?? "GET").toUpperCase()
    calls.push(`${method} ${url.origin}${url.pathname}`)
    const credential = headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
    const account = CREDENTIALS[credential]
    if (!account) return Response.json({ error: "unknown key" }, { status: 401 })

    if (url.origin === AGENT_URL && url.pathname === "/api/v1/agent/tracked-wallets") {
      if (c.watchlist === 503) {
        return Response.json({ success: false, error: { code: "UNAVAILABLE", message: "down" } }, { status: 503 })
      }
      return Response.json(
        { success: true, wallets: WATCHLISTS[account], max: 200 },
        c.header ? { headers: { "X-Candle-Account-Id": account } } : undefined,
      )
    }
    if (url.origin === AGENT_URL && url.pathname === "/api/v1/agent/wallets/embedded") {
      if (c.whoami === 503) {
        return Response.json({ success: false, error: { code: "UNAVAILABLE", message: "down" } }, { status: 503 })
      }
      return Response.json({ success: true, account, username: null, wallets: { solana: null, evm: null } })
    }
    if (url.origin === DATA_URL && url.pathname === "/v1/me/limits") {
      return Response.json({
        plan,
        follows: { cap: plan === "free" ? 0 : 25, used: FOLLOWS[account]?.length ?? 0 },
        rules: { cap: 10, used: 0 },
        groups: { cap: 3, used: 0 },
        group_wallets: { cap: 1000 },
      })
    }
    if (url.origin === DATA_URL && url.pathname === "/v1/me/follows") {
      if (plan === "free" || c.follows === "gated")
        return Response.json({ error: "requires Pro or Max" }, { status: 403 })
      if (c.follows === "unavailable") return Response.json({ error: "unavailable" }, { status: 503 })
      const rows =
        c.follows === "rows"
          ? FOLLOWS[account]
          : c.follows === "multi_account"
            ? [...(FOLLOWS[ACCOUNT_A] ?? []), ...(FOLLOWS[ACCOUNT_B] ?? [])]
            : []
      return Response.json({ follows: rows })
    }
    return Response.json({ error: "not found" }, { status: 404 })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

function watchlistOwner(id: string): string | undefined {
  return Object.keys(WATCHLISTS).find((account) => WATCHLISTS[account]?.some((row) => row.id === id))
}

function followOwner(id: number): string | undefined {
  return Object.keys(FOLLOWS).find((account) => FOLLOWS[account]?.some((row) => row.id === id))
}

function rowOwners(wallets: readonly MonitoredWalletEntry[]): Array<string | undefined> {
  return wallets.flatMap((w) => [
    ...(w.watchlist.state === "subscribed" ? [watchlistOwner(w.watchlist.id)] : []),
    ...(w.follows.state === "subscribed" ? [followOwner(w.follows.id)] : []),
  ])
}

function watchIds(wallets: readonly MonitoredWalletEntry[]): string[] {
  return wallets.flatMap((w) => (w.watchlist.state === "subscribed" ? [w.watchlist.id] : [])).sort()
}

function followIds(wallets: readonly MonitoredWalletEntry[]): number[] {
  return wallets.flatMap((w) => (w.follows.state === "subscribed" ? [w.follows.id] : [])).sort((a, b) => a - b)
}

function separateFollows(snapshot: WalletMonitoringSnapshot) {
  return snapshot.join?.status === "unavailable" ? snapshot.join.follows : undefined
}

describe("Wallet monitoring attribution table", () => {
  for (const c of CASES) {
    test(c.name, async () => {
      const pair = CREDENTIAL_PAIRS[c.credentials]
      const agentAccount = CREDENTIALS[pair.agent] as string
      const dataAccount = CREDENTIALS[pair.data] as string
      const servers = syntheticServers(c)
      const snapshot = await createWalletMonitorClient({
        apiUrl: AGENT_URL,
        dataApiUrl: DATA_URL,
        apiKey: pair.agent,
        dataApiKey: pair.data,
        fetch: servers.fetchImpl,
      }).read()

      const owners = [...new Set(rowOwners(snapshot.wallets))]
      expect(owners.length).toBeLessThanOrEqual(1)
      if (snapshot.account !== null) expect(owners.every((owner) => owner === snapshot.account)).toBe(true)
      const separate = separateFollows(snapshot)
      if (separate) {
        expect(rowOwners(separate.wallets).every((owner) => owner === dataAccount)).toBe(true)
        expect([null, dataAccount]).toContain(separate.account)
      }
      if (snapshot.owners.follows.plan !== null && snapshot.account !== null) {
        expect(dataAccount).toBe(snapshot.account)
      }

      const watchlistRead = c.watchlist === 200
      const agentKnown = watchlistRead && (c.header || c.whoami === 200)
      expect(watchIds(snapshot.wallets)).toEqual(
        watchlistRead ? (WATCHLISTS[agentAccount] ?? []).map((row) => row.id).sort() : [],
      )
      const reportedFollows = [...followIds(snapshot.wallets), ...followIds(separate?.wallets ?? [])].sort(
        (a, b) => a - b,
      )
      expect(reportedFollows).toEqual(c.follows === "rows" ? (FOLLOWS[dataAccount] ?? []).map((row) => row.id) : [])
      expect(separate?.owner.plan ?? snapshot.owners.follows.plan).toBe(c.follows === "free_plan" ? "free" : "pro")

      const dataAnswered =
        c.follows === "rows" || c.follows === "empty" || c.follows === "free_plan" || c.follows === "gated"
      const joined =
        watchlistRead &&
        dataAnswered &&
        agentKnown &&
        (c.credentials === "shared" || (c.follows === "rows" && dataAccount === agentAccount))
      expect(snapshot.join).toEqual(
        joined ? { status: "joined", account: agentAccount } : expect.objectContaining({ status: "unavailable" }),
      )
      const combined = snapshot.wallets.filter((w) => w.watchlist.state !== "unknown" && w.follows.state !== "unknown")
      expect(combined.length).toBe(joined ? snapshot.wallets.length : 0)
      expect(snapshot.accountVerified).toBe(agentKnown)
      expect(snapshot.account).toBe(
        agentKnown ? agentAccount : !watchlistRead && c.follows === "rows" ? dataAccount : null,
      )

      const whoamiCalls = watchlistRead && !c.header ? 1 : 0
      const followsCalls = c.follows === "free_plan" ? 0 : 1
      expect(servers.calls).toHaveLength(1 + whoamiCalls + 1 + followsCalls)
    })
  }

  test("a session token never counts as the Data credential, even when the strings match", async () => {
    const servers = syntheticServers({
      name: "session",
      header: true,
      whoami: 200,
      watchlist: 200,
      credentials: "shared",
      follows: "empty",
    })
    const snapshot = await createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      agentAuth: { kind: "bearer", token: "cndl_live_fixture_a" },
      dataApiKey: "cndl_live_fixture_a",
      fetch: servers.fetchImpl,
    }).read()
    expect(snapshot.account).toBe(ACCOUNT_A)
    expect(snapshot.join).toMatchObject({ status: "unavailable", reason: "data_account_unknown" })
    expect(snapshot.wallets.every((w) => w.follows.state === "unknown")).toBe(true)
    expect(servers.calls).toHaveLength(3)
  })

  test("the normal Pro/Max path reads identity from the watchlist response in three requests", async () => {
    const servers = syntheticServers({
      name: "normal",
      header: true,
      whoami: 200,
      watchlist: 200,
      credentials: "shared",
      follows: "rows",
    })
    const snapshot = await createWalletMonitorClient({
      apiUrl: AGENT_URL,
      dataApiUrl: DATA_URL,
      apiKey: "cndl_live_fixture_a",
      fetch: servers.fetchImpl,
    }).read()
    expect(servers.calls.sort()).toEqual([
      `GET ${AGENT_URL}/api/v1/agent/tracked-wallets`,
      `GET ${DATA_URL}/v1/me/follows`,
      `GET ${DATA_URL}/v1/me/limits`,
    ])
    expect(snapshot.join).toEqual({ status: "joined", account: ACCOUNT_A })
    expect(snapshot.wallets.find((w) => w.address === SHARED_HOOD)).toMatchObject({
      watchlist: { state: "subscribed", id: "tw_a_shared" },
      follows: { state: "subscribed", id: 101 },
    })
  })
})
