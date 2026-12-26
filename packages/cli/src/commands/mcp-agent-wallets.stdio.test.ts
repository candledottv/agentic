/**
 * Surface roles 3b: `candle mcp`'s agent-wallet runner behind the local server on a real stdio
 * transport. Every line the server writes and every command the runner starts lands in one ordered
 * log, so "before" below is an order of events, not a race.
 */
import { describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import { PassThrough, Writable } from "node:stream"
import type { StdioServerTransport as Stdio } from "@modelcontextprotocol/sdk/server/stdio.js"
import { paperGuardedStdin, runStdioServer } from "../../../mcp/src/server"
import type { CommandContext } from "../deps"
import { tempDirs } from "../temp-dirs.test-support"
import { createCapture, createTestDeps } from "../test-support"
import { type AgentWalletExecute, agentWalletRunner } from "./mcp-agent-wallets"

// The CLI pins its own copy of the MCP SDK; the server runs on packages/mcp's, so its transport does too.
const { StdioServerTransport } = createRequire(new URL("../../../mcp/src/server.ts", import.meta.url))(
  "@modelcontextprotocol/sdk/server/stdio.js",
) as { StdioServerTransport: typeof Stdio }

const tempDir = tempDirs()

const HOOD = `0x${"a".repeat(40)}`
const TOKEN = `0x${"1".repeat(40)}`

function server(hold: string[] = []) {
  const log: string[] = []
  const answers = new Map<number, Record<string, unknown>>()
  const held = new Set(hold)
  const waiting = new Map<string, () => void>()
  const onAnswer = new Map<number, () => void>()
  const execute: AgentWalletExecute = async (_tool, argv, ctx) => {
    const id = argv[argv.indexOf("--client-trade-id") + 1] as string
    log.push(`run ${id}`)
    if (held.has(id)) await new Promise<void>((resolve) => waiting.set(id, resolve))
    ctx.deps.stdout.write(`${JSON.stringify({ ok: true, id })}\n`)
    return 0
  }
  const release = (id: string) => {
    held.delete(id)
    waiting.get(id)?.()
  }
  const stdin = new PassThrough()
  let broken = false
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      if (broken) return callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const message = JSON.parse(line) as Record<string, unknown>
        const params = message.params as Record<string, unknown> | undefined
        if (message.method === "notifications/progress")
          log.push(`progress ${String(params?.progressToken)} ${String(params?.progress)} ${String(params?.message)}`)
        else if (typeof message.id === "number") {
          answers.set(message.id, message)
          log.push(`answer ${message.id}`)
          onAnswer.get(message.id)?.()
        }
      }
      callback()
    },
  })
  const deps = createTestDeps({
    fetch: (async (input: string | URL | Request) => {
      throw new Error(`Unexpected ${String(input)}`)
    }) as unknown as typeof fetch,
    env: { CANDLE_API_KEY: "bound-key" },
    stdout: createCapture(),
    stderr: createCapture(),
  })
  const ctx: CommandContext = { deps, json: true, apiUrl: "https://api.example.test", verifyAccount: false }
  const input = paperGuardedStdin(stdin, stdout)
  const running = runStdioServer(
    { CANDLE_API_URL: "https://api.test" },
    new StdioServerTransport(input, stdout) as unknown as Parameters<typeof runStdioServer>[1],
    { runner: agentWalletRunner(ctx, execute) },
    input,
    stdout,
  ).then(() => {
    log.push("ended")
  })
  const send = (...messages: Record<string, unknown>[]) =>
    stdin.write(messages.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""))
  send({
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "3b", version: "1" } },
  })
  const buy = (id: number, clientTradeId: string, progressToken?: string) =>
    send({
      id,
      method: "tools/call",
      params: {
        name: "candle_trade",
        arguments: { wallet: HOOD, mint: TOKEN, side: "buy", amount: "0.01", clientTradeId },
        ...(progressToken ? { _meta: { progressToken } } : {}),
      },
    })
  const until = async (event: string) => {
    for (let turn = 0; turn < 200 && !log.includes(event); turn += 1) await new Promise((r) => setTimeout(r, 2))
    expect(log).toContain(event)
  }
  const body = (id: number) =>
    JSON.parse(((answers.get(id)?.result as { content: { text: string }[] }).content[0]?.text ?? "{}") as string)
  /** The client's reader goes: every later write fails, as a write to a closed pipe does. */
  const breakOutput = () => {
    broken = true
  }
  return { log, answers, onAnswer, release, send, buy, until, body, stdin, running, breakOutput }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

describe("3b invariant 5: the client's input ending", () => {
  test("cancels every agent-wallet call still waiting; the running one answers before the run ends", async () => {
    const io = server(["a"])
    io.buy(1, "a")
    await io.until("run a")
    io.buy(2, "b")
    io.buy(3, "c")
    await settle()
    io.stdin.end()
    await io.until("answer 3")
    expect(io.body(2)).toMatchObject({ ok: false, code: "CANCELLED", clientTradeId: "b" })
    expect(io.body(3)).toMatchObject({ ok: false, code: "CANCELLED", clientTradeId: "c" })
    io.release("a")
    await io.running
    expect(io.body(1)).toMatchObject({ ok: true, id: "a" })
    expect(io.log.filter((event) => event.startsWith("run "))).toEqual(["run a"])
    expect(io.log.at(-1)).toBe("ended")
  })
})

