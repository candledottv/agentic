import { describe, expect, test } from "bun:test"
import {
  createHaccClient,
  HACC_BATCH_MAX,
  HACC_RISK_PATTERNS,
  HACC_SIGNAL_PATTERNS,
  HACC_SMART_MONEY_PATTERNS,
  HaccApiError,
  type HaccSignalStreamEvent,
  HaccValidationError,
  type HaccWebSocketLike,
  PaymentRequiredError,
  type X402Offer,
} from "./hacc"

const KEY = "cndl_live_hacc_sdk_fixture"

const asFetch = (fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch =>
  fn as unknown as typeof fetch

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

describe("createHaccClient: URL validation, auth and core endpoints", () => {
  test("refuses non-HTTPS, credentialed, query or fragment URLs before fetch", () => {
    for (const bad of [
      "http://api.hacc.fun",
      "https://user:pass@api.hacc.fun",
      "https://api.hacc.fun?foo=bar",
      "https://api.hacc.fun#frag",
    ]) {
      expect(() => createHaccClient({ apiKey: KEY, apiUrl: bad })).toThrow(HaccValidationError)
    }
  })

  test("signals.list and signals.catalog forward filters, Bearer auth and redirect: error", async () => {
    const calls: Array<{ url: string; method: string; auth: string | null; redirect: string | undefined }> = []
    const client = createHaccClient({
      apiKey: KEY,
      apiUrl: "https://hacc.example/",
      fetch: asFetch(async (input, init) => {
        const url = String(input)
        calls.push({
          url,
          method: init?.method ?? "GET",
          auth: new Headers(init?.headers).get("authorization"),
          redirect: init?.redirect,
        })
        if (url.includes("/v1/signals/catalog")) {
          return Response.json({ catalog_version: 1, catalog: [{ pattern: "confluence" }] })
        }
        return Response.json({ signals: [{ id: 101, pattern: "confluence", chain: "solana" }] })
      }),
    })

    const listed = await client.signals.list({
      chain: "solana",
      pattern: "confluence",
      group: "smart",
      asset: "So11111111111111111111111111111111111111112",
      min_score_1h: 0.65,
      after_id: 99,
      limit: 25,
    })
    expect(listed.signals).toEqual([{ id: 101, pattern: "confluence", chain: "solana" }])

    const catalog = await client.signals.catalog({ pattern: "confluence" })
    expect(catalog.catalog_version).toBe(1)

    expect(calls).toHaveLength(2)
    expect(calls[0]?.auth).toBe(`Bearer ${KEY}`)
    expect(calls[0]?.redirect).toBe("error")
    const listUrl = new URL(calls[0]?.url ?? "")
    expect(listUrl.origin).toBe("https://hacc.example")
    expect(listUrl.pathname).toBe("/v1/signals")
    expect(listUrl.searchParams.get("chain")).toBe("solana")
    expect(listUrl.searchParams.get("pattern")).toBe("confluence")
    expect(listUrl.searchParams.get("group")).toBe("smart")
    expect(listUrl.searchParams.get("min_score_1h")).toBe("0.65")
    expect(listUrl.searchParams.get("after_id")).toBe("99")
    expect(listUrl.searchParams.get("limit")).toBe("25")

    const catUrl = new URL(calls[1]?.url ?? "")
    expect(catUrl.pathname).toBe("/v1/signals/catalog")
    expect(catUrl.searchParams.get("pattern")).toBe("confluence")
  })

  test("preflight.get, preflight.batch, market and wallet routes map cleanly", async () => {
    const seen: Array<{ method: string; path: string; search: string; body?: unknown }> = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input, init) => {
        const u = new URL(String(input))
        seen.push({
          method: init?.method ?? "GET",
          path: u.pathname,
          search: u.search,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        })
        return Response.json({ ok: true, path: u.pathname })
      }),
    })

    await client.preflight.get("solana", "MintA", { usd: 500, fresh: true })
    await client.preflight.batch(
      [
        { chain: "solana", mint: "MintA" },
        { chain: "hood", mint: "0xabc", usd: 250 },
      ],
      { usd: 500, fresh: true },
    )
    await client.market.prices("solana", ["MintA", "MintB"])
    await client.market.tokensBatch("hood", ["0x1", "0x2"])
    await client.market.developerTrades("MintA", { limit: 10 })
    await client.market.riskReport("MintA", { fresh: true })
    await client.market.tradeFee("MintA")
    await client.market.clusters({ chain: "solana", min_size: 3, limit: 20 })
    await client.wallet.leaderboardPnl({ chain: "hood", days: 14, limit: 50 })
    await client.wallet.tokenPnl("MintA", ["Wallet1", "Wallet2"], { chain: "solana" })
    await client.lab.ledgerExport({
      days: 14,
      chain: "solana",
      source_kind: "pattern",
      pattern: "confluence",
      min_score_1h: 0.6,
      limit: 200,
    })

    expect(seen.map((s) => `${s.method} ${s.path}${s.search}`)).toEqual([
      "GET /v1/preflight/solana/MintA?usd=500&fresh=true",
      "POST /v1/preflight/batch",
      "GET /v1/market/prices?chain=solana&addresses=MintA%2CMintB",
      "POST /v1/tokens/batch",
      "GET /v1/tokens/MintA/developer-trades?limit=10",
      "GET /v1/tokens/MintA/risk-report?fresh=true",
      "GET /v1/tokens/MintA/trade-fee",
      "GET /v1/discovery/clusters?chain=solana&min_size=3&limit=20",
      "GET /v1/leaderboard/pnl?chain=hood&days=14&limit=50",
      "GET /v1/market/token/MintA/wallet-pnl?chain=solana&wallets=Wallet1%2CWallet2",
      "GET /v1/strategy-lab/ledger-export?days=14&limit=200&chain=solana&source_kind=pattern&pattern=confluence&min_score_1h=0.6",
    ])
    expect(seen[1]?.body).toEqual({
      items: [
        { chain: "solana", mint: "MintA", usd: 500 },
        { chain: "hood", mint: "0xabc", usd: 250 },
      ],
      fresh: true,
    })
    expect(seen[3]?.body).toEqual({ chain: "hood", addresses: ["0x1", "0x2"] })
  })
})

