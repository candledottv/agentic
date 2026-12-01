/**
 * Key signers K3 (spec docs/superpowers/specs/2026-09-25-key-signers-design.md): the commands, end
 * to end through `run()`, against `SignerSim`, which verifies every owner change against the
 * wallet's current owner. T1 (`tee signer new`), T7 (trading picks the owner's signer), T9
 * (`keys signer move`), T10 (same-machine rotation), T11's CLI half (`tee rebind`) and T12
 * (`doctor`'s rows and the device-token warning).
 */
import { describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import type { CliConfig } from "../config"
import type { Deps } from "../deps"
import { humanText } from "../human-output.test-support"
import { run } from "../index"
import {
  keySignerFingerprint,
  keySignerRef,
  localKeySigners,
  localSignerFor,
  readPin,
  saveKeySignerEntry,
  spkiSha256Of,
} from "../key-signers"
import { pemToStoredSigner, walletSignerRef } from "../secret-store"
import {
  createCapture,
  createFakeClock,
  createFakeConfigStore,
  createFakeStore,
  createRoutedFetch,
  createTestDeps,
} from "../test-support"
import { completeTradingWallet, TradingError } from "../trading"
import { SignerSim, type SimWallet } from "./__fixtures__/key-signer-sim"
import { DEVICE_TOKEN_BESIDE_SIGNER_LINE, keySignerDoctorRows } from "./key-signer"
import { RELAY_SIGNER_LINE } from "./tee-rebind"

const PREFIX = "Tr2KeyAb"
const API_KEY = `cndl_live_${PREFIX}${"x".repeat(35)}`
const FROM = "FromKey1"
const TO = "ToKey123"
const DEVICE_TOKEN = "cndl_dvc_owner"

function pair() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKeyDer: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  }
}

function wallet(id: string, over: Partial<SimWallet> & { recorded: string }): SimWallet {
  return {
    id,
    address: `Addr${id}`,
    label: id.toLowerCase(),
    privyWalletId: `pw-${id}`,
    boundKeyPrefix: PREFIX,
    owner: over.recorded,
    ...over,
  }
}

interface Harness {
  deps: Deps
  sim: SignerSim
  stdout: ReturnType<typeof createCapture>
  stderr: ReturnType<typeof createCapture>
  store: ReturnType<typeof createFakeStore>
  secretPrompts: string[]
  linePrompts: string[]
  calls: Array<{ url: string; init: RequestInit }>
}

/** One machine: an in-memory store and config, a fake clock, and the simulator's routes. */
function machine(
  sim: SignerSim,
  opts: {
    apiKey?: boolean
    deviceToken?: boolean
    secrets?: string[]
    lines?: string[]
    store?: Record<string, string>
    config?: CliConfig
    clock?: ReturnType<typeof createFakeClock>
  } = {},
): Harness {
  const { fetch, calls } = createRoutedFetch(sim.routes())
  const stdout = createCapture()
  const stderr = createCapture()
  const store = createFakeStore({
    ...(opts.deviceToken ? { device_token: DEVICE_TOKEN } : {}),
    ...(opts.store ?? {}),
  })
  const config = createFakeConfigStore(opts.config ?? {})
  const clock = opts.clock ?? createFakeClock(1_000)
  const secrets = [...(opts.secrets ?? [])]
  const lines = [...(opts.lines ?? [])]
  const secretPrompts: string[] = []
  const linePrompts: string[] = []
  const deps = createTestDeps({
    fetch,
    store,
    stdout,
    stderr,
    now: clock.now,
    sleep: clock.sleep,
    env: opts.apiKey ? { CANDLE_API_KEY: API_KEY } : {},
    readConfig: config.readConfig,
    writeConfig: config.writeConfig,
    clearConfig: config.clearConfig,
    updateProfile: config.updateProfile,
    promptSecret: async (text) => {
      secretPrompts.push(text)
      throw new Error("Fingerprint must use the visible prompt")
    },
    promptLine: async (text) => {
      linePrompts.push(text)
      return text.startsWith("Type the full fingerprint") ? (secrets.shift() ?? "") : (lines.shift() ?? "")
    },
    writeFile: async () => {},
  })
  return { deps, sim, stdout, stderr, store, secretPrompts, linePrompts, calls }
}

/** Puts a key signer on a machine: the private half in the store, the facts in the index. */
async function holdSigner(h: Harness, keyPrefix: string, p: { pem: string; publicKeyDer: string }, quorum?: string) {
  const spkiSha256 = spkiSha256Of(p.publicKeyDer)
  await h.deps.store.set(keySignerRef(keyPrefix, spkiSha256), pemToStoredSigner(p.pem))
  await saveKeySignerEntry(h.deps, {
    keyPrefix,
    spkiSha256,
    fingerprint: keySignerFingerprint(spkiSha256),
    publicKeyDer: p.publicKeyDer,
    ...(quorum !== undefined ? { signerQuorumId: quorum } : {}),
    createdAt: 1,
  })
  return spkiSha256
}

const jsonLines = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))

const requestCalls = (h: Harness) => h.calls.filter((c) => c.url.endsWith("/signer/request"))

// ── T1: tee signer new ─────────────────────────────────────────────────────────────────────────

