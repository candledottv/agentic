/**
 * Ember Phase 4b-1 CLI trading (BE-392, spec `2026-09-24-ember-phase-4b-hood-tee-wallets-design.md`).
 *
 * H7: chain selection. The wallet decides; without `--wallet` the assets decide; every mismatch is
 * `CHAIN_MISMATCH` before anything is built (and, when the assets or a 0x `--wallet` already
 * disagree, before any request at all).
 *
 * H8: the leg loop, only on `mode: "sequenced"`: each leg relay-signed with `eth_signTransaction`
 * in the authorization, posted as `{ operationId, signedTransaction }`, the next leg taken from the
 * server's answer; a failed leg exits 1 with the legs that landed; an uncertain leg exits 3 with
 * its hash; `swap status` reads without resending.
 *
 * The fake relay really signs: it builds the type-2 transaction from the relay body's wire fields
 * and signs it with a throwaway secret, so the CLI's own check that the signature covers exactly
 * the leg Candle built runs against real bytes.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync, verify } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalAuthorizationPayloadBytes } from "../../../sdk/src/authorization-signature"
import type { EvmRecordAppendOutcome, EvmRecordTokenEntry } from "../deps"
import {
  bytesToHex,
  encodeErc20Transfer,
  evmAddressFromSecret,
  HOOD_USDG_ADDRESS,
  HOOD_WETH_ADDRESS,
  hexToBigInt,
  hexToBytes,
  signedTransactionCovers,
  signTransaction,
  toChecksumAddress,
} from "../evm-lite"
import {
  CURVE_BUY_SELECTOR,
  CURVE_SELL_SELECTOR,
  ERC20_APPROVE_SELECTOR,
  HOOD_KYBER_ROUTER,
  HOOD_PERMIT2,
  HOOD_SPLITTER_FACTORY,
  HOOD_UNIV3_ROUTER,
  HOOD_V4_UNIVERSAL_ROUTER,
  PERMIT2_APPROVE_SELECTOR,
} from "../hood-legs"
import { humanText } from "../human-output.test-support"
import { runRetired as run } from "../retired-commands.test-support"
import { pemToStoredSigner } from "../secret-store"
import {
  kyberSwap,
  v3Buy,
  v3Multicall,
  v3Refund,
  v3Sell,
  v3Single,
  v3Unwrap,
  v4Direct,
  v4Raw,
} from "../test-hood-calldata"
import { createCapture, createFakeStore, createTestDeps } from "../test-support"
import {
  classifyAsset,
  ERC20_TRANSFER_GAS,
  ETH_TRANSFER_GAS,
  evmAuthorizationSignature,
  pairChain,
  plannedLegKinds,
  RESERVE_EXTRA_ERC20_TRANSFERS,
  RESERVE_FEE_MULTIPLIER,
  type SequencedLeg,
  sweepReserveFloor,
} from "../trading"
import { candleMcpClient } from "./mcp-agent-wallets.test-support"

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
/** The throwaway TEE key the fake relay signs with; its address is the Hood TEE wallet. */
const teeSecret = hexToBytes(`0x${"11".repeat(32)}`)
const hoodTee = evmAddressFromSecret(teeSecret)
const otherSecret = hexToBytes(`0x${"22".repeat(32)}`)
const hoodEmbedded = evmAddressFromSecret(hexToBytes(`0x${"33".repeat(32)}`))
const solanaTee = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"
const token = toChecksumAddress("0x1111111111111111111111111111111111111111")
const router = toChecksumAddress(HOOD_UNIV3_ROUTER)
const treasury = toChecksumAddress("0x3333333333333333333333333333333333333333")
/** The token's Candle curve, as the registry's `curveForBaseToken` names it. */
const tokenCurve = toChecksumAddress("0x5555555555555555555555555555555555555555")
const attacker = toChecksumAddress("0x6666666666666666666666666666666666666666")
/** What `--amount 0.01` is in base units, at the fake RPC's 18 decimals. */
const AMOUNT = 10n ** 16n
const word = (hex: string | bigint) =>
  (typeof hex === "bigint" ? hex.toString(16) : hex.replace(/^0x/, "").toLowerCase()).padStart(64, "0")
/** `approve(spender, amount)`, exactly as the server's `buildApproveTx` encodes it. */
const approveData = (spender: string, amount = AMOUNT) => `${ERC20_APPROVE_SELECTOR}${word(spender)}${word(amount)}`
/** Permit2's `approve(token, spender, amount, expiration)`. */
const permit2Data = (spender: string, amount = AMOUNT, asset = token) =>
  `${PERMIT2_APPROVE_SELECTOR}${word(asset)}${word(spender)}${word(amount)}${word(9_999_999_999n)}`
const EVM_RPC = "https://hood.test/rpc"

const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

function leg(nonce: number, to: string, data = "0x095ea7b3", value = "0"): SequencedLeg {
  return {
    chainId: 4663,
    nonce,
    gas: "120000",
    maxFeePerGas: "2000000000",
    maxPriorityFeePerGas: "1000000",
    to,
    data,
    value,
  }
}

type Kind = "approval" | "permit2Approval" | "trade" | "feeTransfer"
interface Planned {
  kind: Kind
  leg: SequencedLeg
}

/**
 * What the fake submit does with each posted leg, in order: `land` answers the next leg (or the
 * final result after the last), `revert` answers the route's reverted failure, `unconfirmed` the
 * route's no-receipt answer, `lost` throws as a dropped connection.
 */
type Outcome = "land" | "revert" | "unconfirmed" | "executed" | "lost"

/** BE-3072: the server's recovery evidence beside an uncertain/executed answer (spec section 7). */
function recoveryExtras(outcome: Outcome): Record<string, unknown> {
  return {
    legEvidence: [
      { legIndex: 1, kind: "trade", outcome: outcome === "executed" ? "landed" : "uncertain", chainId: 4663 },
    ],
    reconciliation: "complete",
    recoveryRequired: outcome === "unconfirmed",
    safeAction: outcome === "unconfirmed" ? "read_status" : "none",
    ...(outcome === "unconfirmed" ? { pollAfterMs: 5000 } : {}),
    futureField: { ignored: true },
  }
}

interface FixtureOptions {
  legs?: Planned[]
  outcomes?: Outcome[]
  /** A deployment that predates the sequenced rail: the TEE build answers the all-legs shape. */
  allLegs?: boolean
  /** Sign each leg with a different key, or over a different nonce than the leg. */
  relay?: "honest" | "wrong-nonce"
  /** The Hood TEE wallet is the only row, or both chains have one. */
  rows?: Array<"hood" | "solana">
  embedded?: { solana?: string; evm?: string }
  prompt?: string
  appendEvmRecord?: (entry: EvmRecordTokenEntry) => Promise<EvmRecordAppendOutcome>
  fee?: string
  /** `fee.treasury` on the trade build. Default: `treasury`; null as a build with none configured. */
  feeTreasury?: string | null
  /** The splitter factory's `platformVault()`. Default: `treasury`; "error" fails the read. */
  chainTreasury?: string | "error"
  /** `artifacts.venue` on the trade build. Default: `dex`. */
  venue?: string
  /** The curve the registry's `curveForBaseToken` names. Default: `tokenCurve`; null names none. */
  registeredCurve?: string | null
  expiresAt?: number
  /** BE-500: `teeReadiness` on GET /keys/self/limits. Absent by default, as an older API answers. */
  readiness?: unknown
  /** BE-505: `settlement` on the swap rail's `completed` payload. Absent by default, as an older API answers. */
  settlement?: unknown
  feeSignature?: string
  operationReads?: unknown[]
  /**
   * BE-3369: the Hood TEE preview routes. Default: answered from the planned legs with a free wallet.
   * `missing` is an API that predates them (a bare 404); an object is merged over the default body;
   * a `{ status, error }` answers that refusal.
   */
  preview?: "missing" | Record<string, unknown> | { status: number; error: Record<string, unknown> }
  /** BE-3369: the cancel route. Default: cancelled. `missing` is a bare 404. */
  cancel?: "missing" | Record<string, unknown> | { status: number; error: Record<string, unknown> }
  /** BE-3369: the TEE build answers this refusal instead of building. */
  buildRefusal?: { status: number; error: Record<string, unknown> }
  /** BE-3369: a TEE build that answers with these quote fields (a server that ignored the accept bound). */
  buildQuote?: { minOutRaw?: string; feeBps?: number }
  /** The preview's and build's `artifacts.quoteAsset`. Default: the request's own `quoteAsset`. */
  settles?: string
  /** The preview's and build's `artifacts.quoteDecimals`. Absent by default. */
  quoteDecimals?: number
}

