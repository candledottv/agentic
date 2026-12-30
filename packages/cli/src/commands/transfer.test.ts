/**
 * `candle transfer` (Read:Write:Transfer spec, 2026-09-24, D6 / R19): builds over
 * POST /agent/transfer/build, approves the relay with the wallet's P-256 key, submits over
 * POST /agent/transfer/submit, and never opens a vault. Driven through `run()` against a stub
 * server, the same shape as swap.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../index"
import { pemToStoredSigner } from "../secret-store"
import { decodePubkey, systemTransfer } from "../solana-lite"
import {
  type SolanaScenario,
  scenarioRpcResult,
  tokenApprove,
  transferScenario,
  unsignedTransaction,
} from "../solana-verify.fixtures"
import { createCapture, createFakeStore, createRoutedFetch, createTestDeps } from "../test-support"

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
/** The TEE wallet's address (the payer). */
const TEE = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"
/** The account's embedded wallet, distinct from the TEE wallet. */
const EMBEDDED = "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL"
/** A session-linked wallet on the account, labelled `treasury`. */
const TREASURY = "4Nd1mYvM6HqS8VqLFPzWx5W2sTQeXKZbLqBTdrBGTsGa"
/** The TEE wallet's pinned vault. */
const VAULT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
/** A Hood TEE wallet bound to the key, for `hoodTee`. */
const HOOD_TEE = "0x4444444444444444444444444444444444444444"
/** An address that is nobody's linked wallet. */
const STRANGER = "8pM1nYvQ6HqS8VqLFPzWx5W2sTQeXKZbLqBTdrBGTsGb"
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const SIGNED = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 5), Buffer.alloc(40)]).toString("base64")

const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function fixture(
  opts: {
    scopes?: string[]
    prompt?: string
    tty?: boolean
    /** What the lifecycle answers for vaultDestination; null drops the field. */
    vault?: string | null
    /** BE-249 shape: the account's only payer is the embedded wallet. */
    teeWallets?: number
    /** A Hood TEE wallet bound to the key beside the Solana ones. */
    hoodTee?: boolean
    /** The linked wallets GET /wallets lists besides the TEE wallet itself. */
    linked?: { _id: string; address: string; label?: string; chain?: string; revokedAt?: number }[]
    /** BE-2601: what GET /withdrawal-addresses lists; empty by default. */
    approved?: { id: string; address: string; label?: string; chain?: string; revokedAt?: number }[]
    /** What /transfer/build answers; a `{ error }` answers that Candle error. */
    build?: Record<string, unknown> | { error: { code: string; message: string } }
    /** What POST /transfer (the embedded rail) answers; a `{ error }` answers that Candle error. */
    embeddedError?: { code: string; message: string; retryable?: boolean; signature?: string; stage?: string }
    embeddedStatus?: number
    embeddedNetworkFailure?: boolean
    /** BE-503: `embeddedWalletPermission` on GET /wallets/embedded; absent as an older API answers. */
    embeddedPermission?: "allowed" | "denied"
    /** The embedded wallet's Hood (EVM) address; null as before when absent. */
    embeddedEvm?: string
    /** SEC-003: the transaction /transfer/build returns and the chain it simulates against. Honest by default. */
    scenario?: (honest: TransferBuild) => SolanaScenario
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "candle-transfer-"))
  folders.push(dir)
  const calls: { path: string; body: Record<string, unknown> | undefined }[] = []
  let scenario: SolanaScenario | undefined
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const path = url.pathname
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, body })
    const ok = (value: unknown) => Response.json(value)
    if (path === "/api/v1/agent/wallets/trading")
      return ok({
        scopes: opts.scopes ?? ["swap:write", "transfer:write", "transfer:bound"],
        privyAppId: "app",
        page: [
          ...Array.from({ length: opts.teeWallets ?? 1 }, () => ({
            id: "wallet",
            address: TEE,
            label: "agent-one",
            chain: "solana",
            active: true,
            allowLaunch: false,
            privyWalletId: "privy",
          })),
          ...(opts.hoodTee
            ? [
                {
                  id: "hood-wallet",
                  address: HOOD_TEE,
                  label: "hood-agent",
                  chain: "evm",
                  active: true,
                  allowLaunch: false,
                  privyWalletId: "privy-hood",
                },
              ]
            : []),
        ],
        isDone: true,
      })
    if (path === "/api/v1/agent/wallets/embedded")
      return ok({
        success: true,
        wallets: { solana: { address: EMBEDDED }, evm: opts.embeddedEvm ? { address: opts.embeddedEvm } : null },
        ...(opts.embeddedPermission !== undefined ? { embeddedWalletPermission: opts.embeddedPermission } : {}),
      })
    if (path === "/api/v1/agent/wallets")
      return ok({
        success: true,
        page: [
          { _id: "wallet", address: TEE, label: "agent-one", chain: "solana", profile: "ember-tee" },
          ...(opts.linked ?? [{ _id: "lw-treasury", address: TREASURY, label: "treasury", chain: "solana" }]).map(
            (row) => ({ chain: "solana", ...row }),
          ),
        ],
        isDone: true,
      })
    if (path === "/api/v1/agent/withdrawal-addresses")
      return ok({ success: true, addresses: (opts.approved ?? []).map((row) => ({ chain: "solana", ...row })) })
    if (path === "/api/v1/agent/wallets/wallet/lifecycle")
      return ok({
        state: "enabled",
        boundKeyPrefix: "bound",
        ...(opts.vault === null ? {} : { vaultDestination: opts.vault ?? VAULT }),
      })
    if (path === "/api/v1/agent/transfer") {
      if (opts.embeddedNetworkFailure) throw new TypeError("fetch failed")
      if (opts.embeddedError)
        return Response.json({ error: opts.embeddedError }, { status: opts.embeddedStatus ?? 502 })
      return ok({ success: true, transferId: "tr-e", status: "confirmed", signature: "EmbeddedSig1", to: body?.to })
    }
    if (path === "/api/v1/agent/transfer/build") {
      if (opts.build && "error" in opts.build) return Response.json({ error: opts.build.error }, { status: 403 })
      const amountRaw = body?.amountRaw === "max" ? "999990000" : String(body?.amountRaw)
      const honest: TransferBuild = {
        wallet: TEE,
        recipient: String(body?.to),
        asset: body?.asset === "SOL" ? "SOL" : body?.asset === "USDC" ? MINT : String(body?.mint),
        amountRaw: BigInt(amountRaw),
      }
      scenario = (opts.scenario ?? transferScenario)(honest)
      return ok({
        success: true,
        transferId: "tr-1",
        walletId: "wallet",
        payerAddress: TEE,
        amountRaw,
        ...((opts.approved ?? []).some((row) => row.address === body?.to)
          ? { destinationClass: "approved" }
          : { destinationClass: "own", destinationKind: body?.to === VAULT ? "vault" : "linked" }),
        unsignedTransactionsBase64: [scenario.transaction],
        expiresAt: 10_000,
        ...(opts.build ?? {}),
      })
    }
    if (path === "/api/v1/agent/wallets/wallet/sign") return ok({ signedTransaction: SIGNED, encoding: "base64" })
    if (path === "/api/v1/agent/transfer/submit")
      return ok({
        success: true,
        signature: "SoLSig111",
        amountRaw: "5000",
        from: TEE,
        to: body?.to ?? TREASURY,
        destinationClass: "own",
        destinationKind: "linked",
        walletId: "wallet",
      })
    if (path.startsWith("/api/v1/agent/transfer/")) {
      const id = decodeURIComponent(path.slice("/api/v1/agent/transfer/".length))
      if (id !== "tr-1" && id !== "mine")
        return Response.json(
          { error: { code: "JOB_NOT_FOUND", message: "No transfer with this id." } },
          { status: 404 },
        )
      return ok({ success: true, transfer: { transferId: "tr-1", clientTransferId: "mine", state: "built" } })
    }
    if (path === "/rpc") {
      const read = scenario && scenarioRpcResult(scenario, String(body?.method), body?.params as unknown[])
      return ok({ jsonrpc: "2.0", id: 1, result: read ?? { value: { decimals: 6 } } })
    }
    throw new Error(`Unexpected ${path}`)
  }) as typeof fetch
  const stdout = createCapture()
  const stderr = createCapture()
  const tty = opts.tty ?? true
  const deps = createTestDeps({
    fetch: fetcher,
    env: { CANDLE_CONFIG_DIR: dir, CANDLE_API_KEY: "bound-key", CANDLE_SOLANA_RPC_URL: "http://localhost/rpc" },
    store: createFakeStore({ wallet_signer_wallet: pemToStoredSigner(pem) }),
    stdout,
    stderr,
    isTTY: { stdin: tty, stdout: tty, stderr: tty },
    promptLine: async () => opts.prompt ?? "y",
  })
  return {
    deps,
    calls,
    stdout,
    stderr,
    paths: () => calls.map((call) => call.path),
    built: () => scenario?.transaction,
  }
}

