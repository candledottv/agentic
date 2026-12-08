/**
 * Same ceremony: over the prompt channel a command asks the same things, in the same order, in the
 * same words, and ends the same way as on a terminal (`--plain`, the words a view draws). Each case
 * runs the command twice from the same files and the same random stream, answered by the same
 * person from what they saw, and the two transcripts must be equal. The channel's own claims ride
 * along: each step's kind, a device wait named as the terminal names it, no secret answer echoed
 * back, written to disk or left on the process's own stdout and stderr.
 */
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import { chmod, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { sha256 } from "@noble/hashes/sha256"
import { base64 } from "@scure/base"
import { Transaction } from "@solana/web3.js"
import { INIT_PASSPHRASE_PROMPT } from "../commands/vault-init"
import { RESTORE_PASSPHRASE_PROMPT } from "../commands/vault-restore"
import type { Deps } from "../deps"
import { AUTHDATA_FLAG_UP, AUTHDATA_FLAG_UV, handleLine, RP_ID } from "../fido2-helper/protocol"
import { type HelperScript, scriptedBackend } from "../fido2-helper/test-backend"
import { run } from "../index"
import { SECRET_REFS } from "../secret-store"
import { tempDirs } from "../temp-dirs.test-support"
import {
  createFakeConfigStore,
  createFakeStore,
  createRoutedFetch,
  createTestDeps,
  jsonResponse,
} from "../test-support"
import { HELPER_ENV } from "../vault/fido2"
import { SAVED_IT_PROMPT } from "../vault/passphrase"
import { closeVault, commitVault } from "../vault/store"
import { generatedPassphraseFrom, makeVault, reopen, testClock, useCheapKdf } from "../vault/test-vault"
import { CLI_VERSION } from "../version"
import type { FactorStep, PromptChannelEvent } from "./contract"
import {
  answered,
  bothWays,
  CANCEL,
  type Ceremony,
  filesUnder,
  overChannel,
  type Person,
  snapshot,
  withSeed,
} from "./view.test-support"

setDefaultTimeout(120_000)
useCheapKdf()
const tempDir = tempDirs()

const RPC = "https://rpc.test/rpc"
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N"
const DESTINATION = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"
const PIN = "482913"

const noNetwork = (async () => {
  throw new Error("this ceremony makes no network call")
}) as unknown as typeof fetch

/** A Solana RPC that lands every send. A sweep empties the TEE wallet it pays from. */
function solanaRpc(tee = "") {
  let teeLamports = 100_000
  return async (req: { init: RequestInit }) => {
    const { method, params, id } = JSON.parse(String(req.init.body))
    const reply = (result: unknown) => jsonResponse(200, { id, jsonrpc: "2.0", result })
    switch (method) {
      case "getLatestBlockhash":
        return reply({ value: { blockhash: BLOCKHASH } })
      case "getFeeForMessage":
        return reply({ value: 5000 })
      case "getBalance":
        return reply({ value: params[0] === tee ? teeLamports : 10_000_000_000 })
      case "getTokenAccountsByOwner":
        return reply({ value: [] })
      case "getMinimumBalanceForRentExemption":
        return reply(890_880)
      case "isBlockhashValid":
        return reply({ value: true })
      case "sendTransaction": {
        if (Transaction.from(Buffer.from(params[0], "base64")).feePayer?.toBase58() === tee) teeLamports = 0
        return reply("UntrustedRpcEcho")
      }
      case "getSignatureStatuses":
        return reply({ value: [{ confirmationStatus: "finalized", err: null }] })
      default:
        throw new Error(`unexpected RPC method ${method}`)
    }
  }
}

/** Answers by the first rule whose pattern the prompt contains or matches. */
function personFrom(
  rules: Array<[string | RegExp, string | typeof CANCEL | ((screen: string, prompt: string) => string)]>,
): Person {
  return (prompt, screen) => {
    for (const [pattern, answer] of rules) {
      if (typeof pattern === "string" ? prompt.includes(pattern) : pattern.test(prompt)) {
        return typeof answer === "function" ? answer(screen, prompt) : answer
      }
    }
    throw new Error(`the person has no answer for: ${prompt}`)
  }
}

/** The 24 words as the ceremony rendered them, read off the screen the way a person copies them. */
function wordsOnScreen(screen: string): string[] {
  const words: string[] = []
  for (const line of screen.split("\n")) {
    if (!/^ {4} ?\d+\. [a-z]/.test(line)) continue
    for (const match of line.matchAll(/(\d+)\. ([a-z]+)/g)) words[Number(match[1]) - 1] = match[2] as string
  }
  return words
}

function wordAsked(screen: string, prompt: string): string {
  const position = Number(/Type word (\d+):/.exec(prompt)?.[1])
  return wordsOnScreen(screen)[position - 1] ?? ""
}

/** The run pair's shared claims; returns the channel run for the case's own. */
async function sameCeremony(c: Ceremony, expectedExit: number) {
  const { terminal, channel } = await bothWays(c)
  expect(terminal.exitCode).toBe(expectedExit)
  expect(channel.events).toEqual(terminal.events)
  expect(channel.exitCode).toBe(terminal.exitCode)

  expect(channel.frames[0]).toEqual({ v: 1, type: "hello", protocol: 1, cli: CLI_VERSION })
  expect(channel.frames.at(-1)).toEqual({ v: 1, type: "end", exitCode: expectedExit })
  expect(channel.closed).toBe(true)
  expect(channel.stdout).toBe("")
  expect(channel.stderr).toBe("")
  let lastId = 0
  for (const frame of channel.frames) {
    expect(frame.v).toBe(1)
    if (frame.type !== "step") continue
    expect(frame.id).toBe(lastId + 1)
    lastId = frame.id
    expect(frame.secret).toBe(frame.kind === "secret")
  }

  for (const secret of channel.secrets) {
    const after = JSON.stringify(channel.frames.slice(secret.afterFrame))
    expect(after.includes(secret.text)).toBe(false)
    for (const file of await filesUnder(c.dirs)) expect(file.includes(secret.text)).toBe(false)
  }
  return channel
}

function factorSteps(frames: PromptChannelEvent[]): FactorStep[] {
  return frames.filter((frame): frame is FactorStep => frame.type === "step" && frame.kind === "factor")
}

/** Every factor step is followed by its `done`, and names what the terminal line before it named. */
function expectFactorWaits(frames: PromptChannelEvent[]): FactorStep[] {
  const steps = factorSteps(frames)
  for (const step of steps) {
    const at = frames.indexOf(step)
    const shownBefore = frames
      .slice(0, at)
      .filter((frame) => frame.type === "step" && frame.kind === "show")
      .map((frame) => (frame as { text: string }).text)
      .join("")
      .trimEnd()
      .split("\n")
      .at(-1)
    expect(step.text).toBe(shownBefore?.trim() ?? "")
    expect(frames.slice(at + 1).some((frame) => frame.type === "done" && frame.id === step.id)).toBe(true)
  }
  return steps
}

// ── Sends from the vault ──────────────────────────────────────────────────────────────────────

describe("sends from the vault: the same ceremony over the channel", () => {
  let made: Awaited<ReturnType<typeof makeVault>>
  let cold = ""
  let tee = ""

  beforeAll(async () => {
    made = await makeVault()
    closeVault(made.vault)
    const setup = createTestDeps({
      fetch: noNetwork,
      env: { CANDLE_CONFIG_DIR: made.dir, HOME: made.dir },
      promptSecret: async () => made.passphrase,
    })
    for (const label of ["cold", "tee"]) {
      expect(await run(["vault", "new-key", "--chain", "solana", "--label", label], setup)).toBe(0)
    }
    const opened = await reopen(made.path)
    cold = opened.index.entries.find((entry) => entry.label === "cold")?.address ?? ""
    const entry = opened.index.entries.find((candidate) => candidate.label === "tee")
    if (entry === undefined) throw new Error("no tee entry")
    tee = entry.address
    entry.role = "tee-wallet"
    entry.exposure.everRemoteExposed = true
    entry.linkedWalletId = "lw_test"
    entry.tee = {
      network: "solana-mainnet",
      lifecycle: "enabled",
      vaultDestination: cold,
      remoteAuthority: "verified-active",
      destinationExposureAccepted: true,
      boundKeyPrefix: "ck_live_test",
      grantIdentity: { account: "TestAccount", apiBaseUrl: "https://api.test", source: "recorded-at-operation" },
    }
    await commitVault(opened, { index: opened.index }, testClock)
    closeVault(opened)
  })

  const sendDeps = () => ({
    fetch: createRoutedFetch({
      "/rpc": solanaRpc(tee),
      "/api/v1/agent/wallets/lw_test": () =>
        jsonResponse(200, { success: true, state: "quarantined", remoteAuthority: "verified-denied", complete: true }),
      "/api/v1/agent/wallets/lw_test/lifecycle": () =>
        jsonResponse(200, { success: true, state: "quarantined", remoteAuthority: "verified-denied" }),
      "/api/v1/agent/wallets/lw_test/swept": () => jsonResponse(200, { success: true, state: "swept" }),
    }).fetch,
    store: createFakeStore({ api_key: "ck_live_test" }),
    env: { CANDLE_CONFIG_DIR: made.dir, HOME: made.dir },
  })
  const sender = (confirm: string | typeof CANCEL = "confirm") =>
    personFrom([
      ["Vault passphrase", made.passphrase],
      ["Type confirm to", confirm],
    ])

  test("vault transfer", async () => {
    const channel = await sameCeremony(
      {
        argv: [
          "vault",
          "transfer",
          DESTINATION,
          "--from",
          "cold",
          "--amount",
          "0.1",
          "--asset",
          "SOL",
          "--rpc-url",
          RPC,
        ],
        deps: sendDeps,
        person: sender(),
        dirs: [made.dir],
      },
      0,
    )
    const steps = answered(channel.frames)
    expect(steps.map((step) => step.kind)).toEqual(["secret", "confirm"])
    expect(steps[1]).toMatchObject({ word: "confirm", text: `Type confirm to send 0.1 SOL to ${DESTINATION}: ` })
  })

  test("vault transfer --json: its result is in the stdout steps, and nothing reaches the process's own stdout", async () => {
    const channel = await sameCeremony(
      {
        argv: [
          "vault",
          "transfer",
          DESTINATION,
          "--from",
          "cold",
          "--amount",
          "0.1",
          "--asset",
          "SOL",
          "--rpc-url",
          RPC,
          "--json",
        ],
        deps: sendDeps,
        person: sender(),
        dirs: [made.dir],
      },
      0,
    )
    const stdout = channel.events
      .filter((event) => event[0] === "show" && event[1] === "stdout")
      .map((event) => event[2])
      .join("")
    expect(JSON.parse(stdout.trimEnd().split("\n").at(-1) ?? "")).toMatchObject({ ok: true, to: DESTINATION })
  })

  test("vault transfer, declined at the typed confirm: nothing sent, the same ending", async () => {
    await sameCeremony(
      {
        argv: [
          "vault",
          "transfer",
          DESTINATION,
          "--from",
          "cold",
          "--amount",
          "0.1",
          "--asset",
          "SOL",
          "--rpc-url",
          RPC,
        ],
        deps: sendDeps,
        person: sender("no"),
        dirs: [made.dir],
      },
      5,
    )
  })

  test("vault transfer, cancelled at the typed confirm: a cancel ends it as Ctrl-C does", async () => {
    const { channel } = await bothWays({
      argv: ["vault", "transfer", DESTINATION, "--from", "cold", "--amount", "0.1", "--asset", "SOL", "--rpc-url", RPC],
      deps: sendDeps,
      person: sender(CANCEL),
      dirs: [made.dir],
    }).then(async (pair) => {
      expect(pair.channel.events).toEqual(pair.terminal.events)
      expect(pair.channel.exitCode).toBe(pair.terminal.exitCode)
      return pair
    })
    expect(channel.exitCode).not.toBe(0)
    expect(channel.screen).toContain("Interrupted (Ctrl-C)")
  })

  test("vault fund", async () => {
    const channel = await sameCeremony(
      {
        argv: ["vault", "fund", tee, "--amount", "0.1", "--asset", "SOL", "--rpc-url", RPC],
        deps: sendDeps,
        person: sender(),
        dirs: [made.dir],
      },
      0,
    )
    expect(answered(channel.frames).map((step) => step.kind)).toEqual(["secret", "confirm"])
  })

  test("tee sweep", async () => {
    const channel = await sameCeremony(
      { argv: ["tee", "sweep", tee, "--rpc-url", RPC], deps: sendDeps, person: sender(), dirs: [made.dir] },
      0,
    )
    const steps = answered(channel.frames)
    expect(steps.map((step) => step.kind)).toEqual(["secret", "confirm"])
    expect(steps[1]?.text).toBe(`Type confirm to sweep everything to ${cold}: `)
  })

  const transferArgv = () => [
    "vault",
    "transfer",
    DESTINATION,
    "--from",
    "cold",
    "--amount",
    "0.1",
    "--asset",
    "SOL",
    "--rpc-url",
    RPC,
  ]

  test("no new way in: no environment value skips, answers or shortens a step over the channel", async () => {
    const hostile = {
      CANDLE_YES: "1",
      CANDLE_ASSUME_YES: "1",
      CANDLE_CONFIRM: "confirm",
      CANDLE_NONINTERACTIVE: "1",
      CANDLE_PASSPHRASE: made.passphrase,
      CANDLE_VAULT_PASSPHRASE: made.passphrase,
      CANDLE_PIN: PIN,
      CANDLE_PROMPT_FD: "3",
      CANDLE_PROMPT_ANSWERS: "confirm",
      CANDLE_FACTOR: "passphrase",
      CI: "1",
    }
    const ceremony = (env: Record<string, string>): Ceremony => ({
      argv: transferArgv(),
      deps: () => {
        const base = sendDeps()
        return { ...base, env: { ...base.env, ...env } }
      },
      person: sender(),
      dirs: [made.dir],
    })
    const restore = await snapshot([made.dir])
    const clean = await withSeed(7, () => overChannel(ceremony({})))
    await restore()
    const withHostileEnv = await withSeed(7, () => overChannel(ceremony(hostile)))
    expect(clean.exitCode).toBe(0)
    expect(withHostileEnv.events).toEqual(clean.events)
    expect(answered(withHostileEnv.frames).map((step) => step.kind)).toEqual(["secret", "confirm"])
  })

  test("no new way in: CANDLE_KEYSTORE_PASSPHRASE is refused over the channel before anything is asked", async () => {
    const channel = await overChannel({
      argv: transferArgv(),
      deps: () => {
        const base = sendDeps()
        return { ...base, env: { ...base.env, CANDLE_KEYSTORE_PASSPHRASE: made.passphrase } }
      },
      person: sender(),
      dirs: [made.dir],
    })
    expect(channel.exitCode).toBe(1)
    expect(answered(channel.frames)).toEqual([])
    expect(channel.screen).toContain("CANDLE_KEYSTORE_PASSPHRASE is set")
  })

  test("no new way in: no flag skips a step or carries an answer on a vault send", async () => {
    const shortcuts = [
      ["--yes"],
      ["-y"],
      ["--confirm"],
      ["--force"],
      ["--no-confirm"],
      ["--assume-yes"],
      ["--non-interactive"],
      ["--passphrase", made.passphrase],
      ["--pin", PIN],
      ["--answer", "confirm"],
    ]
    const sends = [transferArgv(), ["vault", "fund", tee, "--amount", "0.1", "--asset", "SOL", "--rpc-url", RPC]]
    for (const argv of sends) {
      for (const flag of shortcuts) {
        const channel = await overChannel({
          argv: [...argv, ...flag],
          deps: sendDeps,
          person: sender(),
          dirs: [made.dir],
        })
        expect(channel.exitCode).toBe(2)
        expect(answered(channel.frames)).toEqual([])
      }
    }
  })
})

// ── Promote ───────────────────────────────────────────────────────────────────────────────────

describe("vault promote: the same ceremony over the channel", () => {
  const API = "https://api.prc.test"
  const ACCOUNT = "PRCAccountABCDEFGH1234567890xyzabc"
  const API_KEY = `cndl_live_${"prcprcpr".padEnd(43, "x")}`
  let made: Awaited<ReturnType<typeof makeVault>>
  let encryptionPublicKey = ""

  beforeAll(async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
    encryptionPublicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64")
    made = await makeVault()
    closeVault(made.vault)
    const setup = createTestDeps({
      fetch: noNetwork,
      env: { CANDLE_CONFIG_DIR: made.dir, HOME: made.dir },
      promptSecret: async () => made.passphrase,
    })
    expect(await run(["vault", "new-key", "--chain", "solana", "--label", "cold"], setup)).toBe(0)
  })

  test("vault promote --from", async () => {
    const deps = (): Partial<Deps> & { fetch: typeof fetch } => ({
      fetch: createRoutedFetch({
        "/api/v1/agent/wallets/room": () =>
          jsonResponse(200, { success: true, tier: "max", active: 0, cap: 1000, room: 1000 }),
        "/api/v1/agent/wallets/import/init": () =>
          jsonResponse(200, { success: true, encryptionPublicKey: encryptionPublicKey }),
        "/api/v1/agent/wallets/import/submit": (req) => {
          const body = JSON.parse(String(req.init.body))
          return jsonResponse(200, {
            success: true,
            id: "lw_fresh",
            address: body.address,
            chain: "solana",
            privyWalletId: "pw_fresh",
            profile: "ember-tee",
            boundKeyPrefix: "ck_live_f",
            vaultDestination: body.vaultDestination,
            remoteAuthority: "verified-active",
          })
        },
      }).fetch,
      store: createFakeStore({ "profile:prc:api_key": API_KEY }),
      env: { CANDLE_CONFIG_DIR: made.dir, HOME: made.dir, CANDLE_API_URL: API },
      ...createFakeConfigStore({
        activeProfile: "prc",
        profiles: { prc: { account: ACCOUNT, apiUrl: API, accountCachedAt: testClock.now() } },
      }),
    })
    const channel = await sameCeremony(
      {
        argv: ["vault", "promote", "--from", "cold", "--json"],
        deps,
        person: personFrom([
          ["Vault passphrase", made.passphrase],
          ["Type confirm to", "confirm"],
        ]),
        dirs: [made.dir],
      },
      0,
    )
    expect(answered(channel.frames).map((step) => step.kind)).toEqual(["secret", "confirm"])
  })
})