describe("T1: candle tee signer new", () => {
  test("stores the pair at key_signer_<prefix>_<spkiSha256>, prints the fingerprint the request returned, and records the quorum on approval", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    sim.addKey({ keyPrefix: PREFIX, label: "tr-2", apiKey: API_KEY })
    sim.approveOnRead = 2
    const h = machine(sim, { apiKey: true, clock })
    expect(await run(["tee", "signer", "new", "--key", "tr-2"], h.deps)).toBe(0)

    expect(sim.requests).toHaveLength(1)
    const sent = sim.requests[0]?.publicKeyDer as string
    const sha = spkiSha256Of(sent)
    const [entry] = await localKeySigners(h.deps, PREFIX)
    expect(entry?.spkiSha256).toBe(sha)
    expect(await h.store.get(keySignerRef(PREFIX, sha))).not.toBeNull()
    // The fingerprint printed is the server's for what was sent, and the code is the request's.
    expect(h.stderr.text).toContain(keySignerFingerprint(sha))
    expect(humanText(h.stderr.text)).toContain(
      humanText(`candle keys signer approve ${sim.requests[0]?.userCode} --key ${PREFIX}`),
    )
    expect(entry?.signerQuorumId).toBe(sim.keys.get(PREFIX)?.active?.quorum as string)
    expect(humanText(h.stdout.text)).toContain(
      humanText(`Key          ${PREFIX}\n  Fingerprint  ${keySignerFingerprint(sha)}\n  Held         on this machine`),
    )
    // No device token here: no D2 warning.
    expect(h.stderr.text).not.toContain(DEVICE_TOKEN_BESIDE_SIGNER_LINE)
  })

  test("the code expires: the pair stays pending; the next run re-requests the SAME public key with a new code, and generates nothing", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    sim.addKey({ keyPrefix: PREFIX, label: "tr-2", apiKey: API_KEY })
    const h = machine(sim, { apiKey: true, clock })
    expect(await run(["tee", "signer", "new", "--key", PREFIX, "--json"], h.deps)).toBe(1)
    expect(jsonLines(h.stdout.text).at(-1).code).toBe("KEY_SIGNER_NOT_APPROVED")
    const [pending] = await localKeySigners(h.deps, PREFIX)
    expect(pending?.signerQuorumId).toBeUndefined()
    // The server row expired (the simulator drops it past expiresAt); it is not revived.
    expect(sim.keys.get(PREFIX)?.pending).toBeNull()

    sim.approveOnRead = 1
    expect(await run(["tee", "signer", "new", "--key", PREFIX], h.deps)).toBe(0)
    expect(sim.requests).toHaveLength(2)
    expect(sim.requests[1]?.publicKeyDer).toBe(sim.requests[0]?.publicKeyDer as string)
    expect(sim.requests[1]?.userCode).not.toBe(sim.requests[0]?.userCode)
    const entries = await localKeySigners(h.deps, PREFIX)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.signerQuorumId).toBe(sim.keys.get(PREFIX)?.active?.quorum as string)
  })

  test("--no-wait returns pending JSON; retry re-attaches with the same code and no new request", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    const h = machine(sim, { apiKey: true, clock })
    h.deps.sleep = async () => {
      throw new Error("--no-wait must not sleep")
    }
    const args = ["tee", "signer", "new", "--key", PREFIX, "--no-wait", "--json"]
    expect(await run(args, h.deps)).toBe(0)
    const [pending] = jsonLines(h.stdout.text)
    expect(pending).toEqual({
      state: "pending",
      userCode: sim.requests[0]?.userCode,
      verificationUriComplete: expect.stringContaining(`code=${sim.requests[0]?.userCode}`),
      expiresAt: 601_000,
      fingerprint: sim.keys.get(PREFIX)?.pending?.fingerprint,
    })
    expect(h.stderr.text).not.toContain("Waiting for approval")
    expect(await run(args, h.deps)).toBe(0)
    expect(jsonLines(h.stdout.text)).toEqual([pending, pending])
    expect(requestCalls(h)).toHaveLength(1)
    expect(sim.requests).toHaveLength(1)
    expect(await localKeySigners(h.deps, PREFIX)).toHaveLength(1)
  })

  test("a lost request response recovers the original pending code through the idempotent server", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    const h = machine(sim, { apiKey: true, clock })
    const args = ["tee", "signer", "new", "--key", PREFIX, "--no-wait", "--json"]
    expect(await run(args, h.deps)).toBe(0)
    const entry = (await localKeySigners(h.deps, PREFIX))[0]
    if (!entry) throw new Error("missing local pair")
    await saveKeySignerEntry(h.deps, { ...entry, pendingRequest: undefined })
    expect(await run(args, h.deps)).toBe(0)
    const [first, second] = jsonLines(h.stdout.text)
    expect(second).toEqual(first)
    expect(requestCalls(h)).toHaveLength(2)
    expect(sim.requests).toHaveLength(1)
  })

  test("a rejected request does not reuse the cached code", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    const key = sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    const h = machine(sim, { apiKey: true, clock })
    const args = ["tee", "signer", "new", "--key", PREFIX, "--no-wait", "--json"]
    expect(await run(args, h.deps)).toBe(0)
    key.pending = null
    expect(await run(args, h.deps)).toBe(0)
    expect(jsonLines(h.stdout.text).map((event) => event.userCode)).toEqual(["CODE-1", "CODE-2"])
    expect(sim.requests[0]?.publicKeyDer).toBe(sim.requests[1]?.publicKeyDer)
  })

  test("pending JSON is on stdout before the first approval poll; active is a separate JSON line", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    const h = machine(sim, { apiKey: true, clock })
    h.deps.sleep = async (ms) => {
      expect(jsonLines(h.stdout.text)).toEqual([expect.objectContaining({ state: "pending", userCode: "CODE-1" })])
      sim.approvePending(PREFIX)
      await clock.sleep(ms)
    }
    expect(await run(["tee", "signer", "new", "--key", PREFIX, "--json"], h.deps)).toBe(0)
    expect(jsonLines(h.stdout.text).map((line) => line.state)).toEqual(["pending", "active"])
  })

  test("status reads none, pending and active without requesting or changing local signer facts", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    sim.addKey({ keyPrefix: PREFIX, label: "desk", apiKey: API_KEY })
    const h = machine(sim, { apiKey: true, clock })
    const status = ["tee", "signer", "status", "--key", "desk", "--json"]
    expect(await run(status, h.deps)).toBe(0)
    expect(jsonLines(h.stdout.text).at(-1).state).toBe("none")
    expect(await localKeySigners(h.deps)).toEqual([])
    expect(await run(["tee", "signer", "new", "--key", PREFIX, "--no-wait", "--json"], h.deps)).toBe(0)
    const before = await localKeySigners(h.deps)
    expect(await run(status, h.deps)).toBe(0)
    expect(jsonLines(h.stdout.text).at(-1)).toMatchObject({ state: "pending", userCode: "CODE-1" })
    sim.approvePending(PREFIX)
    expect(await run(status, h.deps)).toBe(0)
    expect(jsonLines(h.stdout.text).at(-1)).toMatchObject({ state: "active" })
    expect(jsonLines(h.stdout.text).at(-1).userCode).toBeUndefined()
    expect(requestCalls(h)).toHaveLength(1)
    expect(await localKeySigners(h.deps)).toEqual(before)
  })

  test("status refuses absent credentials and a different key without requesting a code", async () => {
    const sim = new SignerSim(() => 1_000)
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    const h = machine(sim)
    expect(await run(["tee", "signer", "status", "--key", PREFIX, "--json"], h.deps)).toBe(1)
    expect(JSON.parse(h.stdout.text).code).toBe("NO_API_KEY")
    expect(h.calls).toHaveLength(0)
    const other = machine(sim, { apiKey: true })
    expect(await run(["tee", "signer", "status", "--key", "OtherKey", "--json"], other.deps)).toBe(1)
    expect(JSON.parse(other.stdout.text).code).toBe("KEY_SIGNER_KEY_MISMATCH")
    expect(requestCalls(other)).toHaveLength(0)
  })

  test("a lost approval: GET first; the active spkiSha256 is the local pair, so the quorum is written from it and nothing is requested", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    const p = pair()
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY, active: sim.signer(p.publicKeyDer, "q-approved") })
    const h = machine(sim, { apiKey: true, clock })
    await holdSigner(h, PREFIX, p) // pending locally: approval happened, the response was lost
    expect(await run(["tee", "signer", "new", "--key", PREFIX], h.deps)).toBe(0)
    expect(requestCalls(h)).toHaveLength(0)
    expect((await localKeySigners(h.deps, PREFIX))[0]?.signerQuorumId).toBe("q-approved")
  })

  test("--key naming a key other than this machine's API key refuses; nothing is generated or sent", async () => {
    const sim = new SignerSim(() => 0)
    sim.addKey({ keyPrefix: PREFIX, label: "tr-2", apiKey: API_KEY })
    const h = machine(sim, { apiKey: true })
    expect(await run(["tee", "signer", "new", "--key", "OtherKey", "--json"], h.deps)).toBe(1)
    expect(JSON.parse(h.stdout.text).code).toBe("KEY_SIGNER_KEY_MISMATCH")
    expect(await localKeySigners(h.deps)).toHaveLength(0)
    expect(requestCalls(h)).toHaveLength(0)
  })

  test("T12: warns when a device token shares the context", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    sim.approveOnRead = 1
    const h = machine(sim, { apiKey: true, deviceToken: true, clock })
    expect(await run(["tee", "signer", "new", "--key", PREFIX], h.deps)).toBe(0)
    expect(humanText(h.stderr.text.replace(/\s+/g, " "))).toContain(
      humanText(DEVICE_TOKEN_BESIDE_SIGNER_LINE.replace(/^Warning: /, "")),
    )
  })
})

// ── T10: same-machine rotation ────────────────────────────────────────────────────────────────

