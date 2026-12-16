import { describe, expect, test } from "bun:test"
import { createCandleDataClient } from "./candle-data"
import { CandleClient, CrossOriginRedirectError } from "./client"
import {
  buildFirehoseQuery,
  computeJitteredBackoffMs,
  createCandleDataFirehoseClient,
  type FeedLiveSolanaSwap,
  type FeedSwapsStreamFrame,
  type FirehoseGapServerFrame,
  type FirehoseMigrateEvent,
  type FirehoseServerFrame,
  type FirehoseStreamReconnect,
  type FirehoseSwapEvent,
  type FirehoseWebSocketLike,
  mergeFeedSwapRing,
  streamFeedSwaps,
} from "./firehose-stream"
import { type HaccApiError, HaccValidationError } from "./hacc"

const LIVE_KEY = "cndl_live_firehose_test_key"
const TEST_KEY = "cndl_test_firehose_test_key"
const MINT_A = "So11111111111111111111111111111111111111112"
const MINT_B = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"
const WALLET_A = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

class FakeWebSocket implements FirehoseWebSocketLike {
  readonly sent: string[] = []
  closed = false
  closeCode?: number
  closeReason?: string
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

  close(code?: number, reason?: string): void {
    this.closed = true
    this.closeCode = code
    this.closeReason = reason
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

  emitError(message: string): void {
    for (const fn of [...(this.listeners.get("error") ?? [])]) fn({ message })
  }

  emitClose(code = 1000, reason = ""): void {
    this.readyState = 3
    for (const fn of [...(this.listeners.get("close") ?? [])]) fn({ code, reason })
  }
}

function makeSwapEvent(seq: number, epoch = "ep-1", overrides: Partial<FirehoseSwapEvent> = {}): FirehoseSwapEvent {
  return {
    type: "trade",
    seq,
    epoch,
    chain: "solana",
    ts_ms: 1_765_000_000_000 + seq * 100,
    slot: 300_000_000 + seq,
    tx_hash: `sig_${epoch}_${seq}`,
    pool: "pool_pumpswap_1",
    venue: "pumpswap",
    mint: MINT_A,
    tx_seq: 0,
    quote_mint: MINT_A,
    side: seq % 2 === 0 ? "sell" : "buy",
    trader: WALLET_A,
    signer: WALLET_A,
    token_amount: 1000,
    quote_amount: 1.5,
    usd_amount: 300,
    price_usd: 0.3,
    price_quote: 0.0015,
    mcap_usd: 300_000,
    liquidity_usd: 45_000,
    quote_in_pool: 100,
    tokens_in_pool: 80_000,
    virtual_tokens_in_pool: -13_333.33,
    created_by: "pump",
    mayhem: false,
    ...overrides,
  }
}

describe("firehose-stream leaf module: query validation & #1858 pool-state null semantics", () => {
  test("preserves strict null semantics on #1858 pool-state and migrate opening reserves", () => {
    const tradeNulls = makeSwapEvent(1, "ep-1", {
      created_by: null,
      mayhem: null,
      virtual_tokens_in_pool: null,
      price_quote: null,
      quote_in_pool: null,
      tokens_in_pool: null,
    })
    expect(tradeNulls.created_by).toBeNull()
    expect(tradeNulls.mayhem).toBeNull()
    expect(tradeNulls.virtual_tokens_in_pool).toBeNull()
    expect(tradeNulls.price_quote).toBeNull()

    // Signed virtual_tokens_in_pool on PumpSwap: quote_in_pool / (tokens_in_pool + virtual_tokens_in_pool)
    const pumpSwapTrade = makeSwapEvent(2, "ep-1", {
      quote_in_pool: 120,
      tokens_in_pool: 100_000,
      virtual_tokens_in_pool: -20_000,
      created_by: "pump",
      mayhem: true,
    })
    expect(pumpSwapTrade.virtual_tokens_in_pool).toBe(-20_000)
    const q = pumpSwapTrade.quote_in_pool ?? 0
    const t = pumpSwapTrade.tokens_in_pool ?? 0
    const v = pumpSwapTrade.virtual_tokens_in_pool ?? 0
    expect(q / (t + v)).toBe(120 / 80_000)

    const migrate: FirehoseMigrateEvent = {
      type: "migrate",
      seq: 3,
      epoch: "ep-1",
      chain: "solana",
      ts_ms: 1_765_000_000_300,
      slot: null,
      tx_hash: "sig_mig_3",
      pool: null,
      venue: "pumpswap",
      mint: MINT_B,
      launchpad: "pump",
      pool_address: "pool_new_1",
      quote_mint: MINT_A,
      quote_in_pool: 85,
      tokens_in_pool: 206_900_000,
      virtual_tokens_in_pool: null,
      mayhem: null,
    }
    expect(migrate.virtual_tokens_in_pool).toBeNull()
    expect(migrate.mayhem).toBeNull()
    expect(migrate.quote_in_pool).toBe(85)
  })

  test("rejects scope=all on SSE and validates mints/batch_ms/venues locally", () => {
    expect(() => buildFirehoseQuery({ transport: "sse", scope: "all" })).toThrow(HaccValidationError)
    expect(() => buildFirehoseQuery({ mints: ["not-a-valid-mint"] })).toThrow(HaccValidationError)
    expect(() => buildFirehoseQuery({ batch_ms: 25 })).toThrow(HaccValidationError)
    expect(() => buildFirehoseQuery({ venues: ["INVALID SLUG!"] })).toThrow(HaccValidationError)
    expect(buildFirehoseQuery({ scope: "filtered", mints: [MINT_A], min_usd: 250, batch_ms: 50 })).toBe(
      `?scope=filtered&mints=${MINT_A}&min_usd=250&batch_ms=50`,
    )
  })

  test("computeJitteredBackoffMs grows exponentially and respects deterministic jitter + max cap", () => {
    const low = computeJitteredBackoffMs(1, {
      baseDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.25,
      random: () => 0,
    })
    const mid = computeJitteredBackoffMs(1, {
      baseDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.25,
      random: () => 0.5,
    })
    const high = computeJitteredBackoffMs(1, {
      baseDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.25,
      random: () => 1,
    })
    expect(low).toBe(375)
    expect(mid).toBe(500)
    expect(high).toBe(625)
    expect(
      computeJitteredBackoffMs(3, { baseDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0, random: () => 0.5 }),
    ).toBe(2000)
    expect(
      computeJitteredBackoffMs(10, { baseDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.25, random: () => 1 }),
    ).toBe(10_000)
  })
})

describe("firehose-stream WS reconnect, cursor resume, onGap, and heartbeat watchdog", () => {
  test("resumes with since/epoch across 1013 eviction, deduplicates overlap, and fires onGap", async () => {
    const connections: Array<{ url: string; headers: Record<string, string>; ws: FakeWebSocket }> = []
    const gaps: FirehoseGapServerFrame[] = []
    const reconnects: FirehoseStreamReconnect[] = []
    const sleeps: number[] = []

    const client = createCandleDataFirehoseClient({
      apiKey: LIVE_KEY,
      apiUrl: "https://data.example",
      sleep: async (ms) => {
        sleeps.push(ms)
      },
      random: () => 0.5,
      webSocket: (url, headers) => {
        const ws = new FakeWebSocket()
        const idx = connections.length
        connections.push({ url, headers, ws })
        queueMicrotask(() => {
          ws.emitOpen()
          if (idx === 0) {
            ws.emitMessage({
              type: "hello",
              scope: "filtered",
              epoch: "ep-1",
              head_seq: 10,
              filter: {
                events: ["trade"],
                mints: [MINT_A],
                wallets: [],
                venues: [],
                min_usd: null,
                min_sol: null,
                batch_ms: 0,
              },
            })
            ws.emitMessage({ type: "event", event: makeSwapEvent(11, "ep-1") })
            ws.emitMessage({ type: "event", event: makeSwapEvent(12, "ep-1") })
            ws.emitClose(1013, "slow client")
          } else if (idx === 1) {
            // Overlap seq 12 (deduped) + new seq 13 + gap to ep-2
            ws.emitMessage({ type: "event", event: makeSwapEvent(12, "ep-1"), replay: true })
            ws.emitMessage({ type: "event", event: makeSwapEvent(13, "ep-1") })
            ws.emitMessage({ type: "gap", epoch: "ep-2", requested_since: 13, oldest_seq: 50, head_seq: 55 })
            ws.emitClose(1006, "dropped")
          } else {
            ws.emitMessage({ type: "event", event: makeSwapEvent(56, "ep-2") })
            ws.emitClose(1000, "done")
          }
        })
        return ws
      },
    })

    const received: FirehoseServerFrame[] = []
    for await (const frame of client.stream({
      mints: [MINT_A],
      reconnect: true,
      maxReconnects: 3,
      maxEvents: 6,
      heartbeatTimeoutMs: 5000,
      onGap: (gap) => gaps.push(gap),
      onReconnect: (info) => reconnects.push(info),
    })) {
      received.push(frame)
    }

    expect(connections).toHaveLength(3)
    const [c0, c1, c2] = connections
    if (!c0 || !c1 || !c2) throw new Error("expected 3 connections")
    expect(c0.headers).toEqual({ "x-api-key": LIVE_KEY })
    expect(new URL(c0.url).pathname).toBe("/v1/firehose/stream")
    // Second connection resumes from seq=12, epoch=ep-1
    const url2 = new URL(c1.url)
    expect(url2.searchParams.get("since")).toBe("12")
    expect(url2.searchParams.get("epoch")).toBe("ep-1")
    // Third connection resumes from gap head_seq=55, epoch=ep-2
    const url3 = new URL(c2.url)
    expect(url3.searchParams.get("since")).toBe("55")
    expect(url3.searchParams.get("epoch")).toBe("ep-2")

    // Overlap seq 12 was deduplicated
    const tradeSeqs = received.filter((f) => f.type === "event").map((f) => f.event.seq)
    expect(tradeSeqs).toEqual([11, 12, 13, 56])
    expect(gaps).toHaveLength(1)
    expect(gaps[0]?.epoch).toBe("ep-2")
    expect(reconnects).toHaveLength(2)
    expect(sleeps).toEqual([500, 500])
  })

  test("heartbeat silence watchdog fires HEARTBEAT_TIMEOUT and reconnects", async () => {
    let connCount = 0
    const reconnects: FirehoseStreamReconnect[] = []
    const client = createCandleDataFirehoseClient({
      apiKey: LIVE_KEY,
      apiUrl: "https://data.example",
      sleep: async () => {},
      webSocket: () => {
        const ws = new FakeWebSocket()
        const idx = connCount++
        queueMicrotask(() => {
          ws.emitOpen()
          if (idx === 0) {
            // Silent socket: emits nothing until heartbeat watchdog trips.
          } else {
            ws.emitMessage({ type: "event", event: makeSwapEvent(20, "ep-1") })
            ws.emitClose(1000, "done")
          }
        })
        return ws
      },
    })

    const received: FirehoseServerFrame[] = []
    for await (const frame of client.stream({
      mints: [MINT_A],
      reconnect: true,
      maxReconnects: 2,
      maxEvents: 1,
      heartbeatTimeoutMs: 30,
      onReconnect: (info) => reconnects.push(info),
    })) {
      received.push(frame)
    }

    expect(connCount).toBe(2)
    expect(reconnects).toHaveLength(1)
    expect((reconnects[0]?.error as HaccApiError)?.code).toBe("HEARTBEAT_TIMEOUT")
    expect(received).toHaveLength(1)
  })
})

describe("firehose-stream SSE Last-Event-ID resume, heartbeat watchdog, and keyedRedirectGuard", () => {
  test("SSE resumes with Last-Event-ID + since/epoch and resets heartbeat on : ping comments", async () => {
    const encoder = new TextEncoder()
    const seenRequests: Array<{ url: string; lastEventId: string | null; apiKey: string | null }> = []
    let attempt = 0

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString()
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers)
      seenRequests.push({
        url,
        lastEventId: headers.get("last-event-id"),
        apiKey: headers.get("x-api-key"),
      })
      const idx = attempt++
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          if (idx === 0) {
            controller.enqueue(encoder.encode(": ping\n\n"))
            await new Promise((r) => setTimeout(r, 15))
            controller.enqueue(encoder.encode(": ping\n\n"))
            const ev1 = JSON.stringify({ type: "event", event: makeSwapEvent(41, "ep-sse") })
            controller.enqueue(encoder.encode(`id: 41\nevent: event\ndata: ${ev1}\n\n`))
            controller.close()
          } else {
            const ev2 = JSON.stringify({ type: "event", event: makeSwapEvent(42, "ep-sse") })
            controller.enqueue(encoder.encode(`id: 42\nevent: event\ndata: ${ev2}\n\n`))
            controller.close()
          }
        },
      })
      return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch

