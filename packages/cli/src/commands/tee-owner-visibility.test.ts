/**
 * SWAR-136: a TEE wallet's real owner, on every CLI surface, against `SignerSim`. The scenario is
 * the report's: key C has no signer, key G has one on machine 2, and wallet W was promoted on C
 * from machine 1. W is lent to G (the owner moves) and returned to C (the binding only); every
 * surface must then say that G's signer owns it, and the repair must work.
 */
import { describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import type { Deps } from "../deps"
import { humanText } from "../human-output.test-support"
import { run } from "../index"
import {
  keySignerFingerprint,
  keySignerRef,
  localKeySigners,
  type SignerView,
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
  jsonResponse,
  type RouteHandler,
} from "../test-support"
import { completeTradingWallet, inspectTradingWallet, TradingError } from "../trading"
import { SignerSim, type SimWallet } from "./__fixtures__/key-signer-sim"
import { ownerElsewhere, RELAY_SIGNER_LINE } from "./tee-rebind"

const C = "HomeKeyC"
const G = "LendKeyG"
const L = "LendKeyL"
const API_C = `cndl_live_${C}${"x".repeat(35)}`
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
    label: id === "W" ? "cn-145" : id.toLowerCase(),
    privyWalletId: `pw-${id}`,
    boundKeyPrefix: C,
    owner: over.recorded,
    ...over,
  }
}

interface Machine {
  deps: Deps
  stdout: ReturnType<typeof createCapture>
  stderr: ReturnType<typeof createCapture>
  store: ReturnType<typeof createFakeStore>
}

/** One machine: its own store, the simulator's routes, and optionally the key's API key and the device token. */
function machine(
  sim: SignerSim,
  opts: {
    apiKey?: string
    deviceToken?: boolean
    secrets?: string[]
    lines?: string[]
    store?: Record<string, string>
    extraRoutes?: Record<string, RouteHandler>
  } = {},
): Machine {
  const { fetch } = createRoutedFetch({ ...sim.routes(), ...(opts.extraRoutes ?? {}) })
  const stdout = createCapture()
  const stderr = createCapture()
  const store = createFakeStore({
    ...(opts.deviceToken ? { device_token: DEVICE_TOKEN } : {}),
    ...(opts.store ?? {}),
  })
  const config = createFakeConfigStore({})
  const clock = createFakeClock(1_000)
  const secrets = [...(opts.secrets ?? [])]
  const lines = [...(opts.lines ?? [])]
  const deps = createTestDeps({
    fetch,
    store,
    stdout,
    stderr,
    now: clock.now,
    sleep: clock.sleep,
    env: opts.apiKey ? { CANDLE_API_KEY: opts.apiKey } : {},
    readConfig: config.readConfig,
    writeConfig: config.writeConfig,
    clearConfig: config.clearConfig,
    updateProfile: config.updateProfile,
    promptSecret: async () => {
      throw new Error("Fingerprint must use the visible prompt")
    },
    promptLine: async (text) =>
      text.startsWith("Type the full fingerprint") ? (secrets.shift() ?? "") : (lines.shift() ?? ""),
    writeFile: async () => {},
  })
  return { deps, stdout, stderr, store }
}

async function holdSigner(m: Machine, keyPrefix: string, p: { pem: string; publicKeyDer: string }, quorum: string) {
  const spkiSha256 = spkiSha256Of(p.publicKeyDer)
  await m.deps.store.set(keySignerRef(keyPrefix, spkiSha256), pemToStoredSigner(p.pem))
  await saveKeySignerEntry(m.deps, {
    keyPrefix,
    spkiSha256,
    fingerprint: keySignerFingerprint(spkiSha256),
    publicKeyDer: p.publicKeyDer,
    signerQuorumId: quorum,
    createdAt: 1,
  })
  return spkiSha256
}

const embeddedRoute: Record<string, RouteHandler> = {
  "/api/v1/agent/wallets/embedded": () => jsonResponse(200, { success: true, wallets: { solana: null, evm: null } }),
}

