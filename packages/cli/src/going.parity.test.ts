import { expect, test } from "bun:test"
import * as sdk from "../../sdk/src/index"
import { GOING, REMOVED, REMOVED_WORDS, removedFor } from "./going"

const noRequest = (async () => {
  throw new Error("no request is expected")
}) as unknown as typeof fetch

test("each SDK method a removed or going command names is one the SDK's factory returns", () => {
  const words = [...REMOVED_WORDS].flatMap((word) => removedFor(word, "not-a-subcommand", [])?.going ?? [])
  const calls = [...Object.values(REMOVED), ...Object.values(GOING), ...words].flatMap((going) => [
    ...going.use,
    ...(going.code ? [going.code] : []),
  ])
  const exported = sdk as unknown as Record<string, (options: Record<string, unknown>) => unknown>
  const named = calls.filter((call) => "sdk" in call)
  expect(named.length).toBeGreaterThan(0)
  for (const call of named) {
    const factory = exported[call.sdk]
    expect(`${call.sdk}: ${typeof factory}`).toBe(`${call.sdk}: function`)
    if (call.path.length === 0) continue
    let at: unknown = factory?.({ apiKey: "cndl_live_going", apiUrl: "https://api.candle.tv", fetch: noRequest })
    for (const step of call.path) at = (at as Record<string, unknown> | undefined)?.[step]
    expect(`${call.sdk}().${call.path.join(".")}: ${typeof at}`).toBe(`${call.sdk}().${call.path.join(".")}: function`)
  }
})
