/**
 * BE-1584 (spec 2026-10-17-hyperliquid-phase1-d-management-actions-design.md, sections 3 and 11):
 * `candle perps modify | margin | tpsl | schedule-cancel | flatten | reduce-only` and `close --pct`,
 * against a routed fake of Candle and a small simulated Hyperliquid. What each proves: the body each
 * command sends, that bad input exits 2 before any request, that the plan is confirmed once (and
 * refused without --yes off a TTY), the exit codes (0 confirmed, 1 refused or incomplete, 3 an
 * unanswered signed submit), and which credential each reduce-only write uses.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentWalletOutcome, AgentWalletPerpsTool } from "../../../mcp/src/agent-wallets"
import type { CommandContext } from "../deps"
import { humanText } from "../human-output.test-support"
import { hyperliquidActionHash, hyperliquidL1TypedData } from "../hyperliquid"
import { runRetired as run } from "../retired-commands.test-support"
import { pemToStoredSigner } from "../secret-store"
import { createCapture, createFakeStore, createTestDeps } from "../test-support"
import { agentWalletRunner } from "./mcp-agent-wallets"

const SPOT = JSON.parse(readFileSync(join(import.meta.dir, "../__fixtures__/hyperliquid-spot.json"), "utf8")) as {
  meta: unknown
  ctxs: unknown[]
}
const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const ADDRESS = "0x14791697260e4c9a71f18484c9f997b308e59325"
const BUILDER = "0x7a2b3c4d5e6f708192a3b4c5d6e7f80910a1b2c3"
const SIGNATURE = `0x${"a".repeat(64)}${"b".repeat(64)}1b`
const CLOID = `0x${"1".repeat(32)}`
const NONCE = 1_790_000_000_000
const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

function stamp(action: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    success: true,
    perpOrderId: "perp-1",
    kind: "x",
    network: "mainnet",
    walletId: "wallet",
    address: ADDRESS,
    nonce: NONCE,
    action,
    typedData: hyperliquidL1TypedData(hyperliquidActionHash(action, NONCE), "mainnet"),
    preview: {},
    ...extra,
  }
}

interface Venue {
  positions: { coin: string; szi: string; leverage?: { type: string; value: number } }[]
  orders: Record<string, unknown>[]
  resting?: Record<string, unknown>
  leverage?: { type: string; value: number }
  /** Builder-deployed exchanges perpDexs lists after the main one; none by default. */
  builderDexes?: string[]
  /** Builder exchanges whose account reads answer 500. */
  builderDown?: string[]
  /** Every Hyperliquid /info read answers this status. */
  infoStatus?: number
  builderPositions?: Record<string, { coin: string; szi: string }[]>
  builderOrders?: Record<string, Record<string, unknown>[]>
}

interface Options {
  venue?: Partial<Venue>
  build?: (path: string, body: Record<string, unknown>) => unknown
  exchange?: (action: Record<string, unknown>) => Response | Error
  reduceOnly?: Record<string, unknown> | null
  reduceOnlyWrite?: Record<string, unknown> | Response
  deviceToken?: boolean
  tty?: boolean
  /** Runs as the relay's sign request arrives. */
  onSign?: () => void
  /** The bound key's scopes, as wallet discovery reports them. */
  scopes?: string[]
  /** The EVM TEE wallets bound to this key; by default the one at ADDRESS. */
  wallets?: { id: string; address: string; label: string }[]
}

async function fixture(opts: Options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "candle-perps-manage-"))
  folders.push(dir)
  const venue: Venue = { positions: [], orders: [], ...opts.venue }
  const calls: {
    host: string
    path: string
    method: string
    body: Record<string, unknown> | undefined
    auth?: string
  }[] = []
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    const headers = new Headers(init?.headers)
    calls.push({
      host: url.host,
      path: url.pathname,
      method: init?.method ?? "GET",
      body,
      auth: headers.get("authorization") ?? undefined,
    })
    const ok = (value: unknown) => Response.json(value)
    if (url.host === "api.hyperliquid.xyz" && url.pathname === "/info") {
      if (venue.infoStatus) return new Response("{}", { status: venue.infoStatus })
      if (body.dex && venue.builderDown?.includes(body.dex) && body.type !== "metaAndAssetCtxs")
        return new Response("{}", { status: 500 })
      const universe = [
        { name: "BTC", szDecimals: 5, maxLeverage: 40 },
        { name: "SOL", szDecimals: 3, maxLeverage: 20 },
      ]
      if (body.type === "meta") return ok({ universe })
      // A builder-deployed exchange (perpDexs index 1): one USDC market, asset id 110000.
      if (body.dex === "xyz" && body.type === "metaAndAssetCtxs")
        return ok([
          { universe: [{ name: "xyz:TSLA", szDecimals: 2, maxLeverage: 10 }], collateralToken: 0 },
          [{ midPx: "400", markPx: "400" }],
        ])
      if (body.dex === "xyz" && body.type === "allMids") return ok({ "xyz:TSLA": "400" })
      if (body.type === "metaAndAssetCtxs")
        return ok([
          { universe },
          [
            { midPx: "60000", markPx: "60000" },
            { midPx: "150", markPx: "150" },
          ],
        ])
      if (body.type === "clearinghouseState")
        return ok({
          assetPositions: (body.dex ? (venue.builderPositions?.[body.dex] ?? []) : venue.positions).map((p) => ({
            position: { leverage: { type: "cross", value: 10 }, ...p },
          })),
        })
      if (body.type === "perpDexs")
        return ok([null, ...(venue.builderDexes ?? []).map((name) => ({ name, deployer: `0x${"d".repeat(40)}` }))])
      if (body.type === "allMids") return ok({ BTC: "60000", SOL: "150" })
      if (body.type === "frontendOpenOrders")
        return ok(body.dex ? (venue.builderOrders?.[body.dex] ?? []) : venue.orders)
      if (body.type === "orderStatus")
        return ok({
          status: "order",
          order: { status: "open", order: venue.resting ?? venue.orders.find((o) => o.oid === body.oid) },
        })
      if (body.type === "activeAssetData") return ok({ leverage: venue.leverage ?? { type: "cross", value: 10 } })
      if (body.type === "spotMetaAndAssetCtxs") return ok([SPOT.meta, SPOT.ctxs])
      throw new Error(`unexpected info ${body.type}`)
    }
    if (url.host === "api.hyperliquid.xyz") {
      const answer = opts.exchange?.(body.action) ?? ok({ status: "ok", response: { type: "default" } })
      if (answer instanceof Error) throw answer
      return answer
    }
    if (url.pathname === "/api/v1/agent/wallets/trading")
      return ok({
        scopes: opts.scopes ?? ["perps:write"],
        privyAppId: "app",
        page: (opts.wallets ?? [{ id: "wallet", address: ADDRESS, label: "perps" }]).map((wallet) => ({
          ...wallet,
          chain: "evm",
          active: true,
          allowLaunch: false,
          privyWalletId: "privy-evm",
        })),
        isDone: true,
      })
    if (url.pathname === "/api/v1/agent/keys/self/perps-reduce-only") {
      if (init?.method === "PUT") {
        const w = opts.reduceOnlyWrite ?? {
          success: true,
          keyPrefix: "SelfKey1",
          perpsReduceOnly: true,
          perpsPolicyVersion: 1,
        }
        return w instanceof Response ? w : ok(w)
      }
      if (opts.reduceOnly === null) return new Response("{}", { status: 503 })
      return ok(
        opts.reduceOnly ?? { success: true, keyPrefix: "SelfKey1", perpsReduceOnly: false, perpsPolicyVersion: 0 },
      )
    }
    if (/^\/api\/v1\/agent\/keys\/[A-Za-z0-9]+\/perps-reduce-only$/.test(url.pathname))
      return ok({
        success: true,
        keyPrefix: url.pathname.split("/")[5],
        perpsReduceOnly: body.perpsReduceOnly,
        perpsPolicyVersion: 2,
      })
    if (url.pathname === "/api/v1/agent/perps/config") return ok({ success: true, builder: BUILDER })
    if (url.pathname === "/api/v1/agent/perps/schedule-cancel/ack") return ok({ success: true, acknowledged: true })
    if (url.pathname === "/api/v1/agent/perps/reconcile") return ok({ success: true, settled: [] })
    if (url.pathname.startsWith("/api/v1/agent/perps/")) {
      const built = opts.build?.(url.pathname, body)
      if (built instanceof Response) return built
      if (built !== undefined) return ok(built)
    }
    if (url.pathname.endsWith("/sign")) {
      opts.onSign?.()
      return ok({ success: true, signature: SIGNATURE })
    }
    throw new Error(`Unexpected ${init?.method ?? "GET"} ${url}`)
  }) as typeof fetch
  const stdout = createCapture()
  const stderr = createCapture()
  const deps = createTestDeps({
    fetch: fetcher,
    env: {
      CANDLE_CONFIG_DIR: dir,
      CANDLE_API_KEY: "bound-key",
      CANDLE_HYPERLIQUID_BUILDER: BUILDER,
      ...(opts.deviceToken ? { CANDLE_DEVICE_TOKEN: "cndl_dvc_owner" } : {}),
    },
    store: createFakeStore({ wallet_signer_wallet: pemToStoredSigner(pem) }),
    stdout,
    stderr,
    promptLine: async () => "y",
    ...(opts.tty === false ? { isTTY: { stdin: false, stdout: false, stderr: false } } : {}),
  })
  const candle = () => calls.filter((c) => c.host !== "api.hyperliquid.xyz")
  return { deps, calls, candle, stdout, stderr, venue }
}

