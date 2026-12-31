/**
 * Hyperliquid phase 1 D (BE-1584, spec 2026-10-17-hyperliquid-phase1-d-management-actions-design.md,
 * sections 3, 6 and 8): the two multi-step management plans, post-open take-profit / stop-loss
 * changes and flatten, run the same way by every Candle surface.
 *
 * Neither is a new signer or a single venue action. Each step is one ordinary Candle build (a
 * targeted cancel, a reducing trigger, a reducing IOC close), checked by `verifyPerpsBuildAgainstVenue`
 * against this machine's own read of Hyperliquid, signed through the relay, submitted to
 * Hyperliquid from here, and judged on the venue's answer per leg. A step that is not confirmed
 * stops what depends on it; nothing is retried in a loop, no compensating order is ever placed, and
 * an incomplete plan is reported as incomplete with every confirmed effect and every remaining
 * target named.
 *
 * `packages/cli/src/hyperliquid-manage.ts` and `packages/mcp/src/hyperliquid-manage.ts` are
 * byte-identical copies of this file (drift tests enforce it). The signing and market helpers it
 * imports are copied the same way.
 */
import {
  HYPERLIQUID_EXCHANGE_URLS,
  type HyperliquidNetwork,
  type HyperliquidSnapshotPosition,
  type HyperliquidTypedData,
  type HyperliquidVenueMarkets,
  type HyperliquidWalletSnapshot,
  hyperliquidCancelTargetGone,
  hyperliquidCoinDex,
  hyperliquidExchangeBody,
  hyperliquidExchangeOutcome,
  hyperliquidInfoRead,
  hyperliquidSnapshotFrom,
  hyperliquidWalletSnapshot,
  isSpotVenueCoin,
  type PerpsIntentMethod,
  snapshotPosition,
  verifyPerpsBuildAgainstVenue,
} from "./hyperliquid"
import { type PerpsDexTerms, parsePerpDexs, perpsAssetId, perpsCollateralName } from "./hyperliquid-markets"

/** At most this many signed steps per invocation (spec D, section 8); the caller invokes again. */
export const PERPS_FLATTEN_MAX_STEPS = 100

export type PerpsStepStatus = "planned" | "built" | "submitted" | "confirmed" | "rejected" | "unknown" | "skipped"

export interface PerpsWorkflowPreview extends Record<string, unknown> {
  terms?: PerpsDexTerms
}

export type PerpsBuildReview = (step: PerpsWorkflowStep, preview: PerpsWorkflowPreview) => Promise<boolean>

/** One step of a plan, as it ended. `exchangeBody` is kept whenever a signature exists but did not settle. */
export interface PerpsWorkflowStep {
  step: number
  kind: "cancel" | "attach" | "close"
  coin: string
  leg?: "tp" | "sl"
  target: { oid: number; cloid: string | null } | null
  perpOrderId: string | null
  nonce: number | null
  /** The new order's cloid (an attach or a close), when it has one. */
  cloid: string | null
  status: PerpsStepStatus
  /** The build's disclosures, including venue terms and fee warning; retained in every mode. */
  preview?: PerpsWorkflowPreview
  detail?: string
  signature?: string
  exchange?: unknown
  exchangeBody?: unknown
  /** A close: what the venue reports filled, and what of the planned size is left. */
  filledSz?: string
  remainingSz?: string
  /** What the pre-sign check rested on, when it was not the usual read (a close checked against the mark). */
  note?: string
}

export interface PerpsWorkflowResult {
  operation: "tpsl" | "flatten"
  walletId: string
  address: string
  network: HyperliquidNetwork
  /** Epoch ms of the last venue read this result rests on. */
  readAt: number
  /** True only when every step settled as planned and, for flatten, a final read showed nothing left. */
  complete: boolean
  steps: PerpsWorkflowStep[]
  /** What is still open: targets not acted on, positions not closed, legs not placed. */
  remaining: Record<string, unknown>[]
  warnings: string[]
  /** Flatten: the exchanges this run cancelled and closed on (`all`, or `main-perps`). */
  scope?: PerpsFlattenScope
  /**
   * Flatten: the whole account, whatever the scope: true when the final read of every perp exchange
   * shows no perps position or order, false when anything is open on any of them, null when nothing is
   * known to be open but some exchange (or the builder-exchange list) went unread. `complete` covers
   * the run's scope only.
   */
  accountFlat?: boolean | null
  /** Flatten: every exchange the final read could not read (`dex` null: the builder-exchange list itself), in scope or not. */
  unread?: PerpsFlattenUnread[]
  /** Flatten: the Hyperliquid request weight this run counted, every read and submit included. */
  weight?: number
  /** Take-profit / stop-loss legs on the venue that Candle did not build: listed, never touched. */
  unowned?: { leg: "tp" | "sl"; oid: number; cloid: string | null; triggerPx: string | null }[]
  /** Flatten: the spot orders resting at the last read, left as they are. */
  spotOrders?: HyperliquidWalletSnapshot["spotOrders"]
  /** Flatten: the outcome-market (HIP-4, `#<n>`) orders resting at the last read, left as they are: not perps. */
  outcomeOrders?: HyperliquidWalletSnapshot["spotOrders"]
}

/** A refusal before anything was signed: the plan could not be made safely. */
export class PerpsWorkflowError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message)
  }
}

type Fetcher = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status?: number; text(): Promise<string>; headers?: { get(name: string): string | null } }>

/**
 * What a surface supplies. `build` posts one Candle build and returns its body, or throws an Error
 * carrying the Candle `code`; `read` gets one Candle read. `sign` asks the relay for one signature.
 * `confirm` sees the whole plan once, before the first signature; a surface whose caller already
 * expressed intent (an SDK or MCP call) passes none, and never invents a prompt.
 */
