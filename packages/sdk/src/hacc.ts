/**
 * Dependency-free hacc client for external cndl_ agents (Wave 2 PR 4).
 *
 * Covers the full hacc customer surface at `https://api.hacc.fun` (overridable via
 * `CANDLE_HACC_URL` / `HACC_API_URL`, HTTPS only):
 * - Signals: list (`GET /v1/signals`), catalog (`GET /v1/signals/catalog`), and live streaming
 *   over SSE (`GET /v1/signals/events`) or WebSocket (`GET /v1/signals/stream`), plus personal
 *   rule streaming (`me: true` -> `/v1/me/signals/stream`), with server-side filters, `after_id`
 *   cursor resume, and explicit `gap` frame handling.
 * - Preflight: single (`GET /v1/preflight/:chain/:mint`) and batch (`POST /v1/preflight/batch`,
 *   validated <= 50 items client-side).
 * - Market & Wallet Intel: batch prices, batch token summaries, developer trades, risk reports,
 *   trade fees, funding clusters, leaderboard PnL, and per-token wallet PnL (batch <= 50).
 * - Strategy Lab Export: filtered ledger export (`GET /v1/strategy-lab/ledger-export`) and
 *   90-day alpha-mining export (`GET /v1/strategy-lab/alpha-export`, NDJSON or Parquet, with
 *   a streaming line iterator helper).
 * - x402 overflow hook: optional `onPaymentRequired` callback that receives a parsed `X402Offer`
 *   on HTTP 402 and retries the request once with `X-PAYMENT` (zero secrets handled here; fails
 *   cleanly with typed `PaymentRequiredError` when unhandled).
 *
 * The CLI and MCP server carry byte-identical copies. Copy changes verbatim:
 *   `cp packages/sdk/src/hacc.ts packages/cli/src/hacc.ts`
 *   `cp packages/sdk/src/hacc.ts packages/mcp/src/hacc.ts`
 */

export const HACC_DEFAULT_URL = "https://api.hacc.fun"
export const HACC_CALL_TIMEOUT_MS = 15_000
export const HACC_BATCH_MAX = 50
export const HACC_SIGNALS_LIMIT_MAX = 200
export const HACC_LEDGER_EXPORT_LIMIT_MAX = 500
export const HACC_EXPORT_MAX_DAYS = 90

export const HACC_CHAINS = ["solana", "hood"] as const
export type HaccChain = (typeof HACC_CHAINS)[number]

export const HACC_SIGNAL_PATTERNS = [
  "confluence",
  "deployer",
  "large_move",
  "dormancy",
  "intra_book",
  "new_ticker",
  "distribution",
  "kol_mention",
] as const
export type HaccSignalPattern = (typeof HACC_SIGNAL_PATTERNS)[number]

export const HACC_CATALOG_PATTERNS = [
  ...HACC_SIGNAL_PATTERNS,
  "discovery_promote",
  "discovery_dismiss",
  "winner_promote",
] as const
export type HaccCatalogPattern = (typeof HACC_CATALOG_PATTERNS)[number]

export const HACC_ALPHA_EXPORT_FORMATS = ["ndjson", "parquet"] as const
export type HaccAlphaExportFormat = (typeof HACC_ALPHA_EXPORT_FORMATS)[number]

export type HaccRecord = Record<string, unknown>

export interface X402Offer {
  status: 402
  url: string
  method: string
  /** Raw `PAYMENT-REQUIRED` or `X-PAYMENT-REQUIRED` response header, if present. */
  paymentRequiredHeader: string | null
  /** Decoded JSON offer from the header (base64 JSON) or response body, when available. */
  offer: HaccRecord | null
  /** Parsed JSON response body (or raw text if non-JSON), when available. */
  body: unknown
  /** Lowercased response headers. */
  headers: Record<string, string>
}

export class PaymentRequiredError extends Error {
  readonly status = 402
  readonly code: string
  readonly offer: X402Offer
  readonly body: unknown

  constructor(message: string, offer: X402Offer, code = "PAYMENT_REQUIRED") {
    super(message)
    this.name = "PaymentRequiredError"
    this.code = code
    this.offer = offer
    this.body = offer.body
  }
}

export class HaccApiError extends Error {
  readonly status: number
  readonly code: string
  readonly body: unknown

  constructor(message: string, status: number, code: string, body?: unknown) {
    super(message)
    this.name = "HaccApiError"
    this.status = status
    this.code = code
    this.body = body
  }
}

export class HaccValidationError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = "HaccValidationError"
    this.code = code
  }
}

