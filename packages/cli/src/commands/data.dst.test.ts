/**
 * `candle data pull` ends with every day file matching hacc's manifest, against a seeded hacc that
 * drops connections, cuts bodies short, corrupts them, fails with 5xx and enforces the 3-a-day issue
 * guard. Held on every seed:
 *
 * - after every run, each file at a day's path hashes to the manifest's sha256 and no partial file
 *   is left; the run exits 0 exactly when every listed day is there and matches;
 * - a run asks for one file at most twice, and never again after hacc's 429 for it;
 * - no request names a day the caller's manifest does not list, so a Pro caller never asks for a
 *   day older than 30, even with --days 90;
 * - reruns converge to a complete folder; a rerun on a complete folder sends the manifest request
 *   and no file request; a damaged or deleted file is asked for once and nothing else is.
 *
 * A failing seed replays exactly: the faults are fixed by the seed and the request's order.
 */
import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { run } from "../index"
import { tempDirs } from "../temp-dirs.test-support"
import { createCapture, createTestDeps } from "../test-support"

const tempDir = tempDirs()

const KEY = "cndl_live_data_dst_fixture"
const SEEDS = 40
const TODAY = "2026-12-08"
const DAY_MS = 86_400_000
const GUARD = 3
const DATASETS = {
  ledger: ["solana", "hood"],
  alpha: ["solana", "hood"],
  launch_marks: ["solana"],
  first_buyers: ["solana", "hood"],
} as const

type Plan = "max" | "pro"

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
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10)
const ageOf = (day: string) => Math.round((Date.parse(`${TODAY}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / DAY_MS)

interface DayFile {
  dataset: string
  chain: string
  day: string
  schema_version: string
  bytes: Uint8Array<ArrayBuffer>
  sha256: string
}

interface Sent {
  kind: "manifest" | "file"
  day?: string
  status: number
  run: number
}

/** hacc's two dataset routes, with seeded faults on file downloads. */
class FakeHacc {
  readonly files: DayFile[] = []
  readonly sent: Sent[] = []
  faultRate = 0
  epoch = 0
  runNo = 0
  /** A misbehaving manifest that also lists days outside the window: the client must still not ask. */
  leakOldDays = false
  private readonly issues = new Map<string, number>()

  constructor(
    readonly plan: Plan,
    private readonly rand: () => number,
  ) {
    for (const [dataset, chains] of Object.entries(DATASETS))
      for (const chain of chains)
        for (let age = 2; age <= 100; age++) {
          const size = 64 + Math.floor(rand() * 512)
          const bytes = new Uint8Array(size)
          for (let i = 0; i < size; i++) bytes[i] = Math.floor(rand() * 256)
          const day = addDays(TODAY, -age)
          this.files.push({ dataset, chain, day, schema_version: `${dataset}.1`, bytes, sha256: sha256(bytes) })
        }
  }

  get windowDays() {
    return this.plan === "max" ? 90 : 30
  }

  file(dataset: string, chain: string, day: string) {
    return this.files.find((f) => f.dataset === dataset && f.chain === chain && f.day === day)
  }

  /** The account already had this file issued as often as the guard allows today. */
  spendGuard(f: DayFile) {
    this.issues.set(`${this.epoch}:${f.dataset}/${f.chain}/${f.day}`, GUARD)
  }

  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${KEY}`) return Response.json({}, { status: 401 })
    if (url.pathname === "/v1/datasets") {
      this.sent.push({ kind: "manifest", status: 200, run: this.runNo })
      return Response.json(this.manifest(url.searchParams.get("dataset"), url.searchParams.get("chain")))
    }
    const [, , , dataset = "", chain = "", day = ""] = url.pathname.split("/")
    const record = (status: number) => this.sent.push({ kind: "file", day, status, run: this.runNo })
    if (ageOf(day) > this.windowDays) {
      record(403)
      return Response.json({ error: "outside the window", code: "dataset_window" }, { status: 403 })
    }
    const file = this.file(dataset, chain, day)
    if (!file) {
      record(404)
      return Response.json({ error: "not published" }, { status: 404 })
    }
    const key = `${this.epoch}:${dataset}/${chain}/${day}`
    const used = this.issues.get(key) ?? 0
    if (used >= GUARD) {
      record(429)
      return Response.json(
        { error: "issued 3 times today", code: "dataset_issue_limit", limit: GUARD, used },
        { status: 429 },
      )
    }
    this.issues.set(key, used + 1)
    const headers = {
      "content-type": "application/vnd.apache.parquet",
      "x-dataset-sha256": file.sha256,
      "x-dataset-rows": String(file.bytes.byteLength),
      "x-dataset-schema-version": file.schema_version,
    }
    const r = this.rand()
    const f = this.faultRate
    if (r < f * 0.25) {
      record(0)
      throw new TypeError("connection refused")
    }
    record(200)
    if (r < f * 0.45) {
      const cut = Math.floor(file.bytes.byteLength / 2)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(file.bytes.slice(0, cut))
            controller.error(new Error("socket hang up"))
          },
        }),
        { status: 200, headers },
      )
    }
    if (r < f * 0.65) {
      return new Response(file.bytes.slice(0, file.bytes.byteLength - 7), {
        status: 200,
        headers: { ...headers, "content-length": String(file.bytes.byteLength) },
      })
    }
    if (r < f * 0.9) {
      const bad = file.bytes.slice()
      const at = Math.floor(this.rand() * bad.byteLength)
      bad[at] = (bad[at] as number) ^ 0xff
      // Half the time the copy hacc served from was itself damaged, so its header agrees with the
      // body and only the manifest's sha256 tells.
      const served = r < f * 0.775 ? headers : { ...headers, "x-dataset-sha256": sha256(bad) }
      return new Response(bad, { status: 200, headers: served })
    }
    if (r < f) return Response.json({ error: "file unavailable; try again later" }, { status: 503 })
    return new Response(file.bytes, { status: 200, headers })
  }

  private manifest(dataset: string | null, chain: string | null) {
    return {
      plan: this.plan,
      window_days: this.windowDays,
      today: TODAY,
      oldest_day: addDays(TODAY, -this.windowDays),
      newest_settled_day: addDays(TODAY, -2),
      issues_per_file_per_day: GUARD,
      export_pages_spent: 0,
      note: "Settled history only.",
      datasets: Object.entries(DATASETS)
        .filter(([name]) => dataset === null || name === dataset)
        .map(([name, chains]) => ({
          dataset: name,
          schema_version: `${name}.1`,
          source: { route: "GET /v1/x", schemaVersion: "x" },
          event_column: "emitted_at",
          chains,
          columns: [{ name: "key", type: "STRING", nullable: false, known_at: "emitted_at", feature: true }],
          files: this.files
            .filter(
              (f) =>
                f.dataset === name &&
                (chain === null || f.chain === chain) &&
                (this.leakOldDays || ageOf(f.day) <= this.windowDays),
            )
            .map((f) => ({
              chain: f.chain,
              day: f.day,
              schema_version: f.schema_version,
              rows: f.bytes.byteLength,
              bytes: f.bytes.byteLength,
              sha256: f.sha256,
              published_at: `${addDays(f.day, 2)}T00:40:00.000Z`,
              url: `/v1/datasets/${f.dataset}/${f.chain}/${f.day}?schema_version=${f.schema_version}`,
            })),
        })),
    }
  }
}

