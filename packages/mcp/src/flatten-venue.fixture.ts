/**
 * A simulated Hyperliquid for flatten (2026-12-30): a main exchange and builder-deployed ones that
 * apply what is submitted, and a fake Candle that builds honest cancel and close steps from that
 * venue's state. The venue counts the request weight it is sent by Hyperliquid's own table, kept
 * apart from the client's, so a run's reported weight is checked against what was counted. Faults
 * are injected per read (type, dex, count), per submit, or at the n-th request of any kind.
 * `checkInvariants` holds a run to invariants 1 to 5 of forge/active/2026-12-30-perps-flatten-and-fees.md.
 * Shared by the flatten DST and the hosted MCP tests.
 */
import { expect } from "bun:test"
import { hyperliquidActionHash, hyperliquidL1TypedData } from "./hyperliquid"
import {
  PERPS_FLATTEN_MAX_STEPS,
  PERPS_FLATTEN_MAX_WEIGHT,
  type PerpsFlattenScope,
  type PerpsWorkflowIo,
  type PerpsWorkflowResult,
} from "./hyperliquid-manage"

export const ADDRESS = "0x14791697260e4c9a71f18484c9f997b308e59325"
export const BUILDER = "0x7a2b3c4d5e6f708192a3b4c5d6e7f80910a1b2c3"
export const SIGNATURE = `0x${"a".repeat(64)}${"b".repeat(64)}1c`
export const DEPLOYER = "0x1111111111111111111111111111111111111111"
export const T0 = 1_790_000_000_000

/** Hyperliquid's documented weights, kept apart from the client's table on purpose. */
export function venueWeight(path: string, body: Record<string, unknown>): number {
  if (path === "/exchange") return 1
  return ["clearinghouseState", "orderStatus", "allMids", "l2Book", "spotClearinghouseState"].includes(
    String(body.type),
  )
    ? 2
    : 20
}

export interface Market {
  name: string
  szDecimals: number
  mark: string
  /** No mid in allMids (a thin builder market). */
  noMid?: boolean
}

export interface Exchange {
  dex: string
  index: number
  collateralToken: number
  markets: Market[]
}

export interface Order {
  dex: string
  coin: string
  oid: number
  cloid: string | null
  side: "A" | "B"
  sz: string
  limitPx: string
  reduceOnly: boolean
  isTrigger: boolean
  triggerPx?: string
  orderType: string
  spot?: boolean
  /** What orderStatus answers while it rests (Hyperliquid's own status; default "open"). */
  venueStatus?: string
}

export type SubmitFault =
  | { kind: "venueRejects" }
  | { kind: "noAnswer" }
  | { kind: "rateLimited" }
  | { kind: "partialFill"; ratio: number }
  | { kind: "ackButStays" }

export interface ReadFault {
  type: string
  dex: string
  /** Fail this many such reads, from the `after`-th on (1-based). */
  after: number
  times: number
  status: number
}

