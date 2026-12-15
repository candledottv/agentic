/**
 * Env-backed config for talking to the Candle REST API.
 *
 * `CANDLE_API_URL` defaults to production. This package is published to npm and installed by
 * strangers via `npx`, so the default has to be the endpoint that works on a machine that has
 * never run this repo. It used to default to `http://localhost:3001`, which was right while the
 * only way to run this server was from a monorepo checkout and wrong the moment it shipped: every
 * registry install would have pointed at a dev server that isn't running. Point `CANDLE_API_URL`
 * at localhost explicitly when developing against a local API.
 *
 * `CANDLE_AGENT_API_KEY` is optional here: the read-only tools (get_market, get_feed,
 * get_agent_profile) don't need one, and `buildRequest` in tools.ts is what throws a clear error
 * for the write tools (launch, report) when it's missing.
 */

import { assertApiKeySources, hasApiKeyFile, readApiKeyFile } from "./api-key-file"
import { SERVER_VERSION } from "./version"
export interface RequestConfig {
  apiUrl: string
  apiKey?: string
}

// The ALPHA deployment (2026-08-23): production api.candle.tv does not serve /api/v1 yet.
// Flip to https://api.candle.tv at GA with a version bump; see packages/cli/src/client.ts.
export const DEFAULT_API_URL = "https://api.alpha.candle.tv"

/** Loopback, where cleartext never leaves the machine. `URL.hostname` keeps brackets on IPv6
 * literals; the whole 127.0.0.0/8 block counts, not just 127.0.0.1. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === "localhost" || host.endsWith(".localhost")) return true
  if (host === "::1" || host === "[::1]") return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/**
 * Refuse an API base URL that would put the agent key on the wire in the clear.
 *
 * Every write tool sends `x-api-key`, and this server's URL comes from an environment variable set
 * in an MCP host's config file, which is exactly the kind of value that gets copied between
 * machines with its scheme left wrong. Loopback needs no opt-in, since developing against a local
 * API is the documented case; anything else needs `CANDLE_ALLOW_INSECURE_HTTP`, the same escape
 * hatch the CLI uses under the same name.
 *
 * Throws at startup rather than per call: a server that cannot reach its API securely should fail
 * where the operator is looking, not once per tool invocation.
 */
/**
 * Whether `hostname` is on a private network, i.e. somewhere cleartext stays inside a LAN or a
 * container host instead of crossing the public internet.
 *
 * This is what BOUNDS the insecure-HTTP escape hatch rather than merely describing it. The hatch
 * exists for one shape, a devcontainer reaching its host (`http://host.docker.internal:3000`), and
 * that shape is always private. Letting the same opt-in also cover a public address is what turns
 * a dev convenience into an API key read off the wire by anyone on the path, so the flag no longer
 * reaches those at all: a cleartext public URL is refused with or without it.
 *
 * Names as well as literals, because the documented case IS a name: `host.docker.internal` never
 * appears as an IP in the URL. A single-label host is included for the same reason it cannot be a
 * public FQDN.
 *
 * Deliberately excluded: 100.64.0.0/10 (carrier-grade NAT) is not "your network" in any sense a
 * developer controls, so it gets no more trust than the public internet.
 */
function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  // A single-label name has no public DNS answer, so it can only be resolved locally.
  if (!host.includes(".") && !host.includes(":")) return true
  if (/\.(local|internal|home\.arpa)$/.test(host)) return true
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true
  return /^fe[89ab][0-9a-f]:/.test(host)
}

function assertTransportSecurity(apiUrl: string, env: Record<string, string | undefined>): void {
  let parsed: URL
  try {
    parsed = new URL(apiUrl)
  } catch {
    throw new Error(`CANDLE_API_URL is not a valid URL: ${JSON.stringify(apiUrl)}`)
  }
  if (parsed.protocol === "https:") return
  if (parsed.protocol !== "http:") {
    throw new Error(`CANDLE_API_URL must be http or https, got ${parsed.protocol.replace(":", "")}`)
  }
  if (isLoopbackHost(parsed.hostname)) return
  if (env.CANDLE_ALLOW_INSECURE_HTTP?.trim() && isPrivateHost(parsed.hostname)) return
  throw new Error(
    `Refusing to send credentials in the clear to ${parsed.origin}. Set CANDLE_API_URL to an https:// ` +
      (isPrivateHost(parsed.hostname)
        ? "URL, or set CANDLE_ALLOW_INSECURE_HTTP=1 if this really is a trusted local endpoint."
        : "URL. CANDLE_ALLOW_INSECURE_HTTP does not apply here: it covers private networks only, " +
          "and this is a public address."),
  )
}

