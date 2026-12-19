/**
 * The SDK's `/v1/flow/*` types, parameters and limits equal hacc's own schemas, kept in
 * `__fixtures__/hacc-flow-reference.json` (its `source` names the wallet-track commit). The bodies in
 * `hacc-flow.fixture.ts` are typed by the SDK, so a field the type lacks or adds does not compile
 * there or fails its schema here, and a field hacc may send as null must be null in one of them.
 */
import { describe, expect, test } from "bun:test"
import reference from "./__fixtures__/hacc-flow-reference.json"
import {
  createHaccClient,
  HACC_FLOW_AGES,
  HACC_FLOW_CHAINS,
  HACC_FLOW_LIMIT_MAX,
  HACC_FLOW_PEGGED_REASONS,
  HACC_FLOW_PERIODS,
  type HaccClient,
} from "./hacc"
import {
  flowCensusDay,
  flowCensusProvisional,
  flowRecallEmpty,
  flowRecallProvisional,
  flowRecallWeek,
  flowTokenEarly,
  flowTokenKeptNothing,
  flowTokenOneWallet,
  flowTokenPegged,
  flowTokenProvisional,
  flowTokenProvisionalBroad,
} from "./hacc-flow.fixture"
import { type Schema, unmet } from "./hacc-schema.test-support"

async function sent(call: (hacc: HaccClient) => Promise<unknown>): Promise<URL> {
  let url: URL | undefined
  const hacc = createHaccClient({
    apiKey: "cndl_live_flow_fixture",
    fetch: (async (input: string | URL | Request) => {
      url = new URL(String(input instanceof Request ? input.url : input))
      return Response.json({})
    }) as unknown as typeof fetch,
  })
  await call(hacc)
  if (!url) throw new Error("no request")
  return url
}

const MINT = flowTokenEarly.mint

describe("hacc flow reference", () => {
  for (const [name, bodies] of [
    ["census", [flowCensusDay, flowCensusProvisional]],
    [
      "token",
      [
        flowTokenEarly,
        flowTokenOneWallet,
        flowTokenKeptNothing,
        flowTokenProvisional,
        flowTokenProvisionalBroad,
        flowTokenPegged,
      ],
    ],
    ["recall", [flowRecallWeek, flowRecallProvisional, flowRecallEmpty]],
  ] as const) {
    test(`${name}: the typed bodies fit hacc's schema and show every nullable field both ways`, () => {
      expect(unmet(reference[name].schema as Schema, bodies, name)).toEqual({ problems: [], unseen: [] })
    })
  }

  test("the SDK's periods, chains, ages, reasons and row limit are the reference's", () => {
    const { census, token, recall } = reference
    expect([...HACC_FLOW_PERIODS] as string[]).toEqual(census.params.period.enum)
    for (const { params } of [census, token, recall])
      expect([...HACC_FLOW_CHAINS] as string[]).toEqual(params.chain.enum)
    expect(HACC_FLOW_LIMIT_MAX).toBe(census.params.limit.maximum as 1_000)
    expect([...HACC_FLOW_AGES] as string[]).toEqual(recall.schema.properties.by_age.items.properties.age.enum)
    expect([...HACC_FLOW_PEGGED_REASONS] as string[]).toEqual(
      (token.schema.properties.excluded as Schema).anyOf?.find((s) => s.enum)?.enum as string[],
    )
  })

  test("each read sends every reference parameter, and none by default", async () => {
    const names = (url: URL) => [...url.searchParams.keys()].sort()
    const census = await sent((h) =>
      h.flow.census({ period: "hour", start: "2026-12-11T16", limit: 1_000, chain: "solana" }),
    )
    expect([census.pathname, names(census)]).toEqual(["/v1/flow/census", Object.keys(reference.census.params).sort()])
    expect(census.searchParams.get("start")).toBe("2026-12-11T16")
    const range = { from: "2026-11-08", to: "2026-12-11", chain: "solana" } as const
    const token = await sent((h) => h.flow.token(MINT, range))
    expect([token.pathname, names(token)]).toEqual([
      `/v1/flow/token/${MINT}`,
      Object.keys(reference.token.params)
        .filter((p) => p !== "mint")
        .sort(),
    ])
    const recall = await sent((h) => h.flow.recall(range))
    expect([recall.pathname, names(recall)]).toEqual(["/v1/flow/recall", Object.keys(reference.recall.params).sort()])
    for (const bare of [
      await sent((h) => h.flow.census()),
      await sent((h) => h.flow.token(MINT)),
      await sent((h) => h.flow.recall()),
    ])
      expect([bare.pathname, bare.search]).toEqual([bare.pathname, ""])
  })

  test("what hacc answers 400 is refused before any request", async () => {
    let requests = 0
    const { flow } = createHaccClient({
      apiKey: "cndl_live_flow_fixture",
      fetch: (async () => {
        requests++
        return Response.json({})
      }) as unknown as typeof fetch,
    })
    for (const [code, call] of [
      ["INVALID_PERIOD", () => flow.census({ period: "month" as never })],
      ["INVALID_HOUR", () => flow.census({ period: "hour", start: "2026-12-11" })],
      ["INVALID_HOUR", () => flow.census({ period: "hour", start: "2026-12-11T24" })],
      ["INVALID_DAY", () => flow.census({ start: "2026-12-11T01" })],
      ["INVALID_DAY", () => flow.census({ period: "week", start: "2026-13-01" })],
      ["INVALID_LIMIT", () => flow.census({ limit: 1_001 })],
      ["INVALID_LIMIT", () => flow.census({ limit: 0 })],
      ["INVALID_CHAIN", () => flow.census({ chain: "hood" as never })],
      ["INVALID_ADDRESS", () => flow.token("notamint")],
      ["INVALID_WINDOW", () => flow.token(MINT, { from: "2026-11-01", to: "2026-12-11" })],
      ["INVALID_WINDOW", () => flow.recall({ from: "2026-12-12", to: "2026-12-11" })],
      ["INVALID_WINDOW", () => flow.recall({ from: "2026-01-01", to: "2026-12-11" })],
      ["INVALID_DAY", () => flow.recall({ from: "12-11" })],
    ] as const) {
      let refused: unknown
      try {
        await call()
      } catch (err) {
        refused = (err as { code?: string }).code
      }
      expect([code, refused]).toEqual([code, code])
    }
    expect(requests).toBe(0)
  })
})
