import { describe, expect, test } from "bun:test"
import {
  CandleApiError,
  CandleOperationError,
  candleApiErrorFromResponse,
  operationIds,
  SelfLaunchOutcomeError,
  withOperationIds,
} from "./errors"

describe("BE-4292 presign_refused fields", () => {
  test("refusal and detail survive the envelope", () => {
    const error = {
      code: "PRESIGN_SIMULATION_REFUSED",
      message:
        "The built transaction failed the pre-sign safety check (simulation_failed); nothing was signed or sent.",
      retryable: true,
      stage: "not_broadcast",
      reason: "presign_refused",
      refusal: "simulation_failed",
      cause: "slippage_exceeded",
      detail: "The price moved past maxSlippageBps before the transaction could land.",
      simulationError: '{"InstructionError":[2,{"Custom":6001}]}',
      programLogs: ["Program [redacted address] failed: custom program error: 0x1771"],
    }
    const parsed = candleApiErrorFromResponse(422, JSON.stringify({ success: false, error }))
    expect(parsed.refusal).toBe("simulation_failed")
    expect(parsed.detail).toBe(error.detail)
    expect(parsed.refusalCause).toBe("slippage_exceeded")
    expect(parsed.simulationError).toBe(error.simulationError)
    expect(parsed.programLogs).toEqual(error.programLogs)
    expect(parsed.reason).toBe("presign_refused")
    expect(parsed.retryable).toBe(true)
  })

  test("a close-empty wallet that cannot pay the fee keeps its shortfall", () => {
    const shortfall = {
      asset: "SOL",
      heldRaw: "0",
      neededRaw: "5000",
      amountRaw: "0",
      networkFeeRaw: "5000",
      rentReserveRaw: "0",
      walletAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
    }
    const error = { code: "INSUFFICIENT_OWNER_BALANCE", message: "short", retryable: false, shortfall }
    expect(candleApiErrorFromResponse(402, JSON.stringify({ success: false, error })).shortfall).toEqual(shortfall)
    const partial = { ...error, shortfall: { asset: "SOL" } }
    expect(
      candleApiErrorFromResponse(402, JSON.stringify({ success: false, error: partial })).shortfall,
    ).toBeUndefined()
  })
})

describe("Release A structured failures", () => {
  test.each([true, false])("BE-2470 quote refusal preserves retryable:%s and the existing stop hint", (retryable) => {
    const error = {
      code: "MARKET_NOT_TRADABLE",
      message: retryable
        ? "No routable market."
        : "No routable market. Stop retrying it, and ask again after 900s at the earliest.",
      retryable,
      routing: { reason: "no_candidates", adaptersAttempted: ["uniswap"], kyberAttempt: "skipped" },
    }
    const parsed = candleApiErrorFromResponse(409, JSON.stringify({ success: false, error }))
    expect(parsed).toBeInstanceOf(CandleApiError)
    expect(parsed).toMatchObject({ ...error, status: 409 })
    expect(parsed).not.toHaveProperty("retry_after_seconds")
  })

  test.each([
    ["MARKET_NOT_FOUND", 404, "not_candle_market", false],
    ["MARKET_NOT_FOUND", 404, "hood_market_unavailable", false],
    ["QUOTE_UNAVAILABLE", 503, "future_dependency_reason", true],
    ["QUOTE_UNAVAILABLE", 503, "hood_market_unavailable", false],
  ] as const)("%s %i %s preserves explicit retryability", (code, status, reason, retryable) => {
    const error = {
      code,
      message: "request POST /api/v1/trade/agent/quote",
      retryable,
      routing: { reason },
      discovery: { indexed: true, chain: "solana" },
      uiHint: "POST /api/v1/trade/agent/quote",
      docsPath: "developers/agent-trading",
      coverage: { covered: false },
    }
    expect(candleApiErrorFromResponse(status, JSON.stringify({ success: false, error }))).toMatchObject({
      ...error,
      status,
    })
  })
  test("old deployments with no routing remain readable", () => {
    expect(
      candleApiErrorFromResponse(
        404,
        JSON.stringify({ success: false, error: { code: "MARKET_NOT_FOUND", message: "old" } }),
      ),
    ).toMatchObject({ code: "MARKET_NOT_FOUND", retryable: false, routing: undefined })
  })
})

describe("BE-902 stage, signature and fee details survive the parser", () => {
  test("a Hood FEE_LEG_MISSING keeps stage, signature, recorded and the fee payment details", () => {
    const error = {
      code: "FEE_LEG_MISSING",
      message: "Warning: trade executed; fee/booking incomplete.",
      retryable: true,
      stage: "executed",
      signature: "0xabc",
      recorded: true,
      feeRaw: "5000",
      quoteAsset: "eth",
      treasury: "0xTreasury",
    }
    const parsed = candleApiErrorFromResponse(402, JSON.stringify({ success: false, error }))
    expect(parsed).toMatchObject({ ...error, status: 402 })
  })
  test("an error without them leaves them undefined", () => {
    const parsed = candleApiErrorFromResponse(
      402,
      JSON.stringify({ success: false, error: { code: "FEE_LEG_MISSING", message: "x" } }),
    )
    expect(parsed.stage).toBeUndefined()
    expect(parsed.signature).toBeUndefined()
  })
})

