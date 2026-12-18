/**
 * `keys list` / `keys create` / `keys revoke`, driven through `run()`. See task-3-brief.md Step 1
 * for the pinned behaviors: "minted by" rendering, store-only-if-empty on create, and
 * clear-the-local-ref-on-self-revoke.
 */

import { describe, expect, test } from "bun:test"
import { scopesForPreset } from "../agent-key-access"
import { run } from "../index"
import { displayWidth } from "../presentation"
import { SECRET_REFS } from "../secret-store"
import {
  createCapture,
  createFakeConfigStore,
  createFakeStore,
  createRoutedFetch,
  createTestDeps,
  jsonResponse,
} from "../test-support"

describe("keys list", () => {
  test("renders 'minted by' as 'this device' when it matches the stored deviceTokenPrefix, 'browser session' when absent, and the raw prefix for a different device", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          tier: "free",
          keys: [
            {
              keyPrefix: "ck_liveaa",
              scopes: ["launch:write"],
              environment: "production",
              createdAt: 1000,
              mintedByDevicePrefix: "dvcpref1",
            },
            {
              keyPrefix: "ck_livebb",
              scopes: ["launch:write"],
              environment: "production",
              createdAt: 2000,
              mintedByDevicePrefix: undefined,
            },
            {
              keyPrefix: "ck_livecc",
              scopes: ["launch:write"],
              environment: "production",
              createdAt: 3000,
              mintedByDevicePrefix: "dvcprefOTHER",
            },
          ],
        }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const configStore = createFakeConfigStore({ deviceTokenPrefix: "dvcpref1" })
    const stdout = createCapture()
    const deps = createTestDeps({
      fetch,
      store,
      readConfig: configStore.readConfig,
      writeConfig: configStore.writeConfig,
      clearConfig: configStore.clearConfig,
      stdout,
    })

    const code = await run(["keys", "list"], deps)

    expect(code).toBe(0)
    // The first line is the identity line printIdentity prints ahead of every command's own
    // output; the table itself is everything after it, which is what the "minted by" assertions
    // below are actually about.
    const [, ...tableLines] = stdout.text.split("\n")
    const table = tableLines.join("\n")
    expect(table).toContain("this device")
    // Absent provenance means the key was created in a signed-in browser session (or predates
    // provenance entirely) -- "unknown" read as "a device Candle cannot identify," which a live
    // session escalated as a possible compromise. "browser session" is the truth.
    expect(table).toContain("browser session")
    expect(table).not.toContain("unknown")
    expect(table).toContain("dvcprefOTHER")
  })

  test("requires a device token; without one it fails without making a request", async () => {
    const { fetch, calls } = createRoutedFetch({})
    const stderr = createCapture()
    const code = await run(["keys", "list"], createTestDeps({ fetch, stderr }))
    expect(code).toBe(1)
    expect(calls).toHaveLength(0)
    expect(stderr.text.toLowerCase()).toContain("auth login")
  })

  // The missing-credential exits used to print a plain sentence regardless of --json, so a
  // --json caller got unparseable output on the single most common failure the CLI has.
  test("every keys subcommand's missing-device-token exit honors --json: stdout parses, and carries the code", async () => {
    for (const argv of [
      ["keys", "list", "--json"],
      ["keys", "create", "--json"],
      ["keys", "create", "--no-store", "--json"],
      ["keys", "revoke", "ck_liveab", "--json"],
    ]) {
      const { fetch, calls } = createRoutedFetch({})
      const stdout = createCapture()
      const stderr = createCapture()
      const code = await run(argv, createTestDeps({ fetch, stdout, stderr }))
      expect(code).toBe(1)
      expect(calls).toHaveLength(0)
      expect(stderr.text).toBe("")
      const parsed = JSON.parse(stdout.text)
      expect(parsed).toEqual({
        ok: false,
        code: "NO_DEVICE_TOKEN",
        message: "No device token available.",
        suggestion: "Run: candle auth login",
      })
    }
  })

  test("an unknown flag on this read-only command is a usage error, exit 2, with no request made (fix round 1, item 3)", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, tier: "free", keys: [] }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const stderr = createCapture()
    const code = await run(["keys", "list", "--bogus"], createTestDeps({ fetch, store, stderr }))
    expect(code).toBe(2)
    expect(calls).toHaveLength(0)
    expect(stderr.text).toContain("--bogus")
  })
})