// ── The vault's own life: init, a factor, backup, the phrase, restore ────────────────────────

const HMAC_SECRET = base64.encode(new Uint8Array(32).map((_, i) => (i * 37 + 11) & 0xff))
const CREDENTIAL = base64.encode(new Uint8Array(48).map((_, i) => (i * 7 + 3) & 0xff))
const AAGUID = "2fc0579f811347eab116bb5a8db9202a"

function verifiedAuthData(): string {
  const out = new Uint8Array(37)
  out.set(sha256(new TextEncoder().encode(RP_ID)), 0)
  out[32] = AUTHDATA_FLAG_UP | AUTHDATA_FLAG_UV
  return base64.encode(out)
}

/** One PIN-protected YubiKey, answered in process by the helper's real protocol code. */
function securityKeyDeps(dir: string): Pick<Deps, "spawnHelper"> & { env: Record<string, string> } {
  const script: HelperScript = {
    devices: [
      {
        path: "/dev/hidraw3",
        product: "YubiKey 5 NFC",
        manufacturer: "Yubico",
        aaguid: AAGUID,
        extensions: ["hmac-secret", "credProtect"],
        options: { rk: true, clientPin: true, uv: false },
      },
    ],
    register: { credentialId: CREDENTIAL, aaguid: AAGUID, authData: verifiedAuthData() },
    assert: { hmacSecret: HMAC_SECRET, authData: verifiedAuthData() },
  }
  return {
    env: { CANDLE_CONFIG_DIR: dir, HOME: dir, [HELPER_ENV]: join(dir, "..", "candle-fido2") },
    spawnHelper: async (_path, line) => {
      const response = handleLine(line, () => scriptedBackend(script))
      return { stdout: `${JSON.stringify(response)}\n`, stderr: "", exitCode: response.ok ? 0 : 1, signal: null }
    },
  }
}

