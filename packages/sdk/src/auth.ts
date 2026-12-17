/**
 * Universal agent auth primitives for `@candledottv/agent-sdk` and `@candledottv/mcp`:
 *
 *   - `readRawKeychainSecret`: non-interactive OS keychain lookup with a 2s bound.
 *   - `resolveCliCredential`: reads the Candle CLI's config.json + keychain / `credentials.enc`
 *     with exact CLI profile precedence and fleet-only profile refusal.
 *   - `startDeviceAuth`, `pollDeviceAuth`, `authenticateDevice`: RFC 8628 single-consent device
 *     authorization helpers with brand-word-free default client names.
 *
 * Dependency-free leaf module: uses ONLY lazily-loaded `node:` builtins and zero external
 * packages so `packages/mcp` can relative-import `../../sdk/src/auth` under `--packages=external`
 * without adding cross-package npm dependencies.
 */

import { SDK_VERSION } from "./version"

export const AUTH_DEFAULT_API_URL = "https://api.alpha.candle.tv"
export const CLI_KEYCHAIN_SERVICE = "tv.candle.cli"
export const KEYCHAIN_READ_TIMEOUT_MS = 2_000
export const MAX_DEVICE_CLIENT_NAME_LENGTH = 64

const DEVICE_CODE_PATH = "/api/v1/agent/device/code"
const DEVICE_TOKEN_PATH = "/api/v1/agent/device/token"

/** Matches `packages/cli/src/profiles.ts:isValidProfileName`. */
const VALID_PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/

