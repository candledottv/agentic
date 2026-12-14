/**
 * `candle flow`: what hacc says about a census that a person must not miss is on the screen, and
 * `--json` is hacc's body. The bodies are the SDK's, held to hacc's schemas by its drift test.
 */
import { describe, expect, test } from "bun:test"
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
} from "../../../sdk/src/hacc-flow.fixture"
import { run } from "../index"
import { createCapture, createTestDeps } from "../test-support"

const MINT = flowTokenEarly.mint

async function flow(argv: string[], body: unknown = {}, status = 200, columns = 200) {
  const stdout = createCapture()
  const stderr = createCapture()
  const sent: string[] = []
  const deps = createTestDeps({
    stdout,
    stderr,
    columns: { stdout: columns },
    env: { CANDLE_API_KEY: "cndl_live_flow_cli_fixture" },
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      sent.push(`${url.pathname}${url.search}`)
      return Response.json(body, { status })
    }) as unknown as typeof fetch,
  })
  const code = await run(["flow", ...argv], deps)
  return { code, sent, out: stdout.text, text: stdout.text.replace(/\s+/g, " "), err: stderr.text }
}

describe("candle flow", () => {
  test("each read sends its flags once and --json prints hacc's body unchanged", async () => {
    for (const [argv, body, route] of [
      [["top"], flowCensusDay, "/v1/flow/census"],
      [
        ["top", "--period", "hour", "--start", "2026-12-11T16", "--limit", "1000"],
        flowCensusDay,
        "/v1/flow/census?period=hour&start=2026-12-11T16&limit=1000",
      ],
      [["token", MINT], flowTokenEarly, `/v1/flow/token/${MINT}`],
      [
        ["token", MINT, "--from", "2026-12-10", "--to", "2026-12-11"],
        flowTokenPegged,
        `/v1/flow/token/${MINT}?from=2026-12-10&to=2026-12-11`,
      ],
      [["recall"], flowRecallWeek, "/v1/flow/recall"],
      [["recall", "--from", "2026-12-05"], flowRecallEmpty, "/v1/flow/recall?from=2026-12-05"],
    ] as const) {
      const got = await flow([...argv, "--json"], body)
      expect([argv, got.code, got.sent, got.out]).toEqual([argv, 0, [route], `${JSON.stringify(body)}\n`])
    }
  })

  test("top ranks by broad SOL, and says what it left out and which numbers are floors or unknown", async () => {
    const day = await flow(["top"], flowCensusDay)
    expect(day.code).toBe(0)
    for (const part of [
      "the top 2 of 4,321 Solana tokens",
      "by broad SOL.",
      "80.00 of the 109 SOL those 2 accumulated",
      "one wallet a token supplied 40.2%",
      "62.5% of broad SOL came in after Candle Data's first live signal",
      "12 pegged",
      "1 of its hours, which the source never published",
      "Buyers (at least)",
      "Buyers is a floor",
    ])
      expect([part, day.text.includes(part)]).toEqual([part, true])
    expect(day.text).not.toContain("Provisional")
    const header = day.out.split("\n").find((line) => line.includes("Rank"))
    expect(
      header
        ?.trim()
        .split(/\s{2,}/)
        .slice(0, 7),
    ).toEqual(["Rank", "Token", "Mint", "Broad", "Top wallet", "After signal", "Accumulated"])
    const unknown = day.out.split("\n").find((line) => line.includes("FLowNever"))
    expect([unknown?.includes("unknown"), unknown?.includes("never flagged")]).toEqual([true, true])

    const hour = await flow(["top", "--period", "hour"], {
      ...flowCensusDay,
      period: "hour",
      period_start: "2026-12-11T16:00:00.000Z",
      period_end: "2026-12-11T17:00:00.000Z",
      missing_hours: 0,
    })
    for (const part of ["at least", "floor", "Missing"]) expect([part, hour.text.includes(part)]).toEqual([part, false])
    const week = await flow(["top", "--period", "week"], {
      ...flowCensusDay,
      period: "week",
      period_start: "2026-12-05T00:00:00.000Z",
    })
    expect(week.text).toContain("the seven UTC days 2026-12-05 to 2026-12-11")
  })

  test("a provisional read says so first, and never shows an accumulated figure as broad SOL or SOL recall", async () => {
    const top = await flow(["top"], flowCensusProvisional)
    const token = await flow(["token", MINT], flowTokenProvisional)
    const recall = await flow(["recall"], flowRecallProvisional)
    for (const got of [top, token, recall]) {
      const flag = got.text.indexOf("Provisional yes: broad SOL is not known yet")
      expect([flag > 0, flag < got.text.indexOf("Accumulated")]).toEqual([true, true])
      expect(got.text).toContain("! Provisional:")
    }
    for (const part of ["by accumulated SOL.", "3 unpriced", "49.5% of all accumulated SOL, top wallets included,"])
      expect([part, top.text.includes(part)]).toEqual([part, true])
    const header = top.out.split("\n").find((line) => line.includes("Rank"))
    expect([header?.includes("Broad"), header?.includes("Top wallet")]).toEqual([false, false])
    expect(token.text).toContain("Broad not known yet")
    expect(recall.text).toContain("2026-12-11: not known yet.")
    for (const day of ["2026-12-10 (provisional)", "over 30 days"]) {
      const row = recall.out.split("\n").find((line) => line.includes(day))
      expect([day, row?.replace(day, "").trim().split(/\s+/)]).toEqual([
        day,
        ["2", "1", "-", "-", "-", "-", "109", "49.5%", "-"],
      ])
    }
  })

  test("a provisional range never calls a token's broad SOL unknown when hacc sent it", async () => {
    const { text } = await flow(["token", MINT], flowTokenProvisionalBroad)
    for (const part of ["Provisional yes: these numbers will be written again", "Broad 74.00 SOL", "! Provisional:"])
      expect([part, text.includes(part)]).toEqual([part, true])
    for (const part of ["not known yet", "after the first signal"])
      expect([part, text.includes(part)]).toEqual([part, false])
  })

  test("a narrow terminal keeps the mint, the rank and the broad SOL with the top wallet beside it", async () => {
    const { out } = await flow(["top"], flowCensusDay, 200, 80)
    const row = out.split("\n").find((line) => line.includes(MINT))
    expect(row?.trim().split(/\s+/)).toEqual(["1", "EARLY", MINT, "74.00", "10.00"])
  })

  test("token says why a mint is left out and that its age is unknown", async () => {
    const pegged = await flow(["token", flowTokenPegged.mint], flowTokenPegged)
    for (const part of ["age unknown", "never flagged", "leaves this token out: a stablecoin", "No hour in that range"])
      expect([part, pegged.text.includes(part)]).toEqual([part, true])
    const early = await flow(["token", MINT], flowTokenEarly)
    for (const part of [
      "a low-start runner",
      "74.00 SOL, 50.00 of it after the first signal",
      "10.00 SOL, the largest net buy of any one wallet",
      "84.00 SOL, 54.00 of it after the first signal",
      "2 with a row",
    ])
      expect([part, early.text.includes(part)]).toEqual([part, true])
    expect(early.text).not.toContain("No place in the census")
  })

  test("a token with no census place says which reason it is, and never blames one wallet for SOL that left", async () => {
    const totals = (body: typeof flowTokenEarly, over: object) => ({
      ...body,
      census: [],
      totals: body.totals && { ...body.totals, ...over },
    })
    const reasons = {
      "it kept less than 0.01 SOL over these days": [
        flowTokenKeptNothing,
        totals(flowTokenKeptNothing, { accumulated_sol: 0.0099, broad_sol: 0.0004 }),
        totals(flowTokenProvisional, { accumulated_sol: 0.0099 }),
      ],
      "one wallet's net buys cover all the SOL it kept": [
        flowTokenOneWallet,
        totals(flowTokenOneWallet, { broad_sol: 0.0004 }),
        totals(flowTokenOneWallet, { accumulated_sol: 0.01, broad_sol: 0.0099 }),
      ],
      "it ranked below the top 100 of every hour": [
        { ...flowTokenEarly, census: [] },
        totals(flowTokenEarly, { broad_sol: 0.01 }),
        { ...flowTokenProvisional, census: [] },
        { ...flowTokenProvisionalBroad, census: [] },
      ],
    }
    for (const [reason, bodies] of Object.entries(reasons))
      for (const body of bodies) {
        const { text } = await flow(["token", MINT], body)
        expect(Object.keys(reasons).filter((r) => text.includes(r))).toEqual([reason])
        expect(text.includes("left it out as unpriced")).toBe(body.provisional && reason.startsWith("it ranked"))
      }
    for (const body of [flowTokenPegged, { ...flowTokenKeptNothing, excluded: "stable" }])
      expect((await flow(["token", MINT], body)).text).not.toContain("No place in the census")
  })

  test("recall names itself SOL recall, and neither recall's help can be read as the other", async () => {
    const { text } = await flow(["recall"], flowRecallWeek)
    for (const part of [
      "SOL recall, UTC days 2026-12-05 to 2026-12-11: 62.5%",
      "not `candle runners recall`",
      "After signal, all",
      "(2 h missing)",
    ])
      expect([part, text.includes(part)]).toEqual([part, true])
    expect((await flow(["recall"], flowRecallEmpty)).text).toContain("2026-12-11: nothing accumulated.")

    for (const [topic, parts] of [
      ["flow", ["SOL recall", "not candle runners recall, which is launch-count recall"]],
      ["runners", ["Launch-count recall", "candle flow recall measures SOL"]],
    ] as const) {
      const stdout = createCapture()
      const unused = (async () => Response.error()) as unknown as typeof fetch
      expect(
        await run(["help", topic, "--more"], createTestDeps({ stdout, stderr: createCapture(), fetch: unused })),
      ).toBe(0)
      const help = stdout.text.replace(/\s+/g, " ")
      for (const part of parts) expect([topic, part, help.includes(part)]).toEqual([topic, part, true])
    }
  })

  test("a malformed read is a usage error before any request, and hacc's refusal is exit 1", async () => {
    for (const argv of [
      ["top", "extra"],
      ["top", "--period", "month"],
      ["top", "--limit", "0"],
      ["top", "--limit", "1001"],
      ["token"],
      ["token", MINT, MINT],
      ["token", MINT, "--start", "2026-12-11"],
      ["recall", "2026-12-11"],
    ]) {
      const got = await flow(argv)
      expect([argv, got.code, got.sent]).toEqual([argv, 2, []])
    }
    for (const argv of [
      ["top", "--period", "hour", "--start", "2026-12-11"],
      ["top", "--start", "2026-12-11T16"],
      ["token", "notamint"],
      ["token", MINT, "--from", "2026-10-01", "--to", "2026-12-11"],
      ["recall", "--from", "2026-12-12", "--to", "2026-12-11"],
    ]) {
      const got = await flow(argv)
      expect([argv, got.code === 0, got.sent, got.err.length > 0]).toEqual([argv, false, [], true])
    }
    const free = await flow(["recall"], { error: "the SOL census needs Pro or Max" }, 403)
    expect([free.code, free.err.includes("the SOL census needs Pro or Max")]).toEqual([1, true])
  })
})
