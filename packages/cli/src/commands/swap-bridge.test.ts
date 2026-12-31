/**
 * Ember Phase 4c rollout C (BE-560, spec 2026-09-29-ember-phase-4c-relay-bridging-design.md, R1,
 * R4, T5): `candle swap` across chains, end to end against a fake API, a fake relay that really
 * signs Hood legs, and a fake Solana RPC that serves the deposit's lookup table.
 *
 * What is pinned: a base pair on each chain builds a bridge and anything else stays
 * CHAIN_MISMATCH; the destination is this key's own TEE wallet (one is used, two need --to, --to is
 * sent as toWalletId, and a recipient the key does not list is refused); a Candle fee refuses; each
 * Hood leg and the Solana deposit are checked before the relay signs; the deposit prints and the
 * command returns while Relay fills, or follows it with --wait; and `swap status` renders the bridge.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AddressLookupTableAccount,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js"
import { agentWalletSwapNext } from "../../../mcp/src/agent-wallets"
import { BUILD_SUBMIT_RECEIPT_NEXT, operationNotFoundNext, swapJobUnreadNext } from "../../../mcp/src/tools"
import {
  bytesToHex,
  evmAddressFromSecret,
  HOOD_USDG_ADDRESS,
  hexToBigInt,
  hexToBytes,
  signTransaction,
} from "../evm-lite"
import {
  RELAY_HOOD_DEPOSIT_ERC20_SELECTOR,
  RELAY_HOOD_DEPOSIT_NATIVE_SELECTOR,
  RELAY_HOOD_DEPOSITORY,
  RELAY_SOLANA_DEPOSITORY_PROGRAM,
} from "../relay-constants"
import { runRetired as run } from "../retired-commands.test-support"
import { pemToStoredSigner } from "../secret-store"
import { createCapture, createFakeStore, createTestDeps } from "../test-support"
import type { SequencedLeg } from "../trading"
import { callThroughCandleMcp, candleMcpClient } from "./mcp-agent-wallets.test-support"

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const teeSecret = hexToBytes(`0x${"11".repeat(32)}`)
const hoodTee = evmAddressFromSecret(teeSecret)
const hoodTee2 = evmAddressFromSecret(hexToBytes(`0x${"44".repeat(32)}`))
const solanaKey = Keypair.generate()
const solanaTee = solanaKey.publicKey.toBase58()
const EVM_RPC = "https://hood.test/rpc"
const SOLANA_RPC = "http://localhost/rpc"
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N"
const REQUEST_ID = "ab".repeat(32)
const STATUS_URL = "https://api.relay.link/intents/status?requestId=0xr1"
const table = Keypair.generate().publicKey
const tableAddresses = [Keypair.generate().publicKey, Keypair.generate().publicKey]

const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

const pad = (hex: string) => hex.replace(/^0x/, "").toLowerCase().padStart(64, "0")
const uint = (value: bigint | string) => BigInt(value).toString(16).padStart(64, "0")

function leg(nonce: number, to: string, data: string, value = "0"): SequencedLeg {
  return {
    chainId: 4663,
    nonce,
    gas: "90000",
    maxFeePerGas: "2000000000",
    maxPriorityFeePerGas: "1000000",
    to,
    data,
    value,
  }
}
const approveLeg = (amount: string) =>
  leg(7, HOOD_USDG_ADDRESS, `0x095ea7b3${pad(RELAY_HOOD_DEPOSITORY)}${uint(amount)}`)
const usdgDepositLeg = (amount: string, depositor = hoodTee) =>
  leg(
    8,
    RELAY_HOOD_DEPOSITORY,
    `${RELAY_HOOD_DEPOSIT_ERC20_SELECTOR}${pad(depositor)}${pad(HOOD_USDG_ADDRESS)}${uint(amount)}${REQUEST_ID}`,
  )
const ethDepositLeg = (amount: string, depositor = hoodTee) =>
  leg(7, RELAY_HOOD_DEPOSITORY, `${RELAY_HOOD_DEPOSIT_NATIVE_SELECTOR}${pad(depositor)}${REQUEST_ID}`, amount)

function lookupTableData(addresses: PublicKey[]): string {
  const data = new Uint8Array(56 + 32 * addresses.length)
  const view = new DataView(data.buffer)
  view.setUint32(0, 1, true)
  view.setBigUint64(4, 0xffffffffffffffffn, true)
  for (const [i, address] of addresses.entries()) data.set(address.toBytes(), 56 + 32 * i)
  return Buffer.from(data).toString("base64")
}

/** The deposit's writable accounts before and after its simulation: 1 SOL and the fee leave the wallet. */
function solanaAccounts(after: boolean): Record<string, Record<string, unknown>> {
  const system = (lamports: number) => ({ owner: "11111111111111111111111111111111", lamports, data: ["", "base64"] })
  return {
    [solanaTee]: system(after ? 5_000_000_000 - 1_000_000_000 - 5_000 : 5_000_000_000),
    [(tableAddresses[0] as PublicKey).toBase58()]: system(after ? 1_001_000_000 : 1_000_000),
    [(tableAddresses[1] as PublicKey).toBase58()]: system(1_000_000),
  }
}

function solanaDeposit(extra: TransactionInstruction[] = []): string {
  const deposit = new TransactionInstruction({
    programId: new PublicKey(RELAY_SOLANA_DEPOSITORY_PROGRAM),
    keys: [
      { pubkey: solanaKey.publicKey, isSigner: true, isWritable: true },
      ...tableAddresses.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
    ],
    data: Buffer.from([9]),
  })
  const message = new TransactionMessage({
    payerKey: solanaKey.publicKey,
    recentBlockhash: BLOCKHASH,
    instructions: [...extra, deposit],
  }).compileToV0Message([
    new AddressLookupTableAccount({
      key: table,
      state: {
        deactivationSlot: 2n ** 64n - 1n,
        lastExtendedSlot: 0,
        lastExtendedSlotStartIndex: 0,
        addresses: tableAddresses,
      },
    }),
  ])
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64")
}

type Row = "sol" | "hood" | "hood2"

interface Options {
  rows?: Row[]
  /** The Hood legs the build and each submit hand out, in order. */
  legs?: Array<{ kind: "approval" | "bridgeDeposit"; leg: SequencedLeg }>
  /** The Solana deposit the build returns. */
  transaction?: string
  recipient?: string
  fee?: { bps: number; feeRaw: string }
  prompt?: string
  /** What successive job reads answer after the build; the last one repeats. */
  jobs?: Array<Record<string, unknown>>
  embedded?: { solana?: string; evm?: string }
  /** The job reads answer from the start, as for an operation built earlier. */
  built?: boolean
  /** Every job read after the build answers 503, as a transient API failure. */
  jobsDown?: boolean
  /** The one-shot candle_swap's row under any clientSwapId; absent, that ledger answers 404. */
  oneShot?: Record<string, unknown>
  /** The submit never answers, so whether the deposit went out is not known. */
  submitHangs?: boolean
}

