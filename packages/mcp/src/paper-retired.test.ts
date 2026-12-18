import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { PassThrough } from "node:stream"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { jsonAsksForPaper, PAPER_RETIRED, paperIsOff } from "./paper-retired"
import { PAPER_OFF, PAPER_ON, paperCases } from "./paper-retired.fixture"
import { paperGuardedStdin, runStdioServer } from "./server"

describe("the paper rule", () => {
  test("matches the tree on 4000 seeded bodies, in every type, spelling, place and duplicate", () => {
    const cases = paperCases(20261217, 4000)
    for (const c of cases) {
      expect([c.text, jsonAsksForPaper(c.text, true), jsonAsksForPaper(c.text)]).toEqual([c.text, c.deep, c.shallow])
    }
    expect(cases.filter((c) => c.duplicate).length).toBeGreaterThan(100)
    expect(cases.filter((c) => c.deep && !c.shallow).length).toBeGreaterThan(100)
    expect(cases.filter((c) => !c.deep).length).toBeGreaterThan(500)
  })

  test("only an explicit no is a no", () => {
    for (const raw of PAPER_OFF) expect([raw, paperIsOff(JSON.parse(raw))]).toEqual([raw, true])
    for (const raw of PAPER_ON) expect([raw, paperIsOff(JSON.parse(raw))]).toEqual([raw, false])
    expect(paperIsOff(undefined)).toBe(true)
  })

  test("text that is not JSON asks for nothing: its handler refuses it", () => {
    for (const text of [`{"paper":true`, "paper=true", `{"paper":tru}`, ""])
      expect(jsonAsksForPaper(text, true)).toBe(false)
  })
})

describe("the local server over stdio", () => {
  const realFetch = globalThis.fetch
  let fetched: string[] = []
  let stdin: PassThrough
  let lines: string[]
  let waiting: Map<number, (message: Record<string, unknown>) => void>
  let running: Promise<void>

  beforeEach(async () => {
    fetched = []
    globalThis.fetch = (async (url: string | URL | Request) => {
      fetched.push(String(url))
      return Response.json({ success: false, error: { code: "UNAUTHORIZED", message: "test" } }, { status: 401 })
    }) as typeof fetch
    stdin = new PassThrough()
    const stdout = new PassThrough()
    lines = []
    waiting = new Map()
    let pending = ""
    stdout.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8")
      for (let end = pending.indexOf("\n"); end !== -1; end = pending.indexOf("\n")) {
        const line = pending.slice(0, end)
        pending = pending.slice(end + 1)
        lines.push(line)
        const message = JSON.parse(line) as Record<string, unknown>
        waiting.get(message.id as number)?.(message)
      }
    })
    const transport = new StdioServerTransport(paperGuardedStdin(stdin, stdout), stdout)
    running = runStdioServer({ CANDLE_API_URL: "https://api.test", CANDLE_API_KEY: "cndl_live_test" }, transport)
    await rpc(0, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "paper-test", version: "1" },
    })
  })

  afterEach(async () => {
    globalThis.fetch = realFetch
    stdin.end()
    await Promise.race([running, new Promise((resolve) => setTimeout(resolve, 50))])
  })

  function rpc(id: number, method: string, params: unknown): Promise<Record<string, unknown>> {
    return rpcText(id, JSON.stringify({ jsonrpc: "2.0", id, method, params }))
  }

  function rpcText(id: number, line: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no answer to ${line}`)), 5000)
      waiting.set(id, (message) => {
        clearTimeout(timer)
        resolve(message)
      })
      stdin.write(`${line}\n`)
    })
  }

  const code = (message: Record<string, unknown>) => {
    const result = message.result as { isError?: boolean; content?: { text: string }[] } | undefined
    try {
      return JSON.parse(result?.content?.[0]?.text ?? "null")?.error?.code
    } catch {
      return undefined
    }
  }

  test("refuses every seeded case that asks for paper on candle_trade and candle_swap, before any request", async () => {
    let id = 1
    for (const c of paperCases(7, 300, true)) {
      for (const name of ["candle_trade", "candle_swap"]) {
        fetched = []
        const n = id++
        const line = `{"jsonrpc":"2.0","id":${n},"method":"tools/call","params":{"name":"${name}","arguments":${c.text}}}`
        const answer = await rpcText(n, line)
        expect([c.text, name, code(answer) === PAPER_RETIRED]).toEqual([c.text, name, c.deep])
        if (c.deep) expect(fetched).toEqual([])
      }
    }
  })

  test("a duplicated key is refused in either order, and an explicit no reaches the API", async () => {
    const trade = `"mint":"M1nt1111111111111111111111111111","side":"buy","amount":"0.5"`
    for (const [n, args] of [
      [1, `{${trade},"paper":true,"paper":false}`],
      [2, `{${trade},"paper":false,"paper":true}`],
      [3, `{${trade},"paper":false,"p\\u0061per":"1"}`],
    ] as const) {
      fetched = []
      const answer = await rpcText(
        n,
        JSON.stringify({ jsonrpc: "2.0", id: n, method: "tools/call" }).replace(
          /}$/,
          `,"params":{"name":"candle_trade","arguments":${args}}}`,
        ),
      )
      expect([args, code(answer)]).toEqual([args, PAPER_RETIRED])
      expect(fetched).toEqual([])
    }
    for (const [n, paper] of [
      [4, false],
      [5, "0"],
    ] as const) {
      fetched = []
      const answer = await rpc(n, "tools/call", {
        name: "candle_trade",
        arguments: { mint: "M1nt1111111111111111111111111111", side: "buy", amount: "0.5", paper },
      })
      expect(code(answer)).not.toBe(PAPER_RETIRED)
      expect(fetched).toContain("https://api.test/api/v1/markets/solana/M1nt1111111111111111111111111111")
    }
  })

  test("Candle Data tools are not read: their arguments are queries, never a request to act", async () => {
    const answer = await rpc(1, "tools/call", {
      name: "candle_lab_replay",
      arguments: { strategy: { paper: true }, paper: true },
    })
    expect(code(answer)).not.toBe(PAPER_RETIRED)
  })
})
