/** Remote trading only: the P-256 authorization key approves a Candle-built relay request.
 * This module never opens a vault or handles a Solana or EVM private key. */
import { createHash, sign } from "node:crypto"
import { type FileHandle, mkdir, open, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { keccak_256 } from "@noble/hashes/sha3"
import { base58 } from "@scure/base"
import { z } from "zod"
import { apiRequest } from "./client"
import type { CommandContext } from "./deps"
import { resolveApiKey } from "./deps"
import {
  checkEvmAddress,
  type EvmTransaction,
  HOOD_CHAIN_ID,
  HOOD_USDG_ADDRESS,
  HOOD_USDG_DECIMALS,
  HOOD_WETH_ADDRESS,
  hexToBytes,
  NATIVE_DECIMALS,
  quantity,
  sameEvmAddress,
  signedTransactionCovers,
} from "./evm-lite"
import { activeSigner, localSignerFor, readSigner, type SignerView } from "./key-signers"
import type { RefusalFacts } from "./render"
import { openSolanaClient, rateLimitedMessage, rateLimitedSuggestion, type SolanaClient } from "./solana-endpoint"
import type { SolanaRpcError } from "./solana-lite"
import { ownerOf, recoveryLine, repairLine, type WalletOwner } from "./wallet-owner"

/**
 * BE-2674 (R28): the exit code for a user decline. A confirmation prompt answered with anything
 * but the confirming word (or a typed confirm refused) exits this, not 1, so a script can tell
 * "the user cancelled, nothing was sent" from a refusal. One code everywhere a user declines.
 */
export const CANCELLED_EXIT = 5 as const

export class TradingError extends Error {
  /** A fix the failure envelope carries beside the message, when there is one (BE-355, D3, D4). */
  readonly suggestion?: string
  /**
   * 1 for every refusal, as always. 3 when the transaction may still land, or did, and nothing is
   * re-sent: a rate limit after a signature (BE-355, D4), or a submit the server answered with
   * `stage: "unconfirmed"` or, for a token trade, `"executed"` (BE-1397). `tradingFailure` returns it.
   * 5 when the user declined a confirmation (BE-2674, R28: `CANCELLED_EXIT`): nothing was sent.
   */
  readonly exitCode: 1 | 3 | 5
  /**
   * Facts the `--json` envelope carries beside the message (Phase 4b, D4): the sequenced
   * operation's id, the legs that landed, and an uncertain leg's hash. The message says the same.
   */
  readonly details?: Record<string, unknown>
  /** The API's own refusal facts (limit, retryable, retryAfterMs, uiHint), when a perps request kept them. */
  readonly refusal?: RefusalFacts
  constructor(
    public code: string,
    message: string,
    opts: {
      suggestion?: string
      exitCode?: 1 | 3 | 5
      details?: Record<string, unknown>
      refusal?: RefusalFacts
    } = {},
  ) {
    super(message)
    this.suggestion = opts.suggestion
    this.exitCode = opts.exitCode ?? 1
    this.details = opts.details
    if (opts.refusal) this.refusal = opts.refusal
  }
}

/** A call `candle mcp` ran that its MCP client cancelled before anything was signed (surface roles 3b). */
export class SignCancelled extends TradingError {
  /** `retry` says what sending it again does; by default, that its id is spent. */
  constructor(
    retry = "Its id is spent: a retry with it reads how it was left and sends nothing, so send again under a new id.",
    details?: Record<string, unknown>,
  ) {
    super(
      "CANCELLED",
      `The MCP client cancelled this call before anything was signed; nothing was signed or sent. ${retry}`,
      { exitCode: CANCELLED_EXIT, ...(details ? { details } : {}) },
    )
  }
}

/**
 * Surface roles 3b: the MCP request's cancellation, for an agent-wallet call `candle mcp` runs.
 * `pass` runs just before every request that signs or sends. Until the first one it refuses once the
 * request is cancelled, so the call signs and sends nothing; from the first one on it never refuses,
 * because a signature may then exist, and the call must finish and record as it always has.
 */
export class SignGate {
  #passed = false
  constructor(private readonly cancelled: AbortSignal) {}
  pass(retry?: string): void {
    if (this.#passed) return
    if (this.cancelled.aborted) throw new SignCancelled(retry)
    this.#passed = true
  }
  /** Cancelled with nothing signed yet: a plan of several writes builds no further step. */
  get stopped(): boolean {
    return !this.#passed && this.cancelled.aborted
  }
}

/** Before every request that signs, or has Candle sign and send, for this command's operation. */
export function beforeSigning(ctx: CommandContext, retry?: string): void {
  ctx.signGate?.pass(retry)
}
export type Json = Record<string, unknown>
const feeSchema = z.object({ bps: z.number().finite().nonnegative(), feeRaw: z.string().regex(/^\d+$/) }).passthrough()
const risksSchema = z.array(z.object({ mint: z.string(), message: z.string() }).passthrough())
const artifactSchema = z.object({
  venue: z.string(),
  quoteSource: z.string().optional(),
  priceImpactPct: z.string().nullable().optional(),
  tokenRisks: risksSchema.default([]),
  transactionBase64: z.string().optional(),
  quoteAsset: z.string().optional(),
  quoteDecimals: z.number().int().nonnegative().optional(),
})
export const swapBuildSchema = z.object({
  status: z.literal("built"),
  minOutRaw: z.string().regex(/^\d+$/),
  fee: feeSchema,
  expiresAt: z.number().finite(),
  artifacts: artifactSchema.optional(),
  venue: z.string().optional(),
  priceImpactPct: z.string().nullable().optional(),
  tokenRisks: risksSchema.default([]),
  transactionsBase64: z.array(z.string()).optional(),
  swapId: z.string().optional(),
  recipient: z.string().optional(),
})
export const launchBuildSchema = z.object({
  transaction: z.string().min(1),
  maxDebitLamports: z.string().regex(/^\d+$/),
  expiresAt: z.number().finite(),
  fee: feeSchema.optional(),
  // BE-2599: the fee wallet the build recorded, and why; the quote names it.
  feeWallet: z.string().optional(),
  feeWalletSource: z.string().optional(),
})
const walletSchema = z.object({
  id: z.string(),
  address: z.string(),
  label: z.string().optional(),
  chain: z.string(),
  active: z.boolean(),
  allowLaunch: z.boolean(),
  privyWalletId: z.string().optional(),
  /** Key signers (5.3): the wallet's owner quorum. Absent from an API that predates it. */
  signerQuorumId: z.string().optional(),
  /** SWAR-136 F1: who owns it across the account. Absent from an API that predates it; read through `ownerOf`. */
  owner: z.unknown().optional(),
})
const walletPageSchema = z.object({
  keyPrefix: z.string().optional(),
  scopes: z.array(z.string()),
  privyAppId: z.string().nullable(),
  page: z.array(walletSchema),
  isDone: z.boolean(),
  continueCursor: z.string().nullable().optional(),
})
/** `GET /wallets/embedded`: the account's own launch wallets, per chain (`evm` is the Hood one, Phase 4b D6). */
export const embeddedSchema = z
  .object({
    // BE-501 / BE-503 (R5.10): whether THIS key may spend the embedded wallet. An older API omits
    // it, which means allowed, the rule the server applies to a key row without the field.
    embeddedWalletPermission: z.enum(["allowed", "denied"]).optional().catch(undefined),
    wallets: z
      .object({
        solana: z.object({ address: z.string() }).passthrough().nullable().optional(),
        evm: z.object({ address: z.string() }).passthrough().nullable().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()
export const operationSchema = z.object({ job: z.object({ status: z.string() }).passthrough() }).passthrough()
/** Ember Phase 3 PR D (BE-315, R4): the LP build routes' response, `POST /agent/lp/{add,remove,claim}/build`. */
const lpAmountSchema = z.object({ mint: z.string(), raw: z.string().regex(/^\d+$/), decimals: z.number().int() })
export const lpBuildSchema = z.object({
  build: z
    .object({
      action: z.enum(["add", "remove", "claim"]),
      pool: z.string(),
      position: z.string(),
      transaction: z.string().min(1),
      walletAddress: z.string(),
      signature: z.string().optional(),
    })
    .passthrough(),
  preview: z
    .object({
      amounts: z.array(lpAmountSchema).default([]),
      tokenRisks: risksSchema.default([]),
      warnings: z.array(z.string()).default([]),
      candleFeeBps: z.number().optional(),
    })
    .passthrough()
    .nullable(),
  replay: z.boolean().optional(),
})
export const lpPositionsSchema = z.object({
  positions: z.array(
    z
      .object({
        position: z.string(),
        pool: z.string(),
        tokens: z.array(
          z
            .object({
              mint: z.string(),
              decimals: z.number().int(),
              amountRaw: z.string(),
              unclaimedFeesRaw: z.string(),
              valueUsd: z.number().nullable().optional(),
            })
            .passthrough(),
        ),
        poolShare: z.number().optional(),
        valueUsd: z.number().nullable().optional(),
      })
      .passthrough(),
  ),
})
export interface QuoteDisplay {
  intent?: string
  wallet?: string
  venue?: string
  priceImpactPct?: string | null
  /** Absent where no tier fee is known before the legs run (a Hood TEE launch, Phase 4b-2). */
  fee?: z.infer<typeof feeSchema>
  minimumReceived: string
  maxDebitLamports?: string
  tokenRisks: z.infer<typeof risksSchema>
  /** Phase 4b (D6): a Hood TEE quote names every leg, the gas estimate and the reserve before confirmation. */
  legs?: string[]
  gas?: string
  reserve?: string
  /** Ember 4c (R1): a bridge names where it lands, Relay's own fees and time, and that Candle charges none. */
  destination?: string
  candleFee?: string
  relayFees?: string
  estimatedTime?: string
  /** BE-1721: an atomic TEE launch's ceiling on what the wallet spends across every leg, SOL plus the quote asset. */
  maxLoss?: string
  /** BE-2519: a Solana launch's fee wallet, chosen or defaulted, said in one line before the confirm. */
  feeWallet?: string
  /** BE-3673: said in one line before the confirm when the order was placed with --hide. */
  hidden?: string
}
/** The one line a `--hide` order's quote carries. */
export const HIDDEN_QUOTE_LINE = "this order will not appear in the public activity stream"
/**
 * BE-3673 (design 5.6): `--hide` fails closed. An API that predates the flag, or has it switched
 * off, would never hide the order; it must not be signed, executed or reported as hidden. The API
 * answers a build, dry run or one-shot with `hide: true` when it stored the order as hidden
 * (`streamHidden` is the stored name and is accepted too). Anything else is a refusal.
 */
export function hideEchoed(body: unknown): boolean {
  if (body === null || typeof body !== "object") return false
  const record = body as Record<string, unknown>
  return record.hide === true || record.streamHidden === true
}
export function assertHideEchoed(body: unknown, wanted: boolean, stage = "build"): void {
  if (!wanted || hideEchoed(body)) return
  throw new TradingError(
    "HIDE_NOT_CONFIRMED",
    `--hide was asked for, but the server's ${stage} response did not confirm the order is hidden (no hide: true echo). This Candle deployment may predate --hide or have it off. Nothing was signed or sent by this check; if an order was already placed it is NOT hidden. Remove --hide to place a visible order.`,
    { details: { hide: false } },
  )
}
export const BASES: Record<string, { mint: string; decimals: number }> = {
  SOL: { mint: "So11111111111111111111111111111111111111112", decimals: 9 },
  USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
  CNDL: { mint: "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL", decimals: 6 },
}
export function baseAsset(value: string): string | undefined {
  return Object.keys(BASES).find((key) => key === value.toUpperCase() || BASES[key]?.mint === value)
}
export function solanaAsset(value: string): string {
  const base = baseAsset(value)
  if (base) return base
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value))
    throw new TradingError(
      "PAIR_UNSUPPORTED",
      "Use SOL, USDC, CNDL or a Solana mint on Solana, or ETH, USDG or a 0x token address on Hood.",
    )
  return value
}

/** Hood's base assets (Phase 4b, D6). ETH is native; USDG is an ERC-20 and also answers by address. */
export const HOOD_BASES: Record<string, { address: string | null; decimals: number }> = {
  ETH: { address: null, decimals: NATIVE_DECIMALS },
  USDG: { address: HOOD_USDG_ADDRESS, decimals: HOOD_USDG_DECIMALS },
}
export type TradeChain = "solana" | "hood"
/** One side of `candle swap`, with the chain it names. `asset` is a base symbol, a Solana mint, or a checksummed 0x token. */
export interface TradeAsset {
  chain: TradeChain
  asset: string
  base?: string
}

/**
 * D6: the assets decide the chain. A `0x...` address, `ETH` or `USDG` is Hood; a base58 mint,
 * `SOL`, `USDC` or `CNDL` is Solana. USDG named by its address is the base asset, not a token.
 */
export function classifyAsset(value: string): TradeAsset {
  const upper = value.toUpperCase()
  if (HOOD_BASES[upper]) return { chain: "hood", asset: upper, base: upper }
  if (/^0x/i.test(value)) {
    const checked = checkEvmAddress(value)
    if (!checked.ok)
      throw new TradingError("PAIR_UNSUPPORTED", `${safeText(value)} is not a Hood token: ${checked.reason}.`)
    if (sameEvmAddress(checked.address, HOOD_USDG_ADDRESS)) return { chain: "hood", asset: "USDG", base: "USDG" }
    return { chain: "hood", asset: checked.address }
  }
  const asset = solanaAsset(value)
  const base = baseAsset(asset)
  return { chain: "solana", asset, ...(base ? { base } : {}) }
}

/**
 * Both sides on one chain, or `CHAIN_MISMATCH` before anything is requested (D6, H7). A bridge pair
 * (Ember 4c, 4c-ED-2) never reaches this: `candle swap` routes it first.
 */
export function pairChain(from: TradeAsset, to: TradeAsset): TradeChain {
  if (from.chain !== to.chain)
    throw new TradingError(
      "CHAIN_MISMATCH",
      `${safeText(from.asset)} is on ${chainName(from.chain)} and ${safeText(to.asset)} is on ${chainName(to.chain)}; a swap stays on one chain, and only SOL or USDC and ETH or USDG bridge between them. Nothing was built.`,
    )
  return from.chain
}

export function chainName(chain: TradeChain): string {
  return chain === "hood" ? "Hood" : "Solana"
}

/**
 * The chain a `--wallet` value names by its shape alone, when that is certain: a 0x address is a
 * Hood wallet. Anything else says nothing before the listing, because a wallet id can look like a
 * base58 address.
 */
export function walletNameChain(name: string): TradeChain | undefined {
  // chain-lint-allowed: a stored wallet id carries no chain; the shape is the only certain signal until wallet records are keyed by chain
  return /^0x[0-9a-fA-F]{40}$/.test(name) ? "hood" : undefined
}

/** A wallet row's chain as the trade rails name it: the server's `evm` rows are Hood wallets. */
export function rowChain(row: { chain: string }): TradeChain | undefined {
  return row.chain === "solana" ? "solana" : row.chain === "evm" ? "hood" : undefined
}

export function chainMismatch(what: string, walletChain: TradeChain | undefined, chain: TradeChain): TradingError {
  return new TradingError(
    "CHAIN_MISMATCH",
    `${what} is a ${walletChain ? chainName(walletChain) : "non-trading-chain"} wallet and this operation is on ${chainName(chain)}. The wallet decides the chain: name ${chain === "hood" ? "ETH, USDG or a 0x token" : "SOL, USDC, CNDL or a Solana mint"}, or a ${chainName(chain)} wallet. Nothing was built.`,
  )
}
export function rawAmount(value: string, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18 || !/^\d+(\.\d+)?$/.test(value))
    throw new TradingError("INVALID_AMOUNT", "Use a positive decimal amount without exponent notation.")
  const [whole = "", fraction = ""] = value.split(".")
  if (fraction.length > decimals)
    throw new TradingError("INVALID_AMOUNT", `This asset supports ${decimals} decimal places.`)
  const raw = BigInt(whole + fraction.padEnd(decimals, "0"))
  if (raw <= 0n) throw new TradingError("INVALID_AMOUNT", "Amount must be greater than zero.")
  return raw.toString()
}
export function decimalAmount(raw: string, decimals: number): string {
  const digits = BigInt(raw)
    .toString()
    .padStart(decimals + 1, "0")
  return decimals ? `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}` : digits
}
export async function tradingKey(ctx: CommandContext): Promise<string> {
  const key = await resolveApiKey(ctx.deps, ctx.profile)
  if (!key)
    throw new TradingError(
      "API_KEY_REQUIRED",
      "Select the profile holding this TEE wallet's bound API key. A device/session cannot pay.",
    )
  return key
}
/**
 * BE-4461: a pre-sign or preflight refusal (`PRESIGN_SIMULATION_REFUSED`, or `SWAP_FAILED` with
 * `reason: "presign_refused"`) names the check that fired and why, the simulation's error and the
 * tail of its program logs, and whether a retry can help (a frozen account cannot). Kept on every
 * path so a `--json` caller reads them instead of parsing the message. The server redacts them.
 * Off the swap and broadcast paths a `shortfall` is kept too: a close-empty wallet that cannot pay
 * the fee names its address and the lamports it needs.
 */
const REFUSAL_EVIDENCE = ["reason", "refusal", "detail", "cause", "simulationError", "programLogs", "retryable"]
const SWAP_SUBMIT_EVIDENCE = [
  "field",
  "stage",
  "signature",
  "leg",
  "legs",
  "hashes",
  "evidenceStored",
  "terminal",
  ...REFUSAL_EVIDENCE,
]
const SWAP_BUILD_EVIDENCE = ["field", "stage", ...REFUSAL_EVIDENCE]
/** The token-trade calls that sign and broadcast, so the only ones whose refusal can name a stage. */
const TRADE_BROADCAST_PATHS = new Set(["/api/v1/trade/agent/execute", "/api/v1/trade/agent/submit"])
const TRADE_BROADCAST_EVIDENCE = ["field", "stage", "signature", "priorSignatures", ...REFUSAL_EVIDENCE]
/**
 * BE-1397: the two stages a token trade's refusal names when the trade is, or may be, on chain.
 * `unconfirmed` was broadcast and its outcome was not seen; `executed` landed and a later step
 * (the Hood fee leg) failed. Neither is a failed trade, so both are exit 3: a retry under a new
 * id would trade twice.
 */
export function mayHaveLanded(stage: unknown): boolean {
  return stage === "unconfirmed" || stage === "executed"
}
export async function request(ctx: CommandContext, key: string, path: string, body?: Json): Promise<Json> {
  const result = await apiRequest(path, {
    apiUrl: ctx.apiUrl,
    credentials: { apiKey: key },
    auth: "key",
    method: body ? "POST" : "GET",
    body,
    fetch: ctx.deps.fetch,
    env: ctx.deps.env,
  })
  if (!result.ok) {
    const raw = result.raw as { error?: Json } | null
    const error = raw?.error
    const details: Json = {}
    const kept =
      path === "/api/v1/agent/swap/submit"
        ? SWAP_SUBMIT_EVIDENCE
        : path === "/api/v1/agent/swap/build"
          ? SWAP_BUILD_EVIDENCE
          : TRADE_BROADCAST_PATHS.has(path)
            ? TRADE_BROADCAST_EVIDENCE
            : ["field", "shortfall", ...REFUSAL_EVIDENCE]
    for (const field of kept) {
      if (error?.[field] !== undefined) details[field] = error[field]
    }
    throw new TradingError(result.code ?? "REQUEST_FAILED", result.message, {
      ...(Object.keys(details).length ? { details } : {}),
      ...((path === "/api/v1/agent/swap/submit" && error?.stage === "unconfirmed") ||
      (TRADE_BROADCAST_PATHS.has(path) && mayHaveLanded(error?.stage))
        ? { exitCode: 3 as const }
        : {}),
    })
  }
  if (!result.body || typeof result.body !== "object")
    throw new TradingError("INVALID_RESPONSE", "Candle returned an invalid response.")
  return result.body as Json
}
export interface TradingWallet {
  id: string
  address: string
  privyWalletId: string
  appId: string
  signer: string
  /** The server's row chain. An `evm` wallet signs only sequenced Hood legs (Phase 4b, D4). */
  chain: "solana" | "evm"
  /** The scopes of the key that listed the wallet, when `tradingWallet` resolved it (BE-1721). */
  scopes?: string[]
}
type WalletRow = z.infer<typeof walletSchema>

/**
 * Every page of `/wallets/trading`, kept whole rather than filtered down to the caller's match.
 *
 * Keeping the full list is the point. The refusals below name what IS usable on this account, and
 * that answer cannot be assembled from a match that did not happen -- which is the same family of
 * problem as BE-242's truncated listing: the CLI knew and did not say.
 */
export type TradingWalletRow = WalletRow
export async function listTradingWallets(
  ctx: CommandContext,
  key: string,
  /** A scope the bound key must carry; omitted for a read that `requireAgentKey("any")` admits. */
  scope?: string,
): Promise<{ rows: WalletRow[]; appId: string; scopes: string[]; keyPrefix?: string }> {
  let cursor: string | undefined
  const rows: WalletRow[] = []
  const cursors = new Set<string>()
  let appId = ""
  let scopes: string[] = []
  let keyPrefix: string | undefined
  for (;;) {
    const response = walletPageSchema.parse(
      await request(ctx, key, `/api/v1/agent/wallets/trading${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),
    )
    if (scope !== undefined && !response.scopes?.includes(scope))
      throw new TradingError("SCOPE_MISSING", `The bound key needs ${scope}.`)
    appId = response.privyAppId ?? ""
    scopes = response.scopes
    keyPrefix = response.keyPrefix
    if (!Array.isArray(response.page))
      throw new TradingError("INVALID_RESPONSE", "Wallet discovery did not return a page.")
    rows.push(...response.page)
    if (response.isDone === true) break
    cursor = response.continueCursor ?? undefined
    if (!cursor || cursors.has(cursor)) throw new TradingError("INVALID_RESPONSE", "Wallet discovery did not complete.")
    cursors.add(cursor)
  }
  return { rows, appId, scopes, ...(keyPrefix !== undefined ? { keyPrefix } : {}) }
}

export function matchesName(row: WalletRow, name: string): boolean {
  return row.id === name || sameAddress(row.address, name) || row.label === name
}

/** How a TEE wallet is named back to someone who has to pick one: label first, then id and address. */
export function describeWallet(row: WalletRow): string {
  return `${row.label ? `${row.label} ` : ""}(${row.id}, ${row.address})`
}

function teeWalletList(rows: WalletRow[]): string {
  return rows.map(describeWallet).join("; ")
}

/**
 * `chain` is the operation's chain (D6). A wallet on another chain is refused as `CHAIN_MISMATCH`,
 * and that is the only chain refusal: an EVM TEE wallet is a payer for a Hood operation. Callers
 * that are Solana-only in 4b-1 (launch, LP, transfer) keep the default.
 */
export async function completeTradingWallet(
  ctx: CommandContext,
  row: WalletRow,
  appId: string,
  scope: string,
  chain: TradeChain = "solana",
  /** The key that listed the row, so a refusal can name whose signer owns it (5.3). */
  key?: { apiKey: string; keyPrefix?: string },
): Promise<TradingWallet> {
  const inspected = await inspectTradingWallet(ctx, row, appId, scope, chain, key, true)
  if (inspected.failures[0]) throw inspected.failures[0]
  return inspected.row as TradingWallet
}

export async function inspectTradingWallet(
  ctx: CommandContext,
  row: WalletRow,
  appId: string,
  scope: string,
  chain: TradeChain = "solana",
  /** The key that listed the row, so a refusal can name whose signer owns it (5.3). */
  key?: { apiKey: string; keyPrefix?: string },
  /** Real operations retain short circuit behavior, including their read/error order. */
  firstOnly = false,
): Promise<{ row?: TradingWallet; failures: TradingError[] }> {
  const failures: TradingError[] = []
  if (rowChain(row) !== chain) failures.push(chainMismatch(`TEE wallet ${describeWallet(row)}`, rowChain(row), chain))
  if (firstOnly && failures.length) return { failures }
  if (!row.active)
    failures.push(
      new TradingError("TEE_WALLET_INACTIVE", `The payer must be a verified-active ${chainName(chain)} TEE wallet.`),
    )
  if (firstOnly && failures.length) return { failures }
  if (scope === "launch:write" && row.allowLaunch !== true)
    failures.push(
      new TradingError(
        "LAUNCH_NOT_ALLOWED",
        `The account owner must turn on allowLaunch for wallet ${row.id}: run candle wallets allow-launch ${row.id} on a profile signed in with candle auth login. An agent key cannot.`,
      ),
    )
  if (firstOnly && failures.length) return { failures }
  if (!appId || !row.privyWalletId)
    failures.push(new TradingError("SIGNER_UNAVAILABLE", "The server did not return its relay public identifiers."))
  if (firstOnly && failures.length) return { failures }
  // Key signers (spec 2026-09-25-key-signers-design.md, 5.3): the local signer whose quorum is the
  // wallet's owner, a key signer of any key (a moving wallet still trades from the machine that
  // holds its source signer), else the legacy per-wallet signer.
  const signer = await localSignerFor(ctx.deps, row.id, row.signerQuorumId)
  if (!signer) failures.push(new TradingError("SIGNER_UNAVAILABLE", await signerUnavailableMessage(ctx, row, key)))
  if (failures.length || !signer || !row.privyWalletId) return { failures }
  return {
    failures,
    row: {
      id: row.id,
      address: row.address,
      privyWalletId: row.privyWalletId,
      appId,
      signer: signer.pem,
      chain: row.chain === "evm" ? "evm" : "solana",
    },
  }
}

/**
 * 5.3: `SIGNER_UNAVAILABLE` names what is missing, and since SWAR-136 it names the REAL owner. The
 * server's `owner` (read across every key's signers on the account) decides the text; the key's own
 * signer view carries it per wallet too, so the failure path needs no extra route. Only a wallet
 * whose owner is a per-wallet quorum is described as a signer "on the machine that promoted it".
 * An API that sends no `owner` keeps the older text, built from the bound key's signer alone.
 * Every case ends with the way out when the owning machine is gone.
 */
async function signerUnavailableMessage(
  ctx: CommandContext,
  row: WalletRow,
  key: { apiKey: string; keyPrefix?: string } | undefined,
): Promise<string> {
  const name = row.label ? `${row.label} (${row.id})` : row.id
  const recovery = recoveryLine(row)
  const fallback = `This machine does not hold the signer that owns wallet ${name}. Use the machine that enabled it.`
  // No recorded quorum: Candle cannot say who owns it, and never names a machine.
  if (!row.signerQuorumId) return `Candle cannot tell which signer owns wallet ${row.label ?? row.id}.\n${recovery}`
  if (key === undefined) {
    const known = ownerOf(row)
    return known ? ownerMessage(known, name, row, undefined, null) : `${fallback}\n${recovery}`
  }
  const read = await readSigner(ctx, "self", { apiKey: key.apiKey })
  if (!read.ok)
    return ownerOf(row)
      ? ownerMessage(ownerOf(row) as WalletOwner, name, row, key.keyPrefix, null)
      : `${fallback}\n${recovery}`
  const view = read.body as SignerView
  const prefix = view.keyPrefix ?? key.keyPrefix ?? "this key"
  const active = activeSigner(view)
  const owner = ownerOf(row) ?? viewOwner(view, row.id)
  if (owner) return ownerMessage(owner, name, row, prefix, active)
  if (active !== null && active.signerQuorumId === row.signerQuorumId) {
    return `Wallet ${name} is owned by key ${prefix}'s signer (${active.fingerprint}), which is on another machine. Trade it there, or run candle tee signer new --key ${prefix} here and move the wallets to it.\n${recovery}`
  }
  if (view.wallets?.moving?.some((wallet) => wallet.id === row.id)) {
    return `Wallet ${name} is owned by a previous signer of key ${prefix}, which this machine does not hold; run candle keys signer move ${prefix} on the machine that does.\n${recovery}`
  }
  return `${perWalletMessage(name, prefix, active)}\n${recovery}`
}

/** The `owner` the bound key's own signer view reports for a wallet, when the API sends one. */
function viewOwner(view: SignerView, walletId: string): WalletOwner | undefined {
  const wallets = [
    ...(view.wallets?.onSigner ?? []),
    ...(view.wallets?.legacy ?? []),
    ...(view.wallets?.moving ?? []),
    ...(view.wallets?.foreign ?? []),
  ]
  return ownerOf(wallets.find((wallet) => wallet.id === walletId))
}

function perWalletMessage(name: string, prefix: string, active: ReturnType<typeof activeSigner>): string {
  return `Wallet ${name} is owned by a signer this machine does not hold: its per-wallet signer is on the machine that promoted it${
    active !== null
      ? `. Run candle keys signer move ${prefix} there to move it onto key ${prefix}'s signer (${active.fingerprint})`
      : ""
  }.`
}

function ownerMessage(
  owner: WalletOwner,
  name: string,
  row: WalletRow,
  prefix: string | undefined,
  active: ReturnType<typeof activeSigner>,
): string {
  const recovery = recoveryLine(row)
  const home = prefix ?? "this key"
  if (owner.kind === "unknown")
    return `Candle cannot tell which signer owns wallet ${row.label ?? row.id}.\n${recovery}`
  if (owner.kind === "per-wallet") return `${perWalletMessage(name, home, active)}\n${recovery}`
  if (owner.keyPrefix !== prefix) {
    return `Wallet ${name} is owned by key ${owner.keyPrefix}'s signer ${owner.fingerprint}, which this machine does not hold. ${repairLine(home, owner)}\n${recovery}`
  }
  if (owner.state === "active") {
    return `Wallet ${name} is owned by key ${home}'s signer (${owner.fingerprint}), which is on another machine. Trade it there, or run candle tee signer new --key ${home} here and move the wallets to it.\n${recovery}`
  }
  return `Wallet ${name} is owned by a previous signer of key ${home}, which this machine does not hold; run candle keys signer move ${home} on the machine that does.\n${recovery}`
}
/**
 * Resolve one TEE wallet by id, address or label. The launch rail's resolver: a launch pays from a
 * TEE wallet with `allowLaunch`, and nothing else, so it stays narrow on purpose.
 *
 * `chain` is the operation's chain. `"any"` lets the wallet decide (Phase 4b-2, D6: `candle
 * launch` has no pair to read a chain from), so a Hood TEE wallet resolves as a Hood payer.
 *
 * Only its REFUSALS changed with BE-249. "Name exactly one TEE wallet" answered a question nobody
 * asked -- the caller knew they had to name one, they did not know which names existed. Both
 * refusals below now say.
 */
export async function tradingWallet(
  ctx: CommandContext,
  key: string,
  name: string,
  scope: string,
  chain: TradeChain | "any" = "solana",
): Promise<TradingWallet> {
  const { rows, appId, keyPrefix, scopes } = await listTradingWallets(ctx, key, scope)
  const matches = rows.filter((row) => matchesName(row, name))
  if (matches.length !== 1) {
    throw new TradingError(
      "TEE_WALLET_REQUIRED",
      matches.length > 1
        ? `"${name}" matches ${matches.length} TEE wallets on this key: ${teeWalletList(matches)}. Name one by id or address.`
        : rows.length === 0
          ? "This key has no TEE wallets bound to it. Enrol one, or select the profile whose key holds it."
          : `No TEE wallet on this key is called "${name}". Bound to this key: ${teeWalletList(rows)}.`,
    )
  }
  const row = matches[0] as WalletRow
  const wallet = await completeTradingWallet(
    ctx,
    row,
    appId,
    scope,
    chain === "any" ? (rowChain(row) ?? "solana") : chain,
    { apiKey: key, keyPrefix },
  )
  return { ...wallet, scopes }
}

/**
 * Who will pay for a `candle swap`, resolved across BOTH payer kinds the trade API accepts.
 *
 * The bug BE-249 is about lived here: this command only ever looked at `/wallets/trading`, which
 * is TEE-only by construction, so the account's embedded wallet -- which the API has always
 * accepted as `payer.type: "main"`, and which launches and one-shot swaps already use -- could not
 * be named at all, and the refusal insisted a TEE wallet was the only possible answer.
 *
 * `name` is optional. Omitted, this resolves when the account has exactly ONE payer of any kind:
 * a single-wallet account should not have to name the only wallet it has. With more than one, it
 * refuses and lists them, because guessing which wallet spends someone's money is not a default
 * worth having.
 */
export type SwapPayer =
  | { kind: "tee"; wallet: TradingWallet; scopes: string[] }
  /** The account's own embedded (main) wallet on the operation's chain. Candle holds its delegation and signs server-side. */
  | { kind: "embedded"; address: string; scopes: string[] }

/**
 * `scope` is what the bound key must carry for the rail the caller is on: `swap:write` for a swap
 * (the default), `transfer:write` for `candle transfer`. The key's whole scope list rides back on
 * the payer, so a caller can refuse a wallet its key cannot act on before anything is built.
 *
 * `chain` is the operation's chain (Phase 4b, D6). Without a name, the payer is the key's single
 * wallet ON THAT CHAIN: its TEE wallets there (EVM TEE wallets for Hood) and the account's
 * embedded wallet there. A named wallet is matched across every chain, so that naming a wallet on
 * the other chain answers `CHAIN_MISMATCH` rather than "not a wallet this account can pay from".
 */
export async function tradingPayer(
  ctx: CommandContext,
  key: string,
  name: string | undefined,
  scope = "swap:write",
  chain: TradeChain = "solana",
): Promise<SwapPayer> {
  const listing = await listTradingWallets(ctx, key, scope)
  const selected = await selectTradingPayer(ctx, key, name, listing, chain)
  if (selected.kind === "embedded") return selected
  const wallet = await completeTradingWallet(ctx, selected.row, listing.appId, scope, chain, {
    apiKey: key,
    keyPrefix: listing.keyPrefix,
  })
  return { kind: "tee", wallet, scopes: listing.scopes }
}

export type TradingWalletListing = Awaited<ReturnType<typeof listTradingWallets>>
export type PayerSelection = { kind: "tee"; row: TradingWalletRow } | Extract<SwapPayer, { kind: "embedded" }>

/**
 * `--wallet embedded`, in any case: the account's embedded wallet on the operation's chain, selected
 * exactly as its own address is. A TEE wallet whose id or label is that exact name still wins it.
 */
export function namesEmbeddedWallet(name: string): boolean {
  return name.toLowerCase() === "embedded"
}

/** Shared selection, without completion, so diagnostics can collect independent refusals. */
export async function selectTradingPayer(
  ctx: CommandContext,
  key: string,
  name: string | undefined,
  listing: TradingWalletListing,
  chain: TradeChain = "solana",
): Promise<PayerSelection> {
  const { rows, scopes, keyPrefix } = listing
  // Read even when a name was given: it is what lets a miss say "here is what you could have
  // meant" instead of naming only half the account.
  const discovered = embeddedSchema.parse(await request(ctx, key, "/api/v1/agent/wallets/embedded"))
  const wallets = discovered.wallets
  const embeddedOn: Record<TradeChain, string | undefined> = {
    solana: wallets?.solana?.address,
    hood: wallets?.evm?.address,
  }
  // R5.10: a key the owner denied the embedded wallet cannot pay from it, so it is not a payer
  // here: it is neither offered nor picked by default. Naming it still answers, with the refusal
  // and its fix, before anything is built.
  const denied = discovered.embeddedWalletPermission === "denied"
  const deniedAddress = denied ? embeddedOn[chain] : undefined
  const embedded = denied ? undefined : embeddedOn[chain]
  const onChain = rows.filter((row) => rowChain(row) === chain)
  const asEmbedded = (): PayerSelection => ({ kind: "embedded", address: embedded as string, scopes })
  const deniedError = () =>
    embeddedWalletNotPermitted(deniedAddress as string, keyPrefix, chain, onChain.map(describeWallet))
  const options = [
    ...onChain.map((row) => `TEE ${describeWallet(row)}`),
    ...(embedded ? [`embedded (${embedded})`] : []),
  ].join("; ")

  if (name === undefined) {
    if (onChain.length === 1 && !embedded) return { kind: "tee", row: onChain[0] as WalletRow }
    if (onChain.length === 0 && embedded) return asEmbedded()
    if (onChain.length === 0 && deniedAddress !== undefined) throw deniedError()
    throw new TradingError(
      "PAYER_REQUIRED",
      options.length === 0
        ? `This account has no ${chainName(chain)} wallet that can pay for this. Enrol a ${chainName(chain)} TEE wallet, or create an embedded wallet in the app.`
        : `Name the payer with --wallet. On ${chainName(chain)} this account can pay from: ${options}.`,
    )
  }

  const matches = rows.filter((row) => matchesName(row, name))
  if (matches.length === 1) return { kind: "tee", row: matches[0] as WalletRow }
  if (matches.length === 0) {
    const named = namesEmbeddedWallet(name) ? embeddedOn[chain] : name
    if (named === undefined)
      throw new TradingError(
        "AGENT_WALLET_MISSING",
        onChain.length === 0
          ? `This account has no embedded ${chainName(chain)} wallet, and no ${chainName(chain)} TEE wallet on this key: create an embedded wallet in the app, or enrol a ${chainName(chain)} TEE wallet.`
          : `This account has no embedded ${chainName(chain)} wallet. On ${chainName(chain)} it can pay from: ${options}.`,
      )
    if (embedded !== undefined && sameAddress(embedded, named)) return asEmbedded()
    if (deniedAddress !== undefined && sameAddress(deniedAddress, named)) throw deniedError()
    for (const other of Object.keys(embeddedOn) as TradeChain[]) {
      const address = embeddedOn[other]
      if (other !== chain && address !== undefined && sameAddress(address, named))
        throw chainMismatch(`The embedded wallet ${address}`, other, chain)
    }
  }
  throw new TradingError(
    "TEE_WALLET_REQUIRED",
    matches.length > 1
      ? `"${name}" matches ${matches.length} TEE wallets on this key: ${teeWalletList(matches)}. Name one by id or address.`
      : options.length === 0
        ? `"${name}" is not a wallet this account can pay from, and it has none on ${chainName(chain)}: enrol a TEE wallet, or create an embedded wallet in the app.`
        : `"${name}" is not a wallet this account can pay from. On ${chainName(chain)} it can pay from: ${options}.`,
  )
}

/**
 * The refusal `candle swap` / `candle transfer` give for a denied embedded wallet, before any build
 * (R5.10). The code and the first sentence are the server's own (`EMBEDDED_WALLET_NOT_PERMITTED`),
 * so a script sees the same answer whether the CLI or the API refused. The fix names both ways out.
 */
export function embeddedWalletNotPermitted(
  address: string,
  keyPrefix: string | undefined,
  chain: TradeChain,
  teeWallets: string[],
) {
  const prefix = keyPrefix ?? "<prefix>"
  const instead =
    teeWallets.length > 0
      ? `Name one of its ${chainName(chain)} TEE wallets with --wallet instead: ${teeWallets.join("; ")}.`
      : `It has no ${chainName(chain)} TEE wallet to pay from instead.`
  return new TradingError(
    "EMBEDDED_WALLET_NOT_PERMITTED",
    `This key may not use the account's embedded wallet (${address}). ${instead}`,
    {
      suggestion: `Trade a TEE wallet bound to this key, or have the owner allow the embedded wallet: candle keys update ${prefix} --embedded-wallet allow (device token), or in the web key manager.`,
    },
  )
}

/** An EVM address matches in either spelling; a Solana address only exactly. */
function sameAddress(a: string, b: string): boolean {
  return a === b || (/^0x/i.test(a) && /^0x/i.test(b) && sameEvmAddress(a, b))
}

export function authorizationSignature(
  wallet: Pick<TradingWallet, "appId" | "privyWalletId" | "signer">,
  transaction: string,
): { authorizationSignature: string; body: Json } {
  // All payload leaves are strings or the fixed integer 1. Insertion order below is RFC 8785
  // lexical order at every object level; tests compare these bytes to the existing SDK.
  const body = { method: "signTransaction", params: { encoding: "base64", transaction } }
  const payload = JSON.stringify({
    body,
    headers: { "privy-app-id": wallet.appId },
    method: "POST",
    url: `https://api.privy.io/v1/wallets/${wallet.privyWalletId}/rpc`,
    version: 1,
  })
  return { body, authorizationSignature: sign("sha256", Buffer.from(payload), wallet.signer).toString("base64") }
}
export async function relaySign(
  ctx: CommandContext,
  key: string,
  wallet: TradingWallet,
  transaction: string,
): Promise<string> {
  if (!transaction) throw new TradingError("INVALID_RESPONSE", "Candle returned no transaction to sign.")
  beforeSigning(ctx)
  const result = await request(
    ctx,
    key,
    `/api/v1/agent/wallets/${encodeURIComponent(wallet.id)}/sign`,
    authorizationSignature(wallet, transaction),
  )
  if (typeof result.signedTransaction !== "string" || result.encoding !== "base64")
    throw new TradingError("INVALID_RESPONSE", "The relay did not return a base64 signed transaction.")
  return result.signedTransaction
}
// ── Phase 4b (D4): EVM TEE legs, one at a time ────────────────────────────────────────────────

/** The `nextLeg` a sequenced build returns (D4): the server's nonce, gas and type-2 fees, signed as-is. */
const sequencedLegSchema = z.object({
  chainId: z.number().int(),
  nonce: z.number().int().nonnegative(),
  gas: z.string().regex(/^\d+$/),
  maxFeePerGas: z.string().regex(/^\d+$/),
  maxPriorityFeePerGas: z.string().regex(/^\d+$/),
  to: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/),
  value: z.string().regex(/^\d+$/),
})
export type SequencedLeg = z.infer<typeof sequencedLegSchema>
/**
 * A trade or base swap uses the first four; a launch `createCurve` then `feeTransfer`; a transfer
 * `transfer` (D4, D9); a bridge `approval` for USDG then `bridgeDeposit` (Ember 4c, 4c-ED-7).
 */
const legKindSchema = z.enum([
  "approval",
  "permit2Approval",
  "trade",
  "feeTransfer",
  "createCurve",
  "transfer",
  "bridgeDeposit",
])
export type LegKind = z.infer<typeof legKindSchema>
const landedLegSchema = z.object({ kind: z.string(), hash: z.string() }).passthrough()
export type LandedLeg = { kind: string; hash: string }
/** D4's envelope, under the discriminator the all-legs client never reads. */
export const sequencedSchema = z
  .object({
    mode: z.literal("sequenced"),
    operationId: z.string().min(1),
    legKind: legKindSchema,
    plannedLegCount: z.number().int().positive(),
    nextLeg: sequencedLegSchema,
    landedLegs: z.array(landedLegSchema).default([]),
    expiresAt: z.number().finite(),
  })
  .passthrough()
export type SequencedBody = z.infer<typeof sequencedSchema>

/**
 * `nextLeg` in Privy's `eth_signTransaction` wire shape (D4): the mapped fields, `type: 2` and
 * `from` set to the wallet, and no other key. Integers the wire carries as quantities go as hex
 * quantities, the SDK's encoding; the relay's claim hash normalizes them through `BigInt`, so a
 * hex quantity and the server's decimal string hash the same. Keys are in RFC 8785 lexical order,
 * which is the order `JSON.stringify` writes and Privy canonicalizes to.
 */
export function evmLegWire(wallet: Pick<TradingWallet, "address">, leg: SequencedLeg): Json {
  return {
    chain_id: leg.chainId,
    data: leg.data,
    from: wallet.address,
    gas_limit: quantity(BigInt(leg.gas)),
    max_fee_per_gas: quantity(BigInt(leg.maxFeePerGas)),
    max_priority_fee_per_gas: quantity(BigInt(leg.maxPriorityFeePerGas)),
    nonce: leg.nonce,
    to: leg.to,
    type: 2,
    value: quantity(BigInt(leg.value)),
  }
}

/**
 * The relay authorization for one EVM TEE leg. Same payload as `authorizationSignature`, with the
 * real method: the body names `eth_signTransaction`, never Solana's `signTransaction` (D6).
 */
export function evmAuthorizationSignature(
  wallet: TradingWallet,
  leg: SequencedLeg,
): { authorizationSignature: string; body: Json } {
  const body = { method: "eth_signTransaction", params: { transaction: evmLegWire(wallet, leg) } }
  const payload = JSON.stringify({
    body,
    headers: { "privy-app-id": wallet.appId },
    method: "POST",
    url: `https://api.privy.io/v1/wallets/${wallet.privyWalletId}/rpc`,
    version: 1,
  })
  return { body, authorizationSignature: sign("sha256", Buffer.from(payload), wallet.signer).toString("base64") }
}

function legTransaction(leg: SequencedLeg): EvmTransaction {
  return {
    chainId: BigInt(leg.chainId),
    nonce: BigInt(leg.nonce),
    maxPriorityFeePerGas: BigInt(leg.maxPriorityFeePerGas),
    maxFeePerGas: BigInt(leg.maxFeePerGas),
    gas: BigInt(leg.gas),
    to: leg.to,
    value: BigInt(leg.value),
    data: hexToBytes(leg.data),
  }
}

/**
 * Relay-sign one sequenced leg. The answer must be a raw type-2 transaction over exactly this leg
 * (`signedTransactionCovers`); anything else is refused before it is posted anywhere.
 */
export async function relaySignEvmLeg(
  ctx: CommandContext,
  key: string,
  wallet: TradingWallet,
  leg: SequencedLeg,
): Promise<{ raw: string; hash: string }> {
  beforeSigning(ctx)
  const result = await request(
    ctx,
    key,
    `/api/v1/agent/wallets/${encodeURIComponent(wallet.id)}/sign`,
    evmAuthorizationSignature(wallet, leg),
  )
  const raw = result.signedTransaction
  if (typeof raw !== "string" || !/^0x02([0-9a-fA-F]{2})+$/.test(raw))
    throw new TradingError("INVALID_RESPONSE", "The relay did not return a raw signed type-2 transaction.")
  const bytes = hexToBytes(raw)
  if (!signedTransactionCovers(bytes, legTransaction(leg)))
    throw new TradingError(
      "INVALID_RESPONSE",
      "The relay returned a signature over a different transaction than the leg Candle built; nothing was sent.",
    )
  return { raw, hash: bytesToHexHash(bytes) }
}

function bytesToHexHash(raw: Uint8Array): string {
  return `0x${Buffer.from(keccak_256(raw)).toString("hex")}`
}

/**
 * The planned legs by kind, in send order (`approval?`, `permit2Approval?`, `trade`,
 * `feeTransfer?`), from what a sequenced build reveals: the first leg's kind, the planned count,
 * and whether a fee is owed. Undefined when those do not fit that order. A bridge's primary leg is
 * `bridgeDeposit` (Ember 4c, 4c-ED-7): `approval` then `bridgeDeposit` for USDG, the deposit alone
 * for ETH, and never a fee.
 */
export function plannedLegKinds(
  first: LegKind,
  count: number,
  hasFee: boolean,
  primary: "trade" | "bridgeDeposit" = "trade",
): LegKind[] | undefined {
  if (primary === "bridgeDeposit") {
    if (hasFee) return undefined
    const plan: LegKind[] = count === 2 ? ["approval", "bridgeDeposit"] : count === 1 ? ["bridgeDeposit"] : []
    return plan[0] === first ? plan : undefined
  }
  const tail: LegKind[] = hasFee ? ["trade", "feeTransfer"] : ["trade"]
  const head = count - tail.length
  const candidates: LegKind[][] = [[], ["approval"], ["permit2Approval"], ["approval", "permit2Approval"]]
  const legs = candidates.filter((prefix) => prefix.length === head).map((prefix) => [...prefix, ...tail])
  return legs.find((plan) => plan[0] === first)
}

/** D5's reserve, mirrored from `apps/api/src/lib/hood-gas-reserve.ts` (a drift test holds the two together). */
export const ERC20_TRANSFER_GAS = 65_000n
export const ETH_TRANSFER_GAS = 21_000n
export const RESERVE_FEE_MULTIPLIER = 2n
export const RESERVE_EXTRA_ERC20_TRANSFERS = 1

/**
 * The sweep-home reserve at `maxFeePerGas`: USDG, WETH and `tokens` (deduped) plus one extra
 * ERC-20 transfer, then the final ETH transfer, at twice the fee. The server also counts its own
 * traded-token list, which the CLI cannot read, so this is the reserve's floor, never its ceiling.
 */
export function sweepReserveFloor(
  maxFeePerGas: bigint,
  tokens: readonly string[] = [],
): {
  wei: bigint
  erc20Transfers: number
} {
  const set = new Set([HOOD_USDG_ADDRESS, HOOD_WETH_ADDRESS, ...tokens].map((token) => token.toLowerCase()))
  const erc20Transfers = set.size + RESERVE_EXTRA_ERC20_TRANSFERS
  const gas = ERC20_TRANSFER_GAS * BigInt(erc20Transfers) + ETH_TRANSFER_GAS
  return { wei: gas * maxFeePerGas * RESERVE_FEE_MULTIPLIER, erc20Transfers }
}

export interface SequencedRun {
  /** The terminal response body: the route's own final result. */
  final: Json
  landed: LandedLeg[]
}

/**
 * THE LEG LOOP (D4, D6), entered only for a response with `mode: "sequenced"`: take `nextLeg`,
 * relay-sign it with `eth_signTransaction`, post `{ operationId, signedTransaction }`, read the
 * server's receipt (it answers only after the leg's receipt), repeat. Every leg is re-checked
 * before it is signed: Hood's chain id, the wallet's operation, never a fee leg before the
 * primary leg has landed (invariant 3), never more legs than the first body's `plannedLegCount`,
 * never a later body whose `plannedLegCount` differs, and never the same kind twice.
 *
 * Failure: a leg the server refused, or one that reverted, ends the operation with exit 1 and the
 * legs that landed. An uncertain leg (the server saw no receipt, or the submit itself got no
 * answer) exits 3 with that leg's hash, known before it was posted; candle_get_operation reads the
 * operation without resending.
 */
export async function runSequencedLegs(
  ctx: CommandContext,
  key: string,
  opts: {
    wallet: TradingWallet
    first: SequencedBody
    /** `/api/v1/trade/agent/submit` or `/api/v1/agent/swap/submit`. */
    submitPath: string
    /** Route fields sent with every leg (`clientTradeId`, `swapId`). */
    submitFields: Json
    /** The next sequenced body, or the final result, out of one submit's answer. */
    unwrap: (body: Json) => Json
    /** Where each leg's hash is saved before it is posted. A transfer has no operation file, so omits both. */
    clientId?: string
    kind?: OperationKind
    /**
     * The leg a fee may only follow (invariant 3): `trade` for a trade or swap (the default),
     * `createCurve` for a launch (D9).
     */
    primaryLeg?: LegKind
    /** The leg kinds this operation may sign; any other is refused before it is signed. Default: any. */
    allowedLegs?: readonly LegKind[]
    /**
     * Refuses one leg of an allowed kind, before it is signed. Required: a key-signer wallet's
     * legs are checked here or nowhere, since Candle cannot sign for it. Transfer checks the asset,
     * the amount and the destination; a launch pins the factory, the fee and its buy; a trade pins
     * its approvals, router or curve, and fee (`hood-legs.ts`).
     */
    checkLeg: (kind: LegKind, leg: SequencedLeg) => boolean | Promise<boolean>
    /**
     * Runs once per leg, after it is signed and before it is posted, with the hash computed here
     * from the signed bytes: a later leg's check can read that transaction's own receipt (a launch
     * finds the curve its `createCurve` made) without trusting a hash Candle reports.
     */
    onSigned?: (kind: LegKind, hash: string) => void
    /** Runs once per leg that landed, in order. It must not throw. */
    onLanded: (leg: LandedLeg) => Promise<void>
  },
): Promise<SequencedRun> {
  const primary = opts.primaryLeg ?? "trade"
  // The count the caller already accepted. A later body must not raise it, and must not lower it
  // either: a changed count means this is not the plan that was checked.
  const plannedCount = opts.first.plannedLegCount
  let signedCount = 0
  const signedKinds = new Set<LegKind>()
  let current = opts.first
  const landed: LandedLeg[] = []
  const noteLanded = async (legs: LandedLeg[]) => {
    for (const leg of legs.slice(landed.length)) {
      landed.push({ kind: leg.kind, hash: leg.hash })
      await opts.onLanded(leg)
    }
  }
  const failWith = (code: string, message: string, exitCode: 1 | 3 | 5, extra: Record<string, unknown> = {}) =>
    new TradingError(code, `${message}${describeLanded(landed)}`, {
      exitCode,
      details: { operationId: current.operationId, landedLegs: landed, ...extra },
    })
  for (;;) {
    await noteLanded(current.landedLegs)
    const leg = current.nextLeg
    if (leg.chainId !== HOOD_CHAIN_ID)
      throw failWith(
        "INVALID_RESPONSE",
        `The ${current.legKind} leg names chain ${leg.chainId}, not Hood; nothing was signed.`,
        1,
      )
    if (opts.allowedLegs && !opts.allowedLegs.includes(current.legKind))
      throw failWith(
        "INVALID_RESPONSE",
        `Candle offered a ${current.legKind} leg, which this operation never signs; nothing was signed.`,
        1,
      )
    if (current.legKind === "feeTransfer" && !landed.some((done) => done.kind === primary))
      throw failWith(
        "INVALID_RESPONSE",
        `Candle offered the fee leg before the ${primary} leg landed; nothing was signed.`,
        1,
      )
    if (current.plannedLegCount !== plannedCount)
      throw failWith(
        "INVALID_RESPONSE",
        `Candle changed the planned leg count from ${plannedCount} to ${current.plannedLegCount}; nothing was signed.`,
        1,
      )
    if (signedCount >= plannedCount)
      throw failWith(
        "INVALID_RESPONSE",
        `Candle offered another ${current.legKind} leg after the ${plannedCount} planned ${
          plannedCount === 1 ? "leg" : "legs"
        }; nothing was signed.`,
        1,
      )
    if (signedKinds.has(current.legKind) || landed.some((done) => done.kind === current.legKind))
      throw failWith(
        "INVALID_RESPONSE",
        `Candle offered another ${current.legKind} leg after one of that kind already landed; nothing was signed.`,
        1,
      )
    if (!(await opts.checkLeg(current.legKind, leg)))
      throw failWith(
        "INVALID_RESPONSE",
        `The ${current.legKind} leg does not match what this operation confirmed; nothing was signed.`,
        1,
      )
    if (!Number.isFinite(current.expiresAt) || current.expiresAt <= ctx.deps.now())
      throw failWith(
        "QUOTE_EXPIRED",
        `Operation ${current.operationId}'s window closed before the ${current.legKind} leg was signed.`,
        1,
      )
    const signed = await relaySignEvmLeg(ctx, key, opts.wallet, leg)
    signedCount += 1
    signedKinds.add(current.legKind)
    opts.onSigned?.(current.legKind, signed.hash)
    // Before the post, as the Solana rail saves its payer signature: a restart can read this hash.
    if (opts.clientId !== undefined && opts.kind !== undefined)
      await saveOperationHash(ctx, key, opts.clientId, opts.kind, signed.hash, current.operationId)
    const posted = await apiRequest(opts.submitPath, {
      apiUrl: ctx.apiUrl,
      credentials: { apiKey: key },
      auth: "key",
      method: "POST",
      body: { ...opts.submitFields, operationId: current.operationId, signedTransaction: signed.raw },
      fetch: ctx.deps.fetch,
      env: ctx.deps.env,
    })
    if (!posted.ok) {
      const error = errorObject(posted.raw)
      await noteLanded(landedFrom(posted.raw, error))
      // BE-1397: the server's own stage and signature ride in the details beside `hash`.
      // BE-3072: and its recovery evidence, in JSON mode as in words; unknown extra fields are safe.
      const evidence = {
        ...(typeof error.stage === "string" ? { stage: error.stage } : {}),
        ...(typeof error.signature === "string" ? { signature: error.signature } : {}),
        ...recoveryEvidenceFrom(posted.raw, error),
      }
      const job = opts.kind === "trade" || opts.kind === "swap" || opts.kind === "launch" ? opts.kind : undefined
      const statusHint = ` Read ${opts.clientId && job ? operationReadWords(opts.clientId, job) : operationReadWords(current.operationId, "operation")}.`
      const reconciliationPending = (evidence as { reconciliation?: unknown }).reconciliation === "pending"
      const confirmedLeg = Array.isArray((evidence as { legEvidence?: unknown }).legEvidence)
        ? ((evidence as { legEvidence: Array<{ legIndex?: number; outcome?: string }> }).legEvidence.find(
            (entry) => entry.outcome === "landed",
          ) ?? null)
        : null
      if (posted.status === 0 || error.stage === "unconfirmed") {
        // The local signed hash survives a lost or malformed response, and an old server's error
        // can never turn local uncertainty into "not sent" certainty: only exact evidence does.
        const hash = typeof error.signature === "string" ? error.signature : signed.hash
        throw failWith(
          "LEG_UNCONFIRMED",
          `The ${current.legKind} leg ${hash} may have been broadcast; its receipt is not confirmed. Do not repeat this trade.${statusHint} Nothing was re-sent.`,
          3,
          { hash, legKind: current.legKind, ...evidence },
        )
      }
      if (reconciliationPending && confirmedLeg) {
        const hash = typeof error.signature === "string" ? error.signature : signed.hash
        throw failWith(
          "LEG_UNCONFIRMED",
          `The ${current.legKind} leg ${hash} confirmed; operation recording is pending. Do not repeat this trade.${statusHint}`,
          3,
          { hash, legKind: current.legKind, ...evidence },
        )
      }
      if (error.stage === "reverted") {
        const hash = typeof error.signature === "string" ? error.signature : signed.hash
        throw failWith(
          posted.code ?? "TRADE_REVERTED",
          `The ${current.legKind} leg ${hash} reverted on Hood. Network fees may have been charged.`,
          // After the trade leg succeeded a later revert is not a failed trade.
          landed.some((done) => done.kind === primary) ? 3 : 1,
          { hash, legKind: current.legKind, ...evidence },
        )
      }
      throw failWith(
        posted.code ?? "REQUEST_FAILED",
        `The ${current.legKind} leg failed: ${posted.message}`,
        // `executed`: an earlier leg landed and this one did not. Not a failed trade.
        error.stage === "executed" ? 3 : 1,
        typeof error.signature === "string"
          ? { hash: error.signature, legKind: current.legKind, ...evidence }
          : { legKind: current.legKind, ...evidence },
      )
    }
    const answer = opts.unwrap((posted.body ?? {}) as Json)
    if (answer.mode === "sequenced") {
      const next = sequencedSchema.safeParse(answer)
      if (!next.success || next.data.operationId !== current.operationId)
        throw failWith(
          "INVALID_RESPONSE",
          "Candle answered the leg with an unreadable next leg; nothing more was signed.",
          1,
        )
      current = next.data
      continue
    }
    // The last leg landed: the route answers its final result, and only after a status-1 receipt.
    const finalLanded = landedFrom(answer, {})
    await noteLanded(
      finalLanded.length > landed.length ? finalLanded : [...landed, { kind: current.legKind, hash: signed.hash }],
    )
    return { final: answer, landed }
  }
}

/**
 * BE-3072: an empty list of confirmed legs is NOT negative chain evidence. "No leg landed" would
 * need evidence covering every attempted leg (each proven not sent), which an empty array, absent
 * fields or a transport failure cannot give, so the safe fallback never claims a negative.
 */
function describeLanded(landed: LandedLeg[]): string {
  return landed.length === 0
    ? " No leg is confirmed yet."
    : ` Confirmed: ${landed.map((leg) => `${leg.kind} ${safeText(leg.hash)}`).join(", ")}.`
}

/** The server's recovery evidence (spec section 7), read from the error body or its error object. */
function recoveryEvidenceFrom(raw: unknown, error: Record<string, unknown>): Record<string, unknown> {
  const top = raw && typeof raw === "object" ? (raw as Json) : {}
  const pick = (key: string) => (top[key] !== undefined ? top[key] : error[key])
  const out: Record<string, unknown> = {}
  for (const key of ["legEvidence", "reconciliation", "recoveryRequired", "safeAction", "pollAfterMs", "legIndex"]) {
    const value = pick(key)
    if (value !== undefined) out[key] = value
  }
  return out
}

function errorObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {}
  const error = (raw as Json).error
  return error && typeof error === "object" ? (error as Record<string, unknown>) : {}
}

/** `landedLegs` rides on the error (swap rail) or beside it (trade rail); either is read. */
function landedFrom(raw: unknown, error: Record<string, unknown>): LandedLeg[] {
  const top = raw && typeof raw === "object" ? (raw as Json).landedLegs : undefined
  const list = Array.isArray(top) ? top : Array.isArray(error.landedLegs) ? error.landedLegs : []
  const parsed = z.array(landedLegSchema).safeParse(list)
  return parsed.success ? parsed.data.map((leg) => ({ kind: leg.kind, hash: leg.hash })) : []
}

/**
 * BE-355 (D1, D3): the Solana client a trading command reads and broadcasts over. Resolved by the
 * shared rule (`--rpc-url`, else `CANDLE_SOLANA_RPC_URL`, else the profile's, else the public
 * endpoint); a value that fails validation is a usage refusal, exit 2, thrown as `TradingUsage`
 * so the command's catch writes the `USAGE` envelope. `trading.ts`'s own looser `rpcUrl()` rule
 * (any `^https?://`) and its `rpc()` helper, which parsed the body before looking at the status,
 * are gone: the client detects and retries a rate limit the same way every other command does.
 */
export async function tradingSolanaClient(ctx: CommandContext, flag?: string): Promise<SolanaClient> {
  const client = await openSolanaClient(ctx, flag)
  if ("error" in client) throw new TradingUsage(client.error)
  return client
}
/** A usage refusal decided inside a trading command's `try`: exit 2 and the `USAGE` envelope. */
export class TradingUsage extends Error {}
/**
 * D3's refusal for a rate limit before any signature, as the trading commands throw it: the same
 * code, message and suggestion a vault command's `RPC_RATE_LIMITED` carries, exit 1.
 */
export function tradingRateLimited(ctx: CommandContext, host: string, error: SolanaRpcError): TradingError {
  return new TradingError("RPC_RATE_LIMITED", rateLimitedMessage(host, error), {
    suggestion: rateLimitedSuggestion(ctx),
  })
}
export type OperationKind = "trade" | "swap" | "launch" | "lp" | "stake"
/** The kinds with a jobs route. LP and staking resolve through their saved build or confirmation. */
export type JobKind = Exclude<OperationKind, "lp" | "stake">

/**
 * Where an operation is read, now that `candle swap status` and its kin are gone: candle mcp's tool
 * first, then the CLI command that stays where one reads it. `operation` is a Hood TEE operation, read by
 * its operationId; with no rail, a job on whichever rail holds it.
 */
export function operationReadWords(id: string, rail?: JobKind | "lp" | "operation"): string {
  if (rail === "operation")
    return `candle_get_operation with operationId ${id}, or candle bridge status --operation ${id}`
  if (rail === "lp") return `candle_lp_operation with clientTradeId ${id}`
  if (rail === "swap") return `candle_get_operation with clientId ${id} and kind swap, or candle bridge status ${id}`
  return `candle_get_operation with clientId ${id} and kind ${rail ?? "trade or swap"}`
}
export function jobPath(kind: JobKind, id: string): string {
  const rail = kind === "launch" ? "launch/headless" : kind === "swap" ? "agent/swap" : "trade/agent"
  return `/api/v1/${rail}/jobs/${encodeURIComponent(id)}`
}
function operationPath(ctx: CommandContext, key: string, id: string): string {
  const dir = ctx.deps.env.CANDLE_CONFIG_DIR || join(ctx.deps.env.HOME || homedir(), ".config", "candle")
  const hash = createHash("sha256")
    .update(JSON.stringify([ctx.apiUrl, key, id]))
    .digest("hex")
  return join(dir, "operations", `${hash}.json`)
}
/** BE-3923: how long a passed execute probe is trusted before the next trade asks again. */
const EXECUTE_PROBE_TTL_MS = 24 * 60 * 60 * 1000
function executeProbePath(ctx: CommandContext): string {
  const dir = ctx.deps.env.CANDLE_CONFIG_DIR || join(ctx.deps.env.HOME || homedir(), ".config", "candle")
  return join(dir, "execute-probe", `${createHash("sha256").update(ctx.apiUrl).digest("hex")}.json`)
}
/** True when this API URL passed the deferred-execute probe within the last day. Never throws. */
export async function executeProbePassed(ctx: CommandContext): Promise<boolean> {
  try {
    const saved = JSON.parse(await readFile(executeProbePath(ctx), "utf8")) as { passedAt?: unknown }
    const age = Date.now() - Number(saved.passedAt)
    return Number.isFinite(age) && age >= 0 && age < EXECUTE_PROBE_TTL_MS
  } catch {
    return false
  }
}
/** Best effort: a failed write only means the next trade probes again. */
export async function rememberExecuteProbe(ctx: CommandContext): Promise<void> {
  try {
    const path = executeProbePath(ctx)
    await mkdir(join(path, ".."), { recursive: true, mode: 0o700 })
    await writeFile(path, JSON.stringify({ passedAt: Date.now() }), { mode: 0o600 })
  } catch {}
}
export async function savedOperation(
  ctx: CommandContext,
  key: string,
  id: string,
): Promise<{
  kind: OperationKind
  signature?: string
  operationId?: string
  bridge?: Json
  stakingRequest?: { action: string; body: Json }
  signedTransaction?: string
  /** BE-1721: an atomic TEE launch's bundle, saved with every leg's signature before `/submit`. */
  bundleId?: string
  bundleSignatures?: string[]
  /**
   * `unsigned` until the legs are signed; then absent until `/submit` answers `landed`, `failed` or
   * `timeout`, or `refused` for a 4xx that sent nothing.
   */
  bundleOutcome?: string
  /** The image the bundle was built with, so a same-id retry builds the same request without uploading again. */
  imageUrl?: string
  bannerUrl?: string
} | null> {
  try {
    return JSON.parse(await readFile(operationPath(ctx, key, id), "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return null
    throw error
  }
}
export async function claimOperation(
  ctx: CommandContext,
  key: string,
  id: string,
  kind: OperationKind,
): Promise<boolean> {
  const path = operationPath(ctx, key, id)
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 })
  let file: FileHandle
  try {
    file = await open(path, "wx", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  try {
    await file.writeFile(JSON.stringify({ id, kind }))
    await file.sync()
  } finally {
    await file.close()
  }
  return true
}
export function safeText(value: unknown): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: server-supplied text must not control the terminal.
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
}
/** The quote lines `confirmQuote` prints, without the prompt (BE-3369: a refused Hood preview still shows them). */
export function printQuote(ctx: CommandContext, quote: QuoteDisplay): void {
  const output = ctx.json ? ctx.deps.stderr : ctx.deps.stdout
  if (quote.intent) output.write(`${safeText(quote.intent)}\n`)
  if (quote.wallet) output.write(`Payer: ${safeText(quote.wallet)}\n`)
  output.write(
    `Venue: ${safeText(quote.venue)}\nPrice impact: ${quote.priceImpactPct == null ? "unavailable" : `${safeText(quote.priceImpactPct)}%`}\n${quote.fee ? `Tier fee: ${safeText(quote.fee.bps)} bps (${safeText(quote.fee.feeRaw)} raw)\n` : ""}Minimum received: ${safeText(quote.minimumReceived)}\n`,
  )
  if (quote.destination) output.write(`Destination: ${safeText(quote.destination)}\n`)
  if (quote.candleFee) output.write(`Candle fee: ${safeText(quote.candleFee)}\n`)
  if (quote.relayFees) output.write(`Relay fees: ${safeText(quote.relayFees)}\n`)
  if (quote.estimatedTime) output.write(`Estimated time: ${safeText(quote.estimatedTime)}\n`)
  if (quote.maxDebitLamports) output.write(`Maximum launch debit: ${safeText(quote.maxDebitLamports)} lamports\n`)
  if (quote.maxLoss) output.write(`Most this wallet can lose: ${safeText(quote.maxLoss)}\n`)
  if (quote.feeWallet) output.write(`Fee wallet: ${safeText(quote.feeWallet)}\n`)
  if (quote.hidden) output.write(`Hidden: ${safeText(quote.hidden)}\n`)
  if (quote.legs) output.write(`Legs, signed one at a time: ${quote.legs.map(safeText).join(", ")}\n`)
  if (quote.gas) output.write(`Gas: ${safeText(quote.gas)}\n`)
  if (quote.reserve) output.write(`Gas reserve: ${safeText(quote.reserve)}\n`)
  for (const risk of quote.tokenRisks ?? [])
    output.write(`Warning (${safeText(risk.mint)}): ${safeText(risk.message)}\n`)
}
export async function confirmQuote(ctx: CommandContext, quote: QuoteDisplay, yes: boolean): Promise<boolean> {
  printQuote(ctx, quote)
  if (yes) return true
  if (!ctx.deps.isTTY.stdin)
    throw new TradingError(
      "CONFIRMATION_REQUIRED",
      "Run interactively to confirm, or use --yes for an ordinary trade prompt.",
    )
  return (await ctx.deps.promptLine("Proceed? [y/N] ")).trim().toLowerCase() === "y"
}

/**
 * Ember 4c (4c-ED-9): a bridge's facts the job read does not carry (the destination asset, its
 * address, Relay's status URL), kept in the operation record so `candle bridge status` on this
 * machine can say what arrived and where. Every later write of the record keeps them.
 */
export async function saveOperationBridge(ctx: CommandContext, key: string, id: string, bridge: Json): Promise<void> {
  const saved = await savedOperation(ctx, key, id)
  await writeOperation(operationPath(ctx, key, id), { ...(saved ?? { id, kind: "swap" }), bridge })
}

/** Save staking intent before an embedded build can send, so retries replay it before a balance preview. */
export async function saveStakingRequest(
  ctx: CommandContext,
  key: string,
  id: string,
  action: string,
  body: Json,
): Promise<void> {
  const saved = await savedOperation(ctx, key, id)
  await writeOperation(operationPath(ctx, key, id), {
    ...(saved ?? { id, kind: "stake" }),
    stakingRequest: { action, body },
  })
}

/** The bridge facts an earlier write recorded, carried into the next one. */
async function keptBridge(ctx: CommandContext, key: string, id: string): Promise<{ bridge?: Json }> {
  const bridge = (await savedOperation(ctx, key, id))?.bridge
  return bridge ? { bridge } : {}
}

async function writeOperation(path: string, record: Json): Promise<void> {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, JSON.stringify(record), { mode: 0o600 })
  const file = await open(temporary, "r")
  try {
    await file.sync()
  } finally {
    await file.close()
  }
  await rename(temporary, path)
}

/** Phase 4b (D4): save a Hood leg's hash, known from its signed bytes, before the leg is posted. */
export async function saveOperationHash(
  ctx: CommandContext,
  key: string,
  id: string,
  kind: OperationKind,
  hash: string,
  operationId: string,
): Promise<void> {
  await writeOperation(operationPath(ctx, key, id), {
    id,
    kind,
    signature: hash,
    operationId,
    ...(await keptBridge(ctx, key, id)),
  })
}

/** Save the payer signature before broadcast for confirmation-only recovery after a restart.
 * No keys are persisted. Staking passes `keepSigned` so a rerun can post the same signed
 * transaction to the repeat-safe /submit; the other kinds keep only the signature. */
export async function saveOperationSignature(
  ctx: CommandContext,
  key: string,
  id: string,
  kind: OperationKind,
  transaction: string,
  keepSigned = false,
): Promise<string> {
  const signature = payerSignature(transaction)
  await writeOperation(operationPath(ctx, key, id), {
    id,
    kind,
    signature,
    ...(keepSigned ? { signedTransaction: transaction } : {}),
    ...(await keptBridge(ctx, key, id)),
  })
  return signature
}

/**
 * BE-1721 (spec 2026-10-20, R3): an atomic TEE launch's bundle, saved once it is built
 * (`outcome: "unsigned"`) and again with every leg's signature before `/submit`, so a re-run with
 * the same id reads the launch instead of signing or sending again. `outcome` is added once
 * `/submit` answers. No signed bytes are kept: `bundleId` is consumed by its first submit and is
 * never resubmitted.
 */
export async function saveOperationBundle(
  ctx: CommandContext,
  key: string,
  id: string,
  bundle: { bundleId: string; signatures: string[]; imageUrl: string; bannerUrl?: string; outcome?: string },
): Promise<void> {
  await writeOperation(operationPath(ctx, key, id), {
    id,
    kind: "launch",
    bundleId: bundle.bundleId,
    bundleSignatures: bundle.signatures,
    imageUrl: bundle.imageUrl,
    ...(bundle.bannerUrl ? { bannerUrl: bundle.bannerUrl } : {}),
    ...(bundle.outcome !== undefined ? { bundleOutcome: bundle.outcome } : {}),
  })
}

/** The fee payer's signature on a signed Solana transaction, base58. Refuses a missing one. */
export function payerSignature(transaction: string): string {
  const bytes = Buffer.from(transaction, "base64")
  let offset = 0
  let count = 0
  for (let shift = 0; shift <= 14; shift += 7) {
    const byte = bytes[offset++]
    if (byte === undefined) throw new TradingError("INVALID_RESPONSE", "Truncated signed transaction.")
    count |= (byte & 127) << shift
    if (!(byte & 128)) break
  }
  if (!count || bytes.length < offset + count * 64 || bytes.subarray(offset, offset + 64).every((byte) => byte === 0))
    throw new TradingError("INVALID_RESPONSE", "Missing payer signature.")
  return base58.encode(bytes.subarray(offset, offset + 64))
}