describe("keys list: Name and Access", () => {
  // The operator's two keys from 2026-09-23, re-minted as today's Write (key default without
  // transfer, 2026-10-08 spec, D1): the same five scopes stored in two orders (the web minted the
  // first, the device flow the second), and only the first one named. As stored on 2026-09-23 they
  // also held transfer:write; that old Write list reads as custom now (OLD_WRITE, below).
  const JPVPY8GS = {
    keyPrefix: "JpVPY8gs",
    label: "cndl",
    scopes: ["launch:write", "launch:read", "activity:write", "swap:write", "account:read"],
    environment: "production",
    createdAt: Date.UTC(2026, 8, 20),
  }
  const B6P_TSRS = {
    keyPrefix: "B6P-TSRs",
    scopes: ["launch:write", "launch:read", "account:read", "activity:write", "swap:write"],
    environment: "production",
    createdAt: Date.UTC(2026, 8, 23),
    mintedByDevicePrefix: "dvcpref1",
  }
  const SORTED = "account:read,activity:write,launch:read,launch:write,swap:write"
  const OLD_WRITE = ["launch:write", "launch:read", "activity:write", "swap:write", "transfer:write", "account:read"]

  async function list(keys: object[], argv: string[] = []) {
    const payload = { success: true, tier: "free", keys }
    const { fetch } = createRoutedFetch({ "/api/v1/agent/keys": () => jsonResponse(200, payload) })
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const configStore = createFakeConfigStore({ deviceTokenPrefix: "dvcpref1" })
    const stdout = createCapture()
    const code = await run(
      ["keys", "list", ...argv],
      createTestDeps({
        fetch,
        store,
        readConfig: configStore.readConfig,
        writeConfig: configStore.writeConfig,
        clearConfig: configStore.clearConfig,
        stdout,
        columns: { stdout: 250 },
      }),
    )
    expect(code).toBe(0)
    return { payload, stdout: stdout.text }
  }

  /** The table's lines, identity line dropped, each split on the two-space column gap. */
  function tableRows(stdout: string): string[][] {
    const lines = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    const headerAt = lines.findIndex((line) => line.trimStart().startsWith("Prefix"))
    return lines.slice(headerAt).map((line) => line.split(/ {2,}/).map((cell) => cell.trim()))
  }

  test("both of the operator's keys read Write, the named one leads with its name, the other uses the missing mark", async () => {
    const { stdout } = await list([JPVPY8GS, B6P_TSRS])
    const lines = stdout.split("\n")
    const header = (lines.find((line) => line.trimStart().startsWith("Prefix")) ?? "").trim()
    expect(header.split(/ {2,}/)).toEqual([
      "Prefix",
      "Name",
      "Access",
      "Wallet",
      "Last used",
      "Created",
      "Environment",
      "Minted by",
    ])
    const first = lines.find((line) => line.trimStart().startsWith("JpVPY8gs")) ?? ""
    const second = lines.find((line) => line.trimStart().startsWith("B6P-TSRs")) ?? ""
    // Neither row stores an embedded-wallet value, which is how a key from before it reads: allowed.
    expect(first.trimStart()).toMatch(/^JpVPY8gs {2}cndl {2}Write {3}allowed /)
    // Missing Name: the mark is padded to the column's width, so Access starts where it does above.
    expect(second.trimStart()).toMatch(/^B6P-TSRs {2}– {5}Write {3}allowed /)
    expect(second.indexOf("Write")).toBe(first.indexOf("Write"))
    expect(first.endsWith("browser session")).toBe(true)
    expect(second.endsWith("this device")).toBe(true)
    expect(stdout).not.toContain("account:read")
  })

  test("BE-503 (R5.11): the Wallet column says denied or allowed, and a row without the field reads allowed", async () => {
    const rows = tableRows(
      (
        await list([
          { ...JPVPY8GS, embeddedWallet: "denied" },
          { ...B6P_TSRS, label: "bot", embeddedWallet: "allowed" },
          { ...B6P_TSRS, keyPrefix: "legacy01", label: "old" },
        ])
      ).stdout,
    )
    const embedded = (prefix: string) => rows.find((row) => row[0] === prefix)?.[3]
    expect(rows[0]?.[3]).toBe("Wallet")
    expect(embedded("JpVPY8gs")).toBe("denied")
    expect(embedded("B6P-TSRs")).toBe("allowed")
    expect(embedded("legacy01")).toBe("allowed")
  })

  test("a key matching neither preset reads as the web's chip words, then any scope no chip names", async () => {
    const rows = tableRows(
      (
        await list([
          { ...B6P_TSRS, keyPrefix: "legacyful", scopes: OLD_WRITE.filter((s) => s !== "account:read") },
          { ...B6P_TSRS, keyPrefix: "oldwrite1", scopes: OLD_WRITE },
          { ...B6P_TSRS, keyPrefix: "readonly1", scopes: ["launch:read"] },
          { ...B6P_TSRS, keyPrefix: "readkey01", scopes: ["account:read"] },
        ])
      ).stdout,
    )
    const access = (prefix: string) => rows.find((row) => row[0] === prefix)?.[2]
    // Missing Name uses the same mark as other missing values.
    expect(access("legacyful")).toBe("Launch, Trade, Transfer, Report, launch:read")
    // A Write key minted before 2026-10-08 still holds transfer:write: custom, and the Transfer word
    // is the flag (D3).
    expect(access("oldwrite1")).toBe("Read, Launch, Trade, Transfer, Report, launch:read")
    expect(access("readonly1")).toBe("launch:read")
    expect(access("readkey01")).toBe("Read")
  })

  test("--scopes adds a sorted Scopes column after Access, and both keys print the same string", async () => {
    const { stdout } = await list([JPVPY8GS, B6P_TSRS], ["--scopes"])
    const rows = tableRows(stdout)
    expect(rows[0]?.slice(0, 4)).toEqual(["Prefix", "Name", "Access", "Scopes"])
    expect(rows.find((row) => row[0] === "JpVPY8gs")?.slice(1, 4)).toEqual(["cndl", "Write", SORTED])
    expect(rows.find((row) => row[0] === "B6P-TSRs")?.slice(1, 4)).toEqual(["–", "Write", SORTED])
  })

  test("a label carrying a newline and a bidi override renders on one line with neither", async () => {
    const { stdout } = await list([{ ...JPVPY8GS, label: "evil\nname‮gnp.exe" }])
    const row = stdout.split("\n").find((line) => line.trimStart().startsWith("JpVPY8gs")) ?? ""
    expect(row).toContain("evil\\nname gnp.exe  Write")
    expect(stdout).not.toContain("‮")
    expect(stdout.split("\n").some((line) => line.startsWith("name"))).toBe(false)
  })

  test("hostile labels are escaped on human screens and exact under --json", async () => {
    const label = "evil\x1b[2J\rname\x07"
    for (const args of [[], ["--plain"], ["--no-color"]]) {
      const { stdout } = await list([{ ...JPVPY8GS, label }], args)
      expect(stdout).toContain("evil\\x1b[2J\\rname\\x07")
      expect(stdout).not.toContain("\r")
      expect(stdout).not.toContain("\x07")
      expect(stdout).not.toContain("\x1b[2J")
    }
    const { payload, stdout } = await list([{ ...JPVPY8GS, label }], ["--json"])
    expect(stdout).toBe(`${JSON.stringify(payload)}\n`)
    expect(JSON.parse(stdout).keys[0].label).toBe(label)
  })

  test("--json is the API's payload, byte for byte, with or without --scopes", async () => {
    for (const argv of [["--json"], ["--json", "--scopes"]]) {
      const { payload, stdout } = await list([JPVPY8GS, B6P_TSRS], argv)
      expect(stdout).toBe(`${JSON.stringify(payload)}\n`)
    }
  })
})

describe("keys create", () => {
  test("prints the plaintext key exactly once and stores it when no api_key ref exists yet", async () => {
    const NEW_KEY = "ck_live_FIXTURE_NEW_KEY_VALUE"
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          key: NEW_KEY,
          keyPrefix: "ck_livenn",
          scopes: ["launch:write", "launch:read", "activity:write"],
          environment: "production",
        }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const configStore = createFakeConfigStore()
    const stdout = createCapture()
    const deps = createTestDeps({
      fetch,
      store,
      readConfig: configStore.readConfig,
      writeConfig: configStore.writeConfig,
      clearConfig: configStore.clearConfig,
      stdout,
    })

    const code = await run(["keys", "create"], deps)

    expect(code).toBe(0)
    const occurrences = stdout.text.split(NEW_KEY).length - 1
    expect(occurrences).toBe(1)
    expect(await store.get(SECRET_REFS.apiKey)).toBe(NEW_KEY)
    expect((await configStore.readConfig()).keyPrefix).toBe("ck_livenn")
  })

  test("does NOT store the new key when the store already holds one; still prints it once", async () => {
    const NEW_KEY = "ck_live_FIXTURE_SECOND_KEY_VALUE"
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          key: NEW_KEY,
          keyPrefix: "ck_livenn",
          scopes: ["launch:write"],
          environment: "production",
        }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x", api_key: "ck_live_EXISTING_WORKING_KEY" })
    const configStore = createFakeConfigStore({ keyPrefix: "ck_liveex" })
    const stdout = createCapture()
    const deps = createTestDeps({
      fetch,
      store,
      readConfig: configStore.readConfig,
      writeConfig: configStore.writeConfig,
      clearConfig: configStore.clearConfig,
      stdout,
    })

    const code = await run(["keys", "create"], deps)

    expect(code).toBe(0)
    expect(stdout.text).toContain(NEW_KEY)
    expect(await store.get(SECRET_REFS.apiKey)).toBe("ck_live_EXISTING_WORKING_KEY")
    expect((await configStore.readConfig()).keyPrefix).toBe("ck_liveex")
  })

  test("calls out swap:write as fund-moving at the moment the key is actually minted (fix round 1, item 16)", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          key: "ck_live_FIXTURE_SWAP_KEY",
          keyPrefix: "ck_liveswap",
          scopes: ["launch:write", "swap:write"],
          environment: "production",
        }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, store, stdout })

    const code = await run(["keys", "create", "--scopes", "launch:write,swap:write"], deps)

    expect(code).toBe(0)
    expect(stdout.text).toContain("swap:write")
    expect(stdout.text.toLowerCase()).toContain("fund")
  })
})