/** Minimal WebSocket shape accepted by `signals.stream({ transport: "ws" })` for injectable tests. */
export interface HaccWebSocketLike {
  addEventListener(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void
  removeEventListener?(type: "open" | "message" | "error" | "close", listener: (event: unknown) => void): void
  close(code?: number, reason?: string): void
}

export type HaccWebSocketFactory = (url: string, headers: Record<string, string>) => HaccWebSocketLike

export interface HaccClientOptions {
  apiKey: string
  /** Pass CANDLE_HACC_URL or HACC_API_URL here; must be HTTPS without credentials, query or fragment. */
  apiUrl?: string
  /** Auth header format. hacc authenticates `Authorization: Bearer <key>` by default. */
  authHeader?: "bearer" | "x-api-key"
  fetch?: typeof fetch
  /** Optional custom WebSocket factory (primarily for tests or custom Node/Bun WS clients). */
  webSocket?: HaccWebSocketFactory
  callTimeoutMs?: number
  /**
   * Optional x402 overflow hook. When hacc returns HTTP 402, this callback receives the parsed
   * offer. Returning a non-empty payment proof string retries the request once with `X-PAYMENT`.
   * Returning `null` (or omitting the callback) throws `PaymentRequiredError`.
   */
  onPaymentRequired?: (offer: X402Offer) => Promise<string | null>
}

export interface HaccSignalsListParams {
  chain?: HaccChain
  pattern?: HaccSignalPattern
  group?: string
  asset?: string
  min_score_1h?: number
  after_id?: string | number
  since?: string
  until?: string
  after?: string
  order?: "asc" | "desc"
  group_by?: "token"
  rank_by?: "wallets_effective"
  quality?: "curated" | "all"
  limit?: number
  offset?: number
  min_mcap_usd?: number
  max_mcap_usd?: number
  min_age_minutes?: number
  max_age_minutes?: number
  age?: "<1h" | "1-24h" | ">24h"
  venues?: string | readonly string[]
  exclude_venues?: string | readonly string[]
  with_scores?: boolean
}

export interface HaccSignalsCatalogParams {
  pattern?: HaccCatalogPattern
}

export type HaccSignalStreamEvent =
  | { type: "signal"; id?: string; signal: HaccRecord }
  | { type: "snapshot"; id?: string; signals: HaccRecord[] }
  | {
      type: "gap"
      id?: string
      from_id?: string | number
      to_id?: string | number
      dropped?: number
      reason?: string
      raw: HaccRecord
    }
  | { type: "ping" | "heartbeat"; id?: string; raw?: unknown }
  | { type: "error"; id?: string; message: string; raw?: unknown }

export interface HaccSignalsStreamOptions {
  /** Stream transport: `"sse"` (default, `/v1/signals/events`) or `"ws"` (`/v1/signals/stream`). */
  transport?: "sse" | "ws"
  /** When true, stream personal alert-rule signals from `/v1/me/signals/stream`. */
  me?: boolean
  chain?: HaccChain
  pattern?: HaccSignalPattern
  group?: string
  asset?: string
  min_score_1h?: number
  exclude_flags?: string | readonly string[]
  event_kind?: string | readonly string[]
  quality?: "curated" | "all"
  /** Resume cursor; sent as `after_id` query param (and `Last-Event-ID` header on SSE). */
  after_id?: string | number
  /** Stop cleanly after yielding this many events. */
  maxEvents?: number
  /** Abort signal to terminate the stream. */
  signal?: AbortSignal
  /** Invoked whenever a `gap` frame is received (in addition to yielding the `gap` event). */
  onGap?: (event: Extract<HaccSignalStreamEvent, { type: "gap" }>) => void
  /** When true, reconnect using the last seen event id as `after_id` after EOF. Default false. */
  reconnect?: boolean
  /** Maximum reconnect attempts when `reconnect: true`. Default 3. */
  maxReconnects?: number
  /** Override WebSocket factory for this stream call. */
  webSocket?: HaccWebSocketFactory
}

export interface HaccPreflightOptions {
  usd?: number
  fresh?: boolean
}

export interface HaccPreflightBatchItem {
  chain: HaccChain
  mint: string
  usd?: number
}

export interface HaccClustersParams {
  chain?: HaccChain
  wallet?: string
  min_size?: number
  limit?: number
  offset?: number
}

export interface HaccLeaderboardPnlParams {
  chain?: HaccChain
  days?: number
  window_days?: number
  min_trades?: number
  limit?: number
  offset?: number
}

export interface HaccLedgerExportParams {
  days?: number
  limit?: number
  after_at?: string
  after_key?: string
  chain?: HaccChain
  source_kind?: string
  pattern?: HaccSignalPattern
  min_score_1h?: number
}

export interface HaccAlphaExportParams {
  days?: number
  format?: HaccAlphaExportFormat
  chain?: HaccChain
  source_kind?: string
  pattern?: HaccSignalPattern
  min_score_1h?: number
  limit?: number
}

export interface HaccAlphaExportResponse {
  status: number
  format: HaccAlphaExportFormat
  contentType: string
  /** Reads the full response as raw bytes (for Parquet or writing to disk). */
  bytes(): Promise<Uint8Array>
  /** Reads the full response as UTF-8 text. */
  text(): Promise<string>
  /** Streams NDJSON rows line-by-line without buffering the entire response. */
  lines(): AsyncIterable<HaccRecord>
}

export interface HaccClient {
  signals: {
    list(params?: HaccSignalsListParams): Promise<HaccRecord>
    catalog(params?: HaccSignalsCatalogParams): Promise<HaccRecord>
    stream(opts?: HaccSignalsStreamOptions): AsyncIterable<HaccSignalStreamEvent>
  }
  preflight: {
    get(chain: HaccChain, mint: string, opts?: HaccPreflightOptions): Promise<HaccRecord>
    batch(items: readonly HaccPreflightBatchItem[], opts?: HaccPreflightOptions): Promise<HaccRecord>
  }
  market: {
    prices(chain: HaccChain, addresses: readonly string[]): Promise<HaccRecord>
    tokensBatch(chain: HaccChain, addresses: readonly string[]): Promise<HaccRecord>
    developerTrades(mint: string, opts?: { chain?: HaccChain; limit?: number }): Promise<HaccRecord>
    riskReport(mint: string, opts?: { chain?: HaccChain; fresh?: boolean }): Promise<HaccRecord>
    tradeFee(mint: string, opts?: { chain?: HaccChain }): Promise<HaccRecord>
    clusters(params?: HaccClustersParams): Promise<HaccRecord>
  }
  wallet: {
    leaderboardPnl(params?: HaccLeaderboardPnlParams): Promise<HaccRecord>
    tokenPnl(address: string, wallets: readonly string[], opts?: { chain?: HaccChain }): Promise<HaccRecord>
  }
  lab: {
    ledgerExport(params?: HaccLedgerExportParams): Promise<HaccRecord>
    alphaExport(params?: HaccAlphaExportParams): Promise<HaccAlphaExportResponse>
    alphaExportLines(params?: Omit<HaccAlphaExportParams, "format">): AsyncIterable<HaccRecord>
  }
}

export function isHaccChain(value: unknown): value is HaccChain {
  return typeof value === "string" && (HACC_CHAINS as readonly string[]).includes(value)
}

export function isHaccSignalPattern(value: unknown): value is HaccSignalPattern {
  return typeof value === "string" && (HACC_SIGNAL_PATTERNS as readonly string[]).includes(value)
}

export function isHaccCatalogPattern(value: unknown): value is HaccCatalogPattern {
  return typeof value === "string" && (HACC_CATALOG_PATTERNS as readonly string[]).includes(value)
}

export function isHaccAlphaExportFormat(value: unknown): value is HaccAlphaExportFormat {
  return typeof value === "string" && (HACC_ALPHA_EXPORT_FORMATS as readonly string[]).includes(value)
}

/** Resolves the hacc base URL override from environment variables (CANDLE_HACC_URL first, then HACC_API_URL). */
export function resolveHaccApiUrl(env: Record<string, string | undefined>): string | undefined {
  return env.CANDLE_HACC_URL?.trim() || env.HACC_API_URL?.trim() || undefined
}

function isRecord(value: unknown): value is HaccRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function assertChain(chain: unknown, label = "chain"): asserts chain is HaccChain {
  if (!isHaccChain(chain)) {
    throw new HaccValidationError("INVALID_CHAIN", `${label} must be one of: ${HACC_CHAINS.join(", ")}.`)
  }
}

function assertNonEmptyString(value: unknown, code: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new HaccValidationError(code, `${label} must be a non-empty string.`)
  }
  return value.trim()
}