const sent = (f: Awaited<ReturnType<typeof fixture>>, suffix: string) =>
  f.calls.find((c) => c.path.endsWith(suffix) && c.method === "POST")?.body

describe("usage is checked before any request (exit 2)", () => {
  for (const argv of [
    ["perps", "modify", "--cloid", CLOID],
    ["perps", "modify", "--cloid", "0x12", "--price", "1"],
    ["perps", "margin", "BTC"],
    ["perps", "margin", "BTC", "--amount", "5", "--mode", "cross"],
    ["perps", "margin", "BTC", "--amount", "-5"],
    ["perps", "margin", "BTC", "--amount", "0"],
    ["perps", "margin", "BTC", "--amount", "1.1234567"],
    ["perps", "margin", "BTC", "--mode", "portfolio"],
    ["perps", "schedule-cancel", "4"],
    ["perps", "schedule-cancel", "60", "--clear"],
    ["perps", "schedule-cancel"],
    ["perps", "close", "BTC", "--pct", "0"],
    ["perps", "close", "BTC", "--pct", "101"],
    ["perps", "close", "BTC", "--pct", "25", "--size", "1"],
    ["perps", "tpsl", "BTC"],
    ["perps", "tpsl", "BTC", "--take-profit", "1", "--remove-tp"],
    ["perps", "tpsl", "BTC", "--target-tp", CLOID],
    ["perps", "reduce-only", "maybe"],
  ])
    test(argv.slice(1).join(" "), async () => {
      const f = await fixture()
      expect(await run([...argv, "--json"], f.deps)).toBe(2)
      expect(f.calls).toEqual([])
    })
})

describe("single management actions", () => {
  test("modify sends the cloid and the new price; the replacement is checked against the resting order", async () => {
    const resting = { coin: "BTC", side: "A", limitPx: "61000", sz: "0.2", oid: 77, reduceOnly: true, tif: "Gtc" }
    const action = {
      type: "modify",
      oid: 77,
      order: { a: 0, b: false, p: "61500", s: "0.2", r: true, t: { limit: { tif: "Gtc" } }, c: `0x${"2".repeat(32)}` },
    }
    const f = await fixture({ venue: { resting }, build: () => stamp(action, { kind: "modify" }) })
    expect(await run(["perps", "modify", "--cloid", CLOID, "--price", "61500", "--yes", "--json"], f.deps)).toBe(0)
    expect(sent(f, "/perps/modify")).toEqual({ walletId: "wallet", cloid: CLOID, price: "61500" })
    // A replacement that flips the side is refused before the relay.
    const flipped = { ...action, order: { ...action.order, b: true } }
    const g = await fixture({ venue: { resting }, build: () => stamp(flipped) })
    expect(await run(["perps", "modify", "--cloid", CLOID, "--price", "61500", "--yes", "--json"], g.deps)).toBe(1)
    expect(g.stderr.text + g.stdout.text).toContain("PERPS_BUILD_REFUSED")
    expect(g.calls.some((c) => c.path.endsWith("/sign"))).toBe(false)
  })

  test("margin --amount tops up; margin --mode keeps leverage and reports both modes", async () => {
    const topUp = { type: "updateIsolatedMargin", asset: 0, isBuy: true, ntli: 5_000_000 }
    const f = await fixture({
      venue: { positions: [{ coin: "BTC", szi: "0.1", leverage: { type: "isolated", value: 5 } }] },
      build: () => stamp(topUp, { kind: "margin" }),
    })
    expect(await run(["perps", "margin", "BTC", "--amount", "5", "--yes", "--json"], f.deps)).toBe(0)
    expect(sent(f, "/perps/margin")).toEqual({ walletId: "wallet", coin: "BTC", amount: "5" })

    const mode = { type: "updateLeverage", asset: 0, isCross: false, leverage: 7 }
    const g = await fixture({
      venue: { leverage: { type: "cross", value: 7 } },
      build: () => stamp(mode, { kind: "leverage", preview: { coin: "BTC" } }),
    })
    expect(await run(["perps", "margin", "BTC", "--mode", "isolated", "--yes", "--json"], g.deps)).toBe(0)
    expect(sent(g, "/perps/leverage")).toEqual({ walletId: "wallet", coin: "BTC", mode: "isolated" })
    expect(JSON.parse(g.stdout.text.trim())).toMatchObject({ requestedMode: "isolated", confirmedMode: "cross" })
  })

  test("schedule-cancel sets, is acknowledged on Candle, and a venue refusal is PERPS_SCHEDULE_CANCEL_REJECTED", async () => {
    const now = 0 // the test deps' fake clock
    const set = { type: "scheduleCancel", time: now + 60_000 }
    const f = await fixture({
      build: () => stamp(set, { kind: "scheduleCancel", time: set.time, preview: { operation: "set" } }),
    })
    expect(await run(["perps", "schedule-cancel", "60", "--yes", "--json"], f.deps)).toBe(0)
    expect(sent(f, "/perps/schedule-cancel")).toEqual({ walletId: "wallet", seconds: 60 })
    expect(sent(f, "/schedule-cancel/ack")).toMatchObject({
      walletId: "wallet",
      perpOrderId: "perp-1",
      exchange: { status: "ok" },
    })
    expect(JSON.parse(f.stdout.text.trim())).toMatchObject({ acknowledged: true, verified: false, operation: "set" })

    const g = await fixture({
      build: () => stamp({ type: "scheduleCancel" }, { kind: "scheduleCancel" }),
      exchange: () => Response.json({ status: "err", response: "Too many cancels scheduled today" }),
    })
    expect(await run(["perps", "schedule-cancel", "--clear", "--yes", "--json"], g.deps)).toBe(1)
    expect(sent(g, "/perps/schedule-cancel")).toEqual({ walletId: "wallet", clear: true })
    expect(g.stderr.text + g.stdout.text).toContain("PERPS_SCHEDULE_CANCEL_REJECTED")
  })

  test("a stale scheduled time is refused before signing; rebuild, never re-time", async () => {
    const stale = { type: "scheduleCancel", time: 2_000 }
    const f = await fixture({ build: () => stamp(stale) })
    expect(await run(["perps", "schedule-cancel", "5", "--yes", "--json"], f.deps)).toBe(1)
    expect(f.calls.some((c) => c.path.endsWith("/sign"))).toBe(false)
  })

  test("close --pct sends the percentage; the client sizes it from its own read and refuses a different size", async () => {
    const close = (s: string) => ({
      type: "order",
      orders: [{ a: 1, b: false, p: "148.5", s, r: true, t: { limit: { tif: "Ioc" } }, c: CLOID }],
      grouping: "na",
      builder: { b: BUILDER, f: 100 },
    })
    const f = await fixture({
      venue: { positions: [{ coin: "SOL", szi: "1.234" }] },
      build: () => stamp(close("0.308")),
    })
    expect(await run(["perps", "close", "SOL", "--pct", "25", "--yes", "--json"], f.deps)).toBe(0)
    expect(sent(f, "/perps/close")).toEqual({ walletId: "wallet", coin: "SOL", pct: "25" })
    const g = await fixture({
      venue: { positions: [{ coin: "SOL", szi: "1.234" }] },
      build: () => stamp(close("0.309")),
    })
    expect(await run(["perps", "close", "SOL", "--pct", "25", "--yes", "--json"], g.deps)).toBe(1)
    expect(g.calls.some((c) => c.path.endsWith("/sign"))).toBe(false)
  })

  test("an answer with no readable leg status is exit 3 with the signed body, never success", async () => {
    const f = await fixture({
      build: () => stamp({ type: "scheduleCancel", time: 60_000 }),
      exchange: () => Response.json({ status: "ok", response: { type: "mystery" } }),
    })
    expect(await run(["perps", "schedule-cancel", "60", "--yes", "--json"], f.deps)).toBe(3)
    expect(f.stderr.text + f.stdout.text).toContain("exchangeBody")
  })
})