/** Matches `packages/cli/src/keychain.ts:UNSAFE_FOR_SECURITY_COMMAND_LINE`. */
const UNSAFE_KEYCHAIN_REF_RE = /["\\\n\r]/

/** Mirrors `apps/api/src/lib/device-user-code.ts:BRAND_WORDS`. */
const DEVICE_BRAND_WORDS: readonly string[] = ["candle", "security", "support", "official"]

export type CandleAuthErrorCode =
  | "NO_CREDENTIALS"
  | "INSECURE_API_URL"
  | "PROFILE_UNRESOLVED"
  | "DECRYPT_FAILED"
  | "DEVICE_AUTH_FAILED"
  | "DEVICE_AUTH_DENIED"
  | "DEVICE_AUTH_EXPIRED"
  | "DEVICE_AUTH_INVALID_GRANT"
  | "DEVICE_AUTH_ABORTED"

export class CandleAuthError extends Error {
  constructor(
    readonly code: CandleAuthErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = "CandleAuthError"
  }
}

/**
 * Thrown when a CLI profile is a fleet-only record (`apiKeyItem !== undefined`), matching
 * `packages/cli/src/profiles.ts:ProfileFleetOnlyError`.
 */
export class ProfileFleetOnlyError extends Error {
  readonly code = "ACCOUNTS_FLEET_RUNNER_REQUIRED"
  constructor(readonly profile: string) {
    super(
      `Profile ${profile} is a public fleet record. Its credentials may be read only by the reviewed fleet runner under the runner lock and custody guards.`,
    )
    this.name = "ProfileFleetOnlyError"
  }
}

export interface RawKeychainExecResult {
  status: number
  stdout: string
  stderr: string
  timedOut?: boolean
}

export type RawKeychainExecFn = (
  binary: string,
  args: string[],
  timeoutMs: number,
  env: Record<string, string | undefined>,
) => Promise<RawKeychainExecResult>

export interface ReadRawKeychainOptions {
  /** Timeout in ms before SIGKILL (default 2000). */
  timeoutMs?: number
  /** Environment variables passed to the spawned keychain binary (defaults to process.env). */
  env?: Record<string, string | undefined>
  /** Platform override for testing (defaults to process.platform). */
  platform?: NodeJS.Platform
  /** Injectable subprocess runner for testing. */
  exec?: RawKeychainExecFn
  /** Override Linux D-Bus session availability check (primarily for testing). */
  hasLinuxSessionBus?: () => Promise<boolean>
}

export interface ResolveCliCredentialOptions {
  /** Explicit CLI profile name (beats CANDLE_PROFILE and activeProfile). */
  profile?: string
  /** Environment variables to inspect (defaults to process.env). */
  env?: Record<string, string | undefined>
  /** Home directory override when CANDLE_CONFIG_DIR is unset. */
  homedir?: string
  /** Allow cleartext http:// for private non-loopback hosts when hydrating apiUrl. */
  allowInsecureHttp?: boolean
  /** Timeout in ms for OS keychain reads (default 2000). */
  keychainTimeoutMs?: number
  /** Platform override for testing (defaults to process.platform). */
  platform?: NodeJS.Platform
  /** Injectable raw keychain reader for testing. */
  readKeychain?: (service: string, account: string) => Promise<string | null>
}

export interface ResolvedCliCredential {
  apiKey: string
  apiUrl: string
  profile?: string
  source: "keychain" | "encrypted-file"
}

export interface StartDeviceAuthOptions {
  /** Base URL of the Candle API (defaults to AUTH_DEFAULT_API_URL). */
  apiUrl?: string
  /** Allow cleartext http:// for private non-loopback hosts. */
  allowInsecureHttp?: boolean
  /**
   * Client name shown on `/dev/agent/device` (1..64 chars). Defaults to brand-word-free
   * `agent-sdk/<version>@<hostname>`.
   */
  clientName?: string
  /** Request single-consent embedded-wallet approval (default true). */
  singleConsent?: boolean
  /** Request `perps:write` alongside single-consent spot/launch scopes. */
  tradePerps?: boolean
  /** Optional explicit scope list (overrides default single-consent scopes when provided). */
  scopes?: string[]
  /** Injectable fetch for testing (defaults to global fetch). */
  fetch?: typeof fetch
  /** Injectable hostname for testing default clientName formatting. */
  hostname?: string
  /** Injectable clock for computing expiresAt (defaults to Date.now). */
  now?: () => number
}

export interface DeviceAuthStartResult {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresIn: number
  interval: number
  expiresAt: number
  apiUrl: string
}

export interface DeviceAuthApprovedKey {
  key: string
  keyPrefix: string
  scopes: string[]
  embeddedWallet?: "allowed" | "denied"
}

export interface DeviceAuthApprovedResult {
  status: "approved"
  deviceToken: string
  tokenPrefix: string
  apiKey: DeviceAuthApprovedKey | null
  apiKeyError?: string
}

export type DeviceAuthPollResult =
  | DeviceAuthApprovedResult
  | { status: "pending"; interval: number; lastPolledAt: number }
  | { status: "denied" }
  | { status: "expired" }
  | { status: "invalid_grant" }

export interface PollDeviceAuthOptions {
  /** Base URL of the Candle API (defaults to AUTH_DEFAULT_API_URL). */
  apiUrl?: string
  /** Allow cleartext http:// for private non-loopback hosts. */
  allowInsecureHttp?: boolean
  /** The opaque deviceCode returned by `startDeviceAuth`. */
  deviceCode: string
  /** Current poll interval in seconds (default 5). Increased by 5s on RFC 8628 `slow_down`. */
  interval?: number
  /** Unix ms timestamp of the previous poll attempt, used to preserve pacing across calls. */
  lastPolledAt?: number
  /** Unix ms timestamp when the device code expires. */
  expiresAt?: number
  /**
   * Maximum time in ms to keep polling before returning `{ status: "pending" }`.
   * Defaults to 0 (single poll attempt).
   */
  timeoutMs?: number
  /** Optional AbortSignal to stop polling early. */
  signal?: AbortSignal
  /** Injectable fetch for testing. */
  fetch?: typeof fetch
  /** Injectable clock for testing. */
  now?: () => number
  /** Injectable sleep for testing. */
  sleep?: (ms: number) => Promise<void>
}

export interface AuthenticateDeviceOptions extends StartDeviceAuthOptions {
  /** Callback invoked once the device code is issued (receives userCode and verification URL). */
  onCode?: (code: DeviceAuthStartResult) => void | Promise<void>
  /** Optional AbortSignal to cancel waiting for browser approval. */
  signal?: AbortSignal
  /** Injectable sleep for testing. */
  sleep?: (ms: number) => Promise<void>
}

interface CliProfileRecord {
  apiUrl?: string
  apiKeyItem?: string
}

interface CliConfigFile {
  profiles?: Record<string, CliProfileRecord>
  activeProfile?: string
  apiUrl?: string
}

interface EncryptedCredentialEntry {
  salt: string
  iv: string
  ciphertext: string
  iterations: number
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === "localhost" || host.endsWith(".localhost")) return true
  if (host === "::1" || host === "[::1]") return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (!host.includes(".") && !host.includes(":")) return true
  if (/\.(local|internal|home\.arpa)$/.test(host)) return true
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  return /^fe[89ab][0-9a-f]:/.test(host)
}