interface Pull {
  code: number
  body: { ok: boolean; files: Array<{ day: string; result: string; requests: number }> }
  sent: Sent[]
}

async function pull(hacc: FakeHacc, argv: string[]): Promise<Pull> {
  hacc.runNo++
  const stdout = createCapture()
  const deps = createTestDeps({
    fetch: hacc.fetch as unknown as typeof fetch,
    stdout,
    stderr: createCapture(),
    env: { CANDLE_API_KEY: KEY },
  })
  const code = await run(["data", "pull", ...argv, "--json"], deps)
  return { code, body: JSON.parse(stdout.text), sent: hacc.sent.filter((s) => s.run === hacc.runNo) }
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

/** The days a pull of `days` should end holding: the newest settled days the caller's window lists. */
function wanted(hacc: FakeHacc, dataset: string, chain: string, days: number): DayFile[] {
  const newest = addDays(TODAY, -2)
  const from = addDays(newest, -(days - 1))
  return hacc.files.filter(
    (f) =>
      f.dataset === dataset && f.chain === chain && f.day >= from && f.day <= newest && ageOf(f.day) <= hacc.windowDays,
  )
}

const pathOf = (out: string, f: DayFile) => join(out, f.dataset, f.schema_version, f.chain, `${f.day}.parquet`)

/** Every invariant one run must leave behind. */
function checkRun(where: unknown, hacc: FakeHacc, out: string, want: DayFile[], result: Pull) {
  for (const path of walk(out)) {
    expect([where, path, path.endsWith(".partial")]).toEqual([where, path, false])
    if (!path.endsWith(".parquet")) continue
    const day = path.slice(-18, -8)
    const parts = path.split("/")
    const file = hacc.file(parts.at(-4) as string, parts.at(-2) as string, day)
    expect([where, path, sha256(readFileSync(path))]).toEqual([where, path, file?.sha256])
  }
  const complete = want.every((f) => existsSync(pathOf(out, f)))
  expect([where, result.code === 0, result.body.ok]).toEqual([where, complete, complete])
  const perDay = new Map<string, Sent[]>()
  for (const s of result.sent.filter((x) => x.kind === "file"))
    perDay.set(s.day as string, [...(perDay.get(s.day as string) ?? []), s])
  for (const [day, list] of perDay) {
    expect([where, day, list.length <= 2]).toEqual([where, day, true])
    const refused = list.findIndex((s) => s.status === 429)
    expect([where, day, refused === -1 || refused === list.length - 1]).toEqual([where, day, true])
    expect([where, day, ageOf(day) <= hacc.windowDays, want.some((f) => f.day === day)]).toEqual([
      where,
      day,
      true,
      true,
    ])
  }
  for (const f of result.body.files)
    if (f.result === "present") expect([where, f.day, f.requests]).toEqual([where, f.day, 0])
}

describe("candle data pull against a faulty hacc", () => {
  test("every seed ends with every listed day matching the manifest, and a rerun asks for nothing", async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry32(seed)
      const plan: Plan = seed % 2 ? "max" : "pro"
      const hacc = new FakeHacc(plan, rand)
      const names = Object.keys(DATASETS) as Array<keyof typeof DATASETS>
      const dataset = names[Math.floor(rand() * names.length)] as keyof typeof DATASETS
      const chains = DATASETS[dataset]
      const chain = chains[Math.floor(rand() * chains.length)] as string
      const days = seed % 5 === 0 ? 90 : 1 + Math.floor(rand() * 12)
      hacc.faultRate = rand() * 0.6
      hacc.leakOldDays = seed % 3 === 0
      const out = tempDir("candle-data-dst-")
      const want = wanted(hacc, dataset, chain, days)
      const argv = ["--dataset", dataset, "--chain", chain, "--days", String(days), "--out", out]
      const where = { seed, plan, dataset, chain, days, faultRate: hacc.faultRate }

      for (const f of want) {
        const roll = rand()
        if (roll >= 0.3) continue
        mkdirSync(dirname(pathOf(out, f)), { recursive: true })
        writeFileSync(pathOf(out, f), roll < 0.15 ? f.bytes.slice(0, f.bytes.byteLength - 1) : f.bytes)
      }

      let last: Pull | undefined
      for (let attempt = 0; attempt < 15; attempt++) {
        last = await pull(hacc, argv)
        checkRun({ ...where, attempt }, hacc, out, want, last)
        if (last.code === 0) break
        if (last.sent.some((s) => s.status === 429)) hacc.epoch++
      }
      expect([where, last?.code]).toEqual([where, 0])

      hacc.faultRate = 0
      const rerun = await pull(hacc, argv)
      checkRun({ ...where, rerun: true }, hacc, out, want, rerun)
      expect([where, rerun.code, rerun.sent.map((s) => s.kind)]).toEqual([where, 0, ["manifest"]])

      const damaged = want.filter(() => rand() < 0.3)
      for (const [i, f] of damaged.entries()) {
        const path = pathOf(out, f)
        if (i % 3 === 0) rmSync(path)
        else if (i % 3 === 1) writeFileSync(path, f.bytes.slice(1))
        else {
          const bad = f.bytes.slice()
          bad[0] = (bad[0] as number) ^ 1
          writeFileSync(path, bad)
        }
      }
      hacc.epoch++
      const repaired = await pull(hacc, argv)
      checkRun({ ...where, repaired: true }, hacc, out, want, repaired)
      expect([where, repaired.code]).toEqual([where, 0])
      expect([
        where,
        repaired.sent
          .filter((s) => s.kind === "file")
          .map((s) => s.day)
          .sort(),
      ]).toEqual([where, damaged.map((f) => f.day).sort()])
    }
  })

  test("a body that fails its sha256 twice leaves no file at the day's path and exits 1", async () => {
    const hacc = new FakeHacc("max", mulberry32(7))
    hacc.faultRate = 1
    const out = tempDir("candle-data-dst-")
    const [f] = wanted(hacc, "ledger", "hood", 1)
    if (!f) throw new Error("no day file")
    writeFileSync(join(out, "keep.txt"), "not ours")
    const result = await pull(hacc, ["--dataset", "ledger", "--chain", "hood", "--days", "1", "--out", out])
    expect(result.code).toBe(1)
    expect(result.body.files.map((x) => [x.day, x.result, x.requests])).toEqual([[f.day, "failed", 2]])
    expect(existsSync(pathOf(out, f))).toBe(false)
    expect(readFileSync(join(out, "keep.txt"), "utf8")).toBe("not ours")
  })

  test("a day whose issue guard is spent is asked for once, and the other days still arrive", async () => {
    const hacc = new FakeHacc("pro", mulberry32(11))
    const out = tempDir("candle-data-dst-")
    const want = wanted(hacc, "first_buyers", "hood", 3).sort((a, b) => a.day.localeCompare(b.day))
    const spent = want[1]
    if (!spent) throw new Error("no day file")
    hacc.spendGuard(spent)
    const argv = ["--dataset", "first_buyers", "--chain", "hood", "--days", "3", "--out", out]
    const result = await pull(hacc, argv)
    checkRun({ guard: true }, hacc, out, want, result)
    expect(result.code).toBe(1)
    expect(result.body.files.map((x) => [x.day, x.result, x.requests])).toEqual(
      want.map((f) => [f.day, f === spent ? "failed" : "fetched", 1]),
    )
    hacc.epoch++
    const next = await pull(hacc, argv)
    expect([next.code, next.sent.filter((s) => s.kind === "file").map((s) => s.day)]).toEqual([0, [spent.day]])
  })
})