describe("the vault's life over the channel: init, factor add, backup and verify, the phrase, restore", () => {
  let home = ""
  let dir = ""
  let vaultPath = ""
  let passphrase = ""
  let words: string[] = []
  let backupDir = ""
  const lifeDeps = () => ({ fetch: noNetwork, ...securityKeyDeps(dir) })

  beforeAll(async () => {
    home = tempDir("candle-channel-life-")
    dir = join(home, "config")
    await Bun.write(join(dir, ".keep"), "")
    vaultPath = join(dir, "vault.enc")
    await writeFile(join(home, "candle-fido2"), "#!/bin/sh\nexit 1\n")
    await chmod(join(home, "candle-fido2"), 0o755)
    backupDir = tempDir("candle-channel-backup-")
  })

  test("vault init, with the recovery phrase shown, read back and cleared", async () => {
    const channel = await sameCeremony(
      {
        argv: ["vault", "init", "--keystore", vaultPath],
        deps: lifeDeps,
        person: personFrom([
          [INIT_PASSPHRASE_PROMPT, ""],
          [SAVED_IT_PROMPT, ""],
          ["Show the recovery phrase now?", "yes"],
          ["Vault passphrase, again", (screen) => generatedPassphraseFrom(screen)],
          ["Type understood", "understood"],
          ["Press Enter when you have saved the 24 words", ""],
          [/Type word \d+:/, wordAsked],
        ]),
        dirs: [dir],
      },
      0,
    )
    passphrase = generatedPassphraseFrom(channel.screen)
    words = wordsOnScreen(channel.screen)
    expect(words).toHaveLength(24)
    const kinds = answered(channel.frames).map((step) => [step.kind, step.kind === "line" ? step.enter : undefined])
    expect(kinds.slice(0, 4)).toEqual([
      ["line", false],
      ["line", true],
      ["confirm", undefined],
      ["secret", undefined],
    ])
    expect(channel.frames.filter((frame) => frame.type === "step" && frame.kind === "clear")).toHaveLength(2)
  })

  test("vault factor add security-key: the PIN is a secret step, each touch a factor step", async () => {
    const channel = await sameCeremony(
      {
        argv: ["vault", "factor", "add", "security-key", "--label", "desk key", "--keystore", vaultPath],
        deps: lifeDeps,
        person: personFrom([
          ["PIN for YubiKey 5 NFC", PIN],
          ["Current vault passphrase", () => passphrase],
        ]),
        dirs: [dir],
      },
      0,
    )
    expect(answered(channel.frames).map((step) => step.kind)).toEqual(["secret", "secret"])
    const waits = expectFactorWaits(channel.frames)
    expect(waits.map((step) => step.factor)).toEqual(["security-key", "security-key", "security-key"])
    expect(waits[0]?.text).toBe("Touch YubiKey 5 NFC to register the vault's credential on it.")
  })

  test("vault transfer unlocked by the security key: the wait names the send", async () => {
    const setup = createTestDeps({
      ...lifeDeps(),
      promptLine: async () => "passphrase",
      promptSecret: async () => passphrase,
    })
    expect(
      await run(["vault", "new-key", "--chain", "solana", "--label", "cold", "--keystore", vaultPath], setup),
    ).toBe(0)
    const channel = await sameCeremony(
      {
        argv: [
          "vault",
          "transfer",
          DESTINATION,
          "--from",
          "cold",
          "--amount",
          "0.1",
          "--asset",
          "SOL",
          "--rpc-url",
          RPC,
          "--keystore",
          vaultPath,
        ],
        deps: () => ({ ...lifeDeps(), fetch: createRoutedFetch({ "/rpc": solanaRpc() }).fetch }),
        person: personFrom([
          ["Unlock with:", "1"],
          ["PIN for YubiKey 5 NFC", PIN],
          ["Type confirm to", "confirm"],
        ]),
        dirs: [dir],
      },
      0,
    )
    const steps = answered(channel.frames)
    expect(steps.map((step) => step.kind)).toEqual(["line", "secret", "confirm"])
    expect(steps[0]).toMatchObject({ kind: "line", choices: [{ answer: "1" }, { answer: "2", label: "Passphrase" }] })
    const waits = expectFactorWaits(channel.frames)
    expect(waits.map((step) => [step.factor, step.text])).toEqual([
      ["security-key", `Touch YubiKey 5 NFC to send 0.1 SOL to ${DESTINATION}.`],
    ])
  })

  test("vault backup", async () => {
    const to = join(backupDir, "copy.enc")
    await sameCeremony(
      {
        argv: ["vault", "backup", "--to", to, "--keystore", vaultPath],
        deps: lifeDeps,
        person: personFrom([
          ["Unlock with:", "passphrase"],
          ["Vault passphrase", () => passphrase],
        ]),
        dirs: [dir, backupDir],
      },
      0,
    )
  })

  test("vault verify-backup", async () => {
    await sameCeremony(
      {
        argv: ["vault", "verify-backup", join(backupDir, "copy.enc"), "--keystore", vaultPath],
        deps: lifeDeps,
        person: personFrom([
          ["Unlock with:", "1"],
          ["PIN for YubiKey 5 NFC", PIN],
          ["Vault passphrase", () => passphrase],
        ]),
        dirs: [dir, backupDir],
      },
      0,
    )
  })

  test("vault phrase show", async () => {
    const channel = await sameCeremony(
      {
        argv: ["vault", "phrase", "show", "--keystore", vaultPath],
        deps: lifeDeps,
        person: personFrom([
          ["Unlock with:", "passphrase"],
          ["Vault passphrase", () => passphrase],
          ["Type understood", "understood"],
          ["Press Enter when you have saved the 24 words", ""],
          [/Type word \d+:/, wordAsked],
        ]),
        dirs: [dir],
      },
      0,
    )
    expect(wordsOnScreen(channel.screen)).toEqual(words)
    expect(channel.frames.filter((frame) => frame.type === "step" && frame.kind === "clear")).toHaveLength(2)
  })

  test("vault restore", async () => {
    const restoreHome = tempDir("candle-channel-restore-")
    const channel = await sameCeremony(
      {
        argv: ["vault", "restore", "--phrase", "--count", "1", "--keystore", join(restoreHome, "vault.enc")],
        deps: () => ({
          fetch: createRoutedFetch({
            "/api/v1/agent/wallets/embedded": () => jsonResponse(200, { success: true, account: "AcctRestore111" }),
            "/api/v1/agent/wallets": () => jsonResponse(200, { success: true, page: [], isDone: true }),
          }).fetch,
          store: createFakeStore({ [SECRET_REFS.apiKey]: "ck_live_testkey" }),
          env: { CANDLE_CONFIG_DIR: restoreHome, HOME: restoreHome },
        }),
        person: personFrom([
          ["Recovery phrase", () => words.join(" ")],
          [RESTORE_PASSPHRASE_PROMPT, ""],
          ["Type it back in full", (screen) => generatedPassphraseFrom(screen)],
          ["Type confirm to", "confirm"],
        ]),
        dirs: [restoreHome],
      },
      0,
    )
    expect(answered(channel.frames).map((step) => step.kind)).toEqual(["secret", "line", "secret", "confirm"])
  })
})

