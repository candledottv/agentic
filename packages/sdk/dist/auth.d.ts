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
export declare const AUTH_DEFAULT_API_URL = "https://api.alpha.candle.tv";
export declare const CLI_KEYCHAIN_SERVICE = "tv.candle.cli";
export declare const KEYCHAIN_READ_TIMEOUT_MS = 2000;
export declare const MAX_DEVICE_CLIENT_NAME_LENGTH = 64;
export type CandleAuthErrorCode = "NO_CREDENTIALS" | "INSECURE_API_URL" | "PROFILE_UNRESOLVED" | "DECRYPT_FAILED" | "DEVICE_AUTH_FAILED" | "DEVICE_AUTH_DENIED" | "DEVICE_AUTH_EXPIRED" | "DEVICE_AUTH_INVALID_GRANT" | "DEVICE_AUTH_ABORTED";
export declare class CandleAuthError extends Error {
    readonly code: CandleAuthErrorCode;
    constructor(code: CandleAuthErrorCode, message: string, options?: {
        cause?: unknown;
    });
}
/**
 * Thrown when a CLI profile is a fleet-only record (`apiKeyItem !== undefined`), matching
 * `packages/cli/src/profiles.ts:ProfileFleetOnlyError`.
 */
export declare class ProfileFleetOnlyError extends Error {
    readonly profile: string;
    readonly code = "ACCOUNTS_FLEET_RUNNER_REQUIRED";
    constructor(profile: string);
}
export interface RawKeychainExecResult {
    status: number;
    stdout: string;
    stderr: string;
    timedOut?: boolean;
}
export type RawKeychainExecFn = (binary: string, args: string[], timeoutMs: number, env: Record<string, string | undefined>) => Promise<RawKeychainExecResult>;
export interface ReadRawKeychainOptions {
    /** Timeout in ms before SIGKILL (default 2000). */
    timeoutMs?: number;
    /** Environment variables passed to the spawned keychain binary (defaults to process.env). */
    env?: Record<string, string | undefined>;
    /** Platform override for testing (defaults to process.platform). */
    platform?: NodeJS.Platform;
    /** Injectable subprocess runner for testing. */
    exec?: RawKeychainExecFn;
    /** Override Linux D-Bus session availability check (primarily for testing). */
    hasLinuxSessionBus?: () => Promise<boolean>;
}
export interface ResolveCliCredentialOptions {
    /** Explicit CLI profile name (beats CANDLE_PROFILE and activeProfile). */
    profile?: string;
    /** Environment variables to inspect (defaults to process.env). */
    env?: Record<string, string | undefined>;
    /** Home directory override when CANDLE_CONFIG_DIR is unset. */
    homedir?: string;
    /** Allow cleartext http:// for private non-loopback hosts when hydrating apiUrl. */
    allowInsecureHttp?: boolean;
    /** Timeout in ms for OS keychain reads (default 2000). */
    keychainTimeoutMs?: number;
    /** Platform override for testing (defaults to process.platform). */
    platform?: NodeJS.Platform;
    /** Injectable raw keychain reader for testing. */
    readKeychain?: (service: string, account: string) => Promise<string | null>;
}
export interface ResolvedCliCredential {
    apiKey: string;
    apiUrl: string;
    profile?: string;
    source: "keychain" | "encrypted-file";
}
export interface StartDeviceAuthOptions {
    /** Base URL of the Candle API (defaults to AUTH_DEFAULT_API_URL). */
    apiUrl?: string;
    /** Allow cleartext http:// for private non-loopback hosts. */
    allowInsecureHttp?: boolean;
    /**
     * Client name shown on `/dev/agent/device` (1..64 chars). Defaults to brand-word-free
     * `agent-sdk/<version>@<hostname>`.
     */
    clientName?: string;
    /** Request single-consent embedded-wallet approval (default true). */
    singleConsent?: boolean;
    /** Request `perps:write` alongside single-consent spot/launch scopes. */
    tradePerps?: boolean;
    /** Optional explicit scope list (overrides default single-consent scopes when provided). */
    scopes?: string[];
    /** Injectable fetch for testing (defaults to global fetch). */
    fetch?: typeof fetch;
    /** Injectable hostname for testing default clientName formatting. */
    hostname?: string;
    /** Injectable clock for computing expiresAt (defaults to Date.now). */
    now?: () => number;
}
export interface DeviceAuthStartResult {
    deviceCode: string;
    userCode: string;
    verificationUri: string;
    verificationUriComplete: string;
    expiresIn: number;
    interval: number;
    expiresAt: number;
    apiUrl: string;
}
export interface DeviceAuthApprovedKey {
    key: string;
    keyPrefix: string;
    scopes: string[];
    embeddedWallet?: "allowed" | "denied";
}
export interface DeviceAuthApprovedResult {
    status: "approved";
    deviceToken: string;
    tokenPrefix: string;
    apiKey: DeviceAuthApprovedKey | null;
    apiKeyError?: string;
}
export type DeviceAuthPollResult = DeviceAuthApprovedResult | {
    status: "pending";
    interval: number;
    lastPolledAt: number;
} | {
    status: "denied";
} | {
    status: "expired";
} | {
    status: "invalid_grant";
};
export interface PollDeviceAuthOptions {
    /** Base URL of the Candle API (defaults to AUTH_DEFAULT_API_URL). */
    apiUrl?: string;
    /** Allow cleartext http:// for private non-loopback hosts. */
    allowInsecureHttp?: boolean;
    /** The opaque deviceCode returned by `startDeviceAuth`. */
    deviceCode: string;
    /** Current poll interval in seconds (default 5). Increased by 5s on RFC 8628 `slow_down`. */
    interval?: number;
    /** Unix ms timestamp of the previous poll attempt, used to preserve pacing across calls. */
    lastPolledAt?: number;
    /** Unix ms timestamp when the device code expires. */
    expiresAt?: number;
    /**
     * Maximum time in ms to keep polling before returning `{ status: "pending" }`.
     * Defaults to 0 (single poll attempt).
     */
    timeoutMs?: number;
    /** Optional AbortSignal to stop polling early. */
    signal?: AbortSignal;
    /** Injectable fetch for testing. */
    fetch?: typeof fetch;
    /** Injectable clock for testing. */
    now?: () => number;
    /** Injectable sleep for testing. */
    sleep?: (ms: number) => Promise<void>;
}
export interface AuthenticateDeviceOptions extends StartDeviceAuthOptions {
    /** Callback invoked once the device code is issued (receives userCode and verification URL). */
    onCode?: (code: DeviceAuthStartResult) => void | Promise<void>;
    /** Optional AbortSignal to cancel waiting for browser approval. */
    signal?: AbortSignal;
    /** Injectable sleep for testing. */
    sleep?: (ms: number) => Promise<void>;
}
export declare function assertAuthTransportSecurity(apiUrl: string, allowInsecureHttp?: boolean): string;
/**
 * Builds a brand-word-free default device client name (`<prefix>/<version>@<host>`, capped at 64
 * chars). If the host portion itself contains a reserved brand word, omits `@<host>` so
 * `POST /api/v1/agent/device/code` never rejects it.
 */
