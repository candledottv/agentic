import { randomUUID } from "node:crypto"
import { z } from "zod"
import { ApiKeyFileError } from "../../../mcp/src/api-key-file"
import {
  readSwapReceipt,
  SWAP_RECEIPT_MAX_HASH_CHARS,
  type SwapReceiptResponse,
  type SwapReceiptTarget,
} from "../../../mcp/src/swap-receipt"
import { operationNotFoundNext } from "../../../mcp/src/tools"
import { parseArgs } from "../args"
import {
  BRIDGE_ASSETS,
  BRIDGE_WAIT_MS,
  BRIDGE_WAIT_POLL_MS,
  type BridgeAsset,
  type BridgeFacts,
  bridgeLegKinds,
  bridgePair,
  bridgePlanAdmitted,
  bridgeStatusFinal,
  describeBridgeJob,
  relayHoodLegProblem,
  relaySolanaDepositProblem,
} from "../bridge"
import { apiRequest } from "../client"
import type { CommandContext } from "../deps"
import {
  createEvmRpc,
  EVM_RPC_URL_ENV,
  type EvmRpc,
  formatUnits,
  HOOD_USDG_ADDRESS,
  resolveEvmRpcUrl,
  rpcHostOf,
  sameEvmAddress,
  toChecksumAddress,
} from "../evm-lite"
import { hoodFeeTreasury, hoodTradeLegCheck, registeredCurveFor } from "../hood-legs"
import { waitForHoodOperation } from "../hood-operation-wait"
import { writeFields } from "../human-output"
import { notice as outputNotice } from "../presentation"
import { apiKeyPrefix } from "../profiles"
import { writeLocalFailure, writeUsageFailure } from "../render"
import { describeRpcFailure, type SolanaClient } from "../solana-endpoint"
import { isRateLimited, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "../solana-lite"
import { solanaSpendProblem } from "../solana-verify"
import { terminalLines } from "../terminal-text"
import {
  assertHideEchoed,
  BASES,
  baseAsset,
  beforeSigning,
  CANCELLED_EXIT,
  chainMismatch,
  chainName,
  claimOperation,
  classifyAsset,
  confirmQuote,
  decimalAmount,
  describeWallet,
  executeProbePassed,
  HIDDEN_QUOTE_LINE,
  HOOD_BASES,
  type JobKind,
  type Json,
  jobPath,
  type LandedLeg,
  type LegKind,
  listTradingWallets,
  matchesName,
  type OperationKind,
  operationSchema,
  pairChain,
  plannedLegKinds,
  printQuote,
  type QuoteDisplay,
  rawAmount,
  relaySign,
  rememberExecuteProbe,
  request,
  rowChain,
  runSequencedLegs,
  type SequencedBody,
  SignCancelled,
  safeText,
  savedOperation,
  saveOperationBridge,
  sequencedSchema,
  swapBuildSchema,
  sweepReserveFloor,
  type TradeAsset,
  TradingError,
  TradingUsage,
  type TradingWallet,
  tradingKey,
  tradingPayer,
  tradingRateLimited,
  tradingSolanaClient,
  walletNameChain,
} from "../trading"
import { swapCheck } from "../trading-checks"

/**
 * One failure envelope for every trading command. Exit 1, except a `TradingError` that carries
 * exit 3: a rate limit after a signature (BE-355, D4), or a submit answered `stage: "unconfirmed"`
 * or, for a token trade, `"executed"` (BE-1397), where the transaction may be on chain; or exit 5
 * (`CANCELLED_EXIT`, BE-2674/R28) when the user declined a confirmation. A `TradingUsage` (an
 * endpoint that fails validation) is the `USAGE` envelope, exit 2.
 */
export function tradingFailure(ctx: CommandContext, error: unknown, id?: string): number {
  if (error instanceof ApiKeyFileError) {
    writeLocalFailure(ctx.deps, { code: error.code, message: error.message }, ctx.json)
    return 1
  }
  if (error instanceof TradingUsage) {
    writeUsageFailure(ctx.deps, error.message, ctx.json)
    return 2
  }
  if (error instanceof TradingError && error.details)
    describeSwapEvidence(ctx, error.details, error.details.terminal === true)
  writeLocalFailure(
    ctx.deps,
    {
      code: error instanceof TradingError ? error.code : "TRADING_FAILED",
      // BE-355 (invariant 1): a connect failure's message may carry the endpoint URL; strip it.
      message: `${error instanceof Error ? describeRpcFailure(error) : "Trading failed."}${id ? ` Operation ${id}; use candle swap status ${id} before another attempt.` : ""}`,
      ...(error instanceof TradingError && error.refusal ? error.refusal : {}),
      ...(error instanceof TradingError && error.suggestion ? { suggestion: error.suggestion } : {}),
      // Phase 4b (D4): a sequenced failure's operation id, landed legs, and an uncertain leg's hash.
      ...(error instanceof TradingError && error.details ? { details: error.details } : {}),
    },
    ctx.json,
  )
  return error instanceof TradingError ? error.exitCode : 1
}

/**
 * The Solana client a trading command resolves only when a read actually needs one (BE-355): a
 * base-asset swap makes no RPC request, so an endpoint that fails validation must not refuse it.
 * Resolved once; every later call returns the same client, so the host line prints once.
 */
export function lazySolanaClient(ctx: CommandContext, flag: string | undefined): () => Promise<SolanaClient> {
  let pending: Promise<SolanaClient> | undefined
  return () => {
    pending ??= tradingSolanaClient(ctx, flag)
    return pending
  }
}

/**
 * One read before any signature: a rate limit that survived the client's retry is D3's
 * `RPC_RATE_LIMITED`, exit 1, nothing signed or sent. The client disclosed the host on the request.
 */
export async function tradingRead<T>(ctx: CommandContext, client: SolanaClient, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (isRateLimited(error)) throw tradingRateLimited(ctx, client.endpoint.host, error)
    throw error
  }
}
async function requestSwapBuild(ctx: CommandContext, key: string, body: Json): Promise<Json> {
  try {
    return await request(ctx, key, "/api/v1/agent/swap/build", body)
  } catch (error) {
    if (
      (body.payer as Json)?.type === "main" &&
      error instanceof TradingError &&
      error.code === "VALIDATION_FAILED" &&
      error.details?.field === "payer"
    ) {
      throw new TradingError(
        "EMBEDDED_PAYER_UNSUPPORTED",
        "This Candle deployment cannot hold an embedded-wallet swap back for confirmation. Nothing was built. Name a TEE wallet with --wallet, or point at a deployment that supports embedded swap builds.",
      )
    }
    throw error
  }
}

function describeSwapEvidence(ctx: CommandContext, details: Json, terminal: boolean): void {
  if (details.stage === "not_broadcast" && terminal)
    outputNotice(
      ctx.deps,
      "stderr",
      "note",
      "Nothing was sent. This swap job is terminal; retry with a new id.\n".trim(),
    )
  if (details.stage === "unconfirmed") {
    const hashes = Array.isArray(details.hashes)
      ? details.hashes
      : typeof details.signature === "string"
        ? [details.signature]
        : []
    outputNotice(
      ctx.deps,
      "stderr",
      "warning",
      `Swap outcome needs verification${details.leg !== undefined ? ` (leg ${safeText(String(details.leg))})` : ""}. Known hashes: ${hashes.length ? hashes.map((hash) => safeText(String(hash))).join(", ") : "unknown"}. Do not automatically retry or use a new id.\n`.trim(),
    )
  }
  // BE-1397: a token trade whose trade leg landed and whose later step (the Hood fee leg) did not.
  if (details.stage === "executed")
    outputNotice(
      ctx.deps,
      "stderr",
      "warning",
      `The trade landed${typeof details.signature === "string" ? ` (${safeText(details.signature)})` : ""} and a later step failed. Do not retry or use a new id.\n`.trim(),
    )
}

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0
const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter(isText) : [])

/**
 * W2 (BE-2569): every transaction signature a swap or trade result names, whichever path produced
 * it: a top-level `signature`/`signatures`/`hashes`, the submit `payload.hashes`, a stored job's
 * `hashes`/`signature`/`feeSignature`, or Hood leg metadata. Explicit primary signatures win;
 * otherwise prefer the trade (or bridge deposit) leg to chronological approval hashes. Put the
 * primary first, then every companion hash in first-seen order, without repeats.
 */
export function tradeSignatures(result: Json): string[] {
  const nested = (name: string) => (result[name] && typeof result[name] === "object" ? (result[name] as Json) : {})
  const payload = nested("payload")
  const job = nested("job")
  const sources = [result, payload, job]
  const operation = job.operation && typeof job.operation === "object" ? (job.operation as Json) : {}
  const legs = [...sources.map((source) => source.landedLegs), operation.legs].flatMap((value) =>
    Array.isArray(value) ? value.filter((leg): leg is Json => leg !== null && typeof leg === "object") : [],
  )
  const primary =
    sources.map((source) => source.signature).find(isText) ??
    legs.find((leg) => (leg.kind === "trade" || leg.kind === "bridgeDeposit") && isText(leg.hash))?.hash
  return [
    ...new Set([
      ...(isText(primary) ? [primary] : []),
      ...sources.flatMap((source) => [
        ...(isText(source.signature) ? [source.signature] : []),
        ...textsOf(source.signatures),
        ...textsOf(source.hashes),
        ...(isText(source.feeSignature) ? [source.feeSignature] : []),
      ]),
      ...legs.map((leg) => leg.hash).filter(isText),
    ]),
  ]
}

/**
 * W2 (BE-2569): the `--json` contract for `swap` and `trade`. Every path prints one value with
 * `kind`, `status`, `clientTradeId`, `signature` (the primary transaction, or null when none
 * landed), `signatures[]`, and the original response under `raw`. Additive: the keys the paths
 * printed before stay where they were (the --json freeze, json-contract.test.ts).
 */
export function swapJsonResult(result: Json): Json {
  const signatures = tradeSignatures(result)
  const inner = (name: string) =>
    result[name] && typeof result[name] === "object" ? (result[name] as Json).status : undefined
  const status = [result.status, inner("job"), inner("payload")].find(isText) ?? null
  return {
    ...result,
    kind: result.kind,
    status,
    clientTradeId: result.clientTradeId ?? null,
    signature: signatures[0] ?? null,
    signatures,
    raw: result,
  }
}

export function printTradingResult(ctx: CommandContext, result: Json): number {
  if (result.kind === "swap" && result.job && typeof result.job === "object") {
    const job = result.job as Json
    describeSwapEvidence(ctx, job, job.status === "failed")
  }
  const printed = ctx.json && (result.kind === "swap" || result.kind === "trade") ? swapJsonResult(result) : result
  ctx.deps.stdout.write(
    ctx.json ? `${JSON.stringify(printed)}\n` : `${terminalLines(JSON.stringify(result, null, 2))}\n`,
  )
  const job = result.job as Json | undefined
  const operation = job?.operation as Json | undefined
  return (operation?.guard as Json | undefined)?.recoveryRequired === true ||
    (operation?.recovery as Json | undefined)?.recoveryRequired === true
    ? 3
    : 0
}

/**
 * BE-2674 (R28): a declined confirmation. Prints the same `status: "cancelled"` result as before,
 * but exits `CANCELLED_EXIT` (5) instead of 0, so a script can tell a user decline from both a
 * success and a refusal.
 */
export function printCancelledResult(ctx: CommandContext, result: Json): number {
  printTradingResult(ctx, result)
  return CANCELLED_EXIT
}

/** The API's ceiling on an agent's `maxSlippageBps` (apps/api `AGENT_MAX_SLIPPAGE_BPS`). */
const AGENT_MAX_SLIPPAGE_BPS = 5_000
const SLIPPAGE_RANGE_MESSAGE = `maxSlippageBps must be an integer in bps, between 0 and ${AGENT_MAX_SLIPPAGE_BPS}`

/**
 * BE-505 (R8.4): what a base-pair swap settled, as `/agent/swap/submit` reports it (BE-504, R8.1).
 * Only the fields the line below reads are checked; the object itself is passed through as sent.
 */
const settlementSchema = z.object({
  state: z.enum(["settled", "pending", "failed", "uncertain"]),
  settledOutRaw: z.string().regex(/^\d+$/).optional(),
})

/**
 * BE-505 (R8.4): one line on stderr after a base-pair swap's submit, and the `settlement` to pass
 * through in the JSON result. `settled <amount> <asset>` when the server measured the fill;
 * otherwise the state and the job read to re-check it with. An older API sends no `settlement`,
 * which is "not measured", never a zero. The re-check is the job read: `candle swap` always sends a
 * `clientTradeId`, and the one-shot receipt route does not serve a submitted swap.
 */
function reportSettlement(
  ctx: CommandContext,
  settlement: unknown,
  out: { asset: string; decimals: number },
  id: string,
): { settlement?: unknown } {
  const parsed = settlementSchema.safeParse(settlement)
  const reading = parsed.success ? parsed.data : undefined
  if (reading?.state === "settled" && reading.settledOutRaw !== undefined)
    ctx.deps.stderr.write(`settled ${decimalAmount(reading.settledOutRaw, out.decimals)} ${out.asset}\n`)
  else {
    // A settled state with no measured amount is still not a number to print.
    const state = !reading
      ? "not measured"
      : reading.state === "settled"
        ? "settled, amount not measured"
        : reading.state
    outputNotice(
      ctx.deps,
      "stderr",
      "note",
      `Settlement: ${state}. Re-check with GET /api/v1/agent/swap/jobs/${id} (candle swap status ${id}).\n`.trim(),
    )
  }
  return settlement !== null && typeof settlement === "object" ? { settlement } : {}
}

