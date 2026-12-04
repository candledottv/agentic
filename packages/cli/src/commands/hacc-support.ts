/**
 * Shared helpers for direct hacc CLI commands (`signals list|catalog|stream`, `preflight`,
 * `lab export`, `intel ...`). Keeps production-key checks, HTTPS URL overrides, and error/x402
 * reporting consistent across every hacc command.
 */
import { type CommandContext, resolveApiKey } from "../deps"
import {
  createHaccClient,
  HaccApiError,
  type HaccClient,
  HaccValidationError,
  PaymentRequiredError,
  resolveHaccApiUrl,
} from "../hacc"
import { terminalText, writeLocalFailure, writeUsageFailure } from "../render"

export const HACC_PRODUCTION_KEY_MESSAGE =
  "hacc commands need a production agent key. Create one with `candle keys create`."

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

export async function resolveHaccClient(ctx: CommandContext): Promise<HaccClient | undefined> {
  const apiKey = await resolveApiKey(ctx.deps, ctx.profile)
  if (!apiKey?.startsWith("cndl_live_")) {
    writeLocalFailure(
      ctx.deps,
      { code: "HACC_PRODUCTION_KEY_REQUIRED", message: HACC_PRODUCTION_KEY_MESSAGE },
      ctx.json,
    )
    return undefined
  }
  return haccClientFor(ctx, apiKey)
}

export function haccClientFor(ctx: CommandContext, apiKey: string): HaccClient | undefined {
  try {
    return createHaccClient({
      apiKey,
      apiUrl: resolveHaccApiUrl(ctx.deps.env),
      fetch: ctx.deps.fetch,
    })
  } catch {
    writeLocalFailure(
      ctx.deps,
      {
        code: "HACC_URL_INVALID",
        message: "hacc needs a valid HTTPS CANDLE_HACC_URL without credentials, query or fragment.",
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
      writeLocalFailure(ctx.deps, { code: err.code, message: terminalText(err.message) }, false)
    }
    return 1
  }
  if (err instanceof HaccApiError) {
    if (ctx.json && err.body !== undefined) {
      ctx.deps.stdout.write(`${JSON.stringify(err.body)}\n`)
    } else {
      const message = err.route && !err.message.includes(err.route) ? `${err.message} (${err.route})` : err.message
      writeLocalFailure(ctx.deps, { code: err.code, message: terminalText(message) }, ctx.json)
    }
    return 1
  }
  const message = err instanceof Error ? err.message : "Unexpected hacc error."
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