export function assertAuthTransportSecurity(apiUrl: string, allowInsecureHttp = false): string {
  let parsed: URL
  try {
    parsed = new URL(apiUrl)
  } catch {
    throw new CandleAuthError("INSECURE_API_URL", `apiUrl is not a valid URL: ${JSON.stringify(apiUrl)}`)
  }
  if (parsed.protocol === "https:") return apiUrl.trim().replace(/\/+$/, "")
  if (parsed.protocol !== "http:") {
    throw new CandleAuthError(
      "INSECURE_API_URL",
      `apiUrl must use http or https, got ${parsed.protocol.replace(":", "")}`,
    )
  }
  if (isLoopbackHost(parsed.hostname)) return apiUrl.trim().replace(/\/+$/, "")
  if (allowInsecureHttp && isPrivateHost(parsed.hostname)) return apiUrl.trim().replace(/\/+$/, "")
  throw new CandleAuthError(
    "INSECURE_API_URL",
    `Refusing to send credentials in the clear to ${parsed.origin}. Use https://.` +
      (isPrivateHost(parsed.hostname)
        ? " Pass allowInsecureHttp: true if this really is a trusted local endpoint."
        : " allowInsecureHttp covers private networks only, and this is a public address."),
  )
}

function foldForBrandCheck(raw: string): string {
  const map: Record<string, string> = {
    "0": "o",
    "1": "l",
    "3": "e",
    "4": "a",
    "5": "s",
    "7": "t",
    "@": "a",
    $: "s",
    "!": "i",
  }
  return Array.from(raw.normalize("NFKC").toLowerCase(), (ch) => map[ch] ?? ch)
    .join("")
    .replace(/[^a-z]/g, "")
}

function containsBrandWord(raw: string): boolean {
  const folded = foldForBrandCheck(raw)
  return DEVICE_BRAND_WORDS.some((word) => folded.includes(word))
}

/**
 * Builds a brand-word-free default device client name (`<prefix>/<version>@<host>`, capped at 64
 * chars). If the host portion itself contains a reserved brand word, omits `@<host>` so
 * `POST /api/v1/agent/device/code` never rejects it.
 */
export function buildDefaultDeviceClientName(prefix: string, version: string, host?: string): string {
  const base = `${prefix}/${version}`.slice(0, MAX_DEVICE_CLIENT_NAME_LENGTH)
  const trimmedHost = host?.trim()
  if (!trimmedHost) return base
  const candidate = `${base}@${trimmedHost}`.slice(0, MAX_DEVICE_CLIENT_NAME_LENGTH)
  return containsBrandWord(candidate) ? base : candidate
}

