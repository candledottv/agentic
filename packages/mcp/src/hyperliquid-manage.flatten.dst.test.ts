/**
 * Flatten across every Hyperliquid exchange (2026-12-30, invariants 1 to 5 of
 * forge/active/2026-12-30-perps-flatten-and-fees.md), against the simulated venue in
 * flatten-venue.fixture.ts. Seeded worlds inject failed reads, rate limits, partial fills, orders
 * placed mid-run by another client, unknown submits, missing mids and moved prices; every run is
 * checked against the invariants, and the weight it reports against what the venue counted.
 */
import { describe, expect, test } from "bun:test"
import {
  ADDRESS,
  BUILDER,
  builder,
  candle,
  checkInvariants,
  type Market,
  main,
  normalAccount,
  order,
  outcome,
  PLAN_FEE_TENTHS_BPS,
  perpRows,
  type ReadFault,
  SIGNATURE,
  spot,
  stopLeg,
  type Venue,
  venue,
} from "./flatten-venue.fixture"
import {
  PERPS_FLATTEN_MAX_STEPS,
  PERPS_FLATTEN_MAX_WEIGHT,
  type PerpsFlattenBudget,
  PerpsWorkflowError,
  type PerpsWorkflowResult,
  planPerpsFlatten,
  runPerpsFlatten,
} from "./hyperliquid-manage"

// ── Deterministic cases ─────────────────────────────────────────────────────────────────────