describe("T10: same-machine rotation", () => {
  test("refuses while this machine's signer for the key still owns wallets, naming the count; --force adds a slot and keeps the old one trading", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    const old = pair()
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY, active: sim.signer(old.publicKeyDer, "q-old") })
    sim.wallets.push(wallet("W1", { recorded: "q-old" }), wallet("W2", { recorded: "q-old" }))
    const h = machine(sim, { apiKey: true, clock })
    const oldSha = await holdSigner(h, PREFIX, old, "q-old")

    expect(await run(["tee", "signer", "new", "--key", PREFIX, "--json"], h.deps)).toBe(1)
    const refused = JSON.parse(h.stdout.text)
    expect(refused.code).toBe("KEY_SIGNER_ROTATION_REFUSED")
    expect(refused.message).toContain("2 wallets")
    expect(requestCalls(h)).toHaveLength(0)
    expect(await h.store.get(keySignerRef(PREFIX, oldSha))).not.toBeNull()

    sim.approveOnRead = 1
    expect(await run(["tee", "signer", "new", "--key", PREFIX, "--force"], h.deps)).toBe(0)
    const entries = await localKeySigners(h.deps, PREFIX)
    expect(entries).toHaveLength(2)
    expect(await h.store.get(keySignerRef(PREFIX, oldSha))).not.toBeNull()
    // The two wallets are now moving, and still signed here by the old slot.
    expect((await localSignerFor(h.deps, "W1", "q-old"))?.pem).toBe(old.pem)
  })
})

// ── T7: trading selects the owner's signer ────────────────────────────────────────────────────

describe("T7: trading selects the local signer whose quorum is the wallet's owner", () => {
  const row = (id: string, signerQuorumId?: string) => ({
    id,
    address: `Addr${id}`,
    label: id,
    chain: "solana",
    active: true,
    allowLaunch: false,
    privyWalletId: `pw-${id}`,
    ...(signerQuorumId !== undefined ? { signerQuorumId } : {}),
  })

  test("the key signer, a moving wallet's previous signer, the legacy slot; elsewhere, SIGNER_UNAVAILABLE names the key", async () => {
    const sim = new SignerSim(() => 0)
    const active = pair()
    const previous = pair()
    const legacy = pair()
    sim.addKey({
      keyPrefix: PREFIX,
      apiKey: API_KEY,
      active: sim.signer(active.publicKeyDer, "q-active"),
      previous: ["q-old"],
    })
    sim.wallets.push(wallet("W-moving", { recorded: "q-old" }))
    const h = machine(sim, { apiKey: true, store: { [walletSignerRef("W-legacy")]: pemToStoredSigner(legacy.pem) } })
    await holdSigner(h, PREFIX, active, "q-active")
    await holdSigner(h, PREFIX, previous, "q-old")
    const ctx = { deps: h.deps, json: false, apiUrl: "https://api.test", verifyAccount: false }
    const key = { apiKey: API_KEY, keyPrefix: PREFIX }

    expect((await completeTradingWallet(ctx, row("W1", "q-active"), "app", "swap:write", "solana", key)).signer).toBe(
      active.pem,
    )
    expect(
      (await completeTradingWallet(ctx, row("W-moving", "q-old"), "app", "swap:write", "solana", key)).signer,
    ).toBe(previous.pem)
    expect(
      (await completeTradingWallet(ctx, row("W-legacy", "q-leg"), "app", "swap:write", "solana", key)).signer,
    ).toBe(legacy.pem)
    // An older API that sends no signerQuorumId: the legacy slot, as before.
    expect((await completeTradingWallet(ctx, row("W-legacy"), "app", "swap:write", "solana", key)).signer).toBe(
      legacy.pem,
    )

    // Another machine: holds nothing.
    const other = machine(sim, { apiKey: true })
    const otherCtx = { deps: other.deps, json: false, apiUrl: "https://api.test", verifyAccount: false }
    const onActive = await completeTradingWallet(
      otherCtx,
      row("W1", "q-active"),
      "app",
      "swap:write",
      "solana",
      key,
    ).catch((e) => e)
    expect(onActive).toBeInstanceOf(TradingError)
    expect((onActive as TradingError).code).toBe("SIGNER_UNAVAILABLE")
    expect((onActive as TradingError).message).toContain(
      `owned by key ${PREFIX}'s signer (${sim.keys.get(PREFIX)?.active?.fingerprint}), which is on another machine`,
    )
    const moving = await completeTradingWallet(
      otherCtx,
      row("W-moving", "q-old"),
      "app",
      "swap:write",
      "solana",
      key,
    ).catch((e) => e)
    expect((moving as TradingError).message).toContain(`run candle keys signer move ${PREFIX} on the machine that does`)
  })
})

// ── T9: keys signer move ─────────────────────────────────────────────────────────────────────