describe("keys create telegram:notify (BE-3720)", () => {
  async function mint(argv: string[]) {
    let sent: { scopes?: string[] } | undefined
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": (req) => {
        sent = JSON.parse(req.init.body as string)
        return jsonResponse(200, {
          success: true,
          key: "ck_live_FIXTURE_TG_KEY",
          keyPrefix: "ck_livetg",
          scopes: sent?.scopes ?? [],
          environment: "production",
        })
      },
    })
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, env: { CANDLE_DEVICE_TOKEN: "fixture-device-token" }, stdout })
    const code = await run(["keys", "create", "--no-store", ...argv], deps)
    return { code, sent }
  }

  test("--scopes telegram:notify is accepted and sent as named", async () => {
    const { code, sent } = await mint(["--scopes", "account:read,telegram:notify"])
    expect(code).toBe(0)
    expect(sent?.scopes).toEqual(["account:read", "telegram:notify"])
  })

  // BE-4185: every key holds it at check time, so the CLI never needs to send it.
  test("it is never sent implicitly: omitted --scopes and every --access preset leave it out", async () => {
    const omitted = await mint([])
    expect(omitted.sent?.scopes).toBeUndefined()
    for (const access of ["read", "write", "withdraw", "trade-perps"]) {
      const { code, sent } = await mint(["--access", access])
      expect(code).toBe(0)
      expect(sent?.scopes).not.toContain("telegram:notify")
    }
  })
})

describe("keys create --no-store", () => {
  const key = "ck_live_FIXTURE_HANDOFF_KEY"
  const body = {
    success: true,
    key,
    keyPrefix: "ck_handoff",
    scopes: ["account:read"],
    environment: "test",
    embeddedWallet: "denied",
  }

  for (const profiled of [false, true]) {
    for (const existing of [false, true]) {
      for (const json of [false, true]) {
        test(`${profiled ? "profile" : "legacy"}, ${existing ? "existing" : "no"} working key, ${json ? "JSON" : "human"}: prints once and leaves credentials and metadata untouched`, async () => {
          const ref = profiled ? "profile:handoff:api_key" : SECRET_REFS.apiKey
          const original = existing ? { keyPrefix: "ck_existing", scopes: ["launch:read"] } : {}
          const config = createFakeConfigStore(
            profiled ? { profiles: { handoff: original }, activeProfile: "handoff" } : original,
          )
          const before = await config.readConfig()
          const store = createFakeStore(existing ? { [ref]: "ck_live_EXISTING_WORKING_KEY" } : {})
          let writes = 0
          const { fetch, calls } = createRoutedFetch({
            "/api/v1/agent/keys": () => jsonResponse(201, body),
          })
          const stdout = createCapture()
          const stderr = createCapture()
          const code = await run(
            ["keys", "create", "--no-store", "--access", "read", ...(json ? ["--json"] : [])],
            createTestDeps({
              ...config,
              fetch,
              store: {
                ...store,
                set: async () => {
                  writes++
                },
                delete: async () => {
                  writes++
                },
              },
              writeConfig: async () => {
                writes++
              },
              updateProfile: async () => {
                writes++
              },
              env: { CANDLE_DEVICE_TOKEN: "fixture-device-token" },
              stdout,
              stderr,
            }),
          )
          expect(code).toBe(0)
          expect(calls).toHaveLength(1)
          expect(calls[0]?.init.method).toBe("POST")
          expect(JSON.parse(calls[0]?.init.body as string)).toEqual({
            scopes: ["account:read"],
            embeddedWallet: "denied",
          })
          expect(stdout.text.split(key)).toHaveLength(2)
          expect(stderr.text).toBe("")
          expect(writes).toBe(0)
          expect(await store.get(ref)).toBe(existing ? "ck_live_EXISTING_WORKING_KEY" : null)
          expect(await config.readConfig()).toEqual(before)
          if (json) {
            expect(JSON.parse(stdout.text)).toEqual({ ...body, stored: false })
          } else {
            expect(stdout.text).toContain("no (--no-store)")
            expect(stdout.text).not.toContain("already manages a different working key")
          }
        })
      }
    }
  }

  test("does not open the API-key store when storage is disabled", async () => {
    const stdout = createCapture()
    const { fetch } = createRoutedFetch({ "/api/v1/agent/keys": () => jsonResponse(201, body) })
    const code = await run(
      ["keys", "create", "--no-store", "--json"],
      createTestDeps({
        fetch,
        stdout,
        env: { CANDLE_DEVICE_TOKEN: "fixture-device-token" },
        store: {
          get: async () => {
            throw new Error("keychain is locked")
          },
          set: async () => {
            throw new Error("keychain is locked")
          },
          delete: async () => {
            throw new Error("keychain is locked")
          },
        },
      }),
    )
    expect(code).toBe(0)
    expect(JSON.parse(stdout.text)).toEqual({ ...body, stored: false })
  })
})