export function validClientId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)
}

export async function lookupOperation(
  ctx: CommandContext,
  key: string,
  id: string,
  kind?: JobKind,
): Promise<(Json & { job: { status: string } }) | null> {
  const local = await savedOperation(ctx, key, id)
  const kinds: JobKind[] = kind
    ? [kind]
    : local && local.kind !== "lp" && local.kind !== "stake"
      ? [local.kind]
      : ["trade", "swap", "launch"]
  const found: (Json & { job: { status: string } })[] = []
  for (const candidate of kinds) {
    try {
      found.push({
        ...operationSchema.parse(await request(ctx, key, jobPath(candidate, id))),
        kind: candidate,
        clientTradeId: id,
      })
    } catch (error) {
      if (!(error instanceof TradingError && error.code === "JOB_NOT_FOUND")) throw error
    }
  }
  if (found.length > 1)
    throw new TradingError(
      "AMBIGUOUS_OPERATION",
      "This id exists on multiple rails; specify --kind trade, swap or launch.",
    )
  return found[0] ? { ...found[0], ...(local?.signature ? { signature: local.signature } : {}) } : null
}
export async function swapStatus(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--kind", "--operation"], booleanFlags: ["--wait"] })
  if (!("error" in parsed) && parsed.values["--operation"] !== undefined) {
    if (parsed.positionals.length || parsed.values["--kind"]) {
      writeUsageFailure(ctx.deps, "Usage: candle swap status --operation <operationId> [--wait]", ctx.json)
      return 2
    }
    return hoodOperationRead(ctx, parsed.values["--operation"], undefined, false, parsed.booleans.has("--wait"))
  }
  if (
    "error" in parsed ||
    parsed.positionals.length !== 1 ||
    !validClientId(parsed.positionals[0] ?? "") ||
    (parsed.values["--kind"] !== undefined && !["trade", "swap", "launch"].includes(parsed.values["--kind"]))
  ) {
    writeUsageFailure(ctx.deps, "Usage: candle swap status <id> [--kind trade|swap|launch] [--wait]", ctx.json)
    return 2
  }
  try {
    const key = await tradingKey(ctx)
    const id = parsed.positionals[0] as string
    const kind = parsed.values["--kind"] as JobKind | undefined
    const facts = bridgeFactsOf((await savedOperation(ctx, key, id))?.bridge)
    const found = await lookupOperation(ctx, key, id, kind)
    if (!found)
      throw new TradingError(
        "JOB_NOT_FOUND",
        `No operation ${id} is visible to key ${apiKeyPrefix(key) ?? "this key"} on the ${kind ?? "trade, swap, launch"} rail(s). Nothing was resent.`,
        {
          suggestion: `${/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id) ? `If this is an operationId, read: candle swap status --operation ${id}. ` : ""}Trade and launch jobs are readable by any key on this account; swap jobs only by the key that placed them. If another key or profile placed it, run: candle swap status ${id} --profile <that profile>`,
        },
      )
    const result = parsed.booleans.has("--wait")
      ? await waitForSettlement(ctx, key, id, found, facts)
      : { ...found, ...bridgeStatusField(ctx, found, facts) }
    return printTradingResult(ctx, result)
  } catch (error) {
    return tradingFailure(ctx, error)
  }
}

// ── BE-3140 (R97): candle swap receipt ───────────────────────────────────────────────────────

const SWAP_RECEIPT_USAGE = "Usage: candle swap receipt <hash> | candle swap receipt --client-swap-id <id>"

/** What `bridgeStatus` adds to a human `Settlement:` line. */
const BRIDGE_STATUS_WORDS: Record<string, string> = {
  refund: "refunded",
  // Relay's `/intents/status` returns `fallback` for a refund, so it reads as one.
  fallback: "refunded, Relay fallback",
  failure: "Relay failure",
}

/**
 * `candle swap receipt <hash>` / `--client-swap-id <id>` (BE-3140, spec 4.4): re-reads a one-shot
 * swap's settlement, one made through MCP or the SDK with this key, remeasured now. The same reads,
 * order and skip rule as `candle_get_swap_receipt` (packages/mcp/src/swap-receipt.ts), GET only.
 * The CLI's own swaps run on build/submit and are re-read by `candle swap status` (spec D3).
 *
 * Exit 0 when a settlement or a `receipt` answer was read, whatever its state; 1 on an API error,
 * `RECEIPT_NOT_FOUND` included; 2 on usage. No `--wait`: each call is one measurement.
 */
export async function swapReceipt(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--client-swap-id"] })
  let target: SwapReceiptTarget | undefined
  if (!("error" in parsed)) {
    const id = parsed.values["--client-swap-id"]
    const [hash, ...extra] = parsed.positionals
    if (
      extra.length === 0 &&
      id === undefined &&
      hash !== undefined &&
      hash.length > 0 &&
      hash.length <= SWAP_RECEIPT_MAX_HASH_CHARS
    )
      target = { hash }
    else if (extra.length === 0 && hash === undefined && id !== undefined && validClientId(id))
      target = { clientSwapId: id }
  }
  if (!target) {
    writeUsageFailure(ctx.deps, SWAP_RECEIPT_USAGE, ctx.json)
    return 2
  }
  try {
    const key = await tradingKey(ctx)
    const get = async (path: string): Promise<SwapReceiptResponse> => {
      const res = await apiRequest(path, {
        apiUrl: ctx.apiUrl,
        credentials: { apiKey: key },
        auth: "key",
        method: "GET",
        fetch: ctx.deps.fetch,
        env: ctx.deps.env,
      })
      if (res.ok) return { ok: true, status: res.status, text: JSON.stringify(res.body) }
      // The API's own envelope when it sent one; otherwise the client's reading of the failure.
      const raw = res.raw !== null && typeof res.raw === "object" ? res.raw : undefined
      const text = JSON.stringify(
        raw ?? { success: false, error: { code: res.code ?? "REQUEST_FAILED", message: res.message } },
      )
      return { ok: false, status: res.status, text }
    }
    const answer = await readSwapReceipt(target, get, operationNotFoundNext)
    const body = answer.body ?? {}
    if (answer.isError) {
      const error = (body.error !== null && typeof body.error === "object" ? body.error : {}) as Json
      const details: Json = {}
      for (const field of ["clientSwapId", "outcome", "hashes", "receipt"]) {
        if (body[field] !== undefined) details[field] = body[field]
      }
      writeLocalFailure(
        ctx.deps,
        {
          code: typeof error.code === "string" ? error.code : "REQUEST_FAILED",
          message: typeof error.message === "string" ? error.message : "The receipt read failed.",
          ...(typeof body.next === "string" ? { suggestion: body.next } : {}),
          ...(Object.keys(details).length ? { details } : {}),
        },
        ctx.json,
      )
      return 1
    }
    describeReceipt(ctx, body, answer.job)
    ctx.deps.stdout.write(ctx.json ? `${JSON.stringify(body)}\n` : `${terminalLines(JSON.stringify(body, null, 2))}\n`)
    return 0
  } catch (error) {
    return tradingFailure(ctx, error)
  }
}

/** The human line on stderr: what arrived, the state, or the `next` when nothing was measured. */
function describeReceipt(ctx: CommandContext, body: Json, job: Json | undefined): void {
  const settlement = body.settlement
  if (settlement === null || typeof settlement !== "object") {
    if (typeof body.next === "string") ctx.deps.stderr.write(`${terminalLines(body.next)}\n`)
    return
  }
  const { state, settledOutRaw, bridgeStatus } = settlement as Json
  if (state === "settled" && typeof settledOutRaw === "string" && /^\d+$/.test(settledOutRaw)) {
    // The hash form's settlement names no out asset, so it never prints a guessed decimal amount.
    const asset = typeof job?.to === "string" ? job.to : undefined
    const decimals =
      typeof job?.outDecimals === "number"
        ? job.outDecimals
        : asset
          ? (BASES[asset]?.decimals ?? HOOD_BASES[asset]?.decimals)
          : undefined
    ctx.deps.stderr.write(
      asset && decimals !== undefined
        ? `settled ${decimalAmount(settledOutRaw, decimals)} ${asset}\n`
        : `settled ${settledOutRaw} (raw units)\n`,
    )
    return
  }
  const words = typeof bridgeStatus === "string" ? BRIDGE_STATUS_WORDS[bridgeStatus] : undefined
  const shown = state === "settled" ? "settled, amount not measured" : String(state)
  ctx.deps.stderr.write(`Settlement: ${shown}${words ? ` (${words})` : ""}\n`)
}

// ── Ember 4c: bridge status and --wait (4c-ED-9, R1) ─────────────────────────────────────────

const bridgeFactsSchema = z.object({
  from: z.enum(["SOL", "USDC", "ETH", "USDG"]),
  to: z.enum(["SOL", "USDC", "ETH", "USDG"]),
  recipient: z.string(),
  statusCheck: z.string().optional(),
})

function bridgeFactsOf(raw: unknown): BridgeFacts | undefined {
  const parsed = bridgeFactsSchema.safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

/** A swap job is a bridge when the server says one is open, or this machine recorded it as one. */
function isBridgeJob(job: Json, facts: BridgeFacts | undefined): boolean {
  return facts !== undefined || (job.bridge !== null && typeof job.bridge === "object")
}

/**
 * `bridgeStatus` for the JSON result, and the same words on stderr: the phase, what arrived, and
 * the open or two-hour state. Only on a bridge; any other operation prints exactly as before.
 */
function bridgeStatusField(ctx: CommandContext, found: Json, facts: BridgeFacts | undefined): Json {
  const job = (found.job ?? {}) as Json
  if (found.kind !== "swap" || !isBridgeJob(job, facts)) return {}
  const status = describeBridgeJob(job, facts)
  for (const line of status.lines) ctx.deps.stderr.write(`${line}\n`)
  const { lines: _lines, ...rest } = status
  return { bridgeStatus: rest }
}

/**
 * Whether `--wait` has nothing more to follow: a bridge at an end state or past its two hours, or
 * any other job whose settlement is not `pending`. A job with no settlement has nothing to follow.
 */
function waitFinished(current: Json, facts: BridgeFacts | undefined, sent: boolean): boolean {
  const job = (current.job ?? {}) as Json
  if (current.kind === "swap" && isBridgeJob(job, facts)) {
    const status = describeBridgeJob(job, facts)
    // Right after this command's own submit, a read that does not show the deposit yet is lag,
    // not a build that was never broadcast.
    if (sent && status.phase === "not_broadcast") return false
    return bridgeStatusFinal(status)
  }
  const settlement = settlementSchema.safeParse(job.settlement)
  return !settlement.success || settlement.data.state !== "pending"
}

/**
 * R1: poll the job read until the settlement ends (settled, failed or uncertain), the bridge
 * passes its two hours, or ten minutes go by. Reads only; nothing is ever resent.
 */
async function waitForSettlement(
  ctx: CommandContext,
  key: string,
  id: string,
  first: Json,
  facts: BridgeFacts | undefined,
  /** This command just submitted the deposit itself. */
  sent = false,
): Promise<Json> {
  const deadline = ctx.deps.now() + BRIDGE_WAIT_MS
  let current = first
  while (!waitFinished(current, facts, sent) && ctx.deps.now() < deadline) {
    await ctx.deps.sleep(BRIDGE_WAIT_POLL_MS)
    current = { ...current, ...operationSchema.parse(await request(ctx, key, jobPath(current.kind as JobKind, id))) }
  }
  const field = bridgeStatusField(ctx, current, facts)
  const finished = waitFinished(current, facts, sent)
  if (!finished)
    outputNotice(
      ctx.deps,
      "stderr",
      "note",
      `Still not final after ten minutes. Re-check with candle swap status ${id} --wait.\n`.trim(),
    )
  return { ...current, ...field, waited: { final: finished } }
}
export async function decimalsFor(
  ctx: CommandContext,
  asset: string,
  client: () => Promise<SolanaClient>,
): Promise<number> {
  if (BASES[asset]) return BASES[asset].decimals
  const reader = await client()
  let result: { decimals?: unknown }
  try {
    result = await tradingRead(ctx, reader, () => reader.rpc.getTokenSupply(asset))
  } catch (error) {
    if (error instanceof TradingError) throw error
    throw new TradingError("RPC_FAILED", "Solana getTokenSupply failed; no automatic re-send was made.")
  }
  const decimals = result.decimals
  if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18)
    throw new TradingError("INVALID_RESPONSE", "RPC returned invalid mint decimals.")
  return decimals
}
/**
 * Prove, BEFORE anything is built, that this deployment can defer an embedded-wallet trade.
 *
 * The one failure this cannot recover from is an API that predates `deferExecution`: it ignores
 * the flag and executes inline, so by the time the response arrives the money has moved and the
 * confirmation prompt would be printing a receipt. Alpha runs behind staging by design, so this is
 * a real deployment to be pointed at, not a hypothetical one.
 *
 * Probing with THIS trade's own id is free and writes nothing. The prior-operation lookup has just
 * established that no row exists for it, so a deployment that has the route can only answer
 * JOB_NOT_FOUND, and one that does not answers without a Candle error code at all.
 */
