import { describe, expect, test } from "bun:test"
import {
  HACC_SCORECARD_ENGINE4_MEASURES,
  isHaccRiskRole,
  isHaccScorecardMeasure,
  isHaccScorecardStatus,
  isHaccScorecardVeto,
} from "../../../sdk/src/hacc"
import { MEASURE } from "../../../sdk/src/signal-records"
import recorded from "../__fixtures__/hacc-scorecard-engine4.json"
import type { CommandContext } from "../deps"
import { createCapture, createFakeStore, createRoutedFetch, createTestDeps, jsonResponse } from "../test-support"
import { signalsCatalog, signalsScorecard } from "./signals"

/*
 * hacc's scorecard engine 4 against bodies recorded from production: on 2026-12-11 (round 2971,
 * engine 4, measures not yet tested), and `registered` on 2026-12-12 (run 32, hit and veto cells
 * counted in their own family, trail still untested), its cells picked from that run's answers. `ruled`
 * and `retired` are engine 5's, recorded from hacc's own route over its seeded test database (rounds
 * 2972 and 2973, no such round being on production yet). A body that names a measure, status, veto or
 * role the CLI would refuse fails here; so does an engine 4 cell printed without its untested label, a
 * hit cell printed under a Lift header, or a cell scored per rule printed without its rule.
 */
type Body = Record<string, unknown> & { cells?: Array<Record<string, unknown>>; run?: Record<string, unknown> | null }
const bodies = recorded as unknown as {
  hit: Body
  veto: Body
  trail: Body
  registered: Body
  ruled: Body
  retired: Body
  ring: Body
  catalog: Body
}
const scorecards = [bodies.hit, bodies.veto, bodies.trail, bodies.registered, bodies.ruled, bodies.retired]

function run(route: string, body: unknown, json = false) {
  const network = createRoutedFetch({ [route]: () => jsonResponse(200, body) })
  const stdout = createCapture()
  const stderr = createCapture()
  const deps = createTestDeps({
    fetch: network.fetch,
    stdout,
    stderr,
    store: createFakeStore({ api_key: "cndl_live_engine4_fixture" }),
  })
  const ctx: CommandContext = { deps, json, apiUrl: "https://candle.example", verifyAccount: true }
  return { ctx, stdout, ...network }
}

const cube = async (body: unknown, json = false, args: string[] = []) => {
  const t = run("/v1/signals/scorecard", body, json)
  expect(await signalsScorecard(args, t.ctx)).toBe(0)
  return t.stdout.text
}

/** Each printed table as its header line and the indented row lines under it. */
function tables(text: string): Array<{ header: string; rows: string[] }> {
  const found: Array<{ header: string; rows: string[] }> = []
  let open: { header: string; rows: string[] } | null = null
  for (const line of text.split("\n")) {
    if (/^\s+Pattern\s{2,}/.test(line)) {
      open = { header: line, rows: [] }
      found.push(open)
    } else if (open && /^\s{2}\S/.test(line)) open.rows.push(line)
    else open = null
  }
  return found
}