describe("keys revoke", () => {
  // `GET /keys` as `keys list` reads it: what revoke resolves a label against (BE-3298).
  const listRoute = (keys: Array<{ keyPrefix: string; label?: string; revokedAt?: number }>) => () =>
    jsonResponse(200, {
      success: true,
      tier: "free",
      keys: keys.map((key) => ({ scopes: ["launch:write"], environment: "production", createdAt: 1000, ...key })),
    })

  test("revoking the stored prefix also clears the local api_key ref and says so", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/keys": listRoute([{ keyPrefix: "ck_livab" }]),
      "/api/v1/agent/keys/ck_livab": () => jsonResponse(200, { success: true }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x", api_key: "ck_live_stored" })
    const configStore = createFakeConfigStore({ keyPrefix: "ck_livab" })
    const stdout = createCapture()
    // This config's legacy `keyPrefix` is silently migrated to profile "default" on the very
    // first dispatch (profiles.ts's migratedConfig), so `deps` must wire ALL four config-store
    // fields (not just the three read/write/clear ones the pre-profile version of this test
    // needed) -- `updateProfile` is how the revoke actually clears the migrated profile's key.
    const deps = createTestDeps({ fetch, store, stdout, ...configStore })

    const code = await run(["keys", "revoke", "ck_livab"], deps)

    expect(code).toBe(0)
    expect(calls.at(-1)?.init.method).toBe("DELETE")
    // The ref and field this clears are the namespaced ones the migrated "default" profile
    // actually uses -- not the untouched legacy `api_key` / top-level `keyPrefix`, which
    // migration deliberately leaves in place so a rollback to a pre-profile CLI keeps working.
    expect(await store.get("profile:default:api_key")).toBeNull()
    expect((await configStore.readConfig()).profiles?.default?.keyPrefix).toBeUndefined()
    expect(stdout.text.toLowerCase()).toContain("cleared")
  })

  test("revoking a DIFFERENT prefix leaves the stored api_key ref untouched", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": listRoute([{ keyPrefix: "ck_livab" }, { keyPrefix: "ck_other" }]),
      "/api/v1/agent/keys/ck_other": () => jsonResponse(200, { success: true }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x", api_key: "ck_live_stored" })
    const configStore = createFakeConfigStore({ keyPrefix: "ck_livab" })
    const deps = createTestDeps({
      fetch,
      store,
      readConfig: configStore.readConfig,
      writeConfig: configStore.writeConfig,
      clearConfig: configStore.clearConfig,
    })

    const code = await run(["keys", "revoke", "ck_other"], deps)

    expect(code).toBe(0)
    expect(await store.get(SECRET_REFS.apiKey)).toBe("ck_live_stored")
    expect((await configStore.readConfig()).keyPrefix).toBe("ck_livab")
  })

  test("a prefix starting with '-' is accepted, bare and after `--`", async () => {
    for (const argv of [
      ["keys", "revoke", "-Ab3dEf9"],
      ["keys", "revoke", "--", "-Ab3dEf9"],
    ]) {
      const { fetch, calls } = createRoutedFetch({
        "/api/v1/agent/keys": listRoute([{ keyPrefix: "-Ab3dEf9" }]),
        "/api/v1/agent/keys/-Ab3dEf9": () => jsonResponse(200, { success: true }),
      })
      const deps = createTestDeps({ fetch, store: createFakeStore({ device_token: "cndl_dvc_x" }) })
      expect(await run(argv, deps)).toBe(0)
      expect(calls.at(-1)?.init.method).toBe("DELETE")
      expect(calls.at(-1)?.url).toContain("/keys/-Ab3dEf9")
    }
  })

  test("a prefix is revoked unchanged: one list read, then DELETE on that prefix, as before", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/keys": listRoute([
        { keyPrefix: "_S6xSIrz", label: "be2949-acs2" },
        { keyPrefix: "Zq9Lw2Xa", label: "other" },
      ]),
      "/api/v1/agent/keys/_S6xSIrz": () => jsonResponse(200, { success: true }),
    })
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, stdout, store: createFakeStore({ device_token: "cndl_dvc_x" }) })

    expect(await run(["keys", "revoke", "_S6xSIrz", "--json"], deps)).toBe(0)
    expect(calls.map((call) => call.init.method ?? "GET")).toEqual(["GET", "DELETE"])
    expect(new URL(calls[1]?.url as string).pathname).toBe("/api/v1/agent/keys/_S6xSIrz")
    expect(JSON.parse(stdout.text)).toEqual({ success: true, keyPrefix: "_S6xSIrz", clearedLocal: false })
  })

  test("a prefix still revokes when the key list cannot be read", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/keys": () => jsonResponse(500, { error: { code: "INTERNAL", message: "boom" } }),
      "/api/v1/agent/keys/_S6xSIrz": () => jsonResponse(200, { success: true }),
    })
    const deps = createTestDeps({ fetch, store: createFakeStore({ device_token: "cndl_dvc_x" }) })

    expect(await run(["keys", "revoke", "_S6xSIrz"], deps)).toBe(0)
    expect(calls.at(-1)?.init.method).toBe("DELETE")
    expect(calls.at(-1)?.url).toContain("/keys/_S6xSIrz")
  })

  test("a label resolves to its live key's prefix, and the DELETE names the prefix (BE-3298)", async () => {
    const { fetch, calls, unmatched } = createRoutedFetch({
      "/api/v1/agent/keys": listRoute([
        // A revoked key with the same label is not a match: only live keys resolve.
        { keyPrefix: "OldKey01", label: "be2949-acs2", revokedAt: 500 },
        { keyPrefix: "_S6xSIrz", label: "be2949-acs2" },
        { keyPrefix: "Zq9Lw2Xa", label: "other" },
      ]),
      "/api/v1/agent/keys/_S6xSIrz": () => jsonResponse(200, { success: true }),
    })
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, stdout, store: createFakeStore({ device_token: "cndl_dvc_x" }) })

    const code = await run(["keys", "revoke", "be2949-acs2"], deps)

    expect(code).toBe(0)
    expect(unmatched).toHaveLength(0)
    expect(calls.at(-1)?.init.method).toBe("DELETE")
    expect(new URL(calls.at(-1)?.url as string).pathname).toBe("/api/v1/agent/keys/_S6xSIrz")
    expect(stdout.text).toContain("Revoked key _S6xSIrz.")
  })

  test("a label that names the stored key clears it locally, as the prefix would", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": listRoute([{ keyPrefix: "ck_livab", label: "my bot" }]),
      "/api/v1/agent/keys/ck_livab": () => jsonResponse(200, { success: true }),
    })
    const store = createFakeStore({ device_token: "cndl_dvc_x", api_key: "ck_live_stored" })
    const configStore = createFakeConfigStore({ keyPrefix: "ck_livab" })
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, store, stdout, ...configStore })

    expect(await run(["keys", "revoke", "my bot"], deps)).toBe(0)
    expect(await store.get("profile:default:api_key")).toBeNull()
    expect((await configStore.readConfig()).profiles?.default?.keyPrefix).toBeUndefined()
  })

  test("an ambiguous label (two live keys) refuses, lists both prefixes and revokes nothing", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/keys": listRoute([
        { keyPrefix: "_S6xSIrz", label: "twin" },
        { keyPrefix: "Zq9Lw2Xa", label: "twin" },
      ]),
    })
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, stdout, store: createFakeStore({ device_token: "cndl_dvc_x" }) })

    const code = await run(["keys", "revoke", "twin", "--json"], deps)

    expect(code).toBe(1)
    expect(calls.map((call) => call.init.method ?? "GET")).toEqual(["GET"])
    const body = JSON.parse(stdout.text)
    expect(body.code).toBe("KEY_REVOKE_KEY_AMBIGUOUS")
    expect(body.message).toContain('2 active keys are named "twin"')
    expect(body.suggestion).toContain("_S6xSIrz")
    expect(body.suggestion).toContain("Zq9Lw2Xa")
  })

  test("an unknown label refuses locally with the named keys and revokes nothing", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/keys": listRoute([{ keyPrefix: "_S6xSIrz", label: "be2949-acs2" }]),
    })
    const stderr = createCapture()
    const deps = createTestDeps({ fetch, stderr, store: createFakeStore({ device_token: "cndl_dvc_x" }) })

    const code = await run(["keys", "revoke", "no-such-name"], deps)

    expect(code).toBe(1)
    expect(calls.map((call) => call.init.method ?? "GET")).toEqual(["GET"])
    expect(stderr.text).toContain('No active key on this account is named "no-such-name".')
    expect(stderr.text).toContain("_S6xSIrz be2949-acs2")
    expect(stderr.text).not.toContain("Revoked")
  })

  test("a label is refused, not sent as a prefix, when the key list cannot be read", async () => {
    const { fetch, calls } = createRoutedFetch({
      "/api/v1/agent/keys": () => jsonResponse(500, { error: { code: "INTERNAL", message: "boom" } }),
    })
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, stdout, store: createFakeStore({ device_token: "cndl_dvc_x" }) })

    expect(await run(["keys", "revoke", "be2949-acs2", "--json"], deps)).toBe(1)
    expect(calls.map((call) => call.init.method ?? "GET")).toEqual(["GET"])
    expect(JSON.parse(stdout.text).ok).toBe(false)
  })
})