describe("T9: candle keys signer move", () => {
  function setup() {
    const sim = new SignerSim(() => 0)
    const active = pair()
    const old = pair()
    const legacy1 = pair()
    const legacy4 = pair()
    sim.addKey({
      keyPrefix: PREFIX,
      apiKey: API_KEY,
      active: sim.signer(active.publicKeyDer, "q-new"),
      previous: ["q-old"],
    })
    sim.quorumFor(old.publicKeyDer, "q-old")
    sim.quorumFor(legacy1.publicKeyDer, "q-leg-1")
    sim.quorumFor(legacy4.publicKeyDer, "q-leg-4")
    sim.wallets.push(
      wallet("W1", { recorded: "q-leg-1" }), // legacy, its per-wallet signer is here
      wallet("W2", { recorded: "q-old" }), // moving, the previous signer is here
      wallet("W3", { recorded: "q-old", owner: "q-new" }), // moving, the owner change landed and the record did not
      wallet("W4", { recorded: "q-leg-4" }), // legacy, its signer is on another machine
    )
    return { sim, active, old, legacy1 }
  }

  test("moves the wallets whose owner is here, completes a landed one from the GET, skips one that is not, and deletes only drained slots", async () => {
    const { sim, active, old, legacy1 } = setup()
    const h = machine(sim, { apiKey: true, store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy1.pem) } })
    const activeSha = await holdSigner(h, PREFIX, active, "q-new")
    const oldSha = await holdSigner(h, PREFIX, old, "q-old")

    expect(await run(["keys", "signer", "move", PREFIX, "--json"], h.deps)).toBe(0)
    const doc = JSON.parse(h.stdout.text)
    expect(doc.moved.sort()).toEqual(["W1", "W2"])
    expect(doc.notOnThisMachine).toEqual(["W4"])
    // Only W1 and W2 were signed; W3 completed from the GET with no signature at all.
    expect(sim.relays.map((r) => r.walletId).sort()).toEqual(["W1", "W2"])
    for (const relay of sim.relays) {
      expect(Object.keys(relay.body).sort()).toEqual(["authorizationSignature", "body"])
      expect(relay.body.body).toEqual({ owner_id: "q-new" })
      expect(relay.headers["x-api-key"]).toBe(API_KEY)
      expect(relay.headers.authorization).toBeUndefined()
    }
    expect(
      sim.wallets
        .filter((w) => w.owner === "q-new")
        .map((w) => w.id)
        .sort(),
    ).toEqual(["W1", "W2", "W3"])
    // The previous signer's slot is gone (no wallet left on q-old), the legacy slot too; the active stays.
    expect(await h.store.get(keySignerRef(PREFIX, oldSha))).toBeNull()
    expect(await h.store.get(walletSignerRef("W1"))).toBeNull()
    expect(await h.store.get(keySignerRef(PREFIX, activeSha))).not.toBeNull()
    expect((await localKeySigners(h.deps, PREFIX)).map((e) => e.spkiSha256)).toEqual([activeSha])

    // Resumable: run again, nothing is left to sign here.
    sim.relays = []
    expect(await run(["keys", "signer", "move", PREFIX], h.deps)).toBe(0)
    expect(sim.relays).toHaveLength(0)
  })

  test("keeps the previous signer's slot while a wallet is still on it", async () => {
    const { sim, active, old, legacy1 } = setup()
    sim.failRelay.add("W2")
    const h = machine(sim, { apiKey: true, store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy1.pem) } })
    await holdSigner(h, PREFIX, active, "q-new")
    const oldSha = await holdSigner(h, PREFIX, old, "q-old")
    expect(await run(["keys", "signer", "move", PREFIX], h.deps)).toBe(1)
    expect(await h.store.get(keySignerRef(PREFIX, oldSha))).not.toBeNull()
    expect(humanText(h.stdout.text.replace(/\s+/g, " "))).toContain(
      humanText(`Kept ${keySignerRef(PREFIX, oldSha)}: 1 wallet still on it.`),
    )
  })

  test("includes upstreamClass and upstreamStatus in failed entries when the relay sends them", async () => {
    const { sim, active, old, legacy1 } = setup()
    sim.relayFailure.set("W1", {
      status: 502,
      code: "KEY_SIGNER_OWNER_CHANGE_REFUSED",
      extra: { upstreamStatus: 403, upstreamClass: "unclassified" },
    })
    sim.failRelay.add("W2")

    const hJson = machine(sim, { apiKey: true, store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy1.pem) } })
    await holdSigner(hJson, PREFIX, active, "q-new")
    await holdSigner(hJson, PREFIX, old, "q-old")
    expect(await run(["keys", "signer", "move", PREFIX, "--json"], hJson.deps)).toBe(1)
    const doc = JSON.parse(hJson.stdout.text)
    expect(doc.failed).toEqual([
      {
        walletId: "W1",
        code: "KEY_SIGNER_OWNER_CHANGE_REFUSED",
        message: "sim: KEY_SIGNER_OWNER_CHANGE_REFUSED",
        upstreamClass: "unclassified",
        upstreamStatus: 403,
      },
      {
        walletId: "W2",
        code: "SWAP_FAILED",
        message: "sim: SWAP_FAILED",
      },
    ])

    const hHuman = machine(sim, { apiKey: true, store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy1.pem) } })
    await holdSigner(hHuman, PREFIX, active, "q-new")
    await holdSigner(hHuman, PREFIX, old, "q-old")
    expect(await run(["keys", "signer", "move", PREFIX], hHuman.deps)).toBe(1)
    expect(humanText(hHuman.stderr.text.replace(/\s+/g, " "))).toContain(
      "KEY_SIGNER_OWNER_CHANGE_REFUSED sim: KEY_SIGNER_OWNER_CHANGE_REFUSED (upstreamClass: unclassified)",
    )
    expect(humanText(hHuman.stdout.text.replace(/\s+/g, " "))).toContain(
      "KEY_SIGNER_OWNER_CHANGE_REFUSED sim: KEY_SIGNER_OWNER_CHANGE_REFUSED (upstreamClass: unclassified)",
    )
    expect(humanText(hHuman.stdout.text.replace(/\s+/g, " "))).not.toContain("SWAP_FAILED (upstreamClass:")
  })

  test("a key with no active signer: KEY_SIGNER_MISSING, nothing signed", async () => {
    const sim = new SignerSim(() => 0)
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    sim.wallets.push(wallet("W1", { recorded: "q-leg-1" }))
    const h = machine(sim, { apiKey: true })
    expect(await run(["keys", "signer", "move", PREFIX, "--json"], h.deps)).toBe(1)
    expect(JSON.parse(h.stdout.text).code).toBe("KEY_SIGNER_MISSING")
    expect(sim.relays).toHaveLength(0)
  })

  function revokedToLive() {
    const sim = new SignerSim(() => 0)
    const old = pair()
    const live = pair()
    sim.addKey({ keyPrefix: PREFIX, revoked: true, previous: ["q-old"] })
    sim.addKey({ keyPrefix: TO, label: "live", active: sim.signer(live.publicKeyDer, "q-live") })
    sim.quorumFor(old.publicKeyDer, "q-old")
    sim.wallets.push(wallet("W2", { recorded: "q-old" }))
    const liveFp = sim.keys.get(TO)?.active?.fingerprint as string
    return { sim, old, live, liveFp }
  }

  test("T16: a revoked key's wallets move to a live key with --to-key and the device token, owner and binding together, after the live key's full fingerprint is typed", async () => {
    const { sim, old, live, liveFp } = revokedToLive()
    const h = machine(sim, { deviceToken: true, secrets: [liveFp] })
    const oldSha = await holdSigner(h, PREFIX, old, "q-old")

    expect(await run(["keys", "signer", "move", PREFIX, "--to-key", TO], h.deps)).toBe(0)
    // D3: the same pin `tee rebind` asks for, before the first owner change is signed.
    expect(h.linePrompts).toEqual([`Type the full fingerprint of key ${TO}'s signer, all three groups: `])
    expect(humanText(h.stderr.text)).toContain(
      humanText(`Key ${TO}'s signer is ${liveFp}. This machine has not pinned it yet`),
    )
    expect((await readPin(h.deps, TO))?.spkiSha256).toBe(spkiSha256Of(live.publicKeyDer))
    const commits = sim.rebinds.filter((b) => b.dryRun !== true)
    expect(commits).toHaveLength(2)
    expect(commits[0]?.owner).toBeUndefined()
    expect(Object.keys(commits[1]?.owner as object)).toEqual(["W2"])
    const moved = sim.wallets[0] as SimWallet
    expect([moved.boundKeyPrefix, moved.owner]).toEqual([TO, "q-live"])
    expect(await h.store.get(keySignerRef(PREFIX, oldSha))).toBeNull()

    // A pin of the same full hash asks nothing the next time.
    sim.wallets.push(wallet("W5", { recorded: "q-old" }))
    await holdSigner(h, PREFIX, old, "q-old")
    h.secretPrompts.length = 0
    expect(await run(["keys", "signer", "move", PREFIX, "--to-key", TO], h.deps)).toBe(0)
    expect(h.secretPrompts).toHaveLength(0)
    expect((sim.wallets[1] as SimWallet).owner).toBe("q-live")
  })

  test("T16: a wrong or one-group fingerprint for the live key refuses before any commit; nothing is signed, moved or pinned", async () => {
    for (const oneGroup of [false, true]) {
      const { sim, old, liveFp } = revokedToLive()
      const typed = oneGroup ? (liveFp.split("-")[3] as string) : "CNDL-0000-0000-0000"
      const h = machine(sim, { deviceToken: true, secrets: [typed] })
      await holdSigner(h, PREFIX, old, "q-old")
      expect(await run(["keys", "signer", "move", PREFIX, "--to-key", TO, "--json"], h.deps)).toBe(1)
      const doc = JSON.parse(h.stdout.text)
      expect(doc.code).toBe("KEY_SIGNER_FINGERPRINT_MISMATCH")
      expect(doc.message).toContain("Nothing was signed, nothing moved and nothing was pinned.")
      expect(sim.rebinds.filter((b) => b.dryRun !== true)).toHaveLength(0)
      expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: PREFIX, owner: "q-old" })
      expect(await readPin(h.deps, TO)).toBeUndefined()
    }
  })

  test("T16: with no terminal, an unpinned live signer refuses before any commit instead of prompting", async () => {
    const { sim, old } = revokedToLive()
    const h = machine(sim, { deviceToken: true })
    h.deps.isTTY = { stdin: false, stdout: false, stderr: false }
    await holdSigner(h, PREFIX, old, "q-old")
    expect(await run(["keys", "signer", "move", PREFIX, "--to-key", TO, "--json"], h.deps)).toBe(1)
    expect(JSON.parse(h.stdout.text).code).toBe("KEY_SIGNER_FINGERPRINT_MISMATCH")
    expect(h.secretPrompts).toHaveLength(0)
    expect(sim.rebinds.filter((b) => b.dryRun !== true)).toHaveLength(0)
  })

  test("T16: a signer approved on the live key after the pin is not signed to: KEY_SIGNER_CHANGED, no owner sent", async () => {
    const { sim, old, liveFp } = revokedToLive()
    const other = pair()
    const h = machine(sim, { deviceToken: true })
    // The operator types the fingerprint the preview showed; the live key's signer changes before the commit.
    h.deps.promptLine = async (text) => {
      h.linePrompts.push(text)
      const key = sim.keys.get(TO)
      if (key) key.active = sim.signer(other.publicKeyDer, "q-other")
      return liveFp
    }
    await holdSigner(h, PREFIX, old, "q-old")
    expect(await run(["keys", "signer", "move", PREFIX, "--to-key", TO, "--json"], h.deps)).toBe(1)
    const doc = JSON.parse(h.stdout.text)
    expect(doc.code).toBe("KEY_SIGNER_CHANGED")
    expect(doc.message).toContain(`the server now names ${sim.keys.get(TO)?.active?.fingerprint}`)
    expect(sim.rebinds.filter((b) => b.dryRun !== true).map((b) => b.owner)).toEqual([undefined])
    expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: PREFIX, owner: "q-old" })
  })
})

