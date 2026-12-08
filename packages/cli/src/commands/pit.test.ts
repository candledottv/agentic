import { describe, expect, test } from "bun:test"
import { run } from "../index"
import { createCapture, createRoutedFetch, createTestDeps } from "../test-support"

const KEY = "cndl_live_pit_cli_fixture"
const SOL = "So11111111111111111111111111111111111111112"
const HOOD = "0x1111111111111111111111111111111111111111"
const WALLET_BODY = `{"as_of":"2026-11-01T00:00:00.000Z","wallet_id":7,"chain":"solana","address":"${SOL}","snapshot":{"as_of":"2026-10-31T00:00:00.000Z","basis":"live"},"attributes":{"win_rate_lb_30d":0.61,"realized_pnl_usd_30d":1250.5,"groups":["kol"]},"slices":["win_rate_lb_30d:q90"],"history":{"snapshots":{"first_cut":"2026-09-01T00:00:00.000Z","last_cut":"2026-12-06T00:00:00.000Z","rebuilt_cuts":30},"watch_level_history_from":"2026-10-01T00:00:00.000Z","group_history_from":"2026-10-15T00:00:00.000Z"}}`
const ATTRIBUTES_BODY = `{"attributes":[{"name":"win_rate_lb_30d","type":"number","unit":"ratio","window_days":30,"source":"leaderboard_pnl_daily","resolution":"daily","quantile":true,"description":"Lower bound of the 30-day win rate."}],"slices":{"attributes":["win_rate_lb_30d"],"quantiles":[0.9,0.99],"min_population":200},"history":{"snapshots":{"first_cut":"2026-09-01T00:00:00.000Z","last_cut":"2026-12-06T00:00:00.000Z","rebuilt_cuts":30},"watch_level_history_from":null,"group_history_from":"2026-10-15T00:00:00.000Z"}}`
const MINE_BODY = `{"groups":[{"id":4,"name":"lb60","description":null,"created_at":"2026-12-04T10:00:00.000Z","wallets":[{"wallet_id":1,"chain":"solana","address":"${SOL}"}]}]}`

function setup(routes: Record<string, string | [number, string]>) {
  const network = createRoutedFetch(
    Object.fromEntries(
      Object.entries(routes).map(([path, body]) => {
        const [status, text] = typeof body === "string" ? [200, body] : body
        return [path, () => new Response(text, { status, headers: { "content-type": "application/json" } })]
      }),
    ),
  )
  const stdout = createCapture()
  const stderr = createCapture()
  const deps = createTestDeps({ fetch: network.fetch, stdout, stderr, env: { CANDLE_API_KEY: KEY } })
  return { deps, stdout, stderr, ...network }
}

const requested = (calls: ReadonlyArray<{ url: string }>) =>
  calls.map((c) => `${new URL(c.url).pathname}${new URL(c.url).search}`)

describe("candle pit and candle groups mine", () => {
  test("--json prints each route's body unchanged, from one request and no account check", async () => {
    const cases: Array<[string[], string, string]> = [
      [["pit", "wallet", SOL, "--at", "2026-11-01"], `/v1/pit/wallets/${SOL}?as_of=2026-11-01`, WALLET_BODY],
      [
        ["pit", "wallet", HOOD, "--chain", "hood", "--at", "2026-11-01T12:00:00Z"],
        `/v1/pit/wallets/${HOOD}?chain=hood&as_of=2026-11-01T12%3A00%3A00Z`,
        WALLET_BODY,
      ],
      [["pit", "attributes"], "/v1/pit/attributes", ATTRIBUTES_BODY],
      [["groups", "mine"], "/v1/me/groups", MINE_BODY],
    ]
    for (const [argv, path, body] of cases) {
      const t = setup({ [new URL(path, "https://x").pathname]: body })
      expect([argv, await run([...argv, "--json"], t.deps)]).toEqual([argv, 0])
      expect([argv, t.stdout.text]).toEqual([argv, `${body}\n`])
      expect([argv, requested(t.calls)]).toEqual([argv, [path]])
    }
  })

  test("a wallet hacc does not know is the route's 404 body under --json, exit 1", async () => {
    const t = setup({ [`/v1/pit/wallets/${SOL}`]: [404, '{"error":"wallet not found"}'] })
    expect(await run(["pit", "wallet", SOL, "--json"], t.deps)).toBe(1)
    expect(t.stdout.text).toBe('{"error":"wallet not found"}\n')
  })

  test("the human views name the cut, the slices, each attribute and each group", async () => {
    const wallet = setup({ [`/v1/pit/wallets/${SOL}`]: WALLET_BODY })
    expect(await run(["pit", "wallet", SOL], wallet.deps)).toBe(0)
    for (const text of ["2026-10-31T00:00:00.000Z (live)", "win_rate_lb_30d:q90", "realized_pnl_usd_30d", "1250.5"])
      expect([text, wallet.stdout.text.includes(text)]).toEqual([text, true])

    const attributes = setup({ "/v1/pit/attributes": ATTRIBUTES_BODY })
    expect(await run(["pit", "attributes"], attributes.deps)).toBe(0)
    for (const text of ["win_rate_lb_30d", "30d", "0.9, 0.99", "2026-09-01T00:00:00.000Z to 2026-12-06T00:00:00.000Z"])
      expect([text, attributes.stdout.text.includes(text)]).toEqual([text, true])

    const mine = setup({ "/v1/me/groups": MINE_BODY })
    expect(await run(["groups", "mine"], mine.deps)).toBe(0)
    expect(mine.stdout.text).toContain("lb60")

    const none = setup({ "/v1/me/groups": '{"groups":[]}' })
    expect(await run(["groups", "mine"], none.deps)).toBe(0)
    expect(none.stdout.text).toContain("candle slices live <id>")
  })

  test("a malformed read is a usage error before any request", async () => {
    for (const argv of [
      ["pit", "wallet"],
      ["pit", "wallet", SOL, HOOD],
      ["pit", "wallet", SOL, "--chain", "base"],
      ["pit", "wallet", SOL, "--at", "last tuesday"],
      ["pit", "wallet", SOL, "--at", "2026-13-01"],
      ["pit", "wallet", "0x1234"],
      ["pit", "attributes", "extra"],
      ["groups", "mine", "extra"],
    ]) {
      const t = setup({})
      expect([argv, await run(argv, t.deps)]).toEqual([argv, 2])
      expect([argv, t.calls.length]).toEqual([argv, 0])
    }
  })
})