/** The statuses fetch would follow, the ones that carry a Location to go to. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

/** A keyed request was redirected to another origin; the key was not sent there. */
export class CrossOriginRedirectError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`The API at ${from} redirected to ${to}, another origin. Not followed, so the API key was not sent there.`)
    this.name = "CrossOriginRedirectError"
  }
}

type GuardableFetch<R> = (url: string, init?: RequestInit) => Promise<R>

/**
 * BE-3919: every request this server makes to the Candle API names its client, so the API can tell
 * MCP traffic from the CLI, SDK, web and raw callers when it measures trade latency by surface. A
 * label, not a credential: the API records it and decides nothing on it. The hosted connector
 * replaces it with `mcp-hosted/<version>` on the requests it dispatches.
 */
export const CLIENT_SURFACE_HEADER = "x-candle-client"
export const MCP_CLIENT_SURFACE = `mcp/${SERVER_VERSION}`

/** `headers` with the client label added unless already set, in the shape it came in. */
function withClientHeader(headers: RequestInit["headers"]): RequestInit["headers"] {
  if (headers === undefined || headers === null) return { [CLIENT_SURFACE_HEADER]: MCP_CLIENT_SURFACE }
  if (headers instanceof Headers) {
    const copy = new Headers(headers)
    if (!copy.has(CLIENT_SURFACE_HEADER)) copy.set(CLIENT_SURFACE_HEADER, MCP_CLIENT_SURFACE)
    return copy
  }
  if (Array.isArray(headers)) {
    if (headers.some(([key]) => key.toLowerCase() === CLIENT_SURFACE_HEADER)) return headers
    return [...headers, [CLIENT_SURFACE_HEADER, MCP_CLIENT_SURFACE]]
  }
  const record = headers as Record<string, string>
  if (Object.keys(record).some((key) => key.toLowerCase() === CLIENT_SURFACE_HEADER)) return record
  return { ...record, [CLIENT_SURFACE_HEADER]: MCP_CLIENT_SURFACE }
}

/**
 * Wraps a fetch so a request to the configured API's origin carries the client label. `apiUrl` is
 * read per request (the config can change between calls); a request to any other origin, such as
 * Hyperliquid, passes through untouched.
 */
export function withClientSurface<R>(doFetch: GuardableFetch<R>, apiUrl: () => string | undefined): GuardableFetch<R> {
  return (url, init) => {
    let labelled = false
    try {
      const api = apiUrl()
      labelled = api !== undefined && new URL(url).origin === new URL(api).origin
    } catch {
      labelled = false
    }
    return labelled ? doFetch(url, { ...init, headers: withClientHeader(init?.headers) }) : doFetch(url, init)
  }
}

/**
 * Wraps a fetch so a request that carries `x-api-key` or `Authorization` (including effective
 * headers on `Request` objects and `RequestInit` overrides) never follows a redirect off its own
 * origin. Explicit `redirect: "error"` and `redirect: "manual"` modes pass through untouched so
 * Candle Data's redirect refusal and manual signed-download flow keep their exact semantics.
 * For default (`"follow"`) keyed requests, every hop goes out with `redirect: "manual"`: a
 * Location on the same origin is re-issued with the same headers (303, and 301/302 after POST,
 * continue as a body-less GET), and any other origin throws {@link CrossOriginRedirectError}
 * without a request being made to it. Requests without credentials pass through untouched.
 */
