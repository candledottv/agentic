import { describe, expect, test } from "bun:test"
import { run } from "../index"
import { createCapture, createRoutedFetch, createTestDeps, jsonResponse } from "../test-support"
import { QUANT_TERMS_VERSION } from "./quant-terms"

const PATH = "/api/v1/agent/quant/terms/accept"
const READ = "/api/v1/agent/quant/terms"

/** `read` answers the terms read; by default it is an API without the route. */
function setup(
  response: () => Response,
  env: Record<string, string> = { CANDLE_API_KEY: "cndl_live_k" },
  read: () => Response = () => jsonResponse(404, {}),
) {
  const stdout = createCapture()
  const stderr = createCapture()
  const routed = createRoutedFetch({ [PATH]: response, [READ]: read })
  const prompts: string[] = []
  const deps = createTestDeps({
    fetch: routed.fetch,
    stdout,
    stderr,
    env: { CANDLE_API_URL: "https://api.test", ...env },
    promptLine: async (text) => {
      prompts.push(text)
      return "accept"
    },
  })
  return { deps, stdout, stderr, routed, prompts }
}

describe("candle quant terms (spec 7.3, 10.1)", () => {
  test("shows the terms, confirms, and records the version over the key route", async () => {
    const f = setup(() => jsonResponse(200, { ok: true }))
    expect(await run(["quant", "terms"], f.deps)).toBe(0)
    expect(f.stdout.text).toContain("https://docs.candle.tv/terms")
    expect(f.stdout.text).toContain(`Accepted Quant's terms ${QUANT_TERMS_VERSION}.`)
    expect(f.prompts).toEqual([`Type accept to accept Quant's terms ${QUANT_TERMS_VERSION}: `])
    const call = f.routed.calls.find((entry) => new URL(entry.url).pathname === PATH)
    expect(call?.init.method).toBe("POST")
    expect(JSON.parse(String(call?.init.body))).toEqual({ version: QUANT_TERMS_VERSION })
    expect((call?.init.headers as Record<string, string>)["x-api-key"]).toBe("cndl_live_k")
  })

  test("--yes skips the prompt; --terms-version sends another date", async () => {
    const f = setup(() => jsonResponse(200, { ok: true }))
    expect(await run(["quant", "terms", "--yes", "--terms-version", "2026-12-01", "--json"], f.deps)).toBe(0)
    expect(JSON.parse(f.stdout.text)).toEqual({ ok: true, version: "2026-12-01" })
    expect(f.prompts).toEqual([])
    expect(f.routed.calls.map((call) => new URL(call.url).pathname)).toEqual([PATH])
    expect(JSON.parse(String(f.routed.calls[0]?.init.body))).toEqual({ version: "2026-12-01" })
  })

  test("a stale version, a route that is off, and no key are each said plainly", async () => {
    let f = setup(() => jsonResponse(400, { code: "terms_version_mismatch" }))
    expect(await run(["quant", "terms", "--yes", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ ok: false, code: "TERMS_VERSION_MISMATCH" })
    f = setup(() => jsonResponse(404, {}))
    expect(await run(["quant", "terms", "--yes", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ ok: false, code: "QUANT_TERMS_UNAVAILABLE" })
    f = setup(() => jsonResponse(200, {}), {})
    expect(await run(["quant", "terms", "--yes", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ ok: false, code: "NO_API_KEY" })
    expect(f.routed.calls).toHaveLength(0)
  })

  const served = {
    version: "2026-12-01",
    termsUrl: "https://docs.candle.tv/terms-next",
    privacyUrl: "https://docs.candle.tv/privacy-next",
    accept: "Type accept to accept Quant's terms 2026-12-01",
  }

  test("shows the API's own terms and sentence, and accepts the version it served", async () => {
    const f = setup(
      () => jsonResponse(200, { ok: true }),
      undefined,
      () => jsonResponse(200, served),
    )
    expect(await run(["quant", "terms"], f.deps)).toBe(0)
    expect(f.stdout.text).toContain(served.termsUrl)
    expect(f.stdout.text).toContain(served.privacyUrl)
    expect(f.prompts).toEqual([`${served.accept}: `])
    expect(f.routed.calls.map((call) => [call.init.method, new URL(call.url).pathname])).toEqual([
      ["GET", READ],
      ["POST", PATH],
    ])
    expect(JSON.parse(String(f.routed.calls[1]?.init.body))).toEqual({ version: served.version })
  })

  test("the served sentence and links reach the terminal without control characters", async () => {
    const f = setup(
      () => jsonResponse(200, { ok: true }),
      undefined,
      () =>
        jsonResponse(200, {
          ...served,
          termsUrl: `${served.termsUrl}\u001b]8;;x\u0007`,
          accept: `\u001b[2J${served.accept}\r`,
        }),
    )
    expect(await run(["quant", "terms"], f.deps)).toBe(0)
    expect(f.prompts).toEqual([` [2J${served.accept} : `])
    expect(f.stdout.text).toContain(`${served.termsUrl} ]8;;x `)
    const shown = [...`${f.stdout.text}${f.prompts.join("")}`].map((c) => c.charCodeAt(0))
    expect(shown.filter((code) => code !== 10 && (code < 32 || (code >= 127 && code <= 159)))).toEqual([])
  })

  test("a version Quant no longer takes is refused once and never swapped for another", async () => {
    const f = setup(
      () => jsonResponse(409, { code: "terms_version_mismatch" }),
      undefined,
      () => jsonResponse(200, served),
    )
    expect(await run(["quant", "terms", "--yes", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ ok: false, code: "TERMS_VERSION_MISMATCH" })
    const posts = f.routed.calls.filter((call) => call.init.method === "POST")
    expect(posts.map((call) => JSON.parse(String(call.init.body)))).toEqual([{ version: served.version }])
  })

  test("an answer that is not Quant's terms records nothing; a failed read is the API's failure", async () => {
    for (const read of [
      () => jsonResponse(200, { ...served, termsUrl: "http://docs.candle.tv/terms" }),
      () => jsonResponse(503, { success: false, error: { code: "UNAVAILABLE", message: "down" } }),
    ]) {
      const f = setup(() => jsonResponse(200, { ok: true }), undefined, read)
      expect(await run(["quant", "terms", "--yes", "--json"], f.deps)).toBe(1)
      expect(f.routed.calls.map((call) => call.init.method)).toEqual(["GET"])
    }
  })

  test("declining records nothing; a bad version is a usage error", async () => {
    const f = setup(() => jsonResponse(200, {}))
    f.deps.promptLine = async () => "no"
    expect(await run(["quant", "terms"], f.deps)).toBe(1)
    expect(await run(["quant", "terms", "--terms-version", "tomorrow"], f.deps)).toBe(2)
    expect(f.routed.calls.map((call) => call.init.method)).toEqual(["GET"])
  })
})
