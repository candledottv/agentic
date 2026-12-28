/**
 * A perps refusal's `limit`, `retryable`, `retryAfterMs` and `uiHint` say "retry, and when". The CLI
 * keeps them only for a request made before the run signed or sent anything: after a send, a retry
 * without the same id is a second send, so the answer is the code and message, as before.
 */
import { expect } from "bun:test"

/** Candle's own Hyperliquid read budget, spent: the 503 the API answers, with every fact it names. */
export const BUDGET_REFUSAL = {
  code: "PERPS_UNAVAILABLE",
  message: "Candle's Hyperliquid read budget is spent for this minute",
  retryable: true,
  limit: "hyperliquidWeight",
  retryAfterMs: 800,
  uiHint: "Wait a moment, then try again",
}

/** This account's own minute of risk calls, spent: the 429 the API answers before it records anything. */
export const ACCOUNT_RISK_REFUSAL = {
  code: "PERPS_UNAVAILABLE",
  message: "This account's own minute of Hyperliquid reads for calls that add risk is spent",
  retryable: true,
  limit: "accountRiskWeight",
  retryAfterMs: 12_400,
  uiHint: "Wait for this account's minute to pass, then try again",
}

export function refusedWith(error: Record<string, unknown> = BUDGET_REFUSAL, status = 503): Response {
  return Response.json({ success: false, error }, { status })
}

export function lastAnswer(text: string): Record<string, unknown> {
  return JSON.parse(text.trim().split("\n").at(-1) as string)
}

/** Refused before anything was signed or sent: the facts, and the wait as the suggestion. */
export function expectFactsKept(answer: Record<string, unknown>, error: Record<string, unknown> = BUDGET_REFUSAL) {
  expect(answer).toMatchObject({
    ok: false,
    code: error.code,
    message: error.message,
    limit: error.limit,
    retryable: error.retryable,
    retryAfterMs: error.retryAfterMs,
    uiHint: error.uiHint,
    suggestion: `Wait ${Math.max(1, Math.ceil(Number(error.retryAfterMs) / 1000))}s, then try again.`,
  })
}

/** Refused after a send: exactly the code and message, and no word of trying again anywhere. */
export function expectFactsDropped(
  answer: Record<string, unknown>,
  output: string,
  error: Record<string, unknown> = BUDGET_REFUSAL,
) {
  expect(answer).toEqual({ ok: false, code: error.code, message: error.message })
  expect(output.toLowerCase()).not.toContain("try again")
}