describe("flatten reaches every exchange", () => {
  test("main and two builder exchanges: orders canceled before closes on each, then a final read shows nothing", async () => {
    const v = venue([main(), builder("xyz", 1), builder("flx", 2)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "-3")
    v.positions.set("flx:GOLD", "2")
    stopLeg(v, "BTC")
    stopLeg(v, "xyz:TSLA")
    order(v, "flx:NVDA")
    const { io } = candle(v)
    const result = await runPerpsFlatten(io())
    expect(result).toMatchObject({ complete: true, scope: "all", unread: [], remaining: [] })
    expect(result.steps.map((s) => [s.kind, s.coin, s.status])).toEqual([
      ["cancel", "BTC", "confirmed"],
      ["close", "BTC", "confirmed"],
      ["cancel", "xyz:TSLA", "confirmed"],
      ["close", "xyz:TSLA", "confirmed"],
      ["cancel", "flx:NVDA", "confirmed"],
      ["close", "flx:GOLD", "confirmed"],
    ])
    expect(perpRows(v)).toEqual({ positions: [], orders: [] })
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("the scan costs perpDexs 20 + 22 an exchange + 20 a market list where something is open, counted", async () => {
    const exchanges = [main(), ...Array.from({ length: 10 }, (_, i) => builder(`d${i}`, i + 1))]
    const v = venue(exchanges)
    const { io } = candle(v)
    const empty = await planPerpsFlatten(io())
    expect(empty.weight).toBe(20 + 11 * 22)
    expect(v.weight()).toBe(262)
    v.positions.set("d3:TSLA", "1")
    order(v, "d7:NVDA")
    const before = v.weight()
    const plan = await planPerpsFlatten(io())
    expect(plan.weight).toBe(262 + 2 * 20)
    expect(v.weight() - before).toBe(302)
  })

  test("an empty wallet is complete with no step, on the scan alone", async () => {
    const v = venue([main(), builder("xyz", 1)])
    const { io } = candle(v)
    const result = await runPerpsFlatten(io())
    expect(result).toMatchObject({ complete: true, steps: [], remaining: [], weight: 20 + 2 * 22 })
  })

  test("a wallet holding only a builder-exchange position is flattened (it used to read complete)", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("xyz:TSLA", "1.5")
    v.positions.set("xyz:NVDA", "-0.25")
    v.positions.set("xyz:GOLD", "4")
    const { io } = candle(v)
    const result = await runPerpsFlatten(io())
    expect(result.complete).toBe(true)
    expect(result.steps.map((s) => s.coin)).toEqual(["xyz:TSLA", "xyz:NVDA", "xyz:GOLD"])
    expect(v.positions.size).toBe(0)
  })

  test("main-perps closes main only, is complete for main, and names what is open elsewhere; accountFlat is false", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1.5")
    const tslaOrder = order(v, "xyz:NVDA")
    const { io } = candle(v)
    const result = await runPerpsFlatten(io(), {
      scope: "main-perps",
      widerScope: `candle perps flatten --wallet ${ADDRESS} --scope all`,
    })
    expect(result.scope).toBe("main-perps")
    expect([result.complete, result.accountFlat]).toEqual([true, false])
    expect(result.steps.map((s) => [s.kind, s.coin, s.status])).toEqual([["close", "BTC", "confirmed"]])
    expect(v.positions.get("xyz:TSLA")).toBe("1.5")
    expect(result.remaining).toEqual([
      { kind: "position", dex: "xyz", coin: "xyz:TSLA", szi: "1.5", reason: "scope" },
      { kind: "order", dex: "xyz", coin: "xyz:NVDA", oid: tslaOrder.oid, reason: "scope" },
    ])
    const named = result.warnings.find((w) => w.startsWith("Open outside this run's scope"))
    expect(named).toContain("xyz:TSLA long 1.5")
    expect(named).toContain(`xyz:NVDA buy 1 order ${tslaOrder.oid}`)
    expect(named).toContain(`candle perps flatten --wallet ${ADDRESS} --scope all`)
    // After the run, from its final read: each row still open elsewhere, and the command that reaches it.
    const after = result.warnings.at(-1) as string
    expect(after).toStartWith(
      "The main perp exchange is flat, but the account is not flat: still open on other exchanges: ",
    )
    expect(after).toContain("xyz:TSLA long 1.5")
    expect(after).toContain(`candle perps flatten --wallet ${ADDRESS} --scope all`)
    checkInvariants(v, result, { scope: "main-perps", weightBefore: 0 })

    // The same account with scope all: closes xyz too, complete, flat.
    const w = venue([main(), builder("xyz", 1)])
    w.positions.set("BTC", "0.5")
    w.positions.set("xyz:TSLA", "1.5")
    order(w, "xyz:NVDA")
    const all = await runPerpsFlatten(candle(w).io(), { scope: "all" })
    expect([all.complete, all.accountFlat, all.remaining]).toEqual([true, true, []])
    checkInvariants(w, all, { scope: "all", weightBefore: 0 })
  })

  test("xyz unread: main-perps is complete with accountFlat null; all is not complete", async () => {
    for (const scope of ["main-perps", "all"] as const) {
      const v = venue([main(), builder("xyz", 1)])
      v.positions.set("BTC", "0.5")
      v.readFault({ type: "clearinghouseState", dex: "xyz", after: 1, times: 99, status: 500 })
      const result = await runPerpsFlatten(candle(v).io(), { scope })
      expect(v.positions.size).toBe(0)
      expect(result.unread?.map((u) => u.dex)).toEqual(["xyz"])
      expect(result.remaining).toContainEqual(
        expect.objectContaining({ kind: "exchange", dex: "xyz", reason: "unread" }),
      )
      expect([scope, result.complete, result.accountFlat]).toEqual([scope, scope === "main-perps", null])
      if (scope === "main-perps")
        expect(result.warnings.at(-1)).toContain("not known to be flat: not read: builder dex xyz")
      checkInvariants(v, result, { scope, weightBefore: 0 })
    }
  })

  test("all stays strict: a position left on xyz, or a non-USDC or unclassified exchange, is never complete", async () => {
    const v = venue([main(), builder("xyz", 1, 7)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1")
    const all = await runPerpsFlatten(candle(v).io(), { scope: "all" })
    expect([all.complete, all.accountFlat]).toEqual([false, false])
    expect(all.remaining).toContainEqual(
      expect.objectContaining({ kind: "position", coin: "xyz:TSLA", reason: "collateral" }),
    )
    checkInvariants(v, all, { scope: "all", weightBefore: 0 })
  })

  test("an exchange that cannot be read is named, never complete, and the others still close", async () => {
    const v = venue([main(), builder("xyz", 1), builder("flx", 2)])
    v.positions.set("BTC", "0.5")
    v.positions.set("flx:TSLA", "1")
    v.readFault({ type: "frontendOpenOrders", dex: "xyz", after: 1, times: 99, status: 500 })
    const { io } = candle(v)
    const result = await runPerpsFlatten(io())
    expect(result.complete).toBe(false)
    expect(v.positions.size).toBe(0)
    expect(result.unread).toEqual([{ dex: "xyz", error: "orders: Hyperliquid frontendOpenOrders answered 500" }])
    expect(result.remaining).toContainEqual({
      kind: "exchange",
      dex: "xyz",
      error: "orders: Hyperliquid frontendOpenOrders answered 500",
      reason: "unread",
    })
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("the builder-exchange list failing leaves main closing and names the list as unread", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.readFault({ type: "perpDexs", dex: "", after: 1, times: 99, status: 500 })
    const { io } = candle(v)
    const result = await runPerpsFlatten(io())
    expect(result.complete).toBe(false)
    expect(v.positions.has("BTC")).toBe(false)
    expect(result.unread?.[0]).toMatchObject({ dex: null })
  })

  test("nothing in scope readable refuses before anything is built, as before", async () => {
    const v = venue([main()])
    v.positions.set("BTC", "0.5")
    v.readFault({ type: "clearinghouseState", dex: "", after: 1, times: 99, status: 500 })
    const { io, bodies } = candle(v)
    const refused = await runPerpsFlatten(io(), { scope: "main-perps" }).catch((e: unknown) => e)
    expect(refused).toBeInstanceOf(PerpsWorkflowError)
    expect(refused).toMatchObject({ code: "PERPS_UNAVAILABLE" })
    expect(bodies).toHaveLength(0)
  })

  test("a non-USDC exchange is named in remaining and left as it is; the rest still closes", async () => {
    const v = venue([main(), builder("usdh", 1, 360)])
    v.positions.set("ETH", "-1")
    v.positions.set("usdh:TSLA", "2")
    order(v, "usdh:NVDA")
    const { io, bodies } = candle(v)
    const result = await runPerpsFlatten(io())
    expect(result.complete).toBe(false)
    expect(v.positions.has("ETH")).toBe(false)
    expect(bodies.every((b) => !String(b.body.coin).startsWith("usdh:"))).toBe(true)
    expect(result.remaining).toContainEqual({
      kind: "position",
      dex: "usdh",
      coin: "usdh:TSLA",
      szi: "2",
      reason: "collateral",
    })
    expect(result.warnings.join(" ")).toContain("collateralised in USDH")
  })

  test("an order on a known coin is cancelled whatever its type: a trailing stop and a made-up type both go", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1")
    const trailing = order(v, "BTC", {
      isTrigger: true,
      orderType: "Trailing Stop Market",
      triggerPx: "90",
      reduceOnly: true,
    })
    const madeUp = order(v, "xyz:TSLA", { isTrigger: true, orderType: "Moon Order", triggerPx: "?", limitPx: "?" })
    const result = await runPerpsFlatten(candle(v).io())
    expect([result.complete, result.accountFlat]).toEqual([true, true])
    expect(v.orders).toEqual([])
    expect(v.positions.size).toBe(0)
    const cancels = result.steps.filter((s) => s.kind === "cancel")
    expect(cancels.map((s) => [s.target?.oid, s.status])).toEqual([
      [trailing.oid, "confirmed"],
      [madeUp.oid, "confirmed"],
    ])
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("one row Candle cannot classify, on main and on a builder exchange, is left and named; everything else closes", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("ETH", "-2")
    v.positions.set("xyz:TSLA", "1")
    // Coins neither market list names: a position on main, an order on xyz.
    v.positions.set("GHOST", "3")
    const ghost = order(v, "xyz:GHOST", { side: "A" })
    stopLeg(v, "BTC")
    order(v, "ETH")
    order(v, "xyz:TSLA")
    const plan = await planPerpsFlatten(candle(v).io())
    const before = v.weight()
    const result = await runPerpsFlatten(candle(v).io())
    expect([result.complete, result.accountFlat]).toEqual([false, false])
    expect([...v.positions.keys()]).toEqual(["GHOST"])
    expect(v.orders.map((o) => o.oid)).toEqual([ghost.oid])
    expect(result.remaining).toEqual([
      { kind: "position", dex: "", coin: "GHOST", szi: "3", reason: "unclassified" },
      { kind: "order", dex: "xyz", coin: "xyz:GHOST", oid: ghost.oid, reason: "unclassified" },
    ])
    const named = result.warnings.find((w) => w.startsWith("Left as they are, rows Candle cannot classify")) as string
    expect(named).toContain("GHOST long 3 on the main exchange")
    expect(named).toContain(`xyz:GHOST sell 1 order ${ghost.oid} on builder dex xyz`)
    expect(plan.positions.filter((p) => !p.touched).map((p) => [p.coin, p.reason])).toEqual([["GHOST", "unclassified"]])
    expect(plan.orders.filter((o) => !o.touched).map((o) => [o.coin, o.reason])).toEqual([
      ["xyz:GHOST", "unclassified"],
    ])
    checkInvariants(v, result, { scope: "all", weightBefore: before })
  })

  test("an outcome-market order is left resting and named, never counted: the run is complete and the account flat", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    const bet = outcome(v)
    order(v, "BTC")
    for (const scope of ["all", "main-perps"] as const) {
      const w = venue([main(), builder("xyz", 1)])
      w.positions.set("BTC", "0.5")
      const kept = outcome(w)
      const result = await runPerpsFlatten(candle(w).io(), { scope })
      expect([scope, result.complete, result.accountFlat]).toEqual([scope, true, true])
      expect(result.outcomeOrders).toEqual([{ coin: "#912430", oid: kept.oid, cloid: null }])
      expect(result.remaining).toEqual([])
      expect(result.warnings.join(" ")).toContain("1 outcome-market order(s) left resting")
      expect(w.orders.map((o) => o.oid)).toEqual([kept.oid])
      checkInvariants(w, result, { scope, weightBefore: 0 })
    }
    const plan = await planPerpsFlatten(candle(v).io())
    expect(plan.outcomeOrders).toEqual([{ coin: "#912430", oid: bet.oid, cloid: null }])
    expect(plan.orders.map((o) => o.coin)).toEqual(["BTC"])
  })

  test("an order filled between the build and this client's check is skipped, and every position still closes", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1")
    const ladder = order(v, "BTC")
    order(v, "xyz:TSLA")
    const c = candle(v)
    const plain = c.io()
    const io = c.io({
      build: async (path, body) => {
        const built = await plain.build(path, body)
        if (path.endsWith("/flatten/cancel") && body.oid === ladder.oid) {
          v.fill(ladder.oid)
          v.positions.set("BTC", "0.7")
        }
        return built
      },
    })
    const result = await runPerpsFlatten(io)
    expect([result.complete, result.accountFlat]).toEqual([true, true])
    expect(v.positions.size).toBe(0)
    expect(v.orders).toEqual([])
    const step = result.steps.find((s) => s.kind === "cancel" && s.target?.oid === ladder.oid)
    expect([step?.status, step?.signature]).toEqual(["skipped", undefined])
    expect(step?.detail).toContain("Hyperliquid shows the order filled")
    expect(v.submitted.map((s) => s.outcome)).toEqual(["close", "cancel", "close"])
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("an order filled between the check and the submit is skipped on Hyperliquid's answer, and every position still closes", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1")
    const ladder = order(v, "BTC")
    order(v, "xyz:TSLA")
    const io = candle(v).io({
      fetcher: (async (url: string, init?: RequestInit) => {
        const res = await v.fetcher(url, init)
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
        if (body.type === "orderStatus" && body.oid === ladder.oid) {
          v.fill(ladder.oid)
          v.positions.set("BTC", "0.2")
        }
        return res
      }) as never,
    })
    const result = await runPerpsFlatten(io)
    expect([result.complete, result.accountFlat]).toEqual([true, true])
    expect(v.positions.size).toBe(0)
    const step = result.steps.find((s) => s.kind === "cancel" && s.target?.oid === ladder.oid)
    expect(step?.status).toBe("skipped")
    expect(step?.detail).toContain("already filled or canceled")
    expect(v.submitted.map((s) => s.outcome)).toEqual(["gone", "close", "cancel", "close"])
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("an order orderStatus calls triggered is cancelled while open orders list it, and skipped once they don't", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1")
    const stop = order(v, "BTC", {
      isTrigger: true,
      orderType: "Stop Limit",
      triggerPx: "90",
      reduceOnly: true,
      side: "A",
      venueStatus: "triggered",
    })
    const reads = () => v.log.filter((r) => r.body.type === "frontendOpenOrders" && r.body.dex === undefined).length
    const result = await runPerpsFlatten(candle(v).io())
    expect([result.complete, result.accountFlat]).toEqual([true, true])
    expect(result.steps.find((s) => s.target?.oid === stop.oid)?.status).toBe("confirmed")
    // The scan's, the check's and the final read's.
    expect(reads()).toBe(3)
    expect(v.positions.size).toBe(0)
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })

    const w = venue([main(), builder("xyz", 1)])
    w.positions.set("BTC", "0.5")
    const gone = order(w, "BTC", { venueStatus: "triggered" })
    const c = candle(w)
    const plain = c.io()
    const after = await runPerpsFlatten(
      c.io({
        build: async (path, body) => {
          const built = await plain.build(path, body)
          if (path.endsWith("/flatten/cancel")) w.orders = w.orders.filter((o) => o.oid !== gone.oid)
          return built
        },
        fetcher: (async (url: string, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
          const res = await w.fetcher(url, init)
          if (body.type !== "orderStatus") return res
          const status = { status: "order", order: { order: { coin: "BTC", oid: gone.oid }, status: "triggered" } }
          return { ...res, text: async () => JSON.stringify(status) }
        }) as never,
      }),
    )
    expect([after.complete, after.accountFlat]).toEqual([true, true])
    const skipped = after.steps.find((s) => s.target?.oid === gone.oid)
    expect([skipped?.status, skipped?.detail]).toEqual([
      "skipped",
      "Hyperliquid shows the order triggered and no longer open; nothing to cancel. Nothing was signed.",
    ])
    expect(w.positions.size).toBe(0)
  })

  test("a 429 on an empty exchange's order read names it unread and still closes every position it read", async () => {
    // Once: the final read reaches abc, so the run ends complete and flat.
    const once = venue([main(), builder("xyz", 1), builder("abc", 2)])
    once.positions.set("BTC", "0.5")
    stopLeg(once, "BTC")
    once.readFault({ type: "frontendOpenOrders", dex: "abc", after: 1, times: 1, status: 429 })
    const first = await runPerpsFlatten(candle(once).io())
    expect([first.complete, first.accountFlat, once.positions.size]).toEqual([true, true, 0])
    // Every time: abc stays unread, and everything else closes.
    for (const scope of ["all", "main-perps"] as const) {
      const v = venue([main(), builder("xyz", 1), builder("abc", 2)])
      v.positions.set("BTC", "0.5")
      v.positions.set("xyz:TSLA", "1")
      stopLeg(v, "BTC")
      order(v, "xyz:TSLA")
      v.readFault({ type: "frontendOpenOrders", dex: "abc", after: 1, times: 99, status: 429 })
      const result = await runPerpsFlatten(candle(v).io(), { scope })
      expect([...v.positions.keys()]).toEqual(scope === "all" ? [] : ["xyz:TSLA"])
      expect((result.unread ?? []).map((u) => u.dex)).toEqual(["abc"])
      expect([scope, result.complete, result.accountFlat]).toEqual(
        scope === "all" ? ["all", false, null] : ["main-perps", true, false],
      )
      expect(result.warnings.join(" ")).not.toContain("so it started no step after that")
      checkInvariants(v, result, { scope, weightBefore: 0 })
    }
  })

  test("a failed cancel stops that exchange's closes only; a known close rejection moves on", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    stopLeg(v, "BTC")
    v.positions.set("xyz:TSLA", "1")
    v.positions.set("xyz:NVDA", "2")
    v.submitFault(1, { kind: "venueRejects" })
    v.submitFault(2, { kind: "venueRejects" })
    const { io } = candle(v)
    const result = await runPerpsFlatten(io())
    expect(result.steps.map((s) => [s.kind, s.coin, s.status])).toEqual([
      ["cancel", "BTC", "rejected"],
      ["close", "BTC", "planned"],
      ["close", "xyz:TSLA", "rejected"],
      ["close", "xyz:NVDA", "confirmed"],
    ])
    expect(v.positions.get("BTC")).toBe("0.5")
    expect(result.complete).toBe(false)
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("a cancel whose target already went is skipped, not a failure", async () => {
    const v = venue([main()])
    v.positions.set("BTC", "0.5")
    stopLeg(v, "BTC")
    const { io } = candle(v, { buildRefused: new Map([[1, "PERPS_ORDER_NOT_OPEN"]]) })
    const result = await runPerpsFlatten(io())
    expect(result.steps.map((s) => s.status)).toEqual(["skipped", "confirmed"])
  })

  test("an unknown submit stops the run, keeping the signed body; nothing is broadcast again", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1")
    v.submitFault(1, { kind: "noAnswer" })
    const { io } = candle(v)
    const result = await runPerpsFlatten(io())
    expect(result.steps[0]).toMatchObject({ status: "unknown" })
    expect(result.steps[0]?.exchangeBody).toBeDefined()
    expect(result.steps[1]?.status).toBe("planned")
    expect(v.submitted).toHaveLength(1)
    expect(result.complete).toBe(false)
  })

  test("a rate limit on a submit, or on a read, stops the run", async () => {
    const a = venue([main(), builder("xyz", 1)])
    a.positions.set("BTC", "0.5")
    a.positions.set("xyz:TSLA", "1")
    a.submitFault(1, { kind: "rateLimited" })
    const first = await runPerpsFlatten(candle(a).io())
    expect(first.steps.map((s) => s.status)).toEqual(["unknown", "planned"])
    expect(first.steps[0]?.detail).toContain("rate limited")

    const b = venue([main(), builder("xyz", 1)])
    b.positions.set("BTC", "0.5")
    b.positions.set("xyz:TSLA", "1")
    // The read before the first close (main's second clearinghouseState) answers 429.
    b.readFault({ type: "clearinghouseState", dex: "", after: 2, times: 1, status: 429 })
    const second = await runPerpsFlatten(candle(b).io())
    expect(second.steps.map((s) => s.status)).toEqual(["planned", "planned"])
    expect(b.submitted).toHaveLength(0)
    expect(second.complete).toBe(false)
  })

  test("a partial fill reports filled and remaining, and never becomes success", async () => {
    const v = venue([main()])
    v.positions.set("BTC", "0.5")
    v.submitFault(1, { kind: "partialFill", ratio: 0.4 })
    const result = await runPerpsFlatten(candle(v).io())
    expect(result.steps[0]).toMatchObject({
      status: "confirmed",
      filledSz: "0.2",
      remainingSz: "0.5 planned, 0.2 filled",
    })
    expect(result.complete).toBe(false)
    expect(result.remaining).toContainEqual({ kind: "position", dex: "", coin: "BTC", szi: "0.3" })
  })

  test("a failed final read is never success", async () => {
    const v = venue([main()])
    v.positions.set("BTC", "0.5")
    const { io } = candle(v)
    const result = await runPerpsFlatten(
      io({
        sign: async () => {
          v.readFault({ type: "clearinghouseState", dex: "", after: 1, times: 99, status: 500 })
          return SIGNATURE
        },
      }),
    )
    expect(result.steps[0]?.status).toBe("confirmed")
    expect(result.complete).toBe(false)
    expect(result.warnings.join(" ")).toContain("final read of the main exchange failed")
  })

  test("an order placed mid-run by another client is named, and the run is not complete", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1")
    let late = 0
    v.afterSubmit(1, () => {
      late = order(v, "xyz:NVDA").oid
    })
    const result = await runPerpsFlatten(candle(v).io())
    expect(v.positions.size).toBe(0)
    expect(result.complete).toBe(false)
    expect(result.remaining).toContainEqual({ kind: "order", dex: "xyz", coin: "xyz:NVDA", oid: late })
    expect(result.warnings.join(" ")).toContain("appeared during the run")
  })

  test("a close whose price moved is built once more against fresh reads, under a new id", async () => {
    const v = venue([main()])
    v.positions.set("BTC", "0.5")
    const { io, bodies } = candle(v, { movedPrice: new Set([1]) })
    const result = await runPerpsFlatten(io())
    expect(result.complete).toBe(true)
    const ids = bodies.map((b) => b.body.clientId)
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
    expect(v.submitted).toHaveLength(1)
  })

  test("a close whose price is outside the bound twice is not signed; the rest still close", async () => {
    const v = venue([main()])
    v.positions.set("BTC", "0.5")
    v.positions.set("ETH", "1")
    const { io } = candle(v, { movedPrice: new Set([1, 2]) })
    const result = await runPerpsFlatten(io())
    expect(result.steps.map((s) => s.status)).toEqual(["rejected", "confirmed"])
    expect(result.steps[0]?.detail).toContain("close price is outside")
    expect(v.positions.get("BTC")).toBe("0.5")
    expect(result.complete).toBe(false)
  })

  test("a market with no mid is checked against its mark, and the step says so", async () => {
    const thin = builder("xyz", 1)
    ;(thin.markets[0] as Market).noMid = true
    const v = venue([main(), thin])
    v.positions.set("xyz:TSLA", "2")
    const result = await runPerpsFlatten(candle(v).io())
    expect(result.complete).toBe(true)
    expect(result.steps[0]?.note).toContain("mark price for xyz:TSLA")
  })

  test("resting spot orders are left alone and named; a reduce-only key still flattens", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("xyz:TSLA", "1")
    const s = spot(v, "@107")
    const result = await runPerpsFlatten(candle(v).io({ keyReduceOnly: true }))
    expect(result.complete).toBe(true)
    expect(result.spotOrders).toEqual([{ coin: "@107", oid: s.oid, cloid: null }])
    expect(v.orders.map((o) => o.oid)).toEqual([s.oid])
  })

  test("spot orders alone: nothing is built or signed, the run is complete and names them", async () => {
    const v = venue([main(), builder("xyz", 1)])
    const s = spot(v, "@107")
    let signed = 0
    const fake = candle(v)
    const result = await runPerpsFlatten(
      fake.io({
        sign: async () => {
          signed++
          return SIGNATURE
        },
      }),
    )
    expect([result.complete, result.steps, signed, fake.bodies]).toEqual([true, [], 0, []])
    expect(result.spotOrders).toEqual([{ coin: "@107", oid: s.oid, cloid: null }])
    expect(v.submitted).toEqual([])
  })

  test(`at most ${PERPS_FLATTEN_MAX_STEPS} signed steps a run; the rest is remaining`, async () => {
    const v = venue([main()])
    v.positions.set("BTC", "0.5")
    for (let i = 0; i < PERPS_FLATTEN_MAX_STEPS + 5; i++) order(v, "BTC")
    const result = await runPerpsFlatten(candle(v).io())
    expect(v.submitted).toHaveLength(PERPS_FLATTEN_MAX_STEPS)
    expect(result.complete).toBe(false)
    expect(result.remaining.filter((r) => r.kind === "cancel")).toHaveLength(5)
    expect(result.remaining).toContainEqual(expect.objectContaining({ kind: "close", coin: "BTC" }))
    expect(result.warnings.join(" ")).toContain("at most 100")
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("--no-submit builds and checks the first step only", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("xyz:TSLA", "1")
    stopLeg(v, "xyz:TSLA")
    const { io, bodies } = candle(v)
    const result = await runPerpsFlatten(io({ mode: "no-submit" }))
    expect(result.steps.map((s) => s.status)).toEqual(["built", "planned"])
    expect(bodies).toHaveLength(1)
    expect(v.submitted).toHaveLength(0)
  })

  test("a declined confirmation signs nothing, and the prompt saw every exchange's steps", async () => {
    const v = venue([main(), builder("xyz", 1)])
    v.positions.set("BTC", "0.5")
    v.positions.set("xyz:TSLA", "1")
    let seen: string[] = []
    const refused = await runPerpsFlatten(
      candle(v).io({
        confirm: async (plan) => {
          seen = plan.steps.map((s) => s.coin)
          return false
        },
      }),
    ).catch((e: unknown) => e)
    expect(refused).toMatchObject({ code: "CANCELLED" })
    expect(seen).toEqual(["BTC", "xyz:TSLA"])
    expect(v.submitted).toHaveLength(0)
  })
})

describe("the run's read budget", () => {
  test("a longer builder-exchange list keeps the scan's order reads under 600 and names what it skipped", async () => {
    const v = venue([main(), ...Array.from({ length: 40 }, (_, i) => builder(`d${i}`, i + 1))])
    v.positions.set("d39:TSLA", "1")
    const result = await runPerpsFlatten(candle(v).io())
    expect(v.positions.size).toBe(0)
    expect(result.complete).toBe(false)
    expect(result.unread?.length).toBeGreaterThan(0)
    for (const u of result.unread ?? []) expect(u.error).toMatch(/read budget/)
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("the cap stops starting steps, keeps the final read, and names the rest", async () => {
    const v = venue([main(), ...Array.from({ length: 10 }, (_, i) => builder(`d${i}`, i + 1))])
    for (const x of v.exchanges)
      for (const m of x.markets) {
        v.positions.set(m.name, "1")
        // No mid anywhere: each close is checked against a fresh market list (20 more).
        m.noMid = true
      }
    const result = await runPerpsFlatten(candle(v).io())
    expect(result.complete).toBe(false)
    expect(result.weight as number).toBeLessThanOrEqual(PERPS_FLATTEN_MAX_WEIGHT)
    expect(result.warnings.join(" ")).toContain("read budget (1100 weight")
    expect(result.remaining.some((r) => r.kind === "close")).toBe(true)
    // The final read ran: every position still open is named from it.
    expect(result.remaining.filter((r) => r.kind === "position")).toHaveLength(v.positions.size)
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })
})

describe("a close carries the key's plan rate", () => {
  test("Free 50, Pro 25 and Max none each pass the pre-sign checks and close everything; a fee past 0.1% is never signed", async () => {
    for (const [plan, fee] of Object.entries(PLAN_FEE_TENTHS_BPS)) {
      const v = normalAccount()
      const result = await runPerpsFlatten(candle(v, { feeTenthsBps: fee }).io())
      expect([plan, result.complete]).toEqual([plan, true])
      const closes = v.submitted.filter((s) => s.action.type === "order")
      expect(closes).toHaveLength(3)
      for (const close of closes) expect(close.action.builder).toEqual(fee > 0 ? { b: BUILDER, f: fee } : undefined)
    }
    const v = normalAccount()
    let signed = 0
    const result = await runPerpsFlatten(
      candle(v, { feeTenthsBps: 101 }).io({
        sign: async () => {
          signed++
          return SIGNATURE
        },
      }),
    )
    expect(result.complete).toBe(false)
    expect(v.submitted.filter((s) => s.action.type === "order")).toEqual([])
    expect(v.positions.size).toBe(3)
    // Only the cancels, which carry no builder, were signed.
    expect(signed).toBe(v.submitted.length)
    expect(result.steps.filter((s) => s.kind === "close").every((s) => s.status !== "confirmed")).toBe(true)
  })
})

describe("Hyperliquid's 429 at every request of a run", () => {
  test("a 429 in the scan stops only its own exchange; at a step's read or submit, no step is sent after it and the run is not complete", async () => {
    const clean = normalAccount()
    expect((await runPerpsFlatten(candle(clean).io())).complete).toBe(true)
    const requests = clean.log.length
    expect(requests).toBeGreaterThan(50)
    // The scan is every request before the first step's own read (its cancel check's orderStatus).
    const firstStep = clean.log.findIndex((r) => r.body.type === "orderStatus") + 1
    expect(firstStep).toBeGreaterThan(20)
    for (let k = 1; k <= requests; k++) {
      const v = normalAccount()
      v.limitAt(k)
      const result = await runPerpsFlatten(candle(v).io())
      const hit = clean.log[k - 1]
      try {
        checkInvariants(v, result, { scope: "all", weightBefore: 0 })
        if (k < firstStep) {
          // Only the exchange whose read was refused can be left (perpDexs: the builder exchanges).
          const hitDex = hit?.body.type === "perpDexs" ? null : String(hit?.body.dex ?? "")
          const left = [...v.positions.keys()].map((coin) => v.dexOf(coin))
          expect(left.every((d) => (hitDex === null ? d !== "" : d === hitDex))).toBe(true)
          expect(v.submitted.length).toBeGreaterThan(0)
          expect(result.warnings.join(" ")).not.toContain("so it started no step after that")
        } else {
          expect(result.complete).toBe(false)
          expect(v.log.slice(k).filter((r) => r.path === "/exchange")).toEqual([])
          // What was not reached is named: a position, an order, an unread exchange or a planned step.
          expect(result.remaining.length).toBeGreaterThan(0)
        }
      } catch (err) {
        throw new Error(
          `429 at request ${k} (${hit?.path} ${String(hit?.body.type ?? hit?.body.action)}): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  })
})

describe("the plan is the run's", () => {
  test("for the same venue state, the plan's touched rows are exactly what the run acts on", async () => {
    for (const scope of ["all", "main-perps"] as const) {
      const v = venue([main(), builder("xyz", 1), builder("usdh", 2, 360)])
      v.positions.set("BTC", "0.5")
      v.positions.set("xyz:TSLA", "1")
      v.positions.set("usdh:TSLA", "1")
      stopLeg(v, "BTC")
      order(v, "xyz:NVDA")
      order(v, "usdh:NVDA")
      spot(v, "@3")
      const { io } = candle(v)
      const plan = await planPerpsFlatten(io(), { scope })
      const touched = [
        ...plan.orders.filter((o) => o.touched).map((o) => `cancel ${o.coin} ${o.oid}`),
        ...plan.positions.filter((p) => p.touched).map((p) => `close ${p.coin}`),
      ].sort()
      const result = await runPerpsFlatten(io(), { scope })
      const acted = result.steps
        .filter((s) => s.status === "confirmed")
        .map((s) => (s.kind === "cancel" ? `cancel ${s.coin} ${s.target?.oid}` : `close ${s.coin}`))
        .sort()
      expect(acted).toEqual(touched)
      expect(plan.steps).toBe(touched.length)
      expect(plan.spotOrders.map((o) => o.coin)).toEqual(["@3"])
      expect(plan.positions.find((p) => p.coin === "usdh:TSLA")).toMatchObject({
        touched: false,
        reason: scope === "all" ? "collateral" : "scope",
      })
      if (scope === "main-perps")
        expect(plan.positions.find((p) => p.coin === "xyz:TSLA")).toMatchObject({ touched: false, reason: "scope" })
    }
  })
})

// ── A shared budget (hosted MCP): only order reads where the wallet holds no position wait ────

function sharedBudget(
  now: () => number,
  limit = 600,
): PerpsFlattenBudget & { used(): number; spend(weight: number): void } {
  const spent: { at: number; w: number }[] = []
  const used = () => spent.filter((s) => now() - s.at < 60_000).reduce((sum, s) => sum + s.w, 0)
  return {
    spend: (w: number) => {
      spent.push({ at: now(), w })
    },
    admit: (w) => {
      if (used() + w <= limit) return { ok: true }
      const oldest = spent.find((s) => now() - s.at < 60_000)
      return { ok: false, retryAfterMs: oldest ? 60_000 - (now() - oldest.at) : 0 }
    },
    used,
  }
}

describe("hosted: Candle's shared read budget", () => {
  const normal = normalAccount

  test("a normal account (main plus two builder exchanges, two orders each) counts 603; every position closes under the meter", async () => {
    const free = normal()
    const alone = await runPerpsFlatten(candle(free).io())
    expect(alone).toMatchObject({ complete: true, weight: 603 })
    const byType = new Map<string, number>()
    for (const r of free.log) {
      const k = r.path === "/exchange" ? "submit" : String(r.body.type)
      byType.set(k, (byType.get(k) ?? 0) + r.weight)
    }
    expect(Object.fromEntries(byType)).toEqual({
      perpDexs: 20,
      clearinghouseState: 56,
      frontendOpenOrders: 440,
      metaAndAssetCtxs: 60,
      orderStatus: 12,
      allMids: 6,
      submit: 9,
    })
    const v = normal()
    const budget = sharedBudget(v.now, 600)
    const result = await runPerpsFlatten(candle(v).io({ budget }))
    expect(v.positions.size).toBe(0)
    expect(v.orders).toHaveLength(0)
    expect(budget.used()).toBe(result.weight as number)
    // Past 600 only the last order read of an exchange with nothing on it waits, and is named.
    expect(result.complete).toBe(false)
    expect(result.unread).toEqual([
      {
        dex: "d9",
        error: "orders: held back by Candle's shared Hyperliquid read budget for flatten",
        retryAfterMs: expect.any(Number),
      },
    ])
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("a second run in the same minute, with the budget spent, still closes its positions", async () => {
    const v = normal()
    const budget = sharedBudget(v.now)
    budget.spend(600)
    const result = await runPerpsFlatten(candle(v).io({ budget }))
    expect(v.positions.size).toBe(0)
    expect(v.orders).toHaveLength(0)
    // The exchanges with no position whose orders it could not read are named, with when to retry.
    expect(result.complete).toBe(false)
    expect(result.unread?.length).toBe(8)
    for (const u of result.unread ?? []) expect(u.retryAfterMs).toBeGreaterThan(0)
    checkInvariants(v, result, { scope: "all", weightBefore: 0 })
  })

  test("two runs in the same minute, and a 429 in the middle of one: neither reports complete falsely", async () => {
    const v = normal()
    const budget = sharedBudget(v.now)
    const other = venue([main(), builder("xyz", 1)])
    other.positions.set("xyz:TSLA", "1")
    const first = await runPerpsFlatten(candle(other).io({ budget }))
    expect(first.complete).toBe(true)
    v.readFault({ type: "clearinghouseState", dex: "d0", after: 2, times: 1, status: 429 })
    const second = await runPerpsFlatten(candle(v).io({ budget }))
    expect(second.complete).toBe(false)
    for (const s of second.steps) expect(["confirmed", "skipped", "planned", "rejected"]).toContain(s.status)
    checkInvariants(v, second, { scope: "all", weightBefore: 0 })
  })
})

// ── Seeded worlds ─────────────────────────────────────────────────────────────────────────────

function mulberry32(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const SEEDS = Number(process.env.FLATTEN_DST_SEEDS ?? 400)

describe("seeded worlds", () => {
  test(`${SEEDS} seeds: every run holds invariants 1 to 5`, async () => {
    const seen = {
      complete: 0,
      unread: 0,
      unknown: 0,
      rateLimited: 0,
      partial: 0,
      lateOrder: 0,
      markChecked: 0,
      priceRebuilt: 0,
      collateral: 0,
      budgetHeld: 0,
      refused: 0,
    }
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed)
      const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)] as T
      const count = Math.floor(r() * 11)
      const exchanges = [
        main(),
        ...Array.from({ length: count }, (_, i) => builder(`d${i}`, i + 1, r() < 0.1 ? 360 : 0)),
      ]
      for (const x of exchanges.slice(1)) if (r() < 0.15) (x.markets[0] as Market).noMid = true
      const v = venue(exchanges)
      for (const x of exchanges) {
        for (const m of x.markets) {
          if (r() < 0.3) v.positions.set(m.name, `${r() < 0.5 ? "-" : ""}${(1 + Math.floor(r() * 50)) / 10}`)
          const n = Math.floor(r() * 3)
          for (let i = 0; i < n; i++) r() < 0.5 ? stopLeg(v, m.name) : order(v, m.name)
        }
      }
      if (r() < 0.3) spot(v, `@${Math.floor(r() * 200)}`)
      const types = [
        "clearinghouseState",
        "frontendOpenOrders",
        "metaAndAssetCtxs",
        "orderStatus",
        "allMids",
        "perpDexs",
      ]
      const faults = Math.floor(r() * 3)
      const readFaults: ReadFault[] = []
      for (let i = 0; i < faults; i++) {
        const type = pick(types)
        readFaults.push({
          type,
          // perpDexs and orderStatus take no dex: one count across every exchange.
          dex: type === "perpDexs" || type === "orderStatus" ? "" : pick(exchanges).dex,
          after: 1 + Math.floor(r() * 3),
          times: 1 + Math.floor(r() * 3),
          status: r() < 0.3 ? 429 : 500,
        })
      }
      for (const f of readFaults) v.readFault(f)
      const submitFaults: (() => Parameters<Venue["submitFault"]>[1])[] = [
        () => ({ kind: "venueRejects" }),
        () => ({ kind: "noAnswer" }),
        () => ({ kind: "rateLimited" }),
        () => ({ kind: "partialFill", ratio: 0.5 }),
        () => ({ kind: "ackButStays" }),
      ]
      for (let i = 0; i < Math.floor(r() * 3); i++) v.submitFault(1 + Math.floor(r() * 12), pick(submitFaults)())
      let lateDex: string | null = null
      if (r() < 0.3) {
        const x = pick(exchanges)
        const m = pick(x.markets)
        lateDex = x.dex
        v.afterSubmit(1 + Math.floor(r() * 6), () => order(v, m.name))
      }
      const readFaultDexes = new Set<string>()
      const moved = new Set<number>()
      if (r() < 0.2) moved.add(1 + Math.floor(r() * 10))
      const scope = r() < 0.25 ? "main-perps" : "all"
      const budget = r() < 0.3 ? sharedBudget(v.now, r() < 0.5 ? 0 : 600) : undefined
      const { io } = candle(v, { movedPrice: moved })
      let result: PerpsWorkflowResult
      try {
        result = await runPerpsFlatten(io({ keyReduceOnly: r() < 0.2, ...(budget ? { budget } : {}) }), { scope })
      } catch (err) {
        // Only a refusal before anything is signed: nothing in scope could be read.
        expect(err).toBeInstanceOf(PerpsWorkflowError)
        expect((err as PerpsWorkflowError).code).toBe("PERPS_UNAVAILABLE")
        expect(v.submitted).toHaveLength(0)
        seen.refused++
        continue
      }
      if (result.complete) seen.complete++
      if ((result.unread ?? []).length > 0) seen.unread++
      if (result.unread?.some((u) => u.retryAfterMs !== undefined)) seen.budgetHeld++
      if (v.submitted.some((x) => x.outcome === "noAnswer")) seen.unknown++
      if (v.submitted.some((x) => x.outcome === "rateLimited") || readFaults.some((f) => f.status === 429))
        seen.rateLimited++
      if (v.submitted.some((x) => x.outcome === "partial")) seen.partial++
      if (result.warnings.some((w) => w.includes("appeared during the run"))) seen.lateOrder++
      if (result.steps.some((x) => x.note?.includes("mark price"))) seen.markChecked++
      if (result.steps.some((x) => x.kind === "close" && x.status === "confirmed") && moved.size > 0)
        seen.priceRebuilt++
      if (result.remaining.some((x) => "reason" in x && x.reason === "collateral")) seen.collateral++
      try {
        checkInvariants(v, result, { scope, weightBefore: 0 })
        // 2. One exchange's failure never stops the others: unless the run stopped (an unknown submit
        // or a rate limit), every in-scope USDC exchange no fault reached ends flat.
        const stopped =
          v.submitted.some((s) => s.outcome === "noAnswer" || s.outcome === "rateLimited") ||
          readFaults.some((f) => f.status === 429)
        if (!stopped && moved.size === 0 && !budget) {
          for (const f of readFaults) {
            if (f.type === "perpDexs") for (const x of exchanges.slice(1)) readFaultDexes.add(x.dex)
            else if (f.type === "orderStatus") for (const x of exchanges) readFaultDexes.add(x.dex)
            else readFaultDexes.add(f.dex)
          }
          for (const s of v.submitted) if (s.outcome !== "cancel" && s.outcome !== "close") readFaultDexes.add(s.dex)
          if (lateDex !== null) readFaultDexes.add(lateDex)
          for (const x of exchanges)
            if ((scope === "all" || x.dex === "") && x.collateralToken === 0 && !readFaultDexes.has(x.dex)) {
              expect([...v.positions.keys()].filter((c) => v.dexOf(c) === x.dex)).toEqual([])
              expect(v.orders.filter((o) => o.dex === x.dex && !o.spot).map((o) => o.coin)).toEqual([])
            }
        }
      } catch (err) {
        throw new Error(
          `seed ${seed}: ${err instanceof Error ? err.message : String(err)}\n${JSON.stringify(
            { scope, venue: perpRows(v), submitted: v.submitted.map((s) => [s.dex, s.action.type, s.outcome]), result },
            null,
            1,
          )}`,
        )
      }
    }
    // Every fault class this DST claims to cover was met at least once.
    for (const [kind, n] of Object.entries(seen)) expect([kind, n > 0]).toEqual([kind, true])
  })
})