describe("hacc scorecard engine 4, recorded from production", () => {
  test("every measure, status, veto and role the recorded bodies name is one the CLI accepts", () => {
    for (const body of scorecards) {
      expect((body.cells ?? []).length).toBeGreaterThan(0)
      for (const cell of body.cells ?? []) {
        expect([cell.measure, isHaccScorecardMeasure(cell.measure)]).toEqual([cell.measure, true])
        expect([cell.status, isHaccScorecardStatus(cell.status)]).toEqual([cell.status, true])
        expect([cell.veto, cell.veto === null || isHaccScorecardVeto(cell.veto)]).toEqual([cell.veto, true])
      }
      for (const measure of Object.keys((body.run?.by_measure as object | null) ?? {}))
        expect([measure, isHaccScorecardMeasure(measure)]).toEqual([measure, true])
    }
    const entries = [bodies.ring, bodies.catalog].flatMap((b) =>
      Array.isArray(b.patterns) ? (b.patterns as Array<Record<string, unknown>>) : [b],
    )
    expect(entries.length).toBeGreaterThan(1)
    for (const entry of entries) {
      expect([entry.pattern, entry.role === null || isHaccRiskRole(entry.role)]).toEqual([entry.pattern, true])
      expect([entry.pattern, entry.kind === "risk" ? entry.role !== null : entry.role === null]).toEqual([
        entry.pattern,
        true,
      ])
      for (const m of entry.proven_by as string[])
        expect([m, isHaccScorecardMeasure(m.split(" by rule ")[0])]).toEqual([m, true])
      expect(Array.isArray(entry.role_cells)).toBe(true)
    }
  })

  test("an engine 4 cell never prints without its untested label, and the label follows hacc's answer", async () => {
    const before = [bodies.hit, bodies.veto, bodies.trail]
    const all: Body = { ...bodies.hit, cells: before.flatMap((b) => b.cells ?? []) }
    const text = await cube(all)
    const labelled = text.match(/untested until round 2972/g) ?? []
    const engine4 = (all.cells ?? []).filter((c) =>
      (HACC_SCORECARD_ENGINE4_MEASURES as readonly unknown[]).includes(c.measure),
    )
    expect(labelled.length).toBeGreaterThan(engine4.length)
    expect(text).not.toMatch(/untested(?! until round \d+)/)
    expect(text.trimEnd().split("\n").at(-1)).toBe(MEASURE)

    const later = await cube({
      ...all,
      method: {
        ...(all.method as object),
        measures: "each a counted trial from round 3001 and shown untested before it",
      },
    })
    expect(later).toContain("untested until round 3001")
    expect(later).not.toContain("untested until round 2972")

    const noText = await cube({ ...all, method: {} })
    expect(noText).toContain(`untested until round ${Number(all.run?.round) + 1}`)

    const tested = await cube({ ...all, run: { ...all.run, measures_tested: true } })
    expect(tested).not.toContain("untested until round")
    expect(tested).toContain("counted trials")
  })

  test("a registered hit or veto cell prints its own status, and a trail cell keeps the label until round 2972", async () => {
    const body = bodies.registered
    const cells = body.cells ?? []
    const printed = await cube(body)
    const rows = tables(printed)
      .filter((t) => t.header.includes("Status"))
      .flatMap((t) => t.rows)
    expect(rows.length).toBe(cells.length)
    const labelled = rows.filter((row) => row.includes("untested until round 2972"))
    expect(labelled.length).toBe(cells.filter((c) => c.measure === "trail").length)
    for (const row of labelled) expect(row).toContain(" trail ")
    const own = (status: string) => rows.filter((row) => !labelled.includes(row) && row.includes(` ${status} `)).length
    for (const status of ["candidate", "unproven", "untested"])
      expect([status, own(status)]).toEqual([
        status,
        cells.filter((c) => c.measure !== "trail" && c.status === status).length,
      ])
    expect(own("candidate") * own("unproven") * own("untested")).toBeGreaterThan(0)

    const text = printed.replace(/\s+/g, " ")
    expect(text).toContain("hit_5x, hit_20x, veto counted trials")
    expect(text).toContain("trail stored and shown, untested until round 2972")
    expect(text).toContain(" trail cells are stored and shown, untested until round 2972")
    expect(text).toContain(
      "Family cube:e4m:r2971 hit_5x, hit_20x, veto: 6174 trials, 308.7 expected false positives, 105 selected",
    )
    expect(text).not.toContain("Confirming")

    const next = await cube({
      ...body,
      run: {
        ...body.run,
        round: 2972,
        measures_tested: true,
        tested_by_measure: { ...(body.run?.tested_by_measure as object), trail: true },
        families: (body.run?.families as unknown[]).slice(0, 1),
        previous_families: [
          { id: "cube:e4:r2971", selected: 409, confirmed: 2 },
          { id: "cube:e4m:r2971", selected: 105, confirmed: 1 },
        ],
      },
    })
    expect(next).not.toContain("until round")
    expect(next.replace(/\s+/g, " ")).toContain("Confirming cube:e4m:r2971 1 of 105 confirmed")
    expect(next).not.toContain("Family cube")
  })

  test("a hit cell never prints under a Lift header; it prints as a share difference beside both shares", async () => {
    const mixed = await cube({ ...bodies.hit, cells: [...(bodies.hit.cells ?? []), ...(bodies.trail.cells ?? [])] })
    const printed = tables(mixed)
    const lift = printed.filter((t) => /\bLift\b/.test(t.header) && !/\bArm\b/.test(t.header))
    expect(lift.length).toBe(1)
    for (const t of lift) for (const row of t.rows) expect(row).not.toMatch(/\bhit_(5|20)x\b/)
    const hits = printed.filter((t) => t.header.includes("Hit share diff"))
    expect(hits.length).toBe(1)
    expect(hits[0]?.header).toContain("Signal share")
    expect(hits[0]?.header).toContain("Baseline share")
    expect(hits[0]?.rows.length).toBe((bodies.hit.cells ?? []).length)
    for (const row of hits[0]?.rows ?? []) expect(row).toMatch(/ pp\b/)

    const hitOnly = await cube(bodies.hit)
    expect(tables(hitOnly).some((t) => /\bLift\b/.test(t.header))).toBe(false)
    expect(hitOnly).toContain("Runners on hit cells, shown, never tested")
    expect(hitOnly).toContain("To peak at 5x")
    expect(hitOnly).not.toContain("After 2x, to 72 h")

    const [first, ...rest] = bodies.hit.cells ?? []
    const discovery = first?.discovery as { runners: Record<string, unknown> }
    const side = { reached_2x: 40, measured: 31, x2: 31, x5: 9, x10: 4, x20: 2, x50: 1, x100: 0 }
    const runners = { ...discovery.runners, after_2x_72h: { signal: side, baseline: { ...side, x5: 6 } } }
    const carried = await cube({ ...bodies.hit, cells: [{ ...first, discovery: { ...discovery, runners } }, ...rest] })
    expect(carried).toContain("After 2x, to 72 h, shown, never tested")
    expect(carried.replace(/\s+/g, " ")).toContain("only rows emitted from 2026-12-08 21:50 UTC")
    expect(tables(carried).find((t) => t.header.includes("At 2x by 24 h"))?.rows.length).toBe(2)
  })

  test("veto cells print both arms, trail cells their start, and --json is hacc's body", async () => {
    const veto = await cube(bodies.veto)
    expect(veto).toContain("Veto arms")
    expect(veto).toContain("flagged")
    expect(veto).toContain("reference")
    expect(veto).toContain("veto bundle_share_high")

    const trail = await cube(bodies.trail)
    expect(trail).toContain("Trail cells read only signals emitted from 2026-12-09 12:27 UTC")

    for (const body of scorecards) expect(JSON.parse(await cube(body, true))).toEqual({ ...body, measure: MEASURE })
  })

  test("every cell of a pattern scored per rule prints its rule, on every table, and a retired one says why", async () => {
    const flat = (text: string) => text.replace(/\s+/g, " ")
    const ruled = await cube(bodies.ruled)
    const printed = tables(ruled)
    expect(printed.length).toBeGreaterThan(2)
    for (const t of printed) expect(t.header).toMatch(/^\s+Pattern\s+Rule\s/)
    const scored = printed.filter((t) => t.header.includes("Status")).flatMap((t) => t.rows)
    const cells = bodies.ruled.cells ?? []
    expect(scored.length).toBe(cells.length)
    const of = (id: unknown) => cells.filter((c) => c.rule_id === id).length
    const shown = (rule: string) => scored.filter((row) => flat(row).includes(`confluence ${rule} `)).length
    expect([
      shown("901 old confluence"),
      shown("916 two fast buyers"),
      shown("910 lift") + shown("910 hit_5x"),
    ]).toEqual([of(901), of(916), of(910)])
    expect([shown("pooled lift"), of(null) > 0]).toEqual([of(null), true])
    expect(flat(ruled)).toContain("Per rule confluence, exit_confluence, distribution")
    expect(flat(ruled)).toContain("Pooled rules large_move (903, 904)")
    expect(flat(ruled)).toContain("1 suppressed cell under the row floors")
    expect(flat(ruled)).toContain("confluence 902 old confluence (clusters) all")
    expect(flat(ruled)).toContain("Retired cells neither confirmed nor failed")
    expect(flat(ruled)).toContain("(rule 901 stopped 2026-12-17 00:00 UTC)")

    const retired = await cube(bodies.retired)
    expect(flat(retired)).toContain("Confirming cube:e5:r2972 16 of 48 confirmed, 32 retired")
    expect(flat(retired)).toContain("(rule 916 stopped 2026-12-20 09:30 UTC)")
    const rows = tables(retired).flatMap((t) => t.rows)
    for (const row of rows.filter((r) => r.includes("916 two fast buyers") && r.includes("e60")))
      expect(row).toContain(" retired ")

    // A body from before the axis keeps its tables; its run says when the axis starts.
    const before = await cube({
      ...bodies.registered,
      run: { ...bodies.registered.run, rule_axis: { ...(bodies.ruled.run?.rule_axis as object), active: false } },
    })
    expect(tables(before).some((t) => /\bRule\b/.test(t.header))).toBe(false)
    expect(flat(before)).toContain("Per rule confluence, exit_confluence, distribution, from round 2972")
    expect(await cube(bodies.registered)).not.toContain("Per rule")
  })

  test("--rule reaches hacc as rule_id, and anything but a positive whole number is refused before a request", async () => {
    const asked = run("/v1/signals/scorecard", bodies.ruled)
    expect(await signalsScorecard(["--rule", "916", "--pattern", "confluence"], asked.ctx)).toBe(0)
    const url = new URL(asked.calls[0]?.url ?? "")
    expect([url.searchParams.get("rule_id"), url.searchParams.get("pattern")]).toEqual(["916", "confluence"])
    for (const bad of ["0", "-3", "1.5", "ten", ""]) {
      const refused = run("/v1/signals/scorecard", bodies.ruled)
      expect([bad, await signalsScorecard(["--rule", bad], refused.ctx), refused.calls.length]).toEqual([bad, 2, 0])
    }
    const daily = run("/v1/signals/scorecard", bodies.ruled)
    expect([await signalsScorecard(["--daily", "--rule", "916"], daily.ctx), daily.calls.length]).toEqual([2, 0])
  })

  test("the catalog prints Proven by and a risk pattern's role, and --json is hacc's body", async () => {
    const human = run("/v1/signals/catalog", bodies.ring)
    expect(await signalsCatalog(["--pattern", "farm_ring_detected"], human.ctx)).toBe(0)
    expect(human.stdout.text).toContain("Proven by")
    expect(human.stdout.text).toContain("Role")
    expect(human.stdout.text).toContain("context")
    expect(human.stdout.text.trimEnd().split("\n").at(-1)).toBe(MEASURE)

    const named = run("/v1/signals/catalog", {
      ...bodies.ring,
      patterns: (bodies.ring.patterns as Body[]).map((p) => ({
        ...p,
        proven_by: ["lift by rule 10 (top-pnl accumulation)"],
      })),
    })
    expect(await signalsCatalog(["--pattern", "farm_ring_detected"], named.ctx)).toBe(0)
    expect(named.stdout.text).toContain("lift by rule 10 (top-pnl accumulation)")

    const full = run("/v1/signals/catalog", bodies.catalog)
    expect(await signalsCatalog([], full.ctx)).toBe(0)
    expect(full.stdout.text).toContain("Proven by")

    const json = run("/v1/signals/catalog", bodies.ring, true)
    expect(await signalsCatalog(["--pattern", "farm_ring_detected"], json.ctx)).toBe(0)
    expect(JSON.parse(json.stdout.text)).toEqual(bodies.ring)
  })
})
