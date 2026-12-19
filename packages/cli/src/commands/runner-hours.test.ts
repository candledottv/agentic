/**
 * `candle runners hours`: the baseline is the same local hour on prior days, every rate pools only the
 * hours Candle Data published (a missing hour is uncovered, never zero), the tokens come in Candle
 * Data's order with the next page named, and `--json` is Candle Data's body. The token bodies are the
 * SDK's production fixtures, held to Candle Data's schemas by its drift test.
 */
import { describe, expect, test } from "bun:test"
import type { HaccRunnerHour, HaccRunnerHours } from "../../../sdk/src/hacc"
import {
  runnerHoursNone,
  runnerHoursWeek,
  runnerHourTokensBest,
  runnerHourTokensLast,
} from "../../../sdk/src/hacc-runner-hours.fixture"
import { run } from "../index"
import { createCapture, createTestDeps } from "../test-support"

const HOUR = 3_600_000
const LATEST = Date.parse("2026-11-10T20:00:00Z")
const WEEKS = 5
/** A noon PDT, ten days before LATEST and on the far side of the November clock change. */
const DROPPED_NOON = Date.parse("2026-10-31T19:00:00Z")
const ptHour = (ms: number) =>
  Number(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/Los_Angeles", hour: "numeric", hourCycle: "h23" }).format(ms),
  ) % 24

/**
 * Five weeks of hours to LATEST (Nov 10, noon PST): 100 eligible an hour, 5 held 2x, 20 at noon PT.
 * Every 3 am PT and one noon PT are absent, as hours the tape did not cover.
 */
function fiveWeeks(): HaccRunnerHours {
  const hours: HaccRunnerHour[] = []
  for (let ms = LATEST - (WEEKS * 168 - 1) * HOUR; ms <= LATEST; ms += HOUR) {
    if (ptHour(ms) === 3 || ms === DROPPED_NOON) continue
    const noon = ptHour(ms) === 12
    hours.push({
      hour: new Date(ms).toISOString().replace(".000Z", "Z"),
      eligible: 100,
      held_2x: noon ? 20 : 5,
      held_5x: 1,
      held_10x: noon ? 2 : 0,
    })
  }
  return { definition: runnerHoursWeek.definition, settled_through: new Date(LATEST + 3 * HOUR).toISOString(), hours }
}

async function runners(argv: string[], answer: (path: string) => unknown = () => ({})) {
  const stdout = createCapture()
  const stderr = createCapture()
  const sent: string[] = []
  const deps = createTestDeps({
    stdout,
    stderr,
    columns: { stdout: 200 },
    env: { CANDLE_API_KEY: "cndl_live_runner_hours_cli_fixture" },
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      sent.push(decodeURIComponent(`${url.pathname}${url.search}`))
      return Response.json(answer(url.pathname))
    }) as unknown as typeof fetch,
  })
  const code = await run(["runners", "hours", ...argv], deps)
  return { code, sent, out: stdout.text, err: stderr.text }
}

const SERIES = "/v1/market/runner-hours"
const TOKENS = "/v1/market/runner-hours/tokens"
const NEWEST = "2026-12-02T22:00:00Z"
const bodies = (path: string) => (path === SERIES ? runnerHoursWeek : runnerHourTokensBest)