/** The report's world: C (no signer), G (a signer, held by machine 2), wallet W promoted on C from machine 1. */
function world() {
  const sim = new SignerSim(() => 0)
  const g = pair()
  const legacy = pair()
  sim.addKey({ keyPrefix: C, label: "home", apiKey: API_C })
  sim.addKey({ keyPrefix: G, label: "lender", active: sim.signer(g.publicKeyDer, "q-g") })
  sim.quorumFor(legacy.publicKeyDer, "q-leg-w")
  sim.wallets.push(wallet("W", { recorded: "q-leg-w" }))
  const gFingerprint = sim.keys.get(G)?.active?.fingerprint as string
  const machine1 = (extra: Parameters<typeof machine>[1] = {}) =>
    machine(sim, {
      apiKey: API_C,
      deviceToken: true,
      secrets: [gFingerprint],
      lines: ["confirm", "confirm"],
      store: { [walletSignerRef("W")]: pemToStoredSigner(legacy.pem) },
      extraRoutes: embeddedRoute,
      ...extra,
    })
  return { sim, g, legacy, gFingerprint, machine1 }
}

const walletW = (sim: SignerSim) => sim.wallets.find((w) => w.id === "W") as SimWallet
const rowFor = (w: SimWallet) => ({
  id: w.id,
  address: w.address,
  label: w.label as string,
  chain: "solana",
  active: true,
  allowLaunch: false,
  privyWalletId: w.privyWalletId,
  ...(w.recorded ? { signerQuorumId: w.recorded } : {}),
})
const ctxOf = (m: Machine) => ({ deps: m.deps, json: false, apiUrl: "https://api.test", verifyAccount: false })
const refuse = async (
  m: Machine,
  row: ReturnType<typeof rowFor>,
  key: { apiKey: string; keyPrefix?: string },
): Promise<TradingError> => {
  try {
    await completeTradingWallet(ctxOf(m), row, "app", "swap:write", "solana", key)
  } catch (error) {
    if (error instanceof TradingError) return error
    throw error
  }
  throw new Error("the wallet was expected to be refused")
}