async function fixture(opts: Options = {}) {
  const dir = await mkdtemp(join(tmpdir(), "candle-bridge-"))
  folders.push(dir)
  const calls: { path: string; body: Record<string, unknown> | undefined; url: string }[] = []
  const planned = opts.legs ?? []
  const landed: Array<{ kind: string; hash: string }> = []
  let index = 0
  const builtIds = new Set(opts.built ? ["b-1"] : [])
  let jobReads = 0
  const sequenced = (i: number) => ({
    mode: "sequenced",
    operationId: "op-b",
    legKind: planned[i]?.kind,
    plannedLegCount: planned.length,
    nextLeg: planned[i]?.leg,
    landedLegs: [...landed],
    expiresAt: 10_000,
  })
  const rowsFor: Record<Row, Record<string, unknown>> = {
    sol: { id: "sol-tee", address: solanaTee, label: "sol", chain: "solana" },
    hood: { id: "hood-tee", address: hoodTee, label: "hood", chain: "evm" },
    hood2: { id: "hood-tee-2", address: hoodTee2, label: "hood2", chain: "evm" },
  }
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const path = new URL(url).pathname
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, body, url })
    const ok = (value: unknown) => Response.json(value)
    if (url.startsWith(EVM_RPC)) return ok({ jsonrpc: "2.0", id: body.id, result: "0xde0b6b3a7640000" })
    if (url.startsWith(SOLANA_RPC)) {
      if (body.method === "getMultipleAccounts")
        return ok({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            value: (body.params[0] as string[]).map((address) =>
              address === table.toBase58()
                ? {
                    owner: "AddressLookupTab1e1111111111111111111111111",
                    lamports: 1,
                    data: [lookupTableData(tableAddresses), "base64"],
                  }
                : (solanaAccounts(false)[address] ?? null),
            ),
          },
        })
      // SEC-003: the deposit's simulation, 1 SOL from the wallet into Relay's account.
      if (body.method === "simulateTransaction")
        return ok({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            value: {
              err: null,
              logs: [],
              accounts: (body.params[1].accounts.addresses as string[]).map(
                (address) => solanaAccounts(true)[address] ?? null,
              ),
            },
          },
        })
      if (body.method === "getBalance") return ok({ jsonrpc: "2.0", id: body.id, result: { value: 4_000_000_000 } })
      throw new Error(`unexpected Solana RPC ${body.method}`)
    }
    if (path.includes("/jobs/")) {
      const clientTradeId = decodeURIComponent(path.split("/").at(-1) ?? "")
      if (!opts.built && !builtIds.has(clientTradeId))
        return Response.json({ error: { code: "JOB_NOT_FOUND", message: "not found" } }, { status: 404 })
      if (opts.jobsDown)
        return Response.json(
          { error: { code: "SERVICE_UNAVAILABLE", message: "try again", retryable: true } },
          { status: 503 },
        )
      const jobs = opts.jobs ?? [{ status: "built" }]
      const job = jobs[Math.min(jobReads, jobs.length - 1)]
      jobReads += 1
      return ok({ success: true, job: { clientTradeId, kind: "swap", ...job } })
    }
    if (path.startsWith("/api/v1/agent/swap/by-client-id/"))
      return opts.oneShot
        ? ok({ success: true, job: opts.oneShot })
        : Response.json(
            {
              success: false,
              error: { code: "JOB_NOT_FOUND", message: "No swap with this clientSwapId for this account" },
            },
            { status: 404 },
          )
    if (path === "/api/v1/agent/wallets/trading")
      return ok({
        scopes: ["swap:write"],
        privyAppId: "app",
        page: (opts.rows ?? ["sol", "hood"]).map((row) => ({
          ...rowsFor[row],
          active: true,
          allowLaunch: false,
          privyWalletId: `privy-${row}`,
        })),
        isDone: true,
      })
    if (path === "/api/v1/agent/wallets/embedded")
      return ok({
        success: true,
        wallets: {
          solana: opts.embedded?.solana ? { address: opts.embedded.solana } : null,
          evm: opts.embedded?.evm ? { address: opts.embedded.evm } : null,
        },
      })
    if (path === "/api/v1/agent/keys/self/limits") return ok({ success: true, keyLimits: null })
    if (path === "/api/v1/agent/swap/build") {
      builtIds.add(String(body.clientTradeId))
      const hood = body.from === "ETH" || body.from === "USDG"
      const destination = hood ? solanaTee : body.toWalletId === "hood-tee-2" ? hoodTee2 : hoodTee
      return ok({
        success: true,
        payload: {
          status: "built",
          swapId: "swap-b",
          clientTradeId: body.clientTradeId,
          venue: "relay",
          from: body.from,
          to: body.to,
          amountRaw: body.amountRaw,
          fee: opts.fee ?? { bps: 0, feeRaw: "0" },
          expectedOutRaw: hood ? "180000000" : "16000000000000000",
          outDecimals: hood ? 9 : 18,
          statusChecks: [STATUS_URL],
          recipient: opts.recipient ?? destination,
          ...(hood
            ? { chain: "hood", walletAddress: hoodTee, ...sequenced(0) }
            : {
                minOutRaw: null,
                transactionsBase64: [opts.transaction ?? solanaDeposit()],
                venueCostUsd: 0.12,
                venueTimeEstimateSec: 20,
                expiresAt: 10_000,
              }),
        },
      })
    }
    if (path.endsWith("/sign")) {
      if (body.body.method === "signTransaction")
        return ok({ success: true, signedTransaction: body.body.params.transaction, encoding: "base64" })
      const wire = body.body.params.transaction
      const signed = signTransaction(
        {
          chainId: BigInt(wire.chain_id),
          nonce: BigInt(wire.nonce),
          maxPriorityFeePerGas: hexToBigInt(wire.max_priority_fee_per_gas),
          maxFeePerGas: hexToBigInt(wire.max_fee_per_gas),
          gas: hexToBigInt(wire.gas_limit),
          to: wire.to,
          value: hexToBigInt(wire.value),
          data: hexToBytes(wire.data),
        },
        teeSecret,
      )
      return ok({ success: true, signedTransaction: bytesToHex(signed.raw), encoding: "rlp" })
    }
    if (path === "/api/v1/agent/swap/submit") {
      if (opts.submitHangs) throw new TypeError("socket hang up")
      if (body.signedTransactionsBase64)
        return ok({
          success: true,
          payload: {
            hashes: ["SolDeposit1"],
            statusChecks: [STATUS_URL],
            recipient: hoodTee,
            settlement: { state: "pending", legs: [{ chain: "solana", hash: "SolDeposit1", status: "confirmed" }] },
          },
        })
      const hash = `0x${String(index + 1).repeat(64)}`
      landed.push({ kind: planned[index]?.kind as string, hash })
      index += 1
      if (index < planned.length)
        return ok({ success: true, payload: { status: "built", swapId: "swap-b", ...sequenced(index) } })
      return ok({
        success: true,
        payload: {
          status: "confirmed",
          swapId: "swap-b",
          chain: "hood",
          hashes: landed.map((l) => l.hash),
          landedLegs: landed,
        },
      })
    }
    if (path === "/api/v1/agent/hood-tee/operations/op-b/cancel")
      return ok({ success: true, ok: true, status: "cancelled", operationId: "op-b", retiredClaims: 0 })
    throw new Error(`Unexpected ${url}`)
  }) as typeof fetch
  const stdout = createCapture()
  const stderr = createCapture()
  const deps = createTestDeps({
    fetch: fetcher,
    env: {
      CANDLE_CONFIG_DIR: dir,
      CANDLE_API_KEY: "bound-key",
      CANDLE_EVM_RPC_URL: EVM_RPC,
      CANDLE_SOLANA_RPC_URL: SOLANA_RPC,
    },
    store: createFakeStore({
      "wallet_signer_hood-tee": pemToStoredSigner(pem),
      "wallet_signer_sol-tee": pemToStoredSigner(pem),
    }),
    stdout,
    stderr,
    promptLine: async () => opts.prompt ?? "y",
  })
  return { deps, calls, stdout, stderr, fetcher }
}

