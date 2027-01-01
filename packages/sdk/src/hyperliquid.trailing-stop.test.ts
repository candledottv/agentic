/**
 * The client's pre-sign check for a trailing stop, against hostile builds: each test starts from an
 * honest build the check passes, then changes one thing and expects a refusal. The same file is the
 * CLI's and the MCP server's (drift tests), so these results hold on all three surfaces.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  HYPERLIQUID_ALLOWED_ACTION_TYPES,
  type HyperliquidTrailingTarget,
  hyperliquidActionHash,
  hyperliquidL1TypedData,
  hyperliquidSnapshotFrom,
  hyperliquidTrailingStopProblem,
  hyperliquidTrailingStopSeen,
  type PerpsBuildToVerify,
  type VerifyPerpsBuildOptions,
  verifyPerpsBuild,
  verifyPerpsBuildAgainstVenue,
} from "./hyperliquid"

const BUILDER = "0x7a2b3c4d5e6f708192a3b4c5d6e7f80910a1b2c3"
const ADDRESS = "0x14791697260e4c9a71f18484c9f997b308e59325"
const fixture = JSON.parse(readFileSync(join(import.meta.dir, "hyperliquid.trailing-stop.fixture.json"), "utf8")) as {
  nonce: number
  cases: { name: string; action: Record<string, unknown>; actionHash: string }[]
}
const NONCE = fixture.nonce

function build(action: Record<string, unknown>): PerpsBuildToVerify {
  let hash = `0x${"0".repeat(64)}`
  try {
    hash = hyperliquidActionHash(action, NONCE)
  } catch {
    // A body the encoder cannot hash (a numeric percent) is still checked; its typed data cannot match.
  }
  return {
    network: "mainnet",
    nonce: NONCE,
    address: ADDRESS,
    action,
    typedData: hyperliquidL1TypedData(hash, "mainnet"),
  }
}

const check = (action: Record<string, unknown>, opts: Partial<VerifyPerpsBuildOptions> = {}) =>
  verifyPerpsBuild(build(action), { builder: BUILDER, address: ADDRESS, ...opts })

const LONG: HyperliquidTrailingTarget = { asset: 0, isBuy: false, held: "0.002", markPx: "60000", szDecimals: 5 }
const honest = () => ({
  type: "trailingStop",
  asset: 0,
  isBuy: false,
  sz: "0.002",
  reduceOnly: true,
  retracement: { pct: "1.5%" },
  activationPx: null as string | null,
})
const intent = (params: Record<string, unknown> = {}) => ({
  method: "trailingStop" as const,
  params: { coin: "BTC", trailPct: "1.5", ...params },
})

function refused(action: Record<string, unknown>, opts: Partial<VerifyPerpsBuildOptions>, reason: string) {
  const result = check(action, opts)
  expect(result.ok ? "passed" : result.reason).toContain(reason)
}

describe("trailingStop bodies", () => {
  test("allow-listed; every pinned body passes its shape and hash checks", () => {
    expect(HYPERLIQUID_ALLOWED_ACTION_TYPES).toContain("trailingStop")
    for (const vector of fixture.cases) {
      expect(hyperliquidActionHash(vector.action, NONCE)).toBe(vector.actionHash)
      expect(check(vector.action)).toEqual({ ok: true, kind: "l1" })
    }
  })

  test("a body Hyperliquid would hash differently, or would refuse, is refused before signing", () => {
    const { activationPx: _, ...absent } = honest()
    refused(absent, {}, "unexpected or missing fields")
    const { type, asset, isBuy, sz, reduceOnly, retracement, activationPx } = honest()
    refused({ type, asset, isBuy, sz, retracement, reduceOnly, activationPx }, {}, "Hyperliquid's order")
    refused({ ...honest(), builder: { b: BUILDER, f: 10 } }, {}, "unexpected or missing fields")
    refused({ ...honest(), cloid: `0x${"1".repeat(32)}` }, {}, "unexpected or missing fields")
    refused({ ...honest(), reduceOnly: false }, {}, "reduce-only")
    refused({ ...honest(), retracement: { pct: 1.5 } }, {}, "Candle's form")
    refused({ ...honest(), retracement: { pct: "1.5" } }, {}, "Candle's form")
    refused({ ...honest(), retracement: { pct: "1.50%" } }, {}, "Candle's form")
    refused({ ...honest(), retracement: { pct: "1.5%", px: "10" } }, {}, "one pct or one px")
    refused({ ...honest(), retracement: { px: "10.0" } }, {}, "plain positive decimal")
    refused({ ...honest(), activationPx: "61000.0" }, {}, "activation price")
    refused({ ...honest(), sz: "0.0020" }, {}, "size")
    refused({ ...honest(), asset: 10_001 }, {}, "perp market")
  })
})

describe("trailingStop against the position this client read", () => {
  test("the honest build passes, a reduce-only key included", () => {
    expect(check(honest(), { intent: intent(), trailingTarget: LONG })).toEqual({ ok: true, kind: "l1" })
    expect(check(honest(), { intent: intent(), trailingTarget: LONG, keyReduceOnly: true }).ok).toBe(true)
    const short = { ...LONG, isBuy: true }
    expect(check({ ...honest(), isBuy: true }, { intent: intent(), trailingTarget: short }).ok).toBe(true)
  })

  test("only the coin, side, size and distance asked for", () => {
    const opts = { intent: intent(), trailingTarget: LONG }
    refused({ ...honest(), isBuy: true }, opts, "closes the position")
    refused({ ...honest(), asset: 1 }, opts, "position's market")
    refused({ ...honest(), sz: "0.001" }, opts, "does not match the request")
    refused({ ...honest(), sz: "0.003" }, opts, "larger than the position")
    refused({ ...honest(), retracement: { pct: "2%" } }, opts, "distance does not match")
    refused({ ...honest(), retracement: { px: "900" } }, opts, "distance does not match")
    refused({ ...honest(), activationPx: "61000" }, opts, "activation price does not match")
    const half = { intent: intent({ size: "0.0010009" }), trailingTarget: LONG }
    expect(check({ ...honest(), sz: "0.001" }, half).ok).toBe(true)
    refused(honest(), { intent: intent({ trailPx: "900" }), trailingTarget: LONG }, "one distance")
  })

  test("bounds: 0.1% to 25% of the price the stop starts from, and an activation the mark has yet to reach", () => {
    const at = (retracement: Record<string, string>, activationPx: string | null = null) => ({
      ...honest(),
      retracement,
      activationPx,
    })
    expect(hyperliquidTrailingStopProblem(at({ pct: "0.1%" }), LONG)).toBeNull()
    expect(hyperliquidTrailingStopProblem(at({ pct: "25%" }), LONG)).toBeNull()
    expect(hyperliquidTrailingStopProblem(at({ pct: "0.0999%" }), LONG)).toContain("between 0.1% and 25%")
    expect(hyperliquidTrailingStopProblem(at({ pct: "25.0001%" }), LONG)).toContain("between 0.1% and 25%")
    // A price distance is measured against the activation price when there is one, else the mark.
    expect(hyperliquidTrailingStopProblem(at({ px: "60" }), LONG)).toBeNull()
    expect(hyperliquidTrailingStopProblem(at({ px: "59.99" }), LONG)).toContain("between")
    expect(hyperliquidTrailingStopProblem(at({ px: "15000" }), LONG)).toBeNull()
    expect(hyperliquidTrailingStopProblem(at({ px: "15000.01" }), LONG)).toContain("between")
    expect(hyperliquidTrailingStopProblem(at({ px: "61" }, "61000"), LONG)).toBeNull()
    expect(hyperliquidTrailingStopProblem(at({ px: "60.99" }, "61000"), LONG)).toContain("between")
    // A stop that sells starts trailing above the mark; one that buys, below it.
    expect(hyperliquidTrailingStopProblem(at({ pct: "1%" }, "60000"), LONG)).toContain("activation price")
    expect(hyperliquidTrailingStopProblem(at({ pct: "1%" }, "59000"), LONG)).toContain("activation price")
    const short = { ...LONG, isBuy: true }
    expect(hyperliquidTrailingStopProblem({ ...at({ pct: "1%" }, "59000"), isBuy: true }, short)).toBeNull()
    expect(hyperliquidTrailingStopProblem({ ...at({ pct: "1%" }, "61000"), isBuy: true }, short)).toContain(
      "activation price",
    )
    expect(hyperliquidTrailingStopProblem(honest(), { ...LONG, held: "0" })).toContain("no position")
  })
})

const META = [{ universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] }, [{ markPx: "60000" }]]
const STATE = {
  assetPositions: [{ position: { coin: "BTC", szi: "0.002", leverage: { type: "cross", value: 5 } } }],
}
const TRAILING_ROW = {
  coin: "BTC",
  side: "A",
  sz: "0.002",
  origSz: "0.002",
  limitPx: "0.0",
  oid: 77738308,
  orderType: "Trailing Stop Market",
  isTrigger: true,
  triggerPx: "59100.0",
  reduceOnly: true,
  timestamp: 1,
}

describe("a resting trailing stop in the wallet snapshot", () => {
  test("is an order, named as a trailing stop, never a take-profit or stop-loss leg and never unsupported", () => {
    const snapshot = hyperliquidSnapshotFrom(
      { metaAndCtxs: META, state: STATE, open: [TRAILING_ROW] },
      { dex: "", assetBase: 0, readAt: 0 },
    )
    expect(snapshot.unsupported).toEqual([])
    expect(snapshot.orders).toEqual([
      expect.objectContaining({ oid: 77738308, asset: 0, tpsl: null, trailing: true, isTrigger: true }),
    ])
  })

  test("the venue check reads the position itself, and a cancel finds the stop by its oid", async () => {
    const fetcher = async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { type: string }
      const answer =
        body.type === "metaAndAssetCtxs" ? META : body.type === "clearinghouseState" ? STATE : [TRAILING_ROW]
      return { ok: true, text: async () => JSON.stringify(answer) }
    }
    const opts = { builder: BUILDER, address: ADDRESS, fetcher: fetcher as never }
    expect(await verifyPerpsBuildAgainstVenue(build(honest()), { ...opts, intent: intent() })).toEqual({
      ok: true,
      kind: "l1",
    })
    const larger = { ...honest(), sz: "0.003" }
    expect((await verifyPerpsBuildAgainstVenue(build(larger), { ...opts, intent: intent() })).ok).toBe(false)
    const cancel = { type: "cancel", cancels: [{ a: 0, o: 77738308 }] }
    expect(
      await verifyPerpsBuildAgainstVenue(build(cancel), {
        ...opts,
        intent: { method: "cancel", params: { coin: "BTC", oid: 77738308 } },
      }),
    ).toEqual({ ok: true, kind: "l1" })
  })
})

describe("after a lost submit answer, the open orders and the order history say whether it landed", () => {
  const BUILT = 1_800_000_000_000
  const stop = (oid: number, over: Record<string, unknown> = {}) => ({
    coin: "BTC",
    side: "A",
    origSz: "0.0020",
    oid,
    timestamp: BUILT + 2_000,
    cloid: null,
    orderType: "Trailing Stop Market",
    ...over,
  })
  const older = { order: stop(1, { timestamp: BUILT - 60_000 }), status: "filled", statusTimestamp: BUILT - 50_000 }
  const seen = (open: unknown[], history: unknown[] | "fail" = [older]) =>
    hyperliquidTrailingStopSeen(
      (async (_url: string, init: { body: string }) => {
        const type = (JSON.parse(init.body) as { type: string }).type
        if (type === "historicalOrders" && history === "fail") return { ok: false, status: 500, text: async () => "" }
        return { ok: true, text: async () => JSON.stringify(type === "frontendOpenOrders" ? open : history) }
      }) as never,
      "mainnet",
      ADDRESS,
      "BTC",
      honest(),
      BUILT,
    )
  test("one such order: resting, or landed and already finished; none: not seen", async () => {
    expect(await seen([stop(7)])).toEqual({ seen: "resting", oid: 7 })
    expect(await seen([], [{ order: stop(7), status: "filled", statusTimestamp: BUILT + 9_000 }, older])).toEqual({
      seen: "finished",
      oid: 7,
      status: "filled",
    })
    expect(await seen([], [{ order: stop(7), status: "open", statusTimestamp: BUILT + 2_000 }, older])).toEqual({
      seen: "resting",
      oid: 7,
    })
    expect(await seen([])).toEqual({ seen: "not_seen" })
    for (const other of [
      stop(8, { side: "B" }),
      stop(8, { origSz: "0.001" }),
      stop(8, { coin: "ETH" }),
      stop(8, { orderType: "Stop Market" }),
      stop(8, { cloid: `0x${"1".repeat(32)}` }),
      stop(8, { timestamp: BUILT - 6_000 }),
      stop(8, { timestamp: BUILT + 121_000 }),
    ])
      expect(await seen([other])).toEqual({ seen: "not_seen" })
  })
  test("two such orders, a failed read or a history that stops short of the build cannot be told", async () => {
    const finished = { order: stop(9), status: "filled", statusTimestamp: BUILT + 4_000 }
    expect((await seen([stop(7)], [finished, older])).seen).toBe("unknown")
    expect((await seen([stop(7), stop(8)])).seen).toBe("unknown")
    expect((await seen([stop(7)], "fail")).seen).toBe("unknown")
    const capped = Array.from({ length: 2_000 }, (_, i) => ({
      order: stop(100 + i, { coin: "ETH" }),
      status: "filled",
      statusTimestamp: BUILT + i,
    }))
    expect(await seen([stop(7)], capped)).toEqual({
      seen: "unknown",
      reason: "the order history does not reach back to the build",
    })
  })
})