describe("the report's scenario: lend C to G, return to C, then read and repair it", () => {
  test("every surface names G's signer, the repair works, and the machine that cannot move W says so", async () => {
    const { sim, g, gFingerprint, machine1 } = world()
    const m1 = machine1()

    // Lend: the preview says the owner moves and a return will not move it back.
    expect(await run(["tee", "rebind", "W", "--to-key", G], m1.deps)).toBe(0)
    expect(walletW(sim)).toMatchObject({ boundKeyPrefix: G, owner: "q-g", recorded: "q-g" })
    expect(humanText(m1.stderr.text)).toContain(
      humanText(
        `The owner moves to key ${G}'s signer with the binding. Moving these wallets back to a key without a signer will not move the owner back; that needs the machine holding ${G}'s signer.`,
      ),
    )

    // Return: the owner stays with G's signer, and the preview names it instead of a relay signer.
    m1.stderr.text = ""
    expect(await run(["tee", "rebind", "W", "--to-key", C], m1.deps)).toBe(0)
    expect(walletW(sim)).toMatchObject({ boundKeyPrefix: C, owner: "q-g", recorded: "q-g" })
    const returned = humanText(m1.stderr.text)
    expect(returned).toContain(
      humanText(
        `cn-145 stays owned by key ${G}'s signer ${gFingerprint}: trade it from the machine that holds that signer.`,
      ),
    )
    expect(returned).not.toContain(humanText(RELAY_SIGNER_LINE))

    // Machine 1: `tee check W --sign` (the same inspection) names G's signer and the repair.
    const refusal = await refuse(m1, rowFor(walletW(sim)), { apiKey: API_C, keyPrefix: C })
    expect(refusal).toBeInstanceOf(TradingError)
    expect(refusal.code).toBe("SIGNER_UNAVAILABLE")
    expect(refusal.message).toBe(
      `Wallet cn-145 (W) is owned by key ${G}'s signer ${gFingerprint}, which this machine does not hold. To trade it from here, give key ${C} a signer, then run candle keys signer move ${C} on the machine holding ${G}'s signer.\nIf that machine is gone, the funds come back with candle tee disable cn-145, then candle tee sweep AddrW.`,
    )
    expect(refusal.message).not.toContain("machine that promoted it")

    // Machine 1: rebinding to the key it is already on is not "nothing to move", and sends no commit.
    const commitsBefore = sim.rebinds.filter((b) => b.dryRun !== true).length
    m1.stdout.text = ""
    expect(await run(["tee", "rebind", "W", "--to-key", C, "--json"], m1.deps)).toBe(1)
    const refused = JSON.parse(m1.stdout.text)
    expect(refused.code).toBe("REBIND_OWNER_ELSEWHERE")
    expect(refused.message).toBe(
      `cn-145 is already bound to ${C} but owned by key ${G}'s signer. A rebind cannot change that. To trade it from here, give key ${C} a signer, then run candle keys signer move ${C} on the machine holding ${G}'s signer.`,
    )
    expect(refused.suggestion).toContain("candle tee disable cn-145, then candle tee sweep AddrW")
    expect(sim.rebinds.filter((b) => b.dryRun !== true)).toHaveLength(commitsBefore)

    // `wallet --all --json`: signers unchanged, owners added, and G's signer is not here.
    m1.stdout.text = ""
    expect(await run(["wallets", "--all", "--json"], m1.deps)).toBe(0)
    const listing = JSON.parse(m1.stdout.text)
    expect(listing.signers).toEqual({ W: "none" })
    expect(listing.owners.W).toEqual({
      kind: "key-signer",
      keyPrefix: G,
      fingerprint: gFingerprint,
      state: "active",
      here: false,
    })

    // C gets a signer. Machine 2 holds G's signer: its dry run lists W as would move and changes nothing.
    const c = pair()
    const home = sim.keys.get(C)
    if (!home) throw new Error("key C missing")
    home.active = sim.signer(c.publicKeyDer, "q-c")
    const m2 = machine(sim, { deviceToken: true, extraRoutes: embeddedRoute })
    const gSha = await holdSigner(m2, G, g, "q-g")
    sim.relays = []
    expect(await run(["keys", "signer", "move", C, "--dry-run", "--json"], m2.deps)).toBe(0)
    const dry = JSON.parse(m2.stdout.text)
    expect(dry).toMatchObject({ ok: true, dryRun: true, wouldMove: ["W"], alreadyOnSigner: [], notOnThisMachine: [] })
    expect(sim.relays).toHaveLength(0)
    expect(walletW(sim).owner).toBe("q-g")
    expect(await m2.store.get(keySignerRef(G, gSha))).not.toBeNull()
    expect((await localKeySigners(m2.deps, G)).map((e) => e.spkiSha256)).toEqual([gSha])

    // Machine 1: not-here is exit 0 by default and exit 1 with --strict; --json keeps notOnThisMachine.
    m1.stdout.text = ""
    expect(await run(["keys", "signer", "move", C, "--json"], m1.deps)).toBe(0)
    expect(JSON.parse(m1.stdout.text).notOnThisMachine).toEqual(["W"])
    m1.stdout.text = ""
    expect(await run(["keys", "signer", "move", C, "--strict", "--json"], m1.deps)).toBe(1)
    const strict = JSON.parse(m1.stdout.text)
    expect(strict).toMatchObject({ ok: false, moved: [], notOnThisMachine: ["W"] })
    expect(sim.relays).toHaveLength(0)

    // The repair: machine 2 moves W onto C's signer.
    m2.stdout.text = ""
    expect(await run(["keys", "signer", "move", C, "--strict", "--json"], m2.deps)).toBe(0)
    expect(JSON.parse(m2.stdout.text).moved).toEqual(["W"])
    expect(walletW(sim)).toMatchObject({ owner: "q-c", recorded: "q-c" })
    expect(sim.ownerOf(walletW(sim))).toMatchObject({ kind: "key-signer", keyPrefix: C, state: "active" })
  })
})