async function assertDeferredExecuteSupported(ctx: CommandContext, key: string, id: string): Promise<void> {
  // BE-3923: a deployment that passed the probe is remembered per API URL for a day, so a trade
  // does not pay the extra round trip each time. Only a pass is cached, and a rollback is bounded
  // by the expiry.
  if (await executeProbePassed(ctx)) return
  try {
    await request(ctx, key, "/api/v1/trade/agent/execute", { clientTradeId: id })
  } catch (error) {
    if (error instanceof TradingError && error.code === "JOB_NOT_FOUND") {
      await rememberExecuteProbe(ctx)
      return
    }
    throw new TradingError(
      "EMBEDDED_PAYER_UNSUPPORTED",
      "This Candle deployment cannot hold an embedded-wallet trade back for confirmation, so the quote could not be shown before the money moved. Nothing was built. Name a TEE wallet with --wallet, or point at a deployment that has it.",
    )
  }
  // Unreachable against a correct server: there is no row for this id yet, so a 200 means the
  // route did something other than look one up, and nothing further should be built on it.
  throw new TradingError("INVALID_RESPONSE", "The execute route answered for a trade that does not exist.")
}

/** A bridge's legs cross two chains and cannot be hidden; the API refuses it, so it is refused here first. */
const HIDE_NOT_A_BRIDGE = "--hide applies to a swap on one chain. A bridge cannot be hidden; remove --hide."

/**
 * Whether this run may have built under its id: false only until it sends the first request that can
 * build, hold or execute under it. Every earlier request is a read.
 */
interface SwapAttempt {
  mayHaveBuilt: boolean
}

export async function swap(args: string[], ctx: CommandContext): Promise<number> {
  if (args.includes("--dry-run")) return swapCheck(args, ctx)
  const parsed = parseArgs(args, {
    valueFlags: ["--amount", "--percent", "--wallet", "--to", "--client-trade-id", "--slippage-bps", "--rpc-url"],
    booleanFlags: ["--yes", "--wait", "--wait-sent", "--hide"],
  })
  if ("error" in parsed) {
    writeUsageFailure(ctx.deps, parsed.error, ctx.json)
    return 2
  }
  const flags = parsed.values
  const hide = parsed.booleans.has("--hide")
  const waitSent = parsed.booleans.has("--wait-sent")
  const id = flags["--client-trade-id"] ?? `swap-${randomUUID()}`
  const freshId = flags["--client-trade-id"] === undefined
  const attempt: SwapAttempt = { mayHaveBuilt: false }
  const slippage = Number(flags["--slippage-bps"] ?? "50")
  if (!Number.isInteger(slippage) || slippage < 0 || slippage > AGENT_MAX_SLIPPAGE_BPS) {
    writeUsageFailure(ctx.deps, SLIPPAGE_RANGE_MESSAGE, ctx.json)
    return 2
  }
  if (
    parsed.positionals.length !== 2 ||
    Boolean(flags["--amount"]) === Boolean(flags["--percent"]) ||
    !validClientId(id)
  ) {
    writeUsageFailure(
      ctx.deps,
      // --wallet is optional since BE-249: an account with exactly one payer does not have to name
      // it, and the payer may now be the embedded wallet as well as a TEE one.
      "Usage: candle swap <from> <to> --amount <decimal> | --percent <n> [--wallet <tee-or-embedded>] [--to <tee>] [--wait | --wait-sent] [--hide] [--client-trade-id <id>] [--slippage-bps 50] [--rpc-url <url>] [--yes]. Solana: SOL, USDC, CNDL or a mint. Hood: ETH, USDG or a 0x token. SOL or USDC to ETH or USDG, or back, is a bridge between two TEE wallets.",
      ctx.json,
    )
    return 2
  }
  try {
    // Phase 4b (D6): the assets decide the chain, and both sides must agree, before any request.
    const fromAsset = classifyAsset(parsed.positionals[0] as string)
    const toAsset = classifyAsset(parsed.positionals[1] as string)
    // Ember 4c (R1): a base asset on each chain is a bridge. Every other cross-chain pair is still
    // CHAIN_MISMATCH below. --to only selects a bridge destination.
    const bridge = bridgePair(fromAsset, toAsset)
    if (
      waitSent &&
      (bridge ||
        fromAsset.chain !== "solana" ||
        toAsset.chain !== "solana" ||
        (fromAsset.base && toAsset.base) ||
        parsed.booleans.has("--wait"))
    ) {
      throw new TradingUsage("--wait-sent requires a Solana TEE token trade and cannot be combined with --wait.")
    }
    if (hide && bridge) throw new TradingUsage(HIDE_NOT_A_BRIDGE)
    if (bridge)
      return await bridgeSwap(ctx, {
        flags,
        yes: parsed.booleans.has("--yes"),
        wait: parsed.booleans.has("--wait"),
        id,
        attempt,
        slippage,
        ...bridge,
      })
    const unsupportedWait =
      "--to is for a bridge: SOL or USDC to ETH or USDG, or back. --wait follows a bridge or a Hood TEE swap. Follow a Hood swap with candle swap status --operation <id>; use candle swap status <client-trade-id> for a job."
    if (flags["--to"] !== undefined) throw new TradingUsage(unsupportedWait)
    const chain = pairChain(fromAsset, toAsset)
    const walletFlag = flags["--wallet"]
    const named = walletFlag === undefined ? undefined : walletNameChain(walletFlag)
    if (named !== undefined && named !== chain) throw chainMismatch(`--wallet ${safeText(walletFlag)}`, named, chain)
    if (chain === "hood")
      return await hoodSwap(ctx, {
        wait: parsed.booleans.has("--wait"),
        flags,
        yes: parsed.booleans.has("--yes"),
        hide,
        id,
        attempt,
        slippage,
        from: fromAsset,
        to: toAsset,
      })
    if (parsed.booleans.has("--wait")) throw new TradingUsage(unsupportedWait)
    const from = fromAsset.asset
    const to = toAsset.asset
    if (from === to) throw new TradingError("PAIR_UNSUPPORTED", "Choose two distinct assets.")
    const fromBase = baseAsset(from)
    const toBase = baseAsset(to)
    if (!fromBase && !toBase)
      throw new TradingError(
        "PAIR_UNSUPPORTED",
        "A token trade must have SOL, USDC or CNDL on one side; token-to-token routing is unavailable.",
      )
    // Validate syntax before network access. Mint precision is checked after its RPC read.
    if (flags["--amount"]) rawAmount(flags["--amount"], 18)
    const percent = flags["--percent"] ? BigInt(rawAmount(flags["--percent"], 6)) : undefined
    if (percent !== undefined && percent > 100_000_000n)
      throw new TradingError(
        "INVALID_AMOUNT",
        "Percent must be greater than 0 and at most 100 (up to six decimal places).",
      )
    const kind: OperationKind = fromBase && toBase ? "swap" : "trade"
    const key = await tradingKey(ctx)
    const solana = lazySolanaClient(ctx, flags["--rpc-url"])
    // BE-3923: the job, wallet and decimals reads are independent and read-only, so they run
    // together. Settled, not raced: the outcome is then read in the order the serial code had, so
    // a prior operation still wins over a wallet or RPC failure and no error changes.
    const [priorRun, payerRun, decimalsRun, outDecimalsRun] = await Promise.allSettled([
      lookupOperation(ctx, key, id, kind),
      tradingPayer(ctx, key, flags["--wallet"]),
      decimalsFor(ctx, from, solana),
      decimalsFor(ctx, to, solana),
    ])
    if (priorRun.status === "rejected") throw priorRun.reason
    if (priorRun.value) return printTradingResult(ctx, priorRun.value)
    if (payerRun.status === "rejected") throw payerRun.reason
    if (decimalsRun.status === "rejected") throw decimalsRun.reason
    if (outDecimalsRun.status === "rejected") throw outDecimalsRun.reason
    const payerWallet = payerRun.value
    if (waitSent && payerWallet.kind !== "tee") throw new TradingUsage("--wait-sent requires a Solana TEE wallet.")
    const decimals = decimalsRun.value
    const outDecimals = outDecimalsRun.value
    const wallet = payerWallet.kind === "tee" ? payerWallet.wallet : { address: payerWallet.address }
    let amountRaw: string
    if (percent !== undefined) {
      const reader = await solana()
      let balance: bigint
      if (from === "SOL") balance = await tradingRead(ctx, reader, () => reader.rpc.getBalance(wallet.address))
      else {
        const mint = BASES[from]?.mint ?? from
        const accounts = (
          await tradingRead(ctx, reader, () =>
            Promise.all([
              reader.rpc.getTokenAccountsByOwner(wallet.address, TOKEN_PROGRAM_ID),
              reader.rpc.getTokenAccountsByOwner(wallet.address, TOKEN_2022_PROGRAM_ID),
            ]),
          )
        ).flat()
        balance = accounts
          .filter((account) => account.mint === mint)
          .reduce((sum, account) => sum + BigInt(account.amountRaw), 0n)
      }
      amountRaw = ((balance * percent) / 100_000_000n).toString()
      if (amountRaw === "0")
        throw new TradingError("INVALID_AMOUNT", "The selected percentage rounds to zero raw units.")
    } else amountRaw = rawAmount(flags["--amount"] as string, decimals)
    if (BigInt(amountRaw) > BigInt(Number.MAX_SAFE_INTEGER))
      throw new TradingError("INVALID_AMOUNT", "Amount exceeds the venue's exact integer range.")
    attempt.mayHaveBuilt = true
    if (payerWallet.kind === "embedded" && kind === "trade") await assertDeferredExecuteSupported(ctx, key, id)
    if (!(await claimOperation(ctx, key, id, kind)))
      throw new TradingError("OPERATION_ALREADY_STARTED", "This machine already started this id; no write was resent.")
    writeFields(ctx.deps, "stderr", [["Operation", id]])
    const payer =
      payerWallet.kind === "tee" ? { type: "linked", linkedWalletId: payerWallet.wallet.id } : { type: "main" }
    const built =
      kind === "swap"
        ? await requestSwapBuild(ctx, key, {
            clientTradeId: id,
            from,
            to,
            amountRaw,
            maxSlippageBps: slippage,
            payer,
            ...(hide ? { hide: true } : {}),
          })
        : await request(ctx, key, "/api/v1/trade/agent/build", {
            clientTradeId: id,
            chain: "solana",
            mint: fromBase ? to : from,
            side: fromBase ? "buy" : "sell",
            quoteAsset: (fromBase ?? toBase)?.toLowerCase(),
            amountRaw,
            maxSlippageBps: slippage,
            payer,
            // BE-249. An embedded payer's /build executes inline unless it is asked not to, so
            // sending this is what keeps the prompt below a real dry run rather than a receipt.
            // Sent only for the embedded payer: a TEE payer's build never executed anyway, and
            // the route refuses the flag alongside a linked payer.
            ...(payerWallet.kind === "embedded" ? { deferExecution: true } : {}),
            // BE-3673: sent only when asked, so no other trade body carries the key.
            ...(hide ? { hide: true } : {}),
          })
    // Fail closed before anything is signed or executed: an API that ignored hide would make it public.
    assertHideEchoed(built, hide)
    if (built.job || built.status === "executed") return printTradingResult(ctx, { ...built, clientTradeId: id, kind })
    const data = swapBuildSchema.parse(kind === "swap" ? built.payload : built)
    if (kind === "swap" && (data.venue !== "jupiter" || data.recipient !== wallet.address))
      throw new TradingError("INVALID_RESPONSE", "A base swap must use Jupiter and return to its payer.")
    if (kind === "trade" && (built.chain !== "solana" || built.walletAddress !== wallet.address))
      throw new TradingError("INVALID_RESPONSE", "The token build does not name the requested Solana payer.")
    const artifacts =
      kind === "swap"
        ? { ...data, transactionBase64: undefined, quoteSource: undefined, quoteAsset: undefined }
        : data.artifacts
    if (!artifacts) throw new TradingError("INVALID_RESPONSE", "Missing quote artifacts.")
    if (kind === "trade" && artifacts.quoteAsset !== (fromBase ?? toBase)?.toLowerCase())
      throw new TradingError(
        "PAIR_UNSUPPORTED",
        `This token settles in ${artifacts.quoteAsset ?? "an unknown asset"}, not the requested pair. Nothing was signed.`,
      )
    if (
      data?.status !== "built" ||
      typeof data.minOutRaw !== "string" ||
      !/^\d+$/.test(data.minOutRaw) ||
      !data.fee ||
      !Number.isFinite(data.fee.bps)
    )
      throw new TradingError("INVALID_RESPONSE", "Candle did not return a complete quote; nothing was signed.")
    // Curve sells append the tier fee to the same transaction after the swap. Its on-chain
    // minOut is gross; display what remains for the payer after that separate fee transfer.
    const minimumRaw =
      !fromBase && artifacts.venue === "curve"
        ? (BigInt(data.minOutRaw) > BigInt(data.fee.feeRaw)
            ? BigInt(data.minOutRaw) - BigInt(data.fee.feeRaw)
            : 0n
          ).toString()
        : data.minOutRaw
    const quote = {
      intent: `Swap ${decimalAmount(amountRaw, decimals)} ${from} to ${to}`,
      wallet: wallet.address,
      venue: artifacts.quoteSource ?? artifacts.venue,
      priceImpactPct: artifacts.priceImpactPct ?? null,
      fee: data.fee,
      minimumReceived: `${decimalAmount(minimumRaw, outDecimals)} ${to}`,
      minOutRaw: data.minOutRaw,
      minimumReceivedRaw: minimumRaw,
      tokenRisks: artifacts.tokenRisks ?? [],
      ...(hide ? { hidden: HIDDEN_QUOTE_LINE } : {}),
    }
    if (!(await confirmQuote(ctx, quote, parsed.booleans.has("--yes"))))
      return printCancelledResult(ctx, { success: true, status: "cancelled", clientTradeId: id, kind, quote })
    // Checked for both payers, and before either second call. The server enforces the same window
    // (QUOTE_EXPIRED from /execute, the sign relay's own claim expiry for a TEE wallet); this is
    // the local half, which costs nothing and answers before a round trip.
    if (!Number.isFinite(data.expiresAt) || data.expiresAt <= ctx.deps.now())
      throw new TradingError("QUOTE_EXPIRED", "The quote expired before signing. Start a new intention with a new id.")
    // Embedded swaps submit the stored swap plan; embedded token trades keep /execute.
    if (payerWallet.kind === "embedded") {
      beforeSigning(ctx)
      const executed =
        kind === "swap"
          ? await request(ctx, key, "/api/v1/agent/swap/submit", { clientTradeId: id, swapId: data.swapId })
          : await request(ctx, key, "/api/v1/trade/agent/execute", { clientTradeId: id })
      const settled =
        kind === "swap"
          ? reportSettlement(
              ctx,
              (executed.payload as Json | undefined)?.settlement,
              { asset: to, decimals: outDecimals },
              id,
            )
          : {}
      return printTradingResult(ctx, {
        ...executed,
        ...settled,
        clientTradeId: id,
        kind,
        quote,
        wallet: safeText(payerWallet.address),
      })
    }
    const transaction = kind === "swap" ? data.transactionsBase64?.[0] : artifacts.transactionBase64
    if (kind === "swap" && data.transactionsBase64?.length !== 1)
      throw new TradingError("INVALID_RESPONSE", "A TEE swap must contain exactly one same-chain transaction.")
    if (!transaction) throw new TradingError("INVALID_RESPONSE", "Missing transaction.")
    // SEC-003: decode and simulate before the relay signs. The wallet pays the fee, spends at most
    // the confirmed amount (plus the tier fee on a buy, the one place it is a separate transfer out
    // of the input), receives at least the minimum the quote displayed (already net of the tier fee
    // wherever that comes out of the output), loses nothing else, and keeps control of every
    // account it owns.
    const feeRaw = BigInt(data.fee.feeRaw)
    const feeInInput = kind === "trade" && Boolean(fromBase)
    const solanaAssetOf = (asset: string) => (asset === "SOL" ? "SOL" : (BASES[asset]?.mint ?? asset))
    const reader = await solana()
    const problem = await tradingRead(ctx, reader, () =>
      solanaSpendProblem(transaction, wallet.address, reader.rpc, {
        kind: "swap",
        spend: solanaAssetOf(from),
        maxSpendRaw: BigInt(amountRaw) + (feeInInput ? feeRaw : 0n),
        receive: {
          asset: solanaAssetOf(to),
          minRaw: BigInt(minimumRaw),
        },
      }),
    )
    if (problem)
      throw new TradingError(
        "INVALID_RESPONSE",
        `The transaction Candle built does not match the confirmed quote (${safeText(problem)}); nothing was signed.`,
      )
    const signed = await relaySign(ctx, key, payerWallet.wallet, transaction)
    const result =
      kind === "swap"
        ? await request(ctx, key, "/api/v1/agent/swap/submit", {
            clientTradeId: id,
            swapId: data.swapId,
            signedTransactionsBase64: [signed],
          })
        : await request(ctx, key, "/api/v1/trade/agent/submit", {
            clientTradeId: id,
            signedTransactions: [signed],
            ...(waitSent ? { wait: "sent" } : {}),
          })
    // BE-505 (R8.4): the Solana submit carries `settlement` inside `payload`, beside `hashes`.
    const settled =
      kind === "swap"
        ? reportSettlement(
            ctx,
            (result.payload as Json | undefined)?.settlement,
            { asset: to, decimals: outDecimals },
            id,
          )
        : {}
    return printTradingResult(ctx, {
      ...result,
      clientTradeId: id,
      kind,
      quote,
      wallet: safeText(wallet.address),
      ...settled,
    })
  } catch (error) {
    // A fresh id that nothing was built under has no operation to name and no status to read.
    return tradingFailure(ctx, error, freshId && !attempt.mayHaveBuilt ? undefined : id)
  }
}