function tpslBuild(path: string, body: Record<string, unknown>) {
  if (path === "/api/v1/agent/perps/tpsl")
    return stamp(
      {
        type: "order",
        orders: [
          {
            a: 0,
            b: false,
            p: "62700",
            s: "0.5",
            r: true,
            t: { trigger: { isMarket: true, triggerPx: String(body.triggerPx), tpsl: "tp" } },
            c: `0x${"3".repeat(32)}`,
          },
        ],
        grouping: "positionTpsl",
        builder: { b: BUILDER, f: 100 },
      },
      { cloid: `0x${"3".repeat(32)}` },
    )
  return undefined
}

describe("plans", () => {
  test("tpsl attaches after one confirmation and exits 0 with the plan as JSON", async () => {
    // GET /perps/tpsl is a read (no body): answered from the same router.
    const g = await fixture({
      venue: { positions: [{ coin: "BTC", szi: "0.5" }] },
      build: (path, body) => (body === undefined ? { coin: "BTC", tracked: [], unowned: [] } : tpslBuild(path, body)),
    })
    expect(await run(["perps", "tpsl", "BTC", "--take-profit", "66000", "--yes", "--json"], g.deps)).toBe(0)
    const result = JSON.parse(g.stdout.text.trim())
    expect(result).toMatchObject({ operation: "tpsl", complete: true, settled: [] })
    expect(result.steps).toEqual([expect.objectContaining({ kind: "attach", status: "confirmed" })])
    expect(g.calls.filter((c) => c.path === "/api/v1/agent/perps/reconcile").map((c) => c.body)).toEqual([
      { walletId: "wallet" },
    ])
    expect(sent(g, "/perps/tpsl")).toMatchObject({
      walletId: "wallet",
      coin: "BTC",
      operation: "attach",
      leg: "tp",
      triggerPx: "66000",
    })
  })

  test.each(["replacement", "removal"] as const)("tpsl --hide accepts a plain cancel for %s", async (operation) => {
    const oldOrder = {
      coin: "BTC",
      oid: 77,
      cloid: CLOID,
      side: "A",
      sz: "0.5",
      limitPx: "61750",
      triggerPx: "65000",
      reduceOnly: true,
      isTrigger: true,
      orderType: "Take Profit Market",
    }
    const f = await fixture({
      venue: { positions: [{ coin: "BTC", szi: "0.5" }], orders: [oldOrder] },
      build: (path, body) => {
        if (body === undefined) return { coin: "BTC", tracked: [{ ...oldOrder, leg: "tp" }], unowned: [] }
        if (body.operation === "cancel") return stamp({ type: "cancel", cancels: [{ a: 0, o: oldOrder.oid }] })
        return { ...tpslBuild(path, body), hide: true }
      },
      exchange: (action) => {
        if (action.type === "cancel") {
          f.venue.orders = []
          return Response.json({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } })
        }
        return Response.json({ status: "ok", response: { type: "order", data: { statuses: ["waitingForTrigger"] } } })
      },
    })
    const change = operation === "replacement" ? ["--take-profit", "66000"] : ["--remove-tp"]
    expect(await run(["perps", "tpsl", "BTC", ...change, "--hide", "--yes", "--json"], f.deps)).toBe(0)
    const builds = f.candle().filter((call) => call.method === "POST" && call.path.endsWith("/perps/tpsl"))
    expect(builds[0]?.body).toMatchObject({ operation: "cancel", targetCloid: CLOID })
    expect(builds[0]?.body).not.toHaveProperty("hide")
    expect(builds).toHaveLength(operation === "replacement" ? 2 : 1)
    if (operation === "replacement") expect(builds[1]?.body).toMatchObject({ operation: "attach", hide: true })
    expect(JSON.parse(f.stdout.text.trim())).toMatchObject({ complete: true })
    expect(f.candle().filter((call) => call.path.endsWith("/sign"))).toHaveLength(builds.length)
  })

  test("BE-3755: tpsl shows the build's dex terms and the above-2x fee warning before signing, --yes included", async () => {
    const terms = {
      dex: "xyz",
      dexName: "XYZ",
      deployer: "0xdeployer",
      oracleSetters: [],
      marginMode: "isolated",
      collateral: "USDC",
      feeMultiplier: 3,
      takerFeePct: 0.135,
      makerFeePct: 0.06,
      feeWarning: "This dex charges 3x the main exchange's fee.",
    }
    const g = await fixture({
      venue: { positions: [{ coin: "BTC", szi: "0.5" }] },
      build: (path, body) => {
        if (body === undefined) return { coin: "BTC", tracked: [], unowned: [] }
        const built = tpslBuild(path, body)
        return built ? { ...built, preview: { coin: "BTC", terms } } : undefined
      },
    })
    expect(await run(["perps", "tpsl", "BTC", "--take-profit", "66000", "--yes", "--json"], g.deps)).toBe(0)
    const out = g.stderr.text + g.stdout.text
    expect(out).toContain("builder dex xyz")
    expect(out).toContain("0xdeployer")
    expect(out).toContain("Candle's builder fee is separate")
    expect(out).toContain("3x the main exchange's fee")
    expect(g.calls.some((c) => c.path.endsWith("/sign"))).toBe(true)
  })

  test("BE-3755: tpsl above 2x off a TTY without --yes is refused before any signature", async () => {
    const g = await fixture({
      tty: false,
      venue: { positions: [{ coin: "BTC", szi: "0.5" }] },
      build: (path, body) => {
        if (body === undefined) return { coin: "BTC", tracked: [], unowned: [] }
        const built = tpslBuild(path, body)
        return built ? { ...built, preview: { coin: "BTC", terms: { dex: "xyz", feeWarning: "3x fee" } } } : undefined
      },
    })
    // The plan confirm already needs --yes off a TTY; the fee warning is shown with it, nothing is signed.
    expect(await run(["perps", "tpsl", "BTC", "--take-profit", "66000", "--json"], g.deps)).toBe(1)
    expect(g.calls.some((c) => c.path.endsWith("/sign"))).toBe(false)
  })

  test("off a TTY without --yes the plan is refused before anything is signed", async () => {
    const f = await fixture({
      tty: false,
      venue: { positions: [{ coin: "BTC", szi: "0.5" }] },
      build: (path, body) => (body === undefined ? { coin: "BTC", tracked: [], unowned: [] } : tpslBuild(path, body)),
    })
    expect(await run(["perps", "tpsl", "BTC", "--take-profit", "66000", "--json"], f.deps)).toBe(1)
    expect(f.stderr.text + f.stdout.text).toContain("CONFIRMATION_REQUIRED")
    expect(f.calls.some((c) => c.path === "/api/v1/agent/perps/tpsl" && c.method === "POST")).toBe(false)
  })

  test("flatten: an empty wallet is flat, exit 0; an unanswered close is exit 3 with its signed body", async () => {
    const f = await fixture()
    expect(await run(["perps", "flatten", "--yes", "--json"], f.deps)).toBe(0)
    expect(JSON.parse(f.stdout.text.trim())).toMatchObject({
      operation: "flatten",
      complete: true,
      scope: "main-perps",
    })
    expect(JSON.parse(f.stdout.text.trim())).not.toHaveProperty("settled")
    expect(f.calls.map((c) => c.path)).not.toContain("/api/v1/agent/perps/reconcile")

    const close = {
      type: "order",
      orders: [{ a: 0, b: false, p: "59400", s: "0.5", r: true, t: { limit: { tif: "Ioc" } }, c: CLOID }],
      grouping: "na",
      builder: { b: BUILDER, f: 50 },
    }
    const g = await fixture({
      venue: { positions: [{ coin: "BTC", szi: "0.5" }] },
      build: (path, body) =>
        path.endsWith("/close") ? stamp({ ...close, orders: [{ ...close.orders[0], c: body.clientId }] }) : undefined,
      exchange: () => new Error("socket hang up"),
    })
    expect(await run(["perps", "flatten", "--yes", "--json"], g.deps)).toBe(3)
    const result = JSON.parse(g.stdout.text.trim())
    expect(result.complete).toBe(false)
    expect(result.steps[0]).toMatchObject({ kind: "close", status: "unknown" })
    expect(result.steps[0].exchangeBody).toBeDefined()
  })

  /** BTC open on the main exchange and xyz:TSLA on the builder-deployed xyz exchange. */
  const twoExchanges = () => {
    const positions = [{ coin: "BTC", szi: "0.5" }]
    const builderPositions = { xyz: [{ coin: "xyz:TSLA", szi: "3" }] }
    const closeOf = (coin: string, clientId: string) =>
      stamp({
        type: "order",
        orders: [
          coin === "BTC"
            ? { a: 0, b: false, p: "59400", s: "0.5", r: true, t: { limit: { tif: "Ioc" } }, c: clientId }
            : { a: 110000, b: false, p: "396", s: "3", r: true, t: { limit: { tif: "Ioc" } }, c: clientId },
        ],
        grouping: "na",
        builder: { b: BUILDER, f: 25 },
      })
    return {
      venue: { positions, builderDexes: ["xyz"], builderPositions },
      build: (path: string, body: Record<string, unknown>) =>
        path.endsWith("/close") ? closeOf(String(body.coin), String(body.clientId)) : undefined,
      exchange: (action: Record<string, unknown>) => {
        const asset = (action.orders as { a: number }[])[0]?.a
        if (asset === 0) positions.splice(0, 1)
        if (asset === 110000) builderPositions.xyz.splice(0, 1)
        return Response.json({ status: "ok", response: { type: "order", data: { statuses: [{ filled: {} }] } } })
      },
    } satisfies Options
  }
  const closed = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.calls
      .filter((c) => c.host === "api.hyperliquid.xyz" && c.path === "/exchange")
      .map((c) => ((c.body?.action as { orders: { a: number }[] }).orders[0] as { a: number }).a)
  const command = `candle perps flatten --wallet ${ADDRESS} --scope all`

  test("flatten --yes with no scope while xyz is open: main closes, exit 0 (complete for main), xyz untouched and named with the command that reaches it", async () => {
    for (const json of [true, false]) {
      const f = await fixture(twoExchanges())
      expect(await run(["perps", "flatten", "--wallet", ADDRESS, "--yes", ...(json ? ["--json"] : [])], f.deps)).toBe(0)
      expect(closed(f)).toEqual([0])
      if (json) {
        const result = JSON.parse(f.stdout.text.trim())
        expect(result).toMatchObject({
          operation: "flatten",
          scope: "main-perps",
          complete: true,
          accountFlat: false,
          unread: [],
        })
        expect(result.remaining).toEqual([
          { kind: "position", dex: "xyz", coin: "xyz:TSLA", szi: "3", reason: "scope" },
        ])
        expect(result.warnings.join("\n")).toContain(command)
        expect(result.warnings.join("\n")).toContain("xyz:TSLA")
      } else {
        const text = humanText(f.stdout.text)
        expect(text).toContain(humanText(command))
        expect(text).toContain(humanText("The main perp exchange is flat, but the account is not flat"))
        expect(text).toContain("xyz:TSLA")
        expect(text).toContain(humanText("No perps position or order left on Hyperliquid's main perp exchange"))
        expect(text).not.toContain("on any Hyperliquid exchange")
      }
    }
  })

  test("flatten asks with what is open elsewhere and the command on screen; --scope all lists and closes every exchange's rows", async () => {
    const main = await fixture(twoExchanges())
    let screen = ""
    main.deps.promptLine = async () => {
      screen = humanText(main.stdout.text)
      return "y"
    }
    expect(await run(["perps", "flatten", "--wallet", ADDRESS], main.deps)).toBe(0)
    expect(screen).toContain(humanText(command))
    expect(screen).toContain("xyz:TSLA")
    expect(screen).not.toContain("close xyz:TSLA")

    const all = await fixture(twoExchanges())
    all.deps.promptLine = async () => {
      screen = humanText(all.stdout.text)
      return "y"
    }
    expect(await run(["perps", "flatten", "--wallet", ADDRESS, "--scope", "all"], all.deps)).toBe(0)
    expect(screen).toContain("close BTC")
    expect(screen).toContain("close xyz:TSLA")
    expect(screen).not.toContain(humanText(command))
    expect(closed(all)).toEqual([0, 110000])
    expect(humanText(all.stdout.text)).toContain("No perps position or order on any Hyperliquid exchange")

    const json = await fixture(twoExchanges())
    expect(await run(["perps", "flatten", "--wallet", ADDRESS, "--scope", "all", "--yes", "--json"], json.deps)).toBe(0)
    expect(JSON.parse(json.stdout.text.trim())).toMatchObject({
      scope: "all",
      complete: true,
      accountFlat: true,
      remaining: [],
    })

    // all stays strict: xyz unread is exit 1, main still closes.
    const unread = twoExchanges()
    const down = await fixture({ ...unread, venue: { ...unread.venue, builderDown: ["xyz"] } })
    expect(await run(["perps", "flatten", "--wallet", ADDRESS, "--scope", "all", "--yes", "--json"], down.deps)).toBe(1)
    expect(JSON.parse(down.stdout.text.trim())).toMatchObject({
      scope: "all",
      complete: false,
      accountFlat: null,
      unread: [{ dex: "xyz" }],
    })
    expect(closed(down)).toEqual([0])
  })

  test("flatten --scope takes main-perps or all, checked before any request", async () => {
    const f = await fixture()
    expect(await run(["perps", "flatten", "--scope", "builder", "--json"], f.deps)).toBe(2)
    expect(f.calls).toEqual([])
  })
})