export function keyedRedirectGuard<R extends { status: number }>(doFetch: GuardableFetch<R>): GuardableFetch<R> {
  return async (url, init) => {
    const reqInput = (url as unknown) instanceof Request ? (url as unknown as Request) : undefined
    const effectiveRedirect = init?.redirect ?? (reqInput ? reqInput.redirect : "follow")
    if (effectiveRedirect === "manual") return doFetch(url, init)

    const effectiveHeaders =
      init?.headers !== undefined ? new Headers(init.headers) : reqInput ? new Headers(reqInput.headers) : undefined
    if (!effectiveHeaders || (!effectiveHeaders.has("x-api-key") && !effectiveHeaders.has("authorization"))) {
      return doFetch(url, init)
    }

    if (effectiveRedirect === "error") {
      const response = await doFetch(url, init)
      const headers = (response as { headers?: { get?: (name: string) => string | null } }).headers
      const location = REDIRECT_STATUSES.has(response.status) ? headers?.get?.("location") : null
      if (location) {
        const from = new URL(reqInput ? reqInput.url : String(url))
        const target = new URL(location, from)
        if (target.origin !== from.origin) throw new CrossOriginRedirectError(from.origin, target.origin)
        throw new Error(`Redirect from ${from.href} to ${target.href} refused (redirect: "error").`)
      }
      return response
    }

    if (reqInput) {
      const firstReq = new Request(reqInput, { ...init, redirect: "manual" })
      const originalUrl = firstReq.url
      let currentReq = firstReq
      let currentMethod = currentReq.method.toUpperCase()
      let retryBody: ArrayBuffer | undefined
      for (let hops = 0; ; hops++) {
        const cloneForRetry =
          hops === 0 && currentMethod !== "GET" && currentMethod !== "HEAD" && currentReq.body !== null
            ? currentReq.clone()
            : null
        const response = await (doFetch as unknown as (input: Request) => Promise<R>)(currentReq)
        const headers = (response as { headers?: { get?: (name: string) => string | null } }).headers
        const location = REDIRECT_STATUSES.has(response.status) ? headers?.get?.("location") : null
        if (!location) return response
        const from = new URL(currentReq.url)
        const target = new URL(location, from)
        if (target.origin !== from.origin) throw new CrossOriginRedirectError(from.origin, target.origin)
        if (hops >= MAX_REDIRECTS) throw new Error(`More than ${MAX_REDIRECTS} redirects from ${originalUrl}`)
        const switchToGet =
          (response.status === 303 && currentMethod !== "GET" && currentMethod !== "HEAD") ||
          ((response.status === 301 || response.status === 302) && currentMethod === "POST")
        if (switchToGet) {
          currentMethod = "GET"
          retryBody = undefined
        } else if (cloneForRetry !== null && retryBody === undefined) {
          retryBody = await cloneForRetry.arrayBuffer()
        }
        currentReq = new Request(target.href, {
          method: currentMethod,
          headers: effectiveHeaders,
          ...(retryBody !== undefined ? { body: retryBody } : {}),
          signal: currentReq.signal,
          redirect: "manual",
        })
      }
    }

    let current = String(url)
    let next: RequestInit = { ...init, redirect: "manual" }
    for (let hops = 0; ; hops++) {
      const response = await doFetch(current, next)
      const headers = (response as { headers?: { get?: (name: string) => string | null } }).headers
      const location = REDIRECT_STATUSES.has(response.status) ? headers?.get?.("location") : null
      if (!location) return response
      const from = new URL(current)
      const target = new URL(location, from)
      if (target.origin !== from.origin) throw new CrossOriginRedirectError(from.origin, target.origin)
      if (hops >= MAX_REDIRECTS) throw new Error(`More than ${MAX_REDIRECTS} redirects from ${url}`)
      const method = (next.method ?? "GET").toUpperCase()
      if (
        (response.status === 303 && method !== "GET" && method !== "HEAD") ||
        ((response.status === 301 || response.status === 302) && method === "POST")
      ) {
        next = { ...next, method: "GET", body: undefined }
      }
      current = target.href
    }
  }
}

/**
 * `env` is a parameter rather than a direct `process.env` read so an in-process host can pass the
 * environment it means. `candle mcp` runs this server inside its own process having stripped every
 * inherited credential, and reading the ambient environment here would hand back exactly the
 * variables that strip removed. Defaults to `process.env` for the published bin, which has no
 * other source.
 */
export function resolveConfig(env: Record<string, string | undefined> = process.env): RequestConfig {
  assertApiKeySources(env)
  const fileKey = hasApiKeyFile(env) ? readApiKeyFile(env.CANDLE_API_KEY_FILE ?? "") : undefined
  const apiUrl = env.CANDLE_API_URL?.trim() || DEFAULT_API_URL
  assertTransportSecurity(apiUrl, env)
  // CANDLE_API_KEY is the CLI's variable for the same credential; accept it as an alias so the
  // public install docs teach ONE name per credential. The MCP's own name keeps precedence.
  const apiKey = fileKey ?? (env.CANDLE_AGENT_API_KEY?.trim() || env.CANDLE_API_KEY?.trim())
  return apiKey ? { apiUrl, apiKey } : { apiUrl }
}