describe("F2: trade refusals name the real owner", () => {
  const FP_C = "CNDL-HOME-0000-0000"
  function setup() {
    const sim = new SignerSim(() => 0)
    const cSigner = pair()
    sim.addKey({
      keyPrefix: C,
      apiKey: API_C,
      active: sim.signer(cSigner.publicKeyDer, "q-c-active"),
      previous: ["q-c-old"],
    })
    sim.addKey({ keyPrefix: G, label: "lender", active: sim.signer(pair().publicKeyDer, "q-g") })
    const m = machine(sim, { apiKey: API_C })
    return { sim, m, cFingerprint: sim.keys.get(C)?.active?.fingerprint ?? FP_C }
  }
  const key = { apiKey: API_C, keyPrefix: C }
  const recovery = (label: string, address: string) =>
    `If that machine is gone, the funds come back with candle tee disable ${label}, then candle tee sweep ${address}.`

  test("another key's signer, this key's active signer, a previous signer, a per-wallet signer, and no recorded owner", async () => {
    const { sim, m, cFingerprint } = setup()
    sim.wallets.push(
      wallet("W1", { recorded: "q-g" }),
      wallet("W2", { recorded: "q-c-active" }),
      wallet("W3", { recorded: "q-c-old" }),
      wallet("W4", { recorded: "q-imported" }),
      wallet("W5", { recorded: "" }),
    )
    const [w1, w2, w3, w4, w5] = await Promise.all(sim.wallets.map((w) => refuse(m, rowFor(w), key)))
    const gFp = sim.keys.get(G)?.active?.fingerprint

    expect(w1?.message).toBe(
      `Wallet w1 (W1) is owned by key ${G}'s signer ${gFp}, which this machine does not hold. To trade it from here, give key ${C} a signer, then run candle keys signer move ${C} on the machine holding ${G}'s signer.\n${recovery("w1", "AddrW1")}`,
    )
    expect(w2?.message).toBe(
      `Wallet w2 (W2) is owned by key ${C}'s signer (${cFingerprint}), which is on another machine. Trade it there, or run candle tee signer new --key ${C} here and move the wallets to it.\n${recovery("w2", "AddrW2")}`,
    )
    expect(w3?.message).toBe(
      `Wallet w3 (W3) is owned by a previous signer of key ${C}, which this machine does not hold; run candle keys signer move ${C} on the machine that does.\n${recovery("w3", "AddrW3")}`,
    )
    // Only a per-wallet owner is "the machine that promoted it".
    expect(w4?.message).toContain("its per-wallet signer is on the machine that promoted it")
    expect(w4?.message).toContain(recovery("w4", "AddrW4"))
    expect(w5?.message).toBe(`Candle cannot tell which signer owns wallet w5.\n${recovery("w5", "AddrW5")}`)
    for (const refusal of [w1, w2, w3, w5]) expect(refusal?.message).not.toContain("promoted")
  })

  test("an API with no owner field keeps the earlier text, and inspectTradingWallet shows the same text", async () => {
    const { sim, m } = setup()
    sim.ownerField = false
    sim.wallets.push(wallet("W1", { recorded: "q-g" }))
    const inspected = await inspectTradingWallet(
      ctxOf(m),
      rowFor(sim.wallets[0] as SimWallet),
      "app",
      "swap:write",
      "solana",
      key,
    )
    expect(inspected.failures[0]?.message).toContain("its per-wallet signer is on the machine that promoted it")
    // The row's own owner (a /wallets row carries one) wins over the view.
    const withOwner = {
      ...rowFor(sim.wallets[0] as SimWallet),
      owner: { kind: "key-signer", keyPrefix: G, fingerprint: "CNDL-GGGG-0000-0000", state: "active" },
    }
    const named = await inspectTradingWallet(ctxOf(m), withOwner, "app", "swap:write", "solana", key)
    expect(named.failures[0]?.message).toContain(`is owned by key ${G}'s signer CNDL-GGGG-0000-0000`)
  })
})