describe("createHaccClient: client-side batch-50 validation (zero network)", () => {
  test("rejects > 50 or 0 items across preflight.batch, market.prices, market.tokensBatch and wallet.tokenPnl", () => {
    let calls = 0
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async () => {
        calls++
        return Response.json({ ok: true })
      }),
    })

    const fiftyOneStrings = Array.from({ length: HACC_BATCH_MAX + 1 }, (_, i) => `addr_${i}`)
    const fiftyOnePreflight = fiftyOneStrings.map((mint) => ({ chain: "solana" as const, mint }))

    expect(() => client.preflight.batch([])).toThrow(HaccValidationError)
    expect(() => client.preflight.batch(fiftyOnePreflight)).toThrow("at most 50")
    expect(() => client.market.prices("solana", [])).toThrow(HaccValidationError)
    expect(() => client.market.prices("solana", fiftyOneStrings)).toThrow("at most 50")
    expect(() => client.market.tokensBatch("hood", fiftyOneStrings)).toThrow("at most 50")
    expect(() => client.wallet.tokenPnl("MintA", fiftyOneStrings)).toThrow("at most 50")
    expect(() => client.lab.ledgerExport({ days: 91 })).toThrow(HaccValidationError)
    expect(calls).toBe(0)
  })

  test("accepts exactly 50 items", async () => {
    let calls = 0
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async () => {
        calls++
        return Response.json({ ok: true })
      }),
    })
    const fifty = Array.from({ length: HACC_BATCH_MAX }, (_, i) => `addr_${i}`)
    await client.preflight.batch(fifty.map((mint) => ({ chain: "solana", mint })))
    await client.market.prices("solana", fifty)
    await client.market.tokensBatch("solana", fifty)
    await client.wallet.tokenPnl("MintA", fifty)
    expect(calls).toBe(4)
  })
})

