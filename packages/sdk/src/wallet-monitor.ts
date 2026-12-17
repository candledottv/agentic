/**
 * Dependency-free Candle wallet monitoring read aggregator and single-writer client (Phase 3A).
 *
 * Wallet monitoring spans two distinct subscriptions with separate authoritative stores and
 * single-writer boundaries:
 *
 * 1. Watchlist and webhooks (Agent API `/api/v1/agent/tracked-wallets`, Railway Postgres):
 *    Owns labels, adds, removals, `/bulk` paste imports, and `/from-holdings`. Preserves Free,
 *    Privy sessions, and eligible `cndl_live_` / `cndl_test_` keys. Keyed reads require
 *    `account:read` or `launch:write`; keyed edits require `launch:write`. Uses the returned
 *    `max` (currently 200).
 *
 * 2. Follows and personal signals (Candle Data `/v1/me/follows`, `/v1/me/limits`,
 *    `/v1/me/signals/events`, `wallet-track-fsn1` Postgres):
 *    Owns `candle_follows`, admission, pauses (`capacity`, `budget`, `plan`, `plumbing`), and
 *    deletion. Requires Pro or Max with a production `cndl_live_` key. Uses `/v1/me/limits` for
 *    effective caps (25 Pro / 1,000 Max plus account overrides).
 *
 * Read-time aggregation joins both owners by chain and normalized wallet address (preserving
 * Solana base58 case and normalizing EVM/Hood addresses to lowercase) only when both credentials
 * are known to belong to one Candle account: the Agent account comes from the watchlist response's
 * `X-Candle-Account-Id` header (`/wallets/embedded` only on hosts that omit it), the Data account
 * from the follows rows or from reusing the Agent credential. Otherwise `join` is `unavailable`
 * with a reason, nothing is merged, and the follows read is reported under its own credential.
 * Writes NEVER mirror across lists or infer consent. When one owner is unavailable or plan-gated,
 * its state is marked explicitly (`unknown` or `plan_gated`, distinct from empty) while retaining
 * successful results from the available owner.
 *
 * Shared leaf module imported directly by SDK, CLI, and MCP by relative source path.
 */
import {
  CANDLE_DATA_DEFAULT_URL,
  type CandleDataAuthHeader,
  createHaccClient,
  HACC_CHAINS,
  HaccApiError,
  type HaccChain,
  type HaccClient,
  type HaccCreateFollowResponse,
  type HaccFollowHeat,
  type HaccFollowPausedReason,
  type HaccFollowRow,
  type HaccMeLimits,
  HaccValidationError,
} from "./hacc"
import { keyedRedirectGuard } from "./redirect-guard"

export const MONITORED_CHAINS = HACC_CHAINS
export type MonitoredChain = HaccChain

const INVALID_CHAIN_MESSAGE = `chain must be one of: ${MONITORED_CHAINS.join(", ")}.`

/** Documented default caps; runtime reads always prefer the owner-returned `max` / `/v1/me/limits`. */
export const WATCHLIST_DEFAULT_MAX = 200
export const FOLLOWS_PRO_DEFAULT_CAP = 25
export const FOLLOWS_MAX_DEFAULT_CAP = 1000
export const WATCHLIST_CALL_TIMEOUT_MS = 10_000

const ACCOUNT_ID_HEADER = "x-candle-account-id"

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/

export type NormalizedMonitoredAddress =
  | { ok: true; address: string }
  | { ok: false; reason: "empty" | "bad_solana_address" | "bad_evm_address" }

export function isMonitoredChain(value: unknown): value is MonitoredChain {
  return typeof value === "string" && (MONITORED_CHAINS as readonly string[]).includes(value)
}

/**
 * Normalizes a monitored wallet address by chain.
 * - Solana base58 preserves exact case (case is significant in base58).
 * - Hood/EVM lowercases 0x hex addresses (EIP-55 mixed case is checksum-only).
 */
export function normalizeMonitoredAddress(chain: MonitoredChain, raw: string): NormalizedMonitoredAddress {
  const trimmed = raw.trim()
  if (trimmed === "") return { ok: false, reason: "empty" }
  if (chain !== "solana") {
    if (!EVM_ADDRESS.test(trimmed)) return { ok: false, reason: "bad_evm_address" }
    return { ok: true, address: trimmed.toLowerCase() }
  }
  if (!BASE58_ADDRESS.test(trimmed)) return { ok: false, reason: "bad_solana_address" }
  return { ok: true, address: trimmed }
}

/** Normalizes a Candle account address for verified-account equality checks. */
export function normalizeAccountAddress(raw: string): string {
  const trimmed = raw.trim()
  return EVM_ADDRESS.test(trimmed) ? trimmed.toLowerCase() : trimmed
}

/** Canonical chain-qualified join key for wallet monitoring reads and deduplication. */
export function monitoredWalletKey(chain: MonitoredChain, normalizedAddress: string): string {
  return `${chain}:${normalizedAddress}`
}

/** One watchlist row returned by `GET /api/v1/agent/tracked-wallets`. */
export interface WatchlistEntry {
  id: string
  chain: MonitoredChain
  address: string
  label?: string
  createdAt: number
  /** Optional account stamp when supplied by an adapter; checked against verified account when present. */
  userAddress?: string
}

/** `GET /api/v1/agent/tracked-wallets` response. */
export interface WatchlistListResponse {
  success: true
  wallets: WatchlistEntry[]
  max: number
  /** Candle account the host resolved for this credential (`X-Candle-Account-Id`), when it sends one. */
  account?: string
}

/** `POST /api/v1/agent/tracked-wallets` input. */
export interface WatchlistAddInput {
  chain: MonitoredChain
  address: string
  label?: string
}

/** `POST /api/v1/agent/tracked-wallets` response. */
export interface WatchlistAddResponse {
  success: true
  id: string
  created: boolean
  address: string
}

/** `POST /api/v1/agent/tracked-wallets/bulk` input. */
export interface WatchlistBulkImportInput {
  chain: MonitoredChain
  text: string
  label?: string
}

/** One rejected line from `POST /api/v1/agent/tracked-wallets/bulk`. */
export interface WatchlistBulkRejectedRow {
  line: number
  raw: string
  reason: string
}