describe("keys create: name, expiry, and transaction limit (portal parity)", () => {
  const routes = () =>
    createRoutedFetch({
      "/api/v1/agent/keys": () => {
        // Assertions read the SENT body off createRoutedFetch's captured calls, not this response.
        return jsonResponse(200, {
          success: true,
          key: "cndl_live_plain",
          keyPrefix: "ck_liveaa",
          scopes: ["launch:write"],
          environment: "production",
        })
      },
    })

  test("--label, --expires-in, and --tx-limit ride the POST body in the API's own field shapes", async () => {
    const { fetch, calls } = routes()
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const code = await run(
      [
        "keys",
        "create",
        "--label",
        "trading-bot",
        "--expires-in",
        "30",
        "--tx-limit",
        "$1,500.50",
        "--reset",
        "weekly",
      ],
      createTestDeps({ fetch, store }),
    )
    expect(code).toBe(0)
    const body = JSON.parse(String(calls[0]?.init.body))
    expect(body.label).toBe("trading-bot")
    expect(body.expiresInDays).toBe(30)
    expect(body.txLimit).toEqual({ usdMicros: 1_500_500_000, reset: "weekly" })
  })

  test("omitted flags are omitted from the body entirely, never sent blank", async () => {
    const { fetch, calls } = routes()
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const code = await run(["keys", "create"], createTestDeps({ fetch, store }))
    expect(code).toBe(0)
    const body = JSON.parse(String(calls[0]?.init.body))
    expect("label" in body).toBe(false)
    expect("expiresInDays" in body).toBe(false)
    expect("txLimit" in body).toBe(false)
  })

  test("--tx-limit without --reset defaults to daily, matching the portal's create form", async () => {
    const { fetch, calls } = routes()
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const code = await run(["keys", "create", "--tx-limit", "100"], createTestDeps({ fetch, store }))
    expect(code).toBe(0)
    const body = JSON.parse(String(calls[0]?.init.body))
    expect(body.txLimit).toEqual({ usdMicros: 100_000_000, reset: "daily" })
  })

  test("malformed values fail as usage errors BEFORE any request: bad amount, bad days, bare --reset, oversize label", async () => {
    for (const argv of [
      ["keys", "create", "--tx-limit", "a-lot"],
      ["keys", "create", "--expires-in", "0"],
      ["keys", "create", "--expires-in", "1.5"],
      ["keys", "create", "--reset", "weekly"],
      ["keys", "create", "--label", "x".repeat(65)],
      ["keys", "create", "--tx-limit", "100", "--reset", "hourly"],
    ]) {
      const { fetch, calls } = routes()
      const store = createFakeStore({ device_token: "cndl_dvc_x" })
      const code = await run(argv, createTestDeps({ fetch, store }))
      expect(code).toBe(2)
      expect(calls).toHaveLength(0)
    }
  })

  test("a usage error under --json is still an envelope on stdout", async () => {
    const { fetch } = routes()
    const store = createFakeStore({ device_token: "cndl_dvc_x" })
    const stdout = createCapture()
    const code = await run(["keys", "create", "--tx-limit", "nope", "--json"], createTestDeps({ fetch, store, stdout }))
    expect(code).toBe(2)
    const envelope = JSON.parse(stdout.text)
    expect(envelope.ok).toBe(false)
    expect(envelope.code).toBe("USAGE")
    expect(envelope.message).toContain("--tx-limit")
  })
})

describe("keys create --access withdraw with the embedded wallet denied (BE-2600)", () => {
  const routes = (scopes: string[]) =>
    createRoutedFetch({
      "/api/v1/agent/keys": (req) => {
        const sent = JSON.parse(String(req.init.body ?? "{}")) as { embeddedWallet?: string }
        return jsonResponse(200, {
          success: true,
          key: "cndl_live_plain",
          keyPrefix: "ck_liveaa",
          scopes,
          environment: "production",
          embeddedWallet: sent.embeddedWallet,
        })
      },
    })
  const store = () => createFakeStore({ device_token: "cndl_dvc_x" })

  test("warns on stderr that allowlist withdrawals need the embedded wallet, and names both fixes", async () => {
    const { fetch } = routes(scopesForPreset("readwritetransfer"))
    const stderr = createCapture()
    const code = await run(
      ["keys", "create", "--access", "withdraw"],
      createTestDeps({ fetch, store: store(), stderr }),
    )
    expect(code).toBe(0)
    expect(stderr.text).toContain("Withdrawals to your approved addresses leave from the embedded wallet")
    expect(stderr.text).toContain("candle keys update ck_liveaa --embedded-wallet allow")
    expect(stderr.text).toContain("candle keys create --access withdraw --embedded-wallet allow")
  })

  test("--json keeps stdout one document and still warns on stderr", async () => {
    const { fetch } = routes(scopesForPreset("readwritetransfer"))
    const stdout = createCapture()
    const stderr = createCapture()
    expect(
      await run(
        ["keys", "create", "--access", "withdraw", "--json"],
        createTestDeps({ fetch, store: store(), stdout, stderr }),
      ),
    ).toBe(0)
    expect(JSON.parse(stdout.text).embeddedWallet).toBe("denied")
    expect(stderr.text).toContain("embedded wallet")
  })

  test("no warning when the embedded wallet is allowed, or for another preset", async () => {
    const allowed = routes(scopesForPreset("readwritetransfer"))
    const stderrA = createCapture()
    const depsA = createTestDeps({
      fetch: allowed.fetch,
      store: store(),
      stderr: stderrA,
      isTTY: { stdin: true, stdout: true, stderr: true },
      promptLine: async () => "y",
    })
    expect(await run(["keys", "create", "--access", "withdraw", "--embedded-wallet", "allow"], depsA)).toBe(0)
    expect(stderrA.text).not.toContain("Withdrawals to your approved addresses")

    const write = routes(scopesForPreset("readwrite"))
    const stderrW = createCapture()
    expect(
      await run(
        ["keys", "create", "--access", "write"],
        createTestDeps({ fetch: write.fetch, store: store(), stderr: stderrW }),
      ),
    ).toBe(0)
    expect(stderrW.text).not.toContain("Withdrawals to your approved addresses")
  })
})

describe("keys create --embedded-wallet (BE-503, R5.11)", () => {
  const routes = (echo: "allowed" | "denied" | null = "denied") =>
    createRoutedFetch({
      "/api/v1/agent/keys": (req) => {
        const sent = JSON.parse(String(req.init.body ?? "{}")) as { embeddedWallet?: string }
        return jsonResponse(200, {
          success: true,
          key: "cndl_live_plain",
          keyPrefix: "ck_liveaa",
          scopes: ["launch:write"],
          environment: "production",
          ...(echo === null ? {} : { embeddedWallet: sent.embeddedWallet ?? echo }),
        })
      },
    })
  const store = () => createFakeStore({ device_token: "cndl_dvc_x" })

  test("the flag defaults to deny: the body says denied, no prompt, and the output names the fix", async () => {
    const { fetch, calls } = routes()
    const stdout = createCapture()
    const code = await run(["keys", "create"], createTestDeps({ fetch, store: store(), stdout }))
    expect(code).toBe(0)
    expect(JSON.parse(String(calls[0]?.init.body)).embeddedWallet).toBe("denied")
    expect(stdout.text).toContain("Embedded wallet  denied")
    expect(stdout.text).toContain("candle keys update ck_liveaa --embedded-wallet allow")
  })

  test("--embedded-wallet deny sends denied without a prompt, even without a terminal", async () => {
    const { fetch, calls } = routes()
    const deps = createTestDeps({ fetch, store: store() })
    deps.isTTY = { stdin: false, stdout: false, stderr: false }
    expect(await run(["keys", "create", "--embedded-wallet", "deny"], deps)).toBe(0)
    expect(JSON.parse(String(calls[0]?.init.body)).embeddedWallet).toBe("denied")
  })

  test("--embedded-wallet allow asks first; yes mints an allowed key", async () => {
    const { fetch, calls } = routes()
    const prompts: string[] = []
    const stdout = createCapture()
    const stderr = createCapture()
    const deps = createTestDeps({ fetch, store: store(), stdout, stderr })
    deps.promptLine = async (text) => {
      prompts.push(text)
      return "y"
    }
    expect(await run(["keys", "create", "--embedded-wallet", "allow"], deps)).toBe(0)
    expect(prompts).toEqual(["Create the key with the embedded wallet allowed? [y/N] "])
    expect(stderr.text.replace(/\s+/g, " ")).toContain("transfers only with transfer:write")
    expect(JSON.parse(String(calls[0]?.init.body)).embeddedWallet).toBe("allowed")
    expect(stdout.text).toContain("Embedded wallet  allowed")
  })

  test("declining the allow prompt mints nothing", async () => {
    const { fetch, calls } = routes()
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, store: store(), stdout })
    deps.promptLine = async () => "n"
    expect(await run(["keys", "create", "--embedded-wallet", "allow", "--json"], deps)).toBe(1)
    expect(calls).toHaveLength(0)
    expect(JSON.parse(stdout.text).code).toBe("EMBEDDED_WALLET_NOT_ACKNOWLEDGED")
  })

  test("allow without a terminal is refused before any request; there is no flag to skip the prompt", async () => {
    const { fetch, calls } = routes()
    const stdout = createCapture()
    const deps = createTestDeps({ fetch, store: store(), stdout })
    deps.isTTY = { stdin: false, stdout: false, stderr: false }
    expect(await run(["keys", "create", "--embedded-wallet", "allow", "--json"], deps)).toBe(1)
    expect(calls).toHaveLength(0)
    expect(JSON.parse(stdout.text).code).toBe("EMBEDDED_WALLET_REQUIRES_TTY")
  })

  test("any other value is a usage error, exit 2, with no request made", async () => {
    const { fetch, calls } = routes()
    expect(
      await run(["keys", "create", "--embedded-wallet", "allowed"], createTestDeps({ fetch, store: store() })),
    ).toBe(2)
    expect(calls).toHaveLength(0)
  })

  test("an API that echoes no permission gets a warning: it stored none, so the key may use the wallet", async () => {
    const { fetch } = routes(null)
    const stdout = createCapture()
    const stderr = createCapture()
    expect(await run(["keys", "create"], createTestDeps({ fetch, store: store(), stdout, stderr }))).toBe(0)
    expect(stdout.text).not.toContain("Embedded wallet:")
    expect(stderr.text).toContain("does not set a per-key embedded-wallet permission yet")
  })

  test("--json carries the stored value the API echoed", async () => {
    const { fetch } = routes()
    const stdout = createCapture()
    expect(await run(["keys", "create", "--json"], createTestDeps({ fetch, store: store(), stdout }))).toBe(0)
    expect(JSON.parse(stdout.text).embeddedWallet).toBe("denied")
  })
})