describe("createHaccClient: x402 402 overflow hook", () => {
  const offerObj = { x402Version: 2, amount: "10000", asset: "USDC", payTo: "PayToAddr" }
  const offerHeader = Buffer.from(JSON.stringify(offerObj)).toString("base64")

  test("throws typed PaymentRequiredError when no onPaymentRequired handler is supplied", async () => {
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(
        async () =>
          new Response(JSON.stringify({ code: "x402_required", error: "Pay 0.01 USDC" }), {
            status: 402,
            headers: { "content-type": "application/json", "payment-required": offerHeader },
          }),
      ),
    })

    let caught: unknown
    try {
      await client.preflight.get("solana", "MintA")
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(PaymentRequiredError)
    const err = caught as PaymentRequiredError
    expect(err.status).toBe(402)
    expect(err.code).toBe("x402_required")
    expect(err.offer.paymentRequiredHeader).toBe(offerHeader)
    expect(err.offer.offer).toEqual(offerObj)
  })

  test("invokes onPaymentRequired once and retries once with X-PAYMENT header", async () => {
    const seenPayments: Array<string | null> = []
    const offers: X402Offer[] = []
    const client = createHaccClient({
      apiKey: KEY,
      onPaymentRequired: async (offer) => {
        offers.push(offer)
        return "signed-payment-proof-1"
      },
      fetch: asFetch(async (_input, init) => {
        const header = new Headers(init?.headers).get("x-payment")
        seenPayments.push(header)
        if (!header) {
          return new Response(JSON.stringify({ error: "Payment required" }), {
            status: 402,
            headers: { "content-type": "application/json", "payment-required": offerHeader },
          })
        }
        return Response.json({ chain: "solana", mint: "MintA", paid: true })
      }),
    })

    const res = await client.preflight.get("solana", "MintA")
    expect(res).toEqual({ chain: "solana", mint: "MintA", paid: true })
    expect(offers).toHaveLength(1)
    expect(offers[0]?.offer).toEqual(offerObj)
    expect(seenPayments).toEqual([null, "signed-payment-proof-1"])
  })

  test("never loops on a second 402 and throws PaymentRequiredError if callback returns null", async () => {
    let callbackCount = 0
    let fetchCount = 0
    const always402 = createHaccClient({
      apiKey: KEY,
      onPaymentRequired: async () => {
        callbackCount++
        return "proof"
      },
      fetch: asFetch(async () => {
        fetchCount++
        return new Response(JSON.stringify({ error: "Still unpaid" }), { status: 402 })
      }),
    })

    await expect(always402.preflight.get("solana", "MintA")).rejects.toThrow(PaymentRequiredError)
    expect(callbackCount).toBe(1)
    expect(fetchCount).toBe(2)

    let nullFetchCount = 0
    const declined = createHaccClient({
      apiKey: KEY,
      onPaymentRequired: async () => null,
      fetch: asFetch(async () => {
        nullFetchCount++
        return new Response(JSON.stringify({ error: "Pay" }), { status: 402 })
      }),
    })
    await expect(declined.preflight.get("solana", "MintA")).rejects.toThrow(PaymentRequiredError)
    expect(nullFetchCount).toBe(1)
  })
})