describe("a perps refusal's limit and retryAfterMs survive the parser", () => {
  const parse = (status: number, error: Record<string, unknown>) =>
    candleApiErrorFromResponse(status, JSON.stringify({ success: false, error }))

  test("this account's risk minute (429) and Candle's Hyperliquid minute (503)", () => {
    const risk = parse(429, {
      code: "PERPS_UNAVAILABLE",
      message: "This account's own minute of Hyperliquid reads for calls that add risk is spent",
      retryable: true,
      limit: "accountRiskWeight",
      uiHint: "Wait for this account's minute to pass, then try again",
      retryAfterMs: 12_400,
    })
    expect(risk).toMatchObject({
      status: 429,
      code: "PERPS_UNAVAILABLE",
      retryable: true,
      limit: "accountRiskWeight",
      retryAfterMs: 12_400,
      uiHint: "Wait for this account's minute to pass, then try again",
    })
    expect(risk.retryAfter).toBeUndefined()
    const budget = parse(503, {
      code: "PERPS_UNAVAILABLE",
      message: "Candle's Hyperliquid read budget is spent for this minute",
      retryable: true,
      limit: "hyperliquidWeight",
      retryAfterMs: 0,
    })
    expect(budget).toMatchObject({ status: 503, retryable: true, limit: "hyperliquidWeight", retryAfterMs: 0 })
  })

  test("an error without them, or with them mistyped, leaves them undefined", () => {
    for (const error of [
      { code: "PERPS_ORDER_NOT_FOUND", message: "No such order" },
      { code: "PERPS_UNAVAILABLE", message: "x", limit: 7, retryAfterMs: "12400" },
      { code: "PERPS_UNAVAILABLE", message: "x", retryAfterMs: -1 },
      { code: "PERPS_UNAVAILABLE", message: "x", retryAfterMs: null },
    ]) {
      const parsed = parse(503, error)
      expect([parsed.limit, parsed.retryAfterMs, parsed.retryAfter]).toEqual([undefined, undefined, undefined])
    }
  })
})

test("T21: Hood reason, retryAfter and legs survive the envelope parser", () => {
  const legs = [{ leg: "trade", hash: "0xhash", nonce: 8, outcome: "pending" }]
  const error = candleApiErrorFromResponse(
    409,
    JSON.stringify({
      success: false,
      error: {
        code: "IDEMPOTENCY_CONFLICT",
        message: "pending",
        retryable: true,
        reason: "prior_attempt_in_flight",
        retryAfter: 1000,
        legs,
      },
    }),
  )
  expect(error).toMatchObject({ reason: "prior_attempt_in_flight", retryAfter: 1000, legs })
})