// ── Phase 4b-1: Hood (D6) ─────────────────────────────────────────────────────────────────────

/**
 * The EVM endpoint a Hood swap READS over, resolved only when a read needs one: a token's
 * `decimals()` and, for `--percent`, the payer's balance. Trading itself never touches it: the
 * server sets every nonce and fee, broadcasts, and reads every receipt (D6). The host is printed
 * once, on first use, never the URL.
 */
export function lazyEvmRpc(ctx: CommandContext, flag: string | undefined): () => EvmRpc {
  let rpc: EvmRpc | undefined
  return () => {
    if (rpc) return rpc
    const resolved = resolveEvmRpcUrl(flag, ctx.deps.env[EVM_RPC_URL_ENV], "--rpc-url")
    if ("error" in resolved) throw new TradingUsage(resolved.error)
    outputNotice(
      ctx.deps,
      "stderr",
      "note",
      `Reading from ${rpcHostOf(resolved.url)} (Hood RPC; reads only, nothing is sent there)\n`.trim(),
    )
    rpc = createEvmRpc(resolved.url, ctx.deps.fetch)
    return rpc
  }
}

async function evmRead<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof TradingError || error instanceof TradingUsage) throw error
    throw new TradingError("RPC_FAILED", `Reading ${what} over the Hood RPC failed; nothing was built or signed.`)
  }
}

export async function hoodDecimals(asset: TradeAsset, rpc: () => EvmRpc): Promise<number> {
  const base = asset.base ? HOOD_BASES[asset.base] : undefined
  if (base) return base.decimals
  const decimals = await evmRead(`${asset.asset} decimals()`, () => rpc().erc20Decimals(asset.asset))
  if (decimals > 36) throw new TradingError("INVALID_RESPONSE", "The token's decimals() is out of range.")
  return decimals
}

/**
 * Append one `token` line to the sealed EVM record for a leg that landed (D1). Never fails the
 * leg: any append that cannot run is a notice on stderr, and the leg's success stands.
 */
export async function recordTradedToken(
  ctx: CommandContext,
  wallet: string,
  token: string,
): Promise<string | undefined> {
  const skipped = (reason: string) =>
    `Notice: the sealed EVM record was not updated for ${token} (${reason}). The leg landed. A later sweep still finds this token with --token ${token}, or with --from-block.`
  const append = ctx.deps.appendEvmRecord
  let notice: string | undefined
  if (!append) notice = skipped("this CLI build has no sealed EVM record writer")
  else {
    try {
      const outcome = await append(ctx, { kind: "token", wallet: toChecksumAddress(wallet), token })
      notice = outcome.appended ? outcome.notice : skipped(outcome.notice)
    } catch (error) {
      notice = skipped(error instanceof Error ? error.message : "the append failed")
    }
  }
  if (notice) outputNotice(ctx.deps, "stderr", "note", `${safeText(notice)}\n`.trim())
  return notice
}

/** The legs a Hood trade or base swap may sign (D4). A launch's or a transfer's leg kind is refused. */
const HOOD_TRADE_LEGS: readonly LegKind[] = ["approval", "permit2Approval", "trade", "feeTransfer"]

function describeHoodLegs(
  first: SequencedBody,
  hasFee: boolean,
  primary: "trade" | "bridgeDeposit" = "trade",
): string[] {
  const kinds = plannedLegKinds(first.legKind, first.plannedLegCount, hasFee, primary)
  return kinds
    ? kinds.map((kind) => HOOD_LEG_NAMES[kind] ?? kind)
    : [`${first.plannedLegCount} legs, starting with ${HOOD_LEG_NAMES[first.legKind] ?? first.legKind}`]
}

/**
 * `candle swap` on Hood (D6): ETH <-> USDG on the base rail, or a token against ETH or USDG on the
 * trade rail. A Hood TEE wallet trades only through the sequenced rail (D4); the embedded Hood
 * wallet trades tokens through the deferred build and `/execute`, as it does on Solana.
 */
