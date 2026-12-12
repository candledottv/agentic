/**
 * `candle data pull --hours` against a seeded hacc that refuses and drops connections, cuts bodies
 * short, corrupts them, rewrites an hour behind the listing, runs out of archive slots and enforces
 * the 3-a-day issue guard. Held on every seed, after every run:
 *
 * - a file at an hour's path hashes to the sha256 that run was listed, or the run names it in
 *   `outdated`; the partial file an interrupted run left is gone once its hour has been asked for;
 * - the run exits 0 exactly when every listed hour asked for is there and matches;
 * - each file is asked for at most once, only when it was missing or did not match, and never for an
 *   hour outside the range or the listing;
 * - hacc never serves this pull more than 2 bodies at once, and after its first 429 at most the one
 *   request already on its way arrives;
 * - reruns converge to a complete folder; a rerun on a complete folder sends the listing request and
 *   nothing else; an hour hacc rewrites is asked for once and replaced, and nothing else is.
 *
 * A failing seed replays its faults: they are fixed by the seed and the request's order.
 */
import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { run } from "../index"
import { tempDirs } from "../temp-dirs.test-support"
import { createCapture, createTestDeps } from "../test-support"

const tempDir = tempDirs()

const KEY = "cndl_live_data_hours_fixture"
const SEEDS = 60
const NOW = "2026-12-12T08"
const NEWEST = "2026-12-12T07"
const GUARD = 3
const STREAMS = 2
const DATASETS = ["flow_trades", "flow_liquidity", "flow_transfers", "flow_pools"]

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
const addHours = (hour: string, n: number) =>
  new Date(Date.parse(`${hour}:00:00Z`) + n * 3_600_000).toISOString().slice(0, 13)

interface HourFile {
  hour: string
  reducer_version: string
  bytes: Uint8Array<ArrayBuffer>
  sha256: string
}

interface Sent {
  kind: "listing" | "file"
  hour?: string
  status: number
}

/** hacc's hour listing and downloads for one tape dataset, with seeded faults on the downloads. */
class FakeHacc {
  /** What hacc serves now, and what its listing still says: a rewrite reaches the two apart. */
  readonly serving = new Map<string, HourFile>()
  readonly listed = new Map<string, HourFile>()
  sent: Sent[] = []
  faultRate = 0
  epoch = 0
  streams = 0
  most = 0
  /** Requests that arrived after this run's first 429. */
  late = 0
  private refused = false
  private readonly issues = new Map<string, number>()

  constructor(
    readonly dataset: string,
    private readonly rand: () => number,
    hours = 60,
  ) {
    for (let age = 0; age < hours; age++) {
      const hour = addHours(NEWEST, -age)
      if (age > 0 && rand() < 0.1) continue
      const file = this.write(hour, "flow-r2")
      this.serving.set(hour, file)
      this.listed.set(hour, file)
    }
  }

  private write(hour: string, reducer_version: string): HourFile {
    const bytes = new Uint8Array(64 + Math.floor(this.rand() * 512))
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(this.rand() * 256)
    return { hour, reducer_version, bytes, sha256: sha256(bytes) }
  }

  /** The reducer writes an hour again; the listing says so at once, or only after the next `settle`. */
  rewrite(hour: string, listed: boolean) {
    const file = this.write(hour, "flow-r3")
    this.serving.set(hour, file)
    if (listed) this.listed.set(hour, file)
  }

  settle() {
    for (const [hour, file] of this.serving) this.listed.set(hour, file)
  }

  spendGuard(hour: string) {
    this.issues.set(`${this.epoch}:${hour}`, GUARD)
  }

