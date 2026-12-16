import { describe, expect, test } from "bun:test"
import type { FirehoseSwapEvent, FirehoseWebSocketLike } from "../../../sdk/src/firehose-stream"
import type { CommandContext } from "../deps"
import { routedHandler } from "../index"
import { createCapture, createFakeStore, createTestDeps } from "../test-support"

const LIVE_KEY = "cndl_live_cli_stream_test"
const MINT_A = "So11111111111111111111111111111111111111112"
const WALLET_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

class FakeWs implements FirehoseWebSocketLike {
  readonly sent: string[] = []
  readyState = 0
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>()

  addEventListener(type: string, listener: (ev: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = 3
  }

  emitOpen(): void {
    this.readyState = 1
    for (const fn of [...(this.listeners.get("open") ?? [])]) fn({})
  }

  emitMessage(payload: unknown): void {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload)
    for (const fn of [...(this.listeners.get("message") ?? [])]) fn({ data })
  }

  emitClose(code = 1000, reason = ""): void {
    this.readyState = 3
    for (const fn of [...(this.listeners.get("close") ?? [])]) fn({ code, reason })
  }
}

function makeSwap(seq: number): FirehoseSwapEvent {
  return {
    type: "trade",
    seq,
    epoch: "ep-cli",
    chain: "solana",
    ts_ms: 1_765_000_000_000 + seq * 100,
    slot: 300_000_000 + seq,
    tx_hash: `tx_cli_${seq}`,
    pool: "pool1",
    venue: "pumpswap",
    mint: MINT_A,
    tx_seq: 0,
    quote_mint: MINT_A,
    side: "buy",
    trader: WALLET_A,
    signer: WALLET_A,
    token_amount: 1000,
    quote_amount: 2,
    usd_amount: 400,
    price_usd: 0.4,
    price_quote: 0.002,
    mcap_usd: 400_000,
    liquidity_usd: 50_000,
    quote_in_pool: 100,
    tokens_in_pool: 50_000,
    virtual_tokens_in_pool: null,
    created_by: "pump",
    mayhem: null,
  }
}

const unusedFetch = (async () => {
  throw new Error("unexpected fetch")
}) as unknown as typeof fetch