export interface PerpsWorkflowIo {
  network: HyperliquidNetwork
  walletId: string
  address: string
  builder: string
  keyReduceOnly: boolean
  fetcher: Fetcher
  now: () => number
  build(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>>
  read(path: string): Promise<Record<string, unknown>>
  sign(typedData: HyperliquidTypedData): Promise<string>
  /** `no-submit` builds and checks the first step only; `sign-only` signs the first step only. */
  mode: "submit" | "no-submit" | "sign-only"
  confirm?(plan: { steps: PerpsWorkflowStep[]; warnings: string[] }): Promise<boolean>
  /**
   * BE-3755 (scope 4): called for every built step, after the venue check and before anything is
   * signed, with the build's own preview (the market's dex, oracle, deployer, margin, collateral and
   * venue fee, and any fee warning). False declines the step: nothing is signed or submitted.
   * No-submit returns the preview without invoking the hook. Agent callers may omit this hook;
   * their invocation expresses intent, and the result still retains every built step's preview.
   */
  reviewBuild?: PerpsBuildReview
  /** A random 16-byte cloid. */
  cloid(): string
  /** Flatten on a shared IP (hosted MCP): the budget its order reads on exchanges with no position wait on. */
  budget?: PerpsFlattenBudget
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code
  return typeof code === "string" ? code : "REQUEST_FAILED"
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Build, check against the venue, sign and submit one step, recording how it ended: `confirmed`,
 * `price` (refused before signing only for a flatten close's price bound), or `failed`.
 */
async function runStep(
  io: PerpsWorkflowIo,
  step: PerpsWorkflowStep,
  warnings: string[],
  path: string,
  body: Record<string, unknown>,
  intent: { method: PerpsIntentMethod; params: Record<string, unknown> },
  venues?: ReadonlyMap<string, HyperliquidVenueMarkets>,
): Promise<"confirmed" | "price" | "gone" | "failed"> {
  // Candle's server signs the embedded wallet's build when it builds it, so a refusal after the build
  // stops the send; any other wallet signs here, after every check.
  const embedded = io.walletId === "embedded"
  const unsent = embedded ? "Nothing was sent." : "Nothing was signed."
  let build: Record<string, unknown>
  try {
    build = await io.build(path, { walletId: io.walletId, ...body })
  } catch (err) {
    step.status = "rejected"
    step.detail = `${errorCode(err)}: ${errorText(err)}`
    return "failed"
  }
  if (body.hide === true && build.hide !== true) {
    // An API that predates hide (or has it off) would place this order publicly: sign nothing.
    step.status = "rejected"
    step.detail = `HIDE_NOT_CONFIRMED: the API did not echo hide: true. ${unsent}`
    return "failed"
  }
  if (build.preview && typeof build.preview === "object" && !Array.isArray(build.preview)) {
    step.preview = build.preview as PerpsWorkflowPreview
    const warning = step.preview.terms?.feeWarning
    if (typeof warning === "string" && warning && !warnings.includes(warning)) warnings.push(warning)
  }
  if (build.replayed === true) {
    step.status = "skipped"
    step.detail = "This client id already names an operation; nothing was signed"
    return "failed"
  }
  step.perpOrderId = typeof build.perpOrderId === "string" ? build.perpOrderId : null
  step.nonce = typeof build.nonce === "number" ? build.nonce : null
  if (typeof build.cloid === "string") step.cloid = build.cloid
  const check = await verifyPerpsBuildAgainstVenue(build as never, {
    builder: io.builder,
    network: io.network,
    address: io.address,
    intent,
    fetcher: io.fetcher,
    now: io.now,
    keyReduceOnly: io.keyReduceOnly,
    ...(venues ? { venues } : {}),
  })
  if (!check.ok) {
    if (check.limit === "orderGone") {
      // A flatten cancel whose order filled or was canceled since the scan: nothing left to cancel.
      step.status = "skipped"
      step.detail = `${check.reason}; nothing to cancel. ${unsent}`
      return "gone"
    }
    step.status = "rejected"
    step.detail = `${embedded ? "Refused to send this build" : "Refused to sign this build"}: ${check.reason}. ${unsent}`
    return check.limit === "price" ? "price" : "failed"
  }
  if (check.note) step.note = check.note
  step.status = "built"
  if (io.mode === "no-submit") return "failed"
  if (io.reviewBuild) {
    if (!(await io.reviewBuild(step, step.preview ?? {}))) {
      step.status = "skipped"
      step.detail = `Declined at the market terms review. ${unsent}`
      return "failed"
    }
  }
  let signature: string
  try {
    signature = await io.sign(build.typedData as HyperliquidTypedData)
  } catch (err) {
    step.status = "rejected"
    step.detail = `The relay did not sign (${errorCode(err)}: ${errorText(err)}). Nothing was submitted.`
    return "failed"
  }
  step.signature = signature
  const exchangeBody = hyperliquidExchangeBody(
    build.action as Record<string, unknown>,
    build.nonce as number,
    signature,
  )
  if (io.mode === "sign-only") {
    step.exchangeBody = exchangeBody
    return "failed"
  }
  let exchange: unknown
  try {
    const res = await io.fetcher(HYPERLIQUID_EXCHANGE_URLS[io.network], {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(exchangeBody),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status ?? "error"}${res.status === 429 ? " (rate limited)" : ""}`)
    exchange = JSON.parse(text)
  } catch (err) {
    // Signed but not known to have landed: kept for recovery, never broadcast again automatically.
    step.status = "unknown"
    step.detail = `Signed, but the submit to Hyperliquid did not answer (${errorText(err)}). Reconcile before acting again.`
    step.exchangeBody = exchangeBody
    return "failed"
  }
  step.exchange = exchange
  const outcome = hyperliquidExchangeOutcome(exchange)
  if (outcome.status === "confirmed") {
    step.status = "confirmed"
    return "confirmed"
  }
  if (venues && intent.method === "cancel" && hyperliquidCancelTargetGone(outcome)) {
    // Filled or canceled between the check and the submit: Hyperliquid cancelled nothing, and there
    // is nothing left to cancel.
    step.status = "skipped"
    step.detail = `Hyperliquid answered that the order was already filled or canceled: ${outcome.error}`
    return "gone"
  }
  step.status = outcome.status
  step.detail = outcome.error
  if (outcome.status === "unknown") step.exchangeBody = exchangeBody
  return "failed"
}

function blankStep(n: number, kind: PerpsWorkflowStep["kind"], coin: string, extra: Partial<PerpsWorkflowStep> = {}) {
  return {
    step: n,
    kind,
    coin,
    target: null,
    perpOrderId: null,
    nonce: null,
    cloid: null,
    status: "planned",
    ...extra,
  } as PerpsWorkflowStep
}

// ── Take-profit / stop-loss (spec D, section 6) ──────────────────────────────────────────

export interface PerpsTpslParams {
  coin: string
  takeProfit?: string
  stopLoss?: string
  removeTp?: boolean
  removeSl?: boolean
  /** Which tracked leg to change or remove when more than one matches. */
  targetTp?: string
  targetSl?: string
  /**
   * Keep newly attached protection's fills out of the public activity stream (BE-3769).
   * A hidden attach must echo `hide: true` before the client signs it.
   */
  hide?: boolean
}

const DECIMAL_RE = /^(0|[1-9][0-9]*)(\.[0-9]+)?$/
const CLOID_RE = /^0x[0-9a-f]{32}$/

/** Why a TP/SL request cannot be planned, before anything is read, or null. */
export function perpsTpslParamsProblem(p: PerpsTpslParams): string | null {
  // BE-3755: a builder-dex market (`xyz:TSLA`) is a market name too; spot and outcome names are not.
  if (hyperliquidCoinDex(p.coin) === null) return "coin must be a market name such as BTC, or xyz:TSLA on a builder dex"
  for (const [field, value] of [
    ["takeProfit", p.takeProfit],
    ["stopLoss", p.stopLoss],
  ] as const)
    if (value !== undefined && (typeof value !== "string" || !DECIMAL_RE.test(value) || /^0+(\.0+)?$/.test(value)))
      return `${field} must be a positive decimal`
  if (p.hide !== undefined && typeof p.hide !== "boolean") return "hide must be true or false"
  if (p.takeProfit !== undefined && p.removeTp) return "cannot set and remove the take-profit together"
  if (p.stopLoss !== undefined && p.removeSl) return "cannot set and remove the stop-loss together"
  if (p.takeProfit === undefined && p.stopLoss === undefined && !p.removeTp && !p.removeSl)
    return "name at least one change: a take-profit, a stop-loss, or a removal"
  for (const [field, value] of [
    ["targetTp", p.targetTp],
    ["targetSl", p.targetSl],
  ] as const)
    if (value !== undefined && (typeof value !== "string" || !CLOID_RE.test(value.toLowerCase())))
      return `${field} must be 0x followed by 32 hex digits`
  if (p.targetTp !== undefined && p.takeProfit === undefined && !p.removeTp)
    return "targetTp needs a take-profit change"
  if (p.targetSl !== undefined && p.stopLoss === undefined && !p.removeSl) return "targetSl needs a stop-loss change"
  return null
}

interface TrackedLeg {
  leg: "tp" | "sl"
  oid: number
  cloid: string | null
  triggerPx: string | null
}

function sameDecimal(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false
  const norm = (v: string) => (v.includes(".") ? v.replace(/0+$/, "").replace(/\.$/, "") : v).replace(/^0+(?=\d)/, "")
  return norm(a) === norm(b)
}

/**
 * Attach, change or remove the coin's take-profit and stop-loss. A change is explicit
 * cancel-and-replace: the old leg is canceled and seen gone, the position and mark are read again,
 * and only then is the new leg built; the protection gap between is named in the warnings. A cancel
 * that is not confirmed places no replacement; a replacement that fails leaves the old leg canceled
 * and the result incomplete. Omitting a leg never touches it. Legs Candle did not build are listed
 * and never overwritten; several matching tracked legs need an explicit target.
 */
export async function runPerpsTpsl(io: PerpsWorkflowIo, params: PerpsTpslParams): Promise<PerpsWorkflowResult> {
  const problem = perpsTpslParamsProblem(params)
  if (problem) throw new PerpsWorkflowError("VALIDATION_FAILED", problem)
  const coinQuery = encodeURIComponent(params.coin)
  const server = await io.read(`/api/v1/agent/perps/tpsl?walletId=${encodeURIComponent(io.walletId)}&coin=${coinQuery}`)
  // BE-3755: a builder-dex coin's legs and position live in that dex's state.
  const dex = hyperliquidCoinDex(params.coin) ?? ""
  let snapshot: HyperliquidWalletSnapshot
  try {
    snapshot = await hyperliquidWalletSnapshot(io.fetcher, io.network, io.address, io.now, dex)
  } catch (err) {
    throw new PerpsWorkflowError("PERPS_UNAVAILABLE", `Cannot read the account from Hyperliquid: ${errorText(err)}`)
  }
  const coin =
    typeof server.coin === "string"
      ? server.coin
      : dex
        ? `${dex}:${params.coin.slice(params.coin.indexOf(":") + 1).toUpperCase()}`
        : params.coin.toUpperCase()
  // Candle names which legs it built; this machine's own venue read decides which of them are open.
  const venueLegs = snapshot.orders.filter((o) => o.coin === coin && o.tpsl !== null)
  const tracked: TrackedLeg[] = []
  for (const raw of (Array.isArray(server.tracked) ? server.tracked : []) as TrackedLeg[]) {
    const seen = venueLegs.find(
      (o) => o.oid === raw.oid && o.tpsl === raw.leg && (o.cloid ?? null) === (raw.cloid ?? null),
    )
    if (seen) tracked.push({ leg: raw.leg, oid: seen.oid, cloid: seen.cloid, triggerPx: seen.triggerPx })
  }
  const trackedOids = new Set(tracked.map((l) => l.oid))
  const unowned = venueLegs
    .filter((o) => !trackedOids.has(o.oid))
    .map((o) => ({ leg: o.tpsl as "tp" | "sl", oid: o.oid, cloid: o.cloid, triggerPx: o.triggerPx }))
  const position = snapshotPosition(snapshot, coin)
  const warnings: string[] = []
  if (unowned.length > 0)
    warnings.push(
      `${unowned.length} take-profit / stop-loss leg(s) on ${coin} were not built by Candle; they are left untouched.`,
    )

  const steps: PerpsWorkflowStep[] = []
  const plans: {
    leg: "tp" | "sl"
    cancel: PerpsWorkflowStep | null
    attach: PerpsWorkflowStep | null
    triggerPx?: string
  }[] = []
  for (const leg of ["tp", "sl"] as const) {
    const set = leg === "tp" ? params.takeProfit : params.stopLoss
    const remove = leg === "tp" ? params.removeTp === true : params.removeSl === true
    if (set === undefined && !remove) continue
    const target = (leg === "tp" ? params.targetTp : params.targetSl)?.toLowerCase()
    let legs = tracked.filter((l) => l.leg === leg)
    if (target !== undefined) {
      legs = legs.filter((l) => l.cloid === target)
      if (legs.length === 0)
        throw new PerpsWorkflowError(
          "PERPS_ORDER_NOT_FOUND",
          `No open ${coin} ${leg} leg Candle built carries ${target}`,
        )
    }
    if (legs.length > 1)
      throw new PerpsWorkflowError(
        "PERPS_TPSL_CONFLICT",
        `${legs.length} ${coin} ${leg === "tp" ? "take-profit" : "stop-loss"} legs match; name one with --target-${leg} <cloid>`,
        { candidates: legs },
      )
    const existing = legs[0] ?? null
    if (set !== undefined && existing && sameDecimal(existing.triggerPx, set)) {
      steps.push(
        blankStep(steps.length, "attach", coin, {
          leg,
          target: { oid: existing.oid, cloid: existing.cloid },
          status: "skipped",
          detail: "Already in place at this trigger",
        }),
      )
      continue
    }
    if (set !== undefined && !position)
      throw new PerpsWorkflowError("PERPS_NO_POSITION", `No ${coin} position on Hyperliquid to protect`)
    if (remove && !existing) {
      steps.push(
        blankStep(steps.length, "cancel", coin, { leg, status: "skipped", detail: "No tracked leg to remove" }),
      )
      continue
    }
    const cancel = existing
      ? blankStep(steps.length, "cancel", coin, { leg, target: { oid: existing.oid, cloid: existing.cloid } })
      : null
    if (cancel) steps.push(cancel)
    const attach = set !== undefined ? blankStep(steps.length, "attach", coin, { leg }) : null
    if (attach) steps.push(attach)
    if (cancel && attach)
      warnings.push(
        `Changing the ${leg === "tp" ? "take-profit" : "stop-loss"} cancels the current leg first: ${coin} is unprotected on that side until the new one is placed.`,
      )
    if (cancel && !attach)
      warnings.push(`Removing the ${leg === "tp" ? "take-profit" : "stop-loss"} leaves ${coin} without it.`)
    plans.push({ leg, cancel, attach, ...(set !== undefined ? { triggerPx: set } : {}) })
  }
  if (plans.some((p) => p.attach))
    warnings.push(
      "New legs are sized to the position now and do not grow with later additions; triggering does not guarantee a fill.",
    )

  const result: PerpsWorkflowResult = {
    operation: "tpsl",
    walletId: io.walletId,
    address: io.address,
    network: io.network,
    readAt: snapshot.readAt,
    complete: false,
    steps,
    remaining: [],
    warnings,
    unowned,
  }
  const active = steps.filter((s) => s.status === "planned")
  if (active.length === 0) {
    result.complete = true
    return result
  }
  if (io.mode !== "no-submit" && io.confirm && !(await io.confirm({ steps, warnings })))
    throw new PerpsWorkflowError("CANCELLED", "Nothing was signed.")

  const workflowId = `tpsl-${io.cloid().slice(2, 18)}`
  let stopped = false
  for (const plan of plans) {
    if (stopped) break
    if (plan.cancel) {
      const step = plan.cancel
      const ok =
        (await runStep(
          io,
          step,
          warnings,
          "/api/v1/agent/perps/tpsl",
          {
            coin,
            operation: "cancel",
            leg: plan.leg,
            ...(step.target?.cloid ? { targetCloid: step.target.cloid } : {}),
            workflowId,
            workflowStep: step.step,
          },
          { method: "cancel", params: { coin, oid: step.target?.oid } },
        )) === "confirmed"
      if (!ok) {
        stopped = true
        break
      }
      // Seen gone before anything replaces it.
      try {
        const after = await hyperliquidWalletSnapshot(io.fetcher, io.network, io.address, io.now, dex)
        result.readAt = after.readAt
        if (after.orders.some((o) => o.oid === step.target?.oid)) {
          step.status = "unknown"
          step.detail = "Hyperliquid accepted the cancel but still shows the leg open; no replacement was placed"
          stopped = true
          break
        }
        if (plan.attach && !snapshotPosition(after, coin)) {
          plan.attach.status = "skipped"
          plan.attach.detail = "The position closed meanwhile; no replacement was placed"
          continue
        }
      } catch (err) {
        step.detail = `Canceled, but the follow-up read failed (${errorText(err)}); no replacement was placed`
        stopped = true
        break
      }
    }
    if (plan.attach) {
      const ok =
        (await runStep(
          io,
          plan.attach,
          warnings,
          "/api/v1/agent/perps/tpsl",
          {
            coin,
            operation: "attach",
            leg: plan.leg,
            ...(params.hide === true ? { hide: true } : {}),
            triggerPx: plan.triggerPx,
            workflowId,
            workflowStep: plan.attach.step,
          },
          { method: "tpsl", params: { coin, leg: plan.leg, triggerPx: plan.triggerPx } },
        )) === "confirmed"
      if (!ok) stopped = true
    }
  }
  for (const s of steps) {
    if (s.status === "planned") result.remaining.push({ step: s.step, kind: s.kind, leg: s.leg, coin })
    if (
      s.kind === "cancel" &&
      s.status === "confirmed" &&
      plans.find((p) => p.cancel === s)?.attach?.status !== "confirmed"
    )
      result.remaining.push({ leg: s.leg, coin, state: "old leg canceled, no new leg in place" })
  }
  result.complete = steps.every((s) => s.status === "confirmed" || s.status === "skipped") && !stopped
  return result
}

// ── Flatten helpers kept from spec D, section 8 ─────────────────────────────────────────────

function outcomeLeftWarning(outcome: HyperliquidWalletSnapshot["spotOrders"]): string {
  const named = outcome.slice(0, 5).map((o) => `${o.coin} order ${o.oid}`)
  const more = outcome.length > 5 ? `, and ${outcome.length - 5} more` : ""
  return `${outcome.length} outcome-market order(s) left resting; they are not perps, and flatten does not reach outcome markets: ${named.join(", ")}${more}. Cancel them where they were placed.`
}

function spotLeftWarning(io: Pick<PerpsWorkflowIo, "walletId">, spot: HyperliquidWalletSnapshot["spotOrders"]): string {
  const named = spot.slice(0, 5).map((o) => `${o.coin} order ${o.oid}${o.cloid ? ` (cloid ${o.cloid})` : ""}`)
  const more = spot.length > 5 ? `, and ${spot.length - 5} more` : ""
  const how =
    io.walletId === "embedded"
      ? "Candle trades no spot from the embedded wallet; cancel them where they were placed."
      : "Cancel a spot order Candle built with candle mcp's candle_perps_spot_cancel and its cloid (or the SDK's perpsSpotCancel); cancel any other where it was placed."
  return `${spot.length} spot order(s) left resting; flatten does not reach spot: ${named.join(", ")}${more}. ${how}`
}

// ── Flatten (spec D, section 8; every exchange, 2026-12-30) ───────────────────────────────

/** `all`: the main perp exchange and every builder-deployed (HIP-3) one. `main-perps`: the main one only. */
export type PerpsFlattenScope = "all" | "main-perps"
export const PERPS_FLATTEN_SCOPES: readonly PerpsFlattenScope[] = ["all", "main-perps"]

/**
 * At most this much Hyperliquid request weight a flatten run spends, its final read included.
 * Hyperliquid allows 1,200 a minute per IP; the rest is left to everything else on that IP.
 */
export const PERPS_FLATTEN_MAX_WEIGHT = 1_100

const INFO_WEIGHT_2 = new Set([
  "l2Book",
  "allMids",
  "clearinghouseState",
  "orderStatus",
  "spotClearinghouseState",
  "exchangeStatus",
])

/**
 * Hyperliquid's weight for one request (its rate-limit page): an `/exchange` action is
 * 1 + floor(batch / 40); an `/info` read is 2 for the types in `INFO_WEIGHT_2`, 60 for `userRole`
 * and 20 for every other type. Fills and funding reads also add weight per row; flatten makes none.
 */
export function hyperliquidRequestWeight(url: string, body: unknown): number {
  const b = (body ?? {}) as { type?: unknown; action?: { orders?: unknown; cancels?: unknown } }
  if (url.endsWith("/exchange")) {
    const batch = b.action?.orders ?? b.action?.cancels
    return 1 + Math.floor((Array.isArray(batch) ? batch.length : 1) / 40)
  }
  const type = typeof b.type === "string" ? b.type : ""
  if (INFO_WEIGHT_2.has(type)) return 2
  if (type === "userRole") return 60
  return 20
}

/** The weight a flatten counted, every read and submit it made. Shared by the reads that chose its wallet. */
export interface PerpsWeightMeter {
  used: number
}

/**
 * A budget shared by flatten runs on one IP (hosted MCP): it is told every request's weight, and it
 * is asked only before reading the orders of an exchange where the wallet holds no position. It never
 * holds back a positions read, nor the order read, cancels and closes on an exchange with a position.
 */
export interface PerpsFlattenBudget {
  /** Told each request's table weight before it is sent; a budget that counts upstream itself leaves it out. */
  spend?(weight: number): void
  admit(weight: number): { ok: true } | { ok: false; retryAfterMs: number }
}

/**
 * A transport that answers a request from a shared copy (hosted MCP: the API's own recent
 * `perpDexs` or market list) names the weight it actually sent upstream in this header, 0 for a copy.
 */
export const PERPS_WEIGHT_HEADER = "x-candle-hyperliquid-weight"

/** Why a row the scan saw is left as it is. */
export type PerpsFlattenUntouched = "scope" | "collateral" | "unclassified" | "unread"

export interface PerpsFlattenPosition {
  /** "" is the main perp exchange; any other is a builder dex. */
  dex: string
  coin: string
  side: "long" | "short"
  size: string
  szi: string
  touched: boolean
  reason?: PerpsFlattenUntouched
}

export interface PerpsFlattenOrder {
  dex: string
  coin: string
  oid: number
  cloid: string | null
  side: "buy" | "sell"
  size: string
  limitPx: string
  triggerPx: string | null
  tpsl: "tp" | "sl" | null
  /** Hyperliquid's own name for the order type, as it gave it (display only; a cancel needs none). */
  orderType: string | null
  reduceOnly: boolean
  touched: boolean
  reason?: PerpsFlattenUntouched
}

/** An exchange a read could not reach. `dex` null: the builder-exchange list itself (`perpDexs`). */
export interface PerpsFlattenUnread {
  dex: string | null
  error: string
  /** Set when a shared read budget held the read back: when to try again. */
  retryAfterMs?: number
}

/** What a flatten would touch, read now and nothing built (`candle_perps_flatten_plan`, the CLI's prompt). */
export interface PerpsFlattenPlan {
  operation: "flatten-plan"
  scope: PerpsFlattenScope
  walletId: string
  address: string
  network: HyperliquidNetwork
  readAt: number
  /** Every exchange read, "" for the main one. */
  dexes: string[]
  positions: PerpsFlattenPosition[]
  orders: PerpsFlattenOrder[]
  spotOrders: HyperliquidWalletSnapshot["spotOrders"]
  /** Outcome-market (HIP-4) orders resting on the wallet: left as they are, not perps. */
  outcomeOrders: HyperliquidWalletSnapshot["spotOrders"]
  unread: PerpsFlattenUnread[]
  /** The whole account as read now, whatever the scope: as `PerpsWorkflowResult.accountFlat`. */
  accountFlat: boolean | null
  /** The signed steps a run would plan (a cancel per touched order, a close per touched position). */
  steps: number
  maxSteps: number
  warnings: string[]
  weight: number
}

export interface PerpsFlattenParams {
  scope?: PerpsFlattenScope
  /** A scan of this wallet made moments ago (choosing the wallet); used when fresh, else read again. */
  scan?: PerpsFlattenScan
  /** The meter the scan that chose the wallet counted on, so this run's cap covers it. */
  meter?: PerpsWeightMeter
  /** How to reach what a main-perps run leaves elsewhere, in the caller's words. */
  widerScope?: string
}

interface ExchangeRead {
  dex: string
  base: number
  state?: unknown
  open?: unknown
  market?: unknown
  marketAt?: number
  snapshot?: HyperliquidWalletSnapshot
  error?: string
  heldMs?: number
  /** Whether the orders read is this run's own after its last step there, or the scan's. */
  actedOn?: boolean
}

/** One flatten scan: every exchange's positions and orders, and market lists where something is open. */
export interface PerpsFlattenScan {
  address: string
  scope: PerpsFlattenScope
  readAt: number
  dexes: { name: string; index: number }[] | null
  dexesError?: string
  exchanges: ExchangeRead[]
}

interface FlattenCtx {
  fetcher: Fetcher
  network: HyperliquidNetwork
  address: string
  now: () => number
  meter: PerpsWeightMeter
  budget?: PerpsFlattenBudget
}

/**
 * The scan reads orders on exchanges with no position only while the run has counted less than this,
 * so a longer builder-exchange list never spends what the steps and the final read need. Ten builder
 * exchanges (2026-12-30) scan for 262.
 */
const SCAN_ORDERS_MAX_WEIGHT = 600

/**
 * A fetcher that counts each request's weight on `meter` (and tells `budget`) before sending it, so
 * parallel reads never pass a cap, then corrects the count to `PERPS_WEIGHT_HEADER` when the answer
 * names what was actually sent.
 */
export function meteredFetcher(fetcher: Fetcher, meter: PerpsWeightMeter, budget?: PerpsFlattenBudget): Fetcher {
  return async (url, init) => {
    let body: unknown = null
    try {
      body = typeof init?.body === "string" ? JSON.parse(init.body) : null
    } catch {}
    const weight = hyperliquidRequestWeight(url, body)
    meter.used += weight
    budget?.spend?.(weight)
    const res = await fetcher(url, init)
    const sent = res.headers?.get(PERPS_WEIGHT_HEADER)
    if (typeof sent === "string" && /^[0-9]{1,4}$/.test(sent)) meter.used += Number(sent) - weight
    return res
  }
}

function info(ctx: FlattenCtx, dex: string, body: Record<string, unknown>): Promise<unknown> {
  return hyperliquidInfoRead(ctx.fetcher, ctx.network, dex === "" ? body : { ...body, dex })
}

const ZERO_RE = /^-?0+(\.0+)?$/

interface LooseRows {
  positions: { coin: string; szi: string }[]
  orders: Omit<PerpsFlattenOrder, "dex" | "touched" | "reason">[]
  spot: HyperliquidWalletSnapshot["spotOrders"]
  outcome: HyperliquidWalletSnapshot["spotOrders"]
  unreadable: string[]
}

/** An outcome-market (HIP-4) order's coin, `#<encoding>`, listed with the main exchange's orders. */
const OUTCOME_COIN_RE = /^#(0|[1-9][0-9]{0,15})$/

/** The rows of one exchange's answers, read without its market list: enough to name them, not to act. */
function looseRows(x: ExchangeRead): LooseRows {
  const rows: LooseRows = { positions: [], orders: [], spot: [], outcome: [], unreadable: [] }
  const assetPositions = (x.state as { assetPositions?: unknown } | null)?.assetPositions
  for (const entry of Array.isArray(assetPositions) ? assetPositions : []) {
    const p = (entry as { position?: { coin?: unknown; szi?: unknown } })?.position
    if (typeof p?.coin !== "string" || typeof p.szi !== "string" || !DECIMAL_SIGNED_RE.test(p.szi)) {
      rows.unreadable.push("an unreadable position")
      continue
    }
    if (!ZERO_RE.test(p.szi)) rows.positions.push({ coin: p.coin, szi: p.szi })
  }
  for (const raw of Array.isArray(x.open) ? x.open : []) {
    const o = raw as Record<string, unknown>
    const coin = o?.coin
    if (typeof coin !== "string") {
      rows.unreadable.push("an unreadable order")
      continue
    }
    const cloid = typeof o.cloid === "string" ? o.cloid.toLowerCase() : null
    if (!Number.isSafeInteger(o.oid)) {
      rows.unreadable.push(`order ${coin}`)
      continue
    }
    if (x.dex === "" && isSpotVenueCoin(coin)) {
      rows.spot.push({ coin, oid: o.oid as number, cloid })
      continue
    }
    if (x.dex === "" && OUTCOME_COIN_RE.test(coin)) {
      rows.outcome.push({ coin, oid: o.oid as number, cloid })
      continue
    }
    const orderType = typeof o.orderType === "string" ? o.orderType : ""
    rows.orders.push({
      coin,
      oid: o.oid as number,
      cloid,
      side: o.side === "B" ? "buy" : "sell",
      size: typeof o.sz === "string" ? o.sz : "?",
      limitPx: typeof o.limitPx === "string" ? o.limitPx : "?",
      triggerPx: typeof o.triggerPx === "string" && o.isTrigger === true ? o.triggerPx : null,
      tpsl:
        o.isTrigger === true
          ? orderType.startsWith("Take Profit")
            ? "tp"
            : orderType.startsWith("Stop")
              ? "sl"
              : null
          : null,
      orderType: typeof o.orderType === "string" ? o.orderType : null,
      reduceOnly: o.reduceOnly === true,
    })
  }
  rows.spot.sort((a, b) => a.oid - b.oid)
  rows.outcome.sort((a, b) => a.oid - b.oid)
  return rows
}

const DECIMAL_SIGNED_RE = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/

function readable(x: ExchangeRead): boolean {
  return x.error === undefined && Array.isArray(x.open) && x.state !== undefined
}

function inScope(scope: PerpsFlattenScope, dex: string): boolean {
  return scope === "all" || dex === ""
}

/** Read one exchange's positions; an unreadable answer is that exchange's error. */
async function readPositions(ctx: FlattenCtx, x: ExchangeRead): Promise<void> {
  try {
    const state = await info(ctx, x.dex, { type: "clearinghouseState", user: ctx.address.toLowerCase() })
    if (!Array.isArray((state as { assetPositions?: unknown } | null)?.assetPositions))
      throw new Error("Hyperliquid returned an unreadable account state")
    x.state = state
  } catch (err) {
    x.error = `positions: ${errorText(err)}`
  }
}

const RUN_BUDGET_SPENT = "not read; this run's Hyperliquid read budget is spent"

/**
 * Read one exchange's orders. Where the wallet holds a position, or the run acted there (`acted`),
 * only the run's own cap, `reserve` kept back, stops the read. Elsewhere it also waits on `line` (the
 * scan's, so a long exchange list leaves room for the steps) and on the shared budget, which may hold
 * it back.
 */
async function readOrders(
  ctx: FlattenCtx,
  x: ExchangeRead,
  opts: { acted?: boolean; reserve?: number; line?: number } = {},
): Promise<void> {
  if (x.error !== undefined) return
  const holds = opts.acted === true || looseRows(x).positions.length > 0
  if (ctx.meter.used + 20 + (opts.reserve ?? 0) > PERPS_FLATTEN_MAX_WEIGHT) {
    x.error = `orders: ${RUN_BUDGET_SPENT}`
    return
  }
  if (!holds && ctx.meter.used + 20 > (opts.line ?? PERPS_FLATTEN_MAX_WEIGHT)) {
    x.error = "orders: not read; this run keeps its Hyperliquid read budget for its steps"
    return
  }
  if (!holds && ctx.budget) {
    const admitted = ctx.budget.admit(20)
    if (!admitted.ok) {
      x.error = "orders: held back by Candle's shared Hyperliquid read budget for flatten"
      x.heldMs = admitted.retryAfterMs
      return
    }
  }
  try {
    const open = await info(ctx, x.dex, { type: "frontendOpenOrders", user: ctx.address.toLowerCase() })
    if (!Array.isArray(open)) throw new Error("Hyperliquid returned an unreadable order list")
    x.open = open
  } catch (err) {
    x.error = `orders: ${errorText(err)}`
  }
}

/** Read (or read again) one exchange's market list, and classify its rows against it. */
async function readMarket(ctx: FlattenCtx, x: ExchangeRead): Promise<void> {
  try {
    x.market = await info(ctx, x.dex, { type: "metaAndAssetCtxs" })
    x.marketAt = ctx.now()
    classify(x)
  } catch (err) {
    x.market = undefined
    x.snapshot = undefined
    x.error = `market list: ${errorText(err)}`
  }
}

function classify(x: ExchangeRead): void {
  x.snapshot = hyperliquidSnapshotFrom(
    { metaAndCtxs: x.market, state: x.state, open: x.open },
    { dex: x.dex, assetBase: x.base, readAt: x.marketAt ?? 0 },
  )
}

function holdsAnything(x: ExchangeRead): boolean {
  const rows = looseRows(x)
  return rows.positions.length > 0 || rows.orders.length > 0 || rows.unreadable.length > 0
}

/**
 * Read every exchange's positions (2 each), then its orders (20 each), then the market list (20) of
 * each in-scope exchange where something is open. `perpDexs` (20) names the builder exchanges. There
 * is no all-exchanges order read on Hyperliquid, so this is the least a full answer costs.
 */
export async function perpsFlattenScan(
  ctx: FlattenCtx,
  scope: PerpsFlattenScope,
  dexes?: PerpsFlattenScan["dexes"],
): Promise<PerpsFlattenScan> {
  const scan: PerpsFlattenScan = { address: ctx.address, scope, readAt: 0, dexes: dexes ?? null, exchanges: [] }
  if (!scan.dexes) {
    try {
      scan.dexes = parsePerpDexs(await hyperliquidInfoRead(ctx.fetcher, ctx.network, { type: "perpDexs" })).map(
        (d) => ({ name: d.name, index: d.index }),
      )
    } catch (err) {
      scan.dexesError = errorText(err)
    }
  }
  scan.exchanges = [
    { dex: "", base: 0 },
    ...(scan.dexes ?? []).map((d) => ({ dex: d.name, base: perpsAssetId(d.index, 0) })),
  ]
  // Kept back for the final read's positions: whatever the scan finds, the run can still read them.
  const reserve = 2 * scan.exchanges.length + (scan.dexesError !== undefined ? 20 : 0)
  await Promise.all(scan.exchanges.map((x) => readPositions(ctx, x)))
  await Promise.all(scan.exchanges.map((x) => readOrders(ctx, x, { reserve, line: SCAN_ORDERS_MAX_WEIGHT })))
  await Promise.all(
    scan.exchanges
      .filter((x) => readable(x) && inScope(scope, x.dex) && holdsAnything(x))
      .map(async (x) => {
        if (ctx.meter.used + 20 + reserve <= PERPS_FLATTEN_MAX_WEIGHT) return readMarket(ctx, x)
        x.error = `market list: ${RUN_BUDGET_SPENT}`
      }),
  )
  scan.readAt = ctx.now()
  return scan
}

/** Why an exchange is left as it is in this scope, or null when the run acts on it. */
function untouchedWhy(scope: PerpsFlattenScope, x: ExchangeRead): PerpsFlattenUntouched | null {
  if (!inScope(scope, x.dex)) return "scope"
  if (!readable(x)) return "unread"
  if (!holdsAnything(x)) return null
  if (!x.snapshot) return "unread"
  if (x.dex !== "" && (x.snapshot.collateralToken ?? 0) !== 0) return "collateral"
  return null
}

/**
 * The asset id of a coin on this exchange's market list, or null when the list does not name it. A
 * cancel needs only this and the order's oid, so an order on a known coin is cancelled whatever its
 * type or price says.
 */
function knownAsset(x: ExchangeRead, coin: string): number | null {
  const index = x.snapshot?.universe.findIndex((m) => m.name === coin) ?? -1
  return index < 0 || index >= 10000 ? null : (x.snapshot?.assetBase ?? 0) + index
}

/**
 * Why one row is left as it is: its exchange's reason, else "unclassified" for a position the
 * market list cannot classify or an order on a coin it does not name. Every other row is acted on.
 */
function rowWhy(
  x: ExchangeRead,
  why: PerpsFlattenUntouched | null,
  row: { coin: string; oid?: number },
): PerpsFlattenUntouched | null {
  if (why !== null || !x.snapshot) return why
  if (row.oid !== undefined) return knownAsset(x, row.coin) === null ? "unclassified" : null
  return x.snapshot.positions.some((p) => p.coin === row.coin) ? null : "unclassified"
}

function unreadOf(scan: PerpsFlattenScan): PerpsFlattenUnread[] {
  const unread: PerpsFlattenUnread[] = []
  if (scan.dexesError !== undefined) unread.push({ dex: null, error: scan.dexesError })
  for (const x of scan.exchanges)
    if (x.error !== undefined)
      unread.push({ dex: x.dex, error: x.error, ...(x.heldMs !== undefined ? { retryAfterMs: x.heldMs } : {}) })
  return unread
}

function exchangeName(dex: string | null): string {
  return dex === null ? "the builder-exchange list" : dex === "" ? "the main exchange" : `builder dex ${dex}`
}

/** Every position and order the scan saw, marked with whether the run acts on it. */
function rowsOf(scan: PerpsFlattenScan) {
  const positions: PerpsFlattenPosition[] = []
  const orders: PerpsFlattenOrder[] = []
  let spotOrders: HyperliquidWalletSnapshot["spotOrders"] = []
  let outcomeOrders: HyperliquidWalletSnapshot["spotOrders"] = []
  const unclassified: string[] = []
  const unreadableOutside: string[] = []
  for (const x of scan.exchanges) {
    const why = untouchedWhy(scan.scope, x)
    const rows = looseRows(x)
    if (x.dex === "") {
      spotOrders = rows.spot
      outcomeOrders = rows.outcome
    }
    for (const p of rows.positions) {
      const reason = rowWhy(x, why, p)
      positions.push({
        dex: x.dex,
        coin: p.coin,
        side: p.szi.startsWith("-") ? "short" : "long",
        size: p.szi.replace(/^-/, ""),
        szi: p.szi,
        touched: reason === null,
        ...(reason ? { reason } : {}),
      })
    }
    for (const o of rows.orders) {
      const reason = rowWhy(x, why, o)
      orders.push({ dex: x.dex, ...o, touched: reason === null, ...(reason ? { reason } : {}) })
    }
    if (rows.unreadable.length > 0)
      (inScope(scan.scope, x.dex) ? unclassified : unreadableOutside).push(
        `${exchangeName(x.dex)}: ${rows.unreadable.slice(0, 5).join(", ")}`,
      )
  }
  return { positions, orders, spotOrders, outcomeOrders, unclassified, unreadableOutside }
}

/** Whether nothing is open on any perp exchange, whatever the scope (see `PerpsWorkflowResult.accountFlat`). */
function accountFlatOf(rows: ReturnType<typeof rowsOf>, unread: PerpsFlattenUnread[]): boolean | null {
  if (rows.positions.length + rows.orders.length + rows.unclassified.length + rows.unreadableOutside.length > 0)
    return false
  return unread.length > 0 ? null : true
}

/** An unread exchange this run's `complete` answers for: every one for `all`, the main one for `main-perps`. */
function unreadInScope(scope: PerpsFlattenScope, u: PerpsFlattenUnread): boolean {
  return scope === "all" || u.dex === ""
}

function rowWords(r: PerpsFlattenPosition | PerpsFlattenOrder): string {
  return "oid" in r
    ? `${r.coin} ${r.side} ${r.size} order ${r.oid}${r.triggerPx ? ` (trigger ${r.triggerPx})` : ""}`
    : `${r.coin} ${r.side} ${r.size}`
}

/** The warnings every flatten states before it signs, from its scan. */
function scanWarnings(scan: PerpsFlattenScan, rows: ReturnType<typeof rowsOf>, widerScope?: string): string[] {
  const warnings = [
    scan.scope === "all"
      ? "Scope: every Hyperliquid perp exchange, the main one and each builder-deployed (HIP-3) one. Spot and vaults are not touched."
      : "Scope: Hyperliquid's main perp exchange only. Builder-deployed (HIP-3) exchanges are read and named, not touched. Spot and vaults are not touched.",
    "Every open order on an exchange is canceled before its positions close, take-profit and stop-loss protection included.",
    "The final state is an observed snapshot; another client can open exposure afterwards.",
  ]
  // An approval never lists less than what is there: every row outside the scope is named.
  const outside = [...rows.positions, ...rows.orders].filter((r) => r.reason === "scope")
  if (outside.length > 0)
    warnings.push(
      `Open outside this run's scope, left as they are: ${outside.map(rowWords).join(", ")}. ${widerScope ?? "Flatten with scope all reaches them."}`,
    )
  for (const x of scan.exchanges)
    if (untouchedWhy(scan.scope, x) === "collateral")
      warnings.push(
        `${exchangeName(x.dex)} is collateralised in ${perpsCollateralName(x.snapshot?.collateralToken ?? 0)}; Candle trades builder dexes collateralised in USDC only, so its positions and orders are left open.`,
      )
  // One row Candle cannot classify never holds back the rest: it is left as it is and named.
  const odd = [...rows.positions, ...rows.orders].filter((r) => r.reason === "unclassified")
  if (odd.length > 0)
    warnings.push(
      `Left as they are, rows Candle cannot classify: ${odd.map((r) => `${rowWords(r)} on ${exchangeName(r.dex)}`).join(", ")}. Everything else on those exchanges is cancelled and closed.`,
    )
  for (const line of rows.unclassified) warnings.push(`Left as they are, rows Candle cannot read: ${line}.`)
  for (const line of rows.unreadableOutside)
    warnings.push(`Rows Candle cannot read, outside this run's scope: ${line}.`)
  for (const u of unreadOf(scan))
    warnings.push(
      `Could not read ${exchangeName(u.dex)} (${u.error}); what it holds is not known${u.retryAfterMs !== undefined ? `; try again in ${Math.ceil(u.retryAfterMs / 1000)} s` : ""}.`,
    )
  return warnings
}

/** The plan a scan makes: per exchange the run acts on, a cancel per order, then a close per position. */
function stepsOf(scan: PerpsFlattenScan, cloid: () => string) {
  const steps: PerpsWorkflowStep[] = []
  const closeIds = new Map<string, string>()
  for (const x of scan.exchanges) {
    if (untouchedWhy(scan.scope, x) !== null || !x.snapshot) continue
    // Every order on a coin this exchange's market list names, whatever its type: asset, then oid.
    const cancels = looseRows(x)
      .orders.map((o) => ({ o, asset: knownAsset(x, o.coin) }))
      .filter((c): c is { o: LooseRows["orders"][number]; asset: number } => c.asset !== null)
      .sort((a, b) => a.asset - b.asset || a.o.oid - b.o.oid)
    for (const { o } of cancels)
      steps.push(blankStep(steps.length, "cancel", o.coin, { target: { oid: o.oid, cloid: o.cloid } }))
    for (const p of x.snapshot.positions) {
      const id = cloid()
      closeIds.set(p.coin, id)
      steps.push(blankStep(steps.length, "close", p.coin, { cloid: id }))
    }
  }
  return { steps, closeIds }
}

/**
 * What a flatten would touch, read now: every exchange's positions and orders, each marked touched or
 * not and why, the spot orders it leaves, and the exchanges it could not read. Builds, signs and
 * records nothing. The same scan and rules as `runPerpsFlatten`, so the two never disagree.
 */
export async function planPerpsFlatten(
  io: Pick<PerpsWorkflowIo, "network" | "walletId" | "address" | "fetcher" | "now" | "budget">,
  params: PerpsFlattenParams = {},
): Promise<PerpsFlattenPlan> {
  const scope = params.scope ?? "all"
  const meter = params.meter ?? { used: 0 }
  const ctx: FlattenCtx = {
    fetcher: meteredFetcher(io.fetcher, meter, io.budget),
    network: io.network,
    address: io.address,
    now: io.now,
    meter,
    ...(io.budget ? { budget: io.budget } : {}),
  }
  const scan = freshScan(params, io, scope) ?? (await perpsFlattenScan(ctx, scope))
  const rows = rowsOf(scan)
  const { steps } = stepsOf(scan, () => "")
  const warnings = scanWarnings(scan, rows, params.widerScope)
  if (rows.spotOrders.length > 0) warnings.push(spotLeftWarning(io as PerpsWorkflowIo, rows.spotOrders))
  if (rows.outcomeOrders.length > 0) warnings.push(outcomeLeftWarning(rows.outcomeOrders))
  if (steps.length > PERPS_FLATTEN_MAX_STEPS)
    warnings.push(`${steps.length} steps; a run signs at most ${PERPS_FLATTEN_MAX_STEPS} and names the rest.`)
  return {
    operation: "flatten-plan",
    scope,
    walletId: io.walletId,
    address: io.address,
    network: io.network,
    readAt: scan.readAt,
    dexes: scan.exchanges.map((x) => x.dex),
    positions: rows.positions,
    orders: rows.orders,
    spotOrders: rows.spotOrders,
    outcomeOrders: rows.outcomeOrders,
    unread: unreadOf(scan),
    accountFlat: accountFlatOf(rows, unreadOf(scan)),
    steps: steps.length,
    maxSteps: PERPS_FLATTEN_MAX_STEPS,
    warnings,
    weight: meter.used,
  }
}

function freshScan(
  params: PerpsFlattenParams,
  io: Pick<PerpsWorkflowIo, "address" | "now">,
  scope: PerpsFlattenScope,
): PerpsFlattenScan | null {
  const s = params.scan
  if (!s || s.scope !== scope || s.address.toLowerCase() !== io.address.toLowerCase()) return null
  return io.now() - s.readAt <= HYPERLIQUID_SNAPSHOT_FRESH_MS ? s : null
}

/** A scan made to choose the wallet is reused by the run only this soon after it. */
const HYPERLIQUID_SNAPSHOT_FRESH_MS = 10_000
/** A market list is read again before a step once it is this old (the pre-sign check refuses past 30 s). */
const MARKET_REFRESH_MS = 20_000

/** Whether a wallet holds a perps position or perps order on any exchange the scan read. */
export function perpsFlattenHolds(scan: PerpsFlattenScan): boolean {
  return scan.exchanges.some((x) => {
    const rows = looseRows(x)
    return rows.positions.length > 0 || rows.orders.length > 0
  })
}

/** Whether a scan read every exchange (positions and orders), so "holds nothing" is known. */
export function perpsFlattenReadAll(scan: PerpsFlattenScan): boolean {
  return scan.dexesError === undefined && scan.exchanges.every(readable)
}

const RATE_LIMIT_RE = /\b429\b|rate.?limit/i

function rateLimited(step: PerpsWorkflowStep): boolean {
  return step.status === "unknown" || RATE_LIMIT_RE.test(step.detail ?? "")
}

/**
 * Cancel every open perps order and close every perps position on the wallet, exchange by exchange:
 * the main perp exchange, then each builder-deployed one (`scope: "all"`, the default), or the main
 * one alone (`main-perps`, which still reads and names the rest). On each exchange its orders are
 * canceled first, its positions read again, and each position read again before its full reducing IOC
 * close. A final read of every exchange decides `complete` for the scope (no perps position or order
 * left and nothing unread in scope, every step settled) and `accountFlat` for the whole account. An
 * exchange that fails to read, cancel or close stops
 * only itself; an unknown submit or a rate limit stops the run. Bounded at `PERPS_FLATTEN_MAX_STEPS`
 * signed steps and `PERPS_FLATTEN_MAX_WEIGHT` request weight, the final read's weight held in reserve.
 * Every order on a coin the exchange's market list names is cancelled, whatever its type; a row
 * Candle cannot classify is left as it is and named (spec D, section 8: never skipped silently), and
 * the rest of its exchange still closes. An exchange collateralised in anything but USDC is left as
 * it is and named. Spot orders, outcome-market orders, spot balances and vaults are never touched;
 * resting ones are named in `spotOrders` and `outcomeOrders`.
 */
export async function runPerpsFlatten(
  io: PerpsWorkflowIo,
  params: PerpsFlattenParams = {},
): Promise<PerpsWorkflowResult> {
  const scope = params.scope ?? "all"
  const meter = params.meter ?? { used: 0 }
  // Hyperliquid's 429 on a step's read or submit: no step starts after it.
  let limited = false
  const watched: Fetcher = async (url, init) => {
    const res = await io.fetcher(url, init)
    if (res.status === 429) limited = true
    return res
  }
  const fetcher = meteredFetcher(watched, meter, io.budget)
  const run: PerpsWorkflowIo = { ...io, fetcher }
  const ctx: FlattenCtx = {
    fetcher,
    network: io.network,
    address: io.address,
    now: io.now,
    meter,
    ...(io.budget ? { budget: io.budget } : {}),
  }
  const scan = freshScan(params, io, scope) ?? (await perpsFlattenScan(ctx, scope))
  // A 429 in the scan already left its exchange unread and named: act on the ones that were read.
  // From here a 429 on a step's own read or submit stops new steps.
  limited = false
  // Nothing in scope could be read: nothing is built, as before.
  if (scan.exchanges.filter((x) => inScope(scope, x.dex)).every((x) => !readable(x)))
    throw new PerpsWorkflowError(
      "PERPS_UNAVAILABLE",
      `Cannot read the account from Hyperliquid: ${unreadOf(scan)
        .map((u) => `${exchangeName(u.dex)} (${u.error})`)
        .join("; ")}`,
      { unread: unreadOf(scan) },
    )
  const rows = rowsOf(scan)
  const warnings = scanWarnings(scan, rows, params.widerScope)
  const { steps, closeIds } = stepsOf(scan, io.cloid)
  const result: PerpsWorkflowResult = {
    operation: "flatten",
    walletId: io.walletId,
    address: io.address,
    network: io.network,
    readAt: scan.readAt,
    complete: false,
    steps,
    remaining: [],
    warnings,
    scope,
    unread: [],
    weight: 0,
  }
  let spotNote: string | null = null
  let outcomeNote: string | null = null
  const leaveSpot = (r: Pick<ReturnType<typeof rowsOf>, "spotOrders" | "outcomeOrders">) => {
    result.spotOrders = r.spotOrders
    result.outcomeOrders = r.outcomeOrders
    for (const note of [spotNote, outcomeNote]) {
      const at = note === null ? -1 : warnings.indexOf(note)
      if (at >= 0) warnings.splice(at, 1)
    }
    spotNote = r.spotOrders.length > 0 ? spotLeftWarning(io, r.spotOrders) : null
    outcomeNote = r.outcomeOrders.length > 0 ? outcomeLeftWarning(r.outcomeOrders) : null
    for (const note of [spotNote, outcomeNote]) if (note !== null) warnings.push(note)
  }
  leaveSpot(rows)
  if (steps.length > PERPS_FLATTEN_MAX_STEPS)
    warnings.push(
      `${steps.length} steps planned; this run signs at most ${PERPS_FLATTEN_MAX_STEPS} and reports the rest as remaining. Run flatten again.`,
    )
  const byDex = new Map(scan.exchanges.map((x) => [x.dex, x]))
  const dexOf = (coin: string) => hyperliquidCoinDex(coin) ?? ""
  const venues = new Map<string, HyperliquidVenueMarkets>()
  const keepVenue = (x: ExchangeRead) => {
    if (x.snapshot && x.marketAt !== undefined)
      venues.set(x.dex, {
        dex: x.dex,
        base: x.base,
        universe: x.snapshot.universe.map((m) => ({ name: m.name, szDecimals: m.szDecimals })),
        readAt: x.marketAt,
      })
  }
  for (const x of scan.exchanges) keepVenue(x)

  if (steps.length > 0 && io.mode !== "no-submit" && io.confirm && !(await io.confirm({ steps, warnings })))
    throw new PerpsWorkflowError("CANCELLED", "Nothing was signed.")

  const workflowId = `flat-${io.cloid().slice(2, 18)}`
  const cancelStep = (step: PerpsWorkflowStep) =>
    runStep(
      run,
      step,
      warnings,
      "/api/v1/agent/perps/flatten/cancel",
      { coin: step.coin, oid: step.target?.oid, workflowId, workflowStep: step.step },
      { method: "cancel", params: { coin: step.coin, oid: step.target?.oid } },
      venues,
    )
  const closeStep = (step: PerpsWorkflowStep) => {
    const clientId = closeIds.get(step.coin) as string
    return runStep(
      run,
      step,
      warnings,
      "/api/v1/agent/perps/close",
      { coin: step.coin, clientId, workflowId, workflowStep: step.step },
      { method: "close", params: { coin: step.coin, clientId } },
      venues,
    )
  }

  // The weight the final read will need: every exchange's positions and orders (22 each), kept in
  // reserve while that fits half the cap. Past that (a builder list far longer than today's ten), only
  // the positions everywhere and the orders where this run acted (and `next`) are kept back.
  const acted = new Set<string>()
  const fullFinal = (scan.dexesError !== undefined ? 20 : 0) + 22 * scan.exchanges.length
  const finalCost = (next?: string) => {
    if (fullFinal <= PERPS_FLATTEN_MAX_WEIGHT / 2) return fullFinal
    let cost = scan.dexesError !== undefined ? 20 : 0
    for (const x of scan.exchanges) cost += acted.has(x.dex) || x.dex === next ? 22 : 2
    return cost
  }
  let stopped = false
  let spent = false
  // Each step's own worst case: a cancel 2 + 1, a close 2 + 2 + 2 + 1 (+20 with no mid), once more
  // on a price refusal, plus a market list read again and the read after an exchange's cancels.
  const afford = (dex: string, cost: number) => {
    if (meter.used + cost + finalCost(dex) <= PERPS_FLATTEN_MAX_WEIGHT) return true
    if (!spent)
      warnings.push(
        `This run's Hyperliquid read budget (${PERPS_FLATTEN_MAX_WEIGHT} weight, the final read kept in reserve) is spent; what it did not reach is named in remaining. Run flatten again in a minute.`,
      )
    spent = true
    return false
  }
  const ensureMarket = async (x: ExchangeRead) => {
    if (x.marketAt !== undefined && io.now() - x.marketAt <= MARKET_REFRESH_MS) return true
    await readMarket(ctx, x)
    keepVenue(x)
    return x.snapshot !== undefined
  }

  if (io.mode !== "submit") {
    // `--no-submit` builds and checks the first step; `--sign-only` signs it. Nothing later is built
    // against a snapshot the first step would make obsolete.
    const first = steps[0]
    if (first) await (first.kind === "cancel" ? cancelStep(first) : closeStep(first))
    for (const s of steps)
      if (s.status === "planned")
        result.remaining.push({ step: s.step, kind: s.kind, dex: dexOf(s.coin), coin: s.coin, target: s.target })
    result.unread = unreadOf(scan)
    for (const u of result.unread) result.remaining.push({ kind: "exchange", ...u, reason: "unread" })
    result.accountFlat = accountFlatOf(rows, result.unread)
    result.weight = meter.used
    return result
  }

  let signed = 0
  for (const x of scan.exchanges) {
    if (stopped || spent || limited) break
    if (untouchedWhy(scope, x) !== null || !x.snapshot) continue
    const mine = (kind: PerpsWorkflowStep["kind"]) =>
      steps.filter((s) => s.kind === kind && dexOf(s.coin) === x.dex && s.status === "planned")
    let halted = false
    for (const step of mine("cancel")) {
      // 3: the check's orderStatus and the submit; 20 for a market list read again; 20 for the
      // check's open-orders read when orderStatus answers neither open nor finished.
      if (limited || signed >= PERPS_FLATTEN_MAX_STEPS || !afford(x.dex, 3 + 20 + 20)) {
        halted = true
        break
      }
      if (!(await ensureMarket(x))) {
        step.detail = `The market list could not be read again (${x.error ?? "read failed"}); nothing was built`
        halted = true
        break
      }
      acted.add(x.dex)
      signed++
      const cancelled = await cancelStep(step)
      // A target already gone (filled or canceled meanwhile: at the build, at this client's check, or
      // at the submit) is not a failure; the read after the cancels closes what a fill opened.
      if (cancelled === "confirmed" || cancelled === "gone") continue
      if (step.status === "rejected" && step.detail?.startsWith("PERPS_ORDER_NOT_OPEN")) {
        step.status = "skipped"
        continue
      }
      // A cancel that failed or did not answer could leave an order that still adds exposure: no
      // position on this exchange is closed. An unknown answer or a rate limit stops the run.
      if (rateLimited(step)) stopped = true
      halted = true
      break
    }
    if (halted || stopped || spent || limited) continue
    const closes = mine("close")
    if (closes.length === 0 && !acted.has(x.dex)) continue
    if (!afford(x.dex, 2)) break
    // Read again after the cancels: positions that exist now but were not in the first read close
    // too. This read is also the first close's read before it.
    acted.add(x.dex)
    let held: HyperliquidSnapshotPosition[]
    let fresh: HyperliquidWalletSnapshot | null
    try {
      fresh = snapshotFromState(
        x,
        await info(ctx, x.dex, { type: "clearinghouseState", user: io.address.toLowerCase() }),
      )
      held = fresh.positions
    } catch (err) {
      warnings.push(
        `The read of ${exchangeName(x.dex)} after its cancels failed (${errorText(err)}); none of its positions was closed.`,
      )
      if (RATE_LIMIT_RE.test(errorText(err))) stopped = true
      continue
    }
    for (const p of held)
      if (!closeIds.has(p.coin)) {
        const id = io.cloid()
        closeIds.set(p.coin, id)
        steps.push(blankStep(steps.length, "close", p.coin, { cloid: id }))
      }
    for (const step of mine("close")) {
      if (stopped || limited) break
      if (signed >= PERPS_FLATTEN_MAX_STEPS || !afford(x.dex, 2 + 2 * (7 + 20) + 20)) break
      if (!(await ensureMarket(x))) {
        step.detail = `The market list could not be read again (${x.error ?? "read failed"}); nothing was built`
        break
      }
      // Read again immediately before each close: no size or side comes from the plan. (The build's
      // own check reads it once more, with the price, before anything is signed.)
      let now: HyperliquidWalletSnapshot
      try {
        now =
          fresh ??
          snapshotFromState(x, await info(ctx, x.dex, { type: "clearinghouseState", user: io.address.toLowerCase() }))
        fresh = null
        result.readAt = io.now()
      } catch (err) {
        step.detail = `The read before this close failed (${errorText(err)})`
        if (RATE_LIMIT_RE.test(errorText(err))) stopped = true
        break
      }
      const position = snapshotPosition(now, step.coin)
      if (!position) {
        step.status = "skipped"
        step.detail = "No position left to close"
        continue
      }
      signed++
      let outcome = await closeStep(step)
      if (outcome === "price") {
        // A price that moved between the build's read and this client's is not a bad build: build it
        // once more, under a new id (the first was never signed or sent), against fresh reads.
        const id = io.cloid()
        closeIds.set(step.coin, id)
        step.cloid = id
        step.status = "planned"
        delete step.detail
        outcome = await closeStep(step)
      }
      if (outcome === "confirmed") {
        const leg = (step.exchange as { response?: { data?: { statuses?: unknown[] } } })?.response?.data
          ?.statuses?.[0] as { filled?: { totalSz?: unknown } } | undefined
        const filled = typeof leg?.filled?.totalSz === "string" ? leg.filled.totalSz : null
        const planned = position.szi.replace(/^-/, "")
        if (filled !== null) {
          step.filledSz = filled
          if (!sameDecimal(filled, planned)) {
            step.remainingSz = `${planned} planned, ${filled} filled`
            step.detail = "Partly filled; the rest of the position is still open"
          }
        }
        continue
      }
      // A known rejection: keep closing the others. Unknown or a rate limit: stop.
      if (step.status !== "rejected" || rateLimited(step)) stopped = true
    }
  }

  // The final read decides completion: every exchange's positions and orders. With no step there is
  // nothing to read again: the scan is the final read.
  // A 429 on the final read leaves that exchange unread and named; it stopped no step.
  const stepsLimited = limited
  const final = steps.length === 0 ? scan : await finalRead(ctx, scan, acted)
  result.readAt = final.readAt
  for (const s of steps)
    if (s.status === "planned")
      result.remaining.push({ step: s.step, kind: s.kind, dex: dexOf(s.coin), coin: s.coin, target: s.target })
  const finalRows = rowsOf(final)
  leaveSpot(finalRows)
  for (const p of finalRows.positions)
    result.remaining.push({
      kind: "position",
      dex: p.dex,
      coin: p.coin,
      szi: p.szi,
      ...(p.reason && p.reason !== "unread" ? { reason: p.reason } : {}),
    })
  for (const o of finalRows.orders)
    result.remaining.push({
      kind: "order",
      dex: o.dex,
      coin: o.coin,
      oid: o.oid,
      ...(o.reason && o.reason !== "unread" ? { reason: o.reason } : {}),
    })
  result.unread = unreadOf(final)
  for (const u of result.unread) {
    result.remaining.push({ kind: "exchange", ...u, reason: "unread" })
    const known = unreadOf(scan).some((v) => v.dex === u.dex && v.error === u.error)
    if (!known)
      warnings.push(`The final read of ${exchangeName(u.dex)} failed (${u.error}); what it holds is not known.`)
  }
  const fresh = finalRows.orders.filter(
    (o) => byDex.has(o.dex) && !steps.some((s) => s.kind === "cancel" && s.target?.oid === o.oid),
  )
  if (fresh.length > 0 && fresh.some((o) => o.reason === undefined))
    warnings.push(
      `${fresh.filter((o) => o.reason === undefined).length} order(s) appeared during the run and were not part of its plan.`,
    )
  if (stepsLimited)
    warnings.push(
      "Hyperliquid answered 429 (rate limited) during this run, so it started no step after that; what it did not reach is named in remaining. Run flatten again in a minute.",
    )
  result.weight = meter.used
  result.accountFlat = accountFlatOf(finalRows, result.unread)
  // `complete` answers for the run's own scope; what is open or unread outside it is named, and
  // `accountFlat` says whether the account as a whole holds anything.
  const inScopeLeft =
    finalRows.positions.some((p) => p.reason !== "scope") ||
    finalRows.orders.some((o) => o.reason !== "scope") ||
    finalRows.unclassified.length > 0 ||
    result.unread.some((u) => unreadInScope(scope, u))
  result.complete =
    !inScopeLeft && !stopped && !spent && steps.every((s) => s.status === "confirmed" || s.status === "skipped")
  if (scope === "main-perps" && result.accountFlat !== true) {
    const outside = [...finalRows.positions, ...finalRows.orders].filter((r) => r.reason === "scope")
    const unreadOutside = result.unread.filter((u) => !unreadInScope(scope, u))
    const parts = [
      ...(outside.length > 0 ? [`still open on other exchanges: ${outside.map(rowWords).join(", ")}`] : []),
      ...(unreadOutside.length > 0 ? [`not read: ${unreadOutside.map((u) => exchangeName(u.dex)).join(", ")}`] : []),
      ...finalRows.unreadableOutside.map((line) => `rows Candle cannot read on ${line}`),
    ]
    warnings.push(
      `${result.complete ? "The main perp exchange is flat" : "This run covered the main perp exchange only"}, but the account is ${result.accountFlat === false ? "not" : "not known to be"} flat: ${parts.join("; ")}. ${params.widerScope ?? "Flatten with scope all reaches them."}`,
    )
  }
  return result
}

/** One exchange's positions, classified against its market list, from a fresh `clearinghouseState`. */
function snapshotFromState(x: ExchangeRead, state: unknown): HyperliquidWalletSnapshot {
  if (!Array.isArray((state as { assetPositions?: unknown } | null)?.assetPositions))
    throw new Error("Hyperliquid returned an unreadable account state")
  return hyperliquidSnapshotFrom(
    { metaAndCtxs: x.market, state, open: [] },
    { dex: x.dex, assetBase: x.base, readAt: x.marketAt ?? 0 },
  )
}

/**
 * The run's final read: `perpDexs` again only if the first read of it failed, then every exchange's
 * positions and orders.
 */
async function finalRead(ctx: FlattenCtx, scan: PerpsFlattenScan, acted: Set<string>): Promise<PerpsFlattenScan> {
  const final: PerpsFlattenScan = { ...scan, exchanges: [], readAt: 0 }
  let dexes = scan.dexes
  if (!dexes) {
    try {
      dexes = parsePerpDexs(await hyperliquidInfoRead(ctx.fetcher, ctx.network, { type: "perpDexs" })).map((d) => ({
        name: d.name,
        index: d.index,
      }))
      final.dexes = dexes
      delete final.dexesError
    } catch (err) {
      final.dexesError = errorText(err)
    }
  }
  const before = new Map(scan.exchanges.map((x) => [x.dex, x]))
  final.exchanges = [
    { dex: "", base: 0 },
    ...(dexes ?? []).map((d) => ({ dex: d.name, base: perpsAssetId(d.index, 0) })),
  ].map((x) => {
    const was = before.get(x.dex)
    return { ...x, ...(was?.market !== undefined ? { market: was.market, marketAt: was.marketAt } : {}) }
  })
  await Promise.all(final.exchanges.map((x) => readPositions(ctx, x)))
  // Orders on every exchange: another client can place one anywhere mid-run. Where the run acted
  // first (that weight was kept in reserve), then the rest as far as the run's cap allows.
  await Promise.all(final.exchanges.filter((x) => acted.has(x.dex)).map((x) => readOrders(ctx, x, { acted: true })))
  await Promise.all(final.exchanges.filter((x) => !acted.has(x.dex)).map((x) => readOrders(ctx, x)))
  for (const x of final.exchanges)
    if (readable(x) && x.market !== undefined) {
      try {
        classify(x)
      } catch {
        x.snapshot = undefined
      }
    }
  final.readAt = ctx.now()
  return final
}
