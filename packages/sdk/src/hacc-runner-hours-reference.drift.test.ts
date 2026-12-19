/**
 * The SDK's runner-hours types and parameters equal Candle Data's own, kept in
 * `__fixtures__/hacc-runner-hours-reference.json` (its `source` names the wallet-track commit).
 *
 * Each `FIELDS` table must satisfy its SDK type, so a field the type gains, loses, makes optional or
 * makes nullable does not compile; the test then holds each table to the reference schema, so a
 * field the schema gains or loses fails here. The production bodies in `hacc-runner-hours.fixture.ts`
 * fit the schema and show every nullable field both null and set.
 */
import { describe, expect, test } from "bun:test"
import reference from "./__fixtures__/hacc-runner-hours-reference.json"
import {
  createHaccClient,
  HACC_CUSTOMER_ROWS_MAX,
  HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX,
  HACC_RUNNER_HOURS_MAX,
  HACC_RUNNER_HOURS_WEEKS_DEFAULT,
  HACC_RUNNER_HOURS_WEEKS_MAX,
  HaccApiError,
  type HaccClient,
  type HaccRunnerHour,
  type HaccRunnerHours,
  type HaccRunnerHoursDefinition,
  type HaccRunnerHourToken,
  type HaccRunnerHourTokens,
} from "./hacc"
import {
  runnerHoursNone,
  runnerHoursWeek,
  runnerHourTokensBest,
  runnerHourTokensLast,
  runnerHourTokensTurn,
} from "./hacc-runner-hours.fixture"
import { type Schema, unmet } from "./hacc-schema.test-support"

type Kind<V> = [NonNullable<V>] extends [string]
  ? "string"
  : [NonNullable<V>] extends [number]
    ? "number"
    : [NonNullable<V>] extends [readonly unknown[]]
      ? "array"
      : "object"
type Presence<V> = undefined extends V ? "optional" : null extends V ? "nullable" : "set"
/** Every field of `T`, its kind, and whether it may be null. */
type Fields<T> = { [K in keyof T]-?: readonly [Kind<T[K]>, Presence<T[K]>] }

const SERIES = {
  definition: ["object", "set"],
  settled_through: ["string", "nullable"],
  hours: ["array", "set"],
} as const satisfies Fields<HaccRunnerHours>

const DEFINITION = {
  version: ["number", "set"],
  horizon_min: ["number", "set"],
  hold_min: ["number", "set"],
  thresholds: ["array", "set"],
  min_trades: ["number", "set"],
  min_mcap_sol: ["number", "set"],
  requalify_after_h: ["number", "set"],
} as const satisfies Fields<HaccRunnerHoursDefinition>

const HOUR = {
  hour: ["string", "set"],
  eligible: ["number", "set"],
  held_2x: ["number", "set"],
  held_5x: ["number", "set"],
  held_10x: ["number", "set"],
} as const satisfies Fields<HaccRunnerHour>

const TOKENS = {
  total: ["number", "set"],
  held_2x: ["number", "set"],
  held_5x: ["number", "set"],
  held_10x: ["number", "set"],
  next_offset: ["number", "nullable"],
  tokens: ["array", "set"],
} as const satisfies Fields<HaccRunnerHourTokens>

const TOKEN = {
  mint: ["string", "set"],
  qualified_at: ["string", "set"],
  venue: ["string", "set"],
  pool: ["string", "set"],
  ref_price_sol: ["number", "set"],
  trades: ["number", "set"],
  best_multiple: ["number", "nullable"],
  minutes_to_2x: ["number", "nullable"],
  minutes_to_5x: ["number", "nullable"],
  minutes_to_10x: ["number", "nullable"],
  worst_multiple: ["number", "nullable"],
  last_multiple: ["number", "nullable"],
  last_trade_at: ["string", "nullable"],
} as const satisfies Fields<HaccRunnerHourToken>

/** The schema's fields as a `Fields` table: a field the schema does not require reads as optional. */
function fieldsOf(schema: Schema): Record<string, readonly [string, string]> {
  return Object.fromEntries(
    Object.entries(schema.properties ?? {}).map(([key, field]) => {
      const set = field.anyOf?.filter((s) => s.type !== "null") ?? [field]
      const type = set.length === 1 ? set[0]?.type : "union"
      const presence = !schema.required?.includes(key)
        ? "optional"
        : (field.anyOf?.some((s) => s.type === "null") ?? false)
          ? "nullable"
          : "set"
      return [key, [type === "integer" ? "number" : String(type), presence] as const]
    }),
  )
}