function assertSafeKeychainRef(label: string, value: string): void {
  if (value.length === 0 || UNSAFE_KEYCHAIN_REF_RE.test(value)) {
    throw new Error(
      `Refusing to use an unsafe keychain ${label}: must be non-empty and contain no quotes, backslashes, or newlines.`,
    )
  }
}

async function defaultRawKeychainExec(
  binary: string,
  args: string[],
  timeoutMs: number,
  env: Record<string, string | undefined>,
): Promise<RawKeychainExecResult> {
  const { spawn } = await import("node:child_process")
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"], env })
    } catch (error) {
      resolve({ status: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) })
      return
    }
    let stdout = ""
    let stderr = ""
    let settled = false
    let timedOut = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      timedOut = true
      try {
        child.kill("SIGKILL")
      } catch {
        // ignore
      }
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve({ status: -1, stdout, stderr, timedOut: true })
    }, timeoutMs)

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: -1, stdout, stderr: err.message, timedOut })
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: code ?? -1, stdout, stderr, timedOut })
    })
  })
}

async function defaultHasLinuxSessionBus(env: Record<string, string | undefined>): Promise<boolean> {
  if (env.DBUS_SESSION_BUS_ADDRESS?.trim()) return true
  const { access } = await import("node:fs/promises")
  const { join } = await import("node:path")
  const candidates: string[] = []
  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim()
  if (xdgRuntime) candidates.push(join(xdgRuntime, "bus"))
  const uid = process.geteuid?.()
  if (uid !== undefined) candidates.push(`/run/user/${uid}/bus`)
  for (const socketPath of candidates) {
    try {
      await access(socketPath)
      return true
    } catch {
      // keep checking
    }
  }
  return false
}

/**
 * Reads a raw generic secret from the OS keychain (`security` on macOS, `secret-tool` on Linux)
 * with a bounded 2s timeout and zero interactive prompts. Never passes secrets on argv.
 * Returns `null` when unavailable, missing, locked, or timed out.
 */
export async function readRawKeychainSecret(
  service: string,
  account: string,
  options: ReadRawKeychainOptions = {},
): Promise<string | null> {
  assertSafeKeychainRef("service", service)
  assertSafeKeychainRef("account", account)

  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? KEYCHAIN_READ_TIMEOUT_MS
  const exec = options.exec ?? defaultRawKeychainExec

  if (platform === "darwin") {
    const result = await exec("security", ["find-generic-password", "-s", service, "-a", account, "-w"], timeoutMs, env)
    if (result.timedOut || result.status !== 0) return null
    const value = result.stdout.replace(/\r?\n$/, "")
    return value.length > 0 ? value : null
  }

  if (platform === "linux") {
    // Non-interactive guard: without an active D-Bus session bus, `secret-tool` can attempt
    // `dbus-launch` or hang on headless machines. Skip this probe only when a test injects `exec`.
    if (!options.exec) {
      const hasBus = options.hasLinuxSessionBus
        ? await options.hasLinuxSessionBus()
        : await defaultHasLinuxSessionBus(env)
      if (!hasBus) return null
    }
    const result = await exec("secret-tool", ["lookup", "service", service, "account", account], timeoutMs, env)
    if (result.timedOut || result.status !== 0) return null
    const value = result.stdout.replace(/\r?\n$/, "")
    return value.length > 0 ? value : null
  }

  return null
}

function decodeBase64(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"))
}