    const client = createCandleDataFirehoseClient({
      apiKey: LIVE_KEY,
      apiUrl: "https://data.example",
      fetch: fakeFetch,
      sleep: async () => {},
    })

    const received: FirehoseServerFrame[] = []
    for await (const frame of client.events({
      mints: [MINT_A],
      reconnect: true,
      maxReconnects: 2,
      maxEvents: 2,
      heartbeatTimeoutMs: 40,
    })) {
      received.push(frame)
    }

    expect(seenRequests).toHaveLength(2)
    expect(seenRequests[0]?.apiKey).toBe(LIVE_KEY)
    expect(seenRequests[0]?.lastEventId).toBeNull()
    expect(seenRequests[1]?.lastEventId).toBe("41")
    const u2 = new URL(seenRequests[1]?.url ?? "")
    expect(u2.searchParams.get("since")).toBe("41")
    expect(u2.searchParams.get("epoch")).toBe("ep-sse")
    expect(received.filter((f) => f.type === "event").map((f) => f.event.seq)).toEqual([41, 42])
  })

  test("keyedRedirectGuard blocks cross-origin redirects for both x-api-key and Bearer on HTTP snapshots and SSE", async () => {
    for (const authHeader of ["x-api-key", "bearer"] as const) {
      const seen: string[] = []
      const fakeFetch = (async (input: string | URL | Request) => {
        seen.push(input instanceof Request ? input.url : input.toString())
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } })
      }) as unknown as typeof fetch

      const client = createCandleDataFirehoseClient({
        apiKey: LIVE_KEY,
        apiUrl: "https://data.example",
        authHeader,
        fetch: fakeFetch,
      })

      await expect(client.swaps({ mint: MINT_A })).rejects.toBeInstanceOf(CrossOriginRedirectError)
      await expect(client.flow({ mints: [MINT_A] })).rejects.toBeInstanceOf(CrossOriginRedirectError)
      const iter = client.events({ mints: [MINT_A], reconnect: true })[Symbol.asyncIterator]()
      await expect(iter.next()).rejects.toBeInstanceOf(CrossOriginRedirectError)
      expect(seen.every((u) => new URL(u).origin === "https://data.example")).toBe(true)
    }
  })
})