type TransferBuild = Parameters<typeof transferScenario>[0]

const base = ["transfer", "--wallet", "agent-one"]

describe("candle transfer (R19)", () => {
  test("to a linked wallet by name: confirm names the linked wallet, then build, relay sign and submit, one JSON receipt", async () => {
    const f = await fixture()
    const code = await run([...base, "--to", "treasury", "--asset", "USDC", "--amount", "250", "--json"], f.deps)
    expect(code).toBe(0)
    // The confirmation goes to stderr under --json and names the destination and its kind.
    expect(f.stderr.text).toContain(`to linked wallet treasury (lw-treasury, ${TREASURY})`)
    expect(f.stderr.text).toContain("Destination: a linked wallet on this account")
    expect(f.stderr.text).not.toContain("TEE")
    const build = f.calls.find((call) => call.path === "/api/v1/agent/transfer/build")
    expect(build?.body).toEqual({
      walletId: "wallet",
      chain: "solana",
      asset: "USDC",
      amountRaw: "250000000",
      to: TREASURY,
    })
    const sign = f.calls.find((call) => call.path === "/api/v1/agent/wallets/wallet/sign")
    expect((sign?.body as { body: { params: { transaction: string } } }).body.params.transaction).toBe(
      f.built() as string,
    )
    // SEC-003: the simulation ran over this machine's RPC before the relay was asked to sign.
    expect(f.stderr.text).toContain("Checked locally")
    expect(f.stderr.text).toContain("250.000000 USDC")
    expect(f.stderr.text).toContain(TEE)
    expect(f.stderr.text).toContain(TREASURY)
    expect(f.stderr.text).toContain("nothing else")
    expect(f.stderr.text).toContain("A program can still behave differently once signed.")
    const rpc = f.calls.filter((call) => call.path === "/rpc").map((call) => call.body?.method)
    expect(rpc).toContain("simulateTransaction")
    expect(typeof (sign?.body as Record<string, unknown>).authorizationSignature).toBe("string")
    const submit = f.calls.find((call) => call.path === "/api/v1/agent/transfer/submit")
    expect(submit?.body).toEqual({ transferId: "tr-1", signedTransactionsBase64: [SIGNED] })
    // Order: resolve, confirm, build, sign, submit.
    const order = f.paths().filter((p) => p.includes("/transfer/") || p.endsWith("/sign"))
    expect(order).toEqual([
      "/api/v1/agent/transfer/build",
      "/api/v1/agent/wallets/wallet/sign",
      "/api/v1/agent/transfer/submit",
    ])
    const lines = f.stdout.text.trim().split("\n")
    expect(lines).toHaveLength(1)
    const receipt = JSON.parse(lines[0] as string)
    expect(receipt).toMatchObject({
      success: true,
      signature: "SoLSig111",
      transferId: "tr-1",
      walletId: "wallet",
      wallet: TEE,
      destinationKind: "linked",
      destination: { kind: "linked", address: TREASURY, id: "lw-treasury", label: "treasury" },
    })
  })

  test("--to vault resolves the wallet's pinned vaultDestination from its lifecycle, and max passes through", async () => {
    const f = await fixture()
    const code = await run([...base, "--to", "vault", "--asset", "SOL", "--amount", "max"], f.deps)
    expect(code).toBe(0)
    expect(f.paths()).toContain("/api/v1/agent/wallets/wallet/lifecycle")
    expect(f.stdout.text).toContain(`to this wallet's pinned vault ${VAULT}`)
    expect(f.stdout.text).toContain("the full spendable balance of SOL")
    const build = f.calls.find((call) => call.path === "/api/v1/agent/transfer/build")
    expect(build?.body).toEqual({ walletId: "wallet", chain: "solana", asset: "SOL", amountRaw: "max", to: VAULT })
    // Pretty-printed receipt (no --json) still carries the destination kind.
    expect(f.stdout.text).toContain('"destinationKind": "vault"')
  })

  test("--to vault with no pinned vault on Candle is refused before any build", async () => {
    const f = await fixture({ vault: null })
    const code = await run([...base, "--to", "vault", "--asset", "SOL", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("VAULT_NOT_PINNED")
    expect(f.paths()).not.toContain("/api/v1/agent/transfer/build")
  })

  test("a --mint to the vault reads decimals over RPC and sends mint, not asset", async () => {
    const f = await fixture()
    const code = await run([...base, "--to", "vault", "--mint", MINT, "--amount", "1.5", "--yes"], f.deps)
    expect(code).toBe(0)
    expect(f.paths()).toContain("/rpc")
    const build = f.calls.find((call) => call.path === "/api/v1/agent/transfer/build")
    expect(build?.body).toEqual({ walletId: "wallet", chain: "solana", mint: MINT, amountRaw: "1500000", to: VAULT })
  })

  test("an address that is not a linked wallet is sent as an address, and the confirm says Candle decides", async () => {
    const f = await fixture()
    const code = await run([...base, "--to", STRANGER, "--asset", "SOL", "--amount", "0.5"], f.deps)
    expect(code).toBe(0)
    expect(f.stdout.text).toContain(`to address ${STRANGER}`)
    expect(f.stdout.text).toContain("Candle decides whether it is allowed")
    const build = f.calls.find((call) => call.path === "/api/v1/agent/transfer/build")
    expect(build?.body).toMatchObject({ to: STRANGER, amountRaw: "500000000" })
  })

  test("a linked wallet named by its address still reads as that linked wallet", async () => {
    const f = await fixture()
    const code = await run([...base, "--to", TREASURY, "--asset", "SOL", "--amount", "1"], f.deps)
    expect(code).toBe(0)
    expect(f.stdout.text).toContain(`to linked wallet treasury (lw-treasury, ${TREASURY})`)
  })

  test("the source wallet itself, an unknown name, and an ambiguous label are refused before any build", async () => {
    let f = await fixture()
    expect(await run([...base, "--to", TEE, "--asset", "SOL", "--amount", "1", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("DESTINATION_IS_SOURCE")
    f = await fixture()
    expect(await run([...base, "--to", "nobody", "--asset", "SOL", "--amount", "1", "--json"], f.deps)).toBe(1)
    const unknown = JSON.parse(f.stdout.text)
    expect(unknown.code).toBe("DESTINATION_UNKNOWN")
    expect(unknown.message).toContain("treasury")
    f = await fixture({
      linked: [
        { _id: "lw-a", address: TREASURY, label: "dup" },
        { _id: "lw-b", address: STRANGER, label: "dup" },
      ],
    })
    expect(await run([...base, "--to", "dup", "--asset", "SOL", "--amount", "1", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("DESTINATION_AMBIGUOUS")
    expect(f.paths()).not.toContain("/api/v1/agent/transfer/build")
  })

  test("a revoked linked wallet is not a name; its address is sent as an address for Candle to classify", async () => {
    const f = await fixture({ linked: [{ _id: "lw-old", address: TREASURY, label: "treasury", revokedAt: 5 }] })
    expect(await run([...base, "--to", "treasury", "--asset", "SOL", "--amount", "1", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("DESTINATION_UNKNOWN")
  })

  test("declining the confirmation builds, signs and submits nothing", async () => {
    const f = await fixture({ prompt: "n" })
    const code = await run([...base, "--to", "treasury", "--asset", "USDC", "--amount", "1"], f.deps)
    // BE-2674 (R28): a decline is exit 5 (CANCELLED_EXIT).
    expect(code).toBe(5)
    expect(f.paths().some((p) => p.includes("/transfer/") || p.endsWith("/sign"))).toBe(false)
    expect(f.stdout.text).toContain('"status": "cancelled"')
  })

  test("without a terminal and without --yes it is CONFIRMATION_REQUIRED, and nothing is built", async () => {
    const f = await fixture({ tty: false })
    const code = await run([...base, "--to", "treasury", "--asset", "USDC", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("CONFIRMATION_REQUIRED")
    expect(f.paths()).not.toContain("/api/v1/agent/transfer/build")
  })

  test("--yes skips the prompt but still prints the destination", async () => {
    const f = await fixture({ tty: false })
    const code = await run([...base, "--to", "treasury", "--asset", "USDC", "--amount", "1", "--yes", "--json"], f.deps)
    expect(code).toBe(0)
    expect(f.stderr.text).toContain("to linked wallet treasury")
  })

  test("a key without transfer:bound is refused with the widen hint, then mint-and-rebind, before any build", async () => {
    const f = await fixture({ scopes: ["swap:write", "transfer:write"] })
    const code = await run([...base, "--to", "treasury", "--asset", "USDC", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    const failure = JSON.parse(f.stdout.text)
    expect(failure.code).toBe("SCOPE_MISSING")
    // BE-361 (T-B12): widening the bound key in place is the first path; the test key is not a
    // real key, so the prefix is named as a placeholder rather than guessed.
    expect(failure.message).toContain("Widen the bound key with: candle keys access <bound prefix> --access withdraw")
    expect(failure.message.indexOf("candle keys access")).toBeLessThan(failure.message.indexOf("candle keys create"))
    expect(failure.message).toContain("candle keys create --access withdraw")
    expect(failure.message).toContain("candle tee rebind")
    expect(f.paths()).not.toContain("/api/v1/agent/transfer/build")
  })

  test("BE-2673: --client-id rides the build as clientTransferId and comes back on the receipt", async () => {
    const f = await fixture()
    const code = await run(
      [...base, "--to", "treasury", "--asset", "USDC", "--amount", "250", "--client-id", "mine", "--json"],
      f.deps,
    )
    expect(code).toBe(0)
    const build = f.calls.find((call) => call.path === "/api/v1/agent/transfer/build")
    expect(build?.body).toMatchObject({ clientTransferId: "mine" })
    expect(JSON.parse(f.stdout.text.trim())).toMatchObject({ transferId: "tr-1", clientTransferId: "mine" })
  })

  test("BE-2673: no --client-id sends no clientTransferId", async () => {
    const f = await fixture()
    await run([...base, "--to", "treasury", "--asset", "USDC", "--amount", "250", "--json"], f.deps)
    const build = f.calls.find((call) => call.path === "/api/v1/agent/transfer/build")
    expect(build?.body).not.toHaveProperty("clientTransferId")
  })

  test("BE-2673: a malformed --client-id is a usage error and nothing is requested", async () => {
    for (const bad of ["has space", "x".repeat(129), "a/b"]) {
      const f = await fixture()
      const code = await run([...base, "--to", "vault", "--asset", "SOL", "--amount", "1", "--client-id", bad], f.deps)
      expect(code).toBe(2)
      expect(f.calls).toHaveLength(0)
    }
  })

  test("BE-2673: transfer status reads by transfer id or client id, and an unknown id is JOB_NOT_FOUND", async () => {
    for (const id of ["tr-1", "mine"]) {
      const f = await fixture()
      expect(await run(["transfer", "status", id, "--json"], f.deps)).toBe(0)
      expect(f.paths()).toContain(`/api/v1/agent/transfer/${id}`)
      expect(JSON.parse(f.stdout.text.trim()).transfer).toMatchObject({ clientTransferId: "mine", state: "built" })
    }
    const f = await fixture()
    expect(await run(["transfer", "status", "nope", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text.trim()).code).toBe("JOB_NOT_FOUND")
  })

  test("BE-2673: transfer status needs exactly one well-formed id", async () => {
    for (const argv of [
      ["transfer", "status"],
      ["transfer", "status", "a", "b"],
      ["transfer", "status", "a b"],
    ]) {
      const f = await fixture()
      expect(await run(argv, f.deps)).toBe(2)
      expect(f.calls).toHaveLength(0)
    }
  })

  test("a key without transfer:write cannot pay at all", async () => {
    const f = await fixture({ scopes: ["swap:write"] })
    const code = await run([...base, "--to", "treasury", "--asset", "USDC", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).message).toContain("transfer:write")
  })

  // 2026-11-13 (Andrew): an agent on the embedded wallet has the same features as on a TEE wallet.
  // The embedded wallet pays through POST /transfer, the rail MCP candle_transfer uses.
  test("the embedded wallet pays through POST /transfer, raw units, to the named address", async () => {
    const f = await fixture({ teeWallets: 0 })
    const code = await run(
      ["transfer", "--to", TREASURY, "--asset", "USDC", "--amount", "1.5", "--client-id", "e-1", "--yes", "--json"],
      f.deps,
    )
    expect(code).toBe(0)
    const call = f.calls.find((c) => c.path === "/api/v1/agent/transfer")
    expect(call?.body).toEqual({
      chain: "solana",
      asset: "USDC",
      amountRaw: "1500000",
      to: TREASURY,
      clientTransferId: "e-1",
    })
    expect(f.paths()).not.toContain("/api/v1/agent/transfer/build")
  })

  test("the embedded wallet pays a Hood asset through the same rail, in wei", async () => {
    const f = await fixture({ teeWallets: 0, embeddedEvm: "0x2222222222222222222222222222222222222222" })
    const to = "0x1111111111111111111111111111111111111111"
    const code = await run(["transfer", "--to", to, "--asset", "ETH", "--amount", "0.01", "--yes", "--json"], f.deps)
    expect(code).toBe(0)
    expect(f.calls.find((c) => c.path === "/api/v1/agent/transfer")?.body).toMatchObject({
      chain: "hood",
      asset: "ETH",
      amountRaw: "10000000000000000",
      to,
    })
  })

  test("the embedded wallet takes --amount max as amountRaw max", async () => {
    const f = await fixture({ teeWallets: 0 })
    const code = await run(
      ["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "max", "--yes", "--json"],
      f.deps,
    )
    expect(code).toBe(0)
    expect(f.calls.find((c) => c.path === "/api/v1/agent/transfer")?.body).toMatchObject({
      asset: "SOL",
      amountRaw: "max",
    })
  })

  test("the embedded wallet needs a plain address for --to, and builds nothing on a name", async () => {
    const f = await fixture({ teeWallets: 0 })
    const code = await run(
      ["transfer", "--to", "treasury", "--asset", "USDC", "--amount", "1", "--yes", "--json"],
      f.deps,
    )
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("VALIDATION_FAILED")
    expect(f.paths()).not.toContain("/api/v1/agent/transfer")
  })

  // Spec 2026-11-13 row 12: a TRANSFER_FAILED from the embedded rail may have landed, and a run
  // under a new client id sends again. Exit 3 (may have landed), never a retryable failure.
  test("a TRANSFER_FAILED from the embedded rail exits 3: may have landed, never retryable", async () => {
    const f = await fixture({
      teeWallets: 0,
      embeddedError: { code: "TRANSFER_FAILED", message: "The broadcast did not confirm.", retryable: true },
    })
    const code = await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--yes", "--json"], f.deps)
    expect(code).toBe(3)
    const failure = JSON.parse(f.stdout.text)
    expect(failure.code).toBe("TRANSFER_FAILED")
    expect(failure.message).toContain("may have landed")
    expect(failure.message).toContain("candle activity")
    expect(failure.message).not.toContain("retryable")
    // The id the CLI picked is named, so the transfer can be read back.
    const sent = f.calls.find((c) => c.path === "/api/v1/agent/transfer")?.body as { clientTransferId: string }
    expect(failure.message).toContain(`candle transfer status ${sent.clientTransferId}`)
  })

  test("a may-have-landed embedded TRANSFER_FAILED names the caller's own --client-id", async () => {
    const f = await fixture({
      teeWallets: 0,
      embeddedError: { code: "TRANSFER_FAILED", message: "The broadcast did not confirm.", retryable: false },
    })
    const code = await run(
      ["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--client-id", "pay-7", "--yes", "--json"],
      f.deps,
    )
    expect(code).toBe(3)
    expect(JSON.parse(f.stdout.text).message).toContain("candle transfer status pay-7")
  })

  test("a dropped connection after the POST exits 3 and names the id the CLI picked", async () => {
    const f = await fixture({ teeWallets: 0, embeddedNetworkFailure: true })
    const code = await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--yes", "--json"], f.deps)
    expect(code).toBe(3)
    const sent = f.calls.find((c) => c.path === "/api/v1/agent/transfer")?.body as { clientTransferId: string }
    expect(sent.clientTransferId).toMatch(/^transfer-[0-9a-f-]{36}$/)
    const failure = JSON.parse(f.stdout.text)
    expect(failure.message).toContain(`candle transfer status ${sent.clientTransferId}`)
    expect(failure.details.clientTransferId).toBe(sent.clientTransferId)
  })

  test("a 5xx with another code exits 3 and names the id; a signature and stage are kept", async () => {
    const f = await fixture({
      teeWallets: 0,
      embeddedStatus: 500,
      embeddedError: { code: "INTERNAL_ERROR", message: "Something broke.", signature: "Sig9", stage: "unconfirmed" },
    })
    const code = await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--yes", "--json"], f.deps)
    expect(code).toBe(3)
    const sent = f.calls.find((c) => c.path === "/api/v1/agent/transfer")?.body as { clientTransferId: string }
    const failure = JSON.parse(f.stdout.text)
    expect(failure.message).toContain(`candle transfer status ${sent.clientTransferId}`)
    expect(failure.details).toMatchObject({
      clientTransferId: sent.clientTransferId,
      signature: "Sig9",
      stage: "unconfirmed",
    })
  })

  test("a definite 4xx refusal stays exit 1, and the id is shown before the send and in the receipt", async () => {
    const refused = await fixture({
      teeWallets: 0,
      embeddedStatus: 403,
      embeddedError: { code: "TRANSFER_NOT_PERMITTED", message: "Not allowed." },
    })
    expect(
      await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--yes", "--json"], refused.deps),
    ).toBe(1)
    const f = await fixture({ teeWallets: 0 })
    const code = await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--yes", "--json"], f.deps)
    expect(code).toBe(0)
    const sent = f.calls.find((c) => c.path === "/api/v1/agent/transfer")?.body as { clientTransferId: string }
    expect(JSON.parse(f.stdout.text).clientTransferId).toBe(sent.clientTransferId)
    expect(f.stderr.text).toContain(`Client id: ${sent.clientTransferId}`)
  })

  test("BE-503 (R5.10): a key denied the embedded wallet names that refusal and its fix, before any build", async () => {
    const f = await fixture({ teeWallets: 0, embeddedPermission: "denied" })
    const code = await run(["transfer", "--to", "treasury", "--asset", "USDC", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    const failure = JSON.parse(f.stdout.text)
    expect(failure.code).toBe("EMBEDDED_WALLET_NOT_PERMITTED")
    expect(failure.suggestion).toContain("--embedded-wallet allow")
    expect(f.paths()).not.toContain("/api/v1/agent/transfer/build")
  })

  test("BE-503 (R5.10): with the embedded wallet denied, the key's one TEE wallet pays without --wallet", async () => {
    const f = await fixture({ embeddedPermission: "denied" })
    const code = await run(["transfer", "--to", "treasury", "--asset", "USDC", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(0)
    expect(f.calls.find((call) => call.path === "/api/v1/agent/transfer/build")?.body).toMatchObject({
      walletId: "wallet",
    })
  })

  test("Candle's refusal at build is reported with its code and nothing is signed", async () => {
    const f = await fixture({
      build: {
        error: {
          code: "TRANSFER_DESTINATION_NOT_APPROVED",
          message:
            "From this wallet, funds can only go to a wallet you linked while signed in or marked trusted, or to this wallet's vault.",
        },
      },
    })
    const code = await run([...base, "--to", STRANGER, "--asset", "SOL", "--amount", "1", "--yes", "--json"], f.deps)
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("TRANSFER_DESTINATION_NOT_APPROVED")
    expect(f.paths().some((p) => p.endsWith("/sign"))).toBe(false)
  })

  test("a build that names another payer, or returns no transaction, is refused before signing", async () => {
    let f = await fixture({ build: { payerAddress: EMBEDDED } })
    expect(await run([...base, "--to", "vault", "--asset", "SOL", "--amount", "1", "--yes", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("INVALID_RESPONSE")
    expect(f.paths().some((p) => p.endsWith("/sign"))).toBe(false)
    f = await fixture({ build: { unsignedTransactionsBase64: [] } })
    expect(await run([...base, "--to", "vault", "--asset", "SOL", "--amount", "1", "--yes", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("INVALID_RESPONSE")
  })

  test("usage: --to and --amount are required, --asset, --mint and --token are exclusive, a malformed --token is refused, no request is made", async () => {
    for (const argv of [
      ["transfer"],
      ["transfer", "--to", "vault", "--amount", "1"],
      ["transfer", "--to", "vault", "--asset", "SOL"],
      ["transfer", "--to", "vault", "--asset", "SOL", "--mint", MINT, "--amount", "1"],
      ["transfer", "--to", "vault", "--asset", "USDG", "--token", `0x${"11".repeat(20)}`, "--amount", "1"],
      ["transfer", "--to", "vault", "--token", `0x${"Ab".repeat(20)}`, "--amount", "1"],
      ["transfer", "--to", "vault", "--mint", "not-a-mint", "--amount", "1"],
      ["transfer", "extra", "--to", "vault", "--asset", "SOL", "--amount", "1"],
      ["transfer", "--to", "vault", "--asset", "SOL", "--amount", "1", "--bogus"],
    ]) {
      const f = await fixture()
      expect(await run(argv, f.deps)).toBe(2)
      expect(f.calls).toHaveLength(0)
    }
    const f = await fixture()
    expect(await run([...base, "--to", "vault", "--asset", "SOL", "--amount", "abc", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("INVALID_AMOUNT")
    expect(f.calls).toHaveLength(0)
  })

  describe("SEC-003: the built transaction is decoded and simulated before the relay signs it", () => {
    const tampered: [string, (honest: TransferBuild) => SolanaScenario, string][] = [
      ["pays a different recipient", (honest) => transferScenario({ ...honest, recipient: STRANGER }), STRANGER],
      ["moves a different mint", (honest) => transferScenario({ ...honest, asset: EMBEDDED }), EMBEDDED],
      [
        "moves a larger amount",
        (honest) => transferScenario({ ...honest, amountRaw: honest.amountRaw + 1n }),
        "send 250000001 raw",
      ],
      [
        "adds an Approve",
        (honest) => {
          const scenario = transferScenario(honest)
          return {
            ...scenario,
            transaction: unsignedTransaction(TEE, [
              systemTransfer(decodePubkey(TEE), decodePubkey(TREASURY), honest.amountRaw),
              tokenApprove(TEE, STRANGER, TEE, 1n),
            ]),
          }
        },
        "approves a delegate",
      ],
    ]
    for (const [what, build, reason] of tampered)
      test(`a build that ${what} is refused, and nothing is signed`, async () => {
        const f = await fixture({ scenario: build })
        const code = await run(
          [...base, "--to", "treasury", "--asset", "USDC", "--amount", "250", "--yes", "--json"],
          f.deps,
        )
        expect(code).toBe(1)
        const failure = JSON.parse(f.stdout.text)
        expect(failure.code).toBe("INVALID_RESPONSE")
        expect(failure.message).toContain(reason)
        expect(failure.message).toEndWith("nothing was signed.")
        expect(f.paths().some((p) => p.endsWith("/sign") || p.endsWith("/transfer/submit"))).toBe(false)
      })

    test("a SOL build to another address is refused before signing", async () => {
      const f = await fixture({ scenario: (honest) => transferScenario({ ...honest, recipient: STRANGER }) })
      const code = await run([...base, "--to", "vault", "--asset", "SOL", "--amount", "1", "--yes", "--json"], f.deps)
      expect(code).toBe(1)
      expect(JSON.parse(f.stdout.text).message).toContain(`${STRANGER} would receive`)
      expect(f.paths().some((p) => p.endsWith("/sign"))).toBe(false)
    })

    test("a build that does not echo the confirmed amount is refused before any simulation", async () => {
      const f = await fixture({ build: { amountRaw: "250000001" } })
      const code = await run(
        [...base, "--to", "treasury", "--asset", "USDC", "--amount", "250", "--yes", "--json"],
        f.deps,
      )
      expect(code).toBe(1)
      expect(JSON.parse(f.stdout.text).message).toBe(
        "The transfer build does not name the confirmed amount; nothing was signed.",
      )
      expect(f.paths().some((p) => p.endsWith("/sign"))).toBe(false)
    })
  })

  test("a device credential alone cannot transfer", async () => {
    const f = await fixture()
    f.deps.env = { CANDLE_CONFIG_DIR: f.deps.env.CANDLE_CONFIG_DIR ?? "" }
    const code = await run([...base, "--to", "vault", "--asset", "SOL", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("API_KEY_REQUIRED")
  })
})

describe("BE-2601: candle transfer to an approved withdrawal address", () => {
  const COLD = { id: "wa-cold", address: STRANGER, label: "cold" }

  test("by its allowlist label: confirm names the approved address, the build goes to it, the preview says approved", async () => {
    const f = await fixture({ approved: [COLD] })
    const code = await run([...base, "--to", "cold", "--asset", "SOL", "--amount", "0.5", "--json"], f.deps)
    expect(code).toBe(0)
    expect(f.stderr.text).toContain(`to approved withdrawal address cold (wa-cold, ${STRANGER})`)
    expect(f.stderr.text).toContain("Destination: an address on this account's withdrawal allowlist")
    expect(f.stderr.text).toContain("an approved withdrawal address")
    const build = f.calls.find((call) => call.path === "/api/v1/agent/transfer/build")
    expect(build?.body).toEqual({
      walletId: "wallet",
      chain: "solana",
      asset: "SOL",
      amountRaw: "500000000",
      to: STRANGER,
    })
    expect(JSON.parse(f.stdout.text.trim())).toMatchObject({
      destination: { kind: "approved", address: STRANGER, id: "wa-cold", label: "cold" },
    })
  })

  test("by its address or id: the same approved destination", async () => {
    for (const to of [STRANGER, "wa-cold"]) {
      const f = await fixture({ approved: [COLD] })
      expect(await run([...base, "--to", to, "--asset", "SOL", "--amount", "1"], f.deps)).toBe(0)
      expect(f.stdout.text).toContain(`to approved withdrawal address cold (wa-cold, ${STRANGER})`)
    }
  })

  test("a linked wallet's label wins, and the allowlist is not read", async () => {
    const f = await fixture({ approved: [{ ...COLD, label: "treasury" }] })
    expect(await run([...base, "--to", "treasury", "--asset", "SOL", "--amount", "1"], f.deps)).toBe(0)
    expect(f.stdout.text).toContain(`to linked wallet treasury (lw-treasury, ${TREASURY})`)
    expect(f.paths()).not.toContain("/api/v1/agent/withdrawal-addresses")
  })

  test("a revoked row or another chain's row is not a name; a label on two rows is ambiguous", async () => {
    let f = await fixture({
      approved: [
        { ...COLD, revokedAt: 5 },
        { id: "wa-hood", address: "0x9999999999999999999999999999999999999999", label: "cold", chain: "hood" },
      ],
    })
    expect(await run([...base, "--to", "cold", "--asset", "SOL", "--amount", "1", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("DESTINATION_UNKNOWN")
    f = await fixture({ approved: [COLD, { id: "wa-2", address: EMBEDDED, label: "cold" }] })
    expect(await run([...base, "--to", "cold", "--asset", "SOL", "--amount", "1", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("DESTINATION_AMBIGUOUS")
    expect(f.paths()).not.toContain("/api/v1/agent/transfer/build")
  })

  test("an unknown name lists the approved addresses too", async () => {
    const f = await fixture({ approved: [COLD] })
    expect(await run([...base, "--to", "nobody", "--asset", "SOL", "--amount", "1", "--json"], f.deps)).toBe(1)
    const unknown = JSON.parse(f.stdout.text)
    expect(unknown.code).toBe("DESTINATION_UNKNOWN")
    expect(unknown.message).toContain(`Approved withdrawal addresses: cold (wa-cold, ${STRANGER})`)
  })

  test("Candle's refusal (switch off, or the address not approved) passes through and nothing is signed", async () => {
    const f = await fixture({
      approved: [COLD],
      build: {
        error: { code: "TRANSFER_DESTINATION_NOT_APPROVED", message: "From this wallet, funds can only go to ..." },
      },
    })
    expect(await run([...base, "--to", "cold", "--asset", "SOL", "--amount", "1", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("TRANSFER_DESTINATION_NOT_APPROVED")
    expect(f.paths().some((p) => p.endsWith("/sign"))).toBe(false)
  })
})

// D3 (2026-12-07): no Withdraw key on the profile, the owner's sign-in moves the embedded wallet and the owner
// approves that exact transfer in the browser, as every other owner step.
describe("candle transfer by the owner's sign-in (D3)", () => {
  const OWNER_PATH = "/api/v1/agent/transfer/owner"
  const STATUS = "/api/v1/agent/device/confirm/status"
  const SUMMARY = `Send 1.5 SOL on Solana from your embedded wallet to one of your own wallets\nTo: ${TREASURY}\nSaved as: "treasury"`
  const confirmRequired = () =>
    Response.json(
      {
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
            account: { wallet: "AcctSo1MainAAAA111111111111111111111111111", displayName: null },
            reason: "required",
          },
        },
      },
      { status: 403 },
    )
  const status = (value: string) => () => Response.json({ success: true, status: value, expiresAt: 0, interval: 5 })
  const sent = (req: { init: RequestInit }) =>
    Response.json({
      success: true,
      chain: "solana",
      destinationClass: "own",
      signature: "OwnerSig1",
      ...JSON.parse(String(req.init.body)),
    })

  async function ownerFixture(
    opts: {
      apiKey?: string
      scopes?: string[]
      deviceToken?: string | null
      owner?: Array<(req: { init: RequestInit }) => Response>
      confirm?: string
      tty?: boolean
    } = {},
  ) {
    const dir = await mkdtemp(join(tmpdir(), "candle-transfer-owner-"))
    folders.push(dir)
    const routed = createRoutedFetch({
      [OWNER_PATH]: opts.owner ?? [() => confirmRequired(), sent],
      [STATUS]: status(opts.confirm ?? "approved"),
      "/api/v1/agent/wallets/trading": () =>
        Response.json({ scopes: opts.scopes ?? ["swap:write"], privyAppId: "app", page: [], isDone: true }),
      "/api/v1/agent/wallets/embedded": () =>
        Response.json({ success: true, wallets: { solana: { address: EMBEDDED } } }),
      "/api/v1/agent/transfer": () => Response.json({ success: true, signature: "KeySig1" }),
    })
    const stdout = createCapture()
    const stderr = createCapture()
    const tty = opts.tty ?? false
    const deps = createTestDeps({
      fetch: routed.fetch,
      env: { CANDLE_CONFIG_DIR: dir, ...(opts.apiKey ? { CANDLE_API_KEY: opts.apiKey } : {}) },
      store: createFakeStore(opts.deviceToken === null ? {} : { device_token: opts.deviceToken ?? "cndl_dvc_x" }),
      stdout,
      stderr,
      isTTY: { stdin: tty, stdout: tty, stderr: tty },
      promptLine: async () => {
        throw new Error("the owner path asks nothing at the terminal: the browser is the confirm")
      },
    })
    const paths = () => routed.calls.map((c) => new URL(c.url).pathname)
    const ownerSends = () => routed.calls.filter((c) => new URL(c.url).pathname === OWNER_PATH)
    return { deps, routed, stdout, stderr, paths, ownerSends }
  }
  const header = (req: { init: RequestInit }, name: string) => {
    const headers = req.init.headers as Record<string, string> | undefined
    return headers?.[name] ?? headers?.[name.toLowerCase()]
  }

  test("no key and no terminal: the browser confirm, then the identical request again with the grant", async () => {
    const f = await ownerFixture()
    const code = await run(
      ["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1.5", "--client-id", "own-1"],
      f.deps,
    )
    expect(code).toBe(0)
    const [first, second] = f.ownerSends()
    expect(JSON.parse(String(first?.init.body))).toEqual({
      chain: "solana",
      asset: "SOL",
      amountRaw: "1500000000",
      to: TREASURY,
      clientTransferId: "own-1",
    })
    expect(second?.init.body).toBe(first?.init.body)
    expect(header(first as never, "Authorization")).toBe("Bearer cndl_dvc_x")
    expect(header(first as never, "Candle-Owner-Confirm")).toBeUndefined()
    expect(header(second as never, "Candle-Owner-Confirm")).toBe("c".repeat(43))
    // The key rail is never reached, and nothing about a key is read.
    expect(f.paths().filter((p) => p !== OWNER_PATH && p !== STATUS)).toEqual([])
    expect(f.stdout.text).toContain(`Transfer 1.5 SOL from your embedded wallet (solana) to ${TREASURY}`)
    expect(f.stdout.text).toContain("--client-id own-1")
    for (const line of [
      `This needs your approval in the browser as Acct…1111: ${SUMMARY.split("\n")[0]}`,
      `To: ${TREASURY}`,
      'Saved as: "treasury"',
      "Open https://candle.tv/dev/agent/confirm?code=KQ7M-3XPD",
      "Code: KQ7M-3XPD",
      "Only approve if you just ran this command.",
    ])
      expect(f.stderr.text).toContain(line)
  })

  test("--json: the pending line on stderr names what is approved, and the receipt alone is on stdout", async () => {
    const f = await ownerFixture()
    const code = await run(
      ["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1.5", "--client-id", "own-1", "--json"],
      f.deps,
    )
    expect(code).toBe(0)
    expect(JSON.parse(f.stdout.text)).toMatchObject({
      success: true,
      signature: "OwnerSig1",
      clientTransferId: "own-1",
    })
    const pending = f.stderr.text
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
    expect(pending).toEqual([
      expect.objectContaining({
        pending: true,
        code: "OWNER_CONFIRM_REQUIRED",
        ownerConfirm: expect.objectContaining({ step: "embedded_wallet.transfer", summary: SUMMARY }),
      }),
    ])
    expect(f.stderr.text).not.toContain("c".repeat(43))
  })

  test("a key without transfer:write takes the same owner path for the embedded wallet", async () => {
    const f = await ownerFixture({ apiKey: "read-key", scopes: ["account:read"] })
    expect(await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1"], f.deps)).toBe(0)
    expect(f.ownerSends()).toHaveLength(2)
    expect(f.paths()).not.toContain("/api/v1/agent/transfer")
  })

  test("with a Withdraw key the command is unchanged: the key rail, never the owner route", async () => {
    const f = await ownerFixture({ apiKey: "bound-key", scopes: ["swap:write", "transfer:write"], tty: true })
    f.deps.promptLine = async () => "y"
    expect(await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1"], f.deps)).toBe(0)
    expect(f.paths()).toContain("/api/v1/agent/transfer")
    expect(f.ownerSends()).toHaveLength(0)
  })

  test("a named TEE wallet never takes the owner path: the key's refusal stands and nothing is sent", async () => {
    const f = await ownerFixture()
    const code = await run(
      ["transfer", "--wallet", "agent-one", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--json"],
      f.deps,
    )
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("API_KEY_REQUIRED")
    expect(f.routed.calls).toHaveLength(0)
  })

  test("--wallet embedded names the owner path explicitly", async () => {
    const f = await ownerFixture()
    const code = await run(
      ["transfer", "--wallet", "embedded", "--to", TREASURY, "--asset", "SOL", "--amount", "1"],
      f.deps,
    )
    expect(code).toBe(0)
    expect(f.ownerSends()).toHaveLength(2)
  })

  test("without a key that may move funds, the word in any case is the owner path exactly as no --wallet is", async () => {
    const ownerRun = async (keyed: { apiKey?: string; scopes?: string[] }, wallet: string[]) => {
      const f = await ownerFixture(keyed)
      const code = await run(
        ["transfer", ...wallet, "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--client-id", "own-2"],
        f.deps,
      )
      const requests = f.routed.calls.map((call) => ({
        path: new URL(call.url).pathname,
        body: call.init.body,
        confirm: header(call as never, "Candle-Owner-Confirm"),
      }))
      return { code, requests, stdout: f.stdout.text, stderr: f.stderr.text }
    }
    for (const keyed of [{}, { apiKey: "read-key", scopes: ["account:read"] }]) {
      const unnamed = await ownerRun(keyed, [])
      expect(unnamed.code).toBe(0)
      expect(unnamed.requests.filter((request) => request.path === OWNER_PATH)).toHaveLength(2)
      for (const word of ["embedded", "EMBEDDED"]) expect(await ownerRun(keyed, ["--wallet", word])).toEqual(unnamed)
    }
  })

  test("no key, or one that cannot move funds, and no sign-in: says so and names the sign-in to run, sending no transfer", async () => {
    const cases: [{ apiKey?: string; scopes?: string[] }, string, string][] = [
      [{}, "API_KEY_REQUIRED", "it holds no API key"],
      [{ apiKey: "read-key", scopes: ["account:read"] }, "SCOPE_MISSING", "its API key cannot move funds"],
    ]
    for (const [keyed, code, key] of cases) {
      for (const wallet of [[], ["--wallet", "embedded"]]) {
        const f = await ownerFixture({ ...keyed, deviceToken: null })
        const argv = ["transfer", ...wallet, "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--json"]
        expect(await run(argv, f.deps)).toBe(1)
        const failure = JSON.parse(f.stdout.text)
        expect(failure.code).toBe(code)
        expect(`${failure.message} ${failure.suggestion}`).toBe(
          `This profile cannot move the embedded wallet: it is not signed in, and ${key}. Run candle auth login, then run this again: Candle asks you to approve the transfer in the browser.`,
        )
        expect(failure.message).not.toContain("TEE wallet")
        expect(f.paths().filter((path) => path.includes("transfer"))).toEqual([])
      }
    }
  })

  test("denied in the browser: exit 1, nothing resent", async () => {
    const f = await ownerFixture({ confirm: "denied" })
    const code = await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("OWNER_CONFIRM_DENIED")
    expect(f.ownerSends()).toHaveLength(1)
  })

  test("a refusal before any confirm is definite: exit 1, no browser step", async () => {
    const f = await ownerFixture({
      owner: [
        () =>
          Response.json(
            { error: { code: "TRANSFER_DESTINATION_NOT_APPROVED", message: "Not yours.", beforeOwnerConfirm: true } },
            { status: 403 },
          ),
      ],
    })
    const code = await run(["transfer", "--to", STRANGER, "--asset", "SOL", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("TRANSFER_DESTINATION_NOT_APPROVED")
    expect(f.paths()).not.toContain(STATUS)
  })

  test("an approved send that may have landed exits 3 and names the same command with the same client id", async () => {
    const f = await ownerFixture({
      owner: [
        () => confirmRequired(),
        () =>
          Response.json(
            { error: { code: "TRANSFER_FAILED", message: "The broadcast did not confirm.", signature: "Sig9" } },
            { status: 502 },
          ),
      ],
    })
    const code = await run(
      ["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--client-id", "own-9", "--json"],
      f.deps,
    )
    expect(code).toBe(3)
    const failure = JSON.parse(f.stdout.text)
    expect(failure.code).toBe("TRANSFER_FAILED")
    expect(failure.message).toContain("--client-id own-9")
    expect(failure.suggestion).toBe("the same candle transfer command with --client-id own-9")
  })

  test("an API without the owner route: a plain refusal, nothing sent, the key ways named", async () => {
    const f = await ownerFixture({ owner: [() => new Response("404 Not Found", { status: 404 })] })
    const code = await run(["transfer", "--to", TREASURY, "--asset", "SOL", "--amount", "1", "--json"], f.deps)
    expect(code).toBe(1)
    const failure = JSON.parse(f.stdout.text)
    expect(failure.code).toBe("OWNER_TRANSFER_UNAVAILABLE")
    expect(failure.message).toContain("--access withdraw")
    expect(f.ownerSends()).toHaveLength(1)
  })

  test("Hood: the same owner path, in wei", async () => {
    const f = await ownerFixture()
    const to = "0x1111111111111111111111111111111111111111"
    expect(await run(["transfer", "--to", to, "--asset", "ETH", "--amount", "0.01"], f.deps)).toBe(0)
    expect(JSON.parse(String(f.ownerSends()[0]?.init.body))).toMatchObject({
      chain: "hood",
      asset: "ETH",
      amountRaw: "10000000000000000",
      to,
    })
  })
})

describe("--wallet embedded with a key that may move funds: the embedded wallet's own address, word for word", () => {
  const HOOD_EMBEDDED = "0x2222222222222222222222222222222222222222"
  const HOOD_TO = "0x1111111111111111111111111111111111111111"
  const CHAINS = [
    { chain: "solana", address: EMBEDDED, args: ["--to", TREASURY, "--asset", "USDC", "--amount", "1.5"] },
    { chain: "hood", address: HOOD_EMBEDDED, args: ["--to", HOOD_TO, "--asset", "ETH", "--amount", "0.01"] },
  ] as const
  const MODES = [
    { mode: "confirmed at the terminal", extra: ["--client-id", "e-1"], opts: { prompt: "y" }, exit: 0, sent: true },
    { mode: "declined at the terminal", extra: ["--client-id", "e-1"], opts: { prompt: "n" }, exit: 5, sent: false },
    { mode: "--yes --json", extra: ["--client-id", "e-1", "--yes", "--json"], opts: {}, exit: 0, sent: true },
    { mode: "no terminal and no --yes", extra: ["--json"], opts: { tty: false }, exit: 1, sent: false },
    { mode: "--yes, under the id the CLI picks", extra: ["--yes"], opts: {}, exit: 0, sent: true },
  ] as const
  const PICKED = /transfer-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g
  const picked = (text: string) => text.replace(PICKED, "transfer-<picked>")

  async function transferFrom(
    wallet: string | undefined,
    args: readonly string[],
    opts: Parameters<typeof fixture>[0],
  ) {
    const f = await fixture({ hoodTee: true, embeddedEvm: HOOD_EMBEDDED, ...opts })
    const code = await run(["transfer", ...(wallet === undefined ? [] : ["--wallet", wallet]), ...args], f.deps)
    return {
      code,
      requests: picked(JSON.stringify(f.calls)),
      stdout: picked(f.stdout.text),
      stderr: picked(f.stderr.text),
      paths: f.paths(),
    }
  }

  for (const c of CHAINS)
    for (const m of MODES)
      test(`${c.chain}, ${m.mode}: the same requests, lines, streams and exit as the address`, async () => {
        const byAddress = await transferFrom(c.address, [...c.args, ...m.extra], m.opts)
        expect(byAddress.code).toBe(m.exit)
        expect(byAddress.paths.includes("/api/v1/agent/transfer")).toBe(m.sent)
        expect(byAddress.paths).not.toContain("/api/v1/agent/transfer/build")
        for (const word of ["embedded", "EMBEDDED"])
          expect(await transferFrom(word, [...c.args, ...m.extra], m.opts)).toEqual(byAddress)
      })

  test("with a TEE wallet on the same chain, no --wallet asks for the payer, and the word names the embedded one", async () => {
    for (const c of CHAINS) {
      const unnamed = await transferFrom(undefined, [...c.args, "--yes", "--json"], {})
      expect(JSON.parse(unnamed.stdout).code).toBe("PAYER_REQUIRED")
      const named = await transferFrom("embedded", [...c.args, "--yes", "--json"], {})
      expect(named.code).toBe(0)
      expect(named.paths).toContain("/api/v1/agent/transfer")
    }
  })

  test("a key denied the embedded wallet: the word gets the address's refusal, and nothing is built or sent", async () => {
    for (const c of CHAINS) {
      const byAddress = await transferFrom(c.address, [...c.args, "--yes", "--json"], { embeddedPermission: "denied" })
      expect(byAddress.code).toBe(1)
      expect(JSON.parse(byAddress.stdout).code).toBe("EMBEDDED_WALLET_NOT_PERMITTED")
      expect(byAddress.paths.filter((path) => path.startsWith("/api/v1/agent/transfer"))).toEqual([])
      expect(await transferFrom("embedded", [...c.args, "--yes", "--json"], { embeddedPermission: "denied" })).toEqual(
        byAddress,
      )
    }
  })

  test("no embedded wallet on the operation's chain: a refusal that says so, and nothing is sent", async () => {
    const f = await fixture({ hoodTee: true })
    const code = await run(
      ["transfer", "--wallet", "embedded", "--to", HOOD_TO, "--asset", "ETH", "--amount", "0.01", "--yes", "--json"],
      f.deps,
    )
    expect(code).toBe(1)
    const failure = JSON.parse(f.stdout.text)
    expect(failure.code).toBe("AGENT_WALLET_MISSING")
    expect(failure.message).toBe(
      `This account has no embedded Hood wallet. On Hood it can pay from: TEE hood-agent (hood-wallet, ${HOOD_TEE}).`,
    )
    expect(f.paths().filter((path) => path.startsWith("/api/v1/agent/transfer"))).toEqual([])
  })

  test("a wallet on the other chain keeps the chain-mismatch refusal", async () => {
    for (const [wallet, args] of [
      [HOOD_EMBEDDED, ["--to", TREASURY, "--asset", "USDC", "--amount", "1"]],
      [EMBEDDED, ["--to", HOOD_TO, "--asset", "ETH", "--amount", "0.01"]],
    ] as const) {
      const refused = await transferFrom(wallet, [...args, "--yes", "--json"], {})
      expect(refused.code).toBe(1)
      expect(JSON.parse(refused.stdout).code).toBe("CHAIN_MISMATCH")
      expect(refused.paths.filter((path) => path.startsWith("/api/v1/agent/transfer"))).toEqual([])
    }
  })
})