async function readEncryptedCliSecret(
  credentialsPath: string,
  ref: string,
  passphrase: string,
): Promise<string | null> {
  const { readFile } = await import("node:fs/promises")
  let raw: string
  try {
    raw = await readFile(credentialsPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
  let parsed: Record<string, EncryptedCredentialEntry>
  try {
    parsed = JSON.parse(raw) as Record<string, EncryptedCredentialEntry>
  } catch {
    throw new CandleAuthError(
      "DECRYPT_FAILED",
      `The CLI credentials file at ${credentialsPath} is not valid JSON and cannot be read.`,
    )
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Object.hasOwn(parsed, ref)) {
    return null
  }
  const entry = parsed[ref]
  if (
    !entry ||
    typeof entry !== "object" ||
    typeof entry.salt !== "string" ||
    typeof entry.iv !== "string" ||
    typeof entry.ciphertext !== "string" ||
    typeof entry.iterations !== "number" ||
    !Number.isInteger(entry.iterations) ||
    entry.iterations <= 0
  ) {
    throw new CandleAuthError(
      "DECRYPT_FAILED",
      `The CLI credential entry for "${ref}" in ${credentialsPath} has an invalid encrypted format.`,
    )
  }
  const salt = decodeBase64(entry.salt)
  const iv = decodeBase64(entry.iv)
  const ciphertext = decodeBase64(entry.ciphertext)
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, [
    "deriveKey",
  ])
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: entry.iterations, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  )
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    )
    const value = new TextDecoder().decode(plaintext)
    return value.length > 0 ? value : null
  } catch (cause) {
    throw new CandleAuthError(
      "DECRYPT_FAILED",
      `Could not decrypt the CLI credential for "${ref}" in ${credentialsPath}. CANDLE_KEYRING_PASSPHRASE is likely wrong for this file.`,
      { cause },
    )
  }
}

function resolveCliProfileName(config: CliConfigFile, requested: string | undefined): string | undefined {
  const profiles = config.profiles ?? {}
  const names = Object.keys(profiles)
  if (requested !== undefined) {
    if (!VALID_PROFILE_NAME_RE.test(requested)) {
      throw new CandleAuthError("PROFILE_UNRESOLVED", `Invalid Candle CLI profile name: ${requested}`)
    }
    if (!Object.hasOwn(profiles, requested)) {
      throw new CandleAuthError("PROFILE_UNRESOLVED", `No Candle CLI profile named "${requested}".`)
    }
    return requested
  }
  if (config.activeProfile && Object.hasOwn(profiles, config.activeProfile)) {
    return config.activeProfile
  }
  if (names.length === 0) return undefined
  if (names.length === 1) return names[0]
  throw new CandleAuthError(
    "PROFILE_UNRESOLVED",
    `Several Candle CLI profiles exist (${names.join(", ")}) and none is selected. Pass profile or set CANDLE_PROFILE.`,
  )
}

/**
 * Resolves the active Candle CLI profile's API key and hydrated API URL from
 * `~/.config/candle/config.json` (or `$CANDLE_CONFIG_DIR`) plus OS keychain / `credentials.enc`.
 *
 * - Exact CLI profile precedence: `options.profile` -> `CANDLE_PROFILE` -> `activeProfile` -> sole profile.
 * - Refuses fleet-only profiles (`apiKeyItem !== undefined`) with `ProfileFleetOnlyError`.
 * - Reads OS keychain (`tv.candle.cli`) with a 2s bound, falling back to `credentials.enc` only
 *   when `CANDLE_KEYRING_PASSPHRASE` is set.
 * - Validates the hydrated `apiUrl` against transport security before returning.
 * - Read-only: never writes `config.json`.
 */
