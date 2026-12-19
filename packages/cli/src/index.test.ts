/**
 * `run()`: the dispatch entry. Covers unknown-command handling, `--version`, `--json` as a
 * generic renderer switch, and the cross-command secrecy guarantee (task-3-brief.md Step 1): a
 * fixture device token must never appear in captured output across an `auth login` + `keys
 * create` run, and the fixture API key appears exactly once (its one-time issuance display).
 */

import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GROUPS, HELP } from "./help"
import { buildRealDeps, NEVER_GUARDED, ROUTED_COMMANDS, ROUTED_SUBCOMMANDS, run } from "./index"
import { SecretStoreLockedError } from "./keychain"
import {
  createCapture,
  createFakeConfigStore,
  createFakeStore,
  createRoutedFetch,
  createTestDeps,
  jsonResponse,
} from "./test-support"
import { VAULT_ERROR_CODES } from "./vault/errors"
import { CLI_VERSION } from "./version"

describe("dispatch", () => {
  test("lab routes status, replay submit/get/cancel, runners, edges and export", async () => {
    expect(ROUTED_COMMANDS.has("lab")).toBe(true)
    expect(ROUTED_SUBCOMMANDS.lab).toEqual(["status", "replay", "runners", "edges", "export"])
    for (const [args, path, body] of [
      [["status"], "/status", { plan: "max", allowed: true, replays: {}, active_job_id: null }],
      [
        [
          "replay",
          "--definition",
          "x.json",
          "--from",
          "2026-10-25T00:00:00Z",
          "--to",
          "2026-10-26T00:00:00Z",
          "--fee-bps",
          "50",
          "--no-wait",
        ],
        "/replay",
        { job_id: 42 },
      ],
      [["replay", "get", "42"], "/replay/42", { job_id: 42, status: "running", result: null }],
      [["replay", "cancel", "42"], "/replay/42/cancel", { cancelled: true }],
      [["runners"], "/runners", { leaderboard: [] }],
      [["edges"], "/edges", { edges: [] }],
      [["export", "--ledger", "--days", "7"], "/ledger-export", { days: 7, rows: [], truncated: false }],
    ] as const) {
      const stdout = createCapture()
      const network = createRoutedFetch({ [`/v1/strategy-lab${path}`]: () => jsonResponse(200, body) })
      const deps = createTestDeps({
        fetch: network.fetch,
        stdout,
        env: { CANDLE_API_KEY: "cndl_live_lab_fixture" },
        readFile: async () => "{}",
      })
      expect(await run(["lab", ...args, "--json"], deps)).toBe(0)
      expect(JSON.parse(stdout.text)).toEqual(body)
      expect(network.unmatched).toEqual([])
      expect(network.calls).toHaveLength(1)
    }
  })

  test("signals routes health, scorecard, records, record, list, risk, scores, trade-calls, catalog and stream", async () => {
    expect(ROUTED_COMMANDS.has("signals")).toBe(true)
    expect(ROUTED_SUBCOMMANDS.signals).toEqual([
      "health",
      "scorecard",
      "records",
      "record",
      "list",
      "risk",
      "scores",
      "trade-calls",
      "catalog",
      "stream",
    ])
    const measure = "Measured record, not a forecast."
    for (const [args, path, body] of [
      [["health"], "/v1/signals/health", { ok: true, patterns: [], invariants: [], failures: [] }],
      [["scorecard"], "/v1/signals/scorecard", { run: null, cells: [], count: 0, measure }],
      [["scorecard", "--daily"], "/v1/public/scorecard", { date: "2026-11-12", rows: [], measure }],
      [["scorecard", "--date", "2026-11-12"], "/v1/public/scorecard/2026-11-12", { date: "2026-11-12", measure }],
      [["records", "--limit", "5"], "/v1/public/signal-records", { records: [], next_before: null, measure }],
      [["record", "pattern", "42"], "/v1/public/signal-records/pattern/42", { source: "pattern", measure }],
      [["list", "--chain", "solana", "--limit", "10"], "/v1/signals", { signals: [] }],
      [["risk", "--chain", "solana", "--pattern", "dev_dumped"], "/v1/signals/risk", { signals: [], count: 0 }],
      [["scores", "--chain", "solana", "--min-score", "0.7"], "/v1/signals/scores", { scores: [] }],
      [["trade-calls", "--status", "open"], "/v1/trade-signals", { signals: [] }],
      [["catalog", "--pattern", "confluence"], "/v1/signals/catalog", { catalog: [{ pattern: "confluence" }] }],
    ] as const) {
      const stdout = createCapture()
      const network = createRoutedFetch({ [path]: () => jsonResponse(200, body) })
      const deps = createTestDeps({
        fetch: network.fetch,
        stdout,
        env: { CANDLE_API_KEY: "cndl_live_signals_fixture" },
      })
      expect(await run(["signals", ...args, "--json"], deps)).toBe(0)
      expect(JSON.parse(stdout.text)).toEqual(body)
      expect(network.unmatched).toEqual([])
      expect(network.calls).toHaveLength(1)
      expect(network.calls[0]?.init.method).toBe("GET")
    }
  })

  test("preflight and intel route cleanly to hacc", async () => {
    expect(ROUTED_COMMANDS.has("preflight")).toBe(true)
    expect(ROUTED_COMMANDS.has("intel")).toBe(true)
    expect(ROUTED_COMMANDS.has("runners")).toBe(true)
    expect(ROUTED_SUBCOMMANDS.runners).toEqual(["top", "wallet", "recall", "rerank", "hours"])
    expect(ROUTED_SUBCOMMANDS.intel).toEqual([
      "prices",
      "tokens",
      "dev-trades",
      "risk",
      "trade-fee",
      "clusters",
      "wallet-clusters",
      "leaderboard",
      "token-pnl",
      "regime",
      "meta-clusters",
      "hood-equities",
      "hood-flows",
      "hood-venues",
      "hood-payer-bursts",
      "launch-marks",
      "holder-quality",
    ])
    const stdout = createCapture()
    const network = createRoutedFetch({
      "/v1/preflight/solana/MintA": () => jsonResponse(200, { chain: "solana", mint: "MintA", freshness_ms: 42 }),
    })
    const deps = createTestDeps({
      fetch: network.fetch,
      stdout,
      env: { CANDLE_API_KEY: "cndl_live_preflight_fixture" },
    })
    expect(await run(["preflight", "solana", "MintA", "--usd", "500", "--json"], deps)).toBe(0)
    expect(JSON.parse(stdout.text)).toEqual({ chain: "solana", mint: "MintA", freshness_ms: 42 })
    expect(network.unmatched).toEqual([])
  })

  test("an unknown top-level command names the offending token, then prints help, and exits 1", async () => {
    const stderr = createCapture()
    const code = await run(["frobnicate"], createTestDeps({ fetch: unusedFetch, stderr }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("Unknown command: frobnicate")
    expect(stderr.text.toLowerCase()).toContain("usage")
  })

  test("`--` stops global flag extraction: help and value-taking globals after it stay positionals", async () => {
    // `keys revoke -- --help` must reach keys revoke as the positional "--help", not print help.
    const help = createCapture()
    const helpErr = createCapture()
    const helpCode = await run(
      ["keys", "revoke", "--", "--help"],
      createTestDeps({ fetch: unusedFetch, stdout: help, stderr: helpErr }),
    )
    expect(helpCode).not.toBe(0)
    expect(help.text + helpErr.text).not.toContain("Usage: candle keys revoke <prefix|label>")

    // `--profile ghost` after `--` is two positionals (a usage error), not a profile selection.
    const profile = createCapture()
    const code = await run(
      ["keys", "revoke", "--", "--profile", "ghost"],
      createTestDeps({ fetch: unusedFetch, stderr: profile }),
    )
    expect(code).toBe(2)
    expect(profile.text).toContain("Usage: candle keys revoke <prefix|label>")
  })

  // The dispatch table and each command's subcommand map are plain objects, so a bare index
  // lookup finds Object.prototype's members: "toString" would route as a command word, and "keys
  // toString" would find a "handler" that is not one and call it. Every one of these is an
  // unknown command and has to read exactly like any other unknown word.
  test("a prototype member is an unknown command, not a routed one", async () => {
    const control = createCapture()
    expect(await run(["frobnicate"], createTestDeps({ fetch: unusedFetch, stderr: control }))).toBe(1)

    // An unknown COMMAND WORD reads exactly like any other unknown word, top level and all.
    for (const [argv, token] of [
      [["toString"], "toString"],
      [["constructor", "foo"], "constructor"],
    ] as const) {
      const stderr = createCapture()
      // unusedFetch throws, so this also pins that none of them pays for a verification request.
      expect(await run([...argv], createTestDeps({ fetch: unusedFetch, stderr }))).toBe(1)
      expect(stderr.text).toBe(control.text.replace("frobnicate", token))
    }

    // A prototype member in SUBCOMMAND position is the same refusal one level down: the pair is
    // named and the screen is that command's own topic (D1), not a handler that is not one being
    // found on Object.prototype and called.
    const keysControl = createCapture()
    expect(await run(["keys", "frobnicate"], createTestDeps({ fetch: unusedFetch, stderr: keysControl }))).toBe(1)
    const sub = createCapture()
    expect(await run(["keys", "toString"], createTestDeps({ fetch: unusedFetch, stderr: sub }))).toBe(1)
    expect(sub.text).toBe(keysControl.text.replace("frobnicate", "toString"))
    expect(sub.text).toContain("Unknown command: keys toString")
    expect(sub.text).toContain("candle keys:")
  })

  // `bunx github:candledottv/agentic candle auth login` resolves the bin by name and then hands
  // that same name to the CLI as its first argument. Both forms have to dispatch identically.
  test("a leading 'candle' token is dropped, so the bunx passthrough form dispatches like the bare form", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x" })

    const bare = createCapture()
    expect(await run(["keys", "list", "--json"], createTestDeps({ fetch, store, stdout: bare }))).toBe(0)

    const passthrough = createCapture()
    expect(await run(["candle", "keys", "list", "--json"], createTestDeps({ fetch, store, stdout: passthrough }))).toBe(
      0,
    )

    expect(passthrough.text).toBe(bare.text)
  })

  test("only ONE leading 'candle' is dropped: a second one is still an unknown command that names itself", async () => {
    const stderr = createCapture()
    const code = await run(["candle", "candle", "auth", "status"], createTestDeps({ fetch: unusedFetch, stderr }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("Unknown command: candle")
  })

  test("a bare 'candle' with nothing after it prints help alone, with no unknown-command line", async () => {
    const stderr = createCapture()
    const code = await run(["candle"], createTestDeps({ fetch: unusedFetch, stderr }))
    expect(code).toBe(1)
    expect(stderr.text).not.toContain("Unknown command")
    expect(stderr.text.toLowerCase()).toContain("usage")
  })

  test("no command at all prints help and exits 1", async () => {
    const stderr = createCapture()
    const code = await run([], createTestDeps({ fetch: unusedFetch, stderr }))
    expect(code).toBe(1)
    expect(stderr.text.length).toBeGreaterThan(0)
  })

  test("an unknown auth subcommand names the full command path and exits 1", async () => {
    const stderr = createCapture()
    const code = await run(["auth", "frobnicate"], createTestDeps({ fetch: unusedFetch, stderr }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("Unknown command: auth frobnicate")
  })

  test("a known command with NO subcommand prints help alone -- the command itself is not unknown", async () => {
    const stderr = createCapture()
    const code = await run(["keys"], createTestDeps({ fetch: unusedFetch, stderr }))
    expect(code).toBe(1)
    expect(stderr.text).not.toContain("Unknown command")
    expect(stderr.text.toLowerCase()).toContain("usage")
  })

  test("--version prints CLI_VERSION and nothing else meaningful, exit 0", async () => {
    const stdout = createCapture()
    const code = await run(["--version"], createTestDeps({ fetch: unusedFetch, stdout }))
    expect(code).toBe(0)
    expect(stdout.text.trim()).toBe(CLI_VERSION)
  })

  test("a routed command word after a stripped --version is a usage error naming --to", async () => {
    // `candle update --version cli-v0.6.0` is the shape someone reaches for straight after
    // reading install.sh, whose own pin flag IS --version. Global-flag stripping ate it: the CLI
    // printed its own version, exited 0 and updated nothing, which looks like success. The pin
    // flag is `--to`, and the mistake is answered rather than silently obeyed as something else.
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(
      ["update", "--version", "cli-v0.5.0"],
      createTestDeps({ fetch: unusedFetch, stdout, stderr }),
    )
    expect(code).toBe(2)
    expect(`${stdout.text}${stderr.text}`).toContain("candle update --to <tag>")
    // Not the version, which is what it used to print.
    expect(stdout.text.trim()).not.toBe(CLI_VERSION)
  })

  test("--help prints help and exits 0", async () => {
    const stdout = createCapture()
    const code = await run(["--help"], createTestDeps({ fetch: unusedFetch, stdout }))
    expect(code).toBe(0)
    expect(stdout.text.toLowerCase()).toContain("usage")
  })

  test("-h and -v are recognized aliases for --help and --version", async () => {
    const stdoutHelp = createCapture()
    expect(await run(["-h"], createTestDeps({ fetch: unusedFetch, stdout: stdoutHelp }))).toBe(0)
    expect(stdoutHelp.text.toLowerCase()).toContain("usage")

    const stdoutVersion = createCapture()
    expect(await run(["-v"], createTestDeps({ fetch: unusedFetch, stdout: stdoutVersion }))).toBe(0)
    expect(stdoutVersion.text.trim()).toBe(CLI_VERSION)
  })

  test("every global flag's description starts in the same column, --profile included", async () => {
    const stdout = createCapture()
    await run(["--help"], createTestDeps({ fetch: unusedFetch, stdout }))
    const globals = stdout.text
      .slice(stdout.text.indexOf("Global flags"), stdout.text.indexOf("Environment"))
      .split("\n")
    const columns = globals
      .filter((line) => line.startsWith("  --"))
      .map((line) => (line.match(/^ {2}.*? {2,}(?=\S)/) as RegExpMatchArray)[0].length)
    expect(columns.length).toBeGreaterThan(1)
    expect(new Set(columns).size).toBe(1)
  })

  test("--api-url with no value is a usage error naming the flag, exit 2 (fix round 1, item 13)", async () => {
    const stderr = createCapture()
    const code = await run(["doctor", "--api-url"], createTestDeps({ fetch: unusedFetch, stderr }))
    expect(code).toBe(2)
    expect(stderr.text).toContain("--api-url")
  })

  test("--json switches the renderer: keys list prints the raw JSON body instead of a table", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const stdout = createCapture()
    const code = await run(["keys", "list", "--json"], createTestDeps({ fetch, store, stdout }))
    expect(code).toBe(0)
    const parsed = JSON.parse(stdout.text)
    expect(parsed).toEqual({ success: true, tier: "free", keys: [] })
  })

  test("human mode (no --json) never prints a raw envelope for the same request", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const stdout = createCapture()
    await run(["keys", "list"], createTestDeps({ fetch, store, stdout }))
    expect(() => JSON.parse(stdout.text)).toThrow()
  })
})

describe("secrecy", () => {
  test("the fixture device token never appears in stdout or stderr across auth login + keys create; the fixture API key appears exactly once", async () => {
    const DEVICE_TOKEN = "cndl_dvc_SUPER_SECRET_FIXTURE_TOKEN_VALUE"
    const API_KEY = "ck_live_SUPER_SECRET_FIXTURE_KEY_VALUE"

    const { fetch } = createRoutedFetch({
      "/api/v1/agent/device/code": () =>
        jsonResponse(200, {
          deviceCode: "dc_abc123",
          userCode: "ABCD-1234",
          verificationUri: "https://candle.tv/dev/agent/device",
          verificationUriComplete: "https://candle.tv/dev/agent/device?code=ABCD-1234",
          expiresIn: 600,
          interval: 5,
        }),
      "/api/v1/agent/device/token": () =>
        jsonResponse(200, {
          deviceToken: DEVICE_TOKEN,
          tokenPrefix: "dvcpref1",
          apiKey: null,
          apiKeyError: "No delegated launch wallet on file",
        }),
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          key: API_KEY,
          keyPrefix: "ck_livenn",
          scopes: ["launch:write"],
          environment: "production",
        }),
    })

    const store = createFakeStore()
    // A real CLI session shares one config.json across separate invocations; login now creates a
    // profile and `keys create` has to resolve the SAME one (its device token lives under that
    // profile's namespaced ref since Task 5), so the fake config store is shared here the same
    // way `store` already is.
    const config = createFakeConfigStore()
    const stdoutLogin = createCapture()
    const stderrLogin = createCapture()
    const loginCode = await run(
      ["auth", "login", "--api-url", "https://api.alpha.candle.tv"],
      createTestDeps({ fetch, store, stdout: stdoutLogin, stderr: stderrLogin, ...config }),
    )
    expect(loginCode).toBe(0)

    const stdoutCreate = createCapture()
    const stderrCreate = createCapture()
    const createCode = await run(
      ["keys", "create"],
      createTestDeps({ fetch, store, stdout: stdoutCreate, stderr: stderrCreate, ...config }),
    )
    expect(createCode).toBe(0)

    const combined = stdoutLogin.text + stderrLogin.text + stdoutCreate.text + stderrCreate.text
    expect(combined).not.toContain(DEVICE_TOKEN)

    const occurrences = combined.split(API_KEY).length - 1
    expect(occurrences).toBe(1)
  })
})

describe("profiles at dispatch", () => {
  const keysRoute = { "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }) }

  test("--profile selects which stored device token a command uses", async () => {
    const { fetch, calls } = createRoutedFetch(keysRoute)
    const store = createFakeStore({
      "profile:staging:device_token": "cndl_dvc_staging",
      "profile:production:device_token": "cndl_dvc_prod",
    })
    const config = createFakeConfigStore({ profiles: { staging: {}, production: {} } })
    const code = await run(
      ["keys", "list", "--profile", "production", "--json"],
      createTestDeps({ fetch, store, ...config }),
    )
    expect(code).toBe(0)
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toContain("cndl_dvc_prod")
  })

  test("CANDLE_PROFILE selects the profile when no flag is given", async () => {
    const { fetch, calls } = createRoutedFetch(keysRoute)
    const store = createFakeStore({
      "profile:staging:device_token": "cndl_dvc_staging",
      "profile:production:device_token": "cndl_dvc_prod",
    })
    const config = createFakeConfigStore({ profiles: { staging: {}, production: {} } })
    const code = await run(
      ["keys", "list", "--json"],
      createTestDeps({ fetch, store, env: { CANDLE_PROFILE: "staging" }, ...config }),
    )
    expect(code).toBe(0)
    expect((calls[0]?.init.headers as Record<string, string>).authorization).toContain("cndl_dvc_staging")
  })

  test("several profiles and nothing selected refuses before any request, exit 1, naming them", async () => {
    const stderr = createCapture()
    const config = createFakeConfigStore({ profiles: { staging: {}, production: {} } })
    const code = await run(["keys", "list"], createTestDeps({ fetch: unusedFetch, stderr, ...config }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("staging")
    expect(stderr.text).toContain("production")
    expect(stderr.text).toContain("--profile")
  })

  // Both refusals below happen at dispatch, before any command owns the output stream. Under
  // --json they still have to keep the CLI's contract with agents: exactly one JSON value on
  // stdout, stderr reserved for diagnostics. They used to write a bare sentence to stderr and
  // leave stdout empty, so a --json caller got an unparseable exit 1.
  test("--json: an unresolved profile is an envelope on stdout, with nothing on stderr", async () => {
    const config = createFakeConfigStore({ profiles: { staging: {}, production: {} } })
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(
      ["keys", "list", "--json"],
      createTestDeps({ fetch: unusedFetch, stdout, stderr, ...config }),
    )
    expect(code).toBe(1)
    const parsed = JSON.parse(stdout.text)
    expect(parsed.ok).toBe(false)
    expect(parsed.code).toBe("PROFILE_UNRESOLVED")
    expect(`${parsed.message} ${parsed.suggestion}`).toContain("staging")
    expect(stderr.text).toBe("")
  })

  test("--json: auth login's invalid CANDLE_PROFILE is a USAGE envelope on stdout, exit 2", async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(
      ["auth", "login", "--no-browser", "--json"],
      createTestDeps({
        fetch: unusedFetch,
        stdout,
        stderr,
        env: { CANDLE_PROFILE: "bad name" },
        ...createFakeConfigStore({}),
      }),
    )
    expect(code).toBe(2)
    const parsed = JSON.parse(stdout.text)
    expect(parsed.ok).toBe(false)
    expect(parsed.code).toBe("USAGE")
    expect(parsed.message).toContain("Invalid profile name")
    expect(stderr.text).toBe("")
  })

  // Every shape resolveProfileName can refuse with, pinned to the byte: splitFix cuts these into
  // a message and a suggestion for the envelope, and writeLocalFailure has to put the very same
  // separator back -- a newline before a list, a single space before a " Run: ..." tail.
  test("human mode is unchanged: every resolution refusal is the same text on stderr", async () => {
    const named = createFakeConfigStore({
      activeProfile: "staging",
      profiles: { staging: { account: "ACC1" }, production: {} },
    })
    const namedOut = createCapture()
    const namedErr = createCapture()
    await run(
      ["keys", "list", "--profile", "gone"],
      createTestDeps({ fetch: unusedFetch, stdout: namedOut, stderr: namedErr, ...named }),
    )
    expect(namedOut.text).toBe("")
    expect(namedErr.text).toBe(
      ['No profile named "gone".', "Profiles on this machine:", "  staging (active)  ACC1", "  production", ""].join(
        "\n",
      ),
    )

    // With no profiles at all there is no list to print, and the fix sits on the same line.
    const emptyOut = createCapture()
    const emptyErr = createCapture()
    await run(
      ["keys", "list", "--profile", "gone"],
      createTestDeps({ fetch: unusedFetch, stdout: emptyOut, stderr: emptyErr, ...createFakeConfigStore({}) }),
    )
    expect(emptyOut.text).toBe("")
    expect(emptyErr.text).toBe('No profile named "gone". Run: candle auth login --profile gone\n')

    const severalOut = createCapture()
    const severalErr = createCapture()
    await run(
      ["keys", "list"],
      createTestDeps({
        fetch: unusedFetch,
        stdout: severalOut,
        stderr: severalErr,
        ...createFakeConfigStore({ profiles: { staging: {}, production: {} } }),
      }),
    )
    expect(severalOut.text).toBe("")
    expect(severalErr.text).toBe(
      [
        "Several profiles exist and none is selected. Pick one with --profile <name> or CANDLE_PROFILE=<name>:",
        "  staging",
        "  production",
        "",
      ].join("\n"),
    )
  })

  test("auth login with an invalid CANDLE_PROFILE is a usage error before any request", async () => {
    const stderr = createCapture()
    const code = await run(
      ["auth", "login", "--no-browser"],
      createTestDeps({ fetch: unusedFetch, stderr, env: { CANDLE_PROFILE: "bad name" }, ...createFakeConfigStore({}) }),
    )
    expect(code).toBe(2)
    expect(stderr.text).toContain("Invalid profile name")
  })

  test("the profile's apiUrl is used, and --api-url / CANDLE_API_URL still beat it", async () => {
    const { fetch, calls } = createRoutedFetch(keysRoute)
    const store = createFakeStore({ "profile:staging:device_token": "t" })
    const config = createFakeConfigStore({ profiles: { staging: { apiUrl: "https://staging.api.candle.tv" } } })
    await run(["keys", "list", "--json"], createTestDeps({ fetch, store, ...config }))
    expect(calls[0]?.url.startsWith("https://staging.api.candle.tv/")).toBe(true)
    await run(
      ["keys", "list", "--json", "--api-url", "https://other.example"],
      createTestDeps({ fetch, store, ...config }),
    )
    expect(calls[1]?.url.startsWith("https://other.example/")).toBe(true)
  })

  test("a pre-profile install is migrated silently: profile 'default', secrets copied, old refs kept", async () => {
    const { fetch } = createRoutedFetch(keysRoute)
    const store = createFakeStore({ device_token: "cndl_dvc_old", api_key: "ck_live_old" })
    const config = createFakeConfigStore({
      apiUrl: "https://staging.api.candle.tv",
      deviceTokenPrefix: "RMe25DjO",
      keyPrefix: "8I0CZztp",
    })
    const stdout = createCapture()
    const code = await run(["keys", "list", "--json"], createTestDeps({ fetch, store, stdout, ...config }))
    expect(code).toBe(0)
    const after = await config.readConfig()
    expect(after.activeProfile).toBe("default")
    expect(after.profiles?.default).toEqual({
      apiUrl: "https://staging.api.candle.tv",
      deviceTokenPrefix: "RMe25DjO",
      keyPrefix: "8I0CZztp",
    })
    expect(after.deviceTokenPrefix).toBe("RMe25DjO")
    expect(await store.get("profile:default:device_token")).toBe("cndl_dvc_old")
    expect(await store.get("profile:default:api_key")).toBe("ck_live_old")
    expect(await store.get("device_token")).toBe("cndl_dvc_old")
    expect(stdout.text).not.toContain("migrat")
  })

  test("--version and --help never touch the config, so they work with an unresolvable profile set", async () => {
    const config = createFakeConfigStore({ profiles: { a: {}, b: {} } })
    const stdout = createCapture()
    expect(await run(["--version"], createTestDeps({ fetch: unusedFetch, stdout, ...config }))).toBe(0)
    expect(stdout.text.trim()).toBe(CLI_VERSION)
  })
})

describe("wallet is an alias of wallets", () => {
  // `wallets` is released and referenced by docs, skills and the MCP surface, so `wallet` is an
  // alias RESOLVED to the canonical `wallets` before routing -- not a rename. Same command, same
  // subcommands, same guard.
  const walletRoutes = () => ({
    "/api/v1/agent/wallets/embedded": () =>
      jsonResponse(200, {
        success: true,
        wallets: { solana: { address: "So1anaAddr", delegated: true }, evm: null },
      }),
    "/api/v1/agent/wallets": () =>
      jsonResponse(200, {
        success: true,
        page: [{ _id: "lw_listed01", address: "0xLinked", chain: "evm", label: "my wallet" }],
        isDone: true,
        continueCursor: null,
      }),
  })

  test("bare `candle wallet` prints exactly what `candle wallets` prints", async () => {
    const walletsOut = createCapture()
    const walletsCode = await run(
      ["wallets"],
      createTestDeps({
        fetch: createRoutedFetch(walletRoutes()).fetch,
        store: createFakeStore({ api_key: "ck_live_x" }),
        stdout: walletsOut,
      }),
    )
    const walletOut = createCapture()
    const walletCode = await run(
      ["wallet"],
      createTestDeps({
        fetch: createRoutedFetch(walletRoutes()).fetch,
        store: createFakeStore({ api_key: "ck_live_x" }),
        stdout: walletOut,
      }),
    )
    expect(walletsCode).toBe(0)
    expect(walletCode).toBe(0)
    expect(walletOut.text).toBe(walletsOut.text)
    expect(walletOut.text).toContain("So1anaAddr")
  })

  test("`candle wallet import` reaches walletsImport, with the same usage error as `candle wallets import`", async () => {
    // evm without --address is walletsImport's OWN usage error, printed before any key prompt or
    // request. If `wallet import` failed to resolve to `wallets import` it would instead reach the
    // unknown-command path and print "Unknown command: wallet ...", so byte-equality proves the sub.
    const walletsErr = createCapture()
    const walletsCode = await run(
      ["wallets", "import", "--chain", "evm"],
      createTestDeps({ fetch: unusedFetch, store: createFakeStore({ api_key: "ck_live_x" }), stderr: walletsErr }),
    )
    const walletErr = createCapture()
    const walletCode = await run(
      ["wallet", "import", "--chain", "evm"],
      createTestDeps({ fetch: unusedFetch, store: createFakeStore({ api_key: "ck_live_x" }), stderr: walletErr }),
    )
    expect(walletsCode).toBe(2)
    expect(walletCode).toBe(2)
    expect(walletErr.text).toBe(walletsErr.text)
    expect(walletErr.text).toContain("candle wallets import --chain evm --address")
  })

  test("`candle wallet bogus` is the same usage error as `candle wallets bogus`", async () => {
    // `wallets` has a bare form, so `wallets bogus` reaches it with `bogus` as an unexpected
    // argument (exit 2) rather than the unknown-command path. What matters is that the alias lands
    // on the very same handler and produces byte-identical output.
    const walletsErr = createCapture()
    const walletsCode = await run(["wallets", "bogus"], createTestDeps({ fetch: unusedFetch, stderr: walletsErr }))
    const walletErr = createCapture()
    const walletCode = await run(["wallet", "bogus"], createTestDeps({ fetch: unusedFetch, stderr: walletErr }))
    expect(walletsCode).toBe(2)
    expect(walletCode).toBe(2)
    expect(walletErr.text).toBe(walletsErr.text)
    expect(walletErr.text).toContain("Unexpected argument: bogus")
  })
})

describe("the account guard at dispatch", () => {
  const guarded = () =>
    createFakeConfigStore({
      activeProfile: "staging",
      profiles: { staging: { apiUrl: "https://staging.api.candle.tv", account: "CACHED1" } },
    })
  const store = () => createFakeStore({ "profile:staging:device_token": "d", "profile:staging:api_key": "k" })

  test("a mismatched account refuses an authenticated command before it runs, exit 1", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/wallets/embedded": () => jsonResponse(200, { success: true, account: "OTHER22" }),
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }),
    })
    const stderr = createCapture()
    const code = await run(["keys", "list"], createTestDeps({ fetch, store: store(), stderr, ...guarded() }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("OTHER22")
    expect(calls.some((c) => c.url.includes("/agent/keys"))).toBe(false)
  })

  test("--json: the refusal is an envelope on stdout, with nothing on stderr", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/wallets/embedded": () => jsonResponse(200, { success: true, account: "OTHER22" }),
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }),
    })
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(
      ["keys", "list", "--json"],
      createTestDeps({ fetch, store: store(), stdout, stderr, ...guarded() }),
    )
    expect(code).toBe(1)
    const parsed = JSON.parse(stdout.text)
    expect(parsed.ok).toBe(false)
    expect(parsed.code).toBe("ACCOUNT_MISMATCH")
    expect(parsed.message).toContain("OTHER22")
    expect(parsed.suggestion).toContain("candle profile use staging")
    expect(stderr.text).toBe("")
  })

  // The wording is guard.ts's, and routing it through render.ts must not have moved a byte of it.
  test("human mode is unchanged: the sentence naming both accounts, then the three repairs", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/wallets/embedded": () => jsonResponse(200, { success: true, account: "OTHER22" }),
    })
    const stdout = createCapture()
    const stderr = createCapture()
    await run(["keys", "list"], createTestDeps({ fetch, store: store(), stdout, stderr, ...guarded() }))
    expect(stdout.text).toBe("")
    expect(stderr.text).toBe(
      [
        "Refusing: profile staging expects account CACHED1 but its stored key belongs to OTHER22.",
        "If that key was legitimately re-issued: candle profile use staging",
        "To re-authenticate: candle auth login --profile staging",
        "To proceed once without the check: --no-verify-account",
        "",
      ].join("\n"),
    )
  })

  test("--no-verify-account runs the command without the check", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }),
    })
    const code = await run(
      ["keys", "list", "--no-verify-account", "--json"],
      createTestDeps({ fetch, store: store(), ...guarded() }),
    )
    expect(code).toBe(0)
    expect(calls.some((c) => c.url.includes("/wallets/embedded"))).toBe(false)
  })

  test("hacc reads send no Candle request; a backtest, a replay and a slice going live keep the check", async () => {
    const haccStore = () => createFakeStore({ "profile:staging:api_key": "cndl_live_guard_fixture" })
    const reads: Array<[string[], string, unknown]> = [
      [["signals", "health"], "/v1/signals/health", { ok: true, patterns: [], invariants: [], failures: [] }],
      [["signals", "scorecard"], "/v1/signals/scorecard", { run: null, cells: [], count: 0 }],
      [["slices", "list"], "/v1/slices", { slices: [] }],
      [["groups", "list"], "/v1/groups", { groups: [] }],
      [["intel", "regime", "--history"], "/v1/market/regime/history", { snapshots: [] }],
      [["lab", "status"], "/v1/strategy-lab/status", { plan: "pro", allowed: true, replays: {} }],
    ]
    for (const [argv, path, body] of reads) {
      const { fetch, calls } = createRoutedFetch({ [path]: () => jsonResponse(200, body) })
      expect(await run([...argv, "--json"], createTestDeps({ fetch, store: haccStore(), ...guarded() }))).toBe(0)
      expect(calls.map((c) => new URL(c.url).pathname)).toEqual([path])
    }
    for (const argv of [
      [
        "slices",
        "backtest",
        "7",
        "--from",
        "2026-12-01T00:00:00Z",
        "--to",
        "2026-12-02T00:00:00Z",
        "--max-hold-hours",
        "24",
      ],
      ["slices", "live", "7"],
      ["lab", "replay", "get", "41"],
    ]) {
      const { fetch, calls } = createRoutedFetch({
        "/api/v1/agent/wallets/embedded": () => jsonResponse(200, { success: true, account: "OTHER22" }),
      })
      expect(await run(argv, createTestDeps({ fetch, store: haccStore(), ...guarded() }))).toBe(1)
      expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/v1/agent/wallets/embedded"])
    }
  })

  test("an unreachable API warns on stderr and the command still runs", async () => {
    let first = true
    const fetch = (async (url: string) => {
      if (String(url).includes("/wallets/embedded") && first) {
        first = false
        throw new Error("ECONNREFUSED")
      }
      return jsonResponse(200, { success: true, tier: "free", keys: [] })
      // `typeof globalThis.fetch`, not `typeof fetch`: this const is itself named `fetch`, so the
      // bare form would be a self-reference and infer `any`.
    }) as unknown as typeof globalThis.fetch
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(
      ["keys", "list", "--json"],
      createTestDeps({ fetch, store: store(), stdout, stderr, ...guarded() }),
    )
    expect(code).toBe(0)
    expect(stderr.text).toContain("Could not verify")
    // The warning is a diagnostic and stays on stderr in BOTH modes: under --json stdout carries
    // exactly one JSON value, the command's own.
    expect(JSON.parse(stdout.text)).toEqual({ success: true, tier: "free", keys: [] })
  })

  // The exempt commands (NEVER_GUARDED in index.ts), each run against the very fixture that
  // refuses `keys list` above: cached account CACHED1, live account OTHER22. Every one of these
  // fails if its exemption is removed, which is the point -- an operator holding a mismatch must
  // keep the commands that show it and fix it.
  const mismatched = {
    "/api/v1/agent/wallets/embedded": () =>
      jsonResponse(200, {
        success: true,
        account: "OTHER22",
        wallets: { solana: { address: "abc", delegated: true }, evm: null },
      }),
  }

  test("auth login is never guarded: re-authenticating the profile is how a moved key gets fixed", async () => {
    const { fetch } = createRoutedFetch({
      ...mismatched,
      "/api/v1/agent/device/code": () =>
        jsonResponse(200, {
          deviceCode: "dc_abc123",
          userCode: "ABCD-1234",
          verificationUri: "https://candle.tv/dev/agent/device",
          verificationUriComplete: "https://candle.tv/dev/agent/device?code=ABCD-1234",
          expiresIn: 600,
          interval: 5,
        }),
      "/api/v1/agent/device/token": () =>
        jsonResponse(200, {
          deviceToken: "cndl_dvc_fresh",
          tokenPrefix: "dvcprofl",
          apiKey: { key: "ck_live_fresh", keyPrefix: "ck_livepr", embeddedWallet: "denied", scopes: ["launch:write"] },
        }),
    })
    const secrets = store()
    const stderr = createCapture()
    const code = await run(
      ["auth", "login", "--no-browser"],
      createTestDeps({ fetch, store: secrets, stderr, ...guarded() }),
    )
    expect(code).toBe(0)
    expect(stderr.text).not.toContain("Refusing")
    // The credentials the login just filed, which a refusal would have prevented it from writing.
    expect(await secrets.get("profile:staging:device_token")).toBe("cndl_dvc_fresh")
    expect(await secrets.get("profile:staging:api_key")).toBe("ck_live_fresh")
  })

  test("auth status is never guarded: reading the live account is how a mismatch gets seen", async () => {
    const { fetch } = createRoutedFetch({
      ...mismatched,
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }),
      "/api/v1/agent/tier": () => jsonResponse(200, { success: true, tier: "free" }),
    })
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(["auth", "status"], createTestDeps({ fetch, store: store(), stdout, stderr, ...guarded() }))
    expect(code).toBe(0)
    expect(stderr.text).not.toContain("Refusing")
    // It reports the LIVE account, which is the whole reason it must not be refused.
    expect(stdout.text).toContain("OTHER22")
  })

  test("auth logout is never guarded, and still revokes the stored key with the credential it names", async () => {
    const { fetch, calls } = createRoutedFetch({
      ...mismatched,
      "/api/v1/agent/keys/ck_livepr": () => jsonResponse(200, { success: true }),
    })
    const config = createFakeConfigStore({
      activeProfile: "staging",
      profiles: { staging: { apiUrl: "https://staging.api.candle.tv", account: "CACHED1", keyPrefix: "ck_livepr" } },
    })
    const stderr = createCapture()
    const code = await run(["auth", "logout"], createTestDeps({ fetch, store: store(), stderr, ...config }))
    expect(code).toBe(0)
    expect(stderr.text).not.toContain("Refusing")
    expect(calls.some((c) => c.url.endsWith("/api/v1/agent/keys/ck_livepr") && c.init.method === "DELETE")).toBe(true)
  })

  test("doctor is never guarded: it is the command the mismatch is diagnosed with", async () => {
    const { fetch } = createRoutedFetch({
      ...mismatched,
      "/api/v1/status": () => jsonResponse(200, { api: "ok" }),
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, keys: [], tier: "free" }),
      "/api/v1/agent/wallets/trading": () => jsonResponse(200, { success: true }),
      "/api/v1/agent/tier": () => jsonResponse(200, { success: true, tier: "free" }),
    })
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(["doctor"], createTestDeps({ fetch, store: store(), stdout, stderr, ...guarded() }))
    expect(code).toBe(0)
    expect(stderr.text).not.toContain("Refusing")
    expect(stdout.text).toContain("✓ Runtime version")
  })

  test("profile commands are never guarded, and make no verification call at all", async () => {
    // Protected twice over: dispatch resolves no profile for `profile *` (so the guard would
    // skip at "no profile" even if it ran), and NEVER_GUARDED exempts the word. The behaviour
    // below therefore cannot distinguish the two, so the rule itself is asserted as well: an
    // exemption that holds only by accident of resolution would break the day `profile use`
    // wanted a resolved `ctx.profile`.
    expect(NEVER_GUARDED.has("profile")).toBe(true)
    const { fetch, calls } = createRoutedFetch(mismatched)
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(["profile", "list"], createTestDeps({ fetch, store: store(), stdout, stderr, ...guarded() }))
    expect(code).toBe(0)
    expect(calls).toHaveLength(0)
    expect(stderr.text).toBe("")
  })

  // An invocation dispatch is about to answer with usage has no identity to verify: the guard's
  // request would be spent on a command that never runs. The three cases below all sit on the
  // fixture that refuses `keys list`, so a guard that still ran would refuse them instead.
  test("an unknown subcommand prints usage without paying for a verification request", async () => {
    const { fetch, calls } = createRoutedFetch(mismatched)
    const stderr = createCapture()
    const code = await run(["keys", "bogus"], createTestDeps({ fetch, store: store(), stderr, ...guarded() }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("Unknown command: keys bogus")
    expect(stderr.text).not.toContain("Refusing")
    expect(calls).toHaveLength(0)
  })

  test("a command word with no subcommand prints usage without paying for a verification request", async () => {
    const { fetch, calls } = createRoutedFetch(mismatched)
    const stderr = createCapture()
    const code = await run(["keys"], createTestDeps({ fetch, store: store(), stderr, ...guarded() }))
    expect(code).toBe(1)
    expect(stderr.text).not.toContain("Unknown command")
    expect(stderr.text.toLowerCase()).toContain("usage")
    expect(calls).toHaveLength(0)
  })

  test("mcp --read-only is not guarded: it launches with no key at all, so it acts as no account", async () => {
    const { fetch, calls } = createRoutedFetch(mismatched)
    const starts: Record<string, string | undefined>[] = []
    const stderr = createCapture()
    const code = await run(
      ["mcp", "--read-only"],
      createTestDeps({
        fetch,
        store: store(),
        stderr,
        runMcpServer: async (env) => {
          starts.push(env)
        },
        ...guarded(),
      }),
    )
    expect(code).toBe(0)
    expect(stderr.text).not.toContain("Refusing")
    expect(calls).toHaveLength(0)
    expect(starts).toHaveLength(1)
  })

  test("mcp --print-config stays guarded: the block it prints launches a server WITH the key", async () => {
    const { fetch, calls } = createRoutedFetch(mismatched)
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(
      ["mcp", "--print-config"],
      createTestDeps({ fetch, store: store(), stdout, stderr, ...guarded() }),
    )
    expect(code).toBe(1)
    expect(stderr.text).toContain("OTHER22")
    expect(stdout.text).toBe("")
    expect(calls).toHaveLength(1)
  })

  // The two flags together print the block for a launch that carries NO key, so there is still no
  // identity to verify: what --print-config is guarded for is the key the printed command would
  // run with, not the printing.
  test("mcp --print-config --read-only is not guarded: the block it prints is a keyless launch", async () => {
    const { fetch, calls } = createRoutedFetch(mismatched)
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(
      ["mcp", "--print-config", "--read-only"],
      createTestDeps({ fetch, store: store(), stdout, stderr, ...guarded() }),
    )
    expect(code).toBe(0)
    expect(stderr.text).not.toContain("Refusing")
    expect(calls).toHaveLength(0)
    expect(JSON.parse(stdout.text).mcpServers.candle.args).toEqual([
      "/usr/local/lib/node_modules/@candledottv/cli/dist/index.js",
      "mcp",
      "--read-only",
    ])
  })

  // `wallets` with no subcommand is not a usage error: it IS a command, and an authenticated one.
  // Skipping the guard for it (its subcommands are import and revoke, neither of them typed here)
  // would run it as whatever account the stored key belongs to.
  test("bare wallets is a command in its own right, so it stays guarded", async () => {
    const { fetch, calls } = createRoutedFetch(mismatched)
    const stderr = createCapture()
    const code = await run(["wallets"], createTestDeps({ fetch, store: store(), stderr, ...guarded() }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("OTHER22")
    expect(calls).toHaveLength(1)
  })

  // The `wallet` alias resolves to `wallets` BEFORE the guard reads the command word, so it is a
  // guarded identity command exactly as `wallets` is: a mismatched profile refuses it the same way.
  test("the wallet alias stays guarded: a mismatched profile refuses `candle wallet` too", async () => {
    const { fetch, calls } = createRoutedFetch(mismatched)
    const stderr = createCapture()
    const code = await run(["wallet"], createTestDeps({ fetch, store: store(), stderr, ...guarded() }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("OTHER22")
    expect(calls).toHaveLength(1)
  })

  test("setup stays guarded: it skips login when credentials exist, then acts as whoever they belong to", async () => {
    const { fetch, calls } = createRoutedFetch(mismatched)
    const stderr = createCapture()
    const code = await run(["setup"], createTestDeps({ fetch, store: store(), stderr, ...guarded() }))
    expect(code).toBe(1)
    expect(stderr.text).toContain("OTHER22")
    expect(calls).toHaveLength(1)
  })

  /**
   * T4 (spec 0.11.1). The RENDERED top level, as against the data drift T1 checks in
   * help.drift.test.ts: a group can silently drop a word without T1 noticing, because the word
   * would still be in `HELP`. This is what notices.
   */
  test("T4: the top level lists every command word exactly once, under the six groups, with ENVIRONMENT", async () => {
    const stdout = createCapture()
    expect(await run(["--help"], createTestDeps({ fetch: unusedFetch, stdout, columns: { stdout: 80 } }))).toBe(0)
    const text = stdout.text

    // The rows live between the first group heading and the global flags block. Bounding the scan
    // matters: `  --profile <name>` below it starts a row too, and is not a command word.
    const region = text.slice(
      text.indexOf(`\n${GROUPS[0]}\n`, text.indexOf("Usage:")),
      text.indexOf("\nGlobal flags\n"),
    )
    const rowWords = region
      .split("\n")
      .map((line) => line.match(/^ {2}(\S+)/)?.[1])
      .filter((word): word is string => word !== undefined)
    const displayed = Object.entries(HELP).map(([word, topic]) => topic.display ?? word)
    expect([...rowWords].sort()).toEqual([...displayed].sort())
    // Exactly once each: a word listed under two groups would pass the sort above only if another
    // were missing, but saying it directly is what makes the failure readable.
    expect(new Set(rowWords).size).toBe(rowWords.length)

    let previous = -1
    for (const group of GROUPS) {
      const at = text.indexOf(`\n${group}\n`)
      expect(at).toBeGreaterThan(previous)
      previous = at
    }
    // The section whose absence stranded the operator in BE-235's item 4.
    expect(text).toContain("\nEnvironment\n")
    expect(text).toContain("CANDLE_CONFIG_DIR")
  })

  /**
   * T5. The two ways of asking for one command's help are the same screen, for every routed word.
   * The several-profiles half is the point of D1's early dispatch: `--help` short-circuits before
   * profile resolution and always has, so without it `vault --help` would work on that machine
   * and `help vault` would not, and this test would be comparing one screen against a refusal.
   */
  test("T5: `<word> --help` and `help <word>` are one screen, and both answer with no profile selected", async () => {
    for (const word of ROUTED_COMMANDS) {
      const display = HELP[word]?.display ?? word
      const viaFlag = createCapture()
      expect(await run([word, "--help"], createTestDeps({ fetch: unusedFetch, stdout: viaFlag }))).toBe(0)
      const viaWord = createCapture()
      expect(await run(["help", word], createTestDeps({ fetch: unusedFetch, stdout: viaWord }))).toBe(0)

      expect(viaWord.text).toBe(viaFlag.text)
      expect(viaFlag.text.startsWith(`candle ${display}:`)).toBe(true)
      for (const subcommand of ROUTED_SUBCOMMANDS[word] ?? []) {
        // At the start of a row, not merely somewhere in the prose.
        expect(viaFlag.text).toMatch(new RegExp(`^ {2}${subcommand}(?:\\s|$)`, "m"))
      }
    }

    // index.test.ts's own several-profiles fixture: any routed word that reaches profile
    // resolution is PROFILE_UNRESOLVED here.
    for (const argv of [["help"], ["help", "vault"], ["vault", "--help"], ["completion", "zsh"]]) {
      const stdout = createCapture()
      const stderr = createCapture()
      const code = await run(
        argv,
        createTestDeps({
          fetch: unusedFetch,
          stdout,
          stderr,
          ...createFakeConfigStore({ profiles: { staging: {}, production: {} } }),
        }),
      )
      expect([argv.join(" "), code]).toEqual([argv.join(" "), 0])
      expect(stdout.text.length).toBeGreaterThan(0)
      expect(stderr.text).not.toContain("Several profiles")
      expect(stdout.text).not.toContain("PROFILE_UNRESOLVED")
    }
  })

  /** T6. A routing failure prints the NEAREST topic, which is the screen listing what was meant. */
  test("T6: a routing failure prints the nearest topic, on stderr, exit 1", async () => {
    // A known word with no bare form and no subcommand typed: nothing to be wrong about, so the
    // topic alone. This is index.test.ts:100's meaning, one screen narrower.
    const bare = createCapture()
    expect(await run(["vault"], createTestDeps({ fetch: unusedFetch, stderr: bare }))).toBe(1)
    expect(bare.text).not.toContain("Unknown command")
    expect(bare.text).toContain("candle vault:")

    const badSub = createCapture()
    expect(await run(["vault", "bogus"], createTestDeps({ fetch: unusedFetch, stderr: badSub }))).toBe(1)
    expect(badSub.text).toContain("Unknown command: vault bogus")
    expect(badSub.text).toContain("candle vault:")
    // The whole surface is what it used to print. It does not any more.
    expect(badSub.text).not.toContain("Start here")

    for (const argv of [["bogus"], ["help", "bogus"]]) {
      const stderr = createCapture()
      expect(await run(argv, createTestDeps({ fetch: unusedFetch, stderr }))).toBe(1)
      expect(stderr.text).toContain("Unknown command: bogus")
      expect(stderr.text).toContain("Start here")
    }

    // Same fixture as T5: `help bogus` is still the unknown-command path, not a profile refusal.
    const stdout = createCapture()
    const stderr = createCapture()
    expect(
      await run(
        ["help", "bogus"],
        createTestDeps({
          fetch: unusedFetch,
          stdout,
          stderr,
          ...createFakeConfigStore({ profiles: { staging: {}, production: {} } }),
        }),
      ),
    ).toBe(1)
    expect(stderr.text).toContain("Unknown command: bogus")
    expect(stderr.text).not.toContain("Several profiles")
  })

  /**
   * T14 (D6). The 0.10.0 tombstones are gone, both pieces. Removing the help rows alone would
   * have left two reachable, undocumented handlers, which is the worse half-state: the drift test
   * accepts a routed command with no row, but not a row that does not route.
   */
  test("T14: wallet generate and wallet export answer exactly as any other word after wallet does", async () => {
    // The spec's D6 predicts `Unknown command: wallets generate` + the wallets topic, exit 1.
    // That is not reachable here and the implementation does not fake it: `wallets` has a BARE
    // form, so dispatch hands it every token after the word and `unknownCommand` is never
    // reached -- which is why `candle wallet bogus` has always been `Unexpected argument`, exit
    // 2, and still is. Making the two removed words exit 1 would mean changing that refusal for
    // every word after `wallet`, and the spec's own section 1.1 freezes exit codes. So the
    // tombstone is what goes, and these two become indistinguishable from any other stray word,
    // which is the outcome D6 actually asks for. `control` is what "indistinguishable" means.
    const control = createCapture()
    expect(await run(["wallet", "bogus"], createTestDeps({ fetch: unusedFetch, stderr: control }))).toBe(2)

    for (const argv of [
      ["wallet", "generate"],
      ["wallets", "export"],
    ]) {
      const stdout = createCapture()
      const stderr = createCapture()
      expect([argv.join(" "), await run(argv, createTestDeps({ fetch: unusedFetch, stdout, stderr }))]).toEqual([
        argv.join(" "),
        2,
      ])
      expect(stderr.text).toBe(control.text.replace("bogus", argv[1] as string))
      // The tombstone's wording and its typed code are what is being retired.
      expect(stderr.text).not.toContain("was removed in CLI 0.10.0")
      expect(stderr.text).not.toContain("cli-v0.9.2")
      expect(stdout.text).toBe("")
    }

    // Under --json too: the envelope carries USAGE, never the retired code.
    const jsonOut = createCapture()
    expect(await run(["wallets", "export", "--json"], createTestDeps({ fetch: unusedFetch, stdout: jsonOut }))).toBe(2)
    expect(JSON.parse(jsonOut.text)).toMatchObject({ ok: false, code: "USAGE" })

    // A code nothing throws is a code nothing can be tested against (vault/errors.ts's own rule).
    expect([...VAULT_ERROR_CODES]).not.toContain("COMMAND_REMOVED")
    expect(existsSync(join(import.meta.dir, "commands", "wallets-removed.ts"))).toBe(false)
  })
})

/**
 * The real `Deps`, which every other test in the suite replaces with fakes. That is the right
 * default -- nothing here should touch a keychain or the filesystem to check a command's logic --
 * but it left the real implementations of the update path untested: the seam that must stay
 * unset, and a write whose two guarantees (mode 0755, refuse an existing path) are the reason a
 * downloaded binary can be renamed over the running one at all.
 *
 * `buildRealDeps` constructs objects and reads process fields; it opens nothing and prompts for
 * nothing, so calling it here is safe.
 */
describe("the real deps", () => {
  test("leave the verifier seam unset, so update uses the compiled-in verifier", async () => {
    const deps = await buildRealDeps()
    // `deps.verify` exists for the update tests to stub. If the real deps ever filled it in,
    // `update` would silently verify with something other than release-verify.ts.
    expect(deps.verify).toBeUndefined()
  })

  test("writeBytes writes mode 0755 and refuses a path that already exists", async () => {
    const deps = await buildRealDeps()
    const dir = mkdtempSync(join(tmpdir(), "candle-real-deps-"))
    try {
      const path = join(dir, "candle-new")
      const bytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46])
      await deps.writeBytes(path, bytes)
      expect(Array.from(readFileSync(path))).toEqual(Array.from(bytes))
      // Executable, or the rename puts a file nobody can run where candle was. The chmod after
      // the write is what survives a restrictive umask.
      expect(statSync(path).mode & 0o777).toBe(0o755)

      // `flag: "wx"`. update writes a fresh random name beside the binary, so a path that already
      // exists there is either a collision or somebody else's file, and truncating it and then
      // renaming it over the running binary is exactly the move this refusal denies.
      const other = new Uint8Array([0x00])
      await expect(deps.writeBytes(path, other)).rejects.toThrow()
      expect(Array.from(readFileSync(path))).toEqual(Array.from(bytes))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("every filesystem dep is wired to a real function", async () => {
    const deps = await buildRealDeps()
    for (const name of ["readFile", "readBytes", "writeFile", "writeBytes", "rename", "unlink", "realpath"] as const) {
      expect(typeof deps[name]).toBe("function")
    }
  })
})

const unusedFetch = (() => {
  throw new Error("fetch should not be called for this test")
}) as unknown as typeof fetch

test("R6.3 commands report a locked store as an error, including the JSON envelope", async () => {
  const stdout = createCapture(),
    stderr = createCapture()
  const store = createFakeStore()
  store.get = async () => {
    throw new SecretStoreLockedError()
  }
  const deps = createTestDeps({ fetch: unusedFetch, store, stdout, stderr })
  expect(await run(["keys", "list", "--json"], deps)).toBe(1)
  expect(JSON.parse(stdout.text)).toMatchObject({ code: "SECRET_STORE_FAILED" })
  expect(stdout.text).toContain("security unlock-keychain")
  expect(stderr.text).toBe("")
})

test("R6.3 exported device token skips legacy migration and the locked store for keys list", async () => {
  const stdout = createCapture()
  const store = createFakeStore()
  store.get = async () => {
    throw new Error("store must not be read")
  }
  const { fetch } = createRoutedFetch({ "/api/v1/agent/keys": () => jsonResponse(200, { keys: [] }) })
  const deps = createTestDeps({
    fetch,
    store,
    stdout,
    env: { CANDLE_DEVICE_TOKEN: "dummy-exported-token" },
    ...createFakeConfigStore({ apiUrl: "https://example.test" }),
  })
  expect(await run(["keys", "list", "--json"], deps)).toBe(0)
})