async function hoodSwap(
  ctx: CommandContext,
  args: {
    flags: Record<string, string>
    yes: boolean
    wait: boolean
    /** BE-3673: token trades only; a Hood base swap refuses it before this runs. */
    hide?: boolean
    id: string
    attempt: SwapAttempt
    slippage: number
    from: TradeAsset
    to: TradeAsset
  },
): Promise<number> {
  const { flags, id, from, to } = args
  if (from.asset === to.asset) throw new TradingError("PAIR_UNSUPPORTED", "Choose two distinct assets.")
  // Two tokens: a sell into the curve's own ERC-20 quote. The build must settle in exactly that token.
  const quoteToken = !from.base && !to.base ? (to.asset as `0x${string}`) : undefined
  if (flags["--amount"]) rawAmount(flags["--amount"], 18)
  const percent = flags["--percent"] ? BigInt(rawAmount(flags["--percent"], 6)) : undefined
  if (percent !== undefined && percent > 100_000_000n)
    throw new TradingError(
      "INVALID_AMOUNT",
      "Percent must be greater than 0 and at most 100 (up to six decimal places).",
    )
  const kind: OperationKind = from.base && to.base ? "swap" : "trade"
  const key = await tradingKey(ctx)
  const prior = await lookupOperation(ctx, key, id, kind)
  const replay = async (result: Json): Promise<number> => {
    if (!args.wait) return printTradingResult(ctx, result)
    const operation = (result.job as Json | undefined)?.operation as Json | undefined
    if (typeof operation?.operationId !== "string")
      throw new TradingUsage(
        `No Hood TEE operationId is available. Follow with candle swap status ${id}; a Hood TEE swap uses candle swap status --operation <id>.`,
      )
    return waitForHoodOperation(ctx, key, operation.operationId)
  }
  if (prior) return replay(prior)
  const payer = await tradingPayer(ctx, key, flags["--wallet"], "swap:write", "hood")
  if (args.wait && payer.kind !== "tee")
    throw new TradingUsage(
      `--wait follows a bridge or a Hood TEE swap. Follow this swap with candle swap status ${id}; a Hood TEE swap uses candle swap status --operation <id>.`,
    )
  const payerAddress = payer.kind === "tee" ? payer.wallet.address : payer.address
  const rpc = lazyEvmRpc(ctx, flags["--rpc-url"])
  const decimals = await hoodDecimals(from, rpc)
  const outDecimals = await hoodDecimals(to, rpc)
  let amountRaw: string
  if (percent !== undefined) {
    const balance =
      from.asset === "ETH"
        ? await evmRead("the ETH balance", () => rpc().getBalance(payerAddress))
        : await evmRead(`the ${from.asset} balance`, () =>
            rpc().erc20BalanceOf(from.asset === "USDG" ? HOOD_USDG_ADDRESS : from.asset, payerAddress),
          )
    amountRaw = ((balance * percent) / 100_000_000n).toString()
    if (amountRaw === "0") throw new TradingError("INVALID_AMOUNT", "The selected percentage rounds to zero raw units.")
  } else amountRaw = rawAmount(flags["--amount"] as string, decimals)
  args.attempt.mayHaveBuilt = true
  if (payer.kind === "embedded" && kind === "trade") await assertDeferredExecuteSupported(ctx, key, id)
  const payerBody = payer.kind === "tee" ? { type: "linked", linkedWalletId: payer.wallet.id } : { type: "main" }
  const base = from.base ?? to.base
  const settles = (base ?? to.asset).toLowerCase()
  const token = from.base ? to.asset : from.asset
  const intent = `Swap ${decimalAmount(amountRaw, decimals)} ${from.asset} to ${to.asset} on Hood`
  const swapBody: Json = {
    clientTradeId: id,
    from: from.asset,
    to: to.asset,
    amountRaw,
    maxSlippageBps: args.slippage,
    payer: payerBody,
    ...(args.hide ? { hide: true } : {}),
  }
  const tradeBody: Json = {
    clientTradeId: id,
    chain: "hood",
    mint: token,
    side: from.base ? "buy" : "sell",
    ...(base ? { quoteAsset: base.toLowerCase() } : {}),
    amountRaw,
    maxSlippageBps: args.slippage,
    payer: payerBody,
    ...(payer.kind === "embedded" ? { deferExecution: true } : {}),
    ...(args.hide ? { hide: true } : {}),
  }
  // BE-3369 (BE-3361 4.5): a Hood TEE payer previews first. The preview holds nothing, so a run that
  // stops before confirmation (no TTY, a decline, a held wallet, too little gas) leaves the wallet
  // free. An API without the route answers a bare 404, and the build-then-confirm flow below runs.
  let preview: HoodPreviewBody | undefined
  if (payer.kind === "tee") {
    preview = await hoodPreview(ctx, key, kind === "swap" ? swapBody : tradeBody, kind)
    if (preview) {
      if (!sameEvmAddress(preview.walletAddress, payerAddress))
        throw new TradingError(
          "INVALID_RESPONSE",
          "The Hood preview does not name the requested payer; nothing was built.",
        )
      if (kind === "trade" && preview.artifacts.quoteAsset !== settles)
        throw new TradingError(
          "PAIR_UNSUPPORTED",
          `This token settles in ${safeText(preview.artifacts.quoteAsset ?? "an unknown asset")}, not ${safeText(base ?? to.asset)}. Nothing was built.`,
        )
      if (quoteToken && preview.artifacts.quoteDecimals !== outDecimals)
        throw new TradingError(
          "INVALID_RESPONSE",
          `The Hood preview names ${preview.artifacts.quoteDecimals ?? "no"} decimals for ${quoteToken}, which reports ${outDecimals}. Nothing was built.`,
        )
      const shown = {
        ...previewQuote(preview, { intent, wallet: payerAddress, kind, token, from, to, outDecimals }),
        ...(args.hide ? { hidden: HIDDEN_QUOTE_LINE } : {}),
      }
      const stop = previewStop(preview)
      if (stop) {
        printQuote(ctx, shown)
        return tradingFailure(ctx, stop)
      }
      let confirmed: boolean
      try {
        confirmed = await confirmQuote(ctx, shown, args.yes)
      } catch (error) {
        if (!(error instanceof TradingError && error.code === "CONFIRMATION_REQUIRED")) throw error
        // Nothing was built, so there is no operation to name and no status to read.
        return tradingFailure(
          ctx,
          new TradingError(error.code, `${error.message} Nothing was built; the wallet is not held.`, {
            details: { walletHeld: false, clientTradeId: id },
          }),
        )
      }
      if (!confirmed) {
        outputNotice(ctx.deps, "stderr", "note", "Nothing was built or signed; the wallet is not held.")
        return printCancelledResult(ctx, {
          success: true,
          status: "cancelled",
          clientTradeId: id,
          kind,
          quote: shown,
          walletHeld: false,
        })
      }
    }
  }
  if (!(await claimOperation(ctx, key, id, kind)))
    throw new TradingError("OPERATION_ALREADY_STARTED", "This machine already started this id; no write was resent.")
  writeFields(ctx.deps, "stderr", [["Operation", id]])
  // The confirmed build carries the previewed minimum and fee: a plan that moved answers QUOTE_MOVED
  // before the server takes the lock. Both fields are consent, not intent, and stay out of requestHash.
  const accepted = preview ? { acceptMinOutRaw: preview.minOutRaw, acceptFeeBps: preview.fee.bps } : {}
  let built: Json
  try {
    built = preview
      ? await hoodPost(
          ctx,
          key,
          kind === "swap" ? "/api/v1/agent/swap/build" : "/api/v1/trade/agent/build",
          kind === "swap" ? { ...swapBody, ...accepted } : { ...tradeBody, ...accepted },
        )
      : kind === "swap"
        ? await requestSwapBuild(ctx, key, swapBody)
        : await request(ctx, key, "/api/v1/trade/agent/build", tradeBody)
  } catch (error) {
    if (preview && error instanceof TradingError && error.code === "QUOTE_MOVED")
      return tradingFailure(ctx, quoteMoved(preview, error.details ?? {}, { to: to.asset, outDecimals }))
    throw error
  }
  // BE-3673: fail closed. A TEE hold taken by this build is released by the cancel hint below.
  try {
    assertHideEchoed(built, Boolean(args.hide))
  } catch (error) {
    const held = typeof built.operationId === "string" ? built.operationId : undefined
    throw held && error instanceof TradingError ? withCancelHint(error, held) : error
  }
  if (built.job || built.status === "executed") return replay({ ...built, clientTradeId: id, kind })
  const body = (kind === "swap" ? built.payload : built) as Json | undefined
  // BE-3369 (4.5 step 6): after a confirmed build holds the wallet, a failure before any leg is signed
  // names the way out. Only on an API that has the preview, so it has cancel too.
  const holdId = preview && typeof body?.operationId === "string" ? body.operationId : undefined
  let signedAny = false
  try {
    const data = swapBuildSchema.parse(body)
    const echoed = kind === "swap" ? body?.recipient : body?.walletAddress
    if (body?.chain !== "hood" || typeof echoed !== "string" || echoed.toLowerCase() !== payerAddress.toLowerCase())
      throw new TradingError(
        "INVALID_RESPONSE",
        "The Hood build does not name the requested payer; nothing was signed.",
      )
    const artifacts =
      kind === "swap"
        ? { ...data, quoteAsset: undefined, quoteDecimals: undefined, quoteSource: undefined }
        : data.artifacts
    if (!artifacts) throw new TradingError("INVALID_RESPONSE", "Missing quote artifacts.")
    if (kind === "trade" && artifacts.quoteAsset !== settles)
      throw new TradingError(
        "PAIR_UNSUPPORTED",
        `This token settles in ${safeText(artifacts.quoteAsset ?? "an unknown asset")}, not ${safeText(base ?? to.asset)}. Nothing was signed.`,
      )
    if (quoteToken && artifacts.quoteDecimals !== outDecimals)
      throw new TradingError(
        "INVALID_RESPONSE",
        `The Hood build names ${artifacts.quoteDecimals ?? "no"} decimals for ${quoteToken}, which reports ${outDecimals}. Nothing was signed.`,
      )
    // D4: a Hood TEE wallet signs one leg at a time. A deployment that answers with every leg at
    // once predates the sequenced rail, and its legs are never signed from this wallet.
    let sequenced: SequencedBody | undefined
    if (payer.kind === "tee") {
      const parsed = sequencedSchema.safeParse(body)
      if (!parsed.success)
        throw new TradingError(
          "SEQUENCED_RAIL_REQUIRED",
          "A Hood TEE wallet trades one leg at a time, and this Candle deployment did not answer with a sequenced leg. Nothing was signed.",
        )
      sequenced = parsed.data
    }
    // BE-3711: a sell whose build quotes nothing is consumed for nothing. Release the hold, refuse,
    // and sign nothing; the build's minimum out is the quote's own floor, so zero means a zero quote.
    if (!from.base && BigInt(data.minOutRaw) === 0n) {
      const release = sequenced ? await cancelHeldOperation(ctx, key, sequenced.operationId) : undefined
      throw new TradingError(
        "SELL_PAYS_ZERO",
        `This sell is too small to pay anything: the quote is zero, so it would take the tokens and return nothing. Sell a larger amount. Nothing was signed.${release && sequenced ? ` ${releaseNote(release, sequenced)}` : ""}`,
      )
    }
    // Defensive (4.5 step 5): the server already refused a moved quote before the lock. A build that
    // still came back worse than what was confirmed is released here and never signed.
    if (
      preview &&
      sequenced &&
      (BigInt(data.minOutRaw) < BigInt(preview.minOutRaw) || data.fee.bps !== preview.fee.bps)
    ) {
      const release = await cancelHeldOperation(ctx, key, sequenced.operationId)
      const moved = quoteMoved(
        preview,
        { minOutRaw: data.minOutRaw, feeBps: data.fee.bps },
        { to: to.asset, outDecimals },
        `Candle built a worse quote than the one confirmed; nothing was signed. ${releaseNote(release, sequenced)}`,
      )
      return tradingFailure(
        ctx,
        new TradingError(moved.code, moved.message, {
          details: { ...moved.details, ...releaseFacts(release, sequenced) },
        }),
      )
    }
    const minimumRaw =
      !from.base && artifacts.venue === "curve"
        ? (BigInt(data.minOutRaw) > BigInt(data.fee.feeRaw)
            ? BigInt(data.minOutRaw) - BigInt(data.fee.feeRaw)
            : 0n
          ).toString()
        : data.minOutRaw
    const quote: QuoteDisplay & Json = {
      intent,
      wallet: payerAddress,
      venue: artifacts.quoteSource ?? artifacts.venue,
      priceImpactPct: artifacts.priceImpactPct ?? null,
      fee: data.fee,
      minimumReceived: `${decimalAmount(minimumRaw, outDecimals)} ${to.asset}`,
      minOutRaw: data.minOutRaw,
      minimumReceivedRaw: minimumRaw,
      tokenRisks: artifacts.tokenRisks ?? [],
      ...(args.hide ? { hidden: HIDDEN_QUOTE_LINE } : {}),
    }
    if (sequenced) {
      const leg = sequenced.nextLeg
      const maxFee = BigInt(leg.maxFeePerGas)
      const reserve = sweepReserveFloor(maxFee, kind === "trade" ? [token] : [])
      quote.legs = describeHoodLegs(sequenced, BigInt(data.fee.feeRaw) > 0n)
      quote.gas = `the ${sequenced.legKind} leg up to ${formatUnits(BigInt(leg.gas) * maxFee, 18)} ETH (gas ${leg.gas} at ${formatUnits(maxFee, 9)} gwei); each later leg is priced by Candle when it becomes next`
      quote.reserve = `at least ${formatUnits(reserve.wei, 18)} ETH stays in the wallet for a sweep home (${reserve.erc20Transfers} ERC-20 transfers and the final ETH transfer at twice the fee); a trade never spends it`
      quote.operationId = sequenced.operationId
    }
    // With a preview the member already confirmed; the build's own quote is recorded, not asked again.
    if (!preview) {
      let confirmed: boolean
      try {
        confirmed = await confirmQuote(ctx, quote, args.yes)
      } catch (error) {
        // BE-3369 (4.5 step 7): the legacy build already holds the wallet. Release it, then refuse.
        if (!(sequenced && error instanceof TradingError && error.code === "CONFIRMATION_REQUIRED")) throw error
        const release = await cancelHeldOperation(ctx, key, sequenced.operationId)
        outputNotice(ctx.deps, "stderr", "note", releaseNote(release, sequenced))
        throw new TradingError(error.code, error.message, {
          ...(error.suggestion ? { suggestion: error.suggestion } : {}),
          details: { clientTradeId: id, ...releaseFacts(release, sequenced) },
        })
      }
      if (!confirmed) {
        const release = sequenced ? await cancelHeldOperation(ctx, key, sequenced.operationId) : undefined
        if (sequenced && release) outputNotice(ctx.deps, "stderr", "note", releaseNote(release, sequenced))
        return printCancelledResult(ctx, {
          success: true,
          status: "cancelled",
          clientTradeId: id,
          kind,
          quote,
          ...(sequenced && release ? releaseFacts(release, sequenced) : {}),
        })
      }
    }
    if (!Number.isFinite(data.expiresAt) || data.expiresAt <= ctx.deps.now())
      throw new TradingError("QUOTE_EXPIRED", "The quote expired before signing. Start a new intention with a new id.")
    if (payer.kind === "embedded") {
      beforeSigning(ctx)
      const executed =
        kind === "swap"
          ? await request(ctx, key, "/api/v1/agent/swap/submit", { clientTradeId: id, swapId: data.swapId })
          : await request(ctx, key, "/api/v1/trade/agent/execute", { clientTradeId: id })
      const settled =
        kind === "swap"
          ? reportSettlement(
              ctx,
              (executed.payload as Json | undefined)?.settlement,
              { asset: to.asset, decimals: outDecimals },
              id,
            )
          : {}
      return printTradingResult(ctx, {
        ...executed,
        ...settled,
        clientTradeId: id,
        kind,
        quote,
        wallet: safeText(payerAddress),
      })
    }
    const wallet = payer.wallet as TradingWallet
    if (wallet.chain !== "evm" || !sequenced)
      throw chainMismatch(`TEE wallet ${wallet.id}`, wallet.chain === "evm" ? "hood" : "solana", "hood")
    const operationId = sequenced.operationId
    const recorded = kind === "trade" ? [token, ...(quoteToken ? [quoteToken] : [])] : [HOOD_USDG_ADDRESS]
    const notices: string[] = []
    // Every leg is held to what was confirmed here (hood-legs.ts): the input asset and amount, the
    // pinned routers or the registry's curve for this token, and the fee the quote showed, paid to
    // the treasury the chain names (the build's `fee.treasury` is display only). A base swap carries
    // no fee, so any fee leg on it is refused.
    const feeRaw = BigInt(data.fee.feeRaw)
    const feeAsset = quoteToken ?? (artifacts.quoteAsset === "usdg" ? "usdg" : "eth")
    const checkLeg = hoodTradeLegCheck({
      wallet: wallet.address,
      inputToken: from.asset === "ETH" ? undefined : from.asset === "USDG" ? HOOD_USDG_ADDRESS : from.asset,
      amountRaw: BigInt(amountRaw),
      outputToken: to.asset === "ETH" ? undefined : to.asset === "USDG" ? HOOD_USDG_ADDRESS : to.asset,
      minOutRaw: BigInt(data.minOutRaw),
      venue: kind === "trade" && artifacts.venue === "curve" ? "curve" : "dex",
      ...(kind === "trade" && feeRaw > 0n ? { fee: { cap: feeRaw, asset: feeAsset } } : {}),
      treasury: () => hoodFeeTreasury(rpc()),
      curve: () => registeredCurveFor(rpc(), token),
    })
    const execute = () =>
      runSequencedLegs(ctx, key, {
        wallet,
        first: sequenced,
        submitPath: kind === "swap" ? "/api/v1/agent/swap/submit" : "/api/v1/trade/agent/submit",
        submitFields: kind === "swap" ? { clientTradeId: id, swapId: data.swapId } : { clientTradeId: id },
        unwrap: (answer) => (kind === "swap" ? ((answer.payload ?? {}) as Json) : answer),
        clientId: id,
        kind,
        allowedLegs: HOOD_TRADE_LEGS,
        checkLeg,
        onSigned: () => {
          signedAny = true
        },
        onLanded: async (_leg: LandedLeg) => {
          for (const traded of recorded) {
            const notice = await recordTradedToken(ctx, wallet.address, toChecksumAddress(traded))
            if (notice) notices.push(notice)
          }
        },
      })
    let run: Awaited<ReturnType<typeof execute>>
    try {
      run = await execute()
    } catch (error) {
      if (error instanceof SignCancelled) throw await cancelledHolding(ctx, key, sequenced)
      if (args.wait && error instanceof TradingError && (error.exitCode === 3 || error.details?.stage === "reverted"))
        return waitForHoodOperation(ctx, key, operationId, error.details)
      throw error
    }
    if (args.wait) return waitForHoodOperation(ctx, key, operationId)
    // BE-505 (R8.4): the Hood sequenced `completed` payload carries `settlement` itself.
    const settled =
      kind === "swap" ? reportSettlement(ctx, run.final.settlement, { asset: to.asset, decimals: outDecimals }, id) : {}
    return printTradingResult(ctx, {
      ...run.final,
      ...settled,
      clientTradeId: id,
      kind,
      chain: "hood",
      quote,
      wallet: safeText(wallet.address),
      operationId,
      landedLegs: run.landed,
      evmRecord: { token: toChecksumAddress(recorded[0] as string), notices },
    })
  } catch (error) {
    throw holdId && !signedAny ? withCancelHint(error, holdId) : error
  }
}