/** `POST /api/v1/agent/tracked-wallets/bulk` response. */
export interface WatchlistBulkImportResponse {
  success: true
  added: number
  alreadyWatched: number
  skipped: number
  found: number
  duplicates: number
  truncated: boolean
  rejected: WatchlistBulkRejectedRow[]
  max: number
}

/** `POST /api/v1/agent/tracked-wallets/from-holdings` input. */
export interface WatchlistFromHoldingsInput {
  mints: readonly string[]
}

/** `POST /api/v1/agent/tracked-wallets/from-holdings` response. */
export interface WatchlistFromHoldingsResponse {
  success: true
  added: number
  alreadyWatched: number
  skipped: number
  resolved: number
  max: number
}

/** Structured error thrown by the Agent watchlist HTTP client. */
export class WatchlistApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly body?: unknown,
    readonly route?: string,
  ) {
    super(message)
    this.name = "WatchlistApiError"
  }
}

/** Auth configuration for the Agent watchlist endpoints (API key or Privy session bearer token). */
export type WatchlistAuth = { kind: "apiKey"; apiKey: string } | { kind: "bearer"; token: string }

export interface WatchlistClientOptions {
  apiUrl: string
  auth: WatchlistAuth
  fetch?: typeof fetch
  timeoutMs?: number
}

export interface WatchlistClient {
  whoami(): Promise<{ account: string; username: string | null }>
  list(): Promise<WatchlistListResponse>
  add(input: WatchlistAddInput): Promise<WatchlistAddResponse>
  importBulk(input: WatchlistBulkImportInput): Promise<WatchlistBulkImportResponse>
  addFromHoldings(input: WatchlistFromHoldingsInput): Promise<WatchlistFromHoldingsResponse>
  remove(id: string): Promise<{ success: true }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Parses `GET /api/v1/agent/tracked-wallets` rows defensively, skipping malformed items and
 * preserving chain-aware address normalization (Solana exact case, Hood lowercase).
 * Shared by the wallet monitor aggregator and CLI core signal filtering.
 */
export function parseWatchlistRows(body: unknown): WatchlistEntry[] | undefined {
  if (!isRecord(body) || !Array.isArray(body.wallets)) return undefined
  const out: WatchlistEntry[] = []
  for (const raw of body.wallets) {
    if (!isRecord(raw)) continue
    if (!isMonitoredChain(raw.chain)) continue
    if (typeof raw.address !== "string") continue
    const normalized = normalizeMonitoredAddress(raw.chain, raw.address)
    if (!normalized.ok) continue
    const id = typeof raw.id === "string" && raw.id.length > 0 ? raw.id : `${raw.chain}:${normalized.address}`
    const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
    out.push({
      id,
      chain: raw.chain,
      address: normalized.address,
      ...(typeof raw.label === "string" && raw.label.trim().length > 0 ? { label: raw.label.trim() } : {}),
      createdAt,
      ...(typeof raw.userAddress === "string" && raw.userAddress.trim().length > 0
        ? { userAddress: raw.userAddress.trim() }
        : {}),
    })
  }
  return out
}

function extractAgentError(body: unknown, status: number, route: string): { code: string; message: string } {
  if (isRecord(body)) {
    const err = isRecord(body.error) ? body.error : undefined
    const code =
      (err && typeof err.code === "string" && err.code) ||
      (typeof body.code === "string" && body.code) ||
      `HTTP_${status}`
    const message =
      (err && typeof err.message === "string" && err.message) ||
      (typeof body.error === "string" && body.error) ||
      (typeof body.message === "string" && body.message) ||
      `Candle Agent ${route} failed (${status}).`
    return { code, message }
  }
  return { code: `HTTP_${status}`, message: `Candle Agent ${route} failed (${status}).` }
}

/** Creates a single-writer HTTP client for Agent `/api/v1/agent/tracked-wallets`. */
export function createWatchlistClient(options: WatchlistClientOptions): WatchlistClient {
  const root = options.apiUrl.replace(/\/+$/, "")
  const guardedFetch = keyedRedirectGuard(options.fetch ?? globalThis.fetch)
  const timeoutMs = options.timeoutMs ?? WATCHLIST_CALL_TIMEOUT_MS
  const authHeader: Record<string, string> =
    options.auth.kind === "apiKey"
      ? { "x-api-key": options.auth.apiKey }
      : { authorization: `Bearer ${options.auth.token}` }

  async function requestJson<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
    return (await request(method, path, body)).received as T
  }