describe("BE-1412 SelfLaunchOutcomeError", () => {
  const base = { clientLaunchId: "launch-1", createCurveTxHash: "0xcreate" }

  test("a fee-transfer failure carries the id, the create-curve hash, the outcome and any known fee hash", () => {
    const cause = new Error("header not found")
    const error = new SelfLaunchOutcomeError({
      ...base,
      step: "feeTransfer",
      feeOutcome: "unknown",
      feeTxHash: "0xfee",
      cause,
    })
    expect(error).toBeInstanceOf(Error)
    // The own, enumerable fields: what a logger or a JSON serializer sees.
    expect({ ...error } as Record<string, unknown>).toEqual({
      name: "SelfLaunchOutcomeError",
      chain: "hood",
      clientLaunchId: "launch-1",
      createCurveTxHash: "0xcreate",
      stage: "executed",
      step: "feeTransfer",
      feeOutcome: "unknown",
      feeTxHash: "0xfee",
      cause,
    })
    expect(error.cause).toBe(cause)
    // Recovery depends on the step and the fee outcome, so there is no blanket retryable flag.
    expect("retryable" in error).toBe(false)
  })

  test("with no known fee hash the property is absent, not undefined", () => {
    const notBroadcast = new SelfLaunchOutcomeError({
      ...base,
      step: "feeTransfer",
      feeOutcome: "not-broadcast",
      cause: new Error("estimate failed"),
    })
    const notRequired = new SelfLaunchOutcomeError({
      ...base,
      step: "confirm",
      feeOutcome: "not-required",
      cause: new Error("lost"),
    })
    for (const error of [notBroadcast, notRequired]) {
      expect("feeTxHash" in error).toBe(false)
      expect(error.feeTxHash).toBeUndefined()
    }
  })

  test("the original rejection is the cause, untouched, whether or not it is an Error", () => {
    const refusal = candleApiErrorFromResponse(
      402,
      JSON.stringify({
        success: false,
        error: { code: "FEE_LEG_MISSING", message: "no fee", retryable: false, reason: "fee_unverified" },
      }),
    )
    const refused = new SelfLaunchOutcomeError({
      ...base,
      step: "confirm",
      feeOutcome: "landed",
      feeTxHash: "0xfee",
      cause: refusal,
    })
    expect(refused.cause).toBe(refusal)
    expect(refused.cause).toBeInstanceOf(CandleApiError)
    expect(refused.cause).toMatchObject({
      code: "FEE_LEG_MISSING",
      status: 402,
      retryable: false,
      reason: "fee_unverified",
    })
    expect(refused.message).toContain("no fee")

    const value = { aborted: true }
    const odd = new SelfLaunchOutcomeError({ ...base, step: "confirm", feeOutcome: "not-required", cause: value })
    expect(odd.cause).toBe(value)
  })

  test("operationIds() reads the launch id, and withOperationIds() returns the same object unwrapped", () => {
    const error = new SelfLaunchOutcomeError({
      ...base,
      step: "confirm",
      feeOutcome: "landed",
      feeTxHash: "0xfee",
      cause: new TypeError("fetch failed"),
    })
    expect(operationIds(error)).toEqual({ clientLaunchId: "launch-1" })
    const passed = withOperationIds(error, { clientLaunchId: "launch-1" }, "caller-broadcast")
    expect(passed).toBe(error)
    expect(passed).not.toBeInstanceOf(CandleOperationError)
    expect({ ...error }).toMatchObject({
      clientLaunchId: "launch-1",
      createCurveTxHash: "0xcreate",
      feeTxHash: "0xfee",
    })
  })

  test("every message says the curve is on chain and never to rebuild, and separates a fee that may have paid from one that did not", () => {
    const make = (
      rest:
        | { step: "feeTransfer"; feeOutcome: "not-broadcast" | "reverted" | "unknown"; feeTxHash?: string }
        | { step: "confirm"; feeOutcome: "landed"; feeTxHash: string }
        | { step: "confirm"; feeOutcome: "not-required" },
    ) => new SelfLaunchOutcomeError({ ...base, ...rest, cause: new Error("the step failed") }).message
    const messages = {
      unknown: make({ step: "feeTransfer", feeOutcome: "unknown", feeTxHash: "0xfee" }),
      unknownNoHash: make({ step: "feeTransfer", feeOutcome: "unknown" }),
      notBroadcast: make({ step: "feeTransfer", feeOutcome: "not-broadcast" }),
      refused: make({ step: "feeTransfer", feeOutcome: "not-broadcast", feeTxHash: "0xfee" }),
      reverted: make({ step: "feeTransfer", feeOutcome: "reverted", feeTxHash: "0xfee" }),
      landed: make({ step: "confirm", feeOutcome: "landed", feeTxHash: "0xfee" }),
      notRequired: make({ step: "confirm", feeOutcome: "not-required" }),
    }
    for (const [label, message] of Object.entries(messages)) {
      expect(message, label).toContain("the Hood curve is on chain")
      expect(message, label).toContain("createCurveTxHash 0xcreate")
      expect(message, label).toContain("clientLaunchId launch-1")
      expect(message, label).toContain("the step failed")
      expect(message, label).toContain("Do NOT call selfLaunch() or buildSelfLaunch() again")
      expect(message, label).toContain("confirmSelfLaunch(")
    }
    for (const label of ["unknown", "unknownNoHash"] as const) {
      expect(messages[label], label).toContain("MAY have paid")
      expect(messages[label], label).toContain("Do NOT pay it again")
      expect(messages[label], label).not.toContain("did NOT pay")
    }
    expect(messages.unknown).toContain("feeTxHash 0xfee")
    expect(messages.unknownNoHash).toContain("Its hash is not known")
    for (const label of ["notBroadcast", "refused", "reverted"] as const) {
      expect(messages[label], label).toContain("did NOT pay")
      expect(messages[label], label).toContain("Pay only the missing fee")
      expect(messages[label], label).not.toContain("MAY have paid")
    }
    expect(messages.refused).toContain("names the refused transaction, not a payment")
    expect(messages.reverted).toContain("its receipt reverted (feeTxHash 0xfee)")
    // A lost confirm answer may sit on a booked launch: point at the job read, claim nothing.
    for (const label of ["landed", "notRequired"] as const) {
      expect(messages[label], label).toContain("may or may not have recorded the launch")
      expect(messages[label], label).toContain("getLaunchJob(clientLaunchId)")
      expect(messages[label], label).not.toContain("is not recorded")
      expect(messages[label], label).not.toContain("Pay only")
    }
    expect(messages.landed).toContain("The fee transfer landed (feeTxHash 0xfee)")
    expect(messages.notRequired).toContain("This build had no fee transfer")
  })
})
