import { describe, expect, test } from "bun:test"
import { executeCloseEmpty } from "./close-empty-tool"
import type { FetchLike } from "./orchestrate"

const cfg = { apiUrl: "https://api.test", apiKey: "cndl_live_key" }
const EMBEDDED = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"
const OTHER = "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL"
const ACCOUNT = "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"
const JOBS = "/api/v1/agent/wallets/embedded/close-empty/jobs/"
const PREVIEW = "/api/v1/agent/wallets/embedded/close-empty/preview"
const CLOSE = "/api/v1/agent/wallets/embedded/close-empty"

function api(answers: { job?: Response; previewWallet?: string; accounts?: string[]; close?: () => Response }) {
  const paths: string[] = []
  const fetch = (async (input: string, init?: RequestInit) => {
    const path = new URL(input).pathname
    paths.push(`${init?.method ?? "GET"} ${path}`)
    if (path.startsWith(JOBS))
      return (
        answers.job ??
        Response.json({ success: false, error: { code: "JOB_NOT_FOUND", message: "none" } }, { status: 404 })
      )
    if (path === "/api/v1/agent/wallets/embedded")
      return Response.json({ success: true, wallets: { solana: { address: EMBEDDED }, evm: null } })
    if (path === PREVIEW)
      return Response.json({
        success: true,
        wallet: answers.previewWallet ?? EMBEDDED,
        accounts: (answers.accounts ?? [ACCOUNT]).map((account) => ({ account, lamports: "2039280" })),
      })
    if (path === CLOSE) return answers.close ? answers.close() : Response.json({ success: true, closed: [ACCOUNT] })
    throw new Error(`unexpected ${path}`)
  }) as unknown as FetchLike
  return { fetch, paths }
}

describe("candle_close_empty_accounts", () => {
  test("a named id that already ran answers with its report, and nothing is closed again", async () => {
    const a = api({ job: Response.json({ success: true, state: "done", closed: [ACCOUNT] }) })
    const result = await executeCloseEmpty({ clientTradeId: "c-1" }, cfg, a.fetch)
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.text)).toEqual({ success: true, state: "done", closed: [ACCOUNT], clientTradeId: "c-1" })
    expect(a.paths).toEqual([`GET ${JOBS}c-1`])
  })

  test("any other answer to the job read is relayed, and nothing is closed", async () => {
    const refused = { success: false, error: { code: "SCOPE_MISSING", message: "The key needs swap:write." } }
    const a = api({ job: Response.json(refused, { status: 403 }) })
    const result = await executeCloseEmpty({ clientTradeId: "c-1" }, cfg, a.fetch)
    expect(result.isError).toBe(true)
    expect(JSON.parse(result.text)).toEqual(refused)
    expect(a.paths).toEqual([`GET ${JOBS}c-1`])
  })

  test("a preview that names another wallet is refused before anything is closed", async () => {
    const a = api({ previewWallet: OTHER })
    const result = await executeCloseEmpty({}, cfg, a.fetch)
    expect(JSON.parse(result.text).error.code).toBe("INVALID_RESPONSE")
    expect(a.paths).not.toContain(`POST ${CLOSE}`)
  })

  test("nothing empty means nothing sent to close", async () => {
    const a = api({ accounts: [] })
    const result = await executeCloseEmpty({}, cfg, a.fetch)
    expect(JSON.parse(result.text).status).toBe("nothing_to_close")
    expect(a.paths).not.toContain(`POST ${CLOSE}`)
  })

  test("a lost close answer gives the id to retry with; the retry reads the job before closing anything", async () => {
    const lost = api({
      close: () => {
        throw new Error("socket hang up")
      },
    })
    const result = await executeCloseEmpty({}, cfg, lost.fetch)
    const body = JSON.parse(result.text)
    expect(body.error.code).toBe("MCP_TRANSPORT")
    expect(body.clientTradeId).toMatch(/^close-[0-9a-f-]{36}$/)
    expect(body.error.message).toContain(`THIS SAME clientTradeId ("${body.clientTradeId}")`)
    const retry = api({ job: Response.json({ success: true, state: "done" }) })
    await executeCloseEmpty({ clientTradeId: body.clientTradeId }, cfg, retry.fetch)
    expect(retry.paths).toEqual([`GET ${JOBS}${body.clientTradeId}`])
  })

  test("no key is refused and nothing is sent", async () => {
    const a = api({})
    const result = await executeCloseEmpty({}, { apiUrl: cfg.apiUrl }, a.fetch)
    expect(result.isError).toBe(true)
    expect(a.paths).toEqual([])
  })
})
