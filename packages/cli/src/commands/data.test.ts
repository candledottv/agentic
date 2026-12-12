import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { run } from "../index"
import { tempDirs } from "../temp-dirs.test-support"
import { createCapture, createRoutedFetch, createTestDeps } from "../test-support"

const tempDir = tempDirs()

const KEY = "cndl_live_data_cli_fixture"
const FILE = new TextEncoder().encode("PAR1 hood ledger PAR1")
const SHA = new Bun.CryptoHasher("sha256").update(FILE).digest("hex")
const MANIFEST = `{"plan":"pro","window_days":30,"today":"2026-12-08","oldest_day":"2026-11-08","newest_settled_day":"2026-12-06","issues_per_file_per_day":3,"export_pages_spent":0,"note":"Settled history only: day D publishes at D+2 00:40 UTC or later and is never rewritten. Split train and test by time, never at random.","datasets":[{"dataset":"ledger","schema_version":"ledger.1","source":{"route":"GET /v1/strategy-lab/ledger-export","schemaVersion":"ledger_export"},"event_column":"emitted_at","chains":["solana","hood"],"columns":[{"name":"emitted_at","type":"TIMESTAMP","nullable":false,"known_at":"emitted_at","feature":true},{"name":"ret_24h","type":"DOUBLE","nullable":true,"known_at":"emitted_at + 24h","feature":false}],"files":[{"chain":"hood","day":"2026-12-06","schema_version":"ledger.1","rows":1527,"bytes":${FILE.byteLength},"sha256":"${SHA}","published_at":"2026-12-08T00:40:12.000Z","url":"/v1/datasets/ledger/hood/2026-12-06?schema_version=ledger.1"}]}]}`

function setup(routes: Record<string, () => Response>) {
  const network = createRoutedFetch(routes)
  const stdout = createCapture()
  const stderr = createCapture()
  const deps = createTestDeps({ fetch: network.fetch, stdout, stderr, env: { CANDLE_API_KEY: KEY } })
  return { deps, stdout, stderr, ...network }
}

const json =
  (body: string, status = 200) =>
  () =>
    new Response(body, { status, headers: { "content-type": "application/json" } })
const file = () =>
  new Response(FILE, {
    status: 200,
    headers: { "content-type": "application/vnd.apache.parquet", "x-dataset-sha256": SHA },
  })
const requested = (calls: ReadonlyArray<{ url: string }>) =>
  calls.map((c) => `${new URL(c.url).pathname}${new URL(c.url).search}`)