describe("SDK surface: CandleClient.data.{firehose,swaps,prices} and CandleClient.feed.streamSwaps", () => {
  test("CandleClient.data streams default to wss://data.candle.tv + x-api-key and fail locally on missing/test key", async () => {
    const missing = createCandleDataClient({})
    const testKey = createCandleDataClient({ apiKey: TEST_KEY })
    for (const bad of [missing, testKey]) {
      expect(() => bad.firehose.stream({ mints: [MINT_A] })).toThrow(HaccValidationError)
      expect(() => bad.swaps.stream({ mints: [MINT_A] })).toThrow(HaccValidationError)
      expect(() => bad.prices.stream({ mints: [MINT_A] })).toThrow(HaccValidationError)
      await expect(bad.firehose.swaps({ mint: MINT_A })).rejects.toBeInstanceOf(HaccValidationError)
      await expect(bad.firehose.flow({ mints: [MINT_A] })).rejects.toBeInstanceOf(HaccValidationError)
    }

    const wsSeen: Array<{ url: string; headers: Record<string, string> }> = []
    const httpSeen: Array<{ url: string; headers: Headers }> = []
    const client = new CandleClient({
      apiKey: LIVE_KEY,
      data: {
        webSocket: (url, headers) => {
          wsSeen.push({ url, headers })
          const ws = new FakeWebSocket()
          queueMicrotask(() => {
            ws.emitOpen()
            if (url.includes("/v1/swaps/stream")) {
              ws.emitMessage({
                type: "swap",
                chain: "solana",
                mint: MINT_A,
                tx_hash: "tx1",
                slot: 1,
                ts_ms: 1_765_000_000_000,
                side: "buy",
                trader: WALLET_A,
                signer: WALLET_A,
                token_amount: 10,
                quote_amount: 1,
                usd_amount: 200,
                price_usd: 20,
                mcap_usd: null,
                liquidity_usd: null,
                pool: null,
                venue: "pumpswap",
                observed_at: "2026-12-15T00:00:00.000Z",
              })
            } else if (url.includes("/v1/prices/stream")) {
              ws.emitMessage({
                type: "tick",
                chain: "solana",
                mint: MINT_A,
                price_usd: 20.5,
                market_cap_usd: null,
                liquidity_usd: null,
                slot: 2,
                tx_hash: "tx2",
                observed_at: "2026-12-15T00:00:01.000Z",
              })
            } else {
              ws.emitMessage({ type: "event", event: makeSwapEvent(1, "ep-1") })
            }
            ws.emitClose(1000, "done")
          })
          return ws
        },
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : input.toString()
          const headers = new Headers(input instanceof Request ? input.headers : init?.headers)
          httpSeen.push({ url, headers })
          if (url.includes("/v1/firehose/swaps")) {
            return new Response(
              JSON.stringify({
                chain: "solana",
                source: "firehose_ring",
                sla: "best_effort",
                mint: MINT_A,
                epoch: "ep-1",
                head_seq: 10,
                oldest_seq: 1,
                ring_frames: 10,
                as_of: "2026-12-15T00:00:00.000Z",
                limit: 10,
                count: 1,
                swaps: [makeSwapEvent(10, "ep-1")],
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          return new Response(
            JSON.stringify({
              chain: "solana",
              source: "firehose_ring",
              sla: "best_effort",
              epoch: "ep-1",
              head_seq: 10,
              oldest_seq: 1,
              ring_frames: 10,
              ring_oldest_ts_ms: 1_765_000_000_000,
              ring_newest_ts_ms: 1_765_000_001_000,
              window_seconds: 60,
              window_start_ms: 1_765_000_000_000,
              window_end_ms: 1_765_000_060_000,
              window_covered: true,
              as_of: "2026-12-15T00:00:00.000Z",
              count: 1,
              flows: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        }) as unknown as typeof fetch,
      },
    })

    for await (const _f of client.data.firehose.stream({ mints: [MINT_A], maxEvents: 1 })) {
      // consume
    }
    for await (const _f of client.data.swaps.stream({ mints: [MINT_A], events: ["migrate"], maxEvents: 1 })) {
      // consume
    }
    for await (const _f of client.data.prices.stream({ mints: [MINT_A], maxEvents: 1 })) {
      // consume
    }
    const swapsRes = await client.data.firehose.swaps({ mint: MINT_A, limit: 10 })
    const flowRes = await client.data.firehose.flow({ mints: [MINT_A, MINT_B], window_seconds: 60 })

    expect(swapsRes.count).toBe(1)
    expect(flowRes.window_seconds).toBe(60)
    expect(wsSeen.map((w) => new URL(w.url).origin)).toEqual([
      "wss://data.candle.tv",
      "wss://data.candle.tv",
      "wss://data.candle.tv",
    ])
    for (const w of wsSeen) expect(w.headers).toEqual({ "x-api-key": LIVE_KEY })
    expect(httpSeen.map((h) => new URL(h.url).pathname)).toEqual(["/v1/firehose/swaps", "/v1/firehose/flow"])
    for (const h of httpSeen) expect(h.headers.get("x-api-key")).toBe(LIVE_KEY)
  })

  test("client.feed.streamSwaps subscribes keyless to swaps:solana:<mint> and deduplicates across reconnects", async () => {
    const sockets: FakeWebSocket[] = []
    const swap1: FeedLiveSolanaSwap = {
      txHash: "tx_a",
      wallet: WALLET_A,
      side: "buy",
      tokenAmount: 500,
      usd: 100,
      priceUsd: 0.2,
      mcapUsd: 200_000,
      liquidityUsd: null,
      ts: 1_765_000_000_100,
      slot: 101,
      venue: "pumpswap",
    }
    const swap2: FeedLiveSolanaSwap = {
      ...swap1,
      txHash: "tx_b",
      side: "sell",
      priceUsd: 0.19,
      ts: 1_765_000_000_200,
      slot: 102,
    }

    // Keyless CandleClient works for public feed.streamSwaps
    const client = new CandleClient({ apiUrl: "https://api.alpha.candle.tv" })
    const frames: FeedSwapsStreamFrame[] = []
    for await (const frame of client.feed.streamSwaps(MINT_A, {
      reconnect: true,
      maxReconnects: 2,
      maxEvents: 2,
      sleep: async () => {},
      webSocket: (url, headers) => {
        expect(url).toBe("wss://api.alpha.candle.tv/api/v1/feed/stream")
        expect(headers).toEqual({})
        const ws = new FakeWebSocket()
        const idx = sockets.length
        sockets.push(ws)
        queueMicrotask(() => {
          ws.emitOpen()
          if (idx === 0) {
            ws.emitMessage({ type: "swaps_snapshot", channel: `swaps:solana:${MINT_A}`, swaps: [swap1] })
            ws.emitClose(1006, "dropped")
          } else {
            // Reconnect snapshot repeats tx_a (deduped) + live tx_b
            ws.emitMessage({ type: "swaps_snapshot", channel: `swaps:solana:${MINT_A}`, swaps: [swap1] })
            ws.emitMessage({ type: "swap", channel: `swaps:solana:${MINT_A}`, swap: swap2 })
            ws.emitClose(1000, "done")
          }
        })
        return ws
      },
    })) {
      frames.push(frame)
    }

    expect(sockets).toHaveLength(2)
    expect(JSON.parse(sockets[0]?.sent[0] ?? "{}")).toEqual({ op: "subscribe", swaps: [`swaps:solana:${MINT_A}`] })
    expect(frames).toHaveLength(2)
    expect(frames[0]?.type).toBe("swaps_snapshot")
    expect(frames[1]?.type).toBe("swap")
    if (frames[1]?.type === "swap") expect(frames[1].swap.txHash).toBe("tx_b")

    // Ring helper bounds and deduplicates newest-first
    const ring = mergeFeedSwapRing([swap1], [swap1, swap2], 1)
    expect(ring).toHaveLength(1)
    expect(ring[0]?.txHash).toBe("tx_b")

    // Rejects > 5 mints locally
    const iter = streamFeedSwaps([
      MINT_A,
      MINT_B,
      WALLET_A,
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1w",
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1x",
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1y",
    ])[Symbol.asyncIterator]()
    await expect(iter.next()).rejects.toBeInstanceOf(HaccValidationError)
  })
})
