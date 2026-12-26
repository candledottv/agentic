/**
 * Surface roles 3b: how `candle mcp`'s runner orders and cancels agent-wallet calls. A call waits
 * only behind a call on the same Hood wallet, a perps write behind one from the same signer, and any
 * call behind one under the same operation id; one cancelled, or
 * whose client's input ended, before it leaves that wait never runs; and the moment it leaves is
 * announced before its command does anything.
 */
import { describe, expect, test } from "bun:test"
import type { AgentWalletCall, AgentWalletOutcome, AgentWalletTool } from "../../../mcp/src/agent-wallets"
import type { CommandContext } from "../deps"
import { createCapture, createTestDeps } from "../test-support"
import { type AgentWalletExecute, agentWalletRunner } from "./mcp-agent-wallets"

const HOOD_A = `0x${"a".repeat(40)}`
const HOOD_B = `0x${"b".repeat(40)}`
const HOOD_TOKEN = `0x${"1".repeat(40)}`
const SOL_MINT = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"

/**
 * The command lines the runner starts, in order, each named by its id (a perps write without one,
 * by its first argument); a name in `hold` runs until `release(name)`.
 */
function commands(hold: string[] = []) {
  const events: string[] = []
  const held = new Set(hold)
  const waiting = new Map<string, () => void>()
  const execute: AgentWalletExecute = async (_tool, argv, ctx) => {
    const flag = ["--client-trade-id", "--client-id"].find((name) => argv.includes(name))
    const id = (flag ? argv[argv.indexOf(flag) + 1] : argv[0]) as string
    events.push(`run ${id}`)
    if (held.has(id)) await new Promise<void>((resolve) => waiting.set(id, resolve))
    events.push(`end ${id}`)
    ctx.deps.stdout.write(`${JSON.stringify({ ok: true, id })}\n`)
    return 0
  }
  const release = (id: string) => {
    held.delete(id)
    waiting.get(id)?.()
  }
  return { execute, events, release, ran: () => events.filter((event) => event.startsWith("run ")) }
}

function runnerOn(execute: AgentWalletExecute) {
  const deps = createTestDeps({
    fetch: (async (input: string | URL | Request) => {
      if (new URL(String(input)).pathname === "/api/v1/agent/wallets/trading")
        return Response.json({
          scopes: ["swap:write"],
          privyAppId: "app",
          page: [
            {
              id: "hood-tee",
              address: HOOD_A,
              label: "hood",
              chain: "evm",
              active: true,
              allowLaunch: true,
              privyWalletId: "p1",
            },
            {
              id: "sol-tee",
              address: SOL_MINT,
              label: "tee",
              chain: "solana",
              active: true,
              allowLaunch: true,
              privyWalletId: "p2",
            },
          ],
          isDone: true,
        })
      throw new Error(`unexpected ${String(input)}`)
    }) as typeof fetch,
    env: { CANDLE_API_KEY: "bound-key" },
    stdout: createCapture(),
    stderr: createCapture(),
  })
  const ctx: CommandContext = { deps, json: true, apiUrl: "https://api.example.test", verifyAccount: false }
  return agentWalletRunner(ctx, execute)
}

const never = () => new AbortController().signal

function call(
  tool: AgentWalletTool,
  args: Record<string, unknown>,
  opts: { signal?: AbortSignal; hungUp?: AbortSignal; events?: string[] } = {},
): AgentWalletCall {
  return {
    tool,
    args,
    signal: opts.signal ?? never(),
    hungUp: opts.hungUp ?? never(),
    started: async () => {
      opts.events?.push(`started ${String(args.clientTradeId ?? args.clientSwapId)}`)
    },
  }
}

const hoodBuy = (wallet: string, clientTradeId: string) => ({
  wallet,
  mint: HOOD_TOKEN,
  side: "buy",
  amount: "0.01",
  clientTradeId,
})
const solanaBuy = (wallet: string, clientTradeId: string) => ({
  wallet,
  mint: SOL_MINT,
  side: "buy",
  amount: "0.01",
  clientTradeId,
})

