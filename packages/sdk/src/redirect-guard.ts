/**
 * Cross-origin redirect protection for credentialed requests (`x-api-key` and `Authorization`).
 *
 * Dependency-free leaf module shared by `CandleClient` and `createCandleDataClient`.
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5
const CREDENTIAL_HEADERS = ["x-api-key", "authorization"] as const

export class CrossOriginRedirectError extends Error {
  constructor(
    readonly from: string,
    readonly to: string,
  ) {
    super(`The API at ${from} redirected to ${to}, another origin. Not followed, so the API key was not sent there.`)
    this.name = "CrossOriginRedirectError"
  }
}

function hasCredentialHeader(headers: Headers | undefined): boolean {
  if (!headers) return false
  for (const name of CREDENTIAL_HEADERS) {
    if (headers.has(name)) return true
  }
  return false
}

/**
 * Wraps fetch so a request that carries `x-api-key` or `Authorization` (including effective headers
 * on `Request` objects and `RequestInit` overrides) never follows a redirect off its own origin.
 *
 * Explicit `redirect: "error"` and `redirect: "manual"` modes are passed through untouched so
 * Candle Data's redirect refusal and manual signed-download flow keep their exact semantics.
 *
 * For default (`"follow"`) keyed requests, every hop goes out with `redirect: "manual"`: a
 * Location on the same origin is re-issued with the same headers (303, and 301/302 after POST,
 * continue as a body-less GET), and any other origin throws {@link CrossOriginRedirectError}
 * without a request being made to it. Requests without credentials pass through untouched.
 */
export function keyedRedirectGuard(doFetch: typeof fetch): typeof fetch {
  const guarded = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const effectiveRedirect = init?.redirect ?? (input instanceof Request ? input.redirect : "follow")
    if (effectiveRedirect === "manual") {
      return doFetch(input, init)
    }

    const effectiveHeaders =
      init?.headers !== undefined
        ? new Headers(init.headers)
        : input instanceof Request
          ? new Headers(input.headers)
          : undefined
    if (!hasCredentialHeader(effectiveHeaders)) {
      return doFetch(input, init)
    }

    if (effectiveRedirect === "error") {
      const response = await doFetch(input, init)
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers?.get?.("location") : null
      if (location) {
        const from = new URL(input instanceof Request ? input.url : input.toString())
        const target = new URL(location, from)
        if (target.origin !== from.origin) throw new CrossOriginRedirectError(from.origin, target.origin)
        throw new Error(`Redirect from ${from.href} to ${target.href} refused (redirect: "error").`)
      }
      return response
    }

    if (input instanceof Request) {
      const firstReq = new Request(input, { ...init, redirect: "manual" })
      const originalUrl = firstReq.url
      let currentReq = firstReq
      let currentMethod = currentReq.method.toUpperCase()
      let retryBody: ArrayBuffer | undefined
      for (let hops = 0; ; hops++) {
        const cloneForRetry =
          hops === 0 && currentMethod !== "GET" && currentMethod !== "HEAD" && currentReq.body !== null
            ? currentReq.clone()
            : null
        const response = await doFetch(currentReq)
        const location = REDIRECT_STATUSES.has(response.status) ? response.headers?.get?.("location") : null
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

    const url = input.toString()
    let current = url
    let next: RequestInit = { ...init, redirect: "manual" }
    for (let hops = 0; ; hops++) {
      const response = await doFetch(current, next)
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers?.get?.("location") : null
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
  return guarded as typeof fetch
}