// ── The owner's transfer from the embedded wallet (D3) ────────────────────────────────────────

describe("candle transfer by the owner's sign-in: the browser confirm reads the same over the channel", () => {
  const SUMMARY = `Send 0.1 SOL on Solana from your embedded wallet to an approved withdrawal address\nTo: ${DESTINATION}\nSaved as: "cold"`
  const ownerDeps = (home: string) => () => ({
    fetch: createRoutedFetch({
      "/api/v1/agent/transfer/owner": [
        () =>
          jsonResponse(403, {
            error: {
              code: "OWNER_CONFIRM_REQUIRED",
              message: "Confirm this in your browser.",
              retryable: true,
              ownerConfirm: {
                confirmId: "c".repeat(43),
                userCode: "KQ7M-3XPD",
                verificationUri: "https://candle.tv/dev/agent/confirm",
                verificationUriComplete: "https://candle.tv/dev/agent/confirm?code=KQ7M-3XPD",
                expiresIn: 300,
                interval: 5,
                step: "embedded_wallet.transfer",
                summary: SUMMARY,
                reason: "required",
              },
            },
          }),
        (req) => jsonResponse(200, { success: true, signature: "OwnerSig1", ...JSON.parse(String(req.init.body)) }),
      ],
      "/api/v1/agent/device/confirm/status": () =>
        jsonResponse(200, { success: true, status: "approved", expiresAt: 0, interval: 5 }),
    }).fetch,
    store: createFakeStore({ device_token: "cndl_dvc_x" }),
    env: { CANDLE_CONFIG_DIR: home, HOME: home },
  })

  for (const json of [false, true]) {
    test(`candle transfer from the embedded wallet${json ? " --json" : ""}: shown, never asked`, async () => {
      const home = tempDir("candle-channel-owner-transfer-")
      const channel = await sameCeremony(
        {
          argv: [
            "transfer",
            "--to",
            DESTINATION,
            "--asset",
            "SOL",
            "--amount",
            "0.1",
            "--client-id",
            "own-1",
            ...(json ? ["--json"] : []),
          ],
          deps: ownerDeps(home),
          person: personFrom([]),
          dirs: [home],
        },
        0,
      )
      expect(answered(channel.frames)).toEqual([])
      const shown = channel.screen
      for (const line of json
        ? ['"step":"embedded_wallet.transfer"', '"userCode":"KQ7M-3XPD"']
        : [
            `This needs your approval in the browser: ${SUMMARY.split("\n")[0]}`,
            `To: ${DESTINATION}`,
            'Saved as: "cold"',
            "Open https://candle.tv/dev/agent/confirm?code=KQ7M-3XPD",
            "Code: KQ7M-3XPD",
            "Only approve if you just ran this command.",
          ])
        expect(shown).toContain(line)
      expect(shown).not.toContain("c".repeat(43))
    })
  }
})