// ── T11 (CLI half): tee rebind ───────────────────────────────────────────────────────────────

describe("T11: candle tee rebind onto a key", () => {
  test("with an active signer: the owner changes with the binding, signed here by the current owner, in one commit; the legacy slot goes after", async () => {
    const sim = new SignerSim(() => 0)
    const legacy = pair()
    const target = pair()
    sim.addKey({ keyPrefix: FROM })
    sim.addKey({ keyPrefix: TO, label: "tr-2", active: sim.signer(target.publicKeyDer, "q-to") })
    sim.quorumFor(legacy.publicKeyDer, "q-leg")
    sim.wallets.push(wallet("W1", { recorded: "q-leg", boundKeyPrefix: FROM }))
    const fingerprint = sim.keys.get(TO)?.active?.fingerprint as string
    const h = machine(sim, {
      deviceToken: true,
      secrets: [fingerprint],
      lines: ["confirm"],
      store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy.pem) },
    })
    expect(await run(["tee", "rebind", "W1", "--to-key", TO], h.deps)).toBe(0)
    const commits = sim.rebinds.filter((b) => b.dryRun !== true)
    expect(commits.map((c) => Object.keys((c.owner as object) ?? {}))).toEqual([[], ["W1"]])
    expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: TO, owner: "q-to", recorded: "q-to" })
    expect((await readPin(h.deps, TO))?.spkiSha256).toBe(spkiSha256Of(target.publicKeyDer))
    expect(await h.store.get(walletSignerRef("W1"))).toBeNull()
    expect(humanText(h.stderr.text)).toContain(humanText(`moves to key ${TO}'s signer ${fingerprint}`))
    expect(h.stderr.text).not.toContain(RELAY_SIGNER_LINE)
  })

  test("BE-4315: an API that spends the approval before asking for signatures (production 2026-11-22: two 503 runs, then preview 200, commit 403, approved resend 409): the CLI stops after the 409 and never asks for a second approval", async () => {
    const sim = new SignerSim(() => 0)
    const legacy = pair()
    const target = pair()
    sim.addKey({ keyPrefix: FROM })
    sim.addKey({ keyPrefix: TO, label: "tr-2", active: sim.signer(target.publicKeyDer, "q-to") })
    sim.quorumFor(legacy.publicKeyDer, "q-leg")
    sim.wallets.push(wallet("W1", { recorded: "q-leg", boundKeyPrefix: FROM }))
    sim.ownerConfirm = "gate-first"
    sim.rebindRefusals = [
      { status: 503, code: "REBIND_RECONCILE_INCOMPLETE" },
      { status: 503, code: "REBIND_RECONCILE_INCOMPLETE" },
    ]
    const fingerprint = sim.keys.get(TO)?.active?.fingerprint as string
    const h = machine(sim, {
      deviceToken: true,
      secrets: [fingerprint],
      lines: ["confirm"],
      store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy.pem) },
    })
    // The two 503 runs refuse at the preview, before any confirm.
    expect(await run(["tee", "rebind", "W1", "--to-key", TO], h.deps)).toBe(1)
    expect(await run(["tee", "rebind", "W1", "--to-key", TO], h.deps)).toBe(1)
    expect(sim.confirms).toHaveLength(0)

    expect(await run(["tee", "rebind", "W1", "--to-key", TO], h.deps)).toBe(1)
    // Preview, the commit (403), and its approved resend (409). Nothing after the 409.
    expect(sim.rebinds.slice(2).map((b) => (b.dryRun === true ? "preview" : b.owner ? "signed" : "unsigned"))).toEqual([
      "preview",
      "unsigned",
      "unsigned",
    ])
    expect(sim.confirms.map((c) => c.redeemed)).toEqual([true])
    expect(h.stderr.text.match(/Code: /g)).toHaveLength(1)
    expect(humanText(h.stderr.text)).toContain(
      humanText("Approved, but the server then asked for the wallets' owner signatures"),
    )
    expect(humanText(h.stderr.text)).toContain(humanText("nothing changed and nothing more was sent"))
    // The recovery waits for the API fix; it never tells the operator to repeat now.
    expect(humanText(h.stderr.text)).toContain(humanText("Do not run it again yet"))
    expect(humanText(h.stderr.text)).toContain(humanText("Once the API carries the BE-4315 fix"))
    const afterApproval = h.stderr.text.slice(h.stderr.text.indexOf("Approved. Sending the request again."))
    expect(afterApproval).not.toContain("Run the same command again")
    expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: FROM, owner: "q-leg", recorded: "q-leg" })

    // --json carries the code and the same conditional suggestion.
    const j = machine(sim, {
      deviceToken: true,
      secrets: [fingerprint],
      lines: ["confirm"],
      store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy.pem) },
    })
    expect(await run(["tee", "rebind", "W1", "--to-key", TO, "--json"], j.deps)).toBe(1)
    const doc = JSON.parse(j.stdout.text.trim().split("\n").at(-1) as string)
    expect(doc.code ?? doc.error?.code).toBe("REBIND_CONFIRM_SPENT")
    expect(doc.suggestion).toStartWith("Do not run it again yet")
  })

  test("BE-4315: on the fixed API, an owner that changes while the approval is pending is refused before the approval is used; the CLI stops (REBIND_OWNERS_CHANGED) and mints no second confirm", async () => {
    const sim = new SignerSim(() => 0)
    const target = pair()
    sim.addKey({ keyPrefix: FROM })
    sim.addKey({ keyPrefix: TO, label: "tr-2", active: sim.signer(target.publicKeyDer, "q-to") })
    // Already owned by the target's signer at the preview: no signature is needed at first.
    sim.wallets.push(wallet("W1", { recorded: "q-to", owner: "q-to", boundKeyPrefix: FROM }))
    sim.ownerConfirm = "signatures-first"
    sim.onApprove = () => {
      const w = sim.wallets[0]
      if (w) w.owner = "q-elsewhere"
    }
    const fingerprint = sim.keys.get(TO)?.active?.fingerprint as string
    const h = machine(sim, { deviceToken: true, secrets: [fingerprint], lines: ["confirm"] })
    expect(await run(["tee", "rebind", "W1", "--to-key", TO], h.deps)).toBe(1)
    expect(sim.rebinds.map((b) => (b.dryRun === true ? "preview" : b.owner ? "signed" : "unsigned"))).toEqual([
      "preview",
      "unsigned",
      "unsigned",
    ])
    expect(sim.confirms.map((c) => c.redeemed)).toEqual([false])
    expect(h.stderr.text.match(/Code: /g)).toHaveLength(1)
    expect(humanText(h.stderr.text)).toContain(humanText("refused before using it"))
    expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: FROM })
  })

  test("BE-4315: the fixed API asks for signatures before the confirm, so one approval finishes: unsigned 409 (no confirm), signed 403, approved resend 200", async () => {
    const sim = new SignerSim(() => 0)
    const legacy = pair()
    const target = pair()
    sim.addKey({ keyPrefix: FROM })
    sim.addKey({ keyPrefix: TO, label: "tr-2", active: sim.signer(target.publicKeyDer, "q-to") })
    sim.quorumFor(legacy.publicKeyDer, "q-leg")
    sim.wallets.push(wallet("W1", { recorded: "q-leg", boundKeyPrefix: FROM }))
    sim.ownerConfirm = "signatures-first"
    const fingerprint = sim.keys.get(TO)?.active?.fingerprint as string
    const h = machine(sim, {
      deviceToken: true,
      secrets: [fingerprint],
      lines: ["confirm"],
      store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy.pem) },
    })
    expect(await run(["tee", "rebind", "W1", "--to-key", TO], h.deps)).toBe(0)
    expect(sim.rebinds.map((b) => (b.dryRun === true ? "preview" : b.owner ? "signed" : "unsigned"))).toEqual([
      "preview",
      "unsigned",
      "signed",
      "signed",
    ])
    expect(sim.confirms).toHaveLength(1)
    expect(sim.confirms[0]?.redeemed).toBe(true)
    expect(JSON.parse(sim.confirms[0]?.body ?? "{}").owner).toHaveProperty("W1")
    expect(h.stderr.text.match(/Code: /g)).toHaveLength(1)
    expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: TO, owner: "q-to", recorded: "q-to" })
  })

  test("owner landed, bind failed: the re-run completes from the GET without a new signature", async () => {
    const sim = new SignerSim(() => 0)
    const target = pair()
    sim.addKey({ keyPrefix: FROM })
    sim.addKey({ keyPrefix: TO, active: sim.signer(target.publicKeyDer, "q-to") })
    sim.wallets.push(wallet("W1", { recorded: "q-leg", owner: "q-to", boundKeyPrefix: FROM }))
    const legacy = pair()
    const fingerprint = sim.keys.get(TO)?.active?.fingerprint as string
    const h = machine(sim, {
      deviceToken: true,
      secrets: [fingerprint],
      lines: ["confirm"],
      store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy.pem) },
    })
    expect(await run(["tee", "rebind", "W1", "--to-key", TO], h.deps)).toBe(0)
    const commits = sim.rebinds.filter((b) => b.dryRun !== true)
    expect(commits).toHaveLength(1)
    expect(commits[0]?.owner).toBeUndefined()
    expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: TO, recorded: "q-to" })
  })

  test("onto a key with no signer: binding only, no owner signed; a key-signer wallet names its signer's machine, a legacy one keeps RELAY_SIGNER_LINE", async () => {
    const sim = new SignerSim(() => 0)
    const fromSigner = pair()
    sim.addKey({ keyPrefix: FROM, active: sim.signer(fromSigner.publicKeyDer, "q-from") })
    sim.addKey({ keyPrefix: TO })
    sim.wallets.push(
      wallet("W1", { recorded: "q-from", boundKeyPrefix: FROM }),
      wallet("W2", { recorded: "q-leg", boundKeyPrefix: FROM }),
    )
    const h = machine(sim, { deviceToken: true, lines: ["confirm"] })
    expect(await run(["tee", "rebind", "W1", "W2", "--to-key", TO], h.deps)).toBe(0)
    const commits = sim.rebinds.filter((b) => b.dryRun !== true)
    expect(commits).toHaveLength(1)
    expect(commits[0]?.owner).toBeUndefined()
    expect(sim.wallets.map((w) => w.owner)).toEqual(["q-from", "q-leg"])
    const fp = sim.keys.get(FROM)?.active?.fingerprint as string
    expect(humanText(h.stderr.text)).toContain(
      humanText(`w1 stays owned by key ${FROM}'s signer ${fp}: trade it from the machine that holds that signer.`),
    )
    expect(h.stderr.text).not.toContain("w1 stays owned by key FromKey1's signer, which")
    expect(humanText(h.stderr.text)).toContain(humanText(RELAY_SIGNER_LINE))
  })

  test("a signer approved on the target after the pin is not signed to: the commit's keySigner.spkiSha256 differs, KEY_SIGNER_CHANGED, nothing signed", async () => {
    const sim = new SignerSim(() => 0)
    const legacy = pair()
    const target = pair()
    const other = pair()
    sim.addKey({ keyPrefix: FROM })
    sim.addKey({ keyPrefix: TO, label: "tr-2", active: sim.signer(target.publicKeyDer, "q-to") })
    sim.quorumFor(legacy.publicKeyDer, "q-leg")
    sim.wallets.push(wallet("W1", { recorded: "q-leg", boundKeyPrefix: FROM }))
    const fingerprint = sim.keys.get(TO)?.active?.fingerprint as string
    const h = machine(sim, {
      deviceToken: true,
      secrets: [fingerprint],
      store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy.pem) },
    })
    // Between the pin (at the preview) and the commit, another signer is approved on the target.
    h.deps.promptLine = async (text) => {
      h.linePrompts.push(text)
      if (text.startsWith("Type the full fingerprint")) return fingerprint
      const key = sim.keys.get(TO)
      if (key) key.active = sim.signer(other.publicKeyDer, "q-other")
      return "confirm"
    }
    expect(await run(["tee", "rebind", "W1", "--to-key", TO, "--json"], h.deps)).toBe(1)
    const doc = JSON.parse(h.stdout.text)
    expect(doc.code).toBe("KEY_SIGNER_CHANGED")
    expect(doc.message).toContain(`the server now names ${sim.keys.get(TO)?.active?.fingerprint}`)
    // One commit with no owner (the server's refusal named the new signer); no owner was ever signed or sent.
    expect(sim.rebinds.filter((b) => b.dryRun !== true).map((b) => b.owner)).toEqual([undefined])
    expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: FROM, owner: "q-leg", recorded: "q-leg" })
    // The pin is still the signer the operator confirmed, and the legacy slot is untouched.
    expect((await readPin(h.deps, TO))?.spkiSha256).toBe(spkiSha256Of(target.publicKeyDer))
    expect(await h.store.get(walletSignerRef("W1"))).not.toBeNull()
  })

  test("a target with no signer at the preview that has one at the commit: KEY_SIGNER_CHANGED, nothing signed", async () => {
    const sim = new SignerSim(() => 0)
    const legacy = pair()
    const other = pair()
    sim.addKey({ keyPrefix: FROM })
    sim.addKey({ keyPrefix: TO })
    sim.quorumFor(legacy.publicKeyDer, "q-leg")
    sim.wallets.push(wallet("W1", { recorded: "q-leg", boundKeyPrefix: FROM }))
    const h = machine(sim, { deviceToken: true, store: { [walletSignerRef("W1")]: pemToStoredSigner(legacy.pem) } })
    h.deps.promptLine = async () => {
      const key = sim.keys.get(TO)
      if (key) key.active = sim.signer(other.publicKeyDer, "q-other")
      return "confirm"
    }
    expect(await run(["tee", "rebind", "W1", "--to-key", TO, "--json"], h.deps)).toBe(1)
    expect(JSON.parse(h.stdout.text).code).toBe("KEY_SIGNER_CHANGED")
    expect(sim.rebinds.filter((b) => b.dryRun !== true).map((b) => b.owner)).toEqual([undefined])
    expect(sim.wallets[0]).toMatchObject({ boundKeyPrefix: FROM, owner: "q-leg" })
  })

  test("refuses before confirm when this machine does not hold a wallet's current owner, and names the machine that does", async () => {
    const sim = new SignerSim(() => 0)
    const fromSigner = pair()
    const target = pair()
    sim.addKey({ keyPrefix: FROM, active: sim.signer(fromSigner.publicKeyDer, "q-from") })
    sim.addKey({ keyPrefix: TO, active: sim.signer(target.publicKeyDer, "q-to") })
    sim.wallets.push(wallet("W1", { recorded: "q-from", boundKeyPrefix: FROM }))
    const h = machine(sim, { deviceToken: true, lines: ["confirm"] })
    expect(await run(["tee", "rebind", "W1", "--to-key", TO, "--json"], h.deps)).toBe(1)
    const doc = JSON.parse(h.stdout.text)
    expect(doc.code).toBe("KEY_SIGNER_SIGNATURE_REQUIRED")
    expect(doc.suggestion).toContain(
      "https://docs.candle.tv/developers/cli-headless#moving-wallets-onto-a-key-that-has-a-signer",
    )
    expect(doc.message).toContain(
      `the machine that holds key ${FROM}'s signer ${sim.keys.get(FROM)?.active?.fingerprint}`,
    )
    expect(h.linePrompts).toHaveLength(0)
    expect(sim.rebinds.filter((b) => b.dryRun !== true)).toHaveLength(0)
  })
})

