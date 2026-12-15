/**
 * Shared helpers for direct Candle Data CLI commands (`signals list|catalog|stream`, `preflight`,
 * `lab export`, `intel ...`). Keeps production-key checks, HTTPS URL overrides, and error/x402
 * reporting consistent across every Candle Data command.
 *
 * Payment: a Candle Data client here never carries `onPaymentRequired`, so the CLI settles no 402. It
 * sends `X-Hacc-Pay: x402` only when the user passed `--pay x402`; without it a plan past a daily
 * cap gets Candle Data's 429 `lab_quota`, printed with its reset time.
 */
import {
  createHaccClient,
  HACC_PAY_X402,
  HaccApiError,
  type HaccClient,
  type HaccLabQuota,
  HaccValidationError,
  isHaccLabQuota,
  PaymentRequiredError,
  resolveCandleDataUrl,
} from "../../../sdk/src/hacc"
import { type CommandContext, resolveApiKey } from "../deps"
import { terminalText, writeLocalFailure, writeUsageFailure } from "../render"

export const HACC_PRODUCTION_KEY_MESSAGE =
  "Candle Data commands need a production agent key. Create one with `candle keys create`."

export type HaccRow = Record<string, unknown>

export function haccObject(value: unknown): HaccRow {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as HaccRow) : {}
}

export function haccCell(value: unknown): string {
  if (value === undefined || value === null || value === "") return "-"
  if (typeof value === "boolean") return value ? "yes" : "no"
  if (typeof value === "object") return terminalText(JSON.stringify(value))
  return terminalText(String(value))
}

/** `--pay x402` asks Candle Data for a payment offer past a cap; the CLI still pays nothing. */
export type HaccPay = { pay?: typeof HACC_PAY_X402 }

export const PAY_USAGE = `--pay takes only ${HACC_PAY_X402}: it asks Candle Data for an x402 offer past your daily cap; the CLI never pays one.`

/** The `--pay` flag: `{}` when absent, `{ pay: "x402" }`, or null for any other value. */
export function payFlag(value: string | undefined): HaccPay | null {
  if (value === undefined) return {}
  return value === HACC_PAY_X402 ? { pay: HACC_PAY_X402 } : null
}

/** A moment read plainly: local time first, UTC beside it, and how far off it is from now. */
export function resetText(resetsAt: unknown, nowMs: number): string {
  if (typeof resetsAt !== "string") return "-"
  const at = Date.parse(resetsAt)
  if (!Number.isFinite(at)) return terminalText(resetsAt)
  const utc = `${new Date(at).toISOString().replace("T", " ").slice(0, 16)} UTC`
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const local = ["UTC", "Etc/UTC", "Etc/GMT"].includes(zone)
    ? utc
    : `${new Intl.DateTimeFormat("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
      }).format(at)} (${utc})`
  const minutes = Math.ceil((at - nowMs) / 60_000)
  if (minutes <= 0 || minutes > 48 * 60) return local
  const hours = Math.floor(minutes / 60)
  return `${local}, in ${hours ? `${hours} h ` : ""}${minutes % 60} min`
}

/** Candle Data's 429 past a daily lab allowance, as one sentence with the reset. */
export function labQuotaMessage(body: HaccLabQuota, nowMs: number): string {
  const allowance =
    body.allowance === "exports" ? "export" : body.allowance === "replays" ? "replay" : (body.allowance ?? "lab")
  const cap = body.cap ?? body.quota
  const said =
    typeof body.used === "number" && typeof cap === "number"
      ? `Daily ${allowance} allowance used up (${body.used} of ${cap})`
      : (body.error ?? `Daily ${allowance} allowance used up`)
  return terminalText(`${said}. It resets ${resetText(body.resets_at, nowMs)}. Nothing was charged.`)
}