  async function request(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<{ received: Record<string, unknown>; account: string | null }> {
    const route = `${method} ${path}`
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    try {
      const response = await guardedFetch(`${root}${path}`, {
        method,
        signal: controller.signal,
        headers: {
          ...authHeader,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      const received: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const { code, message } = extractAgentError(received, response.status, route)
        throw new WatchlistApiError(message, response.status, code, received, route)
      }
      if (!isRecord(received)) {
        throw new WatchlistApiError(
          `Candle Agent ${route} returned an unreadable JSON response.`,
          response.status,
          "BAD_RESPONSE",
          received,
          route,
        )
      }
      const account = response.headers?.get?.(ACCOUNT_ID_HEADER)?.trim()
      return { received, account: account ? account : null }
    } catch (err) {
      if (err instanceof WatchlistApiError) throw err
      if (err instanceof Error && err.name === "CrossOriginRedirectError") throw err
      throw new WatchlistApiError(
        timedOut ? `Candle Agent ${route} timed out.` : `Could not reach Candle Agent for ${route}.`,
        0,
        timedOut ? "TIMEOUT" : "NETWORK_ERROR",
        undefined,
        route,
      )
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async whoami() {
      const body = await requestJson<Record<string, unknown>>("GET", "/api/v1/agent/wallets/embedded")
      if (typeof body.account !== "string" || body.account.trim().length === 0) {
        throw new WatchlistApiError(
          "Candle Agent GET /api/v1/agent/wallets/embedded returned no account.",
          200,
          "BAD_RESPONSE",
          body,
          "GET /api/v1/agent/wallets/embedded",
        )
      }
      return {
        account: body.account.trim(),
        username: typeof body.username === "string" && body.username.trim().length > 0 ? body.username.trim() : null,
      }
    },

    async list() {
      const { received: body, account } = await request("GET", "/api/v1/agent/tracked-wallets")
      const wallets = parseWatchlistRows(body)
      if (wallets === undefined) {
        throw new WatchlistApiError(
          "Candle Agent GET /api/v1/agent/tracked-wallets returned an invalid wallets payload.",
          200,
          "BAD_RESPONSE",
          body,
          "GET /api/v1/agent/tracked-wallets",
        )
      }
      const max =
        typeof body.max === "number" && Number.isFinite(body.max) && body.max >= 0 ? body.max : WATCHLIST_DEFAULT_MAX
      return { success: true, wallets, max, ...(account ? { account } : {}) }
    },

    async add(input) {
      if (!isMonitoredChain(input.chain)) {
        throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED")
      }
      const normalized = normalizeMonitoredAddress(input.chain, input.address)
      if (!normalized.ok) {
        const message =
          normalized.reason === "empty"
            ? "address is required"
            : normalized.reason === "bad_evm_address"
              ? "Not an EVM wallet address (expected 0x followed by 40 hex characters)"
              : "Not a Solana wallet address (expected 32-44 base58 characters)"
        throw new WatchlistApiError(message, 400, "VALIDATION_FAILED")
      }
      const label = input.label?.trim()
      return requestJson<WatchlistAddResponse>("POST", "/api/v1/agent/tracked-wallets", {
        chain: input.chain,
        address: normalized.address,
        ...(label ? { label } : {}),
      })
    },

    async importBulk(input) {
      if (!isMonitoredChain(input.chain)) {
        throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED")
      }
      const label = input.label?.trim()
      return requestJson<WatchlistBulkImportResponse>("POST", "/api/v1/agent/tracked-wallets/bulk", {
        chain: input.chain,
        text: input.text,
        ...(label ? { label } : {}),
      })
    },

    async addFromHoldings(input) {
      return requestJson<WatchlistFromHoldingsResponse>("POST", "/api/v1/agent/tracked-wallets/from-holdings", {
        mints: [...input.mints],
      })
    },

    async remove(id) {
      const trimmed = id.trim()
      if (!trimmed) {
        throw new WatchlistApiError("Tracked wallet id is required.", 400, "VALIDATION_FAILED")
      }
      return requestJson<{ success: true }>("DELETE", `/api/v1/agent/tracked-wallets/${encodeURIComponent(trimmed)}`)
    },
  }
}

// ── Read-time aggregation types and pure join ─────────────────────────────────────────────────

export type WatchlistFailureReason =
  | "unavailable"
  | "unauthorized"
  | "scope_missing"
  | "account_mismatch"
  | "account_unverified"
export type FollowsGateReason = "plan_required" | "test_key_unsupported" | "production_key_required"
export type FollowsFailureReason = "unavailable" | "unauthorized" | "account_mismatch" | "account_unverified"

export type WatchlistOwnerStatus =
  | {
      status: "available"
      used: number
      max: number
    }
  | {
      status: "unknown"
      reason: WatchlistFailureReason
      error: string
      statusCode?: number
      used: null
      max: null
    }

export type FollowsOwnerStatus =
  | {
      status: "available"
      plan: string | null
      used: number
      cap: number | null
      liveCount: number
      pausedCount: number
      limitsStatus: "available" | "unknown"
      limits?: HaccMeLimits
    }
  | {
      status: "plan_gated"
      plan: string | null
      reason: FollowsGateReason
      error: string
      used: number | null
      cap: number | null
      liveCount: null
      pausedCount: null
      limitsStatus: "available" | "unknown"
      limits?: HaccMeLimits
    }
  | {
      status: "unknown"
      plan: string | null
      reason: FollowsFailureReason
      error: string
      statusCode?: number
      used: null
      cap: number | null
      liveCount: null
      pausedCount: null
      limitsStatus: "available" | "unknown"
      limits?: HaccMeLimits
    }

export type WatchlistSubscriptionState =
  | { state: "subscribed"; id: string; label: string | null; createdAt: number }
  | { state: "not_subscribed" }
  | { state: "unknown"; reason: WatchlistFailureReason }

export type FollowsSubscriptionState =
  | {
      state: "subscribed"
      id: number
      walletId: number
      heat: HaccFollowHeat
      pausedReason: HaccFollowPausedReason | null
      pausedAt: string | null
      createdAt: string
    }
  | { state: "not_subscribed" }
  | { state: "plan_gated"; reason: FollowsGateReason }
  | { state: "unknown"; reason: FollowsFailureReason }

export interface MonitoredWalletEntry {
  chain: MonitoredChain
  /** Normalized wallet address: Solana exact base58 case, Hood/EVM lowercase. */
  address: string
  /** Canonical `${chain}:${address}` join key. */
  key: string
  /** Watchlist label when subscribed on Agent watchlist, else null. */
  label: string | null
  watchlist: WatchlistSubscriptionState
  follows: FollowsSubscriptionState
}

export type WalletMonitoringJoinFailure =
  | "agent_account_unknown"
  | "data_account_unknown"
  | "account_mismatch"
  | "watchlist_unavailable"
  | "follows_unavailable"

/** A Candle Data read that could not be attributed to the snapshot account, reported under its own credential. */
export interface UnjoinedFollowsRead {
  /** Candle account the follows rows name, or null when no row named one. */
  account: string | null
  owner: FollowsOwnerStatus
  wallets: MonitoredWalletEntry[]
}

export type WalletMonitoringJoin =
  | { status: "joined"; account: string }
  | {
      status: "unavailable"
      reason: WalletMonitoringJoinFailure
      error: string
      follows?: UnjoinedFollowsRead
    }

export interface WalletMonitoringSnapshot {
  /** Agent account (watchlist header, trusted session, or whoami), or the follows' account when the watchlist failed. */
  account: string | null
  /** True when the account identity was verified through Agent identity or explicit session context. */
  accountVerified: boolean
  owners: {
    watchlist: WatchlistOwnerStatus
    follows: FollowsOwnerStatus
  }
  /** Every row here belongs to `account`; rows from both owners are merged only when `join` is `joined`. */
  wallets: MonitoredWalletEntry[]
  join: WalletMonitoringJoin
}

export type WatchlistReadInput =
  | { ok: true; wallets: readonly WatchlistEntry[]; max: number; account?: string | null }
  | { ok: false; reason: WatchlistFailureReason; error: string; statusCode?: number }

export type FollowsReadInput =
  | { ok: true; follows: readonly HaccFollowRow[]; limits?: HaccMeLimits | null }
  | {
      ok: false
      gated: true
      reason: FollowsGateReason
      error: string
      limits?: HaccMeLimits | null
    }
  | {
      ok: false
      gated?: false
      reason: FollowsFailureReason
      error: string
      statusCode?: number
      limits?: HaccMeLimits | null
    }

export interface AggregateWalletMonitoringInput {
  /** Agent account from a trusted session or the whoami fallback. */
  verifiedAccount?: string | null
  watchlist: WatchlistReadInput
  follows: FollowsReadInput
  /** True when the Data read reused the Agent credential, so the Data account is the Agent account. */
  sharedCredential?: boolean
}

function accountOrNull(raw: string | null | undefined): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? normalizeAccountAddress(raw) : null
}

function followsOwnerStatus(outcome: FollowsReadInput): FollowsOwnerStatus {
  const limits = outcome.limits ?? undefined
  const limitsStatus: "available" | "unknown" = limits ? "available" : "unknown"
  if (outcome.ok) {
    const liveCount = outcome.follows.filter((row) => row.heat === "live").length
    return {
      status: "available",
      plan: limits?.plan ?? null,
      used: outcome.follows.length,
      cap: limits?.follows.cap ?? null,
      liveCount,
      pausedCount: outcome.follows.length - liveCount,
      limitsStatus,
      ...(limits ? { limits } : {}),
    }
  }
  if (outcome.gated) {
    return {
      status: "plan_gated",
      plan: limits?.plan ?? null,
      reason: outcome.reason,
      error: outcome.error,
      used: limits?.follows.used ?? null,
      cap: limits?.follows.cap ?? null,
      liveCount: null,
      pausedCount: null,
      limitsStatus,
      ...(limits ? { limits } : {}),
    }
  }
  return {
    status: "unknown",
    plan: limits?.plan ?? null,
    reason: outcome.reason,
    error: outcome.error,
    ...(outcome.statusCode !== undefined ? { statusCode: outcome.statusCode } : {}),
    used: null,
    cap: limits?.follows.cap ?? null,
    liveCount: null,
    pausedCount: null,
    limitsStatus,
    ...(limits ? { limits } : {}),
  }
}

function unattributedFollows(reason: FollowsFailureReason, error: string, statusCode?: number): FollowsOwnerStatus {
  return {
    status: "unknown",
    plan: null,
    reason,
    error,
    ...(statusCode !== undefined ? { statusCode } : {}),
    used: null,
    cap: null,
    liveCount: null,
    pausedCount: null,
    limitsStatus: "unknown",
  }
}

function followsStateFor(owner: FollowsOwnerStatus): FollowsSubscriptionState {
  if (owner.status === "available") return { state: "not_subscribed" }
  if (owner.status === "plan_gated") return { state: "plan_gated", reason: owner.reason }
  return { state: "unknown", reason: owner.reason }
}

function watchlistStateFor(owner: WatchlistOwnerStatus): WatchlistSubscriptionState {
  return owner.status === "available" ? { state: "not_subscribed" } : { state: "unknown", reason: owner.reason }
}

function followsEntry(row: HaccFollowRow, watchlist: WatchlistSubscriptionState): MonitoredWalletEntry | null {
  if (!isMonitoredChain(row.chain)) return null
  const normalized = normalizeMonitoredAddress(row.chain, row.address)
  if (!normalized.ok) return null
  return {
    chain: row.chain,
    address: normalized.address,
    key: monitoredWalletKey(row.chain, normalized.address),
    label: null,
    watchlist,
    follows: {
      state: "subscribed",
      id: row.id,
      walletId: row.wallet_id,
      heat: row.heat,
      pausedReason: row.paused_reason ?? null,
      pausedAt: row.paused_at ?? null,
      createdAt: row.created_at,
    },
  }
}

function sortWallets(wallets: MonitoredWalletEntry[]): MonitoredWalletEntry[] {
  return wallets.sort((a, b) => a.chain.localeCompare(b.chain) || a.address.localeCompare(b.address))
}

/** Applies a wallet filter (for example one chain) to a join's separately reported follows. */
export function filterJoinWallets(
  join: WalletMonitoringJoin,
  keep: (wallet: MonitoredWalletEntry) => boolean,
): WalletMonitoringJoin {
  return join.status === "unavailable" && join.follows
    ? { ...join, follows: { ...join.follows, wallets: join.follows.wallets.filter(keep) } }
    : join
}

const JOIN_IDENTITY_ERRORS = {
  agent_account_unknown:
    "Candle Agent did not confirm the watchlist's Candle account; follows are reported separately, not merged.",
  data_account_unknown:
    "Candle Data did not confirm the follows' Candle account; follows are reported separately, not merged.",
  account_mismatch:
    "Candle Agent and Candle Data credentials belong to different Candle accounts; refused cross-account merge.",
} as const

/**
 * Pure read-time join across Agent watchlist rows and Candle Data follows rows.
 *
 * Enforces:
 * - Attribution: `wallets` only holds rows verified for `account`; the two owners are merged only
 *   when the Agent account and the Data account are both known and equal (`join.status: "joined"`).
 *   Otherwise a successful follows read is reported under its own credential in `join.follows`.
 * - Chain-aware address normalization (Solana base58 case preserved; Hood/EVM lowercased).
 * - Explicit `unknown` / `plan_gated` states when either owner is unavailable or tier-gated.
 */
export function aggregateWalletMonitoring(input: AggregateWalletMonitoringInput): WalletMonitoringSnapshot {
  const trusted = accountOrNull(input.verifiedAccount)
  const served = input.watchlist.ok ? accountOrNull(input.watchlist.account) : null
  const agentAccount = trusted ?? served

  let watchlistOutcome = input.watchlist
  if (
    watchlistOutcome.ok &&
    agentAccount !== null &&
    ((served !== null && served !== agentAccount) ||
      watchlistOutcome.wallets.some(
        (row) => row.userAddress !== undefined && normalizeAccountAddress(row.userAddress) !== agentAccount,
      ))
  ) {
    watchlistOutcome = {
      ok: false,
      reason: "account_mismatch",
      error: "Agent watchlist rows did not match the verified Candle account; refused cross-account merge.",
    }
  }

  let followsOutcome = input.follows
  let rowAccount: string | null = null
  if (followsOutcome.ok) {
    const accounts = new Set<string>()
    for (const row of followsOutcome.follows) {
      const account = accountOrNull(row.user_address)
      if (account !== null) accounts.add(account)
    }
    if (accounts.size > 1) {
      followsOutcome = {
        ok: false,
        reason: "account_mismatch",
        error: "Candle Data follows returned rows for multiple Candle accounts; refused cross-account merge.",
        limits: followsOutcome.limits,
      }
    } else {
      rowAccount = [...accounts][0] ?? null
    }
  }

  const gate = !followsOutcome.ok && followsOutcome.gated ? followsOutcome.reason : null
  const followsAnswered = followsOutcome.ok || gate === "plan_required"
  const followsRemote = gate === null || gate === "plan_required"
  const anchoredOnAgent = input.watchlist.ok || agentAccount !== null
  const dataAccount = rowAccount ?? (input.sharedCredential ? agentAccount : null)
  const attributed = !anchoredOnAgent || !followsRemote || (agentAccount !== null && dataAccount === agentAccount)
  const identityFailure =
    agentAccount === null ? "agent_account_unknown" : dataAccount === null ? "data_account_unknown" : "account_mismatch"
  const unattributedReason = identityFailure === "account_mismatch" ? "account_mismatch" : "account_unverified"

  const followsStatus = followsOwnerStatus(followsOutcome)
  const anchorFollows: FollowsOwnerStatus = attributed
    ? followsStatus
    : followsOutcome.ok || followsOutcome.gated
      ? unattributedFollows(
          unattributedReason,
          "Candle Data follows are reported separately in join.follows, not merged.",
        )
      : unattributedFollows(followsOutcome.reason, followsOutcome.error, followsOutcome.statusCode)

  const watchlistStatus: WatchlistOwnerStatus = watchlistOutcome.ok
    ? { status: "available", used: watchlistOutcome.wallets.length, max: watchlistOutcome.max }
    : {
        status: "unknown",
        reason: watchlistOutcome.reason,
        error: watchlistOutcome.error,
        ...(watchlistOutcome.statusCode !== undefined ? { statusCode: watchlistOutcome.statusCode } : {}),
        used: null,
        max: null,
      }

  const byKey = new Map<string, MonitoredWalletEntry>()
  if (watchlistOutcome.ok) {
    const follows = followsStateFor(anchorFollows)
    for (const row of watchlistOutcome.wallets) {
      const normalized = normalizeMonitoredAddress(row.chain, row.address)
      if (!normalized.ok) continue
      const key = monitoredWalletKey(row.chain, normalized.address)
      const label = row.label?.trim() ? row.label.trim() : null
      byKey.set(key, {
        chain: row.chain,
        address: normalized.address,
        key,
        label,
        watchlist: { state: "subscribed", id: row.id, label, createdAt: row.createdAt },
        follows,
      })
    }
  }
  if (attributed && followsOutcome.ok) {
    const watchlist = watchlistStateFor(watchlistStatus)
    for (const row of followsOutcome.follows) {
      const entry = followsEntry(row, watchlist)
      if (!entry) continue
      const existing = byKey.get(entry.key)
      if (existing) existing.follows = entry.follows
      else byKey.set(entry.key, entry)
    }
  }

  const unjoined: UnjoinedFollowsRead | undefined =
    attributed || !(followsAnswered || followsOutcome.limits)
      ? undefined
      : {
          account: rowAccount,
          owner: followsStatus,
          wallets: followsOutcome.ok
            ? sortWallets(
                followsOutcome.follows.flatMap(
                  (row) => followsEntry(row, { state: "unknown", reason: unattributedReason }) ?? [],
                ),
              )
            : [],
        }

  let join: WalletMonitoringJoin
  if (watchlistOutcome.ok && followsAnswered && attributed && agentAccount !== null) {
    join = { status: "joined", account: agentAccount }
  } else {
    const failure: { reason: WalletMonitoringJoinFailure; error: string } =
      !attributed && followsAnswered
        ? { reason: identityFailure, error: JOIN_IDENTITY_ERRORS[identityFailure] }
        : !watchlistOutcome.ok
          ? {
              reason: watchlistOutcome.reason === "account_mismatch" ? "account_mismatch" : "watchlist_unavailable",
              error: watchlistOutcome.error,
            }
          : !followsOutcome.ok
            ? {
                reason:
                  !followsOutcome.gated && followsOutcome.reason === "account_mismatch"
                    ? "account_mismatch"
                    : "follows_unavailable",
                error: followsOutcome.error,
              }
            : { reason: identityFailure, error: JOIN_IDENTITY_ERRORS[identityFailure] }
    join = { status: "unavailable", ...failure, ...(unjoined ? { follows: unjoined } : {}) }
  }

  return {
    account: anchoredOnAgent ? agentAccount : rowAccount,
    accountVerified: agentAccount !== null,
    owners: { watchlist: watchlistStatus, follows: anchorFollows },
    wallets: sortWallets([...byKey.values()]),
    join,
  }
}

// ── Reconcile-before-retry and coordinated client ─────────────────────────────────────────────

export type ReconciledWatchlistAddResult =
  | { reconciled: true; alreadyInDesiredState: true; entry: WatchlistEntry }
  | { reconciled: true; alreadyInDesiredState: false; response: WatchlistAddResponse }

export type ReconciledWatchlistRemoveResult =
  | { reconciled: true; alreadyInDesiredState: true; id: string | null }
  | { reconciled: true; alreadyInDesiredState: false; id: string }

export type ReconciledFollowAddResult =
  | { reconciled: true; alreadyInDesiredState: true; follow: HaccFollowRow }
  | { reconciled: true; alreadyInDesiredState: false; response: HaccCreateFollowResponse }

export type ReconciledFollowRemoveResult =
  | { reconciled: true; alreadyInDesiredState: true; id: number | null }
  | { reconciled: true; alreadyInDesiredState: false; id: number }

export interface WalletMonitorClientOptions {
  /** Candle Agent API base URL (e.g. `https://api.alpha.candle.tv`). */
  apiUrl: string
  /** Candle Data API base URL (HTTPS only; defaults to `CANDLE_DATA_DEFAULT_URL`). */
  dataApiUrl?: string
  /** Agent API key (`cndl_live_...` or `cndl_test_...`). Ignored if `agentAuth` is explicitly provided. */
  apiKey?: string
  /** Explicit Agent auth (API key or Privy session bearer token). */
  agentAuth?: WatchlistAuth
  /** Explicit Data API key override (defaults to `apiKey` when `cndl_live_`). Never falls back across accounts. */
  dataApiKey?: string
  /** Data auth header mode. Defaults to `"x-api-key"`. */
  dataAuthHeader?: CandleDataAuthHeader
  /** Verified Candle account supplied by a trusted session/BFF caller (skips `/wallets/embedded` lookup). */
  verifiedAccount?: string
  /** Injectable fetch for Agent API calls. */
  fetch?: typeof fetch
  /** Optional separate fetch for Candle Data calls (defaults to `fetch`). */
  dataFetch?: typeof fetch
  /** Request timeout in ms. */
  timeoutMs?: number
}

export interface WalletMonitorClient {
  /** Read-time aggregated view across Agent watchlist and Candle Data follows + limits. */
  read(): Promise<WalletMonitoringSnapshot>
  /** Read-time view filtered to one chain + wallet address (preserving Solana case, normalizing Hood). */
  getWallet(
    chain: MonitoredChain,
    address: string,
  ): Promise<{
    account: string | null
    accountVerified: boolean
    owners: WalletMonitoringSnapshot["owners"]
    wallet: MonitoredWalletEntry
    join: WalletMonitoringJoin
  }>
  /** Single-writer operations owned exclusively by Agent `/api/v1/agent/tracked-wallets`. */
  watchlist: {
    list(): Promise<WatchlistListResponse>
    add(input: WatchlistAddInput): Promise<WatchlistAddResponse>
    importBulk(input: WatchlistBulkImportInput): Promise<WatchlistBulkImportResponse>
    addFromHoldings(input: WatchlistFromHoldingsInput): Promise<WatchlistFromHoldingsResponse>
    remove(id: string): Promise<{ success: true }>
    /** Reconciles with Agent watchlist before issuing a retry write; coalesces concurrent calls per wallet. */
    reconcileAdd(input: WatchlistAddInput): Promise<ReconciledWatchlistAddResult>
    /** Reconciles with Agent watchlist before issuing a retry delete; coalesces concurrent calls per wallet/id. */
    reconcileRemove(
      target: { id: string } | { chain: MonitoredChain; address: string },
    ): Promise<ReconciledWatchlistRemoveResult>
  }
  /** Single-writer operations owned exclusively by Candle Data `/v1/me/follows` and `/v1/me/limits`. */
  follows: {
    limits(): Promise<HaccMeLimits>
    list(): Promise<HaccFollowRow[]>
    add(input: { chain: HaccChain; address: string }): Promise<HaccCreateFollowResponse>
    remove(id: number): Promise<void>
    /** Reconciles with Data follows before issuing a retry write; coalesces concurrent calls per wallet. */
    reconcileAdd(input: { chain: HaccChain; address: string }): Promise<ReconciledFollowAddResult>
    /** Reconciles with Data follows before issuing a retry delete; coalesces concurrent calls per wallet/id. */
    reconcileRemove(
      target: { id: number } | { chain: HaccChain; address: string },
    ): Promise<ReconciledFollowRemoveResult>
  }
}

function classifyWatchlistFailure(err: unknown): {
  reason: WatchlistFailureReason
  error: string
  statusCode?: number
} {
  if (err instanceof WatchlistApiError) {
    if (err.code === "SCOPE_MISSING") {
      return { reason: "scope_missing", error: err.message, statusCode: err.status }
    }
    if (err.status === 401 || err.status === 403) {
      return { reason: "unauthorized", error: err.message, statusCode: err.status }
    }
    return { reason: "unavailable", error: err.message, ...(err.status > 0 ? { statusCode: err.status } : {}) }
  }
  return { reason: "unavailable", error: err instanceof Error ? err.message : "Agent watchlist is unavailable." }
}

function classifyFollowsFailure(err: unknown, limits?: HaccMeLimits | null): Exclude<FollowsReadInput, { ok: true }> {
  if (err instanceof HaccValidationError) {
    if (err.code === "TEST_KEY_UNSUPPORTED") {
      return { ok: false, gated: true, reason: "test_key_unsupported", error: err.message, limits }
    }
    if (err.code === "PRODUCTION_KEY_REQUIRED") {
      return { ok: false, gated: true, reason: "production_key_required", error: err.message, limits }
    }
  }
  if (err instanceof HaccApiError) {
    if (err.status === 403) {
      return { ok: false, gated: true, reason: "plan_required", error: err.message, limits }
    }
    if (err.status === 401) {
      return { ok: false, reason: "unauthorized", error: err.message, statusCode: 401, limits }
    }
    return {
      ok: false,
      reason: "unavailable",
      error: err.message,
      ...(err.status > 0 ? { statusCode: err.status } : {}),
      limits,
    }
  }
  return {
    ok: false,
    reason: "unavailable",
    error: err instanceof Error ? err.message : "Candle Data follows is unavailable.",
    limits,
  }
}

/**
 * Creates a wallet monitoring client that aggregates reads from both Agent watchlist and Candle
 * Data follows while keeping every write strictly single-writer (never mirroring writes or
 * sending `X-Hacc-Pay: x402`).
 */
export function createWalletMonitorClient(options: WalletMonitorClientOptions): WalletMonitorClient {
  const trimmedKey = options.apiKey?.trim() ?? ""
  const agentAuth: WatchlistAuth | null =
    options.agentAuth ?? (trimmedKey.length > 0 ? { kind: "apiKey", apiKey: trimmedKey } : null)
  const effectiveDataKey = (options.dataApiKey ?? trimmedKey).trim()

  const watchlistClient: WatchlistClient | null = agentAuth
    ? createWatchlistClient({
        apiUrl: options.apiUrl,
        auth: agentAuth,
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
      })
    : null

  const guardedDataFetch = keyedRedirectGuard(options.dataFetch ?? options.fetch ?? globalThis.fetch)
  // Never pass `pay: "x402"`: wallet monitoring reads/writes must never trigger unintended billing.
  const dataClient: HaccClient | null = effectiveDataKey.startsWith("cndl_live_")
    ? createHaccClient({
        apiKey: effectiveDataKey,
        apiUrl: options.dataApiUrl ?? CANDLE_DATA_DEFAULT_URL,
        authHeader: options.dataAuthHeader ?? "x-api-key",
        fetch: guardedDataFetch,
        ...(options.timeoutMs !== undefined ? { callTimeoutMs: options.timeoutMs } : {}),
      })
    : null

  function requireWatchlistClient(): WatchlistClient {
    if (!watchlistClient) {
      throw new WatchlistApiError(
        "Watchlist operations require a Candle API key or Privy session.",
        401,
        "AUTH_REQUIRED",
      )
    }
    return watchlistClient
  }

  function requireDataClient(): HaccClient {
    if (!effectiveDataKey) {
      throw new HaccValidationError(
        "PRODUCTION_KEY_REQUIRED",
        "Candle Data follows require a production API key (cndl_live_).",
      )
    }
    if (effectiveDataKey.startsWith("cndl_test_")) {
      throw new HaccValidationError(
        "TEST_KEY_UNSUPPORTED",
        "Candle Data follows do not accept test keys (cndl_test_). Use a production Candle API key (cndl_live_).",
      )
    }
    if (!dataClient) {
      throw new HaccValidationError(
        "PRODUCTION_KEY_REQUIRED",
        "Candle Data follows require a production API key (cndl_live_).",
      )
    }
    return dataClient
  }

  // Coalesce concurrent reconcile retries per (owner, op, key) so concurrent callers cannot race into double writes.
  const inFlight = new Map<string, Promise<unknown>>()
  function coalesce<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = inFlight.get(key)
    if (existing) return existing as Promise<T>
    const promise = fn().finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key)
    })
    inFlight.set(key, promise)
    return promise
  }

  const trustedAccount = options.verifiedAccount?.trim() ? normalizeAccountAddress(options.verifiedAccount) : null
  const sharedCredential = agentAuth?.kind === "apiKey" && dataClient !== null && agentAuth.apiKey === effectiveDataKey

  async function readAgentOwner(): Promise<{ watchlist: WatchlistReadInput; verifiedAccount: string | null }> {
    const watchlist = await readWatchlistOwner()
    if (trustedAccount !== null || !watchlist.ok || watchlist.account || agentAuth?.kind !== "apiKey") {
      return { watchlist, verifiedAccount: trustedAccount }
    }
    try {
      return { watchlist, verifiedAccount: normalizeAccountAddress((await requireWatchlistClient().whoami()).account) }
    } catch {
      return { watchlist, verifiedAccount: null }
    }
  }

  async function readWatchlistOwner(): Promise<WatchlistReadInput> {
    if (!watchlistClient) {
      return {
        ok: false,
        reason: "unauthorized",
        error: "Watchlist reads require a Candle API key (account:read or launch:write) or Privy session.",
        statusCode: 401,
      }
    }
    try {
      const res = await watchlistClient.list()
      return { ok: true, wallets: res.wallets, max: res.max, account: res.account ?? null }
    } catch (err) {
      return { ok: false, ...classifyWatchlistFailure(err) }
    }
  }

  async function readFollowsOwner(): Promise<FollowsReadInput> {
    if (!effectiveDataKey) {
      return {
        ok: false,
        gated: true,
        reason: "production_key_required",
        error: "Candle Data follows require a production API key (cndl_live_).",
      }
    }
    if (effectiveDataKey.startsWith("cndl_test_")) {
      return {
        ok: false,
        gated: true,
        reason: "test_key_unsupported",
        error: "Candle Data follows do not accept test keys (cndl_test_).",
      }
    }
    if (!dataClient) {
      return {
        ok: false,
        gated: true,
        reason: "production_key_required",
        error: "Candle Data follows require a production API key (cndl_live_).",
      }
    }

    let limits: HaccMeLimits | null = null
    try {
      limits = await dataClient.me.limits()
    } catch {
      // Limits outage must not block reading /v1/me/follows; limitsStatus stays "unknown".
      limits = null
    }

    if (limits && limits.plan.toLowerCase() === "free") {
      return {
        ok: false,
        gated: true,
        reason: "plan_required",
        error:
          limits.follows.used > 0
            ? `Personal signal follows require Pro or Max (current plan: free; ${limits.follows.used} legacy follow(s) paused on record).`
            : "Personal signal follows require a Pro or Max plan (current plan: free).",
        limits,
      }
    }

    try {
      const res = await dataClient.me.follows.list()
      return { ok: true, follows: res.follows, limits }
    } catch (err) {
      return classifyFollowsFailure(err, limits)
    }
  }

  async function read(): Promise<WalletMonitoringSnapshot> {
    const [agent, follows] = await Promise.all([readAgentOwner(), readFollowsOwner()])
    return aggregateWalletMonitoring({ ...agent, follows, sharedCredential })
  }

  return {
    read,

    async getWallet(chain, rawAddress) {
      if (!isMonitoredChain(chain)) {
        throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED")
      }
      const normalized = normalizeMonitoredAddress(chain, rawAddress)
      if (!normalized.ok) {
        throw new WatchlistApiError("Invalid wallet address for chain.", 400, "VALIDATION_FAILED")
      }
      const snapshot = await read()
      const key = monitoredWalletKey(chain, normalized.address)
      return {
        account: snapshot.account,
        accountVerified: snapshot.accountVerified,
        owners: snapshot.owners,
        wallet: snapshot.wallets.find((w) => w.key === key) ?? {
          chain,
          address: normalized.address,
          key,
          label: null,
          watchlist: watchlistStateFor(snapshot.owners.watchlist),
          follows: followsStateFor(snapshot.owners.follows),
        },
        join: filterJoinWallets(snapshot.join, (w) => w.key === key),
      }
    },

    watchlist: {
      list: async () => requireWatchlistClient().list(),
      add: async (input) => requireWatchlistClient().add(input),
      importBulk: async (input) => requireWatchlistClient().importBulk(input),
      addFromHoldings: async (input) => requireWatchlistClient().addFromHoldings(input),
      remove: async (id) => requireWatchlistClient().remove(id),

      async reconcileAdd(input) {
        const client = requireWatchlistClient()
        if (!isMonitoredChain(input.chain)) {
          throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED")
        }
        const normalized = normalizeMonitoredAddress(input.chain, input.address)
        if (!normalized.ok) {
          throw new WatchlistApiError("Invalid wallet address for chain.", 400, "VALIDATION_FAILED")
        }
        const targetKey = monitoredWalletKey(input.chain, normalized.address)
        return coalesce(`watchlist:add:${targetKey}`, async (): Promise<ReconciledWatchlistAddResult> => {
          const current = await client.list()
          const found = current.wallets.find((w) => monitoredWalletKey(w.chain, w.address) === targetKey)
          if (found) {
            return { reconciled: true, alreadyInDesiredState: true, entry: found }
          }
          const response = await client.add({
            chain: input.chain,
            address: normalized.address,
            ...(input.label !== undefined ? { label: input.label } : {}),
          })
          return { reconciled: true, alreadyInDesiredState: false, response }
        })
      },

      async reconcileRemove(target) {
        const client = requireWatchlistClient()
        let dedupeKey: string
        let normalizedTarget: { id: string } | { chain: MonitoredChain; address: string }
        if ("id" in target) {
          const trimmed = target.id.trim()
          if (!trimmed) {
            throw new WatchlistApiError("Tracked wallet id is required.", 400, "VALIDATION_FAILED")
          }
          dedupeKey = `watchlist:remove:id:${trimmed}`
          normalizedTarget = { id: trimmed }
        } else {
          if (!isMonitoredChain(target.chain)) {
            throw new WatchlistApiError(INVALID_CHAIN_MESSAGE, 400, "VALIDATION_FAILED")
          }
          const normalized = normalizeMonitoredAddress(target.chain, target.address)
          if (!normalized.ok) {
            throw new WatchlistApiError("Invalid wallet address for chain.", 400, "VALIDATION_FAILED")
          }
          dedupeKey = `watchlist:remove:${monitoredWalletKey(target.chain, normalized.address)}`
          normalizedTarget = { chain: target.chain, address: normalized.address }
        }
        return coalesce(dedupeKey, async (): Promise<ReconciledWatchlistRemoveResult> => {
          const current = await client.list()
          const match =
            "id" in normalizedTarget
              ? current.wallets.find((w) => w.id === normalizedTarget.id)
              : current.wallets.find(
                  (w) => w.chain === normalizedTarget.chain && w.address === normalizedTarget.address,
                )
          if (!match) {
            return {
              reconciled: true,
              alreadyInDesiredState: true,
              id: "id" in normalizedTarget ? normalizedTarget.id : null,
            }
          }
          await client.remove(match.id)
          return { reconciled: true, alreadyInDesiredState: false, id: match.id }
        })
      },
    },

    follows: {
      limits: async () => requireDataClient().me.limits(),
      list: async () => (await requireDataClient().me.follows.list()).follows,
      add: async (input) => requireDataClient().me.follows.add(input),
      remove: async (id) => requireDataClient().me.follows.remove(id),

      async reconcileAdd(input) {
        const client = requireDataClient()
        if (!isMonitoredChain(input.chain)) {
          throw new HaccValidationError("INVALID_CHAIN", INVALID_CHAIN_MESSAGE)
        }
        const normalized = normalizeMonitoredAddress(input.chain, input.address)
        if (!normalized.ok) {
          throw new HaccValidationError("INVALID_ADDRESS", "Invalid wallet address for chain.")
        }
        const targetKey = monitoredWalletKey(input.chain, normalized.address)
        return coalesce(`follows:add:${targetKey}`, async (): Promise<ReconciledFollowAddResult> => {
          const current = await client.me.follows.list()
          const found = current.follows.find((f) => {
            if (!isMonitoredChain(f.chain)) return false
            const norm = normalizeMonitoredAddress(f.chain, f.address)
            return norm.ok && monitoredWalletKey(f.chain, norm.address) === targetKey
          })
          if (found) {
            return { reconciled: true, alreadyInDesiredState: true, follow: found }
          }
          const response = await client.me.follows.add({
            chain: input.chain,
            address: normalized.address,
          })
          return { reconciled: true, alreadyInDesiredState: false, response }
        })
      },

      async reconcileRemove(target) {
        const client = requireDataClient()
        let dedupeKey: string
        let normalizedTarget: { id: number } | { chain: MonitoredChain; address: string }
        if ("id" in target) {
          if (!Number.isSafeInteger(target.id) || target.id <= 0) {
            throw new HaccValidationError("INVALID_ID", "follow id must be a positive integer.")
          }
          dedupeKey = `follows:remove:id:${target.id}`
          normalizedTarget = { id: target.id }
        } else {
          if (!isMonitoredChain(target.chain)) {
            throw new HaccValidationError("INVALID_CHAIN", INVALID_CHAIN_MESSAGE)
          }
          const normalized = normalizeMonitoredAddress(target.chain, target.address)
          if (!normalized.ok) {
            throw new HaccValidationError("INVALID_ADDRESS", "Invalid wallet address for chain.")
          }
          dedupeKey = `follows:remove:${monitoredWalletKey(target.chain, normalized.address)}`
          normalizedTarget = { chain: target.chain, address: normalized.address }
        }
        return coalesce(dedupeKey, async (): Promise<ReconciledFollowRemoveResult> => {
          const current = await client.me.follows.list()
          const match =
            "id" in normalizedTarget
              ? current.follows.find((f) => f.id === normalizedTarget.id)
              : current.follows.find((f) => {
                  if (!isMonitoredChain(f.chain)) return false
                  const norm = normalizeMonitoredAddress(f.chain, f.address)
                  return norm.ok && f.chain === normalizedTarget.chain && norm.address === normalizedTarget.address
                })
          if (!match) {
            return {
              reconciled: true,
              alreadyInDesiredState: true,
              id: "id" in normalizedTarget ? normalizedTarget.id : null,
            }
          }
          await client.me.follows.remove(match.id)
          return { reconciled: true, alreadyInDesiredState: false, id: match.id }
        })
      },
    },
  }
}