function assertBatchList(values: readonly string[], label: string): string[] {
  if (!Array.isArray(values) || values.length === 0) {
    throw new HaccValidationError("BATCH_EMPTY", `${label} must contain at least 1 item.`)
  }
  if (values.length > HACC_BATCH_MAX) {
    throw new HaccValidationError(
      "BATCH_LIMIT_EXCEEDED",
      `${label} supports at most ${HACC_BATCH_MAX} items per request (received ${values.length}).`,
    )
  }
  return values.map((v, i) => assertNonEmptyString(v, "INVALID_ITEM", `${label}[${i}]`))
}

function assertRangeNumber(
  value: number | undefined,
  min: number,
  max: number,
  code: string,
  label: string,
  integer = false,
): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new HaccValidationError(
      code,
      `${label} must be ${integer ? "an integer" : "a number"} between ${min} and ${max}.`,
    )
  }
}

function assertPositiveNumber(value: number | undefined, code: string, label: string): void {
  if (value === undefined) return
  if (!Number.isFinite(value) || value <= 0) {
    throw new HaccValidationError(code, `${label} must be a positive finite number.`)
  }
}

function buildSearch(entries: Record<string, string | number | boolean | readonly string[] | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      if (value.length > 0) search.set(key, value.join(","))
    } else {
      search.set(key, String(value))
    }
  }
  return search.size ? `?${search}` : ""
}

function tryDecodeBase64Json(raw: string | null): HaccRecord | null {
  if (!raw || raw.trim().length === 0) return null
  const trimmed = raw.trim()
  // Allow raw JSON header or base64-encoded JSON header.
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return isRecord(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  try {
    const decoded =
      typeof Buffer !== "undefined"
        ? Buffer.from(trimmed, "base64").toString("utf8")
        : atob(trimmed.replace(/-/g, "+").replace(/_/g, "/"))
    const parsed: unknown = JSON.parse(decoded)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function collectHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value
  })
  return out
}

async function parseX402Offer(response: Response, url: string, method: string): Promise<X402Offer> {
  const headers = collectHeaders(response.headers)
  const paymentRequiredHeader =
    headers["payment-required"] ?? headers["x-payment-required"] ?? headers["x-402-offer"] ?? null
  const rawText = await response.text().catch(() => "")
  let body: unknown
  if (rawText.length > 0) {
    try {
      body = JSON.parse(rawText)
    } catch {
      body = rawText
    }
  }
  const offer = tryDecodeBase64Json(paymentRequiredHeader) ?? (isRecord(body) ? body : null)
  return {
    status: 402,
    url,
    method,
    paymentRequiredHeader,
    offer,
    body,
    headers,
  }
}