describe("candle runners hours", () => {
  test("each read sends its flags once, latest is the newest published hour, and --json prints the body", async () => {
    for (const [argv, sent, body] of [
      [[], [SERIES], runnerHoursWeek],
      [["--weeks", "12", "--tz", "utc"], [`${SERIES}?weeks=12`], runnerHoursWeek],
      [
        [NEWEST, "2026-12-02T21:00:00Z", "--limit", "200", "--offset", "300"],
        [`${TOKENS}?hours=${NEWEST},2026-12-02T21:00:00Z&limit=200&offset=300`],
        runnerHourTokensBest,
      ],
      [["latest", "--limit", "4"], [`${SERIES}?weeks=1`, `${TOKENS}?hours=${NEWEST}&limit=4`], runnerHourTokensBest],
    ] as const) {
      const got = await runners([...argv, "--json"], bodies)
      expect([got.code, got.sent, got.out]).toEqual([0, [...sent], `${JSON.stringify(body)}\n`])
    }
  })

  test("the latest hour is held to the same local hour on prior days, pooled over the hours covered", async () => {
    const series = fiveWeeks()
    const pt = await runners(["--weeks", String(WEEKS)], () => series)
    expect(pt.code).toBe(0)
    expect(pt.out.split("\n")[0]).toBe(
      "Nov 10, noon to 1 pm PT, settled through 3 pm. 20 of 100 held 2x (20.00%). " +
        "Same hour, prior 28 days: 20.0 runners, 20.00% (27 of 28 days covered). Prior 7 days: 5.65% (161 of 168 hours).",
    )
    const utc = await runners(["--weeks", String(WEEKS), "--tz", "utc"], () => series)
    expect(utc.out.split("\n")[0]).toBe(
      "Nov 10, 20:00 to 21:00 UTC, settled through 23:00. 20 of 100 held 2x (20.00%). " +
        "Same hour, prior 28 days: 9.8 runners, 9.82%. Prior 7 days: 5.65% (161 of 168 hours).",
    )
  })

  test("a window shorter than the baseline names the days it holds, not days Candle Data missed", async () => {
    const full = fiveWeeks()
    const week = { ...full, hours: full.hours.filter((h) => Date.parse(h.hour) > LATEST - 168 * HOUR) }
    const got = await runners(["--weeks", "1"], () => week)
    expect(got.out.split("\n")[0]).toBe(
      "Nov 10, noon to 1 pm PT, settled through 3 pm. 20 of 100 held 2x (20.00%). " +
        "Same hour, prior 6 days: 20.0 runners, 20.00%. Prior 167 hours: 5.56% (160 of 167 hours).",
    )
  })

  test("the hour-of-day table shows an hour never covered as uncovered, not as zero", async () => {
    const series = fiveWeeks()
    const got = await runners(["--weeks", String(WEEKS)], () => series)
    const row = (hour: string) =>
      got.out
        .split("\n")
        .find((line) => line.trim().startsWith(hour))
        ?.trim()
        .split(/\s{2,}/)
    expect(row("03:00")).toEqual(["03:00", "0 of 35", "-", "-", "-", "-"])
    expect(row("12:00")).toEqual(["12:00", "34 of 35", "100.0", "20.0", "2.00", "20.00%"])
    expect(row("13:00")).toEqual(["13:00", "34 of 34", "100.0", "5.0", "0.00", "5.00%"])
    expect(got.out).toContain(`${(series.hours.length).toLocaleString("en-US")} of 840 hours covered`)
    expect(got.out.trim().split("\n").at(-1)).toBe("Price paths before costs, not fills.")
  })

  test("with nothing published it says so", async () => {
    const got = await runners([], () => runnerHoursNone)
    expect([got.code, got.out.split("\n")[0]]).toEqual([0, "Candle Data has published no runner hour yet."])
    const latest = await runners(["latest"], () => runnerHoursNone)
    expect([latest.code, latest.sent, latest.err]).toEqual([
      1,
      [`${SERIES}?weeks=1`],
      expect.stringContaining("Candle Data has published no runner hour yet, so latest names none."),
    ])
  })

  test("tokens come in Candle Data's order with the counts first, and a page that has a next names it", async () => {
    const best = await runners([NEWEST, "--limit", "4"], () => runnerHourTokensBest)
    const lines = best.out.split("\n")
    expect(lines.slice(0, 2)).toEqual([
      "Tokens that qualified in 2026-12-02 22:00 UTC.",
      "36 of 577 held 2x, 15 held 5x, 4 held 10x.",
    ])
    const mints = runnerHourTokensBest.tokens.map((t) => t.mint)
    const order = mints.map((mint) => lines.findIndex((line) => line.trim().startsWith(mint)))
    expect(order).toEqual([...order].sort((a, b) => a - b))
    const [first] = runnerHourTokensBest.tokens
    if (!first) throw new Error("the fixture has no token")
    const top = lines[order[0] as number]?.trim().split(/\s{2,}/)
    expect(top?.slice(0, 7)).toEqual([
      first.mint,
      "2026-12-02 22:02",
      first.venue,
      (first.ref_price_sol * 1e9).toFixed(1),
      `${first.best_multiple?.toFixed(2)}x`,
      `${first.minutes_to_2x} min`,
      `${first.worst_multiple?.toFixed(2)}x`,
    ])
    expect(best.out).toContain(`Next page: candle runners hours ${NEWEST} --offset 4 --limit 4\n`)

    const last = await runners([NEWEST, "--offset", "500"], () => runnerHourTokensLast)
    expect(last.out).not.toContain("Next page")
    const unfinished = runnerHourTokensLast.tokens.find((t) => t.last_trade_at === null)
    const row = last.out
      .split("\n")
      .find((line) => line.trim().startsWith(unfinished?.mint ?? "?"))
      ?.trim()
      .split(/\s{2,}/)
    expect(row?.slice(4)).toEqual(["-", "-", "-", "-", "-"])
  })

  test("page flags without an hour, and series flags with one, are usage errors before any request", async () => {
    for (const argv of [
      ["--limit", "5"],
      ["--offset", "1"],
      ["latest", "--weeks", "2"],
      ["latest", "--tz", "utc"],
      ["--tz", "mars"],
    ]) {
      const got = await runners(argv)
      expect([argv, got.code, got.sent]).toEqual([argv, 2, []])
    }
  })
})
