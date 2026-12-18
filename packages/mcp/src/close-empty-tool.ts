/**
 * candle_close_empty_accounts: closes the embedded Solana wallet's empty token accounts and returns
 * their rent to it, in the same requests as `candle wallet close-empty` (agent-requests.ts). Calling
 * the tool is the confirmation; `preview: true` closes nothing. A named id that already ran answers
 * with its stored report and sends nothing again.
 */
import { z } from "zod"
import {
  type AgentRequest,
  closeEmptyJobRequest,
  closeEmptyPreviewRequest,
  closeEmptyRequest,
  newCloseEmptyId,
} from "../../sdk/src/agent-requests"
import type { RequestConfig } from "./client"
import { type FetchLike, type ToolText, transportError } from "./orchestrate"
import { noteVersionHeaders } from "./update-notice"

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

export const closeEmptyShape = {
  keep: z
    .array(z.string().regex(BASE58_ADDRESS, "a Solana mint (base58)"))
    .max(100)
    .optional()
    .describe("Token mints whose empty accounts stay open (at most 100)"),
  preview: z
    .boolean()
    .optional()
    .describe("true: list the accounts a close would take and the SOL their rent returns. Closes nothing."),
  clientTradeId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      "Stable id for this close. Generated when omitted and returned on the result. After a lost answer, call again with the same id: a close that ran answers with its report and nothing is sent again.",
    ),
}

export const CLOSE_EMPTY_DESCRIPTION =
  "MOVES REAL FUNDS, only back into the same wallet: closes the embedded Solana wallet's empty token accounts and " +
  "returns their rent to it, less 5,000 lamports a transaction. Up to 20 closes a transaction and ten transactions a " +
  "call; `remaining` counts what is left for another call. Needs swap:write or transfer:write and the embedded wallet " +
  "allowed for this key. Pass preview: true first to see what would close. A token account holding any balance is " +
  "never closed, and `keep` leaves named mints open."

function fail(code: string, message: string, extra: Record<string, unknown> = {}): ToolText {
  return { text: JSON.stringify({ success: false, error: { code, message }, ...extra }), isError: true }
}

interface Answer {
  ok: boolean
  status: number
  text: string
  body: Record<string, unknown> | null
}

async function send(cfg: RequestConfig, doFetch: FetchLike, request: AgentRequest): Promise<Answer> {
  const res = await doFetch(`${cfg.apiUrl.replace(/\/$/, "")}${request.path}`, {
    method: request.method,
    headers: { "Content-Type": "application/json", "x-api-key": cfg.apiKey as string },
    ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
  })
  noteVersionHeaders(res)
  const text = await res.text()
  let body: Record<string, unknown> | null = null
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>
  } catch {
    body = null
  }
  return { ok: res.ok, status: res.status, text, body }
}

const relay = (answer: Answer): ToolText => ({ text: answer.text, isError: true })

function errorCode(answer: Answer): string | undefined {
  const error = answer.body?.error as { code?: unknown } | undefined
  return typeof error?.code === "string" ? error.code : undefined
}

export async function executeCloseEmpty(
  args: Record<string, unknown>,
  cfg: RequestConfig,
  doFetch: FetchLike,
): Promise<ToolText> {
  if (!cfg.apiKey) return fail("MCP_VALIDATION", "CANDLE_AGENT_API_KEY is required for this tool.")
  const named = typeof args.clientTradeId === "string" && args.clientTradeId !== "" ? args.clientTradeId : undefined
  const clientTradeId = named ?? newCloseEmptyId()
  const keep = Array.isArray(args.keep) ? (args.keep as string[]) : []
  const preview = args.preview === true

  let previewed: Answer
  let wallet: string
  try {
    if (named !== undefined && !preview) {
      const prior = await send(cfg, doFetch, closeEmptyJobRequest(named))
      if (prior.ok) return { text: JSON.stringify({ ...prior.body, clientTradeId }) }
      if (errorCode(prior) !== "JOB_NOT_FOUND") return relay(prior)
    }
    const embedded = await send(cfg, doFetch, { method: "GET", path: "/api/v1/agent/wallets/embedded" })
    if (!embedded.ok) return relay(embedded)
    const solana = (embedded.body?.wallets as { solana?: { address?: unknown } | null } | undefined)?.solana
    if (typeof solana?.address !== "string")
      return fail(
        "AGENT_WALLET_MISSING",
        "This account has no embedded Solana wallet. Create one in the app, then call this again.",
      )
    wallet = solana.address
    previewed = await send(cfg, doFetch, closeEmptyPreviewRequest(keep))
  } catch (thrown) {
    return fail(
      "MCP_TRANSPORT",
      `${thrown instanceof Error ? thrown.message : String(thrown)}. Nothing was closed: this happened before the close was sent.`,
    )
  }
  if (!previewed.ok) return relay(previewed)
  const accounts = previewed.body?.accounts
  if (!Array.isArray(accounts) || previewed.body?.wallet !== wallet)
    return fail("INVALID_RESPONSE", "Candle's preview does not name the embedded wallet; nothing was closed.")
  if (preview) return { text: JSON.stringify({ success: true, status: "preview", wallet, preview: previewed.body }) }
  if (accounts.length === 0)
    return { text: JSON.stringify({ success: true, status: "nothing_to_close", wallet, preview: previewed.body }) }

  const close = closeEmptyRequest({
    clientTradeId,
    keep,
    accounts: accounts.map((row) => String((row as { account?: unknown }).account)),
  })
  let closed: Answer
  try {
    closed = await send(cfg, doFetch, close)
  } catch (thrown) {
    return transportError("clientTradeId", clientTradeId, thrown, "close")
  }
  if (!closed.ok)
    return { text: closed.body ? JSON.stringify({ clientTradeId, ...closed.body }) : closed.text, isError: true }
  return { text: JSON.stringify({ ...closed.body, clientTradeId }) }
}