// ── BE-3369 (BE-3361 B3): a Hood TEE preview before confirmation, and swap cancel ────────────

/** `POST /trade/agent/preview` and `POST /agent/swap/preview` (BE-3368): display facts only, never signable. */
export const hoodPreviewSchema = z
  .object({
    mode: z.literal("preview"),
    chain: z.literal("hood"),
    walletAddress: z.string().min(1),
    artifacts: z
      .object({
        venue: z.string(),
        quoteSource: z.string().optional(),
        priceImpactPct: z.string().nullable().optional(),
        quoteAsset: z.string().optional(),
        quoteDecimals: z.number().int().nonnegative().optional(),
        tokenRisks: z.array(z.object({ mint: z.string(), message: z.string() }).passthrough()).default([]),
      })
      .passthrough(),
    fee: z.object({ bps: z.number().int().nonnegative(), feeRaw: z.string().regex(/^\d+$/) }).passthrough(),
    expectedOutRaw: z.string().regex(/^\d+$/),
    minOutRaw: z.string().regex(/^\d+$/),
    legs: z.array(z.string()).min(1),
    firstLeg: z.object({
      kind: z.string(),
      gas: z.string().regex(/^\d+$/),
      maxFeePerGas: z.string().regex(/^\d+$/),
      maxPriorityFeePerGas: z.string().regex(/^\d+$/),
    }),
    gas: z
      .object({
        ok: z.boolean(),
        shortfallWei: z.string().optional(),
        requiredWei: z.string().optional(),
        reserveWei: z.string().optional(),
        balanceWei: z.string().optional(),
      })
      .passthrough(),
    wallet: z
      .object({
        held: z.boolean(),
        guarded: z.boolean().optional(),
        operationId: z.string().optional(),
        expiresAt: z.number().finite().optional(),
        cancelCommand: z.string().optional(),
        statusCommand: z.string().optional(),
      })
      .passthrough(),
    limitsChecked: z.string().optional(),
    quotedAt: z.number().finite().optional(),
  })
  .passthrough()
type HoodPreviewBody = z.infer<typeof hoodPreviewSchema>

/** Error-envelope fields a Hood preview, build or cancel refusal carries that the CLI keeps (all additive). */
const HOOD_ERROR_FACTS = [
  "field",
  "operationId",
  "cancelCommand",
  "statusCommand",
  "statusPath",
  "retryAfter",
  "reason",
  "stage",
  "safeAction",
  "expectedOutRaw",
  "minOutRaw",
  "feeBps",
  "shortfallWei",
  "requiredWei",
  "reserveWei",
  "balanceWei",
] as const

/**
 * One POST that keeps the refusal's facts (QUOTE_MOVED's numbers, WALLET_BUSY's cancel command).
 * `optional`: a bare 404 with no Candle error code is an API that predates the route, answered
 * `undefined`; a Candle 404 (OPERATION_NOT_FOUND) is a refusal like any other.
 */
async function hoodPost(ctx: CommandContext, key: string, path: string, body: Json): Promise<Json>
async function hoodPost(
  ctx: CommandContext,
  key: string,
  path: string,
  body: Json,
  optional: true,
): Promise<Json | undefined>
async function hoodPost(
  ctx: CommandContext,
  key: string,
  path: string,
  body: Json,
  optional = false,
): Promise<Json | undefined> {
  const result = await apiRequest(path, {
    apiUrl: ctx.apiUrl,
    credentials: { apiKey: key },
    auth: "key",
    method: "POST",
    body,
    fetch: ctx.deps.fetch,
    env: ctx.deps.env,
  })
  if (result.ok) {
    if (!result.body || typeof result.body !== "object")
      throw new TradingError("INVALID_RESPONSE", "Candle returned an invalid response.")
    return result.body as Json
  }
  if (optional && result.status === 404 && result.code === undefined) return undefined
  const error = (result.raw as { error?: Json } | null | undefined)?.error
  const details: Json = {}
  for (const field of HOOD_ERROR_FACTS) {
    if (error?.[field] !== undefined) details[field] = error[field]
  }
  throw new TradingError(result.code ?? "REQUEST_FAILED", safeText(result.message), {
    ...(Object.keys(details).length ? { details } : {}),
  })
}

/** The preview for this rail, or `undefined` on an API without the route (legacy flow). */
export async function hoodPreview(
  ctx: CommandContext,
  key: string,
  buildBody: Json,
  kind: OperationKind,
): Promise<HoodPreviewBody | undefined> {
  // `hide` is placed on the build only: the preview holds nothing and records nothing.
  const { clientTradeId: _ignored, deferExecution: _never, hide: _hide, ...previewBody } = buildBody
  const answer = await hoodPost(
    ctx,
    key,
    kind === "swap" ? "/api/v1/agent/swap/preview" : "/api/v1/trade/agent/preview",
    previewBody,
    true,
  )
  if (!answer) return undefined
  const parsed = hoodPreviewSchema.safeParse(answer)
  if (!parsed.success)
    throw new TradingError("INVALID_RESPONSE", "Candle did not return a complete Hood preview; nothing was built.")
  return parsed.data
}

const HOOD_LEG_NAMES: Record<string, string> = {
  approval: "approve",
  permit2Approval: "Permit2 approve",
  trade: "trade",
  feeTransfer: "fee",
  bridgeDeposit: "bridge deposit",
}

/** The quote a preview shows: the same lines a build's quote shows, with no operation behind it. */
export function previewQuote(
  preview: HoodPreviewBody,
  args: {
    intent: string
    wallet: string
    kind: OperationKind
    token: string
    from: TradeAsset
    to: TradeAsset
    outDecimals: number
  },
): QuoteDisplay & Json {
  const { artifacts, fee, firstLeg } = preview
  const minimumRaw =
    !args.from.base && artifacts.venue === "curve"
      ? (BigInt(preview.minOutRaw) > BigInt(fee.feeRaw)
          ? BigInt(preview.minOutRaw) - BigInt(fee.feeRaw)
          : 0n
        ).toString()
      : preview.minOutRaw
  const maxFee = BigInt(firstLeg.maxFeePerGas)
  const reserve = sweepReserveFloor(maxFee, args.kind === "trade" ? [args.token] : [])
  return {
    intent: args.intent,
    wallet: args.wallet,
    venue: artifacts.quoteSource ?? artifacts.venue,
    priceImpactPct: artifacts.priceImpactPct ?? null,
    fee,
    minimumReceived: `${decimalAmount(minimumRaw, args.outDecimals)} ${args.to.asset}`,
    minOutRaw: preview.minOutRaw,
    minimumReceivedRaw: minimumRaw,
    expectedOutRaw: preview.expectedOutRaw,
    tokenRisks: artifacts.tokenRisks,
    legs: preview.legs.map((kind) => HOOD_LEG_NAMES[kind] ?? kind),
    gas: `the ${firstLeg.kind} leg up to ${formatUnits(BigInt(firstLeg.gas) * maxFee, 18)} ETH (gas ${firstLeg.gas} at ${formatUnits(maxFee, 9)} gwei); each later leg is priced by Candle when it becomes next`,
    reserve: `at least ${formatUnits(reserve.wei, 18)} ETH stays in the wallet for a sweep home (${reserve.erc20Transfers} ERC-20 transfers and the final ETH transfer at twice the fee); a trade never spends it`,
    ...(preview.limitsChecked ? { limitsChecked: preview.limitsChecked } : {}),
  }
}

const weiText = (value: string | undefined) =>
  value !== undefined && /^\d+$/.test(value) ? `${formatUnits(BigInt(value), 18)} ETH` : "unknown"

/** A preview that must not reach the prompt: too little gas (4.5 step 2) or a held wallet (step 3). */
export function previewStop(preview: HoodPreviewBody): TradingError | undefined {
  const { gas, wallet } = preview
  const gasFacts: Json = {}
  if (!gas.ok)
    for (const field of ["shortfallWei", "requiredWei", "reserveWei", "balanceWei"] as const)
      if (gas[field] !== undefined) gasFacts[field] = gas[field]
  const gasText = `The wallet holds ${weiText(gas.balanceWei)} and needs ${weiText(gas.requiredWei)} for gas (including a ${weiText(gas.reserveWei)} reserve), short by ${weiText(gas.shortfallWei)}.`
  if (!gas.ok && !wallet.held)
    return new TradingError("GAS_INSUFFICIENT", `${gasText} Nothing was built; the wallet is not held.`, {
      suggestion: "Add ETH to the wallet, then run the swap again.",
      details: { ...gasFacts, walletHeld: false },
    })
  if (!wallet.held) return undefined
  // A held or guarded wallet outranks a gas shortfall: keep the hold facts and the gas facts together.
  const gasNote = gas.ok ? "" : ` ${gasText} Gas is also short; deal with the hold first, then add ETH.`
  const operationId = safeText(wallet.operationId ?? "unknown")
  const statusCommand = `candle swap status --operation ${operationId}`
  if (wallet.guarded)
    return new TradingError(
      "WALLET_BUSY",
      `This wallet has an unresolved operation ${operationId}; it may have been broadcast. Do not repeat the trade. Nothing was built.${gasNote}`,
      {
        suggestion: `Read: ${safeText(wallet.statusCommand ?? statusCommand)}`,
        details: {
          walletHeld: true,
          guarded: true,
          operationId: wallet.operationId,
          statusCommand: wallet.statusCommand ?? statusCommand,
          ...gasFacts,
        },
      },
    )
  const until = wallet.expiresAt !== undefined ? ` until ${new Date(wallet.expiresAt).toISOString()}` : ""
  return new TradingError(
    "WALLET_BUSY",
    `Operation ${operationId} holds this wallet${until}. Nothing was built.${gasNote}`,
    {
      suggestion: wallet.cancelCommand
        ? `If nobody confirmed it, release it with ${safeText(wallet.cancelCommand)}; it refuses if a leg may have been signed.`
        : `Another key opened it; it ends when it finishes or its window closes. Read: ${statusCommand}`,
      details: {
        walletHeld: true,
        operationId: wallet.operationId,
        ...gasFacts,
        ...(wallet.expiresAt !== undefined ? { retryAfter: wallet.expiresAt } : {}),
        ...(wallet.cancelCommand ? { cancelCommand: wallet.cancelCommand } : {}),
      },
    },
  )
}

/** QUOTE_MOVED (4.2): the previewed and the current numbers, side by side. Nothing is held. */
function quoteMoved(
  preview: HoodPreviewBody,
  current: Json,
  out: { to: string; outDecimals: number },
  lead = "The quote moved after the preview. Nothing was built; the wallet is not held.",
): TradingError {
  const minOut =
    typeof current.minOutRaw === "string" && /^\d+$/.test(current.minOutRaw) ? current.minOutRaw : undefined
  const feeBps = typeof current.feeBps === "number" ? current.feeBps : undefined
  const minimum = (raw: string | undefined) =>
    raw === undefined ? "unknown" : `${decimalAmount(raw, out.outDecimals)} ${out.to}`
  return new TradingError(
    "QUOTE_MOVED",
    `${lead} Minimum received ${minimum(preview.minOutRaw)} -> ${minimum(minOut)}; tier fee ${preview.fee.bps} -> ${feeBps ?? "unknown"} bps.`,
    {
      suggestion: "Run the swap again to see the new quote.",
      details: {
        previewed: { minOutRaw: preview.minOutRaw, feeBps: preview.fee.bps, expectedOutRaw: preview.expectedOutRaw },
        current: {
          ...(minOut !== undefined ? { minOutRaw: minOut } : {}),
          ...(feeBps !== undefined ? { feeBps } : {}),
          ...(typeof current.expectedOutRaw === "string" ? { expectedOutRaw: current.expectedOutRaw } : {}),
        },
      },
    },
  )
}