describe("F3: tee rebind to the key a wallet is already on", () => {
  test("owned as expected is Nothing to move (exit 0); an older API says nothing more than before", async () => {
    const sim = new SignerSim(() => 0)
    sim.addKey({ keyPrefix: C })
    sim.wallets.push(wallet("W", { recorded: "q-per-wallet" }))
    const m = machine(sim, { deviceToken: true })
    expect(await run(["tee", "rebind", "W", "--to-key", C], m.deps)).toBe(0)
    expect(humanText(m.stdout.text)).toContain(`Nothing to move: every named wallet is already bound to ${C}.`)

    // A wallet owned by another key's signer, on an API that does not send owners: today's answer.
    const old = world()
    old.sim.ownerField = false
    old.sim.wallets[0] = wallet("W", { recorded: "q-g", owner: "q-g" })
    const om = old.machine1()
    expect(await run(["tee", "rebind", "W", "--to-key", C], om.deps)).toBe(0)
    expect(humanText(om.stdout.text)).toContain("Nothing to move")
  })

  test("onto a key with a signer: owned by that signer is Nothing to move, owned by another key's signer is refused", async () => {
    const sim = new SignerSim(() => 0)
    const c = pair()
    sim.addKey({ keyPrefix: C, active: sim.signer(c.publicKeyDer, "q-c") })
    sim.addKey({ keyPrefix: G, active: sim.signer(pair().publicKeyDer, "q-g") })
    sim.wallets.push(wallet("W", { recorded: "q-c" }), wallet("X", { recorded: "q-g", label: "cn-146" }))
    const ok = machine(sim, { deviceToken: true })
    expect(await run(["tee", "rebind", "W", "--to-key", C], ok.deps)).toBe(0)
    expect(humanText(ok.stdout.text)).toContain("Nothing to move")
    const bad = machine(sim, { deviceToken: true })
    expect(await run(["tee", "rebind", "W", "X", "--to-key", C, "--json"], bad.deps)).toBe(1)
    const doc = JSON.parse(bad.stdout.text)
    expect(doc.code).toBe("REBIND_OWNER_ELSEWHERE")
    expect(doc.message).toContain(`cn-146 is already bound to ${C} but owned by key ${G}'s signer.`)
    expect(doc.message).not.toContain("w is already bound")
  })
})

describe("F3: the refusal names a previous or per-wallet signer and still gives the repair", () => {
  test("a target's own superseded signer reads as a previous signer, with the move command", () => {
    const shown = {
      toKey: { keyPrefix: C, signer: { fingerprint: "CNDL-CCCC-0000-0000" } },
      unchanged: [{ id: "W", label: "cn-145", address: "WAddr1111111111" }],
      owners: { W: { kind: "key-signer", keyPrefix: C, fingerprint: "CNDL-OLD0-0000-0000", state: "superseded" } },
    } as unknown as Parameters<typeof ownerElsewhere>[0]
    const [refusal] = ownerElsewhere(shown)
    expect(refusal?.message).toContain(`cn-145 is already bound to ${C} but owned by a previous signer of key ${C}.`)
    expect(refusal?.message).not.toContain(`owned by key ${C}'s signer`)
    expect(refusal?.message).toContain(`candle keys signer move ${C}`)
  })

  test("a per-wallet owner onto a key with a signer gives the move command, naming the promoting machine", () => {
    const shown = {
      toKey: { keyPrefix: C, signer: { fingerprint: "CNDL-CCCC-0000-0000" } },
      unchanged: [{ id: "W", label: "cn-145", address: "WAddr1111111111" }],
      owners: { W: { kind: "per-wallet" } },
    } as unknown as Parameters<typeof ownerElsewhere>[0]
    const [refusal] = ownerElsewhere(shown)
    expect(refusal?.message).toContain("owned by its per-wallet signer.")
    expect(refusal?.message).toContain(`candle keys signer move ${C} on the machine that promoted it`)
  })
})

