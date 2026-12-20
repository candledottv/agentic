import { expect, test } from "bun:test"
import { capsFor } from "./readiness"

const limits = (keyLimits: unknown, txLimit: unknown, remaining: unknown) => ({
  keyLimits,
  txLimit,
  txLimitUse: txLimit ? { remainingUsdMicros: remaining } : null,
})

test("a buy over the per-trade cap is refused, naming the cap and the excess", () => {
  const caps = capsFor({
    limits: limits([{ asset: "sol", maxPerTxRaw: "1000000" }], { usdMicros: "1000000", reset: "daily" }, "1000000"),
    asset: "sol",
    amountRaw: "50000000",
  })
  expect(caps.verdict).toBe("refused")
  expect(caps.perTrade).toMatchObject({ state: "over", cap: "0.001", over: "0.049" })
  expect(caps.spendLimit.state).toBe("unknown")
  expect(caps.note).toContain("per-trade cap is 0.001 SOL")
})

test("a stablecoin buy over the remaining spending limit is refused", () => {
  const caps = capsFor({
    limits: limits([], { usdMicros: "5000000", reset: "daily" }, "2000000"),
    asset: "usdc",
    amountRaw: "3000000",
  })
  expect(caps.verdict).toBe("refused")
  expect(caps.spendLimit).toMatchObject({ state: "over", remainingUsd: "2", neededUsd: "3", overUsd: "1" })
  expect(caps.perTrade.state).toBe("none")
})

test("within both caps is within", () => {
  const caps = capsFor({
    limits: limits([{ asset: "usdc", maxPerTxRaw: "5000000" }], { usdMicros: "5000000", reset: "daily" }, "4000000"),
    asset: "usdc",
    amountRaw: "3000000",
  })
  expect(caps.verdict).toBe("within")
  expect(caps.perTrade.state).toBe("within")
  expect(caps.spendLimit.state).toBe("within")
})

test("no limits set is within", () => {
  expect(capsFor({ limits: limits([], null, null), asset: "sol", amountRaw: "1" }).verdict).toBe("within")
})

test("unreadable limits are unknown, never within", () => {
  const caps = capsFor({ limits: undefined, asset: "sol", amountRaw: "1" })
  expect(caps.verdict).toBe("unknown")
  expect(caps.note).toContain("could not be fully checked")
})

test("a spending limit that cannot price a SOL buy is unknown unless a cap already refuses it", () => {
  const caps = capsFor({
    limits: limits([], { usdMicros: "1000000", reset: "daily" }, "1000000"),
    asset: "sol",
    amountRaw: "50000000",
  })
  expect(caps.verdict).toBe("unknown")
  expect(caps.spendLimit.remainingUsd).toBe("1")
})