const hoodCancelPath = (operationId: string) =>
  `/api/v1/agent/hood-tee/operations/${encodeURIComponent(operationId)}/cancel`
const hoodCancelCommand = (operationId: string) => `candle swap cancel --operation ${operationId}`

type Release =
  | { state: "released" }
  | { state: "ended"; status: string }
  | { state: "unavailable" }
  | { state: "refused"; code: string; message: string }

/** Ask the server to end an operation this run built and nobody confirmed. Never throws. */
async function cancelHeldOperation(ctx: CommandContext, key: string, operationId: string): Promise<Release> {
  try {
    const answer = await hoodPost(ctx, key, hoodCancelPath(operationId), {}, true)
    if (!answer) return { state: "unavailable" }
    if (answer.status === "cancelled" && answer.unchanged !== true) return { state: "released" }
    return { state: "ended", status: safeText(answer.status ?? "unknown") }
  } catch (error) {
    return {
      state: "refused",
      code: error instanceof TradingError ? error.code : "REQUEST_FAILED",
      message: safeText(error instanceof Error ? describeRpcFailure(error) : String(error)),
    }
  }
}

function releaseNote(release: Release, held: SequencedBody): string {
  const id = held.operationId
  const until = new Date(held.expiresAt).toISOString()
  switch (release.state) {
    case "released":
      return `Nothing was signed. Operation ${id} was cancelled; the wallet is not held.`
    case "ended":
      return `Nothing was signed. Operation ${id} already ended (${release.status}); the wallet is not held.`
    case "unavailable":
      return `Nothing was signed. Operation ${id} holds this wallet until ${until}; a new Hood trade from it is refused as WALLET_BUSY until then.`
    case "refused":
      return `Nothing was signed. Operation ${id} holds this wallet until ${until}; cancel answered ${release.code} (${release.message.replace(/\.$/, "")}). A new Hood trade from it is refused as WALLET_BUSY until then.`
  }
}

function releaseFacts(release: Release, held: SequencedBody): Json {
  if (release.state === "released" || release.state === "ended")
    return { operationId: held.operationId, walletHeld: false, released: release.state === "released" }
  return {
    operationId: held.operationId,
    walletHeld: true,
    walletHeldUntil: held.expiresAt,
    ...(release.state === "refused" ? { cancelRefused: { code: release.code, message: release.message } } : {}),
  }
}

/**
 * Surface roles 3b: an agent-wallet call its MCP client cancelled after the build held the wallet
 * and before any leg was signed. The hold is released as a declined confirmation releases it, and
 * the refusal carries what the release answered.
 */
async function cancelledHolding(ctx: CommandContext, key: string, held: SequencedBody): Promise<TradingError> {
  const release = await cancelHeldOperation(ctx, key, held.operationId)
  const cancelled = new SignCancelled()
  return new TradingError(cancelled.code, `The MCP client cancelled this call. ${releaseNote(release, held)}`, {
    exitCode: cancelled.exitCode,
    details: releaseFacts(release, held),
  })
}

/** A refusal after the confirmed build held the wallet and before any leg was signed (4.5 step 6). */
function withCancelHint(error: unknown, operationId: string): unknown {
  // A parse or unexpected failure before any signature is a refusal too: normalize it so the hint still lands.
  if (error instanceof TradingError && error.exitCode !== 1) return error
  const refusal =
    error instanceof TradingError
      ? error
      : new TradingError(
          "TRADING_FAILED",
          `The build response could not be used: ${safeText(error instanceof Error ? describeRpcFailure(error) : String(error))}. Nothing was signed.`,
        )
  const hint = `Operation ${operationId} may still hold this wallet. If no leg was signed, release it with ${hoodCancelCommand(operationId)}; it refuses if a leg may have been signed.`
  return new TradingError(refusal.code, refusal.message, {
    suggestion: refusal.suggestion ? `${refusal.suggestion} ${hint}` : hint,
    details: { ...(refusal.details ?? {}), operationId, cancelCommand: hoodCancelCommand(operationId) },
  })
}

const SWAP_CANCEL_USAGE = "Usage: candle swap cancel --operation <operationId>"

/**
 * `candle swap cancel --operation <id>` (BE-3361 4.4, 4.5): end a Hood TEE trade or swap operation
 * no leg of which can have been signed, so the wallet is free before its 30-minute window closes.
 * Only the key that opened the operation may cancel it. The server decides; this never signs.
 *
 * Exit 0 cancelled or already ended; 3 when a leg may have been signed (do not repeat the trade);
 * 1 for every other refusal; 2 on usage.
 */
export async function swapCancel(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--operation"] })
  const id = "error" in parsed || parsed.positionals.length ? undefined : parsed.values["--operation"]
  if (id === undefined || !validClientId(id)) {
    writeUsageFailure(ctx.deps, SWAP_CANCEL_USAGE, ctx.json)
    return 2
  }
  const statusCommand = `candle swap status --operation ${id}`
  try {
    const key = await tradingKey(ctx)
    const answer = await hoodPost(ctx, key, hoodCancelPath(id), {}, true)
    if (!answer)
      throw new TradingError(
        "CANCEL_UNAVAILABLE",
        `This Candle deployment has no swap cancel. Nothing changed; operation ${id} releases the wallet when its 30-minute window closes.`,
        { suggestion: `Read: ${statusCommand}` },
      )
    const released = answer.status === "cancelled" && answer.unchanged !== true
    const message = released
      ? `Operation ${id} released; nothing was signed.`
      : `Operation ${id} already ended (${safeText(answer.status ?? "unknown")}).`
    ctx.deps.stdout.write(ctx.json ? `${JSON.stringify({ ...answer, operationId: id, message })}\n` : `${message}\n`)
    return 0
  } catch (error) {
    if (error instanceof TradingError && error.code === "MAY_BE_SIGNED")
      return tradingFailure(
        ctx,
        new TradingError(
          error.code,
          `A leg of ${id} may have been signed. Not released. Do not repeat the trade. Read: ${statusCommand}.`,
          { exitCode: 3, details: { ...(error.details ?? {}), operationId: id } },
        ),
      )
    return tradingFailure(ctx, error)
  }
}

// ── Ember Phase 4c: the bridge (R1, R4) ──────────────────────────────────────────────────────

/** A bridge build's payload (`POST /agent/swap/build` for a TEE payer on a cross-chain pair). */
const bridgeBuildSchema = z
  .object({
    status: z.literal("built"),
    swapId: z.string().min(1),
    venue: z.string(),
    fee: z.object({ bps: z.number(), feeRaw: z.string() }).passthrough(),
    expectedOutRaw: z.string().regex(/^\d+$/),
    expiresAt: z.number().finite(),
    recipient: z.string().min(1),
    statusChecks: z.array(z.string()).default([]),
    transactionsBase64: z.array(z.string()).optional(),
    walletAddress: z.string().optional(),
    venueCostUsd: z.number().finite().optional(),
    venueTimeEstimateSec: z.number().finite().optional(),
  })
  .passthrough()

/** The payer's spendable balance of a bridge's origin asset, for `--percent`. */
async function bridgeOriginBalance(
  ctx: CommandContext,
  from: BridgeAsset,
  address: string,
  solana: () => Promise<SolanaClient>,
  evm: () => EvmRpc,
): Promise<bigint> {
  if (from === "ETH") return evmRead("the ETH balance", () => evm().getBalance(address))
  if (from === "USDG") return evmRead("the USDG balance", () => evm().erc20BalanceOf(HOOD_USDG_ADDRESS, address))
  const reader = await solana()
  if (from === "SOL") return tradingRead(ctx, reader, () => reader.rpc.getBalance(address))
  const mint = BASES.USDC?.mint
  const accounts = (
    await tradingRead(ctx, reader, () =>
      Promise.all([
        reader.rpc.getTokenAccountsByOwner(address, TOKEN_PROGRAM_ID),
        reader.rpc.getTokenAccountsByOwner(address, TOKEN_2022_PROGRAM_ID),
      ]),
    )
  ).flat()
  return accounts
    .filter((account) => account.mint === mint)
    .reduce((sum, account) => sum + BigInt(account.amountRaw), 0n)
}

/**
 * `candle swap` across chains (Ember 4c, R1): a TEE wallet on one chain pays, this key's TEE wallet
 * on the other chain receives, and Relay carries it. The server resolves and checks the destination,
 * caps the origin asset and verifies Relay's steps (4c-ED-1, 4c-ED-3, 4c-ED-5); this command checks
 * again before anything is signed (4c-ED-6): the recipient is a TEE wallet this key lists, Candle
 * charges nothing, and every leg or the Solana deposit is exactly the confirmed one.
 */