describe("F4: lending says what it does, and a return names the owner now", () => {
  test("C to G to L (no signer) and back to C names G's signer, not a relay signer", async () => {
    const { sim, gFingerprint, machine1 } = world()
    sim.addKey({ keyPrefix: L, label: "second" })
    const m = machine1({ lines: ["confirm", "confirm", "confirm"] })
    expect(await run(["tee", "rebind", "W", "--to-key", G], m.deps)).toBe(0)
    expect(await run(["tee", "rebind", "W", "--to-key", L], m.deps)).toBe(0)
    expect(walletW(sim)).toMatchObject({ boundKeyPrefix: L, owner: "q-g" })
    m.stderr.text = ""
    expect(await run(["tee", "rebind", "W", "--to-key", C], m.deps)).toBe(0)
    const out = humanText(m.stderr.text)
    expect(out).toContain(`cn-145 stays owned by key ${G}'s signer ${gFingerprint}`)
    expect(out).not.toContain(humanText(RELAY_SIGNER_LINE))
  })

  test("a wallet whose owner machine is missing is refused with the owner named, not the machine that promoted it", async () => {
    const { sim, machine1 } = world()
    sim.addKey({ keyPrefix: L, label: "second", active: sim.signer(pair().publicKeyDer, "q-l") })
    const m = machine1({ secrets: [sim.keys.get(G)?.active?.fingerprint as string], lines: ["confirm", "confirm"] })
    expect(await run(["tee", "rebind", "W", "--to-key", G], m.deps)).toBe(0)
    // The wallet is G's now and machine 1 holds nothing of G's: lending it on to L must name G.
    const doc = machine(sim, {
      deviceToken: true,
      lines: ["confirm"],
      secrets: [sim.keys.get(L)?.active?.fingerprint as string],
    })
    expect(await run(["tee", "rebind", "W", "--to-key", L, "--json"], doc.deps)).toBe(1)
    const refused = JSON.parse(doc.stdout.text)
    expect(refused.code).toBe("KEY_SIGNER_SIGNATURE_REQUIRED")
    expect(refused.message).toContain(`the machine that holds key ${G}'s signer`)
    expect(refused.message).not.toContain("promoted")
  })
})