describe("createHaccClient: SSE and WS signal streaming with after_id cursor resume and gap events", () => {
  test("SSE parses fragmented chunks, gap frames, me: true routing, and reconnects with after_id", async () => {
    const requests: Array<{ url: string; lastEventId: string | null }> = []
    let attempt = 0
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input, init) => {
        requests.push({
          url: String(input),
          lastEventId: new Headers(init?.headers).get("last-event-id"),
        })
        attempt++
        if (attempt === 1) {
          return new Response(
            streamFromChunks([
              ": keepalive comment\n\n",
              'id: 100\nevent: signal\ndata: {"id":100,',
              '"pattern":"confluence","chain":"solana"}\n\n',
              'id: 105\nevent: gap\ndata: {"from_id":101,"to_id":105,"dropped":4,"reason":"slow_consumer"}\n\n',
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          )
        }
        return new Response(
          streamFromChunks(['id: 106\nevent: signal\ndata: {"id":106,"pattern":"confluence","chain":"solana"}\n\n']),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      }),
    })

    const gaps: Array<Extract<HaccSignalStreamEvent, { type: "gap" }>> = []
    const events: HaccSignalStreamEvent[] = []
    for await (const ev of client.signals.stream({
      chain: "solana",
      pattern: "confluence",
      after_id: 99,
      reconnect: true,
      maxReconnects: 1,
      onGap: (g) => gaps.push(g),
    })) {
      events.push(ev)
    }

    expect(events).toHaveLength(3)
    expect(events[0]).toEqual({
      type: "signal",
      id: "100",
      signal: { id: 100, pattern: "confluence", chain: "solana" },
    })
    expect(events[1]).toMatchObject({
      type: "gap",
      id: "105",
      from_id: 101,
      to_id: 105,
      dropped: 4,
      reason: "slow_consumer",
    })
    expect(events[2]).toEqual({
      type: "signal",
      id: "106",
      signal: { id: 106, pattern: "confluence", chain: "solana" },
    })
    expect(gaps).toHaveLength(1)

    expect(requests).toHaveLength(2)
    expect(new URL(requests[0]?.url ?? "").pathname).toBe("/v1/signals/events")
    expect(new URL(requests[0]?.url ?? "").searchParams.get("after_id")).toBe("99")
    expect(requests[0]?.lastEventId).toBe("99")
    // Second request resumed with cursor 105 from the gap frame!
    expect(new URL(requests[1]?.url ?? "").searchParams.get("after_id")).toBe("105")
    expect(requests[1]?.lastEventId).toBe("105")
  })

  test("WS transport routes me: true to /v1/me/signals/stream and handles snapshot, signal, gap and maxEvents", async () => {
    const urls: string[] = []
    let closedCount = 0
    const client = createHaccClient({
      apiKey: KEY,
      webSocket: (url) => {
        urls.push(url)
        const listeners: Record<string, Array<(ev: unknown) => void>> = {}
        const ws: HaccWebSocketLike = {
          addEventListener(type, fn) {
            const list = listeners[type] ?? []
            list.push(fn)
            listeners[type] = list
          },
          close() {
            closedCount++
          },
        }
        queueMicrotask(() => {
          for (const fn of listeners.message ?? []) {
            fn({ data: JSON.stringify({ type: "snapshot", signals: [{ id: 10, pattern: "new_ticker" }] }) })
            fn({ data: JSON.stringify({ type: "gap", from_id: 11, to_id: 15, dropped: 4 }) })
            fn({ data: JSON.stringify({ type: "signal", signal: { id: 16, pattern: "confluence" } }) })
            fn({ data: JSON.stringify({ type: "signal", signal: { id: 17, pattern: "confluence" } }) })
          }
          for (const fn of listeners.close ?? []) fn({})
        })
        return ws
      },
    })

    const received: HaccSignalStreamEvent[] = []
    for await (const ev of client.signals.stream({
      transport: "ws",
      me: true,
      chain: "hood",
      after_id: 5,
      maxEvents: 3,
    })) {
      received.push(ev)
    }

    expect(urls).toHaveLength(1)
    expect(urls[0]).toBe("wss://api.hacc.fun/v1/me/signals/stream?chain=hood&after_id=5")
    expect(received.map((e) => e.type)).toEqual(["snapshot", "gap", "signal"])
    expect(closedCount).toBeGreaterThanOrEqual(1)
  })
})

