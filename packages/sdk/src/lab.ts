/**
 * Dependency-free Candle Data strategy lab client (BE-2038, strategy lab spec R18).
 * Shared leaf module imported directly by the CLI and MCP server by relative source path.
 * Bodies, including refusals and older results without a lead card, are kept unchanged.
 * A caller on a plan past a daily cap gets the 429 `lab_quota`; Candle Data offers x402 only to a
 * client built with `pay: "x402"`, and this client never pays: a 402 is a refusal carrying the offer.
 */
import { CANDLE_DATA_DEFAULT_URL, type CandleDataAuthHeader, type HaccDatasetManifest } from "./hacc"

export const LAB_DEFAULT_URL = CANDLE_DATA_DEFAULT_URL
export const LAB_PATH = "/v1/strategy-lab"
export const LAB_CALL_TIMEOUT_MS = 10_000
export const LAB_REPLAY_INTERVAL_MS = 5_000
export const LAB_REPLAY_TIMEOUT_MS = 660_000
export const LAB_MEMBER_FEE_TIMEOUT_MS = 10_000

/**
 * Shared member trade-fee lookup (`GET /api/v1/agent/tier`) used by Strategy Lab replay and slice
 * backtest commands across SDK, CLI, and MCP. Returns `undefined` when unavailable or out of range.
 */