describe("F5: owners in wallet lists", () => {
  test("wallet --all shows an Owner column with (here) where this machine holds the signer; JSON owners carry here", async () => {
    const { sim, g, gFingerprint, machine1 } = world()
    const m1 = machine1()
    expect(await run(["tee", "rebind", "W", "--to-key", G], m1.deps)).toBe(0)
    expect(await run(["tee", "rebind", "W", "--to-key", C], m1.deps)).toBe(0)

    const m2 = machine(sim, { apiKey: API_C, extraRoutes: embeddedRoute })
    await holdSigner(m2, G, g, "q-g")
    expect(await run(["wallets", "--all", "--json"], m2.deps)).toBe(0)
    expect(JSON.parse(m2.stdout.text).owners.W).toMatchObject({
      kind: "key-signer",
      keyPrefix: G,
      fingerprint: gFingerprint,
      here: true,
    })
    m2.stdout.text = ""
    expect(await run(["wallets", "--all"], m2.deps)).toBe(0)
    expect(humanText(m2.stdout.text)).toContain(`key ${G} (here)`)
    expect(humanText(m2.stdout.text)).toContain("Owner")

    const elsewhere = machine(sim, { apiKey: API_C, extraRoutes: embeddedRoute })
    expect(await run(["wallets", "--all"], elsewhere.deps)).toBe(0)
    expect(humanText(elsewhere.stdout.text)).toContain(`key ${G}`)
    expect(humanText(elsewhere.stdout.text)).not.toContain("(here)")
  })

  test("a signer in config.json whose keychain secret is gone is not (here)", async () => {
    const { sim, g, machine1 } = world()
    const m1 = machine1()
    expect(await run(["tee", "rebind", "W", "--to-key", G], m1.deps)).toBe(0)
    expect(await run(["tee", "rebind", "W", "--to-key", C], m1.deps)).toBe(0)
    const m2 = machine(sim, { apiKey: API_C, extraRoutes: embeddedRoute })
    await holdSigner(m2, G, g, "q-g")
    for (const entry of await localKeySigners(m2.deps, G)) {
      await m2.deps.store.delete(keySignerRef(entry.keyPrefix, entry.spkiSha256))
    }
    expect(await run(["wallets", "--all", "--json"], m2.deps)).toBe(0)
    expect(JSON.parse(m2.stdout.text).owners.W).toMatchObject({ kind: "key-signer", keyPrefix: G, here: false })
  })

  test("no owner column or owners entries from an API that sends none", async () => {
    const { sim, machine1 } = world()
    sim.ownerField = false
    const m = machine1()
    expect(await run(["wallets", "--all", "--json"], m.deps)).toBe(0)
    expect(JSON.parse(m.stdout.text).owners).toEqual({})
    m.stdout.text = ""
    expect(await run(["wallets", "--all"], m.deps)).toBe(0)
    expect(humanText(m.stdout.text)).not.toContain("Owner")
  })

  test("keys wallets prints one owner line per wallet the server named an owner for", async () => {
    const { sim, machine1 } = world()
    sim.wallets[0] = wallet("W", { recorded: "q-g", owner: "q-g" })
    const m = machine1({
      extraRoutes: {
        ...embeddedRoute,
        [`/api/v1/agent/keys/${C}/wallets`]: () =>
          jsonResponse(200, {
            keyPrefix: C,
            profileId: null,
            walletScope: "all",
            wallets: [
              {
                linkedWalletId: "W",
                assignedAt: 1,
                chain: "solana",
                address: "AddrW",
                label: "cn-145",
                spendCapable: true,
                owner: sim.ownerOf(walletW(sim), "agent"),
              },
              { linkedWalletId: "X", assignedAt: 1, chain: "solana", address: "AddrX", spendCapable: false },
            ],
          }),
      },
    })
    expect(await run(["keys", "wallets", C], m.deps)).toBe(0)
    const out = humanText(m.stdout.text)
    expect(out).toContain(`owner cn-145: key ${G}`)
    expect(out.match(/owner /g)).toHaveLength(1)
  })
})

describe("F6: tee signer status --key <other>", () => {
  test("the device token reads another key's signer; without it the mismatch suggests the device token", async () => {
    const { sim, machine1 } = world()
    const withToken = machine1()
    expect(await run(["tee", "signer", "status", "--key", G, "--json"], withToken.deps)).toBe(0)
    expect(JSON.parse(withToken.stdout.text)).toMatchObject({ ok: true, keyPrefix: G, state: "active" })
    withToken.stdout.text = ""
    expect(await run(["tee", "signer", "status", "--key", "lender"], withToken.deps)).toBe(0)
    expect(humanText(withToken.stdout.text)).toContain(G)
    // This key's own signer still reads as before.
    withToken.stdout.text = ""
    expect(await run(["tee", "signer", "status", "--key", C, "--json"], withToken.deps)).toBe(0)
    expect(JSON.parse(withToken.stdout.text).keyPrefix).toBe(C)

    const noToken = machine(sim, { apiKey: API_C })
    expect(await run(["tee", "signer", "status", "--key", G, "--json"], noToken.deps)).toBe(1)
    const doc = JSON.parse(noToken.stdout.text)
    expect(doc.code).toBe("KEY_SIGNER_KEY_MISMATCH")
    expect(doc.message).toBe(`This API key is ${C}, not ${G}.`)
    expect(doc.suggestion).toBe("Use the device token (the owner's profile) to read another key's signer.")
  })
})