describe("reduce-only", () => {
  test("no argument reads this key's setting", async () => {
    const f = await fixture({
      reduceOnly: { success: true, keyPrefix: "SelfKey1", perpsReduceOnly: true, perpsPolicyVersion: 3 },
    })
    expect(await run(["perps", "reduce-only"], f.deps)).toBe(0)
    expect(humanText(f.stdout.text)).toContain(humanText("Perps reduce-only on Policy version 3"))
  })

  test("on, for this key, uses this key's own credential", async () => {
    const f = await fixture()
    expect(await run(["perps", "reduce-only", "on", "--json"], f.deps)).toBe(0)
    const put = f.calls.find((c) => c.method === "PUT")
    expect(put).toMatchObject({ path: "/api/v1/agent/keys/self/perps-reduce-only", body: { perpsReduceOnly: true } })
  })

  test("off needs the owner's device token; --yes never substitutes", async () => {
    const f = await fixture()
    expect(await run(["perps", "reduce-only", "off", "--json"], f.deps)).toBe(1)
    expect(f.stderr.text + f.stdout.text).toContain("NO_DEVICE_TOKEN")
    expect(f.calls.some((c) => c.method === "PUT")).toBe(false)
    const g = await fixture({ deviceToken: true })
    expect(await run(["perps", "reduce-only", "off", "--key", "AbCd1234", "--json"], g.deps)).toBe(0)
    const put = g.calls.find((c) => c.method === "PUT")
    expect(put).toMatchObject({
      path: "/api/v1/agent/keys/AbCd1234/perps-reduce-only",
      body: { perpsReduceOnly: false },
    })
    expect(put?.auth).toBe("Bearer cndl_dvc_owner")
  })
})

