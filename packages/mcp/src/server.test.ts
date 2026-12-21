/**
 * server.ts: the callable server entry `candle mcp` starts in-process.
 *
 * The property worth pinning is `runStdioServer`'s lifetime. An earlier version resolved as soon
 * as `connect()` returned, which is fine for this package's own bin (a top-level await in an ES
 * module keeps the process alive by itself) and silently fatal for an in-process host: `candle mcp`
 * awaited it, fell through to its own exit, and killed the server before it answered a single
 * request. Only an end-to-end handshake against the compiled binary caught that, so it gets a test
 * here rather than staying an e2e-only property.
 */

import { describe, expect, test } from "bun:test"
import { PassThrough, Writable } from "node:stream"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { AgentWalletOptions } from "./agent-wallets"
import { createCandleMcpServer, paperGuardedStdin, runStdioServer } from "./server"
import { TOOL_NAMES } from "./tools"

/** The smallest thing `server.connect()` accepts: it starts, accepts sends, and can be closed. */
function fakeTransport(): Transport & { closeIt: () => void } {
  const transport: Transport & { closeIt: () => void } = {
    async start() {},
    async send() {},
    async close() {
      transport.onclose?.()
    },
    closeIt() {
      transport.onclose?.()
    },
  }
  return transport
}

const HTTPS_ENV = { CANDLE_API_URL: "https://api.test" }

describe("runStdioServer", () => {
  test("does not resolve while the transport is open, and resolves once it closes", async () => {
    const transport = fakeTransport()
    let resolved = false
    const running = runStdioServer(HTTPS_ENV, transport).then(() => {
      resolved = true
    })

    // Give connect() every chance to settle. If the promise tracked connect() rather than close,
    // this is where it would already be resolved.
    await new Promise((r) => setTimeout(r, 20))
    expect(resolved).toBe(false)

    transport.closeIt()
    await running
    expect(resolved).toBe(true)
  })

  test("an onclose handler is installed once connected, and closing it still completes the run", async () => {
    const transport = fakeTransport()
    const running = runStdioServer(HTTPS_ENV, transport)
    // Wait for connect() to settle before inspecting or closing: the wrapper that resolves the run
    // is installed after it, so closing sooner would race the thing under test.
    await new Promise((r) => setTimeout(r, 20))
    // `connect()` installs the SDK's own handler; the wrapper preserves and calls it rather than
    // replacing it, so a handler is present either way and the close still completes the run.
    expect(typeof transport.onclose).toBe("function")
    transport.closeIt()
    await running
  })
})

/**
 * 1.2: the server on a real stdio transport over in-memory streams, as `candle mcp` runs it. Each
 * line the server writes is recorded at the write, so "answered before the run ended" is an order
 * of events, not a race.
 */
function stdio(agentWallets: AgentWalletOptions = {}) {
  const events: string[] = []
  const answers = new Map<number, Record<string, unknown>>()
  const stdin = new PassThrough()
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of String(chunk).split("\n").filter(Boolean)) {
        const message = JSON.parse(line) as Record<string, unknown>
        if (typeof message.id === "number") {
          answers.set(message.id, message)
          events.push(`answer ${message.id}`)
        }
      }
      callback()
    },
  })
  const input = paperGuardedStdin(stdin, stdout)
  const running = runStdioServer(HTTPS_ENV, new StdioServerTransport(input, stdout), agentWallets, input).then(() => {
    events.push("ended")
  })
  const send = (message: Record<string, unknown>) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
  const initialize = () =>
    send({
      id: 0,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdin-end", version: "1" } },
    })
  return { stdin, send, initialize, answers, events, running }
}