const ENTRY = (launchedAt: string, peak: string) =>
  `{"mint":"${SOL}","chain":"solana","launched_at":"${launchedAt}","coverage":"full","rank":1,"wallet":"${HOOD}","bought_at":"2026-12-08T03:00:02.000Z","entry_s":2,"quote_usd":125.5,"deployer":false,"price_unit":"sol","entry_price":0.0000021,"reached_2x_at":"2026-12-08T03:04:00.000Z","reached_5x_at":null,${peak}}`
const TAPE = `"tape":{"retention_days":90,"from":"2026-12-04T00:00:00.000Z"}`
const LAUNCH_BODY = `{"chain":"solana","as_of":"2026-12-09T12:00:00.000Z","mint":"${SOL}","entries":[${ENTRY("2026-12-08T03:00:00.000Z", '"peak_settled":true,"peak_multiple_24h":7.25')}],"next_cursor":null,${TAPE}}`
const TRADER_BODY = `{"chain":"solana","as_of":"2026-12-09T12:00:00.000Z","since":"2026-11-09T12:00:00.000Z","wallet":"${HOOD}","entries":[${ENTRY("2026-12-09T03:00:00.000Z", '"peak_settled":false,"peak_multiple_24h":null')},${ENTRY("2026-12-06T03:00:00.000Z", '"peak_settled":true,"peak_multiple_24h":null')}],"next_cursor":"eyJ3YWxsZXQiOiJ4In0",${TAPE}}`

describe("candle pit first-buyers", () => {
  test("--json is the route's body byte for byte, for a launch and for a trader's page", async () => {
    const cases: Array<[string[], string, string]> = [
      [["pit", "first-buyers", "--mint", SOL], `/v1/pit/first-buyers?mint=${SOL}`, LAUNCH_BODY],
      [
        ["pit", "first-buyers", "--trader", HOOD, "--chain", "solana", "--since", "2026-11-09", "--limit", "500"],
        `/v1/pit/first-buyers?wallet=${HOOD}&chain=solana&since=2026-11-09&limit=500`,
        TRADER_BODY,
      ],
      [
        ["pit", "first-buyers", "--trader", HOOD, "--at", "2026-12-09T12:00:00Z", "--cursor", "eyJ3YWxsZXQiOiJ4In0"],
        `/v1/pit/first-buyers?wallet=${HOOD}&as_of=2026-12-09T12%3A00%3A00Z&cursor=eyJ3YWxsZXQiOiJ4In0`,
        TRADER_BODY,
      ],
    ]
    for (const [argv, path, body] of cases) {
      const t = setup({ "/v1/pit/first-buyers": body })
      expect([argv, await run([...argv, "--json"], t.deps)]).toEqual([argv, 0])
      expect([argv, t.stdout.text]).toEqual([argv, `${body}\n`])
      expect([argv, requested(t.calls)]).toEqual([argv, [path]])
    }
  })

  test("the human view names each buyer, the peak once settled, the next page, and why an old peak is empty", async () => {
    const launch = setup({ "/v1/pit/first-buyers": LAUNCH_BODY })
    expect(await run(["pit", "first-buyers", "--mint", SOL], launch.deps)).toBe(0)
    for (const text of [SOL, HOOD, "7.25x", "2026-12-08 03:04:00Z", "full"])
      expect([text, launch.stdout.text.includes(text)]).toEqual([text, true])
    expect(launch.stdout.text).not.toContain("untracked")

    const trader = setup({ "/v1/pit/first-buyers": TRADER_BODY })
    expect(await run(["pit", "first-buyers", "--trader", HOOD], trader.deps)).toBe(0)
    for (const text of ["pending", "untracked", "--cursor eyJ3YWxsZXQiOiJ4In0", "2026-12-08 01:33 UTC"])
      expect([text, trader.stdout.text.includes(text)]).toEqual([text, true])
  })

  test("a malformed read is a usage error before any request", async () => {
    for (const argv of [
      ["pit", "first-buyers"],
      ["pit", "first-buyers", "--mint", SOL, "--trader", HOOD],
      ["pit", "first-buyers", "--mint", SOL, "--since", "2026-11-01"],
      ["pit", "first-buyers", "--mint", SOL, "--cursor", "abc"],
      ["pit", "first-buyers", "--trader", HOOD, "--limit", "0"],
      ["pit", "first-buyers", "--trader", HOOD, "--limit", "501"],
      ["pit", "first-buyers", "--trader", HOOD, "--chain", "base"],
      ["pit", "first-buyers", "--trader", HOOD, "--at", "yesterday"],
      ["pit", "first-buyers", "--trader", "0x1234"],
      ["pit", "first-buyers", "--trader", HOOD, SOL],
    ]) {
      const t = setup({})
      expect([argv, await run(argv, t.deps)]).toEqual([argv, 2])
      expect([argv, t.calls.length]).toEqual([argv, 0])
    }
  })
})