// ── keys signer approve (4.3) ─────────────────────────────────────────────────────────────────

describe("candle keys signer approve", () => {
  test("takes the full group string, with echo; one group is refused before anything is sent", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    const p = pair()
    const sha = spkiSha256Of(p.publicKeyDer)
    const fingerprint = keySignerFingerprint(sha)
    sim.addKey({
      keyPrefix: PREFIX,
      label: "tr-2",
      pending: { publicKeyDer: p.publicKeyDer, spkiSha256: sha, fingerprint, userCode: "ABCD-EFGH", expiresAt: 1e12 },
    })
    const one = machine(sim, { deviceToken: true, secrets: [fingerprint.split("-")[3] as string] })
    expect(await run(["keys", "signer", "approve", "ABCD-EFGH", "--key", PREFIX, "--json"], one.deps)).toBe(1)
    expect(JSON.parse(one.stdout.text).code).toBe("KEY_SIGNER_FINGERPRINT_MISMATCH")
    expect(one.calls.some((c) => c.url.endsWith("/approve"))).toBe(false)

    const full = machine(sim, { deviceToken: true, secrets: [fingerprint.toLowerCase().replace(/-/g, " ")] })
    expect(await run(["keys", "signer", "approve", "ABCD-EFGH", "--key", PREFIX], full.deps)).toBe(0)
    expect(full.linePrompts).toHaveLength(1)
    expect(full.secretPrompts).toHaveLength(0)
    expect(sim.keys.get(PREFIX)?.active?.spkiSha256).toBe(sha)
    expect(full.stderr.text).toContain(fingerprint)
    expect(JSON.parse(String(full.calls.find((call) => call.url.endsWith("/approve"))?.init.body))).toMatchObject({
      fingerprint,
    })
  })
})