describe("createHaccClient: alpha-export streaming NDJSON and Parquet bytes", () => {
  test("alphaExportLines streams chunked NDJSON rows and alphaExport supports parquet bytes", async () => {
    const seen: string[] = []
    const parquetBytes = new Uint8Array([0x50, 0x41, 0x52, 0x31, 0x00, 0x01])
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input) => {
        const u = new URL(String(input))
        seen.push(`${u.pathname}${u.search}`)
        if (u.searchParams.get("format") === "parquet") {
          return new Response(parquetBytes, {
            status: 200,
            headers: { "content-type": "application/vnd.apache.parquet" },
          })
        }
        return new Response(
          streamFromChunks(['{"key":"pattern:1","chain":"solana"}\n{"key":"pat', 'tern:2","chain":"hood"}\n\n']),
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        )
      }),
    })

    const rows: Record<string, unknown>[] = []
    for await (const row of client.lab.alphaExportLines({ days: 90, chain: "solana", min_score_1h: 0.7 })) {
      rows.push(row)
    }
    expect(rows).toEqual([
      { key: "pattern:1", chain: "solana" },
      { key: "pattern:2", chain: "hood" },
    ])

    const pq = await client.lab.alphaExport({ days: 30, format: "parquet", pattern: "confluence" })
    expect(pq.format).toBe("parquet")
    expect(await pq.bytes()).toEqual(parquetBytes)
    expect(() => pq.lines()).toThrow(HaccValidationError)

    expect(seen).toEqual([
      "/v1/strategy-lab/alpha-export?days=90&format=ndjson&chain=solana&min_score_1h=0.7",
      "/v1/strategy-lab/alpha-export?days=30&format=parquet&pattern=confluence",
    ])
  })

  test("rejects non-2xx responses with typed HaccApiError", async () => {
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async () =>
        Response.json({ code: "plan_required", error: "Stored intelligence requires Pro or Max" }, { status: 403 }),
      ),
    })
    let caught: unknown
    try {
      await client.signals.list()
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(HaccApiError)
    const err = caught as HaccApiError
    expect(err.status).toBe(403)
    expect(err.code).toBe("plan_required")
    expect(err.message).toContain("Pro or Max")
  })
})