export async function resolveCliCredential(
  options: ResolveCliCredentialOptions = {},
): Promise<ResolvedCliCredential | null> {
  const env = options.env ?? process.env
  const { readFile } = await import("node:fs/promises")
  const { homedir } = await import("node:os")
  const { join } = await import("node:path")

  const dir = env.CANDLE_CONFIG_DIR?.trim() || join(options.homedir ?? homedir(), ".config", "candle")
  const configPath = join(dir, "config.json")

  let config: CliConfigFile = {}
  try {
    const raw = await readFile(configPath, "utf8")
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      config = parsed as CliConfigFile
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new CandleAuthError("PROFILE_UNRESOLVED", `Could not read Candle CLI config at ${configPath}.`, {
        cause: error,
      })
    }
  }

  const requestedProfile = options.profile?.trim() || env.CANDLE_PROFILE?.trim() || undefined
  const profile = resolveCliProfileName(config, requestedProfile)

  if (profile !== undefined && config.profiles?.[profile]?.apiKeyItem !== undefined) {
    throw new ProfileFleetOnlyError(profile)
  }

  const ref = profile !== undefined ? `profile:${profile}:api_key` : "api_key"
  const readKeychain =
    options.readKeychain ??
    ((service: string, account: string) =>
      readRawKeychainSecret(service, account, {
        timeoutMs: options.keychainTimeoutMs,
        env,
        platform: options.platform,
      }))

  let apiKey: string | null = await readKeychain(CLI_KEYCHAIN_SERVICE, ref)
  let source: "keychain" | "encrypted-file" = "keychain"

  if (!apiKey && env.CANDLE_KEYRING_PASSPHRASE) {
    apiKey = await readEncryptedCliSecret(join(dir, "credentials.enc"), ref, env.CANDLE_KEYRING_PASSPHRASE)
    if (apiKey) source = "encrypted-file"
  }

  if (!apiKey) return null

  const profileApiUrl = profile !== undefined ? config.profiles?.[profile]?.apiUrl?.trim() : undefined
  const rawApiUrl = env.CANDLE_API_URL?.trim() || profileApiUrl || config.apiUrl?.trim() || AUTH_DEFAULT_API_URL
  const apiUrl = assertAuthTransportSecurity(rawApiUrl, options.allowInsecureHttp === true)

  return {
    apiKey,
    apiUrl,
    ...(profile !== undefined ? { profile } : {}),
    source,
  }
}

async function resolveDefaultHostname(override?: string): Promise<string | undefined> {
  if (override !== undefined) return override
  try {
    const { hostname } = await import("node:os")
    return hostname()
  } catch {
    return undefined
  }
}

function parseJsonSafe(text: string): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function extractApiErrorMessage(raw: unknown, status: number): string {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    if (typeof obj.error === "string") {
      return typeof obj.error_description === "string" ? obj.error_description : obj.error
    }
    if (obj.error && typeof obj.error === "object") {
      const errObj = obj.error as Record<string, unknown>
      if (typeof errObj.message === "string" && errObj.message.length > 0) return errObj.message
    }
  }
  return `Request failed with status ${status}`
}

/**
 * Initiates an RFC 8628 device authorization flow (`POST /api/v1/agent/device/code`).
 * Defaults to `singleConsent: true` and brand-word-free `clientName` `agent-sdk/<ver>@<host>`.
 */