export function venue(exchanges: Exchange[]) {
  const positions = new Map<string, string>()
  let orders: Order[] = []
  /** Orders no longer resting, as orderStatus still names them: filled or canceled. */
  const finished = new Map<number, { coin: string; status: string }>()
  const submitFaults = new Map<number, SubmitFault>()
  const readFaults: ReadFault[] = []
  const readCounts = new Map<string, number>()
  const log: { path: string; body: Record<string, unknown>; at: number; weight: number }[] = []
  const submitted: { action: Record<string, unknown>; dex: string; outcome: string }[] = []
  const afterSubmit = new Map<number, () => void>()
  /** Request numbers (1-based, reads and submits alike) Hyperliquid answers 429. */
  const limitedAt = new Set<number>()
  let clock = T0
  let nextOid = 50_000

  const dexOf = (coin: string) => (coin.includes(":") ? coin.slice(0, coin.indexOf(":")) : "")
  const exchange = (dex: string) => exchanges.find((x) => x.dex === dex) as Exchange
  const assetOf = (coin: string) => {
    const x = exchange(dexOf(coin))
    const i = x.markets.findIndex((m) => m.name === coin)
    return i < 0 ? -1 : x.index === 0 ? i : 100_000 + x.index * 10_000 + i
  }
  const coinOf = (asset: number) => {
    for (const x of exchanges) {
      const base = x.index === 0 ? 0 : 100_000 + x.index * 10_000
      const i = asset - base
      if (i >= 0 && i < (x.index === 0 ? 10_000 : 10_000) && x.markets[i]) return x.markets[i]?.name as string
    }
    return null
  }
  const actionDex = (action: Record<string, unknown>) => {
    const a =
      action.type === "cancel" ? (action.cancels as { a: number }[])[0]?.a : (action.orders as { a: number }[])[0]?.a
    return dexOf(coinOf(a as number) ?? "")
  }
  const json = (value: unknown, ok = true, status = 200) => ({ ok, status, text: async () => JSON.stringify(value) })

  const fetcher = async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
    const path = url.endsWith("/exchange") ? "/exchange" : "/info"
    log.push({ path, body, at: clock, weight: venueWeight(path, body) })
    clock += 7
    if (limitedAt.has(log.length)) {
      if (path === "/exchange") {
        const action = body.action as Record<string, unknown>
        submitted.push({ action, dex: actionDex(action), outcome: "rateLimited" })
      }
      return json({}, false, 429)
    }
    if (path === "/info") {
      const dex = typeof body.dex === "string" ? body.dex : ""
      const key = `${body.type}|${dex}`
      const n = (readCounts.get(key) ?? 0) + 1
      readCounts.set(key, n)
      const fault = readFaults.find(
        (f) => f.type === body.type && f.dex === dex && n >= f.after && n < f.after + f.times,
      )
      if (fault) return json({}, false, fault.status)
      const x = exchanges.find((e) => e.dex === dex)
      switch (body.type) {
        case "perpDexs":
          return json([
            null,
            ...exchanges
              .filter((e) => e.index > 0)
              .sort((a, b) => a.index - b.index)
              .map((e) => ({ name: e.dex, fullName: e.dex, deployer: DEPLOYER, oracleUpdater: null })),
          ])
        case "clearinghouseState":
          return json({
            assetPositions: [...positions]
              .filter(([coin]) => dexOf(coin) === dex)
              .map(([coin, szi]) => ({ position: { coin, szi, leverage: { type: "cross", value: 5 } } })),
          })
        case "frontendOpenOrders":
          return json(
            orders
              .filter((o) => o.dex === dex)
              .map(({ dex: _d, spot: _s, ...o }) => ({ ...o, ...(o.triggerPx ? {} : { triggerPx: "0.0" }) })),
          )
        case "metaAndAssetCtxs":
          if (!x) return json(null)
          return json([
            {
              universe: x.markets.map((m) => ({ name: m.name, szDecimals: m.szDecimals, maxLeverage: 20 })),
              ...(x.index > 0 ? { collateralToken: x.collateralToken } : {}),
            },
            x.markets.map((m) => ({ markPx: m.mark, midPx: m.noMid ? null : m.mark, openInterest: "1000" })),
          ])
        case "allMids":
          if (!x) return json({})
          return json(Object.fromEntries(x.markets.filter((m) => !m.noMid).map((m) => [m.name, m.mark])))
        case "orderStatus": {
          const o = orders.find((r) => r.oid === body.oid && !r.spot)
          const done = finished.get(body.oid as number)
          return json(
            o
              ? { status: "order", order: { order: { coin: o.coin, oid: o.oid }, status: o.venueStatus ?? "open" } }
              : done
                ? { status: "order", order: { order: { coin: done.coin, oid: body.oid }, status: done.status } }
                : { status: "unknownOid" },
          )
        }
        default:
          throw new Error(`unexpected info ${String(body.type)}`)
      }
    }
    const action = body.action as Record<string, unknown>
    const n = submitted.length + 1
    const fault = submitFaults.get(n)
    const record = (outcome: string) => submitted.push({ action, dex: actionDex(action), outcome })
    try {
      if (fault?.kind === "noAnswer") {
        record("noAnswer")
        throw new Error("socket hang up")
      }
      if (fault?.kind === "rateLimited") {
        record("rateLimited")
        return json({}, false, 429)
      }
      if (fault?.kind === "venueRejects") {
        record("rejected")
        return json({ status: "err", response: "Order could not immediately match" })
      }
      if (action.type === "cancel") {
        const { a, o: target } = (action.cancels as { a: number; o: number }[])[0] as { a: number; o: number }
        const resting = orders.find((o) => o.oid === target)
        if (!resting) {
          record("gone")
          const error = `Order was never placed, already canceled, or filled. asset=${a}`
          return json({ status: "ok", response: { type: "cancel", data: { statuses: [{ error }] } } })
        }
        if (fault?.kind !== "ackButStays") {
          orders = orders.filter((o) => o.oid !== target)
          finished.set(target, { coin: resting.coin, status: "canceled" })
        }
        record(fault?.kind === "ackButStays" ? "ackButStays" : "cancel")
        return json({ status: "ok", response: { type: "cancel", data: { statuses: ["success"] } } })
      }
      const order = (action.orders as Record<string, unknown>[])[0] as Record<string, unknown>
      const coin = coinOf(Number(order.a)) as string
      const held = positions.get(coin) ?? "0"
      const asked = Number(order.s)
      const filled = fault?.kind === "partialFill" ? Number((asked * fault.ratio).toFixed(4)) : asked
      const left = Math.abs(Number(held)) - filled
      if (left <= 1e-9) positions.delete(coin)
      else positions.set(coin, `${held.startsWith("-") ? "-" : ""}${Number(left.toFixed(6))}`)
      record(fault?.kind === "partialFill" ? "partial" : "close")
      return json({
        status: "ok",
        response: { type: "order", data: { statuses: [{ filled: { totalSz: String(filled), avgPx: "1", oid: 1 } }] } },
      })
    } finally {
      afterSubmit.get(n)?.()
    }
  }

  return {
    exchanges,
    positions,
    get orders() {
      return orders
    },
    set orders(v: Order[]) {
      orders = v
    },
    fetcher,
    log,
    submitted,
    assetOf,
    dexOf,
    exchange,
    submitFault: (n: number, f: SubmitFault) => submitFaults.set(n, f),
    readFault: (f: ReadFault) => readFaults.push(f),
    limitAt: (n: number) => limitedAt.add(n),
    afterSubmit: (n: number, f: () => void) => afterSubmit.set(n, f),
    /** Another client's fill: the order stops resting, and orderStatus names it filled. */
    fill: (oid: number) => {
      const o = orders.find((r) => r.oid === oid)
      if (!o) return
      orders = orders.filter((r) => r.oid !== oid)
      finished.set(oid, { coin: o.coin, status: "filled" })
    },
    newOid: () => nextOid++,
    now: () => clock,
    tick: (ms: number) => {
      clock += ms
    },
    weight: () => log.reduce((sum, r) => sum + r.weight, 0),
  }
}