// ── T12: doctor ──────────────────────────────────────────────────────────────────────────────

describe("T12: doctor's key-signer rows", () => {
  test("an unreadable slot is FAIL, an active signer this machine lacks is WARN, and a device token beside a signer is WARN", async () => {
    const sim = new SignerSim(() => 0)
    const elsewhere = pair()
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY, active: sim.signer(elsewhere.publicKeyDer, "q-elsewhere") })
    const h = machine(sim, { apiKey: true, deviceToken: true })
    const good = pair()
    await holdSigner(h, PREFIX, good, "q-mine")
    const broken = pair()
    const brokenSha = await holdSigner(h, PREFIX, broken, "q-broken")
    await h.store.set(keySignerRef(PREFIX, brokenSha), "not-a-key")
    const ctx = { deps: h.deps, json: false, apiUrl: "https://api.test", verifyAccount: false }
    const rows = await keySignerDoctorRows(ctx, { apiKey: API_KEY, deviceToken: DEVICE_TOKEN })
    expect(rows.filter((r) => r.state === "FAIL").map((r) => r.detail)).toEqual([
      `${keySignerRef(PREFIX, brokenSha)} (${keySignerFingerprint(brokenSha)}): cannot be parsed as a private key`,
    ])
    expect(rows.find((r) => r.check === "Key signer")?.state).toBe("WARN")
    expect(rows.find((r) => r.check === "Key signer")?.detail).toContain("is not on this machine")
    // Information, not a warning: the row is a PASS and its detail carries no "Warning:" lead.
    expect(rows.find((r) => r.check === "Device token beside signer")?.state).toBe("PASS")
    expect(rows.find((r) => r.check === "Device token beside signer")?.detail).not.toMatch(/^Warning:/)
  })

  test("a machine with no key signer gets no rows and makes no request", async () => {
    const sim = new SignerSim(() => 0)
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    const h = machine(sim, { apiKey: true, deviceToken: true })
    const ctx = { deps: h.deps, json: false, apiUrl: "https://api.test", verifyAccount: false }
    expect(await keySignerDoctorRows(ctx, { apiKey: API_KEY, deviceToken: DEVICE_TOKEN })).toEqual([])
    expect(h.calls).toHaveLength(0)
  })

  async function besideSignerDetail(
    role: "owner" | "bot" | undefined,
    withWallet: boolean,
  ): Promise<string | undefined> {
    const sim = new SignerSim(() => 0)
    const p = pair()
    const signer = sim.signer(p.publicKeyDer, "q-mine")
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY, active: signer })
    if (withWallet) sim.wallets.push(wallet("owned", { recorded: "q-mine" }))
    const h = machine(sim, { apiKey: true, deviceToken: true })
    await holdSigner(h, PREFIX, p, "q-mine")
    const ctx = { deps: h.deps, json: false, apiUrl: "https://api.test", verifyAccount: false }
    const rows = await keySignerDoctorRows(ctx, {
      apiKey: API_KEY,
      deviceToken: DEVICE_TOKEN,
      ...(role !== undefined ? { role } : {}),
    })
    return rows.find((r) => r.check === "Device token beside signer")?.detail
  }

  test("an owner machine is told to remove an idle signer, and never to log out", async () => {
    const idle = await besideSignerDetail("owner", false)
    expect(idle).toContain("that owns no wallets")
    expect(idle).toContain(`candle tee signer remove --key ${PREFIX}`)
    expect(idle).not.toContain("auth logout")
    const busy = await besideSignerDetail("owner", true)
    expect(busy).toContain("rather than logging out")
    expect(busy).toContain(`candle tee signer remove --key ${PREFIX}`)
    expect(busy).not.toContain("that owns no wallets")
    expect(busy).not.toContain("auth logout")
  })

  test("a bot machine names the removal when the signer is idle, and keeps the logout line otherwise", async () => {
    const idle = await besideSignerDetail("bot", false)
    expect(idle).toContain("that owns no wallets")
    expect(idle).toContain("auth logout")
    expect(await besideSignerDetail("bot", true)).toBe(
      DEVICE_TOKEN_BESIDE_SIGNER_LINE.replace(/^Warning: this/, "This"),
    )
  })

  test("omitting the role keeps the historical device-token line", async () => {
    expect(await besideSignerDetail(undefined, false)).toBe(
      DEVICE_TOKEN_BESIDE_SIGNER_LINE.replace(/^Warning: this/, "This"),
    )
  })
})