async function sent(call: (hacc: HaccClient) => Promise<unknown>): Promise<URL> {
  let url: URL | undefined
  const hacc = createHaccClient({
    apiKey: "cndl_live_runner_hours_fixture",
    fetch: (async (input: string | URL | Request) => {
      url = new URL(String(input instanceof Request ? input.url : input))
      return Response.json({})
    }) as unknown as typeof fetch,
  })
  await call(hacc)
  if (!url) throw new Error("no request")
  return url
}

const HOURS = ["2026-12-02T21:00:00Z", "2026-12-02T22:00:00Z"]

describe("hacc runner hours reference", () => {
  test("each SDK answer type has exactly the reference's fields, kinds and nulls", () => {
    const series = reference.series.schema as Schema
    const tokens = reference.tokens.schema as Schema
    const properties = (schema: Schema, key: string) => schema.properties?.[key] as Schema
    expect(fieldsOf(series)).toEqual(SERIES)
    expect(fieldsOf(properties(series, "definition"))).toEqual(DEFINITION)
    expect(fieldsOf(properties(series, "hours").items as Schema)).toEqual(HOUR)
    expect(fieldsOf(tokens)).toEqual(TOKENS)
    expect(fieldsOf(properties(tokens, "tokens").items as Schema)).toEqual(TOKEN)
  })

  test("the production bodies fit the schema and show every nullable field both ways", () => {
    expect(unmet(reference.series.schema as Schema, [runnerHoursWeek, runnerHoursNone], "series")).toEqual({
      problems: [],
      unseen: [],
    })
    expect(
      unmet(
        reference.tokens.schema as Schema,
        [runnerHourTokensBest, runnerHourTokensTurn, runnerHourTokensLast],
        "tokens",
      ),
    ).toEqual({ problems: [], unseen: [] })
  })

  test("the SDK's limits are the reference's, and a Candle key's page is the customer cap", () => {
    const { series, tokens } = reference
    expect([HACC_RUNNER_HOURS_WEEKS_MAX, HACC_RUNNER_HOURS_WEEKS_DEFAULT]).toEqual([
      series.params.weeks.maximum,
      series.params.weeks.default,
    ])
    expect(tokens.params.hours.description).toContain(`up to ${HACC_RUNNER_HOURS_MAX}.`)
    expect(HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX).toBe(HACC_CUSTOMER_ROWS_MAX)
    expect(HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX).toBeLessThanOrEqual(tokens.params.limit.maximum)
  })

  test("each read sends every reference parameter, the hours joined with commas, and none by default", async () => {
    const names = (url: URL) => [...url.searchParams.keys()].sort()
    const series = await sent((h) => h.market.runnerHours({ weeks: 12 }))
    expect([series.pathname, names(series)]).toEqual([
      "/v1/market/runner-hours",
      Object.keys(reference.series.params).sort(),
    ])
    const tokens = await sent((h) => h.market.runnerHourTokens({ hours: HOURS, limit: 200, offset: 300 }))
    expect([tokens.pathname, names(tokens), tokens.searchParams.get("hours")]).toEqual([
      "/v1/market/runner-hours/tokens",
      Object.keys(reference.tokens.params).sort(),
      HOURS.join(","),
    ])
    const bare = await sent((h) => h.market.runnerHours())
    const one = await sent((h) => h.market.runnerHourTokens({ hours: [HOURS[0] as string] }))
    expect([bare.search, one.search]).toEqual(["", `?hours=${encodeURIComponent(HOURS[0] as string)}`])
  })

  test("Candle Data, not the SDK, refuses a bad parameter, and its error text is the error's message", async () => {
    const asked: string[] = []
    const { market } = createHaccClient({
      apiKey: "cndl_live_runner_hours_fixture",
      fetch: (async (input: string | URL | Request) => {
        asked.push(new URL(String(input instanceof Request ? input.url : input)).search)
        return Response.json({ error: "each hour is a UTC hour start such as 2026-12-17T20:00:00Z" }, { status: 400 })
      }) as unknown as typeof fetch,
    })
    for (const call of [
      () => market.runnerHours({ weeks: HACC_RUNNER_HOURS_WEEKS_MAX + 1 }),
      () => market.runnerHourTokens({ hours: ["2026-12-02T22:30:00Z"], limit: 501 }),
    ]) {
      const refused = await call().catch((err: unknown) => err)
      expect([refused instanceof HaccApiError, (refused as HaccApiError).status, (refused as Error).message]).toEqual([
        true,
        400,
        "each hour is a UTC hour start such as 2026-12-17T20:00:00Z",
      ])
    }
    expect(asked).toEqual(["?weeks=13", "?hours=2026-12-02T22%3A30%3A00Z&limit=501"])
  })
})