export type Venue = ReturnType<typeof venue>

/** A fake Candle: honest builds from the venue's state, like the API's routes. */
/** The builder fee a close carries, in tenths of a bp, by the key's plan (packages/shared/src/agent-tier.ts). */
export const PLAN_FEE_TENTHS_BPS = { free: 50, pro: 25, max: 0 } as const

export function candle(
  v: Venue,
  opts: {
    movedPrice?: Set<number>
    buildRefused?: Map<number, string>
    /** The key's plan rate the API signs (default Free's 50); 0 (Max) sends no builder field. */
    feeTenthsBps?: number
  } = {},
) {
  const fee = opts.feeTenthsBps ?? PLAN_FEE_TENTHS_BPS.free
  let nonce = T0
  let counter = 0
  let builds = 0
  const seen = new Set<string>()
  const bodies: { path: string; body: Record<string, unknown> }[] = []
  const stamp = (action: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    nonce++
    return {
      success: true,
      perpOrderId: `perp-${nonce}`,
      walletId: "wallet",
      address: ADDRESS,
      network: "mainnet",
      nonce,
      action,
      typedData: hyperliquidL1TypedData(hyperliquidActionHash(action, nonce), "mainnet"),
      ...extra,
    }
  }
  const io = (over: Partial<PerpsWorkflowIo> = {}): PerpsWorkflowIo => ({
    network: "mainnet",
    walletId: "wallet",
    address: ADDRESS,
    builder: BUILDER,
    keyReduceOnly: false,
    fetcher: v.fetcher as never,
    now: v.now,
    mode: "submit",
    cloid: () => `0x${(++counter).toString(16).padStart(32, "0")}`,
    sign: async () => SIGNATURE,
    read: async () => ({}),
    build: async (path, body) => {
      bodies.push({ path, body })
      builds++
      const refused = opts.buildRefused?.get(builds)
      if (refused) throw Object.assign(new Error("refused"), { code: refused })
      const coin = String(body.coin)
      const dex = v.dexOf(coin)
      const x = v.exchanges.find((e) => e.dex === dex)
      if (!x || (x.index > 0 && x.collateralToken !== 0))
        throw Object.assign(new Error("not a USDC market"), { code: "PERPS_MARKET_REFUSED" })
      const a = v.assetOf(coin)
      if (path.endsWith("/flatten/cancel")) {
        const target = v.orders.find((o) => o.oid === body.oid && o.coin === coin)
        if (!target) throw Object.assign(new Error("not open"), { code: "PERPS_ORDER_NOT_OPEN" })
        return stamp({ type: "cancel", cancels: [{ a, o: target.oid }] })
      }
      const id = String(body.clientId)
      if (seen.has(id)) return { replayed: true, clientId: id }
      seen.add(id)
      const szi = v.positions.get(coin)
      if (!szi) throw Object.assign(new Error("no position"), { code: "PERPS_NO_POSITION" })
      const short = szi.startsWith("-")
      const mark = Number(x.markets.find((m) => m.name === coin)?.mark)
      // The API prices a close at 100 bps past the mid; a moved price is one read before a jump.
      const ratio = opts.movedPrice?.has(builds) ? 1.05 : 1.01
      const px = String(Number((short ? mark * ratio : mark / ratio).toPrecision(5)))
      return stamp(
        {
          type: "order",
          orders: [{ a, b: short, p: px, s: szi.replace(/^-/, ""), r: true, t: { limit: { tif: "Ioc" } }, c: id }],
          grouping: "na",
          ...(fee > 0 ? { builder: { b: BUILDER, f: fee } } : {}),
        },
        { cloid: id, clientId: id },
      )
    },
    ...over,
  })
  return { io, bodies }
}