function paymentErrorFromOffer(offer: X402Offer): PaymentRequiredError {
  const body = isRecord(offer.body) ? offer.body : null
  const code = body && typeof body.code === "string" ? body.code : "PAYMENT_REQUIRED"
  const message =
    body && typeof body.error === "string"
      ? body.error
      : body && typeof body.message === "string"
        ? body.message
        : "Payment required (HTTP 402). Supply onPaymentRequired to pay via x402."
  return new PaymentRequiredError(message, offer, code)
}

function extractEventId(event: HaccSignalStreamEvent): string | undefined {
  if (event.id !== undefined && event.id !== "") return event.id
  if (event.type === "signal") {
    const id = event.signal.id
    if (typeof id === "string" || typeof id === "number") return String(id)
  }
  if (event.type === "snapshot" && event.signals.length > 0) {
    const last = event.signals[event.signals.length - 1]
    const id = last?.id
    if (typeof id === "string" || typeof id === "number") return String(id)
  }
  if (event.type === "gap" && event.to_id !== undefined) {
    return String(event.to_id)
  }
  return undefined
}

/** Parses one SSE or WS payload into a typed `HaccSignalStreamEvent`. */
export function parseSignalStreamPayload(
  eventName: string | undefined,
  rawData: string,
  eventId?: string,
): HaccSignalStreamEvent | null {
  const trimmed = rawData.trim()
  if (trimmed.length === 0 && (!eventName || eventName === "message")) return null
  let parsed: unknown
  if (trimmed.length > 0) {
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      parsed = trimmed
    }
  }
  const kind = (
    eventName && eventName !== "message"
      ? eventName
      : isRecord(parsed) && typeof parsed.type === "string"
        ? parsed.type
        : isRecord(parsed) && typeof parsed.event === "string"
          ? parsed.event
          : undefined
  )?.toLowerCase()

  if (kind === "ping" || kind === "heartbeat") {
    return { type: kind, ...(eventId ? { id: eventId } : {}), ...(parsed !== undefined ? { raw: parsed } : {}) }
  }
  if (kind === "gap") {
    const rec = isRecord(parsed) ? parsed : { detail: parsed }
    return {
      type: "gap",
      ...(eventId ? { id: eventId } : {}),
      ...(typeof rec.from_id === "string" || typeof rec.from_id === "number" ? { from_id: rec.from_id } : {}),
      ...(typeof rec.to_id === "string" || typeof rec.to_id === "number" ? { to_id: rec.to_id } : {}),
      ...(typeof rec.dropped === "number" ? { dropped: rec.dropped } : {}),
      ...(typeof rec.reason === "string" ? { reason: rec.reason } : {}),
      raw: rec,
    }
  }
  if (kind === "error") {
    const message =
      isRecord(parsed) && typeof parsed.error === "string"
        ? parsed.error
        : isRecord(parsed) && typeof parsed.message === "string"
          ? parsed.message
          : typeof parsed === "string" && parsed.length > 0
            ? parsed
            : "Signal stream error."
    return { type: "error", ...(eventId ? { id: eventId } : {}), message, raw: parsed }
  }
  if (kind === "snapshot" || (isRecord(parsed) && Array.isArray(parsed.signals))) {
    const signals = isRecord(parsed) && Array.isArray(parsed.signals) ? parsed.signals.filter(isRecord) : []
    return { type: "snapshot", ...(eventId ? { id: eventId } : {}), signals }
  }
  if (isRecord(parsed)) {
    const signal = isRecord(parsed.signal) ? parsed.signal : parsed
    const id =
      eventId ??
      (typeof signal.id === "string" || typeof signal.id === "number"
        ? String(signal.id)
        : typeof parsed.id === "string" || typeof parsed.id === "number"
          ? String(parsed.id)
          : undefined)
    return { type: "signal", ...(id ? { id } : {}), signal }
  }
  return {
    type: "error",
    ...(eventId ? { id: eventId } : {}),
    message: "Unparseable signal stream frame.",
    raw: parsed,
  }
}