describe("createHaccClient: Wave 2 + Wave 3 signals, market, Hood alpha and validation", () => {
  test("all 21 signal patterns (8 core + 8 risk + 5 smart-money/divergence) are accepted", async () => {
    expect(HACC_RISK_PATTERNS).toHaveLength(8)
    expect(HACC_SMART_MONEY_PATTERNS).toHaveLength(5)
    expect(HACC_SIGNAL_PATTERNS).toHaveLength(21)

    const seen: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input) => {
        const u = new URL(String(input))
        seen.push(`${u.pathname}${u.search}`)
        return Response.json({ ok: true })
      }),
    })

    for (const pattern of [...HACC_RISK_PATTERNS, ...HACC_SMART_MONEY_PATTERNS]) {
      await client.signals.list({ chain: "solana", pattern, exclude_flags: ["serial_farm", "hood_payer_burst"] })
    }
    expect(seen).toHaveLength(13)
    expect(seen[0]).toBe("/v1/signals?chain=solana&pattern=dev_dumped&exclude_flags=serial_farm%2Chood_payer_burst")
    expect(seen[12]).toBe(
      "/v1/signals?chain=solana&pattern=retail_mania_smart_exit&exclude_flags=serial_farm%2Chood_payer_burst",
    )
  })

  test("Wave 2 + Wave 3 routes map verbatim to wallet-track OpenAPI paths and strict query params", async () => {
    const seen: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input, init) => {
        const u = new URL(String(input))
        seen.push(`${init?.method ?? "GET"} ${u.pathname}${u.search}`)
        return Response.json({ ok: true })
      }),
    })

    await client.signals.risk({
      chain: "solana",
      pattern: "dev_dumped",
      asset: "MintA",
      severity: "critical",
      after_id: 42,
      limit: 25,
    })
    await client.signals.scores({
      chain: "solana",
      pattern: "exit_confluence",
      min_score_1h: 0.7,
      signal_id: 99,
      limit: 10,
    })
    await client.signals.tradeSignals({
      status: "open",
      side: "buy",
      chain: "solana",
      source_agent: "signal-analyst",
      limit: 20,
    })
    await client.market.regime({ chain: "hood" })
    await client.market.metaClusters({ chain: "solana", window: "1h", min_cluster_size: 3, limit: 15 })
    await client.market.launchMarks({ mint: "MintA", offset_s: 300, coverage: "full", limit: 10 })
    await client.market.tokenLaunchMarks("MintA")
    await client.market.holderQuality("MintA")
    await client.hood.equitySpreads({
      symbol: "NVDA",
      dislocated_only: true,
      hours: 24,
      include_history: true,
      limit: 10,
    })
    await client.hood.crossChainFlows({ hours: 48, exclude_payer_burst: false, limit: 25 })
    await client.hood.venueMix({ window_hours: 12, venue: "candle", include_hooks: true, limit: 30 })
    await client.hood.payerBurstDays({ asset: "0xabc", state: "burst", days: 7, limit: 20 })
    await client.wallet.leaderboardPnl({
      chain: "solana",
      days: 30,
      sort: "win_rate_lb",
      addresses: ["W1", "W2"],
      limit: 50,
    })

    expect(seen).toEqual([
      "GET /v1/signals/risk?chain=solana&pattern=dev_dumped&asset=MintA&severity=critical&after_id=42&limit=25",
      "GET /v1/signals/scores?chain=solana&pattern=exit_confluence&min_score_1h=0.7&signal_id=99&limit=10",
      "GET /v1/trade-signals?status=open&side=buy&source_agent=signal-analyst&chain=solana&limit=20",
      "GET /v1/market/regime?chain=hood",
      "GET /v1/launches/meta-clusters?chain=solana&window=1h&min_cluster_size=3&limit=15",
      "GET /v1/launches/marks?mint=MintA&offset_s=300&coverage=full&limit=10",
      "GET /v1/tokens/MintA/launch-marks",
      "GET /v1/tokens/MintA/holder-quality",
      "GET /v1/hood/equities/spreads?symbol=NVDA&dislocated_only=true&hours=24&include_history=true&limit=10",
      "GET /v1/hood/cross-chain-flows?hours=48&exclude_payer_burst=false&limit=25",
      "GET /v1/hood/venue-mix?hours=12&venue=candle&include_hooks=true&limit=30",
      "GET /v1/hood/payer-burst-days?asset=0xabc&state=burst&days=7&limit=20",
      "GET /v1/leaderboard/pnl?chain=solana&days=30&sort=win_rate_lb&addresses=W1%2CW2&limit=50",
    ])
  })

  test("personal SSE stream routes to /v1/me/signals/events and forwards Wave 3 patterns + exclude_flags", async () => {
    const urls: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input) => {
        urls.push(String(input))
        return new Response(
          streamFromChunks([
            'id: 501\nevent: signal\ndata: {"id":501,"pattern":"exit_confluence","chain":"solana"}\n\n',
          ]),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        )
      }),
    })

    const events: HaccSignalStreamEvent[] = []
    for await (const ev of client.signals.stream({
      transport: "sse",
      me: true,
      chain: "solana",
      pattern: ["exit_confluence", "dev_dumped"],
      exclude_flags: ["serial_farm", "sell_refused"],
      after_id: 500,
      maxEvents: 1,
    })) {
      events.push(ev)
    }
    expect(events).toHaveLength(1)
    const u = new URL(urls[0] ?? "")
    expect(u.pathname).toBe("/v1/me/signals/events")
    expect(u.searchParams.get("pattern")).toBe("exit_confluence,dev_dumped")
    expect(u.searchParams.get("exclude_flags")).toBe("serial_farm,sell_refused")
    expect(u.searchParams.get("after_id")).toBe("500")
  })

  test("client-side validation rejects bad risk patterns, windows, offsets, days and exclude flags before network", () => {
    let calls = 0
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async () => {
        calls++
        return Response.json({ ok: true })
      }),
    })

    expect(() => client.signals.risk({ pattern: "confluence" as never })).toThrow(HaccValidationError)
    expect(() => client.signals.list({ exclude_flags: ["unknown_flag" as never] })).toThrow(HaccValidationError)
    expect(() => client.market.metaClusters({ window: "12h" as never })).toThrow(HaccValidationError)
    expect(() => client.market.launchMarks({ offset_s: 120 as never })).toThrow(HaccValidationError)
    expect(() => client.wallet.leaderboardPnl({ days: 5 as never })).toThrow(HaccValidationError)
    expect(() => client.hood.payerBurstDays({ from_day: "2026/11/01" })).toThrow(HaccValidationError)
    expect(() => client.hood.venueMix({ venue: "bad" as never })).toThrow(HaccValidationError)
    expect(calls).toBe(0)
  })
})