describe("candle data", () => {
  test("list --json prints the manifest unchanged, from one request and no account check", async () => {
    const t = setup({ "/v1/datasets": json(MANIFEST) })
    expect(await run(["data", "list", "--dataset", "ledger", "--chain", "hood", "--json"], t.deps)).toBe(0)
    expect(t.stdout.text).toBe(`${MANIFEST}\n`)
    expect(requested(t.calls)).toEqual(["/v1/datasets?dataset=ledger&chain=hood"])
  })

  test("list names the window, the guard, each dataset's files and, for one dataset, when each column was known", async () => {
    const t = setup({ "/v1/datasets": json(MANIFEST) })
    expect(await run(["data", "list", "--dataset", "ledger"], t.deps)).toBe(0)
    for (const text of [
      "30-day window",
      "2026-11-08 to 2026-12-06",
      "3 times",
      "0 spent",
      "1,527",
      "emitted_at + 24h",
      "never at random",
    ])
      expect([text, t.stdout.text.includes(text)]).toEqual([text, true])
    expect(t.stdout.text).not.toContain("versions")
  })

  test("list for one dataset prints each version, why a superseded one was replaced and when its files leave", async () => {
    const manifest = JSON.parse(MANIFEST)
    manifest.datasets[0].versions = [
      {
        schema_version: "ledger.2",
        status: "current",
        first_published_at: "2026-12-09T09:14:52.998Z",
        superseded_at: null,
        removed_after: null,
        reason: null,
      },
      {
        schema_version: "ledger.1",
        status: "superseded",
        first_published_at: "2026-12-08T02:04:12.244Z",
        superseded_at: "2026-12-09T09:14:52.998Z",
        removed_after: "2027-01-08T09:14:52.998Z",
        reason: "ledger.1 read a payer state decided after the signal.",
      },
    ]
    const t = setup({ "/v1/datasets": json(JSON.stringify(manifest)) })
    expect(await run(["data", "list", "--dataset", "ledger"], t.deps)).toBe(0)
    for (const text of [
      "ledger versions",
      "ledger.2 (current)",
      "ledger.1 (superseded)",
      "2027-01-08T09:14:52.998Z",
      "ledger.1 read a payer state decided after the signal.",
    ])
      expect([text, t.stdout.text.includes(text)]).toEqual([text, true])
  })

  test("list for a flow dataset is the hour listing, and the day listing points to it", async () => {
    const hours = `{"plan":"max","period":"hour","window_days":90,"today":"2026-12-12","oldest_day":"2026-09-13","newest_hour":"2026-12-12T08","issues_per_file_per_day":3,"export_pages_spent":0,"note":"Flow tape hour files.","datasets":[{"dataset":"flow_pools","period":"hour","schema_version":"flow_pools.1","source":{},"event_column":"first_seen_at","chains":["solana"],"columns":[{"name":"pool","type":"STRING","nullable":false,"known_at":"first_seen_at","feature":true}],"files":[{"chain":"solana","hour":"2026-12-12T06","schema_version":"flow_pools.1","reducer_version":"flow-r3","rows":11327,"bytes":1001495,"sha256":"${SHA}","published_at":"2026-12-12T07:20:00.000Z","url":"/x"},{"chain":"solana","hour":"2026-12-12T07","schema_version":"flow_pools.1","reducer_version":"flow-r3","rows":12488,"bytes":1100296,"sha256":"${SHA}","published_at":"2026-12-12T08:20:00.000Z","url":"/x"}]}]}`
    for (const argv of [
      ["--dataset", "flow_pools"],
      ["--period", "hour"],
    ]) {
      const t = setup({ "/v1/datasets": json(hours) })
      expect(await run(["data", "list", ...argv], t.deps)).toBe(0)
      expect(requested(t.calls)).toEqual([
        `/v1/datasets?period=hour${argv[0] === "--dataset" ? "&dataset=flow_pools" : ""}`,
      ])
      for (const text of ["2026-12-12T06 to 2026-12-12T07", "one file an hour", "23,815"])
        expect([argv, text, t.stdout.text.includes(text)]).toEqual([argv, text, true])
    }
    const day = setup({
      "/v1/datasets": json(JSON.stringify({ ...JSON.parse(MANIFEST), hour_datasets: { datasets: ["flow_pools"] } })),
    })
    expect(await run(["data", "list"], day.deps)).toBe(0)
    expect(day.stdout.text).toContain("flow_pools: candle data list --period hour")
  })

  test("pull writes the day under dataset, version and chain, with its columns beside it, and a rerun asks only for the manifest", async () => {
    const out = tempDir("candle-data-cli-")
    const argv = ["data", "pull", "--dataset", "ledger", "--chain", "hood", "--days", "2", "--out", out]
    const first = setup({ "/v1/datasets": json(MANIFEST), "/v1/datasets/ledger/hood/2026-12-06": file })
    expect(await run(argv, first.deps)).toBe(0)
    expect(requested(first.calls)).toEqual([
      "/v1/datasets?dataset=ledger&chain=hood",
      "/v1/datasets/ledger/hood/2026-12-06?schema_version=ledger.1",
    ])
    const path = join(out, "ledger", "ledger.1", "hood", "2026-12-06.parquet")
    expect([...readFileSync(path)]).toEqual([...FILE])
    const schema = JSON.parse(readFileSync(join(out, "ledger", "ledger.1", "schema.json"), "utf8"))
    expect([schema.event_column, schema.columns[1].known_at, "files" in schema]).toEqual([
      "emitted_at",
      "emitted_at + 24h",
      false,
    ])
    for (const text of [
      "2026-12-05 to 2026-12-06",
      "Not published: 2026-12-05",
      "1 of 1 files match",
      "1 fetched",
      "no export pages",
    ])
      expect([text, first.stdout.text.includes(text)]).toEqual([text, true])

    const again = setup({ "/v1/datasets": json(MANIFEST), "/v1/datasets/ledger/hood/2026-12-06": file })
    expect(await run([...argv, "--json"], again.deps)).toBe(0)
    expect(requested(again.calls)).toEqual(["/v1/datasets?dataset=ledger&chain=hood"])
    const body = JSON.parse(again.stdout.text)
    expect([body.ok, body.requests, body.files[0].result, body.not_published]).toEqual([
      true,
      0,
      "present",
      ["2026-12-05"],
    ])
  })

  test("a pull past the window says so; a dataset hacc does not publish, or not on that chain, is exit 1 with no file request", async () => {
    const out = tempDir("candle-data-cli-")
    const wide = setup({ "/v1/datasets": json(MANIFEST), "/v1/datasets/ledger/hood/2026-12-06": file })
    expect(
      await run(
        ["data", "pull", "--dataset", "ledger", "--chain", "hood", "--days", "90", "--out", out, "--json"],
        wide.deps,
      ),
    ).toBe(0)
    const body = JSON.parse(wide.stdout.text)
    expect([body.from, body.outside_window.length, body.outside_window.at(-1)]).toEqual([
      "2026-09-08",
      61,
      "2026-11-07",
    ])

    for (const [dataset, chain] of [
      ["clusters", "solana"],
      ["launch_marks", "hood"],
    ]) {
      const manifest = MANIFEST.replace('"dataset":"ledger"', `"dataset":"${dataset}"`).replace(
        '"chains":["solana","hood"]',
        '"chains":["solana"]',
      )
      const t = setup({
        "/v1/datasets": json(
          dataset === "clusters" ? MANIFEST.replace(/"datasets":\[.*\]\}$/, '"datasets":[]}') : manifest,
        ),
      })
      expect([
        dataset,
        await run(
          ["data", "pull", "--dataset", dataset as string, "--chain", chain as string, "--days", "1", "--out", out],
          t.deps,
        ),
      ]).toEqual([dataset, 1])
      expect([dataset, t.calls.length]).toEqual([dataset, 1])
    }
    expect(existsSync(join(out, "clusters"))).toBe(false)
  })

  test("a malformed list or pull is a usage error before any request", async () => {
    for (const argv of [
      ["data", "list", "extra"],
      ["data", "list", "--chain", "base"],
      ["data", "list", "--dataset", "../x"],
      ["data", "list", "--days", "3"],
      ["data", "list", "--period", "week"],
      ["data", "pull", "--dataset", "ledger", "--chain", "hood", "--days", "3"],
      ["data", "pull", "--dataset", "ledger", "--chain", "hood", "--out", "x"],
      ["data", "pull", "--dataset", "ledger", "--days", "3", "--out", "x"],
      ["data", "pull", "--chain", "hood", "--days", "3", "--out", "x"],
      ["data", "pull", "--dataset", "ledger", "--chain", "hood", "--days", "0", "--out", "x"],
      ["data", "pull", "--dataset", "ledger", "--chain", "hood", "--days", "91", "--out", "x"],
      ["data", "pull", "--dataset", "ledger", "--chain", "hood", "--days", "2.5", "--out", "x"],
      ["data", "pull", "--dataset", "Ledger", "--chain", "hood", "--days", "3", "--out", "x"],
    ]) {
      const t = setup({})
      expect([argv, await run(argv, t.deps)]).toEqual([argv, 2])
      expect([argv, t.calls.length]).toEqual([argv, 0])
    }
  })
})