/** An agent-wallet runner whose call stays in flight until `release`. */
function heldRunner() {
  let release = () => {}
  let started = () => {}
  const begun = new Promise<void>((resolve) => {
    started = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const finished: string[] = []
  const options: AgentWalletOptions = {
    runner: async () => {
      started()
      await held
      finished.push("swap")
      return { exitCode: 0, output: JSON.stringify({ ok: true, clientSwapId: "held-1" }) }
    },
  }
  return { options, begun, release: () => release(), finished }
}

const heldSwap = (id: number) => ({
  id,
  method: "tools/call",
  params: {
    name: "candle_swap",
    arguments: { from: "SOL", to: "USDC", amount: "1", wallet: "agent-sol", clientSwapId: "held-1" },
  },
})
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

describe("runStdioServer when stdin ends (1.2)", () => {
  test("an ended stream answers the request it holds, then closes the transport and resolves", async () => {
    const io = stdio()
    io.initialize()
    io.stdin.end()
    await io.running
    expect(io.events).toEqual(["answer 0", "ended"])
    expect((io.answers.get(0)?.result as { serverInfo?: { name?: string } }).serverInfo?.name).toBe("candle-mcp")
  })

  test("a tool call in flight when stdin ends returns its answer before the run ends", async () => {
    const held = heldRunner()
    const io = stdio(held.options)
    io.initialize()
    io.send(heldSwap(1))
    await held.begun
    io.stdin.end()
    await settle()
    expect(io.events).toEqual(["answer 0"])
    held.release()
    await io.running
    expect(io.events).toEqual(["answer 0", "answer 1", "ended"])
    const text = (io.answers.get(1)?.result as { content: { text: string }[] }).content[0]?.text ?? ""
    expect(JSON.parse(text)).toMatchObject({ ok: true, clientSwapId: "held-1" })
  })

  test("a call the client cancelled still runs to its end before the run ends", async () => {
    const held = heldRunner()
    const io = stdio(held.options)
    io.initialize()
    io.send(heldSwap(2))
    await held.begun
    io.send({ method: "notifications/cancelled", params: { requestId: 2, reason: "host closing" } })
    io.stdin.end()
    await settle()
    expect(io.events).toEqual(["answer 0"])
    expect(held.finished).toEqual([])
    held.release()
    await io.running
    expect(held.finished).toEqual(["swap"])
    expect(io.events).toEqual(["answer 0", "ended"])
  })
})

describe("createCandleMcpServer", () => {
  test("builds a server named candle-mcp and honors the env it is given, not the ambient one", () => {
    // A bad allowlist throws at registration, which is the observable proof that THIS env was
    // read rather than process.env (which carries no CANDLE_MCP_TOOLS in a test run).
    expect(() => createCandleMcpServer({ ...HTTPS_ENV, CANDLE_MCP_TOOLS: "candle_frobnicate" })).toThrow(
      /unknown tool name/i,
    )
    expect(() => createCandleMcpServer({ ...HTTPS_ENV, CANDLE_MCP_TOOLS: "candle_get_market" })).not.toThrow()
  })

  test("a cleartext API URL in the passed env is refused, the same as for the bin", () => {
    expect(() => createCandleMcpServer({ CANDLE_API_URL: "http://api.candle.tv" })).toThrow(
      /refusing to send credentials in the clear/i,
    )
  })
})

/**
 * The server's own orientation, handed to the client at initialize.
 *
 * Worth pinning for two reasons. It is the ONLY thing a model reads before it starts guessing
 * at fifteen tools, and it names a specific set of no-key tools — a name that drifts out of
 * `TOOL_NAMES` becomes an instruction to call something that does not exist, which is worse
 * than no instruction at all.
 */
describe("server instructions", () => {
  const instructions = (createCandleMcpServer({}) as unknown as { server: { _instructions?: string } }).server
    ._instructions

  test("the server ships orientation, not just tools", () => {
    expect(instructions).toBeTruthy()
    expect(instructions).toContain("START HERE")
  })

  test("initialize instructions distinguish external placeholders from measurements", () => {
    for (const field of ["buysOpen", "sellsOpen", "quoteMint", "feeBps", "venue", "graduationVenue", "poolAddress"]) {
      expect(instructions).toContain(field)
    }
    expect(instructions).toContain("external: true")
    expect(instructions).toContain("compatibility placeholders, not measured facts")
    expect(instructions).toContain("trade.routable is stored eligibility")
    expect(instructions).toContain("does not verify those fields")
  })

  test("every tool the instructions name actually exists", () => {
    const named = [...(instructions ?? "").matchAll(/candle_[a-z_]+/g)].map((m) => m[0])
    expect(named.length).toBeGreaterThan(0)
    for (const name of new Set(named)) {
      expect(TOOL_NAMES).toContain(name as (typeof TOOL_NAMES)[number])
    }
  })

  test("BE-1504: the vamp candidates tool is named as a keyed read for launching copies, dry run first", () => {
    expect(instructions).toContain("candle_vamp_candidates (a key with account:read)")
    expect(instructions).toContain("dryRun: true first")
    expect(instructions).not.toMatch(/vamp[^\n]*(risk|original|fake)/i)
  })

  test("forensics is called out, because a model will not run it unprompted", () => {
    expect(instructions).toContain("candle_token_forensics")
    // "unavailable is not clean" is the one judgement the rail cannot make for the model.
    expect(instructions?.toLowerCase()).toContain("unavailable")
  })

  /*
   * The coverage boundary is load-bearing, and it was found by actually connecting.
   *
   * candle_get_feed indexes external launchpads; candle_get_market answers for same-chain
   * indexed tokens; candle_token_forensics answers for those plus indexed external Hood with
   * unknown hacc flags. Unknown mints can still 404. Without this paragraph a model reads that
   * as a broken integration and either retries, asks the human to re-authenticate, or reports
   * the rail as down. All three are wrong, and all three are what "the agent doesn't understand
   * it" looked like.
   */
  test("the feed/market coverage boundary is explained, and MARKET_NOT_FOUND is not 'clean'", () => {
    expect(instructions).toContain("MARKET_NOT_FOUND")
    expect(instructions).toContain("candle_get_feed")
    // It must say the error is expected rather than a fault, so the model does not retry or re-auth.
    expect(instructions?.toLowerCase()).toContain("coverage boundary")
    // And it must not let that error be read as a pass.
    expect(instructions?.toLowerCase()).toContain("clean bill of health")
  })

  /*
   * Spec C21: the session preamble is a second string from tools.ts. Updating the tool
   * description (or only START HERE) still leaves every session gating on deleted fields
   * if this paragraph is stale. Pin the two lies that were still shipping after the
   * safety-flag rewrite: holder concentration is gone, and indexed external Hood tokens
   * return 200 with unknown hacc flags rather than 404.
   */
  test("INSTRUCTIONS does not promise concentration or Hood-unlaunched indexed 404", () => {
    expect(instructions).toBeTruthy()
    expect(instructions?.toLowerCase()).not.toContain("concentration")
    expect(instructions).not.toMatch(/Hood tokens Candle did not launch[\s\S]{0,120}MARKET_NOT_FOUND/)
    expect(instructions).toContain("Indexed external Hood tokens also answer")
    expect(instructions).toContain("unknown hacc flags")
  })

  test("keyless sessions omit standalone auth tools and point to hosted MCP or CLI keychain", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")

    expect(instructions).toContain("https://mcp.candle.tv/mcp/account")
    expect(instructions).toContain("candle auth login")
    expect(instructions).toContain("candle mcp")
    expect(instructions).not.toContain("candle_auth_start")
    expect(instructions).not.toContain("candle_auth_complete")

    const keyedInstructions = (
      createCandleMcpServer({
        CANDLE_API_URL: "https://api.test",
        CANDLE_AGENT_API_KEY: "cndl_live_x",
      }) as unknown as { server: { _instructions?: string } }
    ).server._instructions
    expect(keyedInstructions).not.toContain("candle_auth_start")
    expect(keyedInstructions).not.toContain("candle_auth_complete")
    expect(keyedInstructions).not.toContain("SIGNING IN (keyless session)")

    const server = createCandleMcpServer({ CANDLE_API_URL: "https://api.test" })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: "test-client", version: "1.0.0" })
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(names).not.toContain("candle_auth_start")
      expect(names).not.toContain("candle_auth_complete")
    } finally {
      await client.close()
      await server.close()
    }
  })
})