describe("CLI candle stream firehose & candle stream swaps", () => {
  test("candle stream firehose emits NDJSON events + gap frames with x-api-key and filter flags", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    const stdout = createCapture()
    const stderr = createCapture()
    const deps = createTestDeps({
      fetch: unusedFetch,
      stdout,
      stderr,
      store: createFakeStore({ api_key: LIVE_KEY }),
      webSocket: (url, headers) => {
        seen.push({ url, headers })
        const ws = new FakeWs()
        queueMicrotask(() => {
          ws.emitOpen()
          ws.emitMessage({
            type: "hello",
            scope: "all",
            epoch: "ep-cli",
            head_seq: 1,
            filter: {
              events: ["trade", "migrate"],
              mints: [],
              wallets: [],
              venues: ["pumpswap"],
              min_usd: 250,
              min_sol: 1,
              batch_ms: 50,
            },
          })
          ws.emitMessage({
            type: "batch",
            epoch: "ep-cli",
            from_seq: 2,
            to_seq: 3,
            count: 2,
            events: [makeSwap(2), makeSwap(3)],
          })
          ws.emitMessage({
            type: "gap",
            epoch: "ep-cli",
            requested_since: 3,
            oldest_seq: 10,
            head_seq: 12,
          })
          ws.emitClose(1000, "done")
        })
        return ws
      },
    })

    const routed = routedHandler([
      "stream",
      "firehose",
      "--scope",
      "all",
      "--events",
      "trade,migrate",
      "--mints",
      MINT_A,
      "--wallets",
      WALLET_A,
      "--venues",
      "pumpswap",
      "--min-usd",
      "250",
      "--min-sol",
      "1",
      "--max-events",
      "2",
    ])
    if (!routed) throw new Error("expected routed handler")
    const ctx: CommandContext = { deps, json: true, apiUrl: "https://api.alpha.candle.tv", verifyAccount: false }
    const code = await routed.handler(routed.args, ctx)

    expect(code).toBe(0)
    expect(seen).toHaveLength(1)
    expect(seen[0]?.headers).toEqual({ "x-api-key": LIVE_KEY })
    const url = new URL(seen[0]?.url ?? "")
    expect(url.origin).toBe("wss://data.candle.tv")
    expect(url.pathname).toBe("/v1/firehose/stream")
    expect(url.searchParams.get("scope")).toBe("all")
    expect(url.searchParams.get("events")).toBe("trade,migrate")
    expect(url.searchParams.get("mints")).toBe(MINT_A)
    expect(url.searchParams.get("wallets")).toBe(WALLET_A)
    expect(url.searchParams.get("venues")).toBe("pumpswap")
    expect(url.searchParams.get("min_usd")).toBe("250")
    expect(url.searchParams.get("min_sol")).toBe("1")

    const lines = stdout.text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(2)
    expect(lines[0]?.seq).toBe(2)
    expect(lines[0]?.virtual_tokens_in_pool).toBeNull()
    expect(lines[1]?.seq).toBe(3)
  })

  test("candle stream firehose fails locally on missing/test key before opening socket", async () => {
    let opened = false
    const stdout = createCapture()
    const stderr = createCapture()
    const deps = createTestDeps({
      fetch: unusedFetch,
      stdout,
      stderr,
      store: createFakeStore({ api_key: "cndl_test_nope" }),
      webSocket: () => {
        opened = true
        return new FakeWs()
      },
    })
    const routed = routedHandler(["stream", "firehose", "--mints", MINT_A])
    if (!routed) throw new Error("expected routed handler")
    const ctx: CommandContext = { deps, json: true, apiUrl: "https://api.alpha.candle.tv", verifyAccount: false }
    const code = await routed.handler(routed.args, ctx)
    expect(code).toBe(1)
    expect(opened).toBe(false)
    expect(JSON.parse(stdout.text).code).toBe("HACC_PRODUCTION_KEY_REQUIRED")
  })

  test("candle stream swaps <mint> --json connects keyless to Agent Feed swaps:solana:<mint>", async () => {
    const sockets: Array<{ url: string; headers: Record<string, string>; ws: FakeWs }> = []
    const stdout = createCapture()
    const stderr = createCapture()
    const deps = createTestDeps({
      fetch: unusedFetch,
      stdout,
      stderr,
      store: createFakeStore({}),
      webSocket: (url, headers) => {
        const ws = new FakeWs()
        sockets.push({ url, headers, ws })
        queueMicrotask(() => {
          ws.emitOpen()
          ws.emitMessage({
            type: "swaps_snapshot",
            channel: `swaps:solana:${MINT_A}`,
            swaps: [
              {
                txHash: "tx_snap_1",
                wallet: WALLET_A,
                side: "buy",
                tokenAmount: 100,
                usd: 50,
                priceUsd: 0.5,
                mcapUsd: 500_000,
                liquidityUsd: null,
                ts: 1_765_000_000_100,
                slot: 10,
                venue: "pumpswap",
              },
            ],
          })
          ws.emitMessage({
            type: "swap",
            channel: `swaps:solana:${MINT_A}`,
            swap: {
              txHash: "tx_live_2",
              wallet: WALLET_A,
              side: "sell",
              tokenAmount: 200,
              usd: 98,
              priceUsd: 0.49,
              mcapUsd: null,
              liquidityUsd: null,
              ts: 1_765_000_000_200,
              slot: 11,
              venue: null,
            },
          })
          ws.emitClose(1000, "done")
        })
        return ws
      },
    })

    const routed = routedHandler(["stream", "swaps", MINT_A, "--max-events", "2"])
    if (!routed) throw new Error("expected routed handler")
    const ctx: CommandContext = { deps, json: true, apiUrl: "https://api.alpha.candle.tv", verifyAccount: false }
    const code = await routed.handler(routed.args, ctx)

    expect(code).toBe(0)
    expect(sockets).toHaveLength(1)
    expect(sockets[0]?.url).toBe("wss://api.alpha.candle.tv/api/v1/feed/stream")
    expect(sockets[0]?.headers).toEqual({})
    expect(JSON.parse(sockets[0]?.ws.sent[0] ?? "{}")).toEqual({ op: "subscribe", swaps: [`swaps:solana:${MINT_A}`] })

    const lines = stdout.text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({
      type: "swap",
      mint: MINT_A,
      txHash: "tx_snap_1",
      snapshot: true,
      liquidityUsd: null,
    })
    expect(lines[1]).toMatchObject({ type: "swap", mint: MINT_A, txHash: "tx_live_2", mcapUsd: null, venue: null })
  })

  test("candle stream swaps rejects invalid mint locally with exit code 2", async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const deps = createTestDeps({ fetch: unusedFetch, stdout, stderr })
    const routed = routedHandler(["stream", "swaps", "not-a-mint"])
    if (!routed) throw new Error("expected routed handler")
    const ctx: CommandContext = { deps, json: true, apiUrl: "https://api.alpha.candle.tv", verifyAccount: false }
    const code = await routed.handler(routed.args, ctx)
    expect(code).toBe(2)
  })
})