  begin() {
    this.sent = []
    this.most = 0
    this.late = 0
    this.refused = false
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${KEY}`) return Response.json({}, { status: 401 })
    if (url.pathname === "/v1/datasets") {
      this.sent.push({ kind: "listing", status: 200 })
      return Response.json(this.listing(url.searchParams))
    }
    const [, , , dataset = "", chain = "", hour = ""] = url.pathname.split("/")
    const record = (status: number) => this.sent.push({ kind: "file", hour, status })
    if (this.refused) this.late++
    const file = this.serving.get(hour)
    if (dataset !== this.dataset || chain !== "solana" || !file) {
      record(404)
      return Response.json({ error: "not published" }, { status: 404 })
    }
    const r = this.rand()
    const f = this.faultRate
    if (r < f * 0.1) {
      record(429)
      this.refused = true
      return Response.json(
        { error: "the archive is serving 4 files", code: "archive_busy", retry_after_s: 10 },
        { status: 429 },
      )
    }
    if (r < f * 0.2) {
      record(503)
      return Response.json({ error: "that file is not in the archive", code: "archive_missing" }, { status: 503 })
    }
    if (r < f * 0.23) {
      record(503)
      return Response.json({ error: "the archive is down", code: "archive_unavailable" }, { status: 503 })
    }
    const key = `${this.epoch}:${hour}`
    const used = this.issues.get(key) ?? 0
    if (used >= GUARD) {
      record(429)
      this.refused = true
      return Response.json(
        {
          error: "issued 3 times today",
          code: "dataset_issue_limit",
          limit: GUARD,
          used,
          resets_at: "2026-12-13T00:00:00.000Z",
        },
        { status: 429 },
      )
    }
    this.issues.set(key, used + 1)
    if (r < f * 0.4) {
      record(0)
      throw new TypeError("connection refused")
    }
    record(200)
    const headers = {
      "content-type": "application/vnd.apache.parquet",
      "content-length": String(file.bytes.byteLength),
      "x-dataset-sha256": file.sha256,
      "x-dataset-schema-version": `${this.dataset}.1`,
      "x-dataset-reducer-version": file.reducer_version,
    }
    if (r < f * 0.55) return this.body(file.bytes.slice(0, file.bytes.byteLength >> 1), headers, true)
    if (r < f * 0.7) return this.body(file.bytes.slice(0, file.bytes.byteLength - 7), headers)
    if (r < f) {
      const bad = file.bytes.slice()
      const at = Math.floor(this.rand() * bad.byteLength)
      bad[at] = (bad[at] as number) ^ 0xff
      return this.body(bad, headers)
    }
    return this.body(file.bytes, headers)
  }

  /** A body in a few chunks, each a turn of the event loop apart, counted from here until it ends. */
  private body(bytes: Uint8Array, headers: Record<string, string>, drops = false): Response {
    this.most = Math.max(this.most, ++this.streams)
    let at = 0
    let over = false
    const end = () => {
      if (!over) this.streams--
      over = true
    }
    const step = Math.ceil(bytes.byteLength / 4)
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull: async (controller) => {
            await new Promise((resolve) => setImmediate(resolve))
            if (at < bytes.byteLength) {
              controller.enqueue(bytes.slice(at, at + step))
              at += step
              return
            }
            end()
            if (drops) controller.error(new Error("socket hang up"))
            else controller.close()
          },
          cancel: end,
        },
        { highWaterMark: 0 },
      ),
      { status: 200, headers },
    )
  }

  private listing(query: URLSearchParams) {
    const from = query.get("from") ?? "2026-09-13"
    const to = query.get("to") ?? NOW.slice(0, 10)
    const asked = query.get("dataset") === this.dataset && query.get("period") === "hour"
    return {
      period: "hour",
      plan: "max",
      window_days: 90,
      today: NOW.slice(0, 10),
      oldest_day: "2026-09-13",
      newest_hour: NOW,
      issues_per_file_per_day: GUARD,
      export_pages_spent: 0,
      note: "Flow tape hour files.",
      datasets: asked
        ? [
            {
              dataset: this.dataset,
              period: "hour",
              schema_version: `${this.dataset}.1`,
              source: { table: this.dataset },
              event_column: "block_time",
              chains: ["solana"],
              columns: [{ name: "slot", type: "INT64", nullable: false, known_at: "block_time", feature: true }],
              files: [...this.listed.values()]
                .filter((f) => f.hour.slice(0, 10) >= from && f.hour.slice(0, 10) <= to)
                .map((f) => ({
                  chain: "solana",
                  hour: f.hour,
                  schema_version: `${this.dataset}.1`,
                  reducer_version: f.reducer_version,
                  rows: f.bytes.byteLength,
                  bytes: f.bytes.byteLength,
                  sha256: f.sha256,
                  published_at: `${addHours(f.hour, 1)}:20:00.000Z`,
                  url: `/v1/datasets/${this.dataset}/solana/${f.hour}?schema_version=${this.dataset}.1`,
                })),
            },
          ]
        : [],
    }
  }
}

interface Pull {
  code: number
  body: {
    ok: boolean
    from: string
    to: string
    requests: number
    files: Array<{ hour: string; result: string; requests: number; error?: { code: string } }>
    stopped: { hour: string; code: string } | null
    not_attempted: string[]
    outdated: string[]
    not_published: string[]
  }
  text: string
  asked: string[]
}

async function pull(hacc: FakeHacc, argv: string[], asJson = true): Promise<Pull> {
  hacc.begin()
  const stdout = createCapture()
  const deps = createTestDeps({
    fetch: hacc.fetch as unknown as typeof fetch,
    now: () => Date.parse(`${NOW}:30:00Z`),
    stdout,
    stderr: createCapture(),
    env: { CANDLE_API_KEY: KEY },
  })
  const code = await run(
    ["data", "pull", "--dataset", hacc.dataset, "--chain", "solana", ...argv, ...(asJson ? ["--json"] : [])],
    deps,
  )
  return {
    code,
    body: asJson ? JSON.parse(stdout.text) : undefined,
    text: stdout.text,
    asked: hacc.sent.filter((s) => s.kind === "file").map((s) => s.hour as string),
  }
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

const pathOf = (out: string, hacc: FakeHacc, hour: string) =>
  join(out, hacc.dataset, `${hacc.dataset}.1`, "solana", `${hour}.parquet`)
const matches = (out: string, hacc: FakeHacc, hour: string) => {
  const path = pathOf(out, hacc, hour)
  return existsSync(path) && sha256(readFileSync(path)) === hacc.listed.get(hour)?.sha256
}

/** Every invariant one run must leave behind. `needed` is what did not match before it began. */
function checkRun(where: unknown, hacc: FakeHacc, out: string, want: string[], needed: string[], result: Pull) {
  const { body } = result
  for (const path of walk(out)) {
    if (path.endsWith(".partial"))
      expect([where, path, body.not_attempted.includes(basename(path, ".parquet.partial"))]).toEqual([
        where,
        path,
        true,
      ])
    if (!path.endsWith(".parquet")) continue
    const hour = basename(path, ".parquet")
    if (want.includes(hour))
      expect([where, hour, matches(out, hacc, hour)]).toEqual([where, hour, !body.outdated.includes(hour)])
  }
  const complete = want.every((hour) => matches(out, hacc, hour))
  expect([where, result.code === 0, body.ok]).toEqual([where, complete, complete])
  expect([where, new Set(result.asked).size]).toEqual([where, result.asked.length])
  expect([where, result.asked.filter((hour) => !needed.includes(hour))]).toEqual([where, []])
  expect([where, body.requests]).toEqual([where, result.asked.length])
  expect([where, hacc.most <= STREAMS, hacc.streams]).toEqual([where, true, 0])
  expect([where, hacc.late <= STREAMS - 1]).toEqual([where, true])
  expect([where, [...body.files.map((f) => f.hour), ...body.not_attempted].sort()]).toEqual([where, want])
  if (body.not_attempted.length) expect([where, body.stopped !== null]).toEqual([where, true])
  if (hacc.sent.some((s) => s.status === 429)) expect([where, body.stopped !== null]).toEqual([where, true])
}

describe("candle data pull for the tape's hours against a faulty hacc", () => {
  test("every seed converges to every listed hour, two streams at a time, one request a file a run", async () => {
    let overlapped = 0
    let stops = 0
    let rewritten = 0
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry32(seed)
      const dataset = DATASETS[seed % DATASETS.length] as string
      const hacc = new FakeHacc(dataset, rand)
      hacc.faultRate = rand() * 0.6
      const out = tempDir("candle-hours-dst-")
      const span = 1 + Math.floor(rand() * 30)
      const back = seed % 2 ? 0 : Math.floor(rand() * 20)
      const to = addHours(NEWEST, -back)
      const from = addHours(to, -(span - 1))
      const range = seed % 2 ? ["--hours", String(span)] : ["--from", from, "--to", to]
      const argv = [...range, "--out", out]
      const want = [...hacc.listed.keys()].filter((hour) => hour >= from && hour <= to).sort()
      const where = { seed, dataset, range, faultRate: hacc.faultRate }
      const needed = () => want.filter((hour) => !matches(out, hacc, hour))

      for (const hour of want) {
        const roll = rand()
        const bytes = hacc.listed.get(hour)?.bytes as Uint8Array
        if (roll >= 0.4) continue
        mkdirSync(dirname(pathOf(out, hacc, hour)), { recursive: true })
        const flipped = bytes.slice()
        flipped[0] = (flipped[0] as number) ^ 1
        if (roll < 0.1) writeFileSync(`${pathOf(out, hacc, hour)}.partial`, bytes.slice(0, bytes.byteLength >> 1))
        else writeFileSync(pathOf(out, hacc, hour), roll < 0.15 ? bytes.slice(1) : roll < 0.2 ? flipped : bytes)
      }

      let last: Pull | undefined
      for (let attempt = 0; attempt < 60; attempt++) {
        if (hacc.faultRate > 0 && rand() < 0.3 && want.length)
          hacc.rewrite(want[Math.floor(rand() * want.length)] as string, false)
        const before = needed()
        last = await pull(hacc, argv)
        checkRun({ ...where, attempt }, hacc, out, want, before, last)
        if (hacc.most === STREAMS) overlapped++
        if (last.body.stopped) stops++
        rewritten += last.body.files.filter((f) => f.error?.code === "DATASET_REWRITTEN").length
        if (hacc.sent.some((s) => s.status === 429)) hacc.epoch++
        hacc.settle()
        if (last.code === 0 && needed().length === 0) break
        if (attempt === 30) hacc.faultRate = 0
      }
      expect([where, last?.code, needed()]).toEqual([where, 0, []])

      hacc.faultRate = 0
      hacc.epoch++
      const rerun = await pull(hacc, argv)
      checkRun({ ...where, rerun: true }, hacc, out, want, [], rerun)
      expect([where, hacc.sent.map((s) => s.kind)]).toEqual([where, ["listing"]])

      const changed = want.filter(() => rand() < 0.3)
      for (const [i, hour] of changed.entries()) {
        if (i % 3 === 0) rmSync(pathOf(out, hacc, hour))
        else hacc.rewrite(hour, true)
      }
      const repaired = await pull(hacc, argv)
      checkRun({ ...where, repaired: true }, hacc, out, want, changed, repaired)
      expect([where, repaired.code, repaired.asked.sort()]).toEqual([where, 0, changed])
      expect([where, repaired.body.files.filter((f) => f.result === "replaced").map((f) => f.hour)]).toEqual([
        where,
        changed.filter((_, i) => i % 3 !== 0),
      ])
    }
    expect([overlapped > SEEDS / 2, stops > 10, rewritten > 10]).toEqual([true, true, true])
  }, 60_000)

  test("the first 429 ends the pull with what it has, names the rest, and a rerun asks for only those", async () => {
    const hacc = new FakeHacc("flow_trades", mulberry32(3), 24)
    const out = tempDir("candle-hours-dst-")
    const want = [...hacc.listed.keys()].sort()
    const spent = want[5] as string
    hacc.spendGuard(spent)
    const argv = ["--hours", "24", "--out", out]
    const first = await pull(hacc, argv)
    checkRun({ guard: true }, hacc, out, want, want, first)
    expect([first.code, first.body.stopped?.hour, first.body.stopped?.code]).toEqual([1, spent, "dataset_issue_limit"])
    const left = [spent, ...first.body.not_attempted].sort()
    expect(left.length).toBeGreaterThanOrEqual(want.length - 7)

    const said = await pull(hacc, argv, false)
    expect(said.code).toBe(1)
    const text = said.text.replace(/\s+/g, " ")
    for (const part of [
      `has issued ${spent} to this account 3 times today`,
      "Not asked for:",
      "Run the same pull again",
    ])
      expect([part, text.includes(part)]).toEqual([part, true])

    const missing = want.filter((hour) => !matches(out, hacc, hour))
    hacc.epoch++
    const next = await pull(hacc, argv)
    expect([next.code, next.asked.sort()]).toEqual([0, missing])
  })

  test("a folder that cannot be written ends the pull before any file request", async () => {
    if (process.getuid?.() === 0) return
    const hacc = new FakeHacc("flow_pools", mulberry32(5), 10)
    const out = tempDir("candle-hours-dst-")
    chmodSync(out, 0o500)
    try {
      const result = await pull(hacc, ["--hours", "10", "--out", out])
      expect([result.code, result.asked, result.body.requests]).toEqual([1, [], 0])
    } finally {
      chmodSync(out, 0o700)
    }
  })

  test("a day names its first hour for --from and its last for --to, and an open hour is never asked for", async () => {
    const hacc = new FakeHacc("flow_liquidity", mulberry32(9), 60)
    const out = tempDir("candle-hours-dst-")
    const day = await pull(hacc, ["--from", "2026-12-11", "--to", "2026-12-11", "--out", out])
    expect([day.code, day.body.from, day.body.to]).toEqual([0, "2026-12-11T00", "2026-12-11T23"])
    expect([...day.asked, ...day.body.not_published].sort()).toEqual(
      Array.from({ length: 24 }, (_, i) => addHours("2026-12-11T00", i)),
    )
    const today = await pull(hacc, ["--from", "2026-12-12", "--to", "2026-12-12", "--out", out])
    expect([today.code, today.body.to, today.body.not_published.at(-1)]).toEqual([0, NOW, NOW])
    expect(today.asked.sort().at(-1)).toBe(NEWEST)
  })

  test("flags that do not name one kind of range for the dataset are a usage error before any request", async () => {
    for (const [dataset, ...argv] of [
      ["flow_trades", "--days", "2"],
      ["flow_trades"],
      ["flow_trades", "--hours", "0"],
      ["flow_trades", "--hours", "2161"],
      ["flow_trades", "--hours", "2", "--days", "2"],
      ["flow_trades", "--hours", "2", "--from", "2026-12-11T00"],
      ["flow_trades", "--to", "2026-12-11T00"],
      ["flow_trades", "--from", "2026-12-11T24"],
      ["flow_trades", "--from", "2026-12-11 00"],
      ["flow_trades", "--from", "2026-12-12", "--to", "2026-12-11"],
      ["flow_trades", "--from", "2026-01-01"],
      ["ledger", "--hours", "2"],
      ["ledger", "--from", "2026-12-11"],
    ] as string[][]) {
      const hacc = new FakeHacc(dataset as string, mulberry32(1), 2)
      const { code } = await pull(hacc, [...argv, "--out", "unused"])
      expect([dataset, argv, code, hacc.sent.length]).toEqual([dataset, argv, 2, 0])
    }
  })
})