describe("F7: keys signer move --dry-run and --strict", () => {
  function setup() {
    const sim = new SignerSim(() => 0)
    const active = pair()
    const legacy = pair()
    sim.addKey({ keyPrefix: C, label: "home", apiKey: API_C, active: sim.signer(active.publicKeyDer, "q-c") })
    sim.addKey({ keyPrefix: G, label: "lender", active: sim.signer(pair().publicKeyDer, "q-g") })
    sim.quorumFor(legacy.publicKeyDer, "q-leg")
    sim.wallets.push(
      wallet("A", { recorded: "q-c" }), // already on the signer
      wallet("B", { recorded: "q-leg" }), // per-wallet signer held here: would move
      wallet("D", { recorded: "q-g" }), // owned by G's signer, not here
    )
    const m = () => machine(sim, { apiKey: API_C, store: { [walletSignerRef("B")]: pemToStoredSigner(legacy.pem) } })
    return { sim, m }
  }

  test("lists would move, already on the signer, and not on this machine with its owner; relays and deletes nothing", async () => {
    const { sim, m } = setup()
    const json = m()
    expect(await run(["keys", "signer", "move", C, "--dry-run", "--json"], json.deps)).toBe(0)
    const doc = JSON.parse(json.stdout.text)
    expect(doc).toMatchObject({
      ok: true,
      dryRun: true,
      wouldMove: ["B"],
      alreadyOnSigner: ["A"],
      notOnThisMachine: ["D"],
    })
    expect(doc.owners.D).toMatchObject({ kind: "key-signer", keyPrefix: G })
    expect(sim.relays).toHaveLength(0)
    expect(await json.store.get(walletSignerRef("B"))).not.toBeNull()

    const human = m()
    expect(await run(["keys", "signer", "move", C, "--dry-run"], human.deps)).toBe(0)
    const out = humanText(human.stdout.text)
    expect(out).toContain("would move b")
    expect(out).toContain("already on the signer: a")
    expect(out).toContain(`not on this machine (owned by key ${G}'s signer`)
    expect(sim.relays).toHaveLength(0)
    expect(sim.wallets.map((w) => w.owner)).toEqual(["q-c", "q-leg", "q-g"])
  })

  test("--strict exits 1 for a wallet not on this machine in a dry run and in a real run; --dry-run needs the key's own signer", async () => {
    const { sim, m } = setup()
    expect(await run(["keys", "signer", "move", C, "--dry-run", "--strict", "--json"], m().deps)).toBe(1)
    const real = m()
    expect(await run(["keys", "signer", "move", C, "--strict", "--json"], real.deps)).toBe(1)
    expect(JSON.parse(real.stdout.text)).toMatchObject({ ok: false, moved: ["B"], notOnThisMachine: ["D"] })
    // Without --strict, the exit code is unchanged: 0 unless a wallet failed.
    const again = m()
    expect(await run(["keys", "signer", "move", C, "--json"], again.deps)).toBe(0)
    expect(sim.wallets.find((w) => w.id === "B")?.owner).toBe("q-c")

    const usage = m()
    expect(await run(["keys", "signer", "move", C, "--dry-run", "--to-key", G], usage.deps)).toBe(2)
  })
})

describe("approving the home key's signer", () => {
  test("names a wallet bound here but owned by another key's signer, and the move that fixes it", async () => {
    const { sim } = world()
    sim.wallets[0] = wallet("W", { recorded: "q-g", owner: "q-g" })
    sim.approveOnRead = 1
    const m = machine(sim, { apiKey: API_C })
    expect(await run(["tee", "signer", "new", "--key", C], m.deps)).toBe(0)
    const out = humanText(m.stdout.text)
    expect(out).toContain("bound to this key but owned by another key's signer")
    expect(out).toContain(`until candle keys signer move ${C} runs there: cn-145`)
  })
})

describe("SignerView", () => {
  test("the type admits an API that has no foreign list", () => {
    const view = { wallets: { onSigner: [], legacy: [], moving: [] } } as unknown as SignerView
    expect(view.wallets.foreign).toBeUndefined()
  })
})