async function bridgeSwap(
  ctx: CommandContext,
  args: {
    flags: Record<string, string>
    yes: boolean
    wait: boolean
    id: string
    attempt: SwapAttempt
    slippage: number
    from: BridgeAsset
    to: BridgeAsset
  },
): Promise<number> {
  const { flags, id, from, to } = args
  const origin = BRIDGE_ASSETS[from].chain
  const destination = BRIDGE_ASSETS[to].chain
  const walletFlag = flags["--wallet"]
  const named = walletFlag === undefined ? undefined : walletNameChain(walletFlag)
  if (named !== undefined && named !== origin) throw chainMismatch(`--wallet ${safeText(walletFlag)}`, named, origin)
  if (flags["--amount"]) rawAmount(flags["--amount"], 18)
  const percent = flags["--percent"] ? BigInt(rawAmount(flags["--percent"], 6)) : undefined
  if (percent !== undefined && percent > 100_000_000n)
    throw new TradingError(
      "INVALID_AMOUNT",
      "Percent must be greater than 0 and at most 100 (up to six decimal places).",
    )
  const key = await tradingKey(ctx)
  const prior = await lookupOperation(ctx, key, id, "swap")
  if (prior)
    return printTradingResult(ctx, {
      ...prior,
      ...bridgeStatusField(ctx, prior, bridgeFactsOf((await savedOperation(ctx, key, id))?.bridge)),
    })
  const payer = await tradingPayer(ctx, key, walletFlag, "swap:write", origin)
  if (payer.kind !== "tee")
    throw new TradingError(
      "CHAIN_MISMATCH",
      `Only a TEE wallet bridges, and the embedded wallet ${safeText(payer.address)} is not one. Name a ${chainName(origin)} TEE wallet with --wallet. Nothing was built.`,
    )
  const wallet = payer.wallet

  // 4c-ED-1: the destination is this key's own TEE wallet on the other chain, and nothing else.
  const { rows } = await listTradingWallets(ctx, key, "swap:write")
  const onDestination = rows.filter((row) => rowChain(row) === destination)
  const toFlag = flags["--to"]
  let toWalletId: string | undefined
  let candidates = onDestination.filter((row) => row.active)
  if (toFlag !== undefined) {
    const matches = rows.filter((row) => matchesName(row, toFlag))
    const match = matches[0]
    if (matches.length > 1)
      throw new TradingError(
        "TEE_WALLET_REQUIRED",
        `"${safeText(toFlag)}" matches ${matches.length} TEE wallets on this key: ${matches.map(describeWallet).join("; ")}. Name one by id or address.`,
      )
    if (!match || rowChain(match) !== destination)
      throw new TradingError(
        "BRIDGE_DESTINATION_MISSING",
        `--to ${safeText(toFlag)} is not a ${chainName(destination)} TEE wallet on this key. A bridge lands only in this key's own TEE wallet on ${chainName(destination)}${onDestination.length > 0 ? `: ${onDestination.map(describeWallet).join("; ")}` : ""}. Nothing was built.`,
      )
    if (!match.active)
      throw new TradingError(
        "TEE_WALLET_INACTIVE",
        `The destination ${describeWallet(match)} is not a verified-active TEE wallet. Nothing was built.`,
      )
    toWalletId = match.id
    candidates = [match]
  } else if (candidates.length !== 1) {
    throw new TradingError(
      "BRIDGE_DESTINATION_MISSING",
      candidates.length === 0
        ? `This key has no active ${chainName(destination)} TEE wallet to bridge into. Promote one onto this key (candle vault promote), then bridge. Nothing was built.`
        : `This key has more than one ${chainName(destination)} TEE wallet; name the destination with --to: ${candidates.map(describeWallet).join("; ")}. Nothing was built.`,
    )
  }

  const solana = lazySolanaClient(ctx, flags["--rpc-url"])
  const evm = lazyEvmRpc(ctx, flags["--rpc-url"])
  const decimals = BRIDGE_ASSETS[from].decimals
  let amountRaw: string
  if (percent !== undefined) {
    const balance = await bridgeOriginBalance(ctx, from, wallet.address, solana, evm)
    amountRaw = ((balance * percent) / 100_000_000n).toString()
    if (amountRaw === "0") throw new TradingError("INVALID_AMOUNT", "The selected percentage rounds to zero raw units.")
  } else amountRaw = rawAmount(flags["--amount"] as string, decimals)
  args.attempt.mayHaveBuilt = true
  if (!(await claimOperation(ctx, key, id, "swap")))
    throw new TradingError("OPERATION_ALREADY_STARTED", "This machine already started this id; no write was resent.")
  writeFields(ctx.deps, "stderr", [["Operation", id]])
  const built = await requestSwapBuild(ctx, key, {
    clientTradeId: id,
    from,
    to,
    amountRaw,
    maxSlippageBps: args.slippage,
    payer: { type: "linked", linkedWalletId: wallet.id },
    ...(toWalletId !== undefined ? { toWalletId } : {}),
  })
  if (built.job || built.status === "executed")
    return printTradingResult(ctx, { ...built, clientTradeId: id, kind: "swap" })
  const body = (built.payload ?? {}) as Json
  const parsedBuild = bridgeBuildSchema.safeParse(body)
  if (!parsedBuild.success)
    throw new TradingError("INVALID_RESPONSE", "Candle did not return a complete bridge quote; nothing was signed.")
  const data = parsedBuild.data
  if (data.venue !== "relay")
    throw new TradingError(
      "INVALID_RESPONSE",
      `A bridge goes through Relay, not ${safeText(data.venue)}; nothing was signed.`,
    )
  // 4c-AD-4: a swap between two base assets is free. A fee here is not the quote this command shows.
  if (data.fee.bps !== 0 || data.fee.feeRaw !== "0")
    throw new TradingError(
      "INVALID_RESPONSE",
      "A bridge carries no Candle fee, and this quote has one; nothing was signed.",
    )
  const recipient = candidates.find((row) =>
    destination === "hood" ? sameEvmAddress(row.address, data.recipient) : row.address === data.recipient,
  )
  if (!recipient)
    throw new TradingError(
      "INVALID_RESPONSE",
      `Candle named ${safeText(data.recipient)} as the destination, which is not ${toWalletId !== undefined ? "the TEE wallet --to named" : `this key's ${chainName(destination)} TEE wallet`}; nothing was signed.`,
    )
  const facts: BridgeFacts = {
    from,
    to,
    recipient: recipient.address,
    ...(data.statusChecks[0] !== undefined ? { statusCheck: data.statusChecks[0] } : {}),
  }
  await saveOperationBridge(ctx, key, id, { ...facts })

  // 4c-ED-6: the CLI's own check of what is about to be signed, before the prompt.
  const refused = (problem: string) =>
    new TradingError(
      "RELAY_STEP_REFUSED",
      `Relay's deposit did not pass this machine's check (${problem}); nothing was signed.`,
    )
  let sequenced: SequencedBody | undefined
  let transaction: string | undefined
  const hoodOrigin = from === "ETH" || from === "USDG" ? from : undefined
  if (hoodOrigin) {
    const parsedLeg = sequencedSchema.safeParse(body)
    if (!parsedLeg.success)
      throw new TradingError(
        "SEQUENCED_RAIL_REQUIRED",
        "A Hood TEE wallet bridges one leg at a time, and this Candle deployment did not answer with a sequenced leg. Nothing was signed.",
      )
    sequenced = parsedLeg.data
    if (typeof data.walletAddress !== "string" || !sameEvmAddress(data.walletAddress, wallet.address))
      throw new TradingError(
        "INVALID_RESPONSE",
        "The Hood build does not name the requested payer; nothing was signed.",
      )
    const plan = plannedLegKinds(sequenced.legKind, sequenced.plannedLegCount, false, "bridgeDeposit")
    if (!bridgePlanAdmitted(hoodOrigin, plan))
      throw refused(`the plan is ${sequenced.plannedLegCount} leg(s) starting with ${sequenced.legKind}`)
    const problem = relayHoodLegProblem(sequenced.legKind, sequenced.nextLeg, {
      origin: hoodOrigin,
      payer: wallet.address,
      amountRaw,
    })
    if (problem) throw refused(problem)
  } else {
    if (data.transactionsBase64?.length !== 1)
      throw refused(`Candle returned ${data.transactionsBase64?.length ?? 0} transactions, not one deposit`)
    transaction = data.transactionsBase64[0] as string
    const reader = await solana()
    const problem = await tradingRead(ctx, reader, () =>
      relaySolanaDepositProblem(transaction as string, wallet.address, reader.rpc),
    )
    if (problem) throw refused(problem)
    // SEC-003: the depository is the only program called; the simulation holds it to the amount.
    // The wallet deposits at most the confirmed amount of the confirmed asset, loses nothing else,
    // and keeps control of every account it owns. Where Relay holds the deposit is Relay's.
    const spent = await tradingRead(ctx, reader, () =>
      solanaSpendProblem(transaction as string, wallet.address, reader.rpc, {
        kind: "swap",
        spend: from === "SOL" ? "SOL" : (BASES[from]?.mint ?? from),
        maxSpendRaw: BigInt(amountRaw),
      }),
    )
    if (spent) throw refused(spent)
  }

  const outDecimals = BRIDGE_ASSETS[to].decimals
  // Relay's quote carries no guaranteed minimum; the bound is its estimate less the slippage it
  // was quoted with.
  const minimumRaw = ((BigInt(data.expectedOutRaw) * BigInt(10_000 - args.slippage)) / 10_000n).toString()
  const quote: QuoteDisplay & Json = {
    intent: `Bridge ${decimalAmount(amountRaw, decimals)} ${from} on ${chainName(origin)} to ${to} on ${chainName(destination)}`,
    wallet: wallet.address,
    venue: "relay",
    priceImpactPct: null,
    minimumReceived: `${decimalAmount(minimumRaw, outDecimals)} ${to} (Relay's estimate ${decimalAmount(data.expectedOutRaw, outDecimals)} ${to}, less the ${args.slippage} bps slippage bound)`,
    minimumReceivedRaw: minimumRaw,
    expectedOutRaw: data.expectedOutRaw,
    destination: `${recipient.label ? `${recipient.label} ` : ""}${recipient.address} (${chainName(destination)} TEE wallet on this key)`,
    candleFee: "none",
    relayFees: data.venueCostUsd !== undefined ? `about $${data.venueCostUsd} as Relay reports it` : "not reported",
    estimatedTime:
      data.venueTimeEstimateSec !== undefined
        ? `about ${data.venueTimeEstimateSec}s as Relay reports it`
        : "not reported",
    tokenRisks: [],
  }
  if (sequenced) {
    const leg = sequenced.nextLeg
    const maxFee = BigInt(leg.maxFeePerGas)
    const reserve = sweepReserveFloor(maxFee, [])
    quote.legs = describeHoodLegs(sequenced, false, "bridgeDeposit")
    quote.gas = `the ${sequenced.legKind} leg up to ${formatUnits(BigInt(leg.gas) * maxFee, 18)} ETH (gas ${leg.gas} at ${formatUnits(maxFee, 9)} gwei); each later leg is priced by Candle when it becomes next`
    quote.reserve = `at least ${formatUnits(reserve.wei, 18)} ETH stays in the wallet for a sweep home (${reserve.erc20Transfers} ERC-20 transfers and the final ETH transfer at twice the fee); a bridge never spends it`
    quote.operationId = sequenced.operationId
  }
  if (!(await confirmQuote(ctx, quote, args.yes))) {
    if (sequenced)
      outputNotice(
        ctx.deps,
        "stderr",
        "note",
        `Nothing was signed. Operation ${sequenced.operationId} holds this wallet until ${new Date(sequenced.expiresAt).toISOString()}; a new Hood trade or sweep from it waits until then.\n`.trim(),
      )
    return printCancelledResult(ctx, {
      success: true,
      status: "cancelled",
      clientTradeId: id,
      kind: "swap",
      quote,
      ...(sequenced ? { operationId: sequenced.operationId, walletHeldUntil: sequenced.expiresAt } : {}),
    })
  }
  if (!Number.isFinite(data.expiresAt) || data.expiresAt <= ctx.deps.now())
    throw new TradingError("QUOTE_EXPIRED", "The quote expired before signing. Start a new intention with a new id.")

  let result: Json
  let depositHash: string | undefined
  if (sequenced && hoodOrigin) {
    const held = sequenced
    const run = await runSequencedLegs(ctx, key, {
      wallet,
      first: sequenced,
      submitPath: "/api/v1/agent/swap/submit",
      submitFields: { clientTradeId: id, swapId: data.swapId },
      unwrap: (answer) => (answer.payload ?? {}) as Json,
      clientId: id,
      kind: "swap",
      primaryLeg: "bridgeDeposit",
      allowedLegs: bridgeLegKinds(hoodOrigin),
      checkLeg: (kind, leg) =>
        relayHoodLegProblem(kind, leg, { origin: hoodOrigin, payer: wallet.address, amountRaw }) === null,
      onLanded: async () => {},
    }).catch(async (error: unknown) => {
      throw error instanceof SignCancelled ? await cancelledHolding(ctx, key, held) : error
    })
    depositHash = run.landed.find((leg) => leg.kind === "bridgeDeposit")?.hash
    result = {
      ...run.final,
      chain: "hood",
      operationId: sequenced.operationId,
      landedLegs: run.landed,
    }
  } else {
    const signed = await relaySign(ctx, key, wallet, transaction as string)
    const submitted = await request(ctx, key, "/api/v1/agent/swap/submit", {
      clientTradeId: id,
      swapId: data.swapId,
      signedTransactionsBase64: [signed],
    })
    const payload = (submitted.payload ?? {}) as Json
    const hashes = Array.isArray(payload.hashes) ? payload.hashes.filter((h): h is string => typeof h === "string") : []
    depositHash = hashes[0]
    result = submitted
  }
  outputNotice(
    ctx.deps,
    "stderr",
    "note",
    `Deposit ${depositHash ? safeText(depositHash) : "sent"}: filling.${args.wait ? "" : ` Check it with candle swap status ${id} (add --wait to follow it).`}\n`.trim(),
  )
  const receipt: Json = {
    ...result,
    clientTradeId: id,
    kind: "swap",
    bridge: { from, to, destination: recipient.address, ...(depositHash ? { depositHash } : {}) },
    quote,
    wallet: safeText(wallet.address),
  }
  if (!args.wait) return printTradingResult(ctx, receipt)
  // The deposit is out. A read that fails while following it is not a failed bridge: the receipt
  // still prints, so nobody sends it again under a new id.
  try {
    const found = await lookupOperation(ctx, key, id, "swap")
    if (!found) return printTradingResult(ctx, { ...receipt, waited: { final: false } })
    const waited = await waitForSettlement(ctx, key, id, found, facts, true)
    return printTradingResult(ctx, {
      ...receipt,
      job: waited.job,
      bridgeStatus: waited.bridgeStatus,
      waited: waited.waited,
    })
  } catch (error) {
    const reason = safeText(error instanceof Error ? describeRpcFailure(error) : String(error))
    outputNotice(
      ctx.deps,
      "stderr",
      "warning",
      `Could not follow the bridge (${reason}). The deposit was sent; do not send it again. Re-check with candle swap status ${id} --wait.\n`.trim(),
    )
    return printTradingResult(ctx, { ...receipt, waited: { final: false, error: reason } })
  }
}

/** Explicit operation-id mode never probes a rail client id or reaches a signer. */
async function hoodOperationRead(
  ctx: CommandContext,
  id: string,
  candidateHash?: string,
  recover = false,
  wait = false,
): Promise<number> {
  if (!validClientId(id)) {
    writeUsageFailure(ctx.deps, "An operationId is required", ctx.json)
    return 2
  }
  try {
    const key = await tradingKey(ctx)
    if (wait) return await waitForHoodOperation(ctx, key, id)
    const path = `/api/v1/agent/hood-tee/operations/${encodeURIComponent(id)}${recover ? "/recover" : ""}`
    const result = await request(ctx, key, path, recover ? (candidateHash ? { candidateHash } : {}) : undefined)
    const operation = result.operation as Json | undefined
    const guard = operation?.guard as Json | undefined
    const output = JSON.stringify(result, null, ctx.json ? undefined : 2)
    ctx.deps.stdout.write(`${ctx.json ? output : terminalLines(output)}\n`)
    if (guard)
      ctx.deps.stderr.write(
        `${safeText(guard.reason)}: ${safeText(guard.clearingCondition)} Read: candle swap status --operation ${id}.\n`,
      )
    return guard?.recoveryRequired === true || (operation?.recovery as Json | undefined)?.recoveryRequired === true
      ? 3
      : 0
  } catch (error) {
    if (error instanceof TradingError && ["JOB_NOT_FOUND", "NOT_FOUND", "HTTP_404"].includes(error.code))
      ctx.deps.stderr.write("Operation lookup unavailable on this server; read the job by its client id.\n")
    return tradingFailure(ctx, error)
  }
}
export async function swapRecover(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--operation", "--hash"] })
  if (
    "error" in parsed ||
    parsed.positionals.length ||
    !parsed.values["--operation"] ||
    (parsed.values["--hash"] !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(parsed.values["--hash"]))
  ) {
    writeUsageFailure(ctx.deps, "Usage: candle swap recover --operation <operationId> [--hash <0x…>]", ctx.json)
    return 2
  }
  return hoodOperationRead(ctx, parsed.values["--operation"], parsed.values["--hash"], true)
}