export async function fetchMemberFeeBps(options: {
  apiUrl: string
  apiKey: string
  fetch?: typeof fetch
  timeoutMs?: number
}): Promise<number | undefined> {
  const doFetch = options.fetch ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? LAB_MEMBER_FEE_TIMEOUT_MS
  const root = options.apiUrl.replace(/\/+$/, "")
  try {
    const res = await doFetch(`${root}/api/v1/agent/tier`, {
      method: "GET",
      redirect: "error",
      headers: { "x-api-key": options.apiKey },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return undefined
    const parsed: unknown = await res.json().catch(() => undefined)
    const fee = record(parsed) ? parsed.feeBps : undefined
    return typeof fee === "number" && Number.isInteger(fee) && fee >= 0 && fee <= 1_000 ? fee : undefined
  } catch {
    return undefined
  }
}

/** Unified plan access, allowance, and historical coverage summary across Lab status and datasets. */
export interface LabEvaluationAccess {
  plan: string
  labAllowed: boolean
  replays: LabAllowance
  exports: LabAllowance | null
  activeJobId: LabJobId | null
  datasetWindowDays: number | null
  oldestSettledDay: string | null
  newestSettledDay: string | null
  bulkHistoryGuidance: string
}

/**
 * Combines Strategy Lab status with an optional settled-dataset manifest so callers read one
 * definition of plan access, daily allowances, historical coverage, and bulk-history routing.
 */
export function summarizeEvaluationAccess(
  status: LabStatus,
  datasets?: Pick<HaccDatasetManifest, "window_days" | "oldest_day" | "newest_settled_day"> | null,
): LabEvaluationAccess {
  return {
    plan: status.plan,
    labAllowed: status.allowed,
    replays: status.replays,
    exports: status.exports ?? null,
    activeJobId: status.active_job_id,
    datasetWindowDays: datasets?.window_days ?? null,
    oldestSettledDay: datasets?.oldest_day ?? null,
    newestSettledDay: datasets?.newest_settled_day ?? null,
    bulkHistoryGuidance:
      "Use verified settled Parquet files via GET /v1/datasets (`candle data pull`) for bulk history; downloads spend zero daily export pages.",
  }
}

export type LabRecord = Record<string, unknown>
export type LabJobId = string | number

/** One daily allowance: `cap` and `used` are null for a desk key, which has none. */
export interface LabAllowance {
  cap: number | null
  used: number | null
  resets_at: string
}

export interface LabStatus extends LabRecord {
  plan: string
  allowed: boolean
  /** Replays and slice backtests started today. */
  replays: LabAllowance
  /** Export pages served today (ledger, alpha, launch marks): its own allowance, the size of `replays`. */
  exports?: LabAllowance
  active_job_id: LabJobId | null
}

export interface LabReplayInput {
  definition: LabRecord
  from: string
  to: string
  asset_ids?: number[]
  cost?: { fee_bps_per_side?: number; slippage_bps_per_side?: number }
}

export interface LabReplayStarted extends LabRecord {
  job_id: LabJobId
}

export interface LabReplayJob extends LabReplayStarted {
  status: string
  error?: string | null
  result?: LabRecord | null
}

export interface LabRefusal {
  status: number
  code: string
  message: string
  /** The server's complete body, retained for machine output and future additive fields. */
  body?: unknown
}

export type LabAnswer<T> = { ok: true; status: number; body: T } | { ok: false; refusal: LabRefusal }

export interface LabClientOptions {
  apiKey: string
  /** Pass CANDLE_DATA_URL, CANDLE_HACC_URL or HACC_API_URL here; it must be HTTPS, including for local servers. */
  apiUrl?: string
  /** Auth header format. `createLabClient` defaults to `Authorization: Bearer <key>`. */
  authHeader?: CandleDataAuthHeader
  fetch?: typeof fetch
  callTimeoutMs?: number
  /** `"x402"` sends `X-Hacc-Pay: x402`, asking for a payment offer past a plan's cap; it pays nothing. */
  pay?: "x402"
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface LabClient {
  status(): Promise<LabAnswer<LabStatus>>
  replay(body: LabReplayInput): Promise<LabAnswer<LabReplayStarted>>
  replayGet(id: LabJobId): Promise<LabAnswer<LabReplayJob>>
  replayCancel(id: LabJobId): Promise<LabAnswer<LabRecord>>
  runners(q?: { hours?: number; min_wallets?: number }): Promise<LabAnswer<LabRecord>>
  edges(q?: { days?: number; min_n?: number }): Promise<LabAnswer<LabRecord>>
  waitForReplay(id: LabJobId, options?: { intervalMs?: number; timeoutMs?: number }): Promise<LabAnswer<LabReplayJob>>
}

function record(value: unknown): value is LabRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function transportRefusal(code: string, message: string): LabAnswer<never> {
  return { ok: false, refusal: { status: 0, code, message } }
}

function query(values: Record<string, number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) if (value !== undefined) search.set(key, String(value))
  return search.size ? `?${search}` : ""
}

export function createLabClient(options: LabClientOptions): LabClient {
  const base = new URL(options.apiUrl ?? LAB_DEFAULT_URL)
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new Error("The lab needs an HTTPS CANDLE_HACC_URL without credentials, query or fragment.")
  }
  if (options.pay !== undefined && options.pay !== "x402") throw new Error('pay takes only "x402".')
  const root = base.toString().replace(/\/+$/, "")
  const doFetch = options.fetch ?? globalThis.fetch
  const callMs = options.callTimeoutMs ?? LAB_CALL_TIMEOUT_MS
  const authMode = options.authHeader ?? "bearer"
  const authHeaders: Record<string, string> =
    authMode === "x-api-key" ? { "x-api-key": options.apiKey } : { authorization: `Bearer ${options.apiKey}` }
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  async function call<T extends LabRecord>(
    method: "GET" | "POST",
    path: string,
    valid: (body: LabRecord) => boolean = () => true,
    body?: unknown,
    timeoutMs = callMs,
  ): Promise<LabAnswer<T>> {
    const route = `${method} ${LAB_PATH}${path.split("?")[0]}`
    const timedOutMessage = `hacc ${route} timed out after ${Number((timeoutMs / 1000).toFixed(3))} s.`
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    try {
      const response = await doFetch(`${root}${LAB_PATH}${path}`, {
        method,
        redirect: "error",
        signal: controller.signal,
        headers: {
          ...authHeaders,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(options.pay === "x402" ? { "X-Hacc-Pay": "x402" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      const received: unknown = await response.json().catch(() => undefined)
      if (timedOut) return transportRefusal("TIMEOUT", timedOutMessage)
      if (!response.ok) {
        return {
          ok: false,
          refusal: {
            status: response.status,
            code: record(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`,
            message:
              record(received) && typeof received.error === "string"
                ? received.error
                : `hacc ${route} failed (${response.status}).`,
            body: received,
          },
        }
      }
      if (!record(received) || !valid(received)) {
        return transportRefusal("BAD_RESPONSE", "The lab returned an unreadable response.")
      }
      return { ok: true, status: response.status, body: received as T }
    } catch {
      return transportRefusal(
        timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        timedOut ? timedOutMessage : `Could not reach hacc for ${route}.`,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  const jobPath = (id: LabJobId) => `/replay/${encodeURIComponent(String(id))}`
  const validId = (id: unknown) =>
    (typeof id === "string" && id.length > 0) || (typeof id === "number" && Number.isSafeInteger(id) && id > 0)
  const validJob = (body: LabRecord) => validId(body.job_id) && typeof body.status === "string"
  return {
    status: () =>
      call<LabStatus>(
        "GET",
        "/status",
        (b) => typeof b.plan === "string" && typeof b.allowed === "boolean" && record(b.replays),
      ),
    replay: (body) => call<LabReplayStarted>("POST", "/replay", (b) => validId(b.job_id), body),
    replayGet: (id) => call<LabReplayJob>("GET", jobPath(id), validJob),
    replayCancel: (id) => call("POST", `${jobPath(id)}/cancel`),
    runners: (q = {}) => call("GET", `/runners${query(q)}`),
    edges: (q = {}) => call("GET", `/edges${query(q)}`),
    async waitForReplay(id, wait = {}) {
      const intervalMs = wait.intervalMs ?? LAB_REPLAY_INTERVAL_MS
      const timeoutMs = wait.timeoutMs ?? LAB_REPLAY_TIMEOUT_MS
      if (!Number.isFinite(intervalMs) || intervalMs <= 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error("Replay polling interval and timeout must be positive finite numbers.")
      }
      const deadline = now() + timeoutMs
      while (now() < deadline) {
        const answer = await call<LabReplayJob>(
          "GET",
          jobPath(id),
          validJob,
          undefined,
          Math.min(callMs, deadline - now()),
        )
        if (!answer.ok || !["pending", "running"].includes(answer.body.status)) return answer
        await sleep(Math.min(intervalMs, Math.max(0, deadline - now())))
      }
      return transportRefusal(
        "REPLAY_TIMEOUT",
        `Replay ${id} is still pending or running. Read it with candle lab replay get ${id}.`,
      )
    },
  }
}