describe("profiles", () => {
  test("keys create stores the key under the profile and records its prefix on the profile", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(201, {
          success: true,
          key: "ck_live_new",
          keyPrefix: "ck_live_ne",
          scopes: ["trade:write"],
          createdAt: 1,
        }),
    })
    const store = createFakeStore({ "profile:staging:device_token": "d" })
    const config = createFakeConfigStore({ profiles: { staging: { account: "A" } }, activeProfile: "staging" })
    const stdout = createCapture()
    const code = await run(
      ["keys", "create", "--scopes", "trade:write"],
      createTestDeps({ fetch, store, stdout, ...config }),
    )
    expect(code).toBe(0)
    expect(await store.get("profile:staging:api_key")).toBe("ck_live_new")
    expect(await store.get("api_key")).toBeNull()
    expect((await config.readConfig()).profiles?.staging).toMatchObject({
      keyPrefix: "ck_live_ne",
      scopes: ["trade:write"],
    })
    expect(stdout.text.startsWith("Profile staging · Account A · ")).toBe(true)
    // The identity line stands apart: one blank line before the command's own output.
    expect(stdout.text.split("\n").slice(1, 3)).toEqual(["", "✓ API key created"])
  })

  test("keys list reads the PROFILE's device prefix, so a key this device minted still says 'this device'", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          keys: [
            {
              keyPrefix: "ck_liveaa",
              scopes: ["launch:write"],
              environment: "production",
              createdAt: 1000,
              mintedByDevicePrefix: "dvcprofl",
            },
          ],
        }),
    })
    const store = createFakeStore({ "profile:staging:device_token": "d" })
    const config = createFakeConfigStore({
      profiles: { staging: { deviceTokenPrefix: "dvcprofl" } },
      activeProfile: "staging",
    })
    const stdout = createCapture()

    const code = await run(["keys", "list"], createTestDeps({ fetch, store, stdout, ...config }))

    expect(code).toBe(0)
    // Reading the legacy top-level `deviceTokenPrefix` (absent on every login-created profile)
    // printed this device's own prefix as if it belonged to some other machine.
    expect(stdout.text).toContain("this device")
    expect(stdout.text).not.toContain("browser session")
  })

  test("with CANDLE_API_KEY set, the identity line names the override instead of the profile's cached account", async () => {
    // The cached account describes the profile's OWN key. An env override is a different
    // credential, possibly a different account entirely, and printing the cached name beside it
    // asserts an identity nothing checked -- the exact failure the identity line exists to stop.
    const { fetch } = createRoutedFetch({ "/api/v1/agent/keys": () => jsonResponse(200, { success: true, keys: [] }) })
    const store = createFakeStore({ "profile:staging:device_token": "d" })
    const config = createFakeConfigStore({ profiles: { staging: { account: "FaKwE2xX" } }, activeProfile: "staging" })
    const stdout = createCapture()

    const code = await run(
      ["keys", "list"],
      createTestDeps({ fetch, store, stdout, env: { CANDLE_API_KEY: "ck_live_from_env" }, ...config }),
    )

    expect(code).toBe(0)
    expect(stdout.text).toContain("Account unknown (CANDLE_API_KEY override)")
    expect(stdout.text).not.toContain("FaKwE2xX")
  })

  test("keys revoke of the stored key clears the profile's key and prefix", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () => jsonResponse(200, { success: true, keys: [{ keyPrefix: "ck_livne" }] }),
      "/api/v1/agent/keys/ck_livne": () => jsonResponse(200, { success: true }),
    })
    const store = createFakeStore({ "profile:staging:device_token": "d", "profile:staging:api_key": "ck_live_new" })
    const config = createFakeConfigStore({
      profiles: { staging: { keyPrefix: "ck_livne" } },
      activeProfile: "staging",
    })
    const code = await run(["keys", "revoke", "ck_livne"], createTestDeps({ fetch, store, ...config }))
    expect(code).toBe(0)
    expect(await store.get("profile:staging:api_key")).toBeNull()
    expect((await config.readConfig()).profiles?.staging?.keyPrefix).toBeUndefined()
  })
})

/**
 * The API issues the plaintext key exactly once. A store failure used to skip the display
 * entirely, leaving an ACTIVE key on the account that nobody had ever seen: unusable, and
 * revocable only by first noticing an orphaned prefix in `keys list`.
 */
describe("keys create: a storage failure never swallows the key", () => {
  const FAIL_KEY = "ck_live_FIXTURE_UNSTORABLE"
  const routes = () =>
    createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          key: FAIL_KEY,
          keyPrefix: "ck_livezz",
          scopes: ["trade:write"],
          environment: "live",
        }),
    })
  const lockedStore = () => {
    const base = createFakeStore({ device_token: "cndl_dvc_x" })
    return {
      ...base,
      set: async () => {
        throw new Error("keychain is locked")
      },
    }
  }

  test("the key is printed, the failure is reported, and the exit is non-zero", async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const code = await run(
      ["keys", "create"],
      createTestDeps({ fetch: routes().fetch, store: lockedStore(), stdout, stderr }),
    )
    expect(stdout.text).toContain(FAIL_KEY)
    expect(stderr.text).toMatch(/NOT stored/)
    expect(stderr.text).toContain("keys revoke")
    expect(code).toBe(1)
  })

  test("--json still emits one object carrying the key and the failure", async () => {
    const stdout = createCapture()
    const code = await run(
      ["keys", "create", "--json"],
      createTestDeps({ fetch: routes().fetch, store: lockedStore(), stdout }),
    )
    const parsed = JSON.parse(stdout.text.trim()) as { key: string; stored: boolean; storeError?: string }
    expect(parsed.key).toBe(FAIL_KEY)
    expect(parsed.stored).toBe(false)
    expect(parsed.storeError).toMatch(/locked/)
    expect(code).toBe(1)
  })
})