export async function startDeviceAuth(options: StartDeviceAuthOptions = {}): Promise<DeviceAuthStartResult> {
  const apiUrl = assertAuthTransportSecurity(options.apiUrl ?? AUTH_DEFAULT_API_URL, options.allowInsecureHttp === true)
  const singleConsent = options.singleConsent !== false
  const host = options.clientName ? undefined : await resolveDefaultHostname(options.hostname)
  const clientName = (options.clientName?.trim() || buildDefaultDeviceClientName("agent-sdk", SDK_VERSION, host)).slice(
    0,
    MAX_DEVICE_CLIENT_NAME_LENGTH,
  )
  const doFetch = options.fetch ?? fetch
  const now = options.now ?? (() => Date.now())

  const body: Record<string, unknown> = { clientName }
  if (singleConsent) body.singleConsent = true
  if (options.tradePerps === true) body.tradePerps = true
  if (options.scopes && options.scopes.length > 0) body.scopes = options.scopes

  let res: Response
  try {
    res = await doFetch(`${apiUrl}${DEVICE_CODE_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
    })
  } catch (cause) {
    throw new CandleAuthError(
      "DEVICE_AUTH_FAILED",
      `Could not reach ${apiUrl}${DEVICE_CODE_PATH}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
  }

  const raw = parseJsonSafe(await res.text())
  if (!res.ok) {
    throw new CandleAuthError("DEVICE_AUTH_FAILED", extractApiErrorMessage(raw, res.status))
  }

  const obj = raw as Record<string, unknown> | undefined
  if (
    !obj ||
    typeof obj !== "object" ||
    typeof obj.deviceCode !== "string" ||
    typeof obj.userCode !== "string" ||
    typeof obj.verificationUri !== "string" ||
    typeof obj.verificationUriComplete !== "string" ||
    typeof obj.expiresIn !== "number" ||
    typeof obj.interval !== "number"
  ) {
    throw new CandleAuthError("DEVICE_AUTH_FAILED", "Malformed device authorization response from server.")
  }

  const expiresIn = obj.expiresIn
  const interval = Math.max(1, obj.interval)
  return {
    deviceCode: obj.deviceCode,
    userCode: obj.userCode,
    verificationUri: obj.verificationUri,
    verificationUriComplete: obj.verificationUriComplete,
    expiresIn,
    interval,
    expiresAt: now() + expiresIn * 1000,
    apiUrl,
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) {
    return Promise.reject(new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted."))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted."))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

/**
 * Polls `POST /api/v1/agent/device/token` once (when `timeoutMs` is 0/omitted) or until approved,
 * terminal RFC 8628 failure, `expiresAt`, or `timeoutMs` elapses. Respects `interval`,
 * `lastPolledAt`, and `slow_down` backoff.
 */
export async function pollDeviceAuth(options: PollDeviceAuthOptions): Promise<DeviceAuthPollResult> {
  const apiUrl = assertAuthTransportSecurity(options.apiUrl ?? AUTH_DEFAULT_API_URL, options.allowInsecureHttp === true)
  const doFetch = options.fetch ?? fetch
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => defaultSleep(ms, options.signal))
  const timeoutMs = Math.max(0, options.timeoutMs ?? 0)
  const startMs = now()
  let interval = Math.max(1, options.interval ?? 5)
  let lastPolledAt = options.lastPolledAt
  const expiresAt = options.expiresAt
  const timeoutDeadline = startMs + timeoutMs
  const deadline = expiresAt !== undefined ? Math.min(timeoutDeadline, expiresAt) : timeoutDeadline

  for (;;) {
    if (options.signal?.aborted) {
      throw new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted.")
    }
    const currentMs = now()
    if (expiresAt !== undefined && currentMs >= expiresAt) {
      return { status: "expired" }
    }

    if (lastPolledAt !== undefined) {
      const nextAllowedMs = lastPolledAt + interval * 1000
      if (currentMs < nextAllowedMs) {
        if (timeoutMs === 0 || nextAllowedMs > deadline) {
          return { status: "pending", interval, lastPolledAt }
        }
        await sleep(nextAllowedMs - currentMs)
        if (options.signal?.aborted) {
          throw new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted.")
        }
        if (expiresAt !== undefined && now() >= expiresAt) {
          return { status: "expired" }
        }
      }
    }

    let res: Response
    try {
      res = await doFetch(`${apiUrl}${DEVICE_TOKEN_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ deviceCode: options.deviceCode }),
        ...(options.signal ? { signal: options.signal } : {}),
      })
    } catch (cause) {
      if (options.signal?.aborted) {
        throw new CandleAuthError("DEVICE_AUTH_ABORTED", "Device authorization was aborted.", { cause })
      }
      throw new CandleAuthError(
        "DEVICE_AUTH_FAILED",
        `Could not reach ${apiUrl}${DEVICE_TOKEN_PATH}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      )
    }

    lastPolledAt = now()
    const raw = parseJsonSafe(await res.text())

    if (res.ok) {
      const obj = raw as Record<string, unknown> | undefined
      if (
        !obj ||
        typeof obj !== "object" ||
        typeof obj.deviceToken !== "string" ||
        typeof obj.tokenPrefix !== "string"
      ) {
        throw new CandleAuthError("DEVICE_AUTH_FAILED", "Malformed device token response from server.")
      }
      const rawKey = obj.apiKey as Record<string, unknown> | null | undefined
      const apiKey: DeviceAuthApprovedKey | null =
        rawKey &&
        typeof rawKey === "object" &&
        typeof rawKey.key === "string" &&
        typeof rawKey.keyPrefix === "string" &&
        Array.isArray(rawKey.scopes)
          ? {
              key: rawKey.key,
              keyPrefix: rawKey.keyPrefix,
              scopes: rawKey.scopes.filter((s): s is string => typeof s === "string"),
              ...(rawKey.embeddedWallet === "allowed" || rawKey.embeddedWallet === "denied"
                ? { embeddedWallet: rawKey.embeddedWallet }
                : {}),
            }
          : null
      return {
        status: "approved",
        deviceToken: obj.deviceToken,
        tokenPrefix: obj.tokenPrefix,
        apiKey,
        ...(typeof obj.apiKeyError === "string" ? { apiKeyError: obj.apiKeyError } : {}),
      }
    }

    const rfcError =
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      typeof (raw as Record<string, unknown>).error === "string"
        ? ((raw as Record<string, unknown>).error as string)
        : undefined

    if (rfcError === "authorization_pending") {
      if (timeoutMs === 0 || lastPolledAt + interval * 1000 > deadline) {
        return { status: "pending", interval, lastPolledAt }
      }
      continue
    }
    if (rfcError === "slow_down") {
      interval += 5
      if (timeoutMs === 0 || lastPolledAt + interval * 1000 > deadline) {
        return { status: "pending", interval, lastPolledAt }
      }
      continue
    }
    if (rfcError === "access_denied") return { status: "denied" }
    if (rfcError === "expired_token") return { status: "expired" }
    if (rfcError === "invalid_grant") return { status: "invalid_grant" }

    throw new CandleAuthError("DEVICE_AUTH_FAILED", extractApiErrorMessage(raw, res.status))
  }
}

/**
 * Runs the full single-consent RFC 8628 device authorization flow end-to-end: starts a code,
 * notifies the caller (or writes instructions to stderr), and polls until approved or terminal.
 */
export async function authenticateDevice(options: AuthenticateDeviceOptions = {}): Promise<DeviceAuthApprovedResult> {
  const started = await startDeviceAuth(options)
  if (options.onCode) {
    await options.onCode(started)
  } else if (typeof process !== "undefined" && process.stderr?.write) {
    process.stderr.write(`Approve this device at ${started.verificationUriComplete} (code: ${started.userCode})\n`)
  }

  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => defaultSleep(ms, options.signal))
  const remainingMs = Math.max(0, started.expiresAt - now())

  // Wait one interval before the first poll, matching RFC 8628 and the CLI.
  const firstWait = Math.min(started.interval * 1000, remainingMs)
  if (firstWait > 0) await sleep(firstWait)

  const polled = await pollDeviceAuth({
    apiUrl: started.apiUrl,
    allowInsecureHttp: options.allowInsecureHttp,
    deviceCode: started.deviceCode,
    interval: started.interval,
    expiresAt: started.expiresAt,
    timeoutMs: Math.max(1, started.expiresAt - now()),
    signal: options.signal,
    fetch: options.fetch,
    now,
    sleep,
  })

  if (polled.status === "approved") return polled
  if (polled.status === "denied") {
    throw new CandleAuthError("DEVICE_AUTH_DENIED", "Device authorization was denied in the browser.")
  }
  if (polled.status === "expired" || polled.status === "pending") {
    throw new CandleAuthError("DEVICE_AUTH_EXPIRED", "Device authorization code expired before it was approved.")
  }
  throw new CandleAuthError("DEVICE_AUTH_INVALID_GRANT", "Device authorization code is invalid or was already used.")
}