/** Incremental SSE frame parser over a ReadableStream<Uint8Array>. */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<HaccSignalStreamEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let eventName: string | undefined
  let eventId: string | undefined
  let dataLines: string[] = []

  const flush = (): HaccSignalStreamEvent | null => {
    if (dataLines.length === 0 && eventName === undefined && eventId === undefined) return null
    const data = dataLines.join("\n")
    const name = eventName
    const id = eventId
    eventName = undefined
    eventId = undefined
    dataLines = []
    return parseSignalStreamPayload(name, data, id)
  }

  try {
    while (true) {
      if (signal?.aborted) break
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        if (line === "") {
          const ev = flush()
          if (ev) yield ev
          continue
        }
        if (line.startsWith(":")) continue
        const colon = line.indexOf(":")
        const field = colon === -1 ? line : line.slice(0, colon)
        let val = colon === -1 ? "" : line.slice(colon + 1)
        if (val.startsWith(" ")) val = val.slice(1)
        if (field === "event") eventName = val
        else if (field === "id" && !val.includes("\0")) eventId = val
        else if (field === "data") dataLines.push(val)
      }
    }
    buffer += decoder.decode()
    if (buffer.length > 0) {
      const colon = buffer.indexOf(":")
      if (!buffer.startsWith(":")) {
        const field = colon === -1 ? buffer : buffer.slice(0, colon)
        let val = colon === -1 ? "" : buffer.slice(colon + 1)
        if (val.startsWith(" ")) val = val.slice(1)
        if (field === "event") eventName = val
        else if (field === "id" && !val.includes("\0")) eventId = val
        else if (field === "data") dataLines.push(val)
      }
    }
    const trailing = flush()
    if (trailing) yield trailing
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** Incremental NDJSON line parser over a ReadableStream<Uint8Array>. */
export async function* parseNdjsonStream(body: ReadableStream<Uint8Array>): AsyncIterable<HaccRecord> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ""
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed.length === 0) continue
        let parsed: unknown
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          throw new HaccApiError("Malformed NDJSON row in alpha export.", 200, "BAD_RESPONSE", trimmed)
        }
        if (!isRecord(parsed)) {
          throw new HaccApiError("Expected JSON object row in alpha export.", 200, "BAD_RESPONSE", parsed)
        }
        yield parsed
      }
    }
    buffer += decoder.decode()
    const tail = buffer.trim()
    if (tail.length > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(tail)
      } catch {
        throw new HaccApiError("Malformed NDJSON row in alpha export.", 200, "BAD_RESPONSE", tail)
      }
      if (!isRecord(parsed)) {
        throw new HaccApiError("Expected JSON object row in alpha export.", 200, "BAD_RESPONSE", parsed)
      }
      yield parsed
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function createHaccClient(options: HaccClientOptions): HaccClient {
  const base = new URL(options.apiUrl ?? HACC_DEFAULT_URL)
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new HaccValidationError("HACC_URL_INVALID", "hacc needs an HTTPS URL without credentials, query or fragment.")
  }
  const root = base.toString().replace(/\/+$/, "")
  const wsRoot = root.replace(/^https:/, "wss:")
  const doFetch = options.fetch ?? globalThis.fetch
  const callMs = options.callTimeoutMs ?? HACC_CALL_TIMEOUT_MS
  const authMode = options.authHeader ?? "bearer"

  function authHeaders(): Record<string, string> {
    return authMode === "x-api-key" ? { "x-api-key": options.apiKey } : { authorization: `Bearer ${options.apiKey}` }
  }

  async function fetchWithX402(
    method: "GET" | "POST",
    path: string,
    opts: {
      accept: string
      body?: unknown
      extraHeaders?: Record<string, string>
      timeoutMs?: number
      signal?: AbortSignal
    },
  ): Promise<Response> {
    const url = `${root}${path}`
    const executeOnce = async (paymentHeader?: string): Promise<Response> => {
      const controller = new AbortController()
      let timedOut = false
      const onExternalAbort = () => controller.abort()
      if (opts.signal) {
        if (opts.signal.aborted) controller.abort()
        else opts.signal.addEventListener("abort", onExternalAbort, { once: true })
      }
      const timer =
        opts.timeoutMs !== undefined && opts.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true
              controller.abort()
            }, opts.timeoutMs)
          : undefined
      try {
        return await doFetch(url, {
          method,
          redirect: "error",
          signal: controller.signal,
          headers: {
            ...authHeaders(),
            accept: opts.accept,
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
            ...(opts.extraHeaders ?? {}),
            ...(paymentHeader !== undefined ? { "X-PAYMENT": paymentHeader } : {}),
          },
          ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        })
      } catch (err) {
        if (timedOut) throw new HaccApiError("The hacc request timed out.", 0, "TIMEOUT")
        if (opts.signal?.aborted) throw new HaccApiError("The hacc request was aborted.", 0, "ABORTED")
        throw new HaccApiError(
          err instanceof Error && err.message ? `Could not reach hacc: ${err.message}` : "Could not reach hacc.",
          0,
          "NETWORK_ERROR",
        )
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        if (opts.signal) opts.signal.removeEventListener("abort", onExternalAbort)
      }
    }

    let response = await executeOnce()
    if (response.status === 402) {
      const offer = await parseX402Offer(response, url, method)
      if (!options.onPaymentRequired) {
        throw paymentErrorFromOffer(offer)
      }
      const payment = await options.onPaymentRequired(offer)
      if (!payment || payment.trim().length === 0) {
        throw paymentErrorFromOffer(offer)
      }
      response = await executeOnce(payment.trim())
      if (response.status === 402) {
        const secondOffer = await parseX402Offer(response, url, method)
        throw paymentErrorFromOffer(secondOffer)
      }
    }
    return response
  }

  async function callJson(method: "GET" | "POST", path: string, body?: unknown): Promise<HaccRecord> {
    const response = await fetchWithX402(method, path, {
      accept: "application/json",
      body,
      timeoutMs: callMs,
    })
    const received: unknown = await response.json().catch(() => undefined)
    if (!response.ok) {
      const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
      const message =
        isRecord(received) && typeof received.error === "string"
          ? received.error
          : isRecord(received) && typeof received.message === "string"
            ? received.message
            : `hacc request failed (${response.status}).`
      throw new HaccApiError(message, response.status, code, received)
    }
    if (!isRecord(received)) {
      throw new HaccApiError("hacc returned an unreadable JSON response.", response.status, "BAD_RESPONSE", received)
    }
    return received
  }

  function streamQuery(opts: HaccSignalsStreamOptions, cursor: string | number | undefined): string {
    return buildSearch({
      chain: opts.chain,
      pattern: opts.pattern,
      group: opts.group,
      asset: opts.asset,
      min_score_1h: opts.min_score_1h,
      exclude_flags: opts.exclude_flags,
      event_kind: opts.event_kind,
      quality: opts.quality,
      after_id: cursor,
    })
  }

  async function* streamWs(opts: HaccSignalsStreamOptions): AsyncIterable<HaccSignalStreamEvent> {
    const factory =
      opts.webSocket ??
      options.webSocket ??
      ((url: string, headers: Record<string, string>) => {
        const WsCtor = globalThis.WebSocket as unknown as new (
          url: string,
          init?: { headers?: Record<string, string> },
        ) => HaccWebSocketLike
        if (typeof WsCtor !== "function") {
          throw new HaccApiError("WebSocket is not available in this runtime.", 0, "WEBSOCKET_UNAVAILABLE")
        }
        return new WsCtor(url, { headers })
      })

    const maxEvents = opts.maxEvents
    const maxReconnects = opts.reconnect ? (opts.maxReconnects ?? 3) : 0
    let emitted = 0
    let reconnects = 0
    let cursor: string | number | undefined = opts.after_id

    while (true) {
      if (opts.signal?.aborted) return
      if (maxEvents !== undefined && emitted >= maxEvents) return

      const path = opts.me ? "/v1/me/signals/stream" : "/v1/signals/stream"
      const wsUrl = `${wsRoot}${path}${streamQuery(opts, cursor)}`
      const ws = factory(wsUrl, authHeaders())

      const queue: Array<HaccSignalStreamEvent | { __done: true; error?: Error }> = []
      let wake: (() => void) | null = null
      const push = (item: HaccSignalStreamEvent | { __done: true; error?: Error }) => {
        queue.push(item)
        const fn = wake
        wake = null
        fn?.()
      }

      const onMessage = (rawEvent: unknown) => {
        const data = isRecord(rawEvent) && "data" in rawEvent ? rawEvent.data : rawEvent
        const text =
          typeof data === "string"
            ? data
            : data instanceof Uint8Array
              ? new TextDecoder().decode(data)
              : String(data ?? "")
        const parsed = parseSignalStreamPayload(undefined, text)
        if (parsed) push(parsed)
      }
      const onError = (err: unknown) => {
        const message =
          isRecord(err) && typeof err.message === "string" ? err.message : "Signal WebSocket connection error."
        push({ __done: true, error: new HaccApiError(message, 0, "WEBSOCKET_ERROR") })
      }
      const onClose = () => {
        push({ __done: true })
      }
      const onAbort = () => {
        ws.close(1000, "aborted")
        push({ __done: true })
      }

      ws.addEventListener("message", onMessage)
      ws.addEventListener("error", onError)
      ws.addEventListener("close", onClose)
      opts.signal?.addEventListener("abort", onAbort, { once: true })

      let streamErr: Error | undefined
      try {
        while (true) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
          const next = queue.shift()
          if (!next) continue
          if ("__done" in next) {
            streamErr = next.error
            break
          }
          const nextId = extractEventId(next)
          if (nextId !== undefined) cursor = nextId
          if (next.type === "gap") opts.onGap?.(next)
          yield next
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) {
            ws.close(1000, "max_events")
            return
          }
        }
      } finally {
        opts.signal?.removeEventListener("abort", onAbort)
        ws.removeEventListener?.("message", onMessage)
        ws.removeEventListener?.("error", onError)
        ws.removeEventListener?.("close", onClose)
        ws.close(1000, "done")
      }

      if (opts.signal?.aborted) return
      if (maxEvents !== undefined && emitted >= maxEvents) return
      if (reconnects < maxReconnects) {
        reconnects++
        continue
      }
      if (streamErr) throw streamErr
      return
    }
  }

  async function* streamSse(opts: HaccSignalsStreamOptions): AsyncIterable<HaccSignalStreamEvent> {
    const maxEvents = opts.maxEvents
    const maxReconnects = opts.reconnect ? (opts.maxReconnects ?? 3) : 0
    let emitted = 0
    let reconnects = 0
    let cursor: string | number | undefined = opts.after_id

    while (true) {
      if (opts.signal?.aborted) return
      if (maxEvents !== undefined && emitted >= maxEvents) return

      const path = opts.me ? "/v1/me/signals/stream" : "/v1/signals/events"
      const response = await fetchWithX402("GET", `${path}${streamQuery(opts, cursor)}`, {
        accept: "text/event-stream",
        extraHeaders: cursor !== undefined ? { "last-event-id": String(cursor) } : undefined,
        signal: opts.signal,
      })

      if (!response.ok) {
        const received: unknown = await response.json().catch(() => undefined)
        const code = isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
        const message =
          isRecord(received) && typeof received.error === "string"
            ? received.error
            : `Signal stream failed (${response.status}).`
        throw new HaccApiError(message, response.status, code, received)
      }

      if (!response.body) {
        throw new HaccApiError("Signal stream response had no body.", response.status, "BAD_RESPONSE")
      }

      for await (const ev of parseSseStream(response.body, opts.signal)) {
        const nextId = extractEventId(ev)
        if (nextId !== undefined) cursor = nextId
        if (ev.type === "gap") opts.onGap?.(ev)
        yield ev
        emitted++
        if (maxEvents !== undefined && emitted >= maxEvents) return
      }

      if (opts.signal?.aborted) return
      if (maxEvents !== undefined && emitted >= maxEvents) return
      if (reconnects < maxReconnects) {
        reconnects++
        continue
      }
      return
    }
  }

  return {
    signals: {
      list(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`,
          )
        }
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
        assertRangeNumber(params.limit, 1, HACC_SIGNALS_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/signals${buildSearch({
            chain: params.chain,
            pattern: params.pattern,
            group: params.group,
            asset: params.asset,
            min_score_1h: params.min_score_1h,
            after_id: params.after_id,
            since: params.since,
            until: params.until,
            after: params.after,
            order: params.order,
            group_by: params.group_by,
            rank_by: params.rank_by,
            quality: params.quality,
            limit: params.limit,
            offset: params.offset,
            min_mcap_usd: params.min_mcap_usd,
            max_mcap_usd: params.max_mcap_usd,
            min_age_minutes: params.min_age_minutes,
            max_age_minutes: params.max_age_minutes,
            age: params.age,
            venues: params.venues,
            exclude_venues: params.exclude_venues,
            with_scores: params.with_scores,
          })}`,
        )
      },

      catalog(params = {}) {
        if (params.pattern !== undefined && !isHaccCatalogPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_CATALOG_PATTERNS.join(", ")}.`,
          )
        }
        return callJson("GET", `/v1/signals/catalog${buildSearch({ pattern: params.pattern })}`)
      },

      stream(opts = {}) {
        if (opts.chain !== undefined) assertChain(opts.chain)
        if (opts.pattern !== undefined && !isHaccSignalPattern(opts.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`,
          )
        }
        assertRangeNumber(opts.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
        assertRangeNumber(opts.maxEvents, 1, Number.MAX_SAFE_INTEGER, "INVALID_MAX_EVENTS", "maxEvents", true)
        return opts.transport === "ws" ? streamWs(opts) : streamSse(opts)
      },
    },

    preflight: {
      get(chain, mint, opts = {}) {
        assertChain(chain)
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        assertPositiveNumber(opts.usd, "INVALID_USD", "usd")
        return callJson(
          "GET",
          `/v1/preflight/${encodeURIComponent(chain)}/${encodeURIComponent(cleanMint)}${buildSearch({
            usd: opts.usd,
            fresh: opts.fresh ? "true" : undefined,
          })}`,
        )
      },

      batch(items, opts = {}) {
        if (!Array.isArray(items) || items.length === 0) {
          throw new HaccValidationError("BATCH_EMPTY", "preflight batch requires at least 1 item.")
        }
        if (items.length > HACC_BATCH_MAX) {
          throw new HaccValidationError(
            "BATCH_LIMIT_EXCEEDED",
            `preflight batch supports at most ${HACC_BATCH_MAX} items per request (received ${items.length}).`,
          )
        }
        assertPositiveNumber(opts.usd, "INVALID_USD", "usd")
        const normalized = items.map((item, i) => {
          assertChain(item.chain, `items[${i}].chain`)
          const cleanMint = assertNonEmptyString(item.mint, "INVALID_MINT", `items[${i}].mint`)
          assertPositiveNumber(item.usd, "INVALID_USD", `items[${i}].usd`)
          return {
            chain: item.chain,
            mint: cleanMint,
            ...(item.usd !== undefined ? { usd: item.usd } : opts.usd !== undefined ? { usd: opts.usd } : {}),
          }
        })
        return callJson("POST", "/v1/preflight/batch", {
          items: normalized,
          ...(opts.fresh ? { fresh: true } : {}),
        })
      },
    },

    market: {
      prices(chain, addresses) {
        assertChain(chain)
        const list = assertBatchList(addresses, "addresses")
        return callJson("GET", `/v1/market/prices${buildSearch({ chain, addresses: list })}`)
      },

      tokensBatch(chain, addresses) {
        assertChain(chain)
        const list = assertBatchList(addresses, "addresses")
        return callJson("POST", "/v1/tokens/batch", { chain, addresses: list })
      },

      developerTrades(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        if (opts.chain !== undefined) assertChain(opts.chain)
        assertRangeNumber(opts.limit, 1, 200, "INVALID_LIMIT", "limit", true)
        return callJson(
          "GET",
          `/v1/tokens/${encodeURIComponent(cleanMint)}/developer-trades${buildSearch({
            chain: opts.chain,
            limit: opts.limit,
          })}`,
        )
      },

      riskReport(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        if (opts.chain !== undefined) assertChain(opts.chain)
        return callJson(
          "GET",
          `/v1/tokens/${encodeURIComponent(cleanMint)}/risk-report${buildSearch({
            chain: opts.chain,
            fresh: opts.fresh ? "true" : undefined,
          })}`,
        )
      },

      tradeFee(mint, opts = {}) {
        const cleanMint = assertNonEmptyString(mint, "INVALID_MINT", "mint")
        if (opts.chain !== undefined) assertChain(opts.chain)
        return callJson(
          "GET",
          `/v1/tokens/${encodeURIComponent(cleanMint)}/trade-fee${buildSearch({ chain: opts.chain })}`,
        )
      },

      clusters(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        assertRangeNumber(params.min_size, 1, 1_000, "INVALID_MIN_SIZE", "min_size", true)
        assertRangeNumber(params.limit, 1, 200, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/discovery/clusters${buildSearch({
            chain: params.chain,
            wallet: params.wallet,
            min_size: params.min_size,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },
    },

    wallet: {
      leaderboardPnl(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true)
        assertRangeNumber(params.window_days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "window_days", true)
        assertRangeNumber(params.min_trades, 1, 10_000, "INVALID_MIN_TRADES", "min_trades", true)
        assertRangeNumber(params.limit, 1, 500, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.offset, 0, Number.MAX_SAFE_INTEGER, "INVALID_OFFSET", "offset", true)
        return callJson(
          "GET",
          `/v1/strategy-lab/wallet-pnl${buildSearch({
            chain: params.chain,
            days: params.days,
            window_days: params.window_days,
            min_trades: params.min_trades,
            limit: params.limit,
            offset: params.offset,
          })}`,
        )
      },

      tokenPnl(address, wallets, opts = {}) {
        const cleanAddress = assertNonEmptyString(address, "INVALID_ADDRESS", "address")
        if (opts.chain !== undefined) assertChain(opts.chain)
        const list = assertBatchList(wallets, "wallets")
        return callJson(
          "GET",
          `/v1/market/token/${encodeURIComponent(cleanAddress)}/wallet-pnl${buildSearch({
            chain: opts.chain,
            wallets: list,
          })}`,
        )
      },
    },

    lab: {
      ledgerExport(params = {}) {
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`,
          )
        }
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true)
        assertRangeNumber(params.limit, 1, HACC_LEDGER_EXPORT_LIMIT_MAX, "INVALID_LIMIT", "limit", true)
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
        return callJson(
          "GET",
          `/v1/strategy-lab/ledger-export${buildSearch({
            days: params.days,
            limit: params.limit,
            after_at: params.after_at,
            after_key: params.after_key,
            chain: params.chain,
            source_kind: params.source_kind,
            pattern: params.pattern,
            min_score_1h: params.min_score_1h,
          })}`,
        )
      },

      async alphaExport(params = {}) {
        const format: HaccAlphaExportFormat = params.format ?? "ndjson"
        if (!isHaccAlphaExportFormat(format)) {
          throw new HaccValidationError(
            "INVALID_FORMAT",
            `format must be one of: ${HACC_ALPHA_EXPORT_FORMATS.join(", ")}.`,
          )
        }
        if (params.chain !== undefined) assertChain(params.chain)
        if (params.pattern !== undefined && !isHaccSignalPattern(params.pattern)) {
          throw new HaccValidationError(
            "INVALID_PATTERN",
            `pattern must be one of: ${HACC_SIGNAL_PATTERNS.join(", ")}.`,
          )
        }
        assertRangeNumber(params.days, 1, HACC_EXPORT_MAX_DAYS, "INVALID_DAYS", "days", true)
        assertRangeNumber(params.min_score_1h, 0, 1, "INVALID_SCORE", "min_score_1h")
        assertRangeNumber(params.limit, 1, 100_000, "INVALID_LIMIT", "limit", true)
        const response = await fetchWithX402(
          "GET",
          `/v1/strategy-lab/alpha-export${buildSearch({
            days: params.days,
            format,
            chain: params.chain,
            source_kind: params.source_kind,
            pattern: params.pattern,
            min_score_1h: params.min_score_1h,
            limit: params.limit,
          })}`,
          {
            accept:
              format === "parquet"
                ? "application/vnd.apache.parquet, application/octet-stream"
                : "application/x-ndjson, application/json",
            timeoutMs: callMs,
          },
        )
        if (!response.ok) {
          const received: unknown = await response.json().catch(() => undefined)
          const code =
            isRecord(received) && typeof received.code === "string" ? received.code : `HTTP_${response.status}`
          const message =
            isRecord(received) && typeof received.error === "string"
              ? received.error
              : `Alpha export failed (${response.status}).`
          throw new HaccApiError(message, response.status, code, received)
        }
        const contentType =
          response.headers.get("content-type") ??
          (format === "parquet" ? "application/octet-stream" : "application/x-ndjson")
        return {
          status: response.status,
          format,
          contentType,
          async bytes() {
            return new Uint8Array(await response.arrayBuffer())
          },
          async text() {
            return await response.text()
          },
          lines() {
            if (format !== "ndjson") {
              throw new HaccValidationError(
                "NOT_NDJSON",
                "alphaExport().lines() is only available when format is ndjson.",
              )
            }
            if (!response.body) {
              return (async function* empty() {
                const raw = await response.text()
                for (const line of raw.split(/\r?\n/)) {
                  const trimmed = line.trim()
                  if (!trimmed) continue
                  const parsed: unknown = JSON.parse(trimmed)
                  if (isRecord(parsed)) yield parsed
                }
              })()
            }
            return parseNdjsonStream(response.body)
          },
        }
      },

      async *alphaExportLines(params = {}) {
        const res = await this.alphaExport({ ...params, format: "ndjson" })
        for await (const row of res.lines()) {
          yield row
        }
      },
    },
  }
}