// Read:Write:Transfer (2026-09-24 spec, D6 / R17): `keys create --access` maps each level to the
// exact scope list the shared module mints for that preset, so a key created here is the same key
// the web picker creates. `--access` and `--scopes` together is a usage error, exit 2, no request.
describe("keys create --access (R17)", () => {
  const LEVELS: Array<[string, string[]]> = [
    ["read", ["account:read"]],
    [
      "read-write",
      ["launch:write", "launch:read", "activity:write", "swap:write", "lp:write", "perps:write", "account:read"],
    ],
    [
      "read-write-transfer",
      [
        "launch:write",
        "launch:read",
        "activity:write",
        "swap:write",
        "lp:write",
        "perps:write",
        "transfer:write",
        "account:read",
        "transfer:bound",
      ],
    ],
  ]
  // Both generations of spellings send identical scopes, without deprecation output.
  LEVELS.push(["write", LEVELS[1]?.[1] ?? []], ["withdraw", LEVELS[2]?.[1] ?? []], ["transfer", LEVELS[2]?.[1] ?? []])
  // Trade perps (BE-1583, 2026-10-17 C spec, section 7): exactly these two, nothing else.
  LEVELS.push(["trade-perps", ["account:read", "perps:write"]])
  for (const [level, scopes] of LEVELS) {
    test(`--access ${level} sends exactly the preset's scope list`, async () => {
      const { fetch, calls } = createRoutedFetch({
        "/api/v1/agent/keys": () =>
          jsonResponse(200, {
            success: true,
            key: "ck_live_FIXTURE_ACCESS_KEY",
            keyPrefix: "ck_liveacc",
            scopes,
            environment: "production",
          }),
      })
      const store = createFakeStore({ device_token: "cndl_dvc_x" })
      const stdout = createCapture()
      const code = await run(
        ["keys", "create", "--access", level, "--label", "rebalancer"],
        createTestDeps({ fetch, store, stdout }),
      )
      expect(code).toBe(0)
      expect(calls).toHaveLength(1)
      expect((JSON.parse(String(calls[0]?.init.body)) as Record<string, unknown>).scopes).toEqual(scopes)
      expect(stdout.text).not.toContain("No --access or --scopes given")
      expect(stdout.text).not.toMatch(/deprecated|alias/i)
    })
  }

  test("read-write-transfer calls out transfer:bound as fund-moving when the key is minted", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          key: "ck_live_FIXTURE_RWT_KEY",
          keyPrefix: "ck_livermt",
          scopes: LEVELS[2]?.[1],
          environment: "production",
        }),
    })
    const stdout = createCapture()
    const code = await run(
      ["keys", "create", "--access", "read-write-transfer"],
      createTestDeps({ fetch, store: createFakeStore({ device_token: "cndl_dvc_x" }), stdout }),
    )
    expect(code).toBe(0)
    expect(stdout.text).toContain("transfer:bound  moves funds")
  })

  test("--access with --scopes is a usage error, exit 2, with no request made", async () => {
    for (const argv of [
      ["keys", "create", "--access", "read", "--scopes", "account:read"],
      ["keys", "create", "--access", "read-write-transfer", "--scopes", "transfer:bound", "--json"],
    ]) {
      const { fetch, calls } = createRoutedFetch({})
      const stdout = createCapture()
      const stderr = createCapture()
      const code = await run(
        argv,
        createTestDeps({ fetch, store: createFakeStore({ device_token: "cndl_dvc_x" }), stdout, stderr }),
      )
      expect(code).toBe(2)
      expect(calls).toHaveLength(0)
      if (argv.includes("--json")) expect(JSON.parse(stdout.text).message).toContain("mutually exclusive")
      else expect(stderr.text).toContain("mutually exclusive")
    }
  })

  test("an unknown --access value is a usage error naming the three levels, with no request made", async () => {
    const { fetch, calls } = createRoutedFetch({})
    const stderr = createCapture()
    const code = await run(
      ["keys", "create", "--access", "full"],
      createTestDeps({ fetch, store: createFakeStore({ device_token: "cndl_dvc_x" }), stderr }),
    )
    expect(code).toBe(2)
    expect(calls).toHaveLength(0)
    expect(stderr.text).toContain("read, write, withdraw")
  })

  test("trade-perps names perps:write when the key is minted, and Trade perps is its Access", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          key: "ck_live_FIXTURE_PERPS_KEY",
          keyPrefix: "ck_liveprp",
          scopes: ["account:read", "perps:write"],
          environment: "production",
        }),
    })
    const stdout = createCapture()
    const code = await run(
      ["keys", "create", "--access", "trade-perps"],
      createTestDeps({ fetch, store: createFakeStore({ device_token: "cndl_dvc_x" }), stdout }),
    )
    expect(code).toBe(0)
    expect(stdout.text).toContain("perps:write   trades Hyperliquid perps")
  })

  test("keys access cannot move a key to trade-perps: the access change knows only three levels", async () => {
    const { fetch, calls } = createRoutedFetch({})
    const stderr = createCapture()
    const code = await run(
      ["keys", "access", "abcd1234", "--access", "trade-perps"],
      createTestDeps({ fetch, store: createFakeStore({ device_token: "cndl_dvc_x" }), stderr }),
    )
    expect(code).toBe(2)
    expect(calls).toHaveLength(0)
    expect(stderr.text).toContain("read, write, withdraw")
  })
})

// R18: `keys list` reads the shared classification, so the third preset prints its name and a
// key holding transfer:bound in any other combination prints its chip words, Withdraw included.
describe("keys list: Withdraw (R18)", () => {
  test("prints Withdraw for the preset and Withdraw for a custom set", async () => {
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          success: true,
          tier: "pro",
          keys: [
            {
              keyPrefix: "ck_livermt",
              label: "rebalancer",
              scopes: [
                "transfer:bound",
                "account:read",
                "launch:write",
                "launch:read",
                "activity:write",
                "swap:write",
                "transfer:write",
              ],
              environment: "production",
              createdAt: 1000,
            },
            {
              keyPrefix: "ck_livecus",
              scopes: ["account:read", "transfer:write", "transfer:bound"],
              environment: "production",
              createdAt: 2000,
            },
          ],
        }),
    })
    const stdout = createCapture()
    const code = await run(
      ["keys", "list"],
      createTestDeps({ fetch, store: createFakeStore({ device_token: "cndl_dvc_x" }), stdout }),
    )
    expect(code).toBe(0)
    const [, ...tableLines] = stdout.text.split("\n")
    const first = tableLines.find((line) => line.trimStart().startsWith("ck_livermt"))
    const second = tableLines.find((line) => line.trimStart().startsWith("ck_livecus"))
    expect(first?.trimStart()).toMatch(/^ck_livermt {2}rebalancer {2}Withdraw {2,}allowed /)
    expect(second).toContain("Transfer, Withdraw")
    expect(second).not.toMatch(/ {2}Withdraw {2}/)
  })
})

