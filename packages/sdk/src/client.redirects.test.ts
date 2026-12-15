/**
 * SEC-009: a request that carries `x-api-key` never follows a redirect off its own origin, because
 * fetch would forward the key to wherever the Location points. Same-origin redirects (the API's
 * legacy routes) are still followed.
 */
import { describe, expect, test } from "bun:test"
import { CandleClient, CrossOriginRedirectError, keyedRedirectGuard } from "./client"

interface Seen {
  url: string
  init: RequestInit
  request?: Request
}

function stub(respond: (url: string, seen: Seen[]) => Response) {
  const seen: Seen[] = []
  const impl = (async (input: unknown, init?: RequestInit) => {
    const request = input instanceof Request ? input : undefined
    const url = request ? request.url : String(input)
    seen.push({ url, init: init ?? {}, ...(request ? { request } : {}) })
    return respond(url, seen)
  }) as unknown as typeof fetch
  return { seen, impl }
}

const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } })
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })

describe("keyed requests and redirects", () => {
  test("a keyed request redirected to another origin throws, and nothing is sent there", async () => {
    const { seen, impl } = stub((url) =>
      url.startsWith("https://api.candle.tv") ? redirect(302, "https://attacker.example/x") : json({ ok: true }),
    )
    const guarded = keyedRedirectGuard(impl)
    await expect(
      guarded("https://api.candle.tv/api/v1/agent/wallets", { headers: { "x-api-key": "ck_live_secret" } }),
    ).rejects.toBeInstanceOf(CrossOriginRedirectError)
    expect(seen.map((s) => s.url)).toEqual(["https://api.candle.tv/api/v1/agent/wallets"])
    expect(seen[0]?.init.redirect).toBe("manual")
  })

  test("through the client: the call fails and the key never reaches the other origin", async () => {
    const { seen, impl } = stub((url) =>
      url.startsWith("https://api.candle.tv") ? redirect(301, "https://attacker.example/x") : json({ ok: true }),
    )
    const client = new CandleClient({ apiUrl: "https://api.candle.tv", apiKey: "ck_live_secret", fetch: impl })
    await expect(client.getMarket("solana", "Mint111")).rejects.toThrow("another origin")
    expect(seen.every((s) => s.url.startsWith("https://api.candle.tv/"))).toBe(true)
  })

  test("a same-origin redirect is followed with the key; 303 continues as a body-less GET", async () => {
    const { seen, impl } = stub((url) => (url.endsWith("/old") ? redirect(303, "/new") : json({ at: "new" })))
    const guarded = keyedRedirectGuard(impl)
    const res = await guarded("https://api.candle.tv/old", {
      method: "POST",
      headers: { "x-api-key": "ck_live_secret" },
      body: "{}",
    })
    expect(await res.json()).toEqual({ at: "new" })
    expect(seen.map((s) => s.url)).toEqual(["https://api.candle.tv/old", "https://api.candle.tv/new"])
    expect((seen[1]?.init.headers as Record<string, string>)["x-api-key"]).toBe("ck_live_secret")
    expect(seen[1]?.init.method).toBe("GET")
    expect(seen[1]?.init.body).toBeUndefined()
  })

  test("a request without the key is passed through untouched", async () => {
    const { seen, impl } = stub(() => json({ ok: true }))
    const init = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }
    await keyedRedirectGuard(impl)("https://rpc.example/", init)
    expect(seen[0]?.init).toBe(init)
  })

  test("protects Authorization headers against cross-origin redirects with zero leakage", async () => {
    const { seen, impl } = stub((url) =>
      url.startsWith("https://data.candle.tv") ? redirect(302, "https://attacker.example/steal") : json({ ok: true }),
    )
    const guarded = keyedRedirectGuard(impl)
    await expect(
      guarded("https://data.candle.tv/v1/signals", { headers: { Authorization: "Bearer cndl_live_secret" } }),
    ).rejects.toBeInstanceOf(CrossOriginRedirectError)
    expect(seen.map((s) => s.url)).toEqual(["https://data.candle.tv/v1/signals"])
    expect(seen[0]?.init.redirect).toBe("manual")
  })

  test("protects effective headers on Request objects and init overrides", async () => {
    // 1. Request carrying Authorization (no init)
    const r1 = stub((url) =>
      url.startsWith("https://api.candle.tv") ? redirect(302, "https://other.example/x") : json({ ok: true }),
    )
    await expect(
      keyedRedirectGuard(r1.impl)(
        new Request("https://api.candle.tv/v1/me", { headers: { authorization: "Bearer cndl_live_1" } }),
      ),
    ).rejects.toBeInstanceOf(CrossOriginRedirectError)
    expect(r1.seen.map((s) => s.url)).toEqual(["https://api.candle.tv/v1/me"])
    expect(r1.seen[0]?.request?.redirect).toBe("manual")

    // 2. Request carrying x-api-key (no init) follows same-origin 303 as GET and preserves header
    const r2 = stub((url) => (url.endsWith("/old") ? redirect(303, "/new") : json({ ok: true })))
    const res2 = await keyedRedirectGuard(r2.impl)(
      new Request("https://api.candle.tv/old", {
        method: "POST",
        headers: { "x-api-key": "cndl_live_2" },
        body: "{}",
      }),
    )
    expect(await res2.json()).toEqual({ ok: true })
    expect(r2.seen.map((s) => s.url)).toEqual(["https://api.candle.tv/old", "https://api.candle.tv/new"])
    expect(r2.seen[1]?.request?.method).toBe("GET")
    expect(r2.seen[1]?.request?.headers.get("x-api-key")).toBe("cndl_live_2")

    // 3. Unauthenticated Request + init.headers adding x-api-key -> guarded
    const r3 = stub((url) =>
      url.startsWith("https://api.candle.tv") ? redirect(307, "https://other.example/y") : json({ ok: true }),
    )
    await expect(
      keyedRedirectGuard(r3.impl)(new Request("https://api.candle.tv/v1/me"), {
        headers: new Headers({ "X-API-Key": "cndl_live_3" }),
      }),
    ).rejects.toBeInstanceOf(CrossOriginRedirectError)
    expect(r3.seen).toHaveLength(1)

    // 4. Authenticated Request + init.headers replacing headers without credentials -> passes through
    const r4 = stub(() => json({ ok: true }))
    const req4 = new Request("https://api.candle.tv/public", { headers: { authorization: "Bearer cndl_live_4" } })
    const init4: RequestInit = { headers: { accept: "application/json" } }
    await keyedRedirectGuard(r4.impl)(req4, init4)
    expect(r4.seen[0]?.request).toBe(req4)
    expect(r4.seen[0]?.init).toBe(init4)
  })

  test("preserves explicit redirect: error and redirect: manual modes for Data refusal and signed downloads", async () => {
    const errStub = stub(() => redirect(302, "/same-origin"))
    const errInit: RequestInit = { redirect: "error", headers: { "x-api-key": "cndl_live_secret" } }
    await expect(keyedRedirectGuard(errStub.impl)("https://api.hacc.fun/v1/signals", errInit)).rejects.toThrow(
      "refused",
    )
    // Passed straight through as redirect: "error" and never followed even on same-origin.
    expect(errStub.seen).toHaveLength(1)
    expect(errStub.seen[0]?.init).toBe(errInit)

    const crossErrStub = stub(() => redirect(302, "https://attacker.example/x"))
    await expect(
      keyedRedirectGuard(crossErrStub.impl)("https://api.hacc.fun/v1/signals", {
        redirect: "error",
        headers: { authorization: "Bearer cndl_live_secret" },
      }),
    ).rejects.toBeInstanceOf(CrossOriginRedirectError)
    expect(crossErrStub.seen).toHaveLength(1)

    const manualStub = stub(() => redirect(302, "https://storage.signed.example/file.parquet"))
    const manualInit: RequestInit = { redirect: "manual", headers: { authorization: "Bearer cndl_live_secret" } }
    const manualRes = await keyedRedirectGuard(manualStub.impl)("https://api.hacc.fun/v1/datasets/file", manualInit)
    // Manual redirect response returned to caller so signed-download path can fetch without credentials.
    expect(manualStub.seen).toHaveLength(1)
    expect(manualStub.seen[0]?.init).toBe(manualInit)
    expect(manualRes.status).toBe(302)
    expect(manualRes.headers.get("location")).toBe("https://storage.signed.example/file.parquet")
  })
})