async function fixture(opts: FixtureOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(), "candle-hood-trade-"))
  folders.push(dir)
  const calls: { path: string; body: Record<string, unknown> | undefined; url: string }[] = []
  // A token sell on the v3 router: approve the router for the input, swap, then the ETH fee.
  const planned = opts.legs ?? [
    { kind: "approval", leg: leg(7, token, approveData(router)) },
    { kind: "trade", leg: leg(8, router, v3Sell(token, AMOUNT, hoodTee)) },
    { kind: "feeTransfer", leg: leg(9, treasury, "0x", "5000") },
  ]
  const outcomes = [...(opts.outcomes ?? planned.map(() => "land" as Outcome))]
  const operationReads = [...(opts.operationReads ?? [])]
  const landed: Array<{ kind: string; hash: string }> = []
  let index = 0
  let built = false
  const sequenced = (i: number, route: "trade" | "swap") => ({
    mode: "sequenced",
    operationId: "op-1",
    legKind: planned[i]?.kind,
    legIndex: i,
    plannedLegCount: planned.length,
    nextLeg: planned[i]?.leg,
    landedLegs: [...landed],
    expiresAt: opts.expiresAt ?? 10_000,
    ...(route === "trade" ? { chain: "hood" } : {}),
  })
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const path = new URL(url).pathname
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, body, url })
    const ok = (value: unknown) => Response.json(value)
    if (url.startsWith(EVM_RPC)) {
      const method = body.method as string
      const selector = method === "eth_call" ? String(body.params[0].data).slice(0, 10) : ""
      if (selector === "0x20f094f8") {
        if (
          opts.chainTreasury === "error" ||
          String(body.params[0].to).toLowerCase() !== HOOD_SPLITTER_FACTORY.toLowerCase()
        )
          return ok({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "execution reverted" } })
        return ok({ jsonrpc: "2.0", id: body.id, result: `0x${word(opts.chainTreasury ?? treasury)}` })
      }
      const result =
        method === "eth_getBalance"
          ? "0xde0b6b3a7640000"
          : selector === "0x313ce567"
            ? `0x${"0".repeat(62)}12`
            : selector === "0x70a08231"
              ? `0x${4_000_000_000_000_000_000n.toString(16).padStart(64, "0")}`
              : selector === "0x446b9253"
                ? `0x${word(opts.registeredCurve === null ? "0x0" : (opts.registeredCurve ?? tokenCurve))}`
                : method === "eth_feeHistory"
                  ? { baseFeePerGas: ["0x3b9aca00", "0x3b9aca00"], reward: [["0x0"]] }
                  : method === "eth_maxPriorityFeePerGas"
                    ? "0xf4240"
                    : "0x0"
      return ok({ jsonrpc: "2.0", id: body.id, result })
    }
    const answer = (value: unknown, fallback: Record<string, unknown>) => {
      if (value === "missing") return new Response("404 Not Found", { status: 404 })
      if (value && typeof value === "object" && "status" in value && "error" in value) {
        const refusal = value as { status: number; error: Record<string, unknown> }
        return Response.json({ success: false, error: refusal.error }, { status: refusal.status })
      }
      return ok({ ...fallback, ...((value as Record<string, unknown> | undefined) ?? {}) })
    }
    if (path === "/api/v1/trade/agent/preview" || path === "/api/v1/agent/swap/preview") {
      const swapRail = path.includes("swap")
      return answer(opts.preview, {
        success: true,
        mode: "preview",
        chain: "hood",
        walletAddress: hoodTee,
        artifacts: {
          venue: swapRail ? "hood-dex" : (opts.venue ?? "dex"),
          quoteSource: swapRail ? "kyber" : (opts.venue ?? "dex"),
          priceImpactPct: null,
          quoteAsset: swapRail ? "eth" : (opts.settles ?? body.quoteAsset),
          ...(opts.quoteDecimals !== undefined ? { quoteDecimals: opts.quoteDecimals } : {}),
          tokenRisks: [],
        },
        fee: swapRail ? { bps: 0, feeRaw: "0" } : { bps: 100, feeRaw: opts.fee ?? "5000" },
        expectedOutRaw: swapRail ? "100" : "130000",
        minOutRaw: swapRail ? "99" : "123456",
        legs: planned.map((p) => p.kind),
        firstLeg: {
          kind: planned[0]?.kind,
          gas: "120000",
          maxFeePerGas: "2000000000",
          maxPriorityFeePerGas: "1000000",
        },
        gas: { ok: true },
        wallet: { held: false },
        limitsChecked: "raw caps only; the USD window is reserved on confirm",
        quotedAt: 1,
      })
    }
    if (path === "/api/v1/agent/hood-tee/operations/op-1/cancel")
      return answer(opts.cancel, {
        success: true,
        ok: true,
        status: "cancelled",
        operationId: "op-1",
        retiredClaims: 1,
      })
    if (opts.buildRefusal && body?.payer?.type === "linked" && path.endsWith("/build"))
      return Response.json({ success: false, error: opts.buildRefusal.error }, { status: opts.buildRefusal.status })
    if (path === "/api/v1/agent/hood-tee/operations/op-1") {
      const value = operationReads.length > 1 ? operationReads.shift() : operationReads[0]
      if (value === "unavailable")
        return Response.json({ error: { code: "UNAVAILABLE", message: "offline" } }, { status: 503 })
      return ok(
        value ?? {
          success: true,
          operation: {
            operationId: "op-1",
            status: "completed",
            plannedLegCount: planned.length,
            legs: planned.map((leg) => ({ kind: leg.kind, status: "landed" })),
          },
        },
      )
    }
    if (path.includes("/jobs/"))
      return built
        ? ok({ success: true, job: { status: "built", operation: { operationId: "op-1", status: "active" } } })
        : Response.json({ error: { code: "JOB_NOT_FOUND", message: "not found" } }, { status: 404 })
    if (path === "/api/v1/agent/wallets/trading")
      return ok({
        scopes: ["swap:write"],
        privyAppId: "app",
        page: (opts.rows ?? ["hood"]).map((chain) =>
          chain === "hood"
            ? {
                id: "hood-tee",
                address: hoodTee,
                label: "hood",
                chain: "evm",
                active: true,
                allowLaunch: false,
                privyWalletId: "privy-hood",
              }
            : {
                id: "sol-tee",
                address: solanaTee,
                label: "sol",
                chain: "solana",
                active: true,
                allowLaunch: false,
                privyWalletId: "privy-sol",
              },
        ),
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
    if (path === "/api/v1/agent/keys/self/limits")
      return ok({
        success: true,
        keyLimits: null,
        ...(opts.readiness !== undefined ? { teeReadiness: opts.readiness } : {}),
      })
    if (path === "/api/v1/trade/agent/execute")
      return built
        ? ok({ success: true, status: "executed", signature: "0xexecuted", feeSignature: opts.feeSignature })
        : Response.json({ error: { code: "JOB_NOT_FOUND", message: "not found" } }, { status: 404 })
    if (path === "/api/v1/trade/agent/build") {
      built = true
      const main = body.payer?.type === "main"
      const quote = {
        success: true,
        status: "built",
        clientTradeId: body.clientTradeId,
        chain: "hood",
        minOutRaw: opts.buildQuote?.minOutRaw ?? "123456",
        expectedOutRaw: "130000",
        fee: {
          bps: opts.buildQuote?.feeBps ?? 100,
          feeRaw: opts.fee ?? "5000",
          treasury: opts.feeTreasury === undefined ? treasury : opts.feeTreasury,
        },
        expiresAt: opts.expiresAt ?? 10_000,
        walletAddress: main ? hoodEmbedded : hoodTee,
        artifacts: {
          venue: opts.venue ?? "dex",
          quoteAsset: opts.settles ?? body.quoteAsset,
          ...(opts.quoteDecimals !== undefined ? { quoteDecimals: opts.quoteDecimals } : {}),
          tokenRisks: [],
        },
      }
      if (main || opts.allLegs) return ok({ ...quote, artifacts: { ...quote.artifacts, legs: planned } })
      return ok({ ...quote, ...sequenced(0, "trade") })
    }
    if (path === "/api/v1/agent/swap/build") {
      built = true
      return ok({
        success: true,
        payload: {
          status: "built",
          swapId: "swap-1",
          chain: "hood",
          venue: "hood-dex",
          from: body.from,
          to: body.to,
          amountRaw: body.amountRaw,
          minOutRaw: "99",
          fee: { bps: 0, feeRaw: "0" },
          expectedOutRaw: "100",
          recipient: body.payer?.type === "main" ? hoodEmbedded : hoodTee,
          walletAddress: body.payer?.type === "main" ? hoodEmbedded : hoodTee,
          ...(body.payer?.type === "main" ? { expiresAt: 10000 } : sequenced(0, "swap")),
        },
      })
    }
    if (path.endsWith("/sign")) {
      const wire = body.body.params.transaction
      const tx = {
        chainId: BigInt(wire.chain_id),
        nonce: BigInt(wire.nonce) + (opts.relay === "wrong-nonce" ? 5n : 0n),
        maxPriorityFeePerGas: hexToBigInt(wire.max_priority_fee_per_gas),
        maxFeePerGas: hexToBigInt(wire.max_fee_per_gas),
        gas: hexToBigInt(wire.gas_limit),
        to: wire.to,
        value: hexToBigInt(wire.value),
        data: hexToBytes(wire.data),
      }
      const signed = signTransaction(tx, teeSecret)
      return ok({ success: true, signedTransaction: bytesToHex(signed.raw), encoding: "rlp" })
    }
    if (path === "/api/v1/trade/agent/submit" || path === "/api/v1/agent/swap/submit") {
      if (body.swapId && !body.signedTransaction)
        return ok({
          success: true,
          payload: { hashes: ["trade-hash"], settlement: { state: "settled", settledOutRaw: "100" } },
        })
      const swapRail = path.includes("swap")
      const current = planned[index]
      const outcome = outcomes.shift() ?? "land"
      const hash = `0x${String(index + 1).repeat(64)}`
      if (outcome === "lost") throw new Error("socket hang up")
      if (outcome === "revert") {
        const error = {
          code: "TRADE_REVERTED",
          message: "reverted",
          retryable: false,
          stage: "reverted",
          signature: hash,
        }
        return Response.json(
          swapRail
            ? { success: false, error: { ...error, landedLegs: landed, operationId: "op-1" } }
            : { success: false, error, landedLegs: landed },
          { status: 400 },
        )
      }
      if (outcome === "unconfirmed" || outcome === "executed") {
        const error = {
          code: "SWAP_FAILED",
          message: outcome === "executed" ? "the trade landed; the fee leg failed" : "no receipt",
          retryable: false,
          stage: outcome,
          // `executed` names the trade leg that landed, not the leg this submit carried.
          signature: outcome === "executed" ? (landed.find((leg) => leg.kind === "trade")?.hash ?? hash) : hash,
        }
        return Response.json(
          swapRail
            ? {
                success: false,
                error: { ...error, landedLegs: landed, operationId: "op-1", ...recoveryExtras(outcome) },
              }
            : { success: false, error, landedLegs: landed, operationId: "op-1", ...recoveryExtras(outcome) },
          { status: 500 },
        )
      }
      landed.push({ kind: current?.kind as string, hash })
      index += 1
      if (index < planned.length) {
        const next = sequenced(index, swapRail ? "swap" : "trade")
        return ok(
          swapRail
            ? { success: true, payload: { status: "built", swapId: "swap-1", ...next } }
            : { success: true, status: "built", ...next },
        )
      }
      return ok(
        swapRail
          ? {
              success: true,
              payload: {
                status: "confirmed",
                swapId: "swap-1",
                chain: "hood",
                hashes: landed.map((l) => l.hash),
                landedLegs: landed,
                ...(opts.settlement !== undefined ? { settlement: opts.settlement } : {}),
              },
            }
          : { success: true, status: "executed", txHash: hash },
      )
    }
    throw new Error(`Unexpected ${url}`)
  }) as typeof fetch
  const stdout = createCapture()
  const stderr = createCapture()
  const appended: EvmRecordTokenEntry[] = []
  const deps = createTestDeps({
    fetch: fetcher,
    env: { CANDLE_CONFIG_DIR: dir, CANDLE_API_KEY: "bound-key", CANDLE_EVM_RPC_URL: EVM_RPC },
    store: createFakeStore({
      "wallet_signer_hood-tee": pemToStoredSigner(pem),
      "wallet_signer_sol-tee": pemToStoredSigner(pem),
    }),
    stdout,
    stderr,
    promptLine: async () => opts.prompt ?? "y",
    ...(opts.appendEvmRecord
      ? {
          appendEvmRecord: async (_ctx, entry) => {
            appended.push(entry)
            return (opts.appendEvmRecord as NonNullable<FixtureOptions["appendEvmRecord"]>)(entry)
          },
        }
      : {}),
  })
  return { deps, calls, stdout, stderr, appended }
}

function lastJson(text: string): Record<string, unknown> {
  return JSON.parse(text.trimEnd().split("\n").at(-1) ?? "")
}
const buyArgs = (extra: string[] = []) => [
  "swap",
  "ETH",
  token,
  "--amount",
  "0.01",
  "--client-trade-id",
  "hood-1",
  "--yes",
  "--json",
  ...extra,
]
/** A token sell for ETH: the approval, trade and fee legs a sell plans. */
const sellArgs = (extra: string[] = []) => [
  "swap",
  token,
  "ETH",
  "--amount",
  "0.01",
  "--client-trade-id",
  "hood-1",
  "--yes",
  "--json",
  ...extra,
]
/** An ETH buy on the v3 router: no approval (the input rides msg.value), the trade, then the fee. */
const buyLegs: Planned[] = [
  { kind: "trade", leg: leg(7, router, v3Buy(token, AMOUNT, hoodTee), AMOUNT.toString()) },
  { kind: "feeTransfer", leg: leg(8, treasury, "0x", "5000") },
]
/** An ETH to USDG base swap through Kyber for the confirmed 0.5 ETH, paid to the wallet. */
const ethToUsdg = kyberSwap({ dstReceiver: hoodTee, amount: 5n * 10n ** 17n })
const builds = <T extends { path: string }>(calls: T[]) => calls.filter((call) => call.path.endsWith("/build"))
const apiCalls = <T extends { url: string }>(calls: T[]) => calls.filter((call) => !call.url.startsWith(EVM_RPC))