/** A 402 offer the user asked for with --pay x402, with its price; the CLI does not pay it. */
export function offerMessage(offer: unknown): string {
  const accepts = haccObject(offer).accepts
  const first = haccObject(Array.isArray(accepts) ? accepts[0] : undefined)
  const atomic = Number(first.maxAmountRequired)
  const price = Number.isFinite(atomic) && atomic > 0 ? ` for ${atomic / 1_000_000} USDC` : ""
  const what = typeof first.description === "string" ? ` (${first.description})` : ""
  return terminalText(
    `hacc offers this request${price} over x402${what}, as --pay x402 asked. The CLI never pays Candle Data offers: pay with an x402 client, such as the agent SDK's onPaymentRequired, or wait for the daily reset.`,
  )
}

export async function resolveHaccClient(ctx: CommandContext, opts: HaccPay = {}): Promise<HaccClient | undefined> {
  const apiKey = await resolveApiKey(ctx.deps, ctx.profile)
  if (!apiKey?.startsWith("cndl_live_")) {
    writeLocalFailure(
      ctx.deps,
      { code: "HACC_PRODUCTION_KEY_REQUIRED", message: HACC_PRODUCTION_KEY_MESSAGE },
      ctx.json,
    )
    return undefined
  }
  return haccClientFor(ctx, apiKey, opts)
}

export function haccClientFor(ctx: CommandContext, apiKey: string, opts: HaccPay = {}): HaccClient | undefined {
  try {
    return createHaccClient({
      apiKey,
      apiUrl: resolveCandleDataUrl({ env: ctx.deps.env }),
      fetch: ctx.deps.fetch,
      sleep: ctx.deps.sleep,
      now: ctx.deps.now,
      ...(opts.pay ? { pay: opts.pay } : {}),
    })
  } catch {
    writeLocalFailure(
      ctx.deps,
      {
        code: "HACC_URL_INVALID",
        message: "Candle Data needs a valid HTTPS CANDLE_HACC_URL without credentials, query or fragment.",
      },
      ctx.json,
    )
    return undefined
  }
}

export function handleHaccFailure(ctx: CommandContext, err: unknown): number {
  if (err instanceof HaccValidationError) {
    writeUsageFailure(ctx.deps, err.message, ctx.json)
    return 2
  }
  if (err instanceof PaymentRequiredError) {
    if (ctx.json) {
      ctx.deps.stdout.write(
        `${JSON.stringify({
          ok: false,
          code: err.code,
          status: 402,
          message: err.message,
          offer: err.offer.offer,
          ...(err.body !== undefined ? { body: err.body } : {}),
        })}\n`,
      )
    } else {
      writeLocalFailure(ctx.deps, { code: err.code, message: offerMessage(err.offer.offer) }, false)
    }
    return 1
  }
  if (err instanceof HaccApiError) {
    if (ctx.json && err.body !== undefined) {
      ctx.deps.stdout.write(`${JSON.stringify(err.body)}\n`)
    } else if (err.status === 429 && isHaccLabQuota(err.body)) {
      writeLocalFailure(ctx.deps, { code: err.code, message: labQuotaMessage(err.body, ctx.deps.now()) }, false)
    } else {
      const message = err.route && !err.message.includes(err.route) ? `${err.message} (${err.route})` : err.message
      writeLocalFailure(ctx.deps, { code: err.code, message: terminalText(message) }, ctx.json)
    }
    return 1
  }
  const message = err instanceof Error ? err.message : "Unexpected Candle Data error."
  writeLocalFailure(ctx.deps, { code: "HACC_ERROR", message: terminalText(message) }, ctx.json)
  return 1
}

export function parseCsvList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

export function parseStrictInt(value: string | undefined, min: number, max: number): number | undefined | null {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) return null
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : null
}

export function parseStrictFloat(value: string | undefined, min: number, max: number): number | undefined | null {
  if (value === undefined) return undefined
  if (value.trim() === "") return null
  const n = Number(value)
  return Number.isFinite(n) && n >= min && n <= max ? n : null
}