// ── World builders ──────────────────────────────────────────────────────────────────────────

export const main = (): Exchange => ({
  dex: "",
  index: 0,
  collateralToken: 0,
  markets: [
    { name: "BTC", szDecimals: 5, mark: "60000" },
    { name: "ETH", szDecimals: 4, mark: "3000" },
    { name: "SOL", szDecimals: 2, mark: "150" },
  ],
})

export function builder(dex: string, index: number, collateralToken = 0, coins = ["TSLA", "NVDA", "GOLD"]): Exchange {
  return {
    dex,
    index,
    collateralToken,
    markets: coins.map((c, i) => ({ name: `${dex}:${c}`, szDecimals: 3, mark: String(100 + 50 * i) })),
  }
}

export function order(v: Venue, coin: string, extra: Partial<Order> = {}): Order {
  const o: Order = {
    dex: v.dexOf(coin),
    coin,
    oid: v.newOid(),
    cloid: null,
    side: "B",
    sz: "1",
    limitPx: "1",
    reduceOnly: false,
    isTrigger: false,
    orderType: "Limit",
    ...extra,
  }
  v.orders = [...v.orders, o]
  return o
}

export function stopLeg(v: Venue, coin: string): Order {
  return order(v, coin, {
    side: "A",
    reduceOnly: true,
    isTrigger: true,
    triggerPx: "10",
    limitPx: "9",
    orderType: "Stop Market",
  })
}

export function spot(v: Venue, coin: string): Order {
  return order(v, coin, { dex: "", spot: true })
}

/** A resting outcome-market (HIP-4) order, as Hyperliquid lists it with the main exchange's orders on 2026-12-30. */
export function outcome(v: Venue, coin = "#912430"): Order {
  return order(v, coin, { dex: "", spot: true, side: "A", limitPx: "0.27286", sz: "44.0", orderType: "Limit" })
}

export const perpRows = (v: Venue) => ({
  positions: [...v.positions.keys()].sort(),
  orders: v.orders.filter((o) => !o.spot).map((o) => o.oid),
})

// ── Invariant checks every run is held to ───────────────────────────────────────────────────

