/**
 * The SDK's signal flags, `context` shape and list and stream parameters equal hacc's generated
 * reference, copied verbatim into `__fixtures__/hacc-signal-reference.json` (its `source` names the
 * wallet-track commit). When hacc adds a flag or a parameter, refresh the fixture from wallet-track's
 * docs/openapi.yaml and docs/api-reference.md and this test names what the SDK is missing.
 */
import { describe, expect, test } from "bun:test"
import reference from "./__fixtures__/hacc-signal-reference.json"
import {
  createHaccClient,
  HACC_SIGNAL_BORN_SOURCES,
  HACC_SIGNAL_CONTEXT_VALUES,
  HACC_SIGNAL_FLAGS,
  HACC_SIGNALS_LIST_PARAMS,
  HACC_SIGNALS_STREAM_FILTERS,
  type HaccSignalContext,
  haccSignalFlagNotClear,
} from "./hacc"

/** Parameters hacc takes that a Candle key has no use for: desk-scope shadow rows and internal ids. */
const LIST_NOT_OFFERED = ["include", "rule_id", "wallet_id"]
const STREAM_NOT_OFFERED = ["include"]

const CONTEXT_KEYS = [
  "mcap_usd",
  "liquidity_usd",
  "born_at",
  "born_source",
  "age_minutes",
  "flags",
  "unknown",
  "wallet",
] as const satisfies readonly (keyof HaccSignalContext)[]
type Uncovered = Exclude<keyof HaccSignalContext, (typeof CONTEXT_KEYS)[number]>
const everyContextKeyListed: [Uncovered] extends [never] ? true : false = true

const sorted = (values: readonly string[]) => [...values].sort()
const names = (values: readonly string[]): string[] => [...values]

describe("hacc signal reference", () => {
  test("the flags, unknown names and born sources are the reference's", () => {
    expect(names(HACC_SIGNAL_FLAGS)).toEqual(reference.context.flags)
    expect(names(HACC_SIGNAL_FLAGS)).toEqual(reference.list.exclude_flags)
    expect(names([...HACC_SIGNAL_CONTEXT_VALUES, ...HACC_SIGNAL_FLAGS])).toEqual(reference.context.unknown)
    expect(names(HACC_SIGNAL_BORN_SOURCES)).toEqual(reference.context.born_source)
  })

  test("HaccSignalContext has exactly the reference's required keys", () => {
    expect(everyContextKeyListed).toBe(true)
    expect(sorted(CONTEXT_KEYS)).toEqual(sorted(reference.context.required))
  })

  test("the list and the stream send every reference parameter a Candle key can use, and no other", () => {
    expect(sorted(HACC_SIGNALS_LIST_PARAMS)).toEqual(
      sorted(reference.list.params.filter((p) => !LIST_NOT_OFFERED.includes(p))),
    )
    expect(sorted(HACC_SIGNALS_STREAM_FILTERS)).toEqual(
      sorted(reference.stream.params.filter((p) => !STREAM_NOT_OFFERED.includes(p))),
    )
  })

  test("every reference flag reaches exclude_flags on the list and the stream; any other name is refused first", async () => {
    const urls: URL[] = []
    const hacc = createHaccClient({
      apiKey: "cndl_live_reference_fixture",
      fetch: (async (input: string | URL | Request) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        urls.push(url)
        if (url.pathname === "/v1/signals/events")
          return new Response(new ReadableStream({ start: (c) => c.close() }), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          })
        return new Response(JSON.stringify({ signals: [] }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    await hacc.signals.list({ exclude_flags: HACC_SIGNAL_FLAGS, slice: 7, min_mcap_usd: 1 })
    for await (const _ of hacc.signals.stream({
      exclude_flags: HACC_SIGNAL_FLAGS,
      min_mcap_usd: 50_000,
      max_mcap_usd: 2_000_000,
      min_age_minutes: 0,
      max_age_minutes: 60,
    })) {
    }
    const [list, stream] = urls
    expect(list?.searchParams.get("exclude_flags")).toBe(reference.list.exclude_flags.join(","))
    expect(list?.searchParams.get("slice")).toBe("7")
    expect(stream?.searchParams.get("exclude_flags")).toBe(reference.list.exclude_flags.join(","))
    expect(
      Object.fromEntries(
        ["min_mcap_usd", "max_mcap_usd", "min_age_minutes", "max_age_minutes"].map((n) => [
          n,
          stream?.searchParams.get(n),
        ]),
      ),
    ).toEqual({
      min_mcap_usd: "50000",
      max_mcap_usd: "2000000",
      min_age_minutes: "0",
      max_age_minutes: "60",
    })
    const before = urls.length
    expect(() => hacc.signals.list({ exclude_flags: "rug" as never })).toThrow("exclude_flags must be one or more of")
    expect(() => hacc.signals.stream({ max_mcap_usd: 0 })).toThrow("max_mcap_usd")
    expect(() => hacc.signals.list({ slice: 0 })).toThrow("slice")
    expect(urls).toHaveLength(before)
  })

  test("the strict recipe: a flag is clear only when the context shows it checked and false", () => {
    const context: HaccSignalContext = {
      mcap_usd: null,
      liquidity_usd: null,
      born_at: null,
      born_source: null,
      age_minutes: null,
      flags: ["dev_dumped"],
      unknown: ["sell_refused", "mcap_usd"],
      wallet: { rank: null, eligible: null, early_wins: null },
    }
    expect(haccSignalFlagNotClear({ context }, "dev_dumped")).toBe(true)
    expect(haccSignalFlagNotClear({ context }, "sell_refused")).toBe(true)
    expect(haccSignalFlagNotClear({ context }, "serial_farm")).toBe(false)
    expect(haccSignalFlagNotClear({}, "serial_farm")).toBe(true)
  })
})