describe("candle transfer --wallet embedded with a Withdraw key: the terminal's steps, and its address's", () => {
  const EMBEDDED_WALLET = "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL"
  const keyDeps = (home: string) => () => ({
    fetch: createRoutedFetch({
      "/api/v1/agent/wallets/trading": () =>
        jsonResponse(200, {
          scopes: ["swap:write", "transfer:write", "transfer:bound"],
          privyAppId: "app",
          page: [
            {
              id: "wallet",
              address: "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB",
              label: "agent-one",
              chain: "solana",
              active: true,
              allowLaunch: false,
              privyWalletId: "privy",
            },
          ],
          isDone: true,
        }),
      "/api/v1/agent/wallets/embedded": () =>
        jsonResponse(200, { success: true, wallets: { solana: { address: EMBEDDED_WALLET }, evm: null } }),
      "/api/v1/agent/transfer": (req) =>
        jsonResponse(200, {
          success: true,
          status: "confirmed",
          signature: "KeySig1",
          ...JSON.parse(String(req.init.body)),
        }),
    }).fetch,
    env: { CANDLE_CONFIG_DIR: home, HOME: home, CANDLE_API_KEY: "bound-key" },
  })

  for (const [answer, exit] of [
    ["y", 0],
    ["n", 5],
  ] as const)
    for (const json of [false, true])
      test(`answered ${answer}${json ? " --json" : ""}: the same steps on the terminal and over the channel`, async () => {
        const home = tempDir("candle-channel-key-transfer-")
        const ceremony = (wallet: string): Ceremony => ({
          argv: [
            "transfer",
            "--wallet",
            wallet,
            "--to",
            DESTINATION,
            "--asset",
            "SOL",
            "--amount",
            "0.1",
            "--client-id",
            "key-1",
            ...(json ? ["--json"] : []),
          ],
          deps: keyDeps(home),
          person: personFrom([["Proceed? [y/N]", answer]]),
          dirs: [home],
        })
        const byWord = await sameCeremony(ceremony("embedded"), exit)
        expect(answered(byWord.frames).map((step) => step.kind)).toEqual(["confirm"])
        expect(byWord.screen).toContain(`Transfer 0.1 SOL from the embedded wallet (solana) to ${DESTINATION}`)
        const byAddress = await sameCeremony(ceremony(EMBEDDED_WALLET), exit)
        expect(byWord.events).toEqual(byAddress.events)
      })
})