describe("3b invariant 5: the client's reader gone with its input", () => {
  test("a write that fails ends the run once the running call returns; the waiting one never runs", async () => {
    const io = server(["a"])
    io.buy(1, "a", "t1")
    await io.until("run a")
    io.buy(2, "b")
    await settle()
    io.breakOutput()
    io.stdin.end()
    await settle()
    io.release("a")
    await io.running
    expect(io.log.filter((event) => event.startsWith("run "))).toEqual(["run a"])
    expect(io.log.at(-1)).toBe("ended")
  })
})

describe("3b: progress on agent-wallet calls", () => {
  test("started is written before the command runs and before any later answer; ended before the answer", async () => {
    const io = server(["a"])
    io.buy(1, "a", "t1")
    await io.until("run a")
    io.send({ id: 9, method: "ping" })
    await io.until("answer 9")
    io.release("a")
    await io.until("answer 1")
    expect(io.log.slice(1)).toEqual(["progress t1 1 started", "run a", "answer 9", "progress t1 2 ended", "answer 1"])
    io.stdin.end()
    await io.running
  })

  test("a call that never leaves its wait sends neither note, and no token sends no note", async () => {
    const io = server(["a"])
    io.buy(1, "a")
    await io.until("run a")
    io.buy(2, "b", "t2")
    await settle()
    io.send({ method: "notifications/cancelled", params: { requestId: 2, reason: "timeout" } })
    await settle()
    io.release("a")
    await io.until("answer 1")
    io.stdin.end()
    await io.running
    expect(io.log.filter((event) => event.startsWith("progress"))).toEqual([])
  })

  test("a call cancelled while it runs still writes ended, and its answer is dropped", async () => {
    const io = server(["a"])
    io.buy(1, "a", "t1")
    await io.until("run a")
    io.send({ method: "notifications/cancelled", params: { requestId: 1, reason: "timeout" } })
    await settle()
    io.release("a")
    await io.until("progress t1 2 ended")
    io.stdin.end()
    await io.running
    expect(io.answers.has(1)).toBe(false)
    expect(io.log.filter((event) => event.startsWith("progress"))).toEqual([
      "progress t1 1 started",
      "progress t1 2 ended",
    ])
  })
})

describe("3b invariant 1, in wire order", () => {
  test("a cancel for a waiting call takes effect before a ping sent after it is answered", async () => {
    const io = server(["a"])
    io.buy(1, "a")
    await io.until("run a")
    io.buy(2, "b", "t2")
    await settle()
    // The waiting call's turn comes the moment the pong is written: if its cancel had not taken
    // effect by then, it would start.
    io.onAnswer.set(9, () => io.release("a"))
    io.send(
      { method: "notifications/cancelled", params: { requestId: 2, reason: "timeout" } },
      { id: 9, method: "ping" },
    )
    await io.until("answer 1")
    await settle()
    io.stdin.end()
    await io.running
    expect(io.log.filter((event) => event.startsWith("run "))).toEqual(["run a"])
    expect(io.log.filter((event) => event.startsWith("progress"))).toEqual([])
  })
})

describe("3b invariant 5, as a process: the client dies with a call past its signature", () => {
  test("stdin ends and stdout's reader is gone: the running call still submits, the waiting one never runs, and the process exits", async () => {
    const dir = tempDir("candle-mcp-hangup-")
    const log = join(dir, "log")
    const script = join(dir, "serve.ts")
    const at = (path: string) => JSON.stringify(new URL(path, import.meta.url).pathname)
    writeFileSync(
      script,
      `import { appendFileSync } from "node:fs"
import { runStdioServer } from ${at("../../../mcp/src/server.ts")}
import { createTestDeps } from ${at("../test-support.ts")}
import { agentWalletRunner } from ${at("./mcp-agent-wallets.ts")}
const note = (line) => appendFileSync(${JSON.stringify(log)}, line + "\\n")
const deps = createTestDeps({ fetch: async () => { throw new Error("no request") }, env: { CANDLE_API_KEY: "bound-key" } })
const ctx = { deps, json: true, apiUrl: "https://api.example.test", verifyAccount: false }
const execute = async (_tool, argv, run) => {
  const id = argv[argv.indexOf("--client-trade-id") + 1]
  note("run " + id)
  await new Promise((resolve) => setTimeout(resolve, 300))
  note("submitted " + id)
  run.deps.stdout.write(JSON.stringify({ ok: true, id }) + "\\n")
  return 0
}
await runStdioServer({ CANDLE_API_URL: "https://api.test" }, undefined, { runner: agentWalletRunner(ctx, execute) })
note("exited")
`,
    )
    const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] })
    let stderr = ""
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk)
    })
    const exited = new Promise<number | string | null>((resolve) =>
      child.on("exit", (code, signal) => resolve(code ?? signal)),
    )
    const send = (message: Record<string, unknown>) =>
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
    const buy = (id: number, clientTradeId: string) =>
      send({
        id,
        method: "tools/call",
        params: {
          name: "candle_trade",
          arguments: { wallet: HOOD, mint: TOKEN, side: "buy", amount: "0.01", clientTradeId },
          _meta: { progressToken: clientTradeId },
        },
      })
    let seen = ""
    const sees = (text: string) =>
      new Promise<void>((resolve) => {
        const look = () => {
          if (!seen.includes(text)) return
          child.stdout.off("data", read)
          resolve()
        }
        const read = (chunk: Buffer) => {
          seen += String(chunk)
          look()
        }
        child.stdout.on("data", read)
        look()
      })
    send({
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "3b", version: "1" } },
    })
    await sees('"id":0')
    buy(1, "a")
    await sees('"message":"started"')
    buy(2, "b")
    await settle()
    child.stdout.destroy()
    child.stdin.end()
    const code = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve("still running"), 5000)),
    ])
    if (code === "still running") child.kill()
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" })
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["run a", "submitted a", "exited"])
  })
})