export declare function buildDefaultDeviceClientName(prefix: string, version: string, host?: string): string;
/**
 * Reads a raw generic secret from the OS keychain (`security` on macOS, `secret-tool` on Linux)
 * with a bounded 2s timeout and zero interactive prompts. Never passes secrets on argv.
 * Returns `null` when unavailable, missing, locked, or timed out.
 */
export declare function readRawKeychainSecret(service: string, account: string, options?: ReadRawKeychainOptions): Promise<string | null>;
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
export declare function resolveCliCredential(options?: ResolveCliCredentialOptions): Promise<ResolvedCliCredential | null>;
/**
 * Initiates an RFC 8628 device authorization flow (`POST /api/v1/agent/device/code`).
 * Defaults to `singleConsent: true` and brand-word-free `clientName` `agent-sdk/<ver>@<host>`.
 */
export declare function startDeviceAuth(options?: StartDeviceAuthOptions): Promise<DeviceAuthStartResult>;
/**
 * Polls `POST /api/v1/agent/device/token` once (when `timeoutMs` is 0/omitted) or until approved,
 * terminal RFC 8628 failure, `expiresAt`, or `timeoutMs` elapses. Respects `interval`,
 * `lastPolledAt`, and `slow_down` backoff.
 */
export declare function pollDeviceAuth(options: PollDeviceAuthOptions): Promise<DeviceAuthPollResult>;
/**
 * Runs the full single-consent RFC 8628 device authorization flow end-to-end: starts a code,
 * notifies the caller (or writes instructions to stderr), and polls until approved or terminal.
 */
export declare function authenticateDevice(options?: AuthenticateDeviceOptions): Promise<DeviceAuthApprovedResult>;
//# sourceMappingURL=auth.d.ts.map