describe("H7: chain selection", () => {
  test("the assets decide: ETH, USDG and a 0x token are Hood; SOL, USDC, CNDL and a base58 mint are Solana", () => {
    expect(classifyAsset("eth")).toEqual({ chain: "hood", asset: "ETH", base: "ETH" })
    expect(classifyAsset("USDG")).toEqual({ chain: "hood", asset: "USDG", base: "USDG" })
    expect(classifyAsset(HOOD_USDG_ADDRESS)).toEqual({ chain: "hood", asset: "USDG", base: "USDG" })
    expect(classifyAsset(token.toLowerCase())).toEqual({ chain: "hood", asset: token })
    expect(classifyAsset("sol")).toEqual({ chain: "solana", asset: "SOL", base: "SOL" })
    expect(classifyAsset(solanaTee)).toEqual({ chain: "solana", asset: solanaTee })
    expect(() => classifyAsset(`0x${"Ab".repeat(20)}`)).toThrow(expect.objectContaining({ code: "PAIR_UNSUPPORTED" }))
    expect(() => pairChain(classifyAsset("SOL"), classifyAsset("USDG"))).toThrow(
      expect.objectContaining({ code: "CHAIN_MISMATCH" }),
    )
  })

  const beforeAnyRequest: Array<[string, string[]]> = [
    // SOL against USDG is a bridge since Ember 4c (R1); CNDL is not a bridge asset.
    ["a Solana asset against a Hood asset", ["swap", "CNDL", "USDG", "--amount", "1"]],
    ["a Hood token against a Solana mint", ["swap", token, solanaTee, "--amount", "1"]],
    ["a 0x --wallet on a Solana pair", ["swap", "SOL", "USDC", "--amount", "1", "--wallet", hoodTee]],
  ]
  for (const [name, argv] of beforeAnyRequest) {
    test(`${name} is CHAIN_MISMATCH before any request`, async () => {
      const f = await fixture()
      expect(await run([...argv, "--yes", "--json"], f.deps)).toBe(1)
      expect(lastJson(f.stdout.text).code).toBe("CHAIN_MISMATCH")
      expect(f.calls).toEqual([])
    })
  }

  test("a named Solana TEE wallet on a Hood pair is CHAIN_MISMATCH after the listing and before any build", async () => {
    const f = await fixture({ rows: ["hood", "solana"] })
    expect(await run(buyArgs(["--wallet", "sol"]), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("CHAIN_MISMATCH")
    expect(builds(f.calls)).toEqual([])
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })

  test("a named Hood TEE wallet on a Solana pair is CHAIN_MISMATCH before any build", async () => {
    const f = await fixture({ rows: ["hood", "solana"] })
    expect(await run(["swap", "SOL", "USDC", "--amount", "1", "--wallet", "hood", "--yes", "--json"], f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("CHAIN_MISMATCH")
    expect(builds(f.calls)).toEqual([])
  })

  test("the embedded Solana wallet named on a Hood pair is CHAIN_MISMATCH, not an unknown wallet", async () => {
    const f = await fixture({ embedded: { solana: solanaTee.replace("7", "8") } })
    expect(await run(buyArgs(["--wallet", solanaTee.replace("7", "8")]), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("CHAIN_MISMATCH")
    expect(builds(f.calls)).toEqual([])
  })

  test("without --wallet the key's single Hood TEE wallet pays, even when a Solana TEE wallet is also bound", async () => {
    const f = await fixture({ rows: ["hood", "solana"], legs: buyLegs })
    expect(await run(buyArgs(), f.deps)).toBe(0)
    const build = builds(f.calls)[0]
    expect(build?.path).toBe("/api/v1/trade/agent/build")
    expect(build?.body).toMatchObject({
      chain: "hood",
      mint: token,
      side: "buy",
      quoteAsset: "eth",
      amountRaw: "10000000000000000",
      payer: { type: "linked", linkedWalletId: "hood-tee" },
    })
  })

  test("without --wallet, two Hood payers (TEE and embedded) is PAYER_REQUIRED naming only Hood wallets", async () => {
    const f = await fixture({
      rows: ["hood", "solana"],
      embedded: { evm: hoodEmbedded, solana: solanaTee.replace("7", "8") },
    })
    expect(await run(buyArgs(), f.deps)).toBe(1)
    const body = lastJson(f.stdout.text)
    expect(body.code).toBe("PAYER_REQUIRED")
    expect(String(body.message)).toContain(hoodEmbedded)
    expect(String(body.message)).toContain(hoodTee)
    expect(String(body.message)).not.toContain(solanaTee)
    expect(builds(f.calls)).toEqual([])
  })

  test("a Solana pair without --wallet ignores a bound Hood TEE wallet", async () => {
    const f = await fixture({ rows: ["hood"] })
    expect(await run(["swap", "SOL", "USDC", "--amount", "1", "--yes", "--json"], f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("PAYER_REQUIRED")
    expect(builds(f.calls)).toEqual([])
  })
})

describe("H8: the sequenced leg loop", () => {
  test("each leg is relay-signed with eth_signTransaction, posted alone, and the next leg comes from the server", async () => {
    const appended: string[] = []
    const f = await fixture({
      appendEvmRecord: async (entry) => {
        appended.push(entry.token)
        return { appended: true }
      },
    })
    expect(await run(sellArgs(), f.deps)).toBe(0)
    const signs = f.calls.filter((call) => call.path.endsWith("/sign"))
    const submits = f.calls.filter((call) => call.path.endsWith("/submit"))
    expect(signs).toHaveLength(3)
    expect(submits).toHaveLength(3)
    for (const [i, sign] of signs.entries()) {
      const relay = sign.body as { body: { method: string; params: { transaction: Record<string, unknown> } } }
      expect(sign.path).toBe("/api/v1/agent/wallets/hood-tee/sign")
      expect(relay.body.method).toBe("eth_signTransaction")
      // D4's wire key set, exactly: the eight mapped fields, type 2 and from, and nothing else.
      expect(Object.keys(relay.body.params.transaction)).toEqual([
        "chain_id",
        "data",
        "from",
        "gas_limit",
        "max_fee_per_gas",
        "max_priority_fee_per_gas",
        "nonce",
        "to",
        "type",
        "value",
      ])
      expect(relay.body.params.transaction).toMatchObject({ chain_id: 4663, type: 2, nonce: 7 + i, from: hoodTee })
      expect(Object.keys(submits[i]?.body ?? {}).sort()).toEqual(["clientTradeId", "operationId", "signedTransaction"])
      expect(submits[i]?.body).toMatchObject({ clientTradeId: "hood-1", operationId: "op-1" })
      expect(submits[i]?.body).not.toHaveProperty("signedTransactions")
    }
    // Sign one, send one: every submit comes after its own sign and before the next sign.
    const order = f.calls
      .filter((call) => /\/(sign|submit)$/.test(call.path))
      .map((call) => call.path.split("/").at(-1))
    expect(order).toEqual(["sign", "submit", "sign", "submit", "sign", "submit"])
    const result = lastJson(f.stdout.text)
    expect(result.operationId).toBe("op-1")
    expect((result.landedLegs as Array<{ kind: string }>).map((l) => l.kind)).toEqual([
      "approval",
      "trade",
      "feeTransfer",
    ])
    // One `token` line per landed leg, for the traded token (D1).
    expect(appended).toEqual([token, token, token])
  })

  test("the authorization is over the SDK's canonical payload for the eth_signTransaction body", () => {
    const wallet = {
      id: "hood-tee",
      address: hoodTee,
      privyWalletId: "privy",
      appId: "app",
      signer: pem,
      chain: "evm" as const,
    }
    const result = evmAuthorizationSignature(wallet, leg(3, router))
    const bytes = canonicalAuthorizationPayloadBytes({ appId: "app", privyWalletId: "privy", body: result.body })
    expect(verify("sha256", bytes, pair.publicKey, Buffer.from(result.authorizationSignature, "base64"))).toBe(true)
    expect(result.body.method).toBe("eth_signTransaction")
    expect(JSON.stringify(result)).not.toContain(pem)
  })

  test("the quote names every leg, the gas estimate and the reserve before the confirmation", async () => {
    const f = await fixture()
    expect(await run(sellArgs(), f.deps)).toBe(0)
    expect(humanText(f.stderr.text)).toContain(humanText("Legs, signed one at a time: approve, trade, fee"))
    expect(humanText(f.stderr.text)).toContain(humanText("Gas: the approval leg up to 0.00024 ETH"))
    expect(humanText(f.stderr.text)).toContain(humanText("Gas reserve: at least"))
    const quote = lastJson(f.stdout.text).quote as Record<string, unknown>
    expect(quote.legs).toEqual(["approve", "trade", "fee"])
  })

  test("declining the previewed quote builds nothing, signs nothing and leaves the wallet free (BE-3369)", async () => {
    const f = await fixture({ prompt: "n" })
    f.deps.isTTY.stdin = true
    expect(
      await run(
        sellArgs().filter((arg) => arg !== "--yes"),
        f.deps,
      ),
    ).toBe(5)
    expect(f.calls.some((call) => /\/(build|sign|cancel)$/.test(call.path))).toBe(false)
    const result = lastJson(f.stdout.text)
    expect(result.status).toBe("cancelled")
    expect(result.walletHeld).toBe(false)
    expect(result).not.toHaveProperty("operationId")
    expect(result).not.toHaveProperty("walletHeldUntil")
    expect(f.stderr.text).toContain("the wallet is not held")
  })

  test("BE-3711: a token sell whose build quotes zero is refused and signs nothing", async () => {
    const f = await fixture({ buildQuote: { minOutRaw: "0" } })
    expect(
      await run(
        ["swap", token, "ETH", "--amount", "0.000000000000000001", "--client-trade-id", "dust", "--yes", "--json"],
        f.deps,
      ),
    ).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("SELL_PAYS_ZERO")
    expect(f.calls.filter((call) => call.path.endsWith("/sign"))).toHaveLength(0)
  })

  test("a reverted leg exits 1 and lists the legs that landed", async () => {
    const f = await fixture({ outcomes: ["land", "revert"] })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("TRADE_REVERTED")
    expect(String(failure.message)).toContain(`Confirmed: approval 0x${"1".repeat(64)}`)
    const details = failure.details as { landedLegs: Array<{ kind: string }>; operationId: string }
    expect(details.operationId).toBe("op-1")
    expect(details.landedLegs.map((l) => l.kind)).toEqual(["approval"])
    // The fee leg is never signed after a failed trade leg.
    expect(f.calls.filter((call) => call.path.endsWith("/sign"))).toHaveLength(2)
  })

  test("an uncertain leg (no receipt) exits 3 with its hash and resends nothing", async () => {
    const f = await fixture({ outcomes: ["land", "unconfirmed"] })
    expect(await run(sellArgs(), f.deps)).toBe(3)
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("LEG_UNCONFIRMED")
    expect((failure.details as { hash: string }).hash).toBe(`0x${"2".repeat(64)}`)
    expect(String(failure.message)).toContain("candle_get_operation with clientId hood-1 and kind trade")
    expect(f.calls.filter((call) => call.path.endsWith("/submit"))).toHaveLength(2)
  })

  test("BE-3072: an uncertain leg says it may have been broadcast, tells the agent not to repeat the trade, and keeps the evidence in JSON", async () => {
    const f = await fixture({ outcomes: ["land", "unconfirmed"] })
    expect(await run(sellArgs(), f.deps)).toBe(3)
    const failure = lastJson(f.stdout.text)
    expect(String(failure.message)).toContain("may have been broadcast; its receipt is not confirmed")
    expect(String(failure.message)).toContain("Do not repeat this trade")
    expect(String(failure.message)).toContain("and kind trade")
    expect(String(failure.message)).not.toContain("No leg landed")
    expect(failure.details).toMatchObject({
      safeAction: "read_status",
      pollAfterMs: 5000,
      recoveryRequired: true,
      reconciliation: "complete",
      legEvidence: [expect.objectContaining({ outcome: "uncertain" })],
    })
    // Unknown extra fields are tolerated and not echoed as fabricated certainty.
    expect(JSON.stringify(failure.details)).not.toContain("futureField")
  })

  test("BE-3072: a revert says so with the hash and fee warning, and an empty landed list never claims a negative", async () => {
    const f = await fixture({ outcomes: ["revert"] })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    const failure = lastJson(f.stdout.text)
    expect(String(failure.message)).toMatch(/reverted on Hood\. Network fees may have been charged\./)
    expect(String(failure.message)).toContain("No leg is confirmed yet")
    expect(String(failure.message)).not.toContain("No leg landed")
  })

  test("BE-1397: an uncertain leg keeps the server's stage and signature beside its hash", async () => {
    const f = await fixture({ outcomes: ["land", "unconfirmed"] })
    expect(await run(sellArgs(), f.deps)).toBe(3)
    expect(lastJson(f.stdout.text).details).toMatchObject({
      stage: "unconfirmed",
      signature: `0x${"2".repeat(64)}`,
      hash: `0x${"2".repeat(64)}`,
    })
  })

  test("BE-1397: a fee leg refused after the trade landed (stage executed) exits 3 with the trade's hash", async () => {
    const f = await fixture({ outcomes: ["land", "land", "executed"] })
    expect(await run(sellArgs(), f.deps)).toBe(3)
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("SWAP_FAILED")
    const details = failure.details as { stage: string; signature: string; landedLegs: Array<{ kind: string }> }
    expect(details.stage).toBe("executed")
    expect(details.signature).toBe(`0x${"2".repeat(64)}`)
    expect(details.landedLegs.map((leg) => leg.kind)).toEqual(["approval", "trade"])
    expect(humanText(f.stderr.text)).toContain(humanText("Do not retry"))
    expect(f.calls.filter((call) => call.path.endsWith("/submit"))).toHaveLength(3)
  })

  test("a submit that gets no answer at all exits 3 with the hash of the bytes it posted", async () => {
    const f = await fixture({ outcomes: ["lost"] })
    expect(await run(sellArgs(), f.deps)).toBe(3)
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("LEG_UNCONFIRMED")
    const posted = f.calls.find((call) => call.path.endsWith("/submit"))?.body?.signedTransaction as string
    const { keccak_256 } = await import("@noble/hashes/sha3")
    expect((failure.details as { hash: string }).hash).toBe(bytesToHex(keccak_256(hexToBytes(posted))))
  })

  test("swap status reads the operation without resending anything", async () => {
    const f = await fixture({ outcomes: ["land", "unconfirmed"] })
    expect(await run(sellArgs(), f.deps)).toBe(3)
    const before = f.calls.length
    f.stdout.text = ""
    expect(await run(["swap", "status", "hood-1", "--json"], f.deps)).toBe(0)
    const read = f.calls.slice(before)
    expect(read.map((call) => call.path)).toEqual(["/api/v1/trade/agent/jobs/hood-1"])
    const status = lastJson(f.stdout.text)
    expect((status.job as { operation: { operationId: string } }).operation.operationId).toBe("op-1")
    // The hash saved before the post (the uncertain leg's) rides back on the local read.
    const posted = f.calls.filter((call) => call.path.endsWith("/submit")).at(-1)?.body?.signedTransaction as string
    const { keccak_256 } = await import("@noble/hashes/sha3")
    expect(status.signature).toBe(bytesToHex(keccak_256(hexToBytes(posted))))
  })

  test("a relay signature over another nonce is refused and never posted", async () => {
    const f = await fixture({ relay: "wrong-nonce" })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("INVALID_RESPONSE")
    expect(f.calls.some((call) => call.path.endsWith("/submit"))).toBe(false)
  })

  test("a fee leg offered before the trade landed is refused and never signed", async () => {
    const f = await fixture({ legs: [{ kind: "feeTransfer", leg: leg(1, treasury, "0x", "5") }] })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("INVALID_RESPONSE")
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })

  test("a launch or transfer leg kind offered to a swap is refused and never signed (Phase 4b-2)", async () => {
    for (const kind of ["createCurve", "transfer"]) {
      const f = await fixture({ legs: [{ kind: kind as Kind, leg: leg(1, router) }] })
      expect(await run(sellArgs(), f.deps)).toBe(1)
      expect(lastJson(f.stdout.text).code).toBe("INVALID_RESPONSE")
      expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
    }
  })

  test("a leg on another chain id is refused and never signed", async () => {
    const f = await fixture({ legs: [{ kind: "trade", leg: { ...leg(1, router), chainId: 1 } }] })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })

  test("a deployment without the sequenced rail never has a Hood TEE leg signed", async () => {
    const f = await fixture({ allLegs: true })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("SEQUENCED_RAIL_REQUIRED")
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })

  test("ETH to USDG runs on the swap rail with swapId, and records USDG", async () => {
    const f = await fixture({
      legs: [{ kind: "trade", leg: leg(4, HOOD_KYBER_ROUTER, ethToUsdg, "500000000000000000") }],
      appendEvmRecord: async () => ({ appended: true }),
    })
    expect(
      await run(["swap", "ETH", "USDG", "--amount", "0.5", "--client-trade-id", "hood-2", "--yes", "--json"], f.deps),
    ).toBe(0)
    expect(builds(f.calls)[0]?.body).toMatchObject({ from: "ETH", to: "USDG", amountRaw: "500000000000000000" })
    const submit = f.calls.find((call) => call.path === "/api/v1/agent/swap/submit")
    expect(submit?.body).toMatchObject({ clientTradeId: "hood-2", swapId: "swap-1", operationId: "op-1" })
    expect(f.appended.map((entry) => entry.token)).toEqual([toChecksumAddress(HOOD_USDG_ADDRESS)])
    expect(lastJson(f.stdout.text).status).toBe("confirmed")
  })

  test("W2: USDG to ETH reports the trade hash first after approval then trade", async () => {
    const amount = 10_000n // 0.01 USDG, whose base-asset decimals are six.
    const f = await fixture({
      legs: [
        { kind: "approval", leg: leg(7, HOOD_USDG_ADDRESS, approveData(HOOD_KYBER_ROUTER, amount)) },
        {
          kind: "trade",
          leg: leg(8, HOOD_KYBER_ROUTER, kyberSwap({ srcToken: HOOD_USDG_ADDRESS, dstReceiver: hoodTee, amount })),
        },
      ],
    })
    const exit = await run(
      ["swap", "USDG", "ETH", "--amount", "0.01", "--client-trade-id", "hood-2", "--yes", "--json"],
      f.deps,
    )
    expect(exit, f.stdout.text).toBe(0)
    expect(f.stdout.text.trimEnd().split("\n")).toHaveLength(1)
    const out = lastJson(f.stdout.text)
    const approval = `0x${"1".repeat(64)}`
    const trade = `0x${"2".repeat(64)}`
    expect(out.signature).toBe(trade)
    expect(out.signatures).toEqual([trade, approval])
    expect(out.raw).toMatchObject({
      hashes: [approval, trade],
      landedLegs: [
        { kind: "approval", hash: approval },
        { kind: "trade", hash: trade },
      ],
    })
  })

  test("BE-505 (R8.4): a completed ETH to USDG swap prints the settled USDG and passes settlement through", async () => {
    const settlement = {
      state: "settled",
      legs: [{ chain: "hood", hash: `0x${"1".repeat(64)}`, status: "confirmed" }],
      in: { asset: "ETH", raw: "500000000000000000" },
      expectedOutRaw: "100",
      settledOutRaw: "1234567",
      settledOutSource: "tx_balance_delta",
      measuredAt: { blockNumber: 123 },
    }
    const f = await fixture({
      legs: [{ kind: "trade", leg: leg(4, HOOD_KYBER_ROUTER, ethToUsdg, "500000000000000000") }],
      settlement,
    })
    expect(
      await run(["swap", "ETH", "USDG", "--amount", "0.5", "--client-trade-id", "hood-2", "--yes", "--json"], f.deps),
    ).toBe(0)
    expect(humanText(f.stderr.text)).toContain(humanText("settled 1.234567 USDG\n"))
    expect(lastJson(f.stdout.text).settlement).toEqual(settlement)
  })

  test("BE-505 (R8.4): a Hood swap with a pending or absent settlement names the job read", async () => {
    for (const settlement of [
      { state: "pending", legs: [], in: { asset: "ETH", raw: "1" }, expectedOutRaw: "100" },
      undefined,
    ]) {
      const f = await fixture({
        legs: [{ kind: "trade", leg: leg(4, HOOD_KYBER_ROUTER, ethToUsdg, "500000000000000000") }],
        ...(settlement ? { settlement } : {}),
      })
      expect(
        await run(["swap", "ETH", "USDG", "--amount", "0.5", "--client-trade-id", "hood-3", "--yes", "--json"], f.deps),
      ).toBe(0)
      expect(humanText(f.stderr.text)).toContain(
        humanText(
          `Settlement: ${settlement ? "pending" : "not measured"}. Re-check with GET /api/v1/agent/swap/jobs/hood-3 (candle_get_operation with clientId hood-3 and kind swap, or candle bridge status hood-3).`,
        ),
      )
      expect("settlement" in lastJson(f.stdout.text)).toBe(settlement !== undefined)
    }
  })

  test("BE-505 (R8.4): a Hood token trade prints no settlement line", async () => {
    const f = await fixture()
    expect(await run(sellArgs(), f.deps)).toBe(0)
    expect(f.stderr.text).not.toContain("Settlement")
    expect(f.stderr.text).not.toMatch(/^settled /m)
  })

  test("a token sell with --percent 100 reads the token balance over the Hood RPC and sells all of it", async () => {
    const f = await fixture()
    expect(
      await run(["swap", token, "ETH", "--percent", "100", "--client-trade-id", "hood-3", "--yes", "--json"], f.deps),
    ).toBe(0)
    expect(builds(f.calls)[0]?.body).toMatchObject({ side: "sell", mint: token, amountRaw: "4000000000000000000" })
    expect(humanText(f.stderr.text)).toContain(humanText("Reading from hood.test"))
  })

  test("the embedded Hood wallet trades a token through the deferred build, never the leg loop", async () => {
    const f = await fixture({ rows: [], embedded: { evm: hoodEmbedded }, feeSignature: "0xfee" })
    expect(await run(sellArgs(), f.deps)).toBe(0)
    expect(builds(f.calls)[0]?.body).toMatchObject({ payer: { type: "main" }, deferExecution: true })
    expect(f.calls.some((call) => call.path.endsWith("/sign") || call.path.endsWith("/submit"))).toBe(false)
    expect(f.stdout.text.trimEnd().split("\n")).toHaveLength(1)
    expect(lastJson(f.stdout.text)).toMatchObject({
      signature: "0xexecuted",
      signatures: ["0xexecuted", "0xfee"],
      feeSignature: "0xfee",
      raw: { signature: "0xexecuted", feeSignature: "0xfee" },
    })
  })

  test("a skipped record append never fails a landed leg; it prints a notice", async () => {
    const f = await fixture({ appendEvmRecord: async () => ({ appended: false, notice: "the header is version 3" }) })
    expect(await run(sellArgs(), f.deps)).toBe(0)
    expect(humanText(f.stderr.text)).toContain(humanText("the sealed EVM record was not updated"))
    expect(humanText(f.stderr.text)).toContain(humanText("the header is version 3"))
    const thrown = await fixture({
      appendEvmRecord: async () => {
        throw new Error("lock busy")
      },
    })
    expect(await run(sellArgs(), thrown.deps)).toBe(0)
    expect(humanText(thrown.stderr.text)).toContain(humanText("lock busy"))
    const none = await fixture()
    expect(await run(sellArgs(), none.deps)).toBe(0)
    expect(humanText(none.stderr.text)).toContain(humanText("no sealed EVM record writer"))
  })

  test("a non-TEE Solana wallet never enters the loop (the Solana rail is unchanged)", async () => {
    const f = await fixture({ rows: ["solana"] })
    // No Solana fakes here: the Solana path must reach its own build, never /submit with operationId.
    await run(["swap", "SOL", "USDC", "--amount", "1", "--wallet", "sol", "--yes", "--json"], f.deps).catch(() => 1)
    expect(apiCalls(f.calls).some((call) => call.path.endsWith("/submit"))).toBe(false)
  })
})

describe("every leg is held to what was confirmed (hood-legs.ts)", () => {
  const signCount = <T extends { path: string }>(calls: T[]) => calls.filter((c) => c.path.endsWith("/sign")).length
  const approval = (data: string, to = token): Planned => ({ kind: "approval", leg: leg(7, to, data) })
  const sellData = v3Sell(token, AMOUNT, hoodTee)
  const buyData = v3Buy(token, AMOUNT, hoodTee)
  const v4SellData = v4Direct({ token, zeroForOne: false, amountIn: AMOUNT })
  const trade = (to: string, data: string = sellData, value = "0", nonce = 8): Planned => ({
    kind: "trade",
    leg: leg(nonce, to, data, value),
  })
  const fee = (to = treasury, data = "0x", value = "5000", nonce = 9): Planned => ({
    kind: "feeTransfer",
    leg: leg(nonce, to, data, value),
  })
  const curveSell = (amount = AMOUNT, minimum = 123456n) => `${CURVE_SELL_SELECTOR}${word(amount)}${word(minimum)}`
  const usdgFee = (recipient: string, amount: bigint) =>
    fee(HOOD_USDG_ADDRESS, bytesToHex(encodeErc20Transfer(recipient, amount)), "0")

  const honest: Array<[string, Planned[], string[], FixtureOptions]> = [
    [
      "a v4 sell: Permit2 approve, Permit2's grant to the Universal Router, the router, the fee",
      [
        approval(approveData(HOOD_PERMIT2)),
        { kind: "permit2Approval", leg: leg(8, HOOD_PERMIT2, permit2Data(HOOD_V4_UNIVERSAL_ROUTER)) },
        trade(HOOD_V4_UNIVERSAL_ROUTER, v4SellData, "0", 9),
        fee(treasury, "0x", "5000", 10),
      ],
      sellArgs(),
      {},
    ],
    [
      "a sell through the aggregator",
      [
        approval(approveData(HOOD_KYBER_ROUTER)),
        trade(HOOD_KYBER_ROUTER, kyberSwap({ srcToken: token, dstReceiver: hoodTee, amount: AMOUNT })),
        fee(),
      ],
      sellArgs(),
      {},
    ],
    [
      "a curve sell to the curve the registry names",
      [approval(approveData(tokenCurve)), trade(tokenCurve, curveSell()), fee()],
      sellArgs(),
      { venue: "curve" },
    ],
    [
      "a curve buy paying the curve its ETH",
      [
        trade(tokenCurve, `${CURVE_BUY_SELECTOR}${word(123456n)}`, AMOUNT.toString(), 7),
        fee(treasury, "0x", "5000", 8),
      ],
      buyArgs(),
      { venue: "curve" },
    ],
    [
      "a sell for USDG whose fee is a USDG transfer to the treasury",
      [
        approval(approveData(router)),
        trade(
          router,
          v3Multicall([
            v3Single({ tokenIn: token, tokenOut: HOOD_USDG_ADDRESS, recipient: hoodTee, amountIn: AMOUNT }),
          ]),
        ),
        usdgFee(treasury, 5000n),
      ],
      ["swap", token, "USDG", ...sellArgs().slice(3)],
      {},
    ],
    [
      "a fee to the treasury the chain names, when the build names none",
      [approval(approveData(router)), trade(router), fee()],
      sellArgs(),
      { feeTreasury: null },
    ],
  ]
  for (const [name, legs, argv, options] of honest)
    test(`honest: ${name} signs every leg`, async () => {
      const f = await fixture({ legs, ...options })
      expect(await run(argv, f.deps)).toBe(0)
      expect(signCount(f.calls)).toBe(legs.length)
    })

  // [name, legs, argv, fixture options, legs signed before the refusal]
  const refused: Array<[string, Planned[], string[], FixtureOptions, number]> = [
    [
      "a v3 buy of a different output token",
      [trade(router, v3Buy(attacker, AMOUNT, hoodTee), AMOUNT.toString(), 7)],
      buyArgs(),
      {},
      0,
    ],
    [
      "a v3 sell with an unwrap minimum below the quote",
      [
        approval(approveData(router)),
        trade(
          router,
          v3Multicall([
            v3Single({
              tokenIn: token,
              tokenOut: HOOD_WETH_ADDRESS,
              recipient: "0x0000000000000000000000000000000000000002",
              amountIn: AMOUNT,
            }),
            v3Unwrap(hoodTee, 123455n),
          ]),
        ),
      ],
      sellArgs(),
      {},
      1,
    ],
    [
      "a v4 sell with a TAKE_ALL minimum below the quote",
      [
        trade(
          HOOD_V4_UNIVERSAL_ROUTER,
          v4Direct({ token, zeroForOne: false, amountIn: AMOUNT, takeMinimum: 123455n }),
          "0",
          7,
        ),
      ],
      sellArgs(),
      {},
      0,
    ],
    [
      "the Kyber attacker source-receiver reproduction",
      [
        trade(
          HOOD_KYBER_ROUTER,
          kyberSwap({
            srcToken: token,
            dstToken: attacker,
            dstReceiver: hoodTee,
            amount: AMOUNT,
            srcReceivers: [attacker],
            minimum: 0n,
          }),
          "0",
          7,
        ),
      ],
      sellArgs(),
      {},
      0,
    ],
    [
      "a base swap whose minimum is below its build floor",
      [
        trade(
          HOOD_KYBER_ROUTER,
          kyberSwap({ dstReceiver: hoodTee, amount: 5n * 10n ** 17n, minimum: 98n }),
          "500000000000000000",
          4,
        ),
      ],
      ["swap", "ETH", "USDG", "--amount", "0.5", "--client-trade-id", "hood-2", "--yes", "--json"],
      {},
      0,
    ],
    [
      "a curve sell using the net floor instead of the pre-fee floor",
      [approval(approveData(tokenCurve)), trade(tokenCurve, curveSell(AMOUNT, 123456n - 5000n))],
      sellArgs(),
      { venue: "curve" },
      1,
    ],
    [
      "a curve buy with a zero minimum",
      [trade(tokenCurve, `${CURVE_BUY_SELECTOR}${word(0n)}`, AMOUNT.toString(), 7)],
      buyArgs(),
      { venue: "curve" },
      0,
    ],
    ["an approval to an unknown spender", [approval(approveData(attacker)), trade(router), fee()], sellArgs(), {}, 0],
    [
      "an approval for more than the input",
      [approval(approveData(router, AMOUNT + 1n)), trade(router), fee()],
      sellArgs(),
      {},
      0,
    ],
    [
      "an approval of another token",
      [approval(approveData(router), HOOD_USDG_ADDRESS), trade(router), fee()],
      sellArgs(),
      {},
      0,
    ],
    [
      "an approval leg that is an ERC-20 transfer",
      [approval(bytesToHex(encodeErc20Transfer(attacker, AMOUNT))), trade(router), fee()],
      sellArgs(),
      {},
      0,
    ],
    [
      "an approval on an ETH buy",
      [approval(approveData(router)), trade(router, buyData, "1"), fee()],
      buyArgs(),
      {},
      0,
    ],
    ["a trade leg to an unknown address", [approval(approveData(router)), trade(attacker), fee()], sellArgs(), {}, 1],
    [
      "a sell's trade leg carrying ETH",
      [approval(approveData(router)), trade(router, "0xabcdef", "1"), fee()],
      sellArgs(),
      {},
      1,
    ],
    [
      "a buy's trade leg carrying more than the input",
      [trade(router, buyData, (AMOUNT + 1n).toString(), 7)],
      buyArgs(),
      {},
      0,
    ],
    [
      "a Permit2 grant to another spender",
      [
        approval(approveData(HOOD_PERMIT2)),
        { kind: "permit2Approval", leg: leg(8, HOOD_PERMIT2, permit2Data(attacker)) },
        trade(HOOD_V4_UNIVERSAL_ROUTER, v4SellData, "0", 9),
      ],
      sellArgs(),
      {},
      1,
    ],
    ["a fee leg to an attacker", [approval(approveData(router)), trade(router), fee(attacker)], sellArgs(), {}, 2],
    [
      "a fee leg carrying more than the quoted fee",
      [approval(approveData(router)), trade(router), fee(treasury, "0x", "5001")],
      sellArgs(),
      {},
      2,
    ],
    [
      "a fee leg to the treasury the build named, when the chain names another",
      [approval(approveData(router)), trade(router), fee(attacker)],
      sellArgs(),
      { feeTreasury: attacker },
      2,
    ],
    [
      "a fee leg when the RPC cannot read the chain's treasury",
      [approval(approveData(router)), trade(router), fee()],
      sellArgs(),
      { chainTreasury: "error" },
      2,
    ],
    [
      "a fee leg to a treasury the chain no longer names",
      [approval(approveData(router)), trade(router), fee()],
      sellArgs(),
      { chainTreasury: attacker },
      2,
    ],
    [
      "a USDG fee transferred to an attacker",
      [
        approval(approveData(router)),
        trade(
          router,
          v3Multicall([
            v3Single({ tokenIn: token, tokenOut: HOOD_USDG_ADDRESS, recipient: hoodTee, amountIn: AMOUNT }),
          ]),
        ),
        usdgFee(attacker, 5000n),
      ],
      ["swap", token, "USDG", ...sellArgs().slice(3)],
      {},
      2,
    ],
    [
      "a fee leg on a base swap, which carries none",
      [trade(HOOD_KYBER_ROUTER, ethToUsdg, "500000000000000000", 4), fee(treasury, "0x", "1", 5)],
      ["swap", "ETH", "USDG", "--amount", "0.5", "--client-trade-id", "hood-2", "--yes", "--json"],
      {},
      1,
    ],
    [
      "a curve approval to a contract the registry does not name",
      [approval(approveData(attacker)), trade(attacker, curveSell()), fee()],
      sellArgs(),
      { venue: "curve" },
      0,
    ],
    [
      "a curve trade when the registry names no curve for the token",
      [trade(tokenCurve, `${CURVE_BUY_SELECTOR}${word(123456n)}`, AMOUNT.toString(), 7)],
      buyArgs(),
      { venue: "curve", registeredCurve: null },
      0,
    ],
    [
      "a curve sell of more than the input",
      [approval(approveData(tokenCurve)), trade(tokenCurve, curveSell(AMOUNT + 1n)), fee()],
      sellArgs(),
      { venue: "curve" },
      1,
    ],
    [
      "a v3 sell of another token than the one confirmed",
      [approval(approveData(router)), trade(router, v3Sell(HOOD_USDG_ADDRESS, AMOUNT, hoodTee)), fee()],
      sellArgs(),
      {},
      1,
    ],
    [
      "a v3 sell of a larger amount than the one confirmed",
      [approval(approveData(router)), trade(router, v3Sell(token, AMOUNT * 5n, hoodTee)), fee()],
      sellArgs(),
      {},
      1,
    ],
    [
      "a v3 sell that pays another recipient",
      [approval(approveData(router)), trade(router, v3Sell(token, AMOUNT, attacker)), fee()],
      sellArgs(),
      {},
      1,
    ],
    [
      "a v3 swap straight to another recipient",
      [
        approval(approveData(router)),
        trade(
          router,
          v3Multicall([
            v3Single({ tokenIn: token, tokenOut: HOOD_WETH_ADDRESS, recipient: attacker, amountIn: AMOUNT }),
          ]),
        ),
        fee(),
      ],
      sellArgs(),
      {},
      1,
    ],
    [
      "a v3 swap left in the router with no unwrap to the wallet",
      [
        approval(approveData(router)),
        trade(
          router,
          v3Multicall([
            v3Single({
              tokenIn: token,
              tokenOut: HOOD_WETH_ADDRESS,
              recipient: "0x0000000000000000000000000000000000000002",
              amountIn: AMOUNT,
            }),
            v3Unwrap(attacker),
          ]),
        ),
        fee(),
      ],
      sellArgs(),
      {},
      1,
    ],
    [
      "a v3 buy of another input token than WETH",
      [
        trade(
          router,
          v3Multicall([
            v3Single({ tokenIn: token, tokenOut: HOOD_WETH_ADDRESS, recipient: hoodTee, amountIn: AMOUNT }),
            v3Refund(),
          ]),
          AMOUNT.toString(),
          7,
        ),
      ],
      buyArgs(),
      {},
      0,
    ],
    [
      "a v4 sell of a larger amount than the one confirmed",
      [
        approval(approveData(HOOD_PERMIT2)),
        { kind: "permit2Approval", leg: leg(8, HOOD_PERMIT2, permit2Data(HOOD_V4_UNIVERSAL_ROUTER)) },
        trade(HOOD_V4_UNIVERSAL_ROUTER, v4Direct({ token, zeroForOne: false, amountIn: AMOUNT * 5n }), "0", 9),
      ],
      sellArgs(),
      {},
      2,
    ],
    [
      "a v4 call this check does not decode",
      [
        approval(approveData(HOOD_PERMIT2)),
        { kind: "permit2Approval", leg: leg(8, HOOD_PERMIT2, permit2Data(HOOD_V4_UNIVERSAL_ROUTER)) },
        trade(HOOD_V4_UNIVERSAL_ROUTER, v4Raw("0x0a", ["0x"]), "0", 9),
      ],
      sellArgs(),
      {},
      2,
    ],
    [
      "a Kyber swap of another token than the one confirmed",
      [
        approval(approveData(HOOD_KYBER_ROUTER)),
        trade(HOOD_KYBER_ROUTER, kyberSwap({ srcToken: HOOD_USDG_ADDRESS, dstReceiver: hoodTee, amount: AMOUNT })),
        fee(),
      ],
      sellArgs(),
      {},
      1,
    ],
    [
      "a Kyber swap of a larger amount than the one confirmed",
      [
        approval(approveData(HOOD_KYBER_ROUTER)),
        trade(HOOD_KYBER_ROUTER, kyberSwap({ srcToken: token, dstReceiver: hoodTee, amount: AMOUNT * 5n })),
        fee(),
      ],
      sellArgs(),
      {},
      1,
    ],
    [
      "a Kyber swap that pays another recipient",
      [
        approval(approveData(HOOD_KYBER_ROUTER)),
        trade(HOOD_KYBER_ROUTER, kyberSwap({ srcToken: token, dstReceiver: attacker, amount: AMOUNT, simple: true })),
        fee(),
      ],
      sellArgs(),
      {},
      1,
    ],
    [
      "a Kyber swap with a fee receiver",
      [
        approval(approveData(HOOD_KYBER_ROUTER)),
        trade(
          HOOD_KYBER_ROUTER,
          kyberSwap({
            srcToken: token,
            dstReceiver: hoodTee,
            amount: AMOUNT,
            feeReceivers: [attacker],
            feeAmounts: [1n],
          }),
        ),
        fee(),
      ],
      sellArgs(),
      {},
      1,
    ],
    [
      "a router call with calldata this check does not decode",
      [approval(approveData(HOOD_KYBER_ROUTER)), trade(HOOD_KYBER_ROUTER, "0xabcdef"), fee()],
      sellArgs(),
      {},
      1,
    ],
    [
      "a DEX router named on the curve venue",
      [approval(approveData(router)), trade(router), fee()],
      sellArgs(),
      { venue: "curve" },
      0,
    ],
  ]
  for (const [name, legs, argv, options, signed] of refused)
    test(`refused before signing: ${name}`, async () => {
      const f = await fixture({ legs, ...options })
      expect(await run(argv, f.deps)).toBe(1)
      const failure = lastJson(f.stdout.text)
      expect(failure.code).toBe("INVALID_RESPONSE")
      expect(String(failure.message)).toContain("does not match what this operation confirmed; nothing was signed")
      expect(signCount(f.calls)).toBe(signed)
    })
})

describe("candle swap <token> <the curve's ERC-20 quote>: a sell into the curve's own quote", () => {
  const stock = toChecksumAddress("0x322f0929c4625ed5bad873c95208d54e1c003b2d")
  const stockArgs = ["swap", token, stock, ...sellArgs().slice(3)]
  const stockFee = (to: string, recipient = treasury, amount = 5000n): Planned => ({
    kind: "feeTransfer",
    leg: leg(9, to, bytesToHex(encodeErc20Transfer(recipient, amount)), "0"),
  })
  const legs = (fee: Planned): Planned[] => [
    { kind: "approval", leg: leg(7, token, approveData(tokenCurve)) },
    { kind: "trade", leg: leg(8, tokenCurve, `${CURVE_SELL_SELECTOR}${word(AMOUNT)}${word(123456n)}`) },
    fee,
  ]
  const settled = { venue: "curve", settles: stock.toLowerCase(), quoteDecimals: 18 }
  const signCount = <T extends { path: string }>(calls: T[]) => calls.filter((c) => c.path.endsWith("/sign")).length

  test("names no quoteAsset, holds every leg to the stock, pays the fee in the stock and records it", async () => {
    const recorded: string[] = []
    const f = await fixture({
      legs: legs(stockFee(stock)),
      ...settled,
      appendEvmRecord: async (entry) => {
        recorded.push(entry.token)
        return { appended: true, notice: "" }
      },
    })
    expect(await run(stockArgs, f.deps)).toBe(0)
    expect(signCount(f.calls)).toBe(3)
    const build = f.calls.find((call) => call.path === "/api/v1/trade/agent/build")
    expect(build?.body).toMatchObject({ mint: token, side: "sell" })
    expect(build?.body && "quoteAsset" in build.body).toBe(false)
    expect(recorded).toContain(stock)
    expect(recorded).toContain(token)
  })

  test("a fee leg in USDG, in another token or to another recipient is refused before it is signed", async () => {
    for (const fee of [
      stockFee(HOOD_USDG_ADDRESS),
      stockFee(toChecksumAddress("0x9999999999999999999999999999999999999999")),
      stockFee(stock, toChecksumAddress("0x9999999999999999999999999999999999999999")),
      stockFee(stock, treasury, 5001n),
    ]) {
      const f = await fixture({ legs: legs(fee), ...settled })
      expect(await run(stockArgs, f.deps)).toBe(1)
      expect(lastJson(f.stdout.text).code).toBe("INVALID_RESPONSE")
      expect(signCount(f.calls)).toBe(2)
    }
  })

  test("a curve that settles in anything but the named token is refused before anything is built", async () => {
    const f = await fixture({ legs: legs(stockFee(stock)), venue: "curve", settles: "eth", quoteDecimals: 18 })
    expect(await run(stockArgs, f.deps)).toBe(1)
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("PAIR_UNSUPPORTED")
    expect(String(failure.message)).toContain(`settles in eth, not ${stock}`)
    expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
  })

  test("decimals that disagree with the token's own are refused before anything is built", async () => {
    const f = await fixture({ legs: legs(stockFee(stock)), ...settled, quoteDecimals: 6 })
    expect(await run(stockArgs, f.deps)).toBe(1)
    expect(lastJson(f.stdout.text).code).toBe("INVALID_RESPONSE")
    expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
  })
})

describe("Phase 4b helpers", () => {
  test("plannedLegKinds recovers the send order from the first leg, the count and the fee", () => {
    expect(plannedLegKinds("approval", 3, true)).toEqual(["approval", "trade", "feeTransfer"])
    expect(plannedLegKinds("approval", 4, true)).toEqual(["approval", "permit2Approval", "trade", "feeTransfer"])
    expect(plannedLegKinds("permit2Approval", 3, true)).toEqual(["permit2Approval", "trade", "feeTransfer"])
    expect(plannedLegKinds("trade", 1, false)).toEqual(["trade"])
    expect(plannedLegKinds("trade", 3, true)).toBeUndefined()
  })

  test("signedTransactionCovers accepts a signature over the leg and refuses one over any other field", () => {
    const tx = {
      chainId: 4663n,
      nonce: 7n,
      maxPriorityFeePerGas: 1_000_000n,
      maxFeePerGas: 2_000_000_000n,
      gas: 120_000n,
      to: router,
      value: 0n,
      data: hexToBytes("0xabcdef"),
    }
    expect(signedTransactionCovers(signTransaction(tx, teeSecret).raw, tx)).toBe(true)
    expect(signedTransactionCovers(signTransaction(tx, otherSecret).raw, tx)).toBe(true)
    for (const changed of [
      { ...tx, nonce: 8n },
      { ...tx, gas: 120_001n },
      { ...tx, maxFeePerGas: 1n },
      { ...tx, maxPriorityFeePerGas: 2n },
      { ...tx, value: 1n },
      { ...tx, to: treasury },
      { ...tx, data: hexToBytes("0xabcdee") },
      { ...tx, chainId: 1n },
    ])
      expect(signedTransactionCovers(signTransaction(changed, teeSecret).raw, tx)).toBe(false)
    expect(signedTransactionCovers(hexToBytes("0x01"), tx)).toBe(false)
  })

  test("the reserve floor counts USDG, WETH, the traded token and one extra transfer, deduped", () => {
    const fee = 1_000_000_000n
    const floor = sweepReserveFloor(fee, [token, HOOD_USDG_ADDRESS.toUpperCase().replace("0X", "0x")])
    expect(floor.erc20Transfers).toBe(4)
    expect(floor.wei).toBe((65_000n * 4n + 21_000n) * fee * 2n)
    expect(sweepReserveFloor(fee).erc20Transfers).toBe(3)
  })

  test("drift: the reserve constants and WETH match the server's (packages/shared, apps/api)", () => {
    const root = join(import.meta.dir, "..", "..", "..", "..")
    const reserveFile = join(root, "apps", "api", "src", "lib", "hood-gas-reserve.ts")
    const dexFile = join(root, "packages", "shared", "src", "hood-dex.ts")
    // A standalone export of this package (the public agentic mirror) has neither file.
    if (!existsSync(reserveFile) || !existsSync(dexFile)) return
    const reserve = readFileSync(reserveFile, "utf8")
    expect(reserve).toContain(
      `ERC20_TRANSFER_GAS = ${ERC20_TRANSFER_GAS.toLocaleString("en-US").replaceAll(",", "_")}n`,
    )
    expect(reserve).toContain(`ETH_TRANSFER_GAS = ${ETH_TRANSFER_GAS.toLocaleString("en-US").replaceAll(",", "_")}n`)
    expect(reserve).toContain(`RESERVE_FEE_MULTIPLIER = ${RESERVE_FEE_MULTIPLIER}n`)
    expect(reserve).toContain(`RESERVE_EXTRA_ERC20_TRANSFERS = ${RESERVE_EXTRA_ERC20_TRANSFERS}`)
    expect(readFileSync(dexFile, "utf8")).toContain(`HOOD_WETH = "${HOOD_WETH_ADDRESS}"`)
  })
})

// BE-500 (R4.6): the Hood TEE path refuses locally too, before any EVM read or build.
describe("TEE limits on Hood: only the server decides", () => {
  const caps = { SOL: false, USDC: false, CNDL: false, ETH: false, USDG: false }
  test("a buy with ETH and no limits set goes on to the build", async () => {
    const f = await fixture({ readiness: { txLimit: false, rawCaps: caps }, legs: buyLegs })
    expect(await run(buyArgs(), f.deps)).toBe(0)
    expect(builds(f.calls)).toHaveLength(1)
  })
})

test("embedded ETH to USDG builds and confirms on swap rail, with no execute probe or relay", async () => {
  const f = await fixture({ rows: [], embedded: { evm: hoodEmbedded } })
  expect(await run(["swap", "ETH", "USDG", "--amount", "0.1", "--yes", "--json"], f.deps)).toBe(0)
  expect(f.calls.find((call) => call.path === "/api/v1/agent/swap/build")?.body?.payer).toEqual({ type: "main" })
  expect(f.calls.find((call) => call.path === "/api/v1/agent/swap/submit")?.body).toMatchObject({ swapId: "swap-1" })
  expect(f.calls.some((call) => call.path.endsWith("/sign") || call.path === "/api/v1/trade/agent/execute")).toBe(false)
  expect(f.stderr.text).toContain("settled")
})

describe("BE-3360: Hood TEE --wait", () => {
  const operation = (status: string, legs: Array<{ kind: string; status: string }>, extra = {}) => ({
    success: true,
    operation: { operationId: "op-1", status, plannedLegCount: 2, legs, ...extra },
  })
  const trade = { kind: "trade", status: "landed" }
  const fee = { kind: "feeTransfer", status: "landed" }
  const pending = operation("active", [trade, { ...fee, status: "broadcast" }])
  const complete = operation("completed", [trade, fee])
  const reads = (calls: Array<{ path: string }>) => calls.filter((c) => c.path.includes("/hood-tee/operations/"))

  test("waits for both legs and prints exactly the operation-status response", async () => {
    const f = await fixture({ legs: buyLegs, operationReads: [pending, complete] })
    expect(await run(buyArgs(["--wait"]), f.deps)).toBe(0)
    expect(JSON.parse(f.stdout.text)).toEqual(complete)
    expect(reads(f.calls)).toHaveLength(2)
    expect(f.calls.filter((c) => c.path.endsWith("/submit"))).toHaveLength(2)
    expect(f.calls.filter((c) => c.path.endsWith("/sign"))).toHaveLength(2)
    expect(await run(["swap", "status", "--operation", "op-1", "--json"], { ...f.deps, stdout: createCapture() })).toBe(
      0,
    )
  })

  test("base-pair swap --wait uses its sequenced operation on the swap rail", async () => {
    const f = await fixture({
      legs: [{ kind: "trade", leg: leg(4, HOOD_KYBER_ROUTER, ethToUsdg, "500000000000000000") }],
    })
    expect(
      await run(
        ["swap", "ETH", "USDG", "--amount", "0.5", "--client-trade-id", "hood-2", "--wait", "--yes", "--json"],
        f.deps,
      ),
    ).toBe(0)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ operation: { status: "completed", plannedLegCount: 1 } })
    expect(f.calls.filter((c) => c.path.endsWith("/submit")).map((c) => c.path)).toEqual(["/api/v1/agent/swap/submit"])
  })

  test.each([operation("completed", [trade, { ...fee, status: "broadcast" }]), operation("completed", [trade])])(
    "completed parent cannot hide an unfinished or missing fee leg",
    async (result) => {
      const f = await fixture({ operationReads: [result] })
      expect(await run(["swap", "status", "--operation", "op-1", "--wait", "--json"], f.deps)).toBe(3)
      expect(JSON.parse(f.stdout.text)).toEqual(result)
    },
  )

  test("a status response for another operation is refused", async () => {
    const f = await fixture({
      operationReads: [{ ...complete, operation: { ...complete.operation, operationId: "other" } }],
    })
    expect(await run(["swap", "status", "--operation", "op-1", "--wait", "--json"], f.deps)).toBe(3)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ code: "HOOD_WAIT_UNAVAILABLE" })
  })

  test("an uncertain fee is followed by reads only, without resubmitting", async () => {
    const f = await fixture({ legs: buyLegs, outcomes: ["land", "unconfirmed"], operationReads: [pending, complete] })
    expect(await run(buyArgs(["--wait"]), f.deps)).toBe(0)
    expect(JSON.parse(f.stdout.text)).toEqual(complete)
    expect(f.calls.filter((c) => c.path.endsWith("/submit"))).toHaveLength(2)
    expect(reads(f.calls)).toHaveLength(2)
  })

  test("timeout preserves the pending operation and exits 3 with a status hint", async () => {
    const f = await fixture({ legs: buyLegs, outcomes: ["land", "unconfirmed"], operationReads: [pending] })
    const start = f.deps.now()
    expect(await run(buyArgs(["--wait"]), f.deps)).toBe(3)
    expect(f.deps.now() - start).toBe(600_000)
    expect(JSON.parse(f.stdout.text)).toEqual(pending)
    expect(f.stderr.text).toContain("Still not final after ten minutes")
    expect(f.stderr.text).toContain("candle bridge status --operation op-1")
    expect(f.calls.filter((c) => c.path.endsWith("/submit"))).toHaveLength(2)
  })

  test.each([
    [
      "reverted trade",
      ["revert"],
      operation("failed", [
        { ...trade, status: "failed" },
        { ...fee, status: "planned" },
      ]),
      1,
    ],
    ["reverted fee", ["land", "revert"], operation("failed", [trade, { ...fee, status: "failed" }]), 3],
  ] as const)("%s has the matching exit code and final operation", async (_name, outcomes, result, exit) => {
    const f = await fixture({ legs: buyLegs, outcomes: [...outcomes], operationReads: [result] })
    expect(await run(buyArgs(["--wait"]), f.deps)).toBe(exit)
    expect(JSON.parse(f.stdout.text)).toEqual(result)
    expect(reads(f.calls)).toHaveLength(1)
  })

  test("a failed status with an unresolved guard is still followed, never called successful", async () => {
    const guarded = operation("failed", [trade, { ...fee, status: "broadcast" }], { guard: { recoveryRequired: true } })
    const f = await fixture({ operationReads: [guarded] })
    expect(await run(["swap", "status", "--operation", "op-1", "--wait", "--json"], f.deps)).toBe(3)
    expect(JSON.parse(f.stdout.text)).toEqual(guarded)
    expect(f.calls.every((c) => c.body === undefined)).toBe(true)
  })

  test("a read failure after sending exits 3 and preserves the operation id and local evidence", async () => {
    const f = await fixture({ legs: buyLegs, outcomes: ["land", "unconfirmed"], operationReads: ["unavailable"] })
    expect(await run(buyArgs(["--wait"]), f.deps)).toBe(3)
    expect(JSON.parse(f.stdout.text)).toMatchObject({
      code: "HOOD_WAIT_UNAVAILABLE",
      details: { operationId: "op-1", legKind: "feeTransfer" },
    })
    expect(f.stdout.text).toContain("candle bridge status --operation op-1")
  })

  test("replaying an existing client id follows its operation without building or signing", async () => {
    const f = await fixture({ legs: buyLegs, operationReads: [pending, complete] })
    expect(await run(buyArgs(), f.deps)).toBe(0)
    const count = f.calls.length
    const stdout = createCapture()
    expect(await run(buyArgs(["--wait"]), { ...f.deps, stdout })).toBe(0)
    expect(JSON.parse(stdout.text)).toEqual(complete)
    expect(f.calls.slice(count).every((c) => c.body === undefined)).toBe(true)
  })

  test("embedded --wait refuses before building and names how to follow", async () => {
    const f = await fixture({ rows: [], embedded: { evm: hoodEmbedded } })
    expect(await run(buyArgs(["--wait"]), f.deps)).toBe(2)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ code: "USAGE" })
    expect(f.stdout.text).toContain("a Hood TEE swap reads by its operationId")
    expect(builds(f.calls)).toHaveLength(0)
  })
})

describe("BE-3369 (BE-3361 B3): preview before confirmation, and swap cancel", () => {
  const writes = <T extends { path: string }>(calls: T[]) =>
    calls.filter((call) => /\/(preview|build|sign|submit|cancel)$/.test(call.path)).map((call) => call.path)
  const noYes = (args: string[]) => args.filter((arg) => arg !== "--yes")

  test("T20: no TTY and no --yes: only the preview runs, CONFIRMATION_REQUIRED, nothing built or held", async () => {
    const f = await fixture({ legs: buyLegs })
    f.deps.isTTY.stdin = false
    expect(await run(noYes(buyArgs()), f.deps)).toBe(1)
    expect(writes(f.calls)).toEqual(["/api/v1/trade/agent/preview"])
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("CONFIRMATION_REQUIRED")
    expect(failure.details).toEqual({ walletHeld: false, clientTradeId: "hood-1" })
    expect(JSON.stringify(failure)).not.toContain("operationId")
    expect(String(failure.message)).toContain("Nothing was built; the wallet is not held.")
    // The quote was shown before the refusal, from the preview.
    expect(humanText(f.stderr.text)).toContain(humanText("Legs, signed one at a time: trade, fee"))
    // Nothing was claimed locally either: the same id confirms and builds on the next run.
    f.deps.isTTY.stdin = true
    expect(await run(buyArgs(), f.deps)).toBe(0)
    expect(builds(f.calls)).toHaveLength(1)
  })

  test("T20: the preview body is the build body without clientTradeId, and holds no operation", async () => {
    const f = await fixture()
    f.deps.isTTY.stdin = false
    await run(noYes(sellArgs()), f.deps)
    const preview = f.calls.find((call) => call.path === "/api/v1/trade/agent/preview")?.body
    expect(preview).toEqual({
      chain: "hood",
      mint: token,
      side: "sell",
      quoteAsset: "eth",
      amountRaw: AMOUNT.toString(),
      maxSlippageBps: 50,
      payer: { type: "linked", linkedWalletId: "hood-tee" },
    })
  })

  test("T21: --yes previews, then builds with the same clientTradeId and the previewed bounds, then runs the legs", async () => {
    const f = await fixture({ legs: buyLegs })
    expect(await run(buyArgs(), f.deps)).toBe(0)
    expect(writes(f.calls)).toEqual([
      "/api/v1/trade/agent/preview",
      "/api/v1/trade/agent/build",
      "/api/v1/agent/wallets/hood-tee/sign",
      "/api/v1/trade/agent/submit",
      "/api/v1/agent/wallets/hood-tee/sign",
      "/api/v1/trade/agent/submit",
    ])
    expect(builds(f.calls)[0]?.body).toMatchObject({
      clientTradeId: "hood-1",
      acceptMinOutRaw: "123456",
      acceptFeeBps: 100,
    })
    const result = lastJson(f.stdout.text)
    expect(result.operationId).toBe("op-1")
    expect((result.landedLegs as Array<{ kind: string }>).map((l) => l.kind)).toEqual(["trade", "feeTransfer"])
  })

  test("T21: an ETH to USDG swap previews on the swap rail and confirms its bounds on the swap build", async () => {
    const f = await fixture({
      legs: [{ kind: "trade", leg: leg(4, HOOD_KYBER_ROUTER, ethToUsdg, "500000000000000000") }],
    })
    expect(
      await run(["swap", "ETH", "USDG", "--amount", "0.5", "--client-trade-id", "hood-2", "--yes", "--json"], f.deps),
    ).toBe(0)
    expect(writes(f.calls).slice(0, 2)).toEqual(["/api/v1/agent/swap/preview", "/api/v1/agent/swap/build"])
    const preview = f.calls.find((call) => call.path === "/api/v1/agent/swap/preview")?.body
    expect(preview).not.toHaveProperty("clientTradeId")
    expect(preview).toMatchObject({ from: "ETH", to: "USDG", amountRaw: "500000000000000000" })
    expect(builds(f.calls)[0]?.body).toMatchObject({ clientTradeId: "hood-2", acceptMinOutRaw: "99", acceptFeeBps: 0 })
  })

  test("T22: an API without the preview builds, then cancels the unconfirmed operation on decline", async () => {
    const f = await fixture({ preview: "missing", prompt: "n" })
    expect(await run(noYes(sellArgs()), f.deps)).toBe(5)
    expect(writes(f.calls)).toEqual([
      "/api/v1/trade/agent/preview",
      "/api/v1/trade/agent/build",
      "/api/v1/agent/hood-tee/operations/op-1/cancel",
    ])
    // The legacy build carries no accept bound: there was no preview to bind it to.
    expect(builds(f.calls)[0]?.body).not.toHaveProperty("acceptMinOutRaw")
    const result = lastJson(f.stdout.text)
    expect(result).toMatchObject({ status: "cancelled", operationId: "op-1", walletHeld: false, released: true })
    expect(f.stderr.text).toContain("Operation op-1 was cancelled; the wallet is not held.")
  })

  test("T22: legacy CONFIRMATION_REQUIRED cancels the operation it just built", async () => {
    const f = await fixture({ preview: "missing" })
    f.deps.isTTY.stdin = false
    expect(await run(noYes(sellArgs()), f.deps)).toBe(1)
    expect(writes(f.calls).at(-1)).toBe("/api/v1/agent/hood-tee/operations/op-1/cancel")
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("CONFIRMATION_REQUIRED")
    expect(failure.details).toMatchObject({ operationId: "op-1", walletHeld: false, released: true })
  })

  test("T22: legacy decline on an API without cancel prints today's note: the operation holds the wallet", async () => {
    const f = await fixture({ preview: "missing", cancel: "missing", prompt: "n" })
    expect(await run(noYes(sellArgs()), f.deps)).toBe(5)
    const result = lastJson(f.stdout.text)
    expect(result).toMatchObject({ operationId: "op-1", walletHeld: true, walletHeldUntil: 10_000 })
    expect(f.stderr.text).toContain("holds this wallet until")
    expect(f.stderr.text).toContain("WALLET_BUSY")
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })

  test("T22: legacy decline where cancel refuses names the refusal and the hold", async () => {
    const f = await fixture({
      preview: "missing",
      cancel: { status: 409, error: { code: "NOT_CANCELLABLE", message: "A leg was already sent" } },
      prompt: "n",
    })
    expect(await run(noYes(sellArgs()), f.deps)).toBe(5)
    const result = lastJson(f.stdout.text)
    expect(result).toMatchObject({
      walletHeld: true,
      walletHeldUntil: 10_000,
      cancelRefused: { code: "NOT_CANCELLABLE" },
    })
    expect(humanText(f.stderr.text)).toContain(humanText("cancel answered NOT_CANCELLABLE (A leg was already sent)."))
  })

  test("T23: a held wallet exits WALLET_BUSY with no prompt and prints the cancel command", async () => {
    let prompted = false
    const f = await fixture({
      preview: {
        wallet: {
          held: true,
          operationId: "op-7",
          expiresAt: 1_800_000,
          cancelCommand:
            "candle bridge cancel --operation op-7 (CLI 0.14.0 and older: candle swap cancel --operation op-7)",
        },
      },
    })
    f.deps.promptLine = async () => {
      prompted = true
      return "y"
    }
    expect(await run(noYes(sellArgs()), f.deps)).toBe(1)
    expect(prompted).toBe(false)
    expect(writes(f.calls)).toEqual(["/api/v1/trade/agent/preview"])
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("WALLET_BUSY")
    expect(failure.suggestion).toBe(
      "If nobody confirmed it, release it with candle bridge cancel --operation op-7; it refuses if a leg may have been signed.",
    )
    expect(failure.details).toMatchObject({
      walletHeld: true,
      operationId: "op-7",
      cancelCommand: "candle bridge cancel --operation op-7",
    })
  })

  test("T23: a guarded wallet names its status command and offers no cancel", async () => {
    const f = await fixture({
      preview: {
        wallet: {
          held: true,
          guarded: true,
          operationId: "op-8",
          statusCommand: "candle swap status --operation op-8",
        },
      },
    })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(writes(f.calls)).toEqual(["/api/v1/trade/agent/preview"])
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("WALLET_BUSY")
    expect(String(failure.message)).toContain("may have been broadcast")
    expect(failure.suggestion).toBe("Read: candle swap status --operation op-8")
    expect(JSON.stringify(failure)).not.toContain("swap cancel")
  })

  test("a preview with too little gas exits GAS_INSUFFICIENT before the prompt, holding nothing", async () => {
    const f = await fixture({
      preview: {
        gas: {
          ok: false,
          shortfallWei: "1000",
          requiredWei: "3000",
          reserveWei: "500",
          balanceWei: "2000",
        },
      },
    })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(writes(f.calls)).toEqual(["/api/v1/trade/agent/preview"])
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("GAS_INSUFFICIENT")
    expect(failure.details).toMatchObject({ shortfallWei: "1000", walletHeld: false })
  })

  const shortGas = { ok: false, shortfallWei: "1000", requiredWei: "3000", reserveWei: "500", balanceWei: "2000" }

  test("insufficient gas on a held wallet keeps the hold, the cancel command and the gas facts", async () => {
    const f = await fixture({
      preview: {
        gas: shortGas,
        wallet: {
          held: true,
          operationId: "op-7",
          expiresAt: 1_800_000,
          cancelCommand:
            "candle bridge cancel --operation op-7 (CLI 0.14.0 and older: candle swap cancel --operation op-7)",
        },
      },
    })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(writes(f.calls)).toEqual(["/api/v1/trade/agent/preview"])
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("WALLET_BUSY")
    expect(String(failure.message)).toContain("short by")
    expect(failure.suggestion).toContain("release it with candle bridge cancel --operation op-7;")
    expect(failure.suggestion).not.toContain("swap cancel")
    expect(failure.details).toMatchObject({
      walletHeld: true,
      operationId: "op-7",
      shortfallWei: "1000",
      balanceWei: "2000",
    })
  })

  test("insufficient gas on a guarded wallet keeps the guard, the warning and the status command", async () => {
    const f = await fixture({
      preview: {
        gas: shortGas,
        wallet: {
          held: true,
          guarded: true,
          operationId: "op-8",
          statusCommand: "candle swap status --operation op-8",
        },
      },
    })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("WALLET_BUSY")
    expect(String(failure.message)).toContain("Do not repeat the trade")
    expect(failure.suggestion).toBe("Read: candle swap status --operation op-8")
    expect(failure.details).toMatchObject({
      walletHeld: true,
      guarded: true,
      statusCommand: "candle swap status --operation op-8",
      shortfallWei: "1000",
    })
    expect(JSON.stringify(failure)).not.toContain("swap cancel")
  })

  test("a malformed build response after the hold still carries the cancel command and signs nothing", async () => {
    const f = await fixture({ buildQuote: { minOutRaw: "invalid" } })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(f.calls.some((call) => /\/sign$/.test(call.path))).toBe(false)
    const failure = lastJson(f.stdout.text)
    expect(failure.details).toMatchObject({
      operationId: "op-1",
      cancelCommand: "candle bridge cancel --operation op-1",
    })
  })

  test("T25: QUOTE_MOVED on the confirmed build prints both numbers, exits 1 and signs nothing", async () => {
    const f = await fixture({
      buildRefusal: {
        status: 409,
        error: {
          code: "QUOTE_MOVED",
          message: "The quote changed; preview and confirm the new numbers",
          retryable: true,
          expectedOutRaw: "120000",
          minOutRaw: "110000",
          feeBps: 100,
        },
      },
    })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(f.calls.some((call) => /\/(sign|cancel)$/.test(call.path))).toBe(false)
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("QUOTE_MOVED")
    expect(failure.message).toContain(
      "Minimum received 0.000000000000123456 ETH -> 0.000000000000110000 ETH; tier fee 100 -> 100 bps.",
    )
    expect(failure.details).toEqual({
      previewed: { minOutRaw: "123456", feeBps: 100, expectedOutRaw: "130000" },
      current: { minOutRaw: "110000", feeBps: 100, expectedOutRaw: "120000" },
    })
  })

  test("T25: a build that comes back worse than the preview is cancelled and never signed", async () => {
    const f = await fixture({ buildQuote: { minOutRaw: "100000" } })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(writes(f.calls)).toEqual([
      "/api/v1/trade/agent/preview",
      "/api/v1/trade/agent/build",
      "/api/v1/agent/hood-tee/operations/op-1/cancel",
    ])
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("QUOTE_MOVED")
    expect(String(failure.message)).toContain("worse quote")
    expect(failure.details).toMatchObject({ operationId: "op-1", walletHeld: false, released: true })
  })

  test("a refusal after the confirmed build and before any signature names the cancel command", async () => {
    // The trade leg names a router this machine does not pin, so its check refuses it before signing.
    const f = await fixture({
      legs: [{ kind: "trade", leg: leg(8, attacker, v3Sell(token, AMOUNT, hoodTee)) }],
    })
    expect(await run(sellArgs(), f.deps)).toBe(1)
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
    const failure = lastJson(f.stdout.text)
    expect(failure.code).toBe("INVALID_RESPONSE")
    expect(failure.suggestion).toContain("candle bridge cancel --operation op-1")
    expect(failure.details).toMatchObject({ cancelCommand: "candle bridge cancel --operation op-1" })
  })

  describe("T24: candle bridge cancel, which replaced candle swap cancel", () => {
    const cancelArgs = (extra: string[] = []) => ["bridge", "cancel", "--operation", "op-1", ...extra]

    test("cancelled: exit 0, one line, and the server's answer in JSON", async () => {
      const f = await fixture()
      expect(await run(cancelArgs(), f.deps)).toBe(0)
      expect(f.stdout.text).toBe("Operation op-1 released; nothing was signed.\n")
      const g = await fixture()
      expect(await run(cancelArgs(["--json"]), g.deps)).toBe(0)
      expect(lastJson(g.stdout.text)).toMatchObject({
        status: "cancelled",
        operationId: "op-1",
        retiredClaims: 1,
        message: "Operation op-1 released; nothing was signed.",
      })
      expect(writes(g.calls)).toEqual(["/api/v1/agent/hood-tee/operations/op-1/cancel"])
    })

    test("unchanged: exit 0 and the status the operation ended with", async () => {
      const f = await fixture({ cancel: { unchanged: true, status: "expired" } })
      expect(await run(cancelArgs(), f.deps)).toBe(0)
      expect(f.stdout.text).toBe("Operation op-1 already ended (expired).\n")
    })

    test("MAY_BE_SIGNED: exit 3, not released, do not repeat the trade", async () => {
      const f = await fixture({
        cancel: {
          status: 409,
          error: { code: "MAY_BE_SIGNED", message: "server words", stage: "may_be_signed", safeAction: "read_status" },
        },
      })
      expect(await run(cancelArgs(["--json"]), f.deps)).toBe(3)
      const failure = lastJson(f.stdout.text)
      expect(failure.code).toBe("MAY_BE_SIGNED")
      expect(failure.message).toBe(
        "A leg of op-1 may have been signed. Not released. Do not repeat the trade. Read: candle bridge status --operation op-1.",
      )
      expect(failure.details).toMatchObject({ stage: "may_be_signed", operationId: "op-1" })
    })

    for (const code of [
      "NOT_CANCELLABLE",
      "CANCEL_UNSUPPORTED",
      "NOT_OPERATION_OWNER",
      "OPERATION_NOT_FOUND",
      "PROOF_INCOMPLETE",
    ]) {
      test(`${code}: exit 1 with the server's message`, async () => {
        const f = await fixture({
          cancel: {
            status: code === "OPERATION_NOT_FOUND" ? 404 : 409,
            error: { code, message: `refused \u001b[31m${code}` },
          },
        })
        expect(await run(cancelArgs(["--json"]), f.deps)).toBe(1)
        const failure = lastJson(f.stdout.text)
        expect(failure.code).toBe(code)
        // safeText: the server's control characters never reach the terminal.
        expect(failure.message).toBe(`refused  [31m${code}`)
      })
    }

    test("an API without cancel says so and changes nothing (exit 1)", async () => {
      const f = await fixture({ cancel: "missing" })
      expect(await run(cancelArgs(["--json"]), f.deps)).toBe(1)
      const failure = lastJson(f.stdout.text)
      expect(failure.code).toBe("CANCEL_UNAVAILABLE")
      expect(failure.message).toContain("30-minute window")
    })

    test("usage: --operation is required, and nothing is sent", async () => {
      for (const argv of [
        ["bridge", "cancel"],
        ["bridge", "cancel", "op-1"],
        ["bridge", "cancel", "--operation", "bad id"],
      ]) {
        const f = await fixture()
        expect(await run([...argv, "--json"], f.deps)).toBe(2)
        expect(lastJson(f.stdout.text).message).toBe("Usage: candle bridge cancel --operation <operationId>")
        expect(f.calls).toEqual([])
      }
    })

    test("help lists cancel", async () => {
      const f = await fixture()
      expect(await run(["help", "bridge"], f.deps)).toBe(0)
      expect(f.stdout.text).toContain("cancel --operation <operationId>")
    })
  })
})

/**
 * Surface roles 3b, invariant 2: a Hood agent-wallet trade through `candle mcp` that its client
 * cancels stops before its first leg is signed and releases the hold its build took, the way a
 * declined confirmation does; once a leg is signed it finishes every leg and records as before.
 */
describe("3b: a cancelled candle mcp call on a Hood agent wallet", () => {
  const sell = { wallet: "hood", mint: token, side: "sell", amount: "0.01", clientTradeId: "hood-cancel" }
  /** Aborts `cancel` as the request to `path` answers, then lets the cancellation reach the server. */
  function cancelAt(f: Awaited<ReturnType<typeof fixture>>, path: (path: string) => boolean, cancel: AbortController) {
    const inner = f.deps.fetch
    f.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await inner(input, init)
      if (!cancel.signal.aborted && path(new URL(String(input)).pathname)) {
        cancel.abort()
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return response
    }) as typeof fetch
  }

  test("cancelled after the build: no leg is signed or sent, and the hold is released", async () => {
    const f = await fixture()
    const cancel = new AbortController()
    cancelAt(f, (path) => path === "/api/v1/trade/agent/build", cancel)
    const mcp = await candleMcpClient(f.deps)
    const outcomes = mcp.outcomes()
    try {
      await expect(mcp.call("candle_trade", sell, cancel.signal)).rejects.toThrow()
      const outcome = await outcomes[0]
      expect(outcome?.exitCode).toBe(5)
      const answer = JSON.parse(outcome?.output.trim().split("\n").at(-1) ?? "{}")
      expect(answer).toMatchObject({
        ok: false,
        code: "CANCELLED",
        clientTradeId: "hood-cancel",
        details: { operationId: "op-1", walletHeld: false, released: true },
      })
      expect(answer.message).toContain("Nothing was signed. Operation op-1 was cancelled; the wallet is not held.")
    } finally {
      await mcp.close()
    }
    expect(f.calls.filter((call) => call.path.endsWith("/sign"))).toEqual([])
    expect(f.calls.filter((call) => call.path.endsWith("/submit"))).toEqual([])
    expect(f.calls.filter((call) => call.path.endsWith("/cancel")).map((call) => call.path)).toEqual([
      "/api/v1/agent/hood-tee/operations/op-1/cancel",
    ])
  })

  test("cancelled while its first leg is being signed: every leg is sent and the trade records", async () => {
    const f = await fixture()
    const cancel = new AbortController()
    cancelAt(f, (path) => path.endsWith("/sign"), cancel)
    const mcp = await candleMcpClient(f.deps)
    const outcomes = mcp.outcomes()
    try {
      await expect(mcp.call("candle_trade", sell, cancel.signal)).rejects.toThrow()
      expect((await outcomes[0])?.exitCode).toBe(0)
    } finally {
      await mcp.close()
    }
    expect(f.calls.filter((call) => call.path === "/api/v1/trade/agent/submit")).toHaveLength(3)
    expect(f.calls.filter((call) => call.path.endsWith("/cancel"))).toEqual([])
    const saved = readFileSync(
      join(
        f.deps.env.CANDLE_CONFIG_DIR as string,
        "operations",
        readdirSync(join(f.deps.env.CANDLE_CONFIG_DIR as string, "operations"))[0] as string,
      ),
      "utf8",
    )
    expect(JSON.parse(saved)).toMatchObject({ id: "hood-cancel", operationId: "op-1" })
  })
})