describe("tee signer remove", () => {
  test("a device token removes an idle signer from the server and this machine", async () => {
    const sim = new SignerSim(() => 0)
    const p = pair()
    const signer = sim.signer(p.publicKeyDer, "q-idle")
    sim.addKey({ keyPrefix: PREFIX, label: "desk", active: signer })
    const h = machine(sim, { deviceToken: true })
    const sha = await holdSigner(h, PREFIX, p, signer.quorum)
    expect(await run(["tee", "signer", "remove", "--key", PREFIX, "--json"], h.deps)).toBe(0)
    expect(JSON.parse(h.stdout.text)).toMatchObject({
      ok: true,
      command: "tee signer remove",
      keyPrefix: PREFIX,
      removed: [{ fingerprint: keySignerFingerprint(sha), spkiSha256: sha, state: "retired" }],
      kept: [],
    })
    expect(sim.keys.get(PREFIX)?.active).toBeNull()
    expect(await h.store.get(keySignerRef(PREFIX, sha))).toBeNull()
    expect(await localKeySigners(h.deps)).toEqual([])
  })

  test("refuses while a wallet is owned by the quorum, and names the move", async () => {
    const sim = new SignerSim(() => 0)
    const p = pair()
    const signer = sim.signer(p.publicKeyDer, "q-held")
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY, active: signer })
    sim.wallets.push(wallet("owned", { recorded: signer.quorum }))
    const h = machine(sim, { deviceToken: true })
    await holdSigner(h, PREFIX, p, signer.quorum)
    expect(await run(["tee", "signer", "remove", "--key", PREFIX, "--json"], h.deps)).toBe(1)
    const body = JSON.parse(h.stdout.text) as { kept: { code: string; suggestion?: string }[] }
    expect(body.kept[0]?.code).toBe("KEY_SIGNER_OWNS_WALLETS")
    expect(body.kept[0]?.suggestion).toContain(`candle keys signer move ${PREFIX}`)
    expect(sim.keys.get(PREFIX)?.active?.spkiSha256).toBe(signer.spkiSha256)
    expect(await localKeySigners(h.deps)).toHaveLength(1)
  })

  test("an API key removes only its own signer", async () => {
    const sim = new SignerSim(() => 0)
    const p = pair()
    const signer = sim.signer(p.publicKeyDer, "q-own")
    sim.addKey({ keyPrefix: PREFIX, label: "desk", apiKey: API_KEY, active: signer })
    const h = machine(sim, { apiKey: true })
    await holdSigner(h, PREFIX, p, signer.quorum)
    expect(await run(["tee", "signer", "remove", "--key", "desk", "--json"], h.deps)).toBe(0)
    const sent = h.calls.find((c) => c.url.endsWith("/signer/remove"))
    expect((sent?.init.headers as Record<string, string>)["x-api-key"]).toBe(API_KEY)
    expect((sent?.init.headers as Record<string, string>).authorization).toBeUndefined()
    expect(sim.keys.get(PREFIX)?.active).toBeNull()
  })

  test("a device token may name the key by its label", async () => {
    const sim = new SignerSim(() => 0)
    const p = pair()
    const signer = sim.signer(p.publicKeyDer, "q-label")
    sim.addKey({ keyPrefix: PREFIX, label: "desk", active: signer })
    const h = machine(sim, { deviceToken: true })
    await holdSigner(h, PREFIX, p, signer.quorum)
    expect(await run(["tee", "signer", "remove", "--key", "desk", "--json"], h.deps)).toBe(0)
    expect(JSON.parse(h.stdout.text).keyPrefix).toBe(PREFIX)
    expect(sim.keys.get(PREFIX)?.active).toBeNull()
  })

  test("no local signer sends nothing", async () => {
    const sim = new SignerSim(() => 0)
    sim.addKey({ keyPrefix: PREFIX })
    const h = machine(sim, { deviceToken: true })
    expect(await run(["tee", "signer", "remove", "--key", PREFIX, "--json"], h.deps)).toBe(1)
    expect(JSON.parse(h.stdout.text).code).toBe("KEY_SIGNER_NOT_LOCAL")
    expect(h.calls.some((c) => c.url.endsWith("/signer/remove"))).toBe(false)
  })

  test("no credential is refused before any request", async () => {
    const sim = new SignerSim(() => 0)
    const h = machine(sim)
    expect(await run(["tee", "signer", "remove", "--key", PREFIX, "--json"], h.deps)).toBe(1)
    expect(JSON.parse(h.stdout.text).code).toBe("KEY_SIGNER_AUTH_REQUIRED")
    expect(h.calls).toHaveLength(0)
  })
})

describe("signer replacement notices", () => {
  for (const count of [0, 1]) {
    test(`tee signer new with active signer on another machine warns and adds JSON replaces (${count} wallets)`, async () => {
      const clock = createFakeClock(1_000)
      const sim = new SignerSim(clock.now)
      const old = pair()
      const signer = sim.signer(old.publicKeyDer, "q-old")
      sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY, active: signer })
      if (count) sim.wallets.push(wallet("owned", { recorded: "q-old", owner: "q-old" }))
      sim.approveOnRead = 2
      const h = machine(sim, { apiKey: true, clock })
      expect(await run(["tee", "signer", "new", "--key", PREFIX, "--json"], h.deps)).toBe(0)
      expect(jsonLines(h.stdout.text).at(-1).replaces).toEqual({ fingerprint: signer.fingerprint, wallets: count })
      expect(humanText(h.stderr.text)).toContain(humanText("Approving this request replaces it"))
      expect(humanText(h.stderr.text)).toContain(
        humanText(count ? `candle keys signer move ${PREFIX}` : "It owns no wallets, so nothing has to move"),
      )
    })
  }
  test("tee signer new with no active signer prints no notice", async () => {
    const clock = createFakeClock(1_000)
    const sim = new SignerSim(clock.now)
    sim.addKey({ keyPrefix: PREFIX, apiKey: API_KEY })
    sim.approveOnRead = 2
    const h = machine(sim, { apiKey: true, clock })
    expect(await run(["tee", "signer", "new", "--key", PREFIX, "--json"], h.deps)).toBe(0)
    expect(jsonLines(h.stdout.text).at(-1).replaces).toBeNull()
    expect(h.stderr.text).not.toContain("Approving this request replaces it")
  })
  test("keys signer approve prints the replace line when active signer owns no wallets", async () => {
    const sim = new SignerSim(() => 1_000)
    const old = sim.signer(pair().publicKeyDer, "q-old")
    const pending = pair()
    const sha = spkiSha256Of(pending.publicKeyDer)
    const fingerprint = keySignerFingerprint(sha)
    sim.addKey({
      keyPrefix: PREFIX,
      active: old,
      pending: {
        publicKeyDer: pending.publicKeyDer,
        spkiSha256: sha,
        fingerprint,
        userCode: "ABCD-EFGH",
        expiresAt: 1e12,
      },
    })
    const h = machine(sim, { deviceToken: true, secrets: [fingerprint] })
    expect(await run(["keys", "signer", "approve", "ABCD-EFGH", "--key", PREFIX], h.deps)).toBe(0)
    expect(humanText(h.stderr.text)).toContain(
      humanText(`Approving replaces signer ${old.fingerprint} as this key's active signer.`),
    )
  })
})

test("tee signer new echoes supersededPending", async () => {
  const clock = createFakeClock(1_000)
  const sim = new SignerSim(clock.now)
  const pending = pair()
  const sha = spkiSha256Of(pending.publicKeyDer)
  sim.addKey({
    keyPrefix: PREFIX,
    apiKey: API_KEY,
    pending: {
      publicKeyDer: pending.publicKeyDer,
      spkiSha256: sha,
      fingerprint: keySignerFingerprint(sha),
      userCode: "OLD-CODE",
      expiresAt: 1e12,
    },
  })
  sim.approveOnRead = 2
  const h = machine(sim, { apiKey: true, clock })
  expect(await run(["tee", "signer", "new", "--key", PREFIX], h.deps)).toBe(0)
  expect(humanText(h.stderr.text)).toContain(humanText("An earlier pending request for this key was cancelled."))
})