export function checkInvariants(
  v: Venue,
  result: PerpsWorkflowResult,
  ctx: { scope: PerpsFlattenScope; weightBefore: number; keyReduceOnly?: boolean },
) {
  // 1. complete only when the venue holds no perps position and no perps order in the run's scope
  // (every exchange for all, the main one for main-perps), and nothing in scope went unread.
  const left = perpRows(v)
  const inScope = (dex: string | null) => ctx.scope === "all" || dex === ""
  const dexOfCoin = (coin: string) => (coin.includes(":") ? (coin.split(":")[0] as string) : "")
  if (result.complete) {
    expect(left.positions.filter((coin) => inScope(dexOfCoin(coin)))).toEqual([])
    expect(left.orders.filter((oid) => inScope(dexOfCoin(v.orders.find((o) => o.oid === oid)?.coin ?? "")))).toEqual([])
    expect((result.unread ?? []).filter((u) => inScope(u.dex))).toEqual([])
  }
  // accountFlat answers for the whole account: true only when nothing is open anywhere and every
  // exchange was read; null only when something went unread; never true while the venue holds anything.
  expect([true, false, null]).toContain(result.accountFlat as boolean | null)
  if (result.accountFlat === true) {
    expect(left).toEqual({ positions: [], orders: [] })
    expect(result.unread).toEqual([])
  }
  if (left.positions.length + left.orders.length > 0) expect(result.accountFlat).not.toBe(true)
  if (result.accountFlat === null) expect(result.unread?.length).toBeGreaterThan(0)
  if (ctx.scope === "all") expect(result.complete).toBe(result.complete && result.accountFlat === true)
  // An exchange the run could not read at the end is named; in scope, it is never complete.
  for (const u of result.unread ?? []) {
    if (inScope(u.dex)) expect(result.complete).toBe(false)
    expect(result.remaining).toContainEqual(expect.objectContaining({ kind: "exchange", dex: u.dex, reason: "unread" }))
  }
  // 3. Orders before closes on each exchange; nothing after an unknown or rate-limited submit; at most
  // 100 signed steps; every order submitted is a full reduce-only IOC.
  const dexes = new Set(v.submitted.map((s) => s.dex))
  for (const dex of dexes) {
    const cancels = v.submitted
      .map((s, i) => (s.dex === dex && s.action.type === "cancel" ? i : -1))
      .filter((i) => i >= 0)
    const closes = v.submitted
      .map((s, i) => (s.dex === dex && s.action.type === "order" ? i : -1))
      .filter((i) => i >= 0)
    if (cancels.length && closes.length) expect(Math.max(...cancels)).toBeLessThan(Math.min(...closes))
  }
  const stopAt = v.submitted.findIndex((s) => s.outcome === "noAnswer" || s.outcome === "rateLimited")
  if (stopAt >= 0) expect(v.submitted).toHaveLength(stopAt + 1)
  expect(v.submitted.length).toBeLessThanOrEqual(PERPS_FLATTEN_MAX_STEPS)
  for (const s of v.submitted)
    if (s.action.type === "order")
      for (const o of s.action.orders as Record<string, unknown>[]) {
        expect(o.r).toBe(true)
        expect(o.t).toEqual({ limit: { tif: "Ioc" } })
      }
  // A signed step that did not settle is accounted for: its signed body is kept.
  for (const s of result.steps) if (s.status === "unknown") expect(s.exchangeBody).toBeDefined()
  // Every submit is a step of the result.
  expect(result.steps.filter((s) => s.signature !== undefined && s.status !== "built").length).toBeGreaterThanOrEqual(
    v.submitted.length,
  )
  // 4. Spot untouched; a main-perps run never touches a builder exchange.
  for (const s of v.submitted) {
    if (s.action.type === "cancel") {
      const a = (s.action.cancels as { a: number }[])[0]?.a as number
      expect(a < 10_000 || a >= 110_000).toBe(true)
    }
    if (ctx.scope === "main-perps") expect(s.dex).toBe("")
  }
  // 5. The weight reported is the weight the venue counted, and stays under the cap.
  expect(result.weight).toBe(v.weight() - ctx.weightBefore)
  expect(result.weight as number).toBeLessThanOrEqual(PERPS_FLATTEN_MAX_WEIGHT)
}

/**
 * The normal account the hosted budget is sized for: ten builder exchanges listed (as on
 * 2026-12-30), a position on main and on two builder exchanges, a stop and a limit order beside each.
 */
export function normalAccount(): Venue {
  const v = venue([main(), ...Array.from({ length: 10 }, (_, i) => builder(`d${i}`, i + 1))])
  v.positions.set("BTC", "0.5")
  v.positions.set("d0:TSLA", "1")
  v.positions.set("d1:NVDA", "-2")
  for (const coin of ["BTC", "d0:TSLA", "d1:NVDA"]) {
    stopLeg(v, coin)
    order(v, coin)
  }
  return v
}