const lastJson = (text: string): Record<string, unknown> => JSON.parse(text.trimEnd().split("\n").at(-1) ?? "")
const apiPaths = (calls: Array<{ url: string; path: string }>) =>
  calls.filter((call) => !call.url.startsWith(EVM_RPC) && !call.url.startsWith(SOLANA_RPC)).map((call) => call.path)
const bridgeArgs = (from: string, to: string, amount: string, extra: string[] = []) => [
  "swap",
  from,
  to,
  "--amount",
  amount,
  "--client-trade-id",
  "b-1",
  "--yes",
  "--json",
  ...extra,
]

describe("R1: which pairs bridge", () => {
  test("CNDL against ETH is still CHAIN_MISMATCH before any request", async () => {
    const f = await fixture()
    expect(await run(["swap", "CNDL", "ETH", "--amount", "1", "--yes", "--json"], f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("CHAIN_MISMATCH")
    expect(f.calls).toEqual([])
  })

  test("--to on a same-chain swap is a usage error before any request", async () => {
    const f = await fixture()
    expect(await run(["swap", "SOL", "USDC", "--amount", "1", "--to", "hood", "--yes", "--json"], f.deps)).toBe(2)
    expect(f.calls).toEqual([])
    expect(lastJson(f.stdout.text).message).toContain("candle bridge status --operation <id>")
  })

  test("Solana same-chain --wait names the status command before any request", async () => {
    const f = await fixture()
    expect(await run(["swap", "SOL", "USDC", "--amount", "1", "--wait", "--yes", "--json"], f.deps)).toBe(2)
    expect(lastJson(f.stdout.text)).toMatchObject({ code: "USAGE" })
    expect(lastJson(f.stdout.text).message).toContain("candle bridge status --operation <id>")
    expect(f.calls).toEqual([])
  })

  test("a 0x --wallet on a Solana-origin bridge is CHAIN_MISMATCH before any request", async () => {
    const f = await fixture()
    expect(await run(bridgeArgs("SOL", "ETH", "1", ["--wallet", hoodTee]), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("CHAIN_MISMATCH")
    expect(f.calls).toEqual([])
  })

  test("the embedded wallet does not bridge: CHAIN_MISMATCH before any build", async () => {
    const embedded = Keypair.generate().publicKey.toBase58()
    const f = await fixture({ rows: ["hood"], embedded: { solana: embedded } })
    expect(await run(bridgeArgs("SOL", "ETH", "1"), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("CHAIN_MISMATCH")
    expect(apiPaths(f.calls)).not.toContain("/api/v1/agent/swap/build")
  })
})

describe("4c-ED-1: the destination is this key's own TEE wallet", () => {
  test("no TEE wallet on the other chain refuses BRIDGE_DESTINATION_MISSING before any build", async () => {
    const f = await fixture({ rows: ["sol"] })
    expect(await run(bridgeArgs("SOL", "ETH", "1"), f.deps)).toBe(1)
    const out = lastJson(f.stdout.text)
    expect(out.code).toBe("BRIDGE_DESTINATION_MISSING")
    expect(String(out.message)).toContain("vault promote")
    expect(apiPaths(f.calls)).not.toContain("/api/v1/agent/swap/build")
  })

  test("two need --to; --to is sent as toWalletId; an unknown --to refuses before any build", async () => {
    const two = await fixture({ rows: ["sol", "hood", "hood2"] })
    expect(await run(bridgeArgs("SOL", "ETH", "1"), two.deps)).toBe(1)
    expect(lastJson(two.stdout.text).code).toBe("BRIDGE_DESTINATION_MISSING")
    expect(String(lastJson(two.stdout.text).message)).toContain("--to")

    const named = await fixture({ rows: ["sol", "hood", "hood2"] })
    expect(await run(bridgeArgs("SOL", "ETH", "1", ["--to", "hood2"]), named.deps)).toBe(0)
    expect(named.calls.find((call) => call.path === "/api/v1/agent/swap/build")?.body?.toWalletId).toBe("hood-tee-2")

    const unknown = await fixture({ rows: ["sol", "hood"] })
    expect(await run(bridgeArgs("SOL", "ETH", "1", ["--to", "sol"]), unknown.deps)).toBe(1)
    expect(lastJson(unknown.stdout.text).code).toBe("BRIDGE_DESTINATION_MISSING")
    expect(apiPaths(unknown.calls)).not.toContain("/api/v1/agent/swap/build")
  })

  test("a refusal before any build under this run's own id names no operation and no status to read", async () => {
    const foreign = "0x9999999999999999999999999999999999999999"
    for (const json of [true, false]) {
      const f = await fixture({ rows: ["sol", "hood"] })
      const args = ["bridge", "SOL", "ETH", "--amount", "1", "--yes", "--to", foreign, ...(json ? ["--json"] : [])]
      expect(await run(args, f.deps)).toBe(1)
      if (json) expect(lastJson(f.stdout.text).code).toBe("BRIDGE_DESTINATION_MISSING")
      const out = json ? String(lastJson(f.stdout.text).message) : `${f.stdout.text}${f.stderr.text}`
      expect(out).toContain("is not a Hood TEE wallet on this key")
      expect(out).toContain("Nothing was built.")
      expect(out).not.toContain("swap status")
      expect(out).not.toContain("Operation swap-")
      expect(apiPaths(f.calls)).not.toContain("/api/v1/agent/swap/build")
    }
  })

  test("the same refusal under a caller's own id still names it: an earlier run may have used it", async () => {
    const f = await fixture({ rows: ["sol", "hood"] })
    expect(
      await run(bridgeArgs("SOL", "ETH", "1", ["--to", "0x9999999999999999999999999999999999999999"]), f.deps),
    ).toBe(1)
    expect(String(lastJson(f.stdout.text).message)).toContain(
      "Operation b-1; read it with candle_get_operation with clientId b-1 and kind swap, or candle bridge status b-1 before another attempt.",
    )
  })

  test("a failure once the deposit may be out keeps the operation and the status to read first", async () => {
    const f = await fixture({ submitHangs: true })
    expect(await run(["bridge", "SOL", "ETH", "--amount", "1", "--yes", "--json"], f.deps)).not.toBe(0)
    expect(apiPaths(f.calls).filter((path) => path.endsWith("/sign"))).toHaveLength(1)
    const message = String(lastJson(f.stdout.text).message)
    const id =
      /Operation (swap-[0-9a-f-]+); read it with candle_get_operation with clientId \S+ and kind swap, or candle bridge status (swap-[0-9a-f-]+) before another attempt\./.exec(
        message,
      )
    expect(id?.[1]).toBeDefined()
    expect(id?.[2]).toBe(id?.[1])
    expect(f.calls.find((call) => call.path === "/api/v1/agent/swap/build")?.body?.clientTradeId).toBe(id?.[1])
  })

  test("a recipient the key does not list is refused before anything is signed", async () => {
    const f = await fixture({ recipient: "0x9999999999999999999999999999999999999999" })
    expect(await run(bridgeArgs("SOL", "ETH", "1"), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("INVALID_RESPONSE")
    expect(apiPaths(f.calls).some((path) => path.endsWith("/sign"))).toBe(false)
  })

  test("a Candle fee on a bridge quote is refused before anything is signed (4c-AD-4)", async () => {
    const f = await fixture({ fee: { bps: 100, feeRaw: "10000000" } })
    expect(await run(bridgeArgs("SOL", "ETH", "1"), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("INVALID_RESPONSE")
    expect(apiPaths(f.calls).some((path) => path.endsWith("/sign"))).toBe(false)
  })
})

describe("Solana origin (4c-ED-6)", () => {
  test("R14: an unconfirmed Solana-origin bridge stays built/not_broadcast and does not block the next call", async () => {
    const f = await fixture({ prompt: "n" })
    const noConfirmation = bridgeArgs("SOL", "ETH", "1").filter((arg) => arg !== "--yes")
    expect(await run(noConfirmation, f.deps)).toBe(5)
    const declined = lastJson(f.stdout.text)
    expect(declined).toMatchObject({ status: "cancelled" })
    expect(declined.operationId).toBeUndefined()
    expect(f.calls.some((call) => call.path.endsWith("/sign") || call.path.endsWith("/submit"))).toBe(false)
    expect(await run(["swap", "status", "b-1", "--json"], f.deps)).toBe(0)
    expect(lastJson(f.stdout.text).bridgeStatus).toMatchObject({ phase: "not_broadcast" })
    expect(
      await run(
        bridgeArgs("SOL", "ETH", "1").map((arg) => (arg === "b-1" ? "b-2" : arg)),
        f.deps,
      ),
    ).toBe(0)
    expect(apiPaths(f.calls).some((path) => path.endsWith("/preview") || path.endsWith("/cancel"))).toBe(false)
    expect(f.calls.filter((call) => call.path === "/api/v1/agent/swap/build")).toHaveLength(2)
  })

  test("SOL to ETH: checked, relay-signed, submitted; the deposit prints and the command returns", async () => {
    const f = await fixture()
    expect(await run(bridgeArgs("SOL", "ETH", "1"), f.deps)).toBe(0)
    const build = f.calls.find((call) => call.path === "/api/v1/agent/swap/build")?.body
    expect(build).toMatchObject({
      clientTradeId: "b-1",
      from: "SOL",
      to: "ETH",
      amountRaw: "1000000000",
      payer: { type: "linked", linkedWalletId: "sol-tee" },
    })
    expect(build?.toWalletId).toBeUndefined()
    const submit = f.calls.find((call) => call.path === "/api/v1/agent/swap/submit")?.body
    expect(submit).toMatchObject({ clientTradeId: "b-1", swapId: "swap-b" })
    const out = lastJson(f.stdout.text)
    expect(out.bridge).toMatchObject({ from: "SOL", to: "ETH", destination: hoodTee, depositHash: "SolDeposit1" })
    expect(out.quote).toMatchObject({ venue: "relay", candleFee: "none" })
    expect(String((out.quote as Record<string, unknown>).destination)).toContain(hoodTee)
    expect(f.stderr.text).toContain("Candle fee: none")
    expect(f.stderr.text).toContain("Relay fees: about $0.12")
    expect(f.stderr.text).toContain("Deposit SolDeposit1: filling.")
    expect(f.stderr.text).toContain("candle bridge status b-1")
    // No job read after the submit without --wait.
    expect(apiPaths(f.calls).filter((path) => path.includes("/jobs/"))).toHaveLength(1)
  })

  test("SEC-003: a deposit that simulates to more than the confirmed amount refuses before the relay signs", async () => {
    // The fixture's deposit moves 1 SOL; the operator confirmed half of that.
    const f = await fixture()
    expect(await run(bridgeArgs("SOL", "ETH", "0.5"), f.deps)).toBe(1)
    const out = lastJson(f.stdout.text)
    expect(out.code).toBe("RELAY_STEP_REFUSED")
    expect(String(out.message)).toContain("more than the 500000000 confirmed")
    expect(apiPaths(f.calls).some((path) => path.endsWith("/sign"))).toBe(false)
  })

  test("a Compute Budget instruction in the deposit refuses RELAY_STEP_REFUSED before the relay signs", async () => {
    const f = await fixture({
      transaction: solanaDeposit([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5 })]),
    })
    expect(await run(bridgeArgs("SOL", "ETH", "1"), f.deps)).toBe(1)
    const out = lastJson(f.stdout.text)
    expect(out.code).toBe("RELAY_STEP_REFUSED")
    expect(String(out.message)).toContain("Compute Budget")
    expect(apiPaths(f.calls).some((path) => path.endsWith("/sign"))).toBe(false)
  })

  test("--wait follows the job until it fills, and says what arrived", async () => {
    const f = await fixture({
      jobs: [
        { status: "built" },
        {
          status: "submitted",
          signature: "SolDeposit1",
          settlement: { state: "pending", legs: [{ chain: "solana", hash: "SolDeposit1", status: "confirmed" }] },
          bridge: { state: "open", blockingUntil: 7_200_000 },
        },
        {
          status: "submitted",
          signature: "SolDeposit1",
          settlement: {
            state: "settled",
            legs: [{ chain: "solana", hash: "SolDeposit1", status: "confirmed" }],
            settledOutRaw: "15900000000000000",
          },
        },
      ],
    })
    expect(await run(bridgeArgs("SOL", "ETH", "1", ["--wait"]), f.deps)).toBe(0)
    const out = lastJson(f.stdout.text)
    expect(out.bridgeStatus).toMatchObject({ phase: "filled", settledOutRaw: "15900000000000000" })
    expect(out.waited).toEqual({ final: true })
    expect(f.stderr.text).toContain(`Filled: received 0.015900000000000000 ETH at ${hoodTee}.`)
    expect(f.stderr.text).toContain(`Relay status: ${STATUS_URL}`)
  })

  test("--wait gives up after ten minutes and says how to re-check", async () => {
    const f = await fixture({
      jobs: [
        { status: "built" },
        {
          status: "submitted",
          settlement: { state: "pending", legs: [{ chain: "solana", hash: "SolDeposit1", status: "confirmed" }] },
          bridge: { state: "open", blockingUntil: 7_200_000 },
        },
      ],
    })
    expect(await run(bridgeArgs("SOL", "ETH", "1", ["--wait"]), f.deps)).toBe(0)
    const out = lastJson(f.stdout.text)
    expect(out.bridgeStatus).toMatchObject({ phase: "filling", open: "open" })
    expect(out.waited).toEqual({ final: false })
    expect(f.stderr.text).toContain("Still not final after ten minutes")
    // Ten minutes at ten seconds a read, plus the reads before and after the loop.
    expect(apiPaths(f.calls).filter((path) => path.includes("/jobs/")).length).toBeGreaterThanOrEqual(60)
  })
})

describe("Hood origin (4c-ED-6, 4c-ED-7)", () => {
  test("USDG to USDC: the exact approve, then the deposit, each checked and relay-signed", async () => {
    const f = await fixture({
      legs: [
        { kind: "approval", leg: approveLeg("20000000") },
        { kind: "bridgeDeposit", leg: usdgDepositLeg("20000000") },
      ],
    })
    expect(await run(bridgeArgs("USDG", "USDC", "20"), f.deps)).toBe(0)
    expect(f.calls.filter((call) => call.path.endsWith("/sign"))).toHaveLength(2)
    const out = lastJson(f.stdout.text)
    expect(out.bridge).toMatchObject({
      from: "USDG",
      to: "USDC",
      destination: solanaTee,
      depositHash: `0x${"2".repeat(64)}`,
    })
    expect(out.landedLegs).toEqual([
      { kind: "approval", hash: `0x${"1".repeat(64)}` },
      { kind: "bridgeDeposit", hash: `0x${"2".repeat(64)}` },
    ])
    expect(out.signature).toBe(`0x${"2".repeat(64)}`)
    expect(out.signatures).toEqual([`0x${"2".repeat(64)}`, `0x${"1".repeat(64)}`])
    expect(f.stderr.text).toContain("Legs, signed one at a time: approve, bridge deposit")
  })

  test("ETH to SOL: a deposit whose depositor is not this wallet is refused before the relay signs", async () => {
    const f = await fixture({ legs: [{ kind: "bridgeDeposit", leg: ethDepositLeg("10000000000000000", hoodTee2) }] })
    expect(await run(bridgeArgs("ETH", "SOL", "0.01"), f.deps)).toBe(1)
    const out = lastJson(f.stdout.text)
    expect(out.code).toBe("RELAY_STEP_REFUSED")
    expect(String(out.message)).toContain("depositor")
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })

  test("a later deposit leg for another amount is refused after the approve landed; it is never signed", async () => {
    const f = await fixture({
      legs: [
        { kind: "approval", leg: approveLeg("20000000") },
        { kind: "bridgeDeposit", leg: usdgDepositLeg("20000001") },
      ],
    })
    expect(await run(bridgeArgs("USDG", "USDC", "20"), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("INVALID_RESPONSE")
    expect(f.calls.filter((call) => call.path.endsWith("/sign"))).toHaveLength(1)
  })

  test("USDG whose allowance already covers the amount is the deposit alone, and it bridges (4c-ED-5)", async () => {
    const f = await fixture({ legs: [{ kind: "bridgeDeposit", leg: usdgDepositLeg("20000000") }] })
    expect(await run(bridgeArgs("USDG", "USDC", "20"), f.deps)).toBe(0)
    expect(f.calls.filter((call) => call.path.endsWith("/sign"))).toHaveLength(1)
    const out = lastJson(f.stdout.text)
    expect(out.landedLegs).toEqual([{ kind: "bridgeDeposit", hash: `0x${"1".repeat(64)}` }])
    expect(f.stderr.text).toContain("Legs, signed one at a time: bridge deposit")
  })

  test("an approve on a native ETH bridge is refused before anything is signed", async () => {
    const f = await fixture({
      legs: [
        { kind: "approval", leg: approveLeg("10000000000000000") },
        { kind: "bridgeDeposit", leg: ethDepositLeg("10000000000000000") },
      ],
    })
    expect(await run(bridgeArgs("ETH", "SOL", "0.01"), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("RELAY_STEP_REFUSED")
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })

  test("declining the quote signs nothing and says the wallet is held", async () => {
    const f = await fixture({ legs: [{ kind: "bridgeDeposit", leg: ethDepositLeg("10000000000000000") }], prompt: "n" })
    expect(await run(["swap", "ETH", "SOL", "--amount", "0.01", "--client-trade-id", "b-1", "--json"], f.deps)).toBe(5)
    expect(lastJson(f.stdout.text)).toMatchObject({ status: "cancelled", operationId: "op-b" })
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })
})

describe("--wait never turns a sent bridge into a failure", () => {
  test("a job read that fails after the deposit was submitted prints the receipt, not an error", async () => {
    const f = await fixture({ jobsDown: true })
    expect(await run(bridgeArgs("SOL", "ETH", "1", ["--wait"]), f.deps)).toBe(0)
    const out = lastJson(f.stdout.text)
    expect(out.bridge).toMatchObject({ depositHash: "SolDeposit1" })
    expect(out.waited).toMatchObject({ final: false })
    expect(String((out.waited as Record<string, unknown>).error)).toContain("try again")
    expect(f.stderr.text).toContain("The deposit was sent; do not send it again")
    expect(f.calls.filter((call) => call.path === "/api/v1/agent/swap/submit")).toHaveLength(1)
  })

  test("status --wait on a bridge that was never broadcast returns at once", async () => {
    const f = await fixture({ legs: [{ kind: "bridgeDeposit", leg: ethDepositLeg("10000000000000000") }], prompt: "n" })
    expect(await run(["swap", "ETH", "SOL", "--amount", "0.01", "--client-trade-id", "b-1", "--json"], f.deps)).toBe(5)
    const before = f.calls.filter((call) => call.path.includes("/jobs/")).length
    expect(await run(["swap", "status", "b-1", "--wait", "--json"], f.deps)).toBe(0)
    const out = lastJson(f.stdout.text)
    expect(out.bridgeStatus).toMatchObject({ phase: "not_broadcast" })
    expect(out.waited).toEqual({ final: true })
    expect(f.calls.filter((call) => call.path.includes("/jobs/")).length - before).toBe(1)
  })
})

describe("swap status renders a bridge (4c-ED-9)", () => {
  test("open, then the two-hour warning, in words and in bridgeStatus", async () => {
    const f = await fixture({
      jobs: [
        {
          status: "submitted",
          settlement: { state: "pending", legs: [{ chain: "solana", hash: "SolDeposit1", status: "confirmed" }] },
          bridge: { state: "uncertain" },
        },
      ],
    })
    expect(await run(bridgeArgs("SOL", "ETH", "1"), f.deps)).toBe(0)
    f.stderr.text = ""
    expect(await run(["swap", "status", "b-1", "--json"], f.deps)).toBe(0)
    expect(lastJson(f.stdout.text).bridgeStatus).toMatchObject({ phase: "filling", open: "uncertain" })
    expect(f.stderr.text).toContain("Deposit landed; Relay is filling.")
    expect(f.stderr.text).toContain("no result after two hours")
  })

  test("a swap this machine did not record as a bridge, with no open bridge, prints as before", async () => {
    const f = await fixture({ built: true, jobs: [{ status: "submitted", signature: "S1" }] })
    expect(await run(["swap", "status", "same-1", "--kind", "swap", "--json"], f.deps)).toBe(0)
    const out = lastJson(f.stdout.text)
    expect(out.job).toMatchObject({ status: "submitted" })
    expect(out.bridgeStatus).toBeUndefined()
    expect(f.stderr.text).toBe("")
  })
})

describe("2.3: a bridge from an agent wallet through candle mcp", () => {
  /** A relay signature is random per signing, so only its presence is compared. */
  const sent = (calls: Awaited<ReturnType<typeof fixture>>["calls"]) =>
    calls.map(({ body, ...call }) =>
      body && "authorizationSignature" in body
        ? { ...call, body: { ...body, authorizationSignature: typeof body.authorizationSignature } }
        : { ...call, body },
    )

  test("SOL to ETH into a named destination sends what candle swap sends", async () => {
    const byCli = await fixture({ rows: ["sol", "hood", "hood2"] })
    const byMcp = await fixture({ rows: ["sol", "hood", "hood2"] })
    const cli = bridgeArgs("SOL", "ETH", "1", ["--wallet", "sol", "--to", "hood2", "--slippage-bps", "50"])
    expect(await run(cli, byCli.deps)).toBe(0)
    const answer = await callThroughCandleMcp(byMcp.deps, "candle_swap", {
      from: "SOL",
      to: "ETH",
      amount: "1",
      wallet: "sol",
      toWallet: "hood2",
      clientSwapId: "b-1",
      maxSlippageBps: 50,
    })
    expect(answer.isError).toBe(false)
    expect(answer.body).toEqual({
      ...lastJson(byCli.stdout.text),
      clientSwapId: "b-1",
      next: agentWalletSwapNext("b-1"),
    })
    expect(sent(byMcp.calls)).toEqual(sent(byCli.calls))
    expect(byMcp.calls.find((call) => call.path === "/api/v1/agent/swap/build")?.body?.toWalletId).toBe("hood-tee-2")
  })

  test("3b: percent sizes the bridge from the paying wallet's balance, as candle swap --percent does", async () => {
    const byCli = await fixture({ rows: ["sol", "hood", "hood2"] })
    const byMcp = await fixture({ rows: ["sol", "hood", "hood2"] })
    const cli = bridgeArgs("SOL", "ETH", "1", ["--wallet", "sol", "--to", "hood2", "--slippage-bps", "50"])
    cli.splice(cli.indexOf("--amount"), 2, "--percent", "25")
    expect(await run(cli, byCli.deps)).toBe(0)
    const answer = await callThroughCandleMcp(byMcp.deps, "candle_swap", {
      from: "SOL",
      to: "ETH",
      percent: 25,
      wallet: "sol",
      toWallet: "hood2",
      clientSwapId: "b-1",
      maxSlippageBps: 50,
    })
    expect(answer.isError).toBe(false)
    expect(answer.body).toEqual({
      ...lastJson(byCli.stdout.text),
      clientSwapId: "b-1",
      next: agentWalletSwapNext("b-1"),
    })
    expect(sent(byMcp.calls)).toEqual(sent(byCli.calls))
    // A quarter of the wallet's 4 SOL.
    expect(byMcp.calls.find((call) => call.path === "/api/v1/agent/swap/build")?.body?.amountRaw).toBe("1000000000")
  })
})

describe("1.1: how an agent-wallet bridge ended, read through candle mcp", () => {
  const bridge = { from: "SOL", to: "ETH", amount: "1", wallet: "sol", clientSwapId: "b-1", maxSlippageBps: 50 }
  const settled = {
    status: "submitted",
    settlement: {
      state: "settled",
      settledOutRaw: "16000000000000000",
      legs: [{ chain: "solana", hash: "SolDeposit1", status: "confirmed" }],
    },
  }

  /** The MCP server's own reads go to the same fake API as the CLI's. */
  async function throughCandleMcp<T>(f: Awaited<ReturnType<typeof fixture>>, work: () => Promise<T>): Promise<T> {
    const previous = globalThis.fetch
    globalThis.fetch = f.fetcher
    try {
      return await work()
    } finally {
      globalThis.fetch = previous
    }
  }
  const call = (f: Awaited<ReturnType<typeof fixture>>, name: string, args: Record<string, unknown>) =>
    throughCandleMcp(f, () => callThroughCandleMcp(f.deps, name, args))
  const pathsAfter = (f: Awaited<ReturnType<typeof fixture>>, from: number) => apiPaths(f.calls.slice(from))

  test("both read tools find an agent-wallet bridge on the build/submit rail, with its fill", async () => {
    const f = await fixture({ jobs: [settled] })
    const sent = await call(f, "candle_swap", bridge)
    expect(sent.isError).toBe(false)
    expect(sent.body.next).toBe(agentWalletSwapNext("b-1"))

    const before = f.calls.length
    const operation = await call(f, "candle_get_operation", { clientId: "b-1", kind: "swap" })
    expect(operation.isError).toBe(false)
    expect(operation.body).toMatchObject({
      rail: "build_submit",
      clientSwapId: "b-1",
      clientTradeId: "b-1",
      job: { status: "submitted", settlement: { state: "settled" } },
      bridgeStatus: { phase: "filled", settledOutRaw: "16000000000000000" },
    })
    expect(pathsAfter(f, before)).toEqual(["/api/v1/agent/swap/by-client-id/b-1", "/api/v1/agent/swap/jobs/b-1"])

    const middle = f.calls.length
    const receipt = await call(f, "candle_get_swap_receipt", { clientSwapId: "b-1" })
    expect(receipt.isError).toBe(false)
    expect(receipt.body).toMatchObject({
      rail: "build_submit",
      bridgeStatus: { phase: "filled" },
      next: BUILD_SUBMIT_RECEIPT_NEXT,
    })
    expect(pathsAfter(f, middle)).toEqual(["/api/v1/agent/swap/by-client-id/b-1", "/api/v1/agent/swap/jobs/b-1"])
  })

  test("a one-shot swap's id is read from candle_swap's ledger first, and nothing else is read", async () => {
    const f = await fixture({ oneShot: { clientSwapId: "one-1", outcome: "in_flight", hashes: [] } })
    const operation = await call(f, "candle_get_operation", { clientId: "one-1", kind: "swap" })
    expect(operation).toEqual({
      isError: false,
      body: {
        success: true,
        job: { clientSwapId: "one-1", outcome: "in_flight", hashes: [] },
        rail: "one_shot",
      },
    })
    const receipt = await call(f, "candle_get_swap_receipt", { clientSwapId: "one-1" })
    expect(receipt.body).toMatchObject({
      clientSwapId: "one-1",
      outcome: "in_flight",
      receipt: "no_hash",
      rail: "one_shot",
    })
    expect(apiPaths(f.calls)).toEqual([
      "/api/v1/agent/swap/by-client-id/one-1",
      "/api/v1/agent/swap/by-client-id/one-1",
    ])
  })

  test("the resend advice comes only when both ledgers answered not found", async () => {
    const neither = await fixture()
    for (const [name, args] of [
      ["candle_get_operation", { clientId: "never-1", kind: "swap" }],
      ["candle_get_swap_receipt", { clientSwapId: "never-1" }],
    ] as const) {
      const answer = await call(neither, name, args)
      expect(answer.isError).toBe(true)
      expect(answer.body).toMatchObject({
        outcome: "unknown",
        railsRead: ["one_shot", "build_submit"],
        error: { code: "JOB_NOT_FOUND" },
        next: operationNotFoundNext("never-1", "swap"),
      })
    }
    expect(apiPaths(neither.calls)).toEqual([
      "/api/v1/agent/swap/by-client-id/never-1",
      "/api/v1/agent/swap/jobs/never-1",
      "/api/v1/agent/swap/by-client-id/never-1",
      "/api/v1/agent/swap/jobs/never-1",
    ])

    const unread = await fixture({ built: true, jobsDown: true })
    for (const [name, args] of [
      ["candle_get_operation", { clientId: "b-1", kind: "swap" }],
      ["candle_get_swap_receipt", { clientSwapId: "b-1" }],
    ] as const) {
      const answer = await call(unread, name, args)
      expect(answer.isError).toBe(true)
      expect(answer.body).toMatchObject({ outcome: "unknown", railsRead: ["one_shot"], next: swapJobUnreadNext("b-1") })
      expect((answer.body.jobRead as Record<string, unknown>).code).toBeString()
      expect(JSON.stringify(answer.body)).not.toContain("send the SAME request again")
    }
  })

  test("one id, one send: candle_swap again under the same id returns the stored job and sends nothing", async () => {
    const f = await fixture({ jobs: [settled] })
    expect((await call(f, "candle_swap", bridge)).isError).toBe(false)
    const sentOnce = apiPaths(f.calls).filter((path) => !path.includes("/jobs/") && !path.includes("/by-client-id/"))
    expect(sentOnce.filter((path) => path === "/api/v1/agent/swap/build")).toHaveLength(1)
    expect(sentOnce.filter((path) => path === "/api/v1/agent/swap/submit")).toHaveLength(1)

    const before = f.calls.length
    const again = await call(f, "candle_swap", bridge)
    expect(again.isError).toBe(false)
    expect(again.body).toMatchObject({
      clientSwapId: "b-1",
      clientTradeId: "b-1",
      kind: "swap",
      job: { status: "submitted" },
    })
    expect(pathsAfter(f, before)).toEqual(["/api/v1/agent/swap/jobs/b-1"])
    expect(f.calls.slice(before).every((sent) => sent.body === undefined)).toBe(true)
  })
})

describe("3b: a Hood bridge through candle mcp that its client cancels", () => {
  test("cancelled after the build: nothing is signed, and the hold is released", async () => {
    const f = await fixture({ legs: [{ kind: "bridgeDeposit", leg: ethDepositLeg("10000000000000000") }] })
    const cancel = new AbortController()
    const inner = f.deps.fetch
    f.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await inner(input, init)
      if (!cancel.signal.aborted && new URL(String(input)).pathname === "/api/v1/agent/swap/build") {
        cancel.abort()
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return response
    }) as typeof fetch
    const mcp = await candleMcpClient(f.deps)
    const outcomes = mcp.outcomes()
    try {
      const bridge = { from: "ETH", to: "SOL", amount: "0.01", wallet: "hood", clientSwapId: "b-1" }
      await expect(mcp.call("candle_swap", bridge, cancel.signal)).rejects.toThrow()
      const outcome = await outcomes[0]
      expect(outcome?.exitCode).toBe(5)
      expect(lastJson(outcome?.output ?? "")).toMatchObject({
        ok: false,
        code: "CANCELLED",
        clientSwapId: "b-1",
        details: { operationId: "op-b", walletHeld: false, released: true },
      })
    } finally {
      await mcp.close()
    }
    expect(f.calls.some((call) => call.path.endsWith("/sign") || call.path.endsWith("/submit"))).toBe(false)
    expect(apiPaths(f.calls).filter((path) => path.endsWith("/cancel"))).toEqual([
      "/api/v1/agent/hood-tee/operations/op-b/cancel",
    ])
  })
})

describe("surface roles Phase 4: candle bridge is candle swap's bridge, by its own word", () => {
  /** A relay authorization is a fresh P-256 signature each time; that it is there is what compares. */
  const sent = (calls: Awaited<ReturnType<typeof fixture>>["calls"]) =>
    calls.map(({ body, ...call }) =>
      body && "authorizationSignature" in body
        ? { ...call, body: { ...body, authorizationSignature: typeof body.authorizationSignature } }
        : { ...call, body },
    )
  const asBridge = (args: string[]) => ["bridge", ...args.slice(1)]
  const usdgLegs = {
    legs: [
      { kind: "approval" as const, leg: approveLeg("20000000") },
      { kind: "bridgeDeposit" as const, leg: usdgDepositLeg("20000000") },
    ],
  }
  const foreign = "0x9999999999999999999999999999999999999999"
  const cases: [string, Options, string[]][] = [
    ["SOL to ETH", {}, bridgeArgs("SOL", "ETH", "1")],
    ["USDG to USDC, approve then deposit", usdgLegs, bridgeArgs("USDG", "USDC", "20")],
    ["lower-case assets", {}, bridgeArgs("sol", "eth", "1")],
    [
      "into a named destination",
      { rows: ["sol", "hood", "hood2"] },
      bridgeArgs("SOL", "ETH", "1", ["--wallet", "sol", "--to", "hood2"]),
    ],
    ["declined at the prompt", { prompt: "n" }, bridgeArgs("SOL", "ETH", "1").filter((arg) => arg !== "--yes")],
    ["no wallet of this key on the other chain", { rows: ["sol"] }, bridgeArgs("SOL", "ETH", "1")],
    [
      "--to naming this key's wallet on the same chain",
      { rows: ["sol", "hood"] },
      bridgeArgs("SOL", "ETH", "1", ["--to", "sol"]),
    ],
    [
      "--to naming an address this key does not hold",
      { rows: ["sol", "hood"] },
      bridgeArgs("SOL", "ETH", "1", ["--to", foreign]),
    ],
    ["a recipient in the build that the key does not list", { recipient: foreign }, bridgeArgs("SOL", "ETH", "1")],
    ["an id already built", { built: true }, bridgeArgs("SOL", "ETH", "1")],
  ]
  for (const [label, opts, args] of cases)
    test(`${label}: the same requests, output and exit code as the swap command candle mcp runs`, async () => {
      const bySwap = await fixture(opts)
      const byBridge = await fixture(opts)
      const swapCode = await run(args, bySwap.deps)
      expect(await run(asBridge(args), byBridge.deps)).toBe(swapCode)
      expect(sent(byBridge.calls)).toEqual(sent(bySwap.calls))
      expect(byBridge.stdout.text).toBe(bySwap.stdout.text)
      expect(bySwap.stderr.text).toBe(byBridge.stderr.text)
    })

  test("a destination this key does not hold is refused before anything is built or signed", async () => {
    for (const [rows, extra] of [
      [["sol"], []],
      [
        ["sol", "hood"],
        ["--to", foreign],
      ],
      [
        ["sol", "hood"],
        ["--to", "sol"],
      ],
      [["sol", "hood", "hood2"], []],
    ] as [Row[], string[]][]) {
      const f = await fixture({ rows })
      expect(await run(asBridge(bridgeArgs("SOL", "ETH", "1", extra)), f.deps)).toBe(1)
      expect(lastJson(f.stdout.text).code).toBe("BRIDGE_DESTINATION_MISSING")
      expect(apiPaths(f.calls).filter((path) => path.endsWith("/build") || path.endsWith("/sign"))).toEqual([])
    }
  })

  test("any other asset, or two on one chain, is refused before any request", async () => {
    for (const [from, to] of [
      ["CNDL", "ETH"],
      ["SOL", "USDC"],
      ["ETH", "USDG"],
      ["So11111111111111111111111111111111111111112", "ETH"],
      ["SOL", "0x1111111111111111111111111111111111111111"],
      ["BONK", "USDG"],
    ]) {
      const f = await fixture()
      expect(await run(asBridge(bridgeArgs(from as string, to as string, "1")), f.deps)).toBe(1)
      const out = lastJson(f.stdout.text)
      expect(out.code).toBe("BRIDGE_ASSET_UNSUPPORTED")
      expect(String(out.message)).toEndWith("Nothing was built.")
      expect(f.calls).toEqual([])
    }
  })

  test("a form candle bridge does not take answers its own usage, before any request", async () => {
    for (const args of [
      ["bridge", "SOL", "ETH", "--yes", "--json"],
      ["bridge", "SOL", "ETH", "--amount", "1", "--percent", "5", "--json"],
      ["bridge", "SOL", "--amount", "1", "--json"],
      ["bridge", "SOL", "ETH", "--amount", "1", "--hide", "--json"],
      ["bridge", "SOL", "ETH", "--amount", "1", "--wait-sent", "--json"],
      ["bridge", "SOL", "ETH", "--amount", "1", "--client-trade-id", "no spaces", "--json"],
    ]) {
      const f = await fixture()
      expect(await run(args, f.deps)).toBe(2)
      expect(String(lastJson(f.stdout.text).message)).toStartWith("Usage: candle bridge <from> <to>")
      expect(f.calls).toEqual([])
    }
  })

  test("candle bridge status reads what candle swap status reads, by the same id", async () => {
    const bySwap = await fixture({ built: true })
    const byBridge = await fixture({ built: true })
    const swapCode = await run(["swap", "status", "b-1", "--kind", "swap", "--json"], bySwap.deps)
    expect(await run(["bridge", "status", "b-1", "--json"], byBridge.deps)).toBe(swapCode)
    expect(byBridge.calls).toEqual(bySwap.calls)
    expect(byBridge.stdout.text).toBe(bySwap.stdout.text)
    expect(byBridge.stderr.text).toBe(bySwap.stderr.text)
  })
})