/**
 * Surface roles 3b: under `candle mcp`, a perps write naming a TEE wallet runs as its `candle perps`
 * command, on this machine's keychain. Each proves the same requests and answer as the command, and
 * the MCP client's cancellation: before the first signature nothing is signed or sent; from it on,
 * the call runs to its end.
 */
describe("3b: perps writes on candle mcp's keychain runner", () => {
  const API = "https://api.example.test"
  const openAction = (legs: Record<string, unknown>[] = []) => ({
    type: "order",
    orders: [{ a: 0, b: true, p: "60600", s: "0.01", r: false, t: { limit: { tif: "Ioc" } }, c: CLOID }, ...legs],
    grouping: legs.length ? "normalTpsl" : "na",
    builder: { b: BUILDER, f: 100 },
  })
  const RESTING = { coin: "BTC", side: "A", limitPx: "61000", sz: "0.2", oid: 77, reduceOnly: true, tif: "Gtc" }
  const modifyAction = () => ({
    type: "modify",
    oid: 77,
    order: { a: 0, b: false, p: "61500", s: "0.2", r: true, t: { limit: { tif: "Gtc" } }, c: `0x${"2".repeat(32)}` },
  })
  const spotBuy = () => ({
    type: "order",
    orders: [{ a: 10_107, b: true, p: "69.488", s: "1", r: false, t: { limit: { tif: "Ioc" } }, c: CLOID }],
    grouping: "na",
  })
  const SPOT_STAMP = {
    kind: "spotOrder",
    clientId: CLOID,
    cloid: CLOID,
    builder: null,
    preview: {
      venue: "hyperliquid-spot",
      market: "HYPE/USDC",
      coin: "@107",
      side: "buy",
      terms: { venue: "hyperliquid-spot", base: "HYPE", quote: "USDC", takerFeePct: "0.07", makerFeePct: "0.04" },
    },
  }
  const order = (coin: "BTC" | "SOL", size: string, cloid: string) => ({
    type: "order",
    orders: [
      {
        a: coin === "BTC" ? 0 : 1,
        b: false,
        // 1% past the mid, as the API prices a close (its default slippage, at most 100 bps).
        p: coin === "BTC" ? "59400" : "148.5",
        s: size,
        r: true,
        t: { limit: { tif: "Ioc" } },
        c: cloid,
      },
    ],
    grouping: "na",
    builder: { b: BUILDER, f: 100 },
  })
  const filled = () =>
    Response.json({ status: "ok", response: { type: "order", data: { statuses: [{ filled: {} }] } } })
  const CASES: { tool: AgentWalletPerpsTool; argv: string[]; args: Record<string, unknown>; options: () => Options }[] =
    [
      {
        tool: "candle_perps_close",
        argv: ["close", "SOL", "--pct", "25", "--client-id", CLOID],
        args: { coin: "SOL", pct: "25", clientId: CLOID },
        options: () => ({
          venue: { positions: [{ coin: "SOL", szi: "1.234" }] },
          build: () => stamp(order("SOL", "0.308", CLOID), { clientId: CLOID, cloid: CLOID }),
          exchange: filled,
        }),
      },
      {
        tool: "candle_perps_cancel",
        argv: ["cancel", CLOID],
        args: { cloid: CLOID },
        options: () => ({
          venue: { resting: { coin: "BTC", oid: 1, cloid: CLOID } },
          build: () => stamp({ type: "cancel", cancels: [{ a: 0, o: 1 }] }, { kind: "cancel" }),
        }),
      },
      {
        tool: "candle_perps_tpsl",
        argv: ["tpsl", "BTC", "--take-profit", "66000"],
        args: { coin: "BTC", takeProfit: "66000" },
        options: () => ({
          venue: { positions: [{ coin: "BTC", szi: "0.5" }] },
          build: (path, body) =>
            body === undefined ? { coin: "BTC", tracked: [], unowned: [] } : tpslBuild(path, body),
        }),
      },
      {
        tool: "candle_perps_schedule_cancel",
        argv: ["schedule-cancel", "60"],
        args: { seconds: 60 },
        options: () => ({
          build: () =>
            stamp(
              { type: "scheduleCancel", time: 60_000 },
              { kind: "scheduleCancel", time: 60_000, preview: { operation: "set" } },
            ),
        }),
      },
      {
        tool: "candle_perps_flatten",
        argv: ["flatten"],
        // The MCP server resolves the scope before the runner: the CLI's own default is main-perps.
        args: { scope: "main-perps" },
        options: () => {
          const positions = [
            { coin: "BTC", szi: "0.5" },
            { coin: "SOL", szi: "2" },
          ]
          return {
            venue: { positions },
            build: (path, body) =>
              path.endsWith("/close")
                ? stamp(order(body.coin as "BTC" | "SOL", body.coin === "BTC" ? "0.5" : "2", body.clientId as string))
                : undefined,
            // A filled close leaves the venue without that position.
            exchange: (action) => {
              const asset = (action.orders as { a: number }[])[0]?.a
              positions.splice(
                positions.findIndex((p) => p.coin === (asset === 0 ? "BTC" : "SOL")),
                1,
              )
              return filled()
            },
          }
        },
      },
      {
        tool: "candle_perps_open",
        argv: ["open", "BTC", "long", "0.01", "--client-id", CLOID],
        args: { coin: "BTC", side: "long", size: "0.01", clientId: CLOID },
        options: () => ({
          build: () => stamp(openAction(), { kind: "open", clientId: CLOID, cloid: CLOID }),
          exchange: filled,
        }),
      },
      {
        tool: "candle_perps_modify",
        argv: ["modify", "--cloid", CLOID, "--price", "61500"],
        args: { cloid: CLOID, price: "61500" },
        options: () => ({
          venue: { resting: RESTING },
          build: () => stamp(modifyAction(), { kind: "modify" }),
        }),
      },
      {
        tool: "candle_perps_leverage",
        argv: ["leverage", "SOL", "3", "--isolated"],
        args: { coin: "SOL", leverage: 3, mode: "isolated" },
        options: () => ({
          build: () => stamp({ type: "updateLeverage", asset: 1, isCross: false, leverage: 3 }, { kind: "leverage" }),
        }),
      },
      {
        tool: "candle_perps_spot_order",
        argv: ["spot", "buy", "HYPE/USDC", "1", "--client-id", CLOID],
        args: { pair: "HYPE/USDC", side: "buy", size: "1", clientId: CLOID },
        options: () => ({
          build: () => stamp(spotBuy(), SPOT_STAMP),
          exchange: filled,
        }),
      },
      {
        tool: "candle_perps_spot_cancel",
        argv: ["spot", "cancel", CLOID],
        args: { cloid: CLOID },
        options: () => ({
          venue: { resting: { coin: "@107", oid: 77 } },
          build: () => stamp({ type: "cancel", cancels: [{ a: 10_107, o: 77 }] }, { kind: "spotCancel" }),
        }),
      },
    ]
  /** The tools whose answer names a client id, given or generated: a retry under it never places a second order. */
  const NAMED: ReadonlySet<AgentWalletPerpsTool> = new Set([
    "candle_perps_open",
    "candle_perps_close",
    "candle_perps_spot_order",
  ])

  /** The requests a run made, masking what is random in each: cloids, the hashes they sign, P-256 signatures, workflow ids. */
  const trace = (f: Awaited<ReturnType<typeof fixture>>) =>
    JSON.stringify(f.calls)
      .replace(/0x[0-9a-f]{32}(?![0-9a-f])/g, "<cloid>")
      .replace(/0x[0-9a-f]{64}(?![0-9a-f])/g, "<hash>")
      .replace(/"authorizationSignature":"[^"]+"/g, '"authorizationSignature":"<p256>"')
      .replace(/"workflowId":"[a-z]+-[0-9a-f]+"/g, '"workflowId":"<workflow>"')
  const masked = (text: string) => JSON.parse(text.replace(/0x[0-9a-f]{32}(?![0-9a-f])/g, "<cloid>"))

  /** One call through the runner `candle mcp` hands its server, cancelled when `cancel` aborts. */
  async function viaRunner(
    f: Awaited<ReturnType<typeof fixture>>,
    tool: AgentWalletPerpsTool,
    args: Record<string, unknown>,
    cancel = new AbortController(),
  ): Promise<AgentWalletOutcome> {
    const ctx: CommandContext = { deps: f.deps, json: true, apiUrl: API, verifyAccount: false }
    return agentWalletRunner(ctx)({
      tool,
      args: { ...args, wallet: ADDRESS },
      signal: cancel.signal,
      hungUp: new AbortController().signal,
      started: async () => {},
    })
  }
  const signs = (f: Awaited<ReturnType<typeof fixture>>) => f.calls.filter((c) => c.path.endsWith("/sign")).length
  const submits = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.calls.filter((c) => c.host === "api.hyperliquid.xyz" && c.path === "/exchange").length

  for (const { tool, argv, args, options } of CASES)
    test(`${tool}: the same requests and answer as candle perps ${argv[0]}`, async () => {
      const cli = await fixture(options())
      const code = await run(
        ["--api-url", API, "--no-verify-account", "perps", ...argv, "--wallet", ADDRESS, "--yes", "--json"],
        cli.deps,
      )
      expect(code).toBe(0)
      const mcp = await fixture(options())
      const outcome = await viaRunner(mcp, tool, args)
      expect(outcome.exitCode).toBe(code)
      expect(trace(mcp)).toBe(trace(cli))
      // The runner names the client id of an open, close or spot order, as every agent-wallet answer names its id.
      const named = NAMED.has(tool) ? { clientId: "<cloid>" } : {}
      expect(masked(outcome.output)).toEqual({ ...masked(cli.stdout.text), ...named })
      expect(signs(mcp)).toBeGreaterThan(0)
    })

  for (const { tool, args, options } of CASES)
    test(`${tool}: cancelled before its first signature, nothing is signed or sent`, async () => {
      const cancel = new AbortController()
      const given = options()
      const f = await fixture({
        ...given,
        build: (path, body) => {
          if (body !== undefined) cancel.abort()
          return given.build?.(path, body)
        },
      })
      const outcome = await viaRunner(f, tool, args, cancel)
      expect([signs(f), submits(f)]).toEqual([0, 0])
      expect(outcome.exitCode).toBe(5)
      const answer = JSON.parse(outcome.output)
      expect(answer.code).toBe("CANCELLED")
      expect(answer.message).toContain(
        NAMED.has(tool) ? "Its id is spent" : "Nothing reached Hyperliquid, so sending it again is safe.",
      )
      if (NAMED.has(tool)) expect(answer.clientId).toBe(CLOID)
      if (tool === "candle_perps_flatten") {
        expect(f.calls.filter((c) => c.path.endsWith("/close"))).toHaveLength(1)
        expect(answer.details.steps.map((step: { status: string }) => step.status)).toEqual(["rejected", "rejected"])
      }
    })

  for (const { tool, args, options } of CASES)
    test(`${tool}: cancelled while the relay signs, it runs to its end`, async () => {
      const cancel = new AbortController()
      const f = await fixture({ ...options(), onSign: () => cancel.abort() })
      const outcome = await viaRunner(f, tool, args, cancel)
      expect(cancel.signal.aborted).toBe(true)
      expect(outcome.exitCode).toBe(0)
      expect(submits(f)).toBe(signs(f))
      expect(signs(f)).toBe(tool === "candle_perps_flatten" ? 2 : 1)
    })

  test("flatten: a refusal before anything is built reaches the caller with a top-level code, exit 1", async () => {
    const f = await fixture({ venue: { infoStatus: 500 } })
    const outcome = await viaRunner(f, "candle_perps_flatten", { scope: "main-perps" })
    expect(outcome.exitCode).toBe(1)
    expect(JSON.parse(outcome.output)).toMatchObject({ ok: false, code: "PERPS_UNAVAILABLE" })
    expect([signs(f), submits(f)]).toEqual([0, 0])
  })

  test("flatten: once its first close is signed it runs on, and its answer says what closed and what did not", async () => {
    const cancel = new AbortController()
    const flatten = CASES.find((entry) => entry.tool === "candle_perps_flatten")?.options() as Options
    const f = await fixture({
      ...flatten,
      onSign: () => cancel.abort(),
      exchange: (action) => ((action.orders as { a: number }[])[0]?.a === 1 ? new Error("socket hang up") : filled()),
    })
    const outcome = await viaRunner(f, "candle_perps_flatten", { scope: "main-perps" }, cancel)
    expect(outcome.exitCode).toBe(3)
    const answer = JSON.parse(outcome.output)
    expect(answer.complete).toBe(false)
    expect(answer.steps.map((step: { coin: string; status: string }) => [step.coin, step.status])).toEqual([
      ["BTC", "confirmed"],
      ["SOL", "unknown"],
    ])
    expect(answer.steps[1].exchangeBody).toBeDefined()
  })

  const RUNNER_TOOLS = ["open", "modify", "leverage", "spot_order", "spot_cancel"].map(
    (name) => `candle_perps_${name}` as AgentWalletPerpsTool,
  )
  const caseOf = (tool: AgentWalletPerpsTool) => CASES.find((entry) => entry.tool === tool) as (typeof CASES)[number]

  test("a key without perps:write is refused by name, and nothing is built or signed", async () => {
    for (const tool of RUNNER_TOOLS) {
      const f = await fixture({ ...caseOf(tool).options(), scopes: ["trade"] })
      const outcome = await viaRunner(f, tool, caseOf(tool).args)
      expect([outcome.exitCode, JSON.parse(outcome.output).code]).toEqual([1, "SCOPE_MISSING"])
      expect(JSON.parse(outcome.output).message).toContain("perps:write")
      expect(f.calls.filter((c) => c.path.startsWith("/api/v1/agent/perps/") || c.path.endsWith("/sign"))).toEqual([])
    }
  })

  test("a wallet bound to another key is refused, and nothing is built or signed", async () => {
    for (const tool of RUNNER_TOOLS) {
      const other = { id: "other", address: `0x${"9".repeat(40)}`, label: "mine" }
      const f = await fixture({ ...caseOf(tool).options(), wallets: [other] })
      const outcome = await viaRunner(f, tool, caseOf(tool).args)
      const answer = JSON.parse(outcome.output)
      expect([outcome.exitCode, answer.code]).toEqual([1, "TEE_WALLET_REQUIRED"])
      expect(answer.message).toContain(`No EVM TEE wallet on this key is called "${ADDRESS}"`)
      expect(f.calls.filter((c) => c.path.startsWith("/api/v1/agent/perps/") || c.path.endsWith("/sign"))).toEqual([])
    }
  })

  test("under a reduce-only key, a build that would add risk is refused here even when Candle built it", async () => {
    const reduceOnly = { perpsReduceOnly: true }
    const raised = { type: "updateLeverage", asset: 0, isCross: true, leverage: 20 }
    const adding: [AgentWalletPerpsTool, Record<string, unknown>, Options][] = [
      [
        "candle_perps_open",
        caseOf("candle_perps_open").args,
        { build: () => stamp(openAction(), { kind: "open", clientId: CLOID, cloid: CLOID, ...reduceOnly }) },
      ],
      [
        "candle_perps_modify",
        caseOf("candle_perps_modify").args,
        {
          venue: { resting: { ...RESTING, reduceOnly: false } },
          build: () =>
            stamp(
              { ...modifyAction(), order: { ...modifyAction().order, r: false } },
              { kind: "modify", ...reduceOnly },
            ),
        },
      ],
      [
        "candle_perps_leverage",
        { coin: "BTC", leverage: 20 },
        {
          venue: { positions: [{ coin: "BTC", szi: "0.5" }] },
          build: () => stamp(raised, { kind: "leverage", ...reduceOnly }),
        },
      ],
      [
        "candle_perps_spot_order",
        caseOf("candle_perps_spot_order").args,
        { build: () => stamp(spotBuy(), { ...SPOT_STAMP, ...reduceOnly }) },
      ],
    ]
    for (const [tool, args, options] of adding) {
      const f = await fixture(options)
      const outcome = await viaRunner(f, tool, args)
      const answer = JSON.parse(outcome.output)
      expect([tool, outcome.exitCode, answer.code]).toEqual([tool, 1, "PERPS_BUILD_REFUSED"])
      expect(answer.message).toContain("reduce-only")
      expect([signs(f), submits(f)]).toEqual([0, 0])
    }
  })

  test("an open sent again under its client id returns the first order, and nothing is signed or sent", async () => {
    for (const tool of ["candle_perps_open", "candle_perps_spot_order"] as const) {
      const action = tool === "candle_perps_open" ? openAction() : spotBuy()
      const extra = tool === "candle_perps_open" ? { kind: "open", clientId: CLOID, cloid: CLOID } : SPOT_STAMP
      const f = await fixture({
        build: () => ({ ...stamp(action, extra), replayed: true, status: "submitted", venueStatus: "filled" }),
      })
      const outcome = await viaRunner(f, tool, caseOf(tool).args)
      expect(outcome.exitCode).toBe(0)
      expect(JSON.parse(outcome.output)).toMatchObject({ replayed: true, clientId: CLOID, perpOrderId: "perp-1" })
      expect([signs(f), submits(f)]).toEqual([0, 0])
    }
  })

  test("an open with no client id gets one, named in its answer, and the build is asked for it", async () => {
    const f = await fixture({
      build: (_path, body) =>
        stamp(
          { ...openAction(), orders: [{ ...openAction().orders[0], c: body.clientId }] },
          { kind: "open", clientId: body.clientId, cloid: body.clientId },
        ),
      exchange: filled,
    })
    const { clientId: _given, ...args } = caseOf("candle_perps_open").args
    const outcome = await viaRunner(f, "candle_perps_open", args)
    expect(outcome.exitCode).toBe(0)
    const generated = sent(f, "/perps/open")?.clientId as string
    expect(generated).toMatch(/^0x[0-9a-f]{32}$/)
    expect(JSON.parse(outcome.output).clientId).toBe(generated)
  })

  describe("an open whose order landed but whose take-profit or stop-loss leg was refused says so, and says not to open again", () => {
    const leg = (tpsl: "tp" | "sl", px: string, fill: string) => ({
      a: 0,
      b: false,
      p: px,
      s: "0.01",
      r: true,
      t: { trigger: { isMarket: true, triggerPx: px, tpsl } },
      c: `0x${fill.repeat(32)}`,
    })
    const takeProfit = leg("tp", "62000", "4")
    const stopLoss = leg("sl", "58000", "3")
    for (const { name, legs, first, says } of [
      {
        name: "filled, stop-loss refused",
        legs: [stopLoss],
        first: { filled: { oid: 1, totalSz: "0.01" } },
        says: [
          "The open landed: its order filled on Hyperliquid.",
          "Hyperliquid refused its stop-loss (stop-loss: Trigger price too far), so the BTC position has no stop-loss from this order.",
          "Do not open it again; attach the stop-loss with candle_perps_tpsl.",
        ],
      },
      {
        name: "rests, take-profit and stop-loss refused",
        legs: [takeProfit, stopLoss],
        first: { resting: { oid: 1 } },
        says: [
          "The open landed: its order rests on the book on Hyperliquid with no take-profit and stop-loss.",
          "Any fill is unprotected until they are attached: attach them with candle_perps_tpsl once any of the order fills, since tpsl is refused while there is no BTC position, or cancel the order with candle_perps_cancel.",
          "Do not open it again.",
        ],
      },
    ] as const)
      test(name, async () => {
        const statuses = [first, ...legs.map(() => ({ error: "Trigger price too far" }))]
        const options = (): Options => ({
          build: () =>
            stamp(openAction([...legs]), {
              kind: "open",
              clientId: CLOID,
              cloid: CLOID,
              childCloids: Object.fromEntries(legs.map((l) => [l.t.trigger.tpsl, l.c])),
            }),
          exchange: () => Response.json({ status: "ok", response: { type: "order", data: { statuses } } }),
        })
        const flags = [
          ...(legs.includes(takeProfit) ? ["--tp", "62000"] : []),
          ...(legs.includes(stopLoss) ? ["--sl", "58000"] : []),
        ]
        const cli = await fixture(options())
        const code = await run(
          [
            "--api-url",
            API,
            "--no-verify-account",
            "perps",
            "open",
            "BTC",
            "long",
            "0.01",
            ...flags,
            "--client-id",
            CLOID,
            "--wallet",
            ADDRESS,
            "--yes",
            "--json",
          ],
          cli.deps,
        )
        const mcp = await fixture(options())
        const outcome = await viaRunner(mcp, "candle_perps_open", {
          ...caseOf("candle_perps_open").args,
          ...(legs.includes(takeProfit) ? { takeProfit: "62000" } : {}),
          ...(legs.includes(stopLoss) ? { stopLoss: "58000" } : {}),
        })
        const answers = [
          [code, cli.stdout.text],
          [outcome.exitCode, outcome.output],
        ].map(([exitCode, text]) => ({
          exitCode,
          answer: JSON.parse(String(text).trim().split("\n").at(-1) as string),
        }))
        expect(answers[1]?.answer.message).toBe(answers[0]?.answer.message)
        for (const { exitCode, answer } of answers) {
          expect([exitCode, answer.code]).toEqual([1, "PERPS_LEG_REFUSED"])
          for (const words of says) expect(answer.message).toContain(words)
          expect(answer.details).toMatchObject({
            landed: "filled" in first ? "filled" : "resting",
            clientId: CLOID,
            refusedLegs: legs.map((l) => ({ cloid: l.c, error: "Trigger price too far" })),
          })
        }
        expect(mcp.calls.map((c) => c.path)).toContain("/api/v1/agent/perps/reconcile")
      })
  })

  test("a wallet not set up on Hyperliquid is answered with the setup command, for that wallet", async () => {
    for (const code of ["PERPS_SETUP_REQUIRED", "PERPS_DEPOSIT_REQUIRED", "PERPS_ACCOUNT_MODE"])
      for (const tool of RUNNER_TOOLS) {
        const f = await fixture({
          ...caseOf(tool).options(),
          build: () =>
            Response.json(
              { success: false, error: { code, message: "Not ready", uiHint: "Run `candle perps setup` once" } },
              { status: 409 },
            ),
        })
        const outcome = await viaRunner(f, tool, caseOf(tool).args)
        const answer = JSON.parse(outcome.output)
        expect([outcome.exitCode, answer.code]).toEqual([1, code])
        expect(answer.suggestion).toContain(`candle perps setup --wallet ${ADDRESS}`)
        expect(answer.suggestion).toContain("candle mcp does not run setup, deposits, withdrawals or transfers")
        expect(signs(f)).toBe(0)
      }
  })

  const lastAnswer = (text: string) => JSON.parse(text.trim().split("\n").at(-1) as string)

  test("a refused write keeps the API's limit, retryable, retryAfterMs and hint, and only those, under candle mcp and --json", async () => {
    const refusals: [number, Record<string, unknown>][] = [
      [
        429,
        {
          code: "PERPS_UNAVAILABLE",
          message: "This account's own minute of Hyperliquid reads for calls that add risk is spent",
          retryable: true,
          limit: "accountRiskWeight",
          uiHint: "Wait for this account's minute to pass, then try again",
          retryAfterMs: 12_400,
          resetsAt: 1_790_000_060_000,
        },
      ],
      [
        503,
        {
          code: "PERPS_UNAVAILABLE",
          message: "Candle's Hyperliquid read budget is spent for this minute; nothing was read or built",
          retryable: true,
          limit: "hyperliquidWeight",
          retryAfterMs: 800,
          uiHint: "Retry shortly",
          stage: "unrelated",
        },
      ],
    ]
    for (const [status, error] of refusals)
      for (const tool of RUNNER_TOOLS) {
        const { argv, args, options } = caseOf(tool)
        const refused = { ...options(), build: () => Response.json({ success: false, error }, { status }) }
        const wait = `Wait ${Math.ceil(Number(error.retryAfterMs) / 1000)}s, then try again.`
        const mcp = await fixture(refused)
        const outcome = await viaRunner(mcp, tool, args)
        const cli = await fixture(refused)
        const cliArgv = ["--api-url", API, "--no-verify-account", "perps", ...argv, "--wallet", ADDRESS, "--yes"]
        const code = await run([...cliArgv, "--json"], cli.deps)
        const plain = await fixture(refused)
        expect(await run(cliArgv, plain.deps)).toBe(1)
        expect([outcome.exitCode, code]).toEqual([1, 1])
        for (const answer of [lastAnswer(outcome.output), lastAnswer(cli.stdout.text)]) {
          expect(answer).toMatchObject({
            ok: false,
            code: "PERPS_UNAVAILABLE",
            message: error.message,
            limit: error.limit,
            retryable: true,
            retryAfterMs: error.retryAfterMs,
            uiHint: error.uiHint,
            suggestion: wait,
          })
          expect(answer).not.toHaveProperty("resetsAt")
          expect(answer).not.toHaveProperty("stage")
          expect(answer).not.toHaveProperty("details")
        }
        expect(plain.stderr.text.replace(/\s+/g, " ")).toContain(`${error.message}. ${wait}`)
        expect([signs(mcp), signs(cli), signs(plain)]).toEqual([0, 0, 0])
      }
  })

  test("a refusal without those fields answers exactly as before", async () => {
    for (const tool of RUNNER_TOOLS) {
      const { argv, args, options } = caseOf(tool)
      const refused = {
        ...options(),
        build: () =>
          Response.json(
            { success: false, error: { code: "PERPS_ORDER_NOT_FOUND", message: "No such order" } },
            { status: 409 },
          ),
      }
      const mcp = await fixture(refused)
      const outcome = await viaRunner(mcp, tool, args)
      const cli = await fixture(refused)
      await run(
        ["--api-url", API, "--no-verify-account", "perps", ...argv, "--wallet", ADDRESS, "--yes", "--json"],
        cli.deps,
      )
      const plain = { ok: false, code: "PERPS_ORDER_NOT_FOUND", message: "No such order" }
      expect(lastAnswer(cli.stdout.text)).toEqual(plain)
      expect(lastAnswer(outcome.output)).toEqual({ ...plain, ...(NAMED.has(tool) ? { clientId: CLOID } : {}) })
    }
  })

  test("a wallet named by a label with a space or a quote is one quoted word in the setup command", async () => {
    const label = "cm o'sol $HOME"
    const f = await fixture({
      ...caseOf("candle_perps_open").options(),
      wallets: [{ id: "wallet", address: ADDRESS, label }],
      build: () =>
        Response.json(
          { success: false, error: { code: "PERPS_DEPOSIT_REQUIRED", message: "Not ready" } },
          { status: 409 },
        ),
    })
    const outcome = await agentWalletRunner({ deps: f.deps, json: true, apiUrl: API, verifyAccount: false })({
      tool: "candle_perps_open",
      args: { ...caseOf("candle_perps_open").args, wallet: label },
      signal: new AbortController().signal,
      hungUp: new AbortController().signal,
      started: async () => {},
    })
    const answer = JSON.parse(outcome.output)
    expect(answer.code).toBe("PERPS_DEPOSIT_REQUIRED")
    const quoted = `'cm o'\\''sol $HOME'`
    expect(answer.suggestion).toContain(
      `--to ${quoted}, then run candle perps setup --wallet ${quoted}, both in a terminal`,
    )
    const shell = Bun.spawnSync(["sh", "-c", `printf '%s\\n' ${quoted}`], { env: {} })
    expect(shell.stdout.toString()).toBe(`${label}\n`)
  })
})
