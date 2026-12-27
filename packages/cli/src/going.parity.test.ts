import { expect, test } from "bun:test"
import * as sdk from "../../sdk/src/index"
import { GOING } from "./going"

const noRequest = (async () => {
  throw new Error("no request is expected")
}) as unknown as typeof fetch

test("each SDK method a going command names is one the SDK's factory returns", () => {
  const calls = Object.values(GOING).flatMap((going) => [...going.use, ...(going.code ? [going.code] : [])])
  const exported = sdk as unknown as Record<string, (options: Record<string, unknown>) => unknown>
  const named = calls.filter((call) => "sdk" in call)
  expect(named.length).toBeGreaterThan(0)
  for (const call of named) {
    const factory = exported[call.sdk]
    expect(`${call.sdk}: ${typeof factory}`).toBe(`${call.sdk}: function`)
    let at: unknown = factory?.({ apiKey: "cndl_live_going", apiUrl: "https://api.candle.tv", fetch: noRequest })
    for (const step of call.path) at = (at as Record<string, unknown> | undefined)?.[step]
    expect(`${call.sdk}().${call.path.join(".")}: ${typeof at}`).toBe(`${call.sdk}().${call.path.join(".")}: function`)
  }
})