/** True once `ready` holds, false if it never does within a few turns of the event loop. */
async function eventually(ready: () => boolean): Promise<boolean> {
  for (let turn = 0; turn < 50; turn += 1) {
    if (ready()) return true
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
  return ready()
}

/** A few turns of the event loop, for a call that should stay waiting through them. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

const answer = (outcome: AgentWalletOutcome) => JSON.parse(outcome.output.trim().split("\n").at(-1) ?? "{}")

describe("3b invariant 1: a call cancelled before its command starts never runs", () => {
  test("already cancelled when it arrives: nothing runs and the answer names the id", async () => {
    const c = commands()
    const run = runnerOn(c.execute)
    const cancelled = new AbortController()
    cancelled.abort()
    const outcome = await run(call("candle_trade", solanaBuy("tee", "s-1"), { signal: cancelled.signal }))
    expect(c.ran()).toEqual([])
    expect(outcome.exitCode).toBe(5)
    expect(answer(outcome)).toMatchObject({ ok: false, code: "CANCELLED", clientTradeId: "s-1" })
  })

  test("cancelled while it waits behind the same Hood wallet: it never runs, and the next one does", async () => {
    const c = commands(["a"])
    const run = runnerOn(c.execute)
    const cancelB = new AbortController()
    const a = run(call("candle_trade", hoodBuy(HOOD_A, "a")))
    expect(await eventually(() => c.ran().length === 1)).toBe(true)
    const b = run(call("candle_trade", hoodBuy(HOOD_A, "b"), { signal: cancelB.signal }))
    const after = run(call("candle_trade", hoodBuy(HOOD_A, "c")))
    await settle()
    expect(c.ran()).toEqual(["run a"])
    cancelB.abort()
    expect(answer(await b)).toMatchObject({ ok: false, code: "CANCELLED", clientTradeId: "b" })
    c.release("a")
    expect((await a).exitCode).toBe(0)
    expect((await after).exitCode).toBe(0)
    expect(c.ran()).toEqual(["run a", "run c"])
  })

  test("the client's input ending cancels every call still waiting; the running one finishes", async () => {
    const c = commands(["a"])
    const run = runnerOn(c.execute)
    const hungUp = new AbortController()
    const a = run(call("candle_trade", hoodBuy(HOOD_A, "a"), { hungUp: hungUp.signal }))
    expect(await eventually(() => c.ran().length === 1)).toBe(true)
    const waiting = [
      run(call("candle_trade", hoodBuy(HOOD_A, "b"), { hungUp: hungUp.signal })),
      run(
        call(
          "candle_swap",
          { wallet: HOOD_A, from: "ETH", to: "USDG", amount: "0.1", clientSwapId: "c" },
          {
            hungUp: hungUp.signal,
          },
        ),
      ),
    ]
    await settle()
    hungUp.abort()
    for (const outcome of await Promise.all(waiting)) expect(answer(outcome)).toMatchObject({ code: "CANCELLED" })
    c.release("a")
    expect(answer(await a)).toMatchObject({ ok: true, id: "a" })
    expect(c.ran()).toEqual(["run a"])
  })

  test("started is awaited before the command runs, and a call that never leaves its wait never starts", async () => {
    const c = commands(["a"])
    const run = runnerOn(c.execute)
    const cancelB = new AbortController()
    const a = run(call("candle_trade", hoodBuy(HOOD_A, "a"), { events: c.events }))
    expect(await eventually(() => c.ran().length === 1)).toBe(true)
    const b = run(call("candle_trade", hoodBuy(HOOD_A, "b"), { signal: cancelB.signal, events: c.events }))
    cancelB.abort()
    await b
    c.release("a")
    await a
    expect(c.events).toEqual(["started a", "run a", "end a"])
  })
})

describe("3b invariant 4: a call does not wait behind an unrelated wallet's call", () => {
  for (const [label, first, second] of [
    ["another Hood wallet", hoodBuy(HOOD_A, "a"), hoodBuy(HOOD_B, "b")],
    ["a Solana wallet beside a Hood one", hoodBuy(HOOD_A, "a"), solanaBuy("tee", "b")],
    ["the same Solana wallet, as two CLI processes would", solanaBuy("tee", "a"), solanaBuy("tee", "b")],
  ] as const)
    test(label, async () => {
      const c = commands(["a"])
      const run = runnerOn(c.execute)
      const a = run(call("candle_trade", first))
      expect(await eventually(() => c.ran().length === 1)).toBe(true)
      const b = run(call("candle_trade", second))
      expect(await eventually(() => c.events.includes("end b"))).toBe(true)
      expect((await b).exitCode).toBe(0)
      c.release("a")
      expect((await a).exitCode).toBe(0)
    })

  test("one Hood wallet named by label and by address runs one call at a time", async () => {
    const c = commands(["a"])
    const run = runnerOn(c.execute)
    const a = run(call("candle_trade", hoodBuy("hood", "a")))
    expect(await eventually(() => c.ran().length === 1)).toBe(true)
    const b = run(call("candle_trade", hoodBuy(HOOD_A.toUpperCase().replace("0X", "0x"), "b")))
    await settle()
    expect(c.ran()).toEqual(["run a"])
    c.release("a")
    await Promise.all([a, b])
    expect(c.ran()).toEqual(["run a", "run b"])
  })

  test("the same operation id runs one call at a time, on any wallet", async () => {
    const c = commands(["same"])
    const run = runnerOn(c.execute)
    const a = run(call("candle_trade", solanaBuy("tee", "same")))
    expect(await eventually(() => c.ran().length === 1)).toBe(true)
    const b = run(call("candle_trade", solanaBuy("tee", "same")))
    await settle()
    expect(c.ran()).toEqual(["run same"])
    c.release("same")
    await Promise.all([a, b])
    expect(c.ran()).toEqual(["run same", "run same"])
  })
})

describe("3b: a perps write waits only behind one from the same signer wallet", () => {
  const CLOID = `0x${"c".repeat(32)}`
  const close = (wallet: string, clientId: string) => call("candle_perps_close", { wallet, coin: "BTC", clientId })

  test("two writes from one signer, named by label and by address, run one at a time", async () => {
    const c = commands(["a"])
    const run = runnerOn(c.execute)
    const a = run(close("hood", "a"))
    expect(await eventually(() => c.ran().length === 1)).toBe(true)
    const b = run(call("candle_perps_cancel", { wallet: HOOD_A.toUpperCase().replace("0X", "0x"), cloid: CLOID }))
    await settle()
    expect(c.ran()).toEqual(["run a"])
    c.release("a")
    await Promise.all([a, b])
    expect(c.ran()).toEqual(["run a", `run ${CLOID}`])
  })

  for (const [label, second] of [
    ["another signer's perps write", close(HOOD_B, "b")],
    [
      "a Hood trade from the same wallet: its chain nonce is not the venue's",
      call("candle_trade", hoodBuy(HOOD_A, "b")),
    ],
  ] as const)
    test(`does not wait behind, or hold up, ${label}`, async () => {
      for (const order of ["perps first", "perps second"]) {
        const c = commands(["a"])
        const run = runnerOn(c.execute)
        const first = order === "perps first" ? close(HOOD_A, "a") : { ...second, args: { ...second.args } }
        if (order === "perps second") first.args[first.tool === "candle_trade" ? "clientTradeId" : "clientId"] = "a"
        const a = run(first)
        expect(await eventually(() => c.ran().length === 1)).toBe(true)
        const b = run(order === "perps first" ? second : close(HOOD_A, "b"))
        expect(await eventually(() => c.events.includes("end b"))).toBe(true)
        expect((await b).exitCode).toBe(0)
        c.release("a")
        expect((await a).exitCode).toBe(0)
      }
    })
})