describe("keys output kit", () => {
  const keys = [
    {
      keyPrefix: "live-prefix",
      label: "worker",
      scopes: ["account:read"],
      environment: "production",
      createdAt: Date.UTC(2026, 9, 27),
      lastUsedAt: Date.UTC(2026, 9, 28, 1, 59),
    },
    {
      keyPrefix: "revoked-prefix",
      label: "retired",
      scopes: ["account:read"],
      environment: "production",
      createdAt: Date.UTC(2025, 8, 23),
      revokedAt: Date.UTC(2026, 9, 27, 22, 36),
    },
  ]
  async function list(args: string[], width = 100, plain = false) {
    const stdout = createCapture()
    const stderr = createCapture()
    const { fetch } = createRoutedFetch({ "/api/v1/agent/keys": () => jsonResponse(200, { keys }) })
    const code = await run(
      ["keys", "list", ...args],
      createTestDeps({
        fetch,
        store: createFakeStore({ device_token: "fixture" }),
        stdout,
        stderr,
        columns: { stdout: width },
        now: () => Date.UTC(2026, 9, 28, 2),
        presentation: { plain },
      }),
    )
    return { code, stdout: stdout.text, stderr: stderr.text }
  }
  test("live rows by default; --all adds revoked rows and their short UTC time", async () => {
    const live = await list([])
    expect(live.code).toBe(0)
    expect(live.stdout).toContain("live-prefix")
    expect(live.stdout).not.toContain("revoked-prefix")
    expect(live.stdout).toContain("1 live · 1 revoked (--all to show)")
    expect(live.stdout).toContain("1 min ago")
    expect(live.stdout).toContain("Oct 27")
    expect(live.stdout).not.toContain("2026-10-27T")
    const all = await list(["--all"], 250)
    expect(all.code).toBe(0)
    expect(all.stdout).toContain("revoked-prefix")
    expect(all.stdout).toContain("Revoked")
    expect(all.stdout).toContain("Oct 27 22:36Z")
    expect(all.stdout).toContain("Sep 23 2025")
    expect(all.stdout).not.toContain("--all to show")
  })
  test("JSON stays the complete raw payload with --all, --scopes, or neither", async () => {
    for (const flags of [[], ["--all"], ["--scopes"], ["--all", "--scopes"]]) {
      const result = await list(["--json", ...flags], 40)
      expect(result.code).toBe(0)
      expect(result.stdout).toBe(`${JSON.stringify({ keys })}\n`)
      expect(result.stderr).toBe("")
    }
  })
  test("40, 80 and 100 column tables fit and preserve full prefixes, including --all --scopes", async () => {
    for (const width of [40, 80, 100]) {
      for (const flags of [[], ["--all"], ["--scopes"], ["--all", "--scopes"]]) {
        const result = await list(flags, width)
        const table = result.stdout.split("API keys\n\n")[1]?.split("\n\n")[0] ?? ""
        expect(table).toContain("live-prefix")
        if (flags.includes("--all")) expect(table).toContain("revoked-prefix")
        else expect(table).not.toContain("revoked-prefix")
        if (width === 40) expect(table).not.toContain("Minted by")
        for (const line of table.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(width)
      }
    }
  })
  test("--all --scopes at 40 columns fits a normal nine-character prefix", async () => {
    const key = {
      keyPrefix: "ck_liveaa",
      label: "worker",
      scopes: ["account:read"],
      environment: "production",
      createdAt: Date.UTC(2026, 9, 27),
      revokedAt: Date.UTC(2026, 9, 27, 22, 36),
    }
    const { fetch } = createRoutedFetch({ "/api/v1/agent/keys": () => jsonResponse(200, { keys: [key] }) })
    for (const width of [40, 80, 100]) {
      const stdout = createCapture()
      const code = await run(
        ["keys", "list", "--all", "--scopes", "--plain"],
        createTestDeps({
          fetch,
          store: createFakeStore({ device_token: "fixture" }),
          stdout,
          columns: { stdout: width },
          now: () => Date.UTC(2026, 9, 28, 2),
          presentation: { plain: true },
        }),
      )
      expect(code).toBe(0)
      const table = stdout.text.split("API keys\n\n")[1]?.split("\n\n")[0] ?? ""
      expect(table).toContain("ck_liveaa")
      expect(table).not.toContain("ck_liv…")
      expect(table).not.toContain("ck_l...")
      if (width >= 80) {
        expect(table).toContain("Name")
        expect(table).toContain("Scopes")
        expect(table).toContain("Revoked")
      }
      for (const line of table.split("\n")) expect(displayWidth(line)).toBeLessThanOrEqual(width)
    }
  })
  test("plain output has ASCII markers and no ANSI escapes", async () => {
    const result = await list([], 80, true)
    expect(result.stdout).toContain("1 live - 1 revoked")
    expect(result.stdout).not.toContain("·")
    expect(result.stdout).not.toContain("–")
    expect(result.stdout).not.toContain("\u001b[")
  })
  test("creation keeps the full key once and separates the warning from fields in plain mode", async () => {
    const key = "ck_live_FIXTURE_FULL_KEY_THAT_MUST_NEVER_BE_CLIPPED_AT_TERMINAL_WIDTH"
    const stdout = createCapture()
    const stderr = createCapture()
    const { fetch } = createRoutedFetch({
      "/api/v1/agent/keys": () =>
        jsonResponse(200, {
          key,
          keyPrefix: "full-prefix",
          scopes: ["account:read", "swap:write", "transfer:write", "transfer:bound", "perps:write"],
          environment: "production",
          embeddedWallet: "denied",
        }),
    })
    const code = await run(
      ["keys", "create", "--plain"],
      createTestDeps({
        fetch,
        store: createFakeStore({ device_token: "fixture" }),
        stdout,
        stderr,
        columns: { stdout: 80 },
      }),
    )
    expect(code).toBe(0)
    expect(stdout.text.split(key)).toHaveLength(2)
    expect(stdout.text).toContain(`ok API key created\n\n  ${key}\n\n  ! Shown once. Store it now.\n\n`)
    const normalized = stdout.text.replace(/\s+/g, " ")
    expect(normalized).toContain("moves funds -- this key can execute swaps on your behalf")
    expect(normalized).toContain("moves funds -- this key can transfer assets between your wallets")
    expect(normalized).toContain("to your linked wallets and its vault")
    expect(normalized).toContain("trades Hyperliquid perps")
    expect(stdout.text).toContain("candle keys update full-prefix --embedded-wallet allow")
    expect(stderr.text).toBe("")
    expect(stdout.text).not.toContain("\u001b[")
  })
})

test("key screens put human errors and fixes on stderr; JSON retains its stdout envelope", async () => {
  for (const command of ["list", "create"]) {
    const { fetch } = createRoutedFetch({})
    const stdout = createCapture(),
      stderr = createCapture()
    expect(await run(["keys", command, "--plain"], createTestDeps({ fetch, stdout, stderr }))).toBe(1)
    expect(stderr.text).toBe("x No device token available.\n\n  Run:   candle auth login\n")
    expect(stdout.text).not.toContain("No device token")
    const machineOut = createCapture(),
      machineErr = createCapture()
    expect(
      await run(["keys", command, "--json"], createTestDeps({ fetch, stdout: machineOut, stderr: machineErr })),
    ).toBe(1)
    expect(JSON.parse(machineOut.text)).toEqual({
      ok: false,
      code: "NO_DEVICE_TOKEN",
      message: "No device token available.",
      suggestion: "Run: candle auth login",
    })
    expect(machineErr.text).toBe("")
  }
})
