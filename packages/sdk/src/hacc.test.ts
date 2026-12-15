import { describe, expect, test } from "bun:test"
import {
  createHaccClient,
  HACC_BATCH_MAX,
  HACC_FIRST_BUYERS_LIMIT_MAX,
  HACC_LEDGER_EXPORT_MAX_X_MAX,
  HACC_LEDGER_EXPORT_WALLETS_MAX,
  HACC_PIT_ADDRESS_MAX,
  HACC_PIT_ADDRESS_MIN,
  HACC_RISK_PATTERNS,
  HACC_SIGNAL_PATTERNS,
  HACC_SMART_MONEY_PATTERNS,
  HaccApiError,
  type HaccSignalStreamEvent,
  HaccValidationError,
  type HaccWebSocketLike,
  isHaccLabQuota,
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

    // maxReconnects counts reconnects in a row with no new event: the second connection yielded 106,
    // so a third opens; it only replays 106, which is dropped, and the stream ends there.
    expect(requests).toHaveLength(3)
    expect(new URL(requests[0]?.url ?? "").pathname).toBe("/v1/signals/events")
    expect(new URL(requests[0]?.url ?? "").searchParams.get("after_id")).toBe("99")
    expect(requests[0]?.lastEventId).toBe("99")
    // Second request resumed with cursor 105 from the gap frame!
    expect(new URL(requests[1]?.url ?? "").searchParams.get("after_id")).toBe("105")
    expect(requests[1]?.lastEventId).toBe("105")
    expect(new URL(requests[2]?.url ?? "").searchParams.get("after_id")).toBe("106")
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
    expect(urls[0]).toBe("wss://data.candle.tv/v1/me/signals/stream?chain=hood&after_id=5")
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

describe("createHaccClient: signal truth, slices, groups, regime history and launch-marks export", () => {
  function recorder(answer: (url: URL, method: string) => Response) {
    const calls: Array<{ method: string; url: URL; body: unknown }> = []
    const client = createHaccClient({
      apiKey: KEY,
      apiUrl: "https://hacc.example",
      fetch: asFetch(async (input, init) => {
        const url = new URL(String(input))
        const method = init?.method ?? "GET"
        calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined })
        return answer(url, method)
      }),
    })
    return { client, calls }
  }

  test("each operation sends the contract's method, path, query and body", async () => {
    const { client, calls } = recorder((url) =>
      url.pathname === "/v1/slices/7/backtest"
        ? Response.json({ job_id: 41, slice_id: 7, poll: "/v1/strategy-lab/replay/41" }, { status: 202 })
        : Response.json({ ok: true }),
    )
    await client.signals.health()
    await client.signals.scorecard({
      pattern: "confluence",
      rule_id: 10,
      chain: "solana",
      horizon: "1h",
      status: "proven",
      limit: 5,
    })
    await client.signals.risk({ exclude_flags: ["serial_farm", "burst"], after_id: 9 })
    await client.slices.create({ name: "lb60", chain: "solana", where: [">=", "win_rate_lb_30d", 0.6] })
    await client.slices.create({ name: "two", chain: "hood", wallets: ["0xabc", "0xdef"] })
    await client.slices.list()
    await client.slices.get(7, { at: "2026-12-01T00:00:00Z" })
    await client.slices.coverage(7, { from: "2026-11-20T00:00:00Z" })
    const started = await client.slices.backtest(7, {
      from: "2026-11-20T00:00:00Z",
      to: "2026-12-01T00:00:00Z",
      exit: { take_profit_pct: 100, stop_loss_pct: 40, max_hold_hours: 24 },
    })
    await client.slices.scorecard(7)
    await client.slices.live(7, { group_name: "lb60 live" })
    await client.slices.delete(7)
    await client.groups.list({ q: "kol", sort: "recent", limit: 20 })
    await client.groups.get(12)
    await client.market.regimeHistory({ chain: "hood", limit: 3 })

    expect(started.job_id).toBe(41)
    expect(calls.map((c) => `${c.method} ${c.url.pathname}${c.url.search}`)).toEqual([
      "GET /v1/signals/health",
      "GET /v1/signals/scorecard?pattern=confluence&rule_id=10&chain=solana&horizon=1h&status=proven&limit=5",
      "GET /v1/signals/risk?exclude_flags=serial_farm%2Cburst&after_id=9",
      "POST /v1/slices",
      "POST /v1/slices",
      "GET /v1/slices",
      "GET /v1/slices/7?at=2026-12-01T00%3A00%3A00Z",
      "GET /v1/slices/7/coverage?from=2026-11-20T00%3A00%3A00Z",
      "POST /v1/slices/7/backtest",
      "POST /v1/slices/7/scorecard",
      "POST /v1/slices/7/live",
      "DELETE /v1/slices/7",
      "GET /v1/groups?q=kol&sort=recent&limit=20",
      "GET /v1/groups/12",
      "GET /v1/market/regime/history?chain=hood&limit=3",
    ])
    expect(calls[3]?.body).toEqual({ name: "lb60", chain: "solana", where: [">=", "win_rate_lb_30d", 0.6] })
    expect(calls[4]?.body).toEqual({ name: "two", chain: "hood", wallets: ["0xabc", "0xdef"] })
    expect(calls[8]?.body).toEqual({
      from: "2026-11-20T00:00:00Z",
      to: "2026-12-01T00:00:00Z",
      exit: { take_profit_pct: 100, stop_loss_pct: 40, max_hold_hours: 24 },
    })
    expect(calls[10]?.body).toEqual({ group_name: "lb60 live" })
  })

  test("refuses a bad slice, id, cursor or scorecard filter before any request", async () => {
    const { client, calls } = recorder(() => Response.json({ ok: true }))
    expect(() => client.slices.create({ name: "x", chain: "solana" } as never)).toThrow(HaccValidationError)
    expect(() =>
      client.slices.create({ name: "x", chain: "solana", wallets: ["a"], where: ["known", "x"] } as never),
    ).toThrow(HaccValidationError)
    expect(() => client.slices.create({ name: "x", chain: "solana", wallets: [] })).toThrow(HaccValidationError)
    expect(() => client.slices.get(0)).toThrow(HaccValidationError)
    expect(() => client.slices.backtest(1, { from: "a", to: "b", exit: null as never })).toThrow(HaccValidationError)
    expect(() => client.signals.scorecard({ horizon: "2h" as never })).toThrow(HaccValidationError)
    // hacc refuses a customer limit above 200 on these routes, so the client refuses it first.
    expect(() => client.signals.scorecard({ limit: 201 })).toThrow(HaccValidationError)
    for (const rule_id of [0, -1, 1.5, Number.NaN])
      expect(() => client.signals.scorecard({ rule_id })).toThrow(HaccValidationError)
    expect(() => client.groups.list({ limit: 201 })).toThrow(HaccValidationError)
    expect(() => client.market.regimeHistory({ chain: "solana", limit: 201 })).toThrow(HaccValidationError)
    await expect(client.lab.launchMarksExport({ limit: 201 })).rejects.toThrow(HaccValidationError)
    await expect(client.lab.alphaExport({ limit: 201 })).rejects.toThrow(HaccValidationError)
    expect(() => client.groups.list({ sort: "size" as never })).toThrow(HaccValidationError)
    await expect(client.lab.launchMarksExport({ after_at: "2026-12-01T00:00:00Z" })).rejects.toThrow(
      HaccValidationError,
    )
    expect(calls).toHaveLength(0)
  })

  test("a timeout names the route and the limit", async () => {
    const client = createHaccClient({
      apiKey: KEY,
      callTimeoutMs: 20,
      fetch: asFetch(
        (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
          }),
      ),
    })
    const err = await client.signals.scorecard({ chain: "solana" }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HaccApiError)
    expect((err as HaccApiError).code).toBe("TIMEOUT")
    expect((err as HaccApiError).route).toBe("GET /v1/signals/scorecard")
    expect((err as HaccApiError).message).toBe("Candle Data GET /v1/signals/scorecard timed out after 0.02 s.")
  })

  test("launchMarksExport reads NDJSON rows and the cursor headers", async () => {
    const { client, calls } = recorder(
      () =>
        new Response('{"mint":"m1","launched_at":"2026-12-01T00:00:00Z"}\n{"mint":"m2"}\n', {
          headers: {
            "content-type": "application/x-ndjson",
            "x-launch-marks-export-schema-version": "launch_marks_export_v1",
            "x-launch-marks-export-truncated": "true",
            "x-launch-marks-export-next-after-at": "2026-12-01T00:05:00Z",
            "x-launch-marks-export-next-after-mint": "m2",
          },
        }),
    )
    const page = await client.lab.launchMarksExport({ since: "2026-12-01T00:00:00Z", limit: 2 })
    expect(calls[0]?.url.pathname).toBe("/v1/strategy-lab/launch-marks-export")
    expect(calls[0]?.url.searchParams.get("limit")).toBe("2")
    expect(page).toEqual({
      schema_version: "launch_marks_export_v1",
      row_count: 2,
      truncated: true,
      next_after_at: "2026-12-01T00:05:00Z",
      next_after_mint: "m2",
      rows: [{ mint: "m1", launched_at: "2026-12-01T00:00:00Z" }, { mint: "m2" }],
    })
  })

  test("score frames are their own event and never move the resume cursor", async () => {
    const urls: string[] = []
    let round = 0
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input) => {
        urls.push(String(input))
        round++
        const body =
          round === 1
            ? 'id: 10\nevent: signal\ndata: {"type":"signal","signal":{"id":10}}\n\nevent: score\ndata: {"type":"score","signal_id":3,"score_1h":0.71,"score_24h":null}\n\n'
            : 'id: 11\nevent: signal\ndata: {"type":"signal","signal":{"id":11}}\n\n'
        return new Response(streamFromChunks([body]), { headers: { "content-type": "text/event-stream" } })
      }),
    })
    const events: HaccSignalStreamEvent[] = []
    for await (const ev of client.signals.stream({ reconnect: true, maxReconnects: 1, maxEvents: 3 })) events.push(ev)
    expect(events.map((e) => e.type)).toEqual(["signal", "score", "signal"])
    expect(events[1]).toEqual({
      type: "score",
      signal_id: 3,
      score_1h: 0.71,
      score_24h: null,
      raw: { type: "score", signal_id: 3, score_1h: 0.71, score_24h: null },
    })
    expect(new URL(urls[1] ?? "").searchParams.get("after_id")).toBe("10")
  })

  test("a live slice streams its group on the personal stream; a slice not live is refused", async () => {
    const seen: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input) => {
        const url = new URL(String(input))
        seen.push(`${url.pathname}${url.search}`)
        if (url.pathname === "/v1/slices/7") return Response.json({ slice: { id: 7, group_id: 55 } })
        if (url.pathname === "/v1/slices/8") return Response.json({ slice: { id: 8, group_id: null } })
        if (url.pathname === "/v1/me/groups") return Response.json({ groups: [{ id: 55, name: "lb60 live" }] })
        return new Response(streamFromChunks(['id: 1\nevent: signal\ndata: {"signal":{"id":1}}\n\n']), {
          headers: { "content-type": "text/event-stream" },
        })
      }),
    })
    const events: HaccSignalStreamEvent[] = []
    for await (const ev of client.slices.stream(7, { chain: "solana", maxEvents: 1 })) events.push(ev)
    expect(events).toHaveLength(1)
    expect(seen).toEqual(["/v1/slices/7", "/v1/me/groups", "/v1/me/signals/events?chain=solana&group=lb60+live"])

    const refused = await (async () => {
      for await (const _ of client.slices.stream(8)) return null
    })().catch((e: unknown) => e)
    expect((refused as HaccApiError).code).toBe("SLICE_NOT_LIVE")
  })
})

describe("createHaccClient: your own groups and point-in-time wallet reads", () => {
  const SOL = "So11111111111111111111111111111111111111112"
  const HOOD = "0x1111111111111111111111111111111111111111"

  test("groups.mine, pit.attributes and pit.wallet map to their routes and return the body unchanged", async () => {
    const seen: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input, init) => {
        const url = new URL(String(input))
        seen.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`)
        return Response.json({ path: url.pathname, as_of: url.searchParams.get("as_of") })
      }),
    })
    expect(await client.groups.mine()).toEqual({ path: "/v1/me/groups", as_of: null })
    await client.pit.attributes()
    await client.pit.wallet(SOL)
    await client.pit.wallet(` ${HOOD} `, { chain: "hood", at: "2026-11-01T12:00:00Z" })
    expect(await client.pit.wallet(SOL, { at: "2026-11-01" })).toEqual({
      path: `/v1/pit/wallets/${SOL}`,
      as_of: "2026-11-01",
    })
    expect(seen).toEqual([
      "GET /v1/me/groups",
      "GET /v1/pit/attributes",
      `GET /v1/pit/wallets/${SOL}`,
      `GET /v1/pit/wallets/${HOOD}?chain=hood&as_of=2026-11-01T12%3A00%3A00Z`,
      `GET /v1/pit/wallets/${SOL}?as_of=2026-11-01`,
    ])
  })

  test("pit.wallet refuses a short or long address, an unknown chain and a moment that is not ISO, before any request", () => {
    let calls = 0
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async () => {
        calls++
        return Response.json({})
      }),
    })
    const refused: Array<[string, Parameters<typeof client.pit.wallet>[1], string]> = [
      ["", {}, "INVALID_ADDRESS"],
      ["a".repeat(HACC_PIT_ADDRESS_MIN - 1), {}, "INVALID_ADDRESS"],
      ["a".repeat(HACC_PIT_ADDRESS_MAX + 1), {}, "INVALID_ADDRESS"],
      [SOL, { chain: "base" as never }, "INVALID_CHAIN"],
      [SOL, { at: "last tuesday" }, "INVALID_AT"],
      [SOL, { at: "2026-13-01" }, "INVALID_AT"],
      [SOL, { at: "1700000000" }, "INVALID_AT"],
    ]
    for (const [address, opts, code] of refused) {
      let caught: unknown
      try {
        void client.pit.wallet(address, opts)
      } catch (e) {
        caught = e
      }
      expect([address, opts, caught instanceof HaccValidationError && caught.code]).toEqual([address, opts, code])
    }
    expect(() => client.pit.wallet("a".repeat(HACC_PIT_ADDRESS_MIN))).not.toThrow()
    expect(() => client.pit.wallet("a".repeat(HACC_PIT_ADDRESS_MAX))).not.toThrow()
    expect(calls).toBe(2)
  })
})

describe("createHaccClient: payment only on opt-in, ledger filters, dry-run count and sizing", () => {
  const SOL = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1"
  const HOOD = "0x1111111111111111111111111111111111111111"
  const quota = {
    error: "daily export allowance reached",
    code: "lab_quota",
    allowance: "exports",
    quota: 200,
    cap: 200,
    used: 200,
    resets_at: "2026-12-08T00:00:00.000Z",
  }

  test("no request carries X-Hacc-Pay or X-PAYMENT unless pay is x402; a 429 lab_quota is a typed error", async () => {
    const seen: Headers[] = []
    const make = (pay?: "x402") =>
      createHaccClient({
        apiKey: KEY,
        apiUrl: "https://hacc.example",
        ...(pay ? { pay } : {}),
        fetch: asFetch(async (_input, init) => {
          seen.push(new Headers(init?.headers))
          return Response.json(quota, { status: 429 })
        }),
      })
    const err = await make()
      .lab.ledgerExport({ min_max_x: 2 })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(HaccApiError)
    expect((err as HaccApiError).status).toBe(429)
    expect(isHaccLabQuota((err as HaccApiError).body)).toBe(true)
    expect(seen[0]?.has("x-hacc-pay")).toBe(false)
    expect(seen[0]?.has("x-payment")).toBe(false)
    await make("x402")
      .lab.ledgerExport()
      .catch(() => undefined)
    expect(seen[1]?.get("x-hacc-pay")).toBe("x402")
    expect(seen[1]?.has("x-payment")).toBe(false)
    expect(isHaccLabQuota({ code: "lab_busy" })).toBe(false)
    expect(() => createHaccClient({ apiKey: KEY, pay: "card" as "x402" })).toThrow(HaccValidationError)
  })

  test("asking for an offer pays nothing: a 402 without onPaymentRequired throws and is never retried", async () => {
    let calls = 0
    const client = createHaccClient({
      apiKey: KEY,
      apiUrl: "https://hacc.example",
      pay: "x402",
      fetch: asFetch(async (_input, init) => {
        calls++
        expect(new Headers(init?.headers).has("x-payment")).toBe(false)
        return Response.json({ error: "payment required", code: "PAYMENT_REQUIRED" }, { status: 402 })
      }),
    })
    await expect(client.lab.ledgerExport()).rejects.toBeInstanceOf(PaymentRequiredError)
    expect(calls).toBe(1)
  })

  test("ledgerExport sends wallet, group, slice and max_x filters as hacc reads them", async () => {
    const urls: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      apiUrl: "https://hacc.example",
      fetch: asFetch(async (input) => {
        urls.push(String(input))
        return Response.json({ rows: [{ wallet_id: 7, wallet_address: SOL }], truncated: false })
      }),
    })
    const body = await client.lab.ledgerExport({
      wallet_ids: [7, 9],
      addresses: [SOL, HOOD],
      group: " kol ",
      slice_id: 20,
      min_max_x: 2,
      limit: 5,
    })
    expect((body.rows as Array<{ wallet_address: string }>)[0]?.wallet_address).toBe(SOL)
    expect(Object.fromEntries(new URL(urls[0] as string).searchParams)).toEqual({
      limit: "5",
      wallet_ids: "7,9",
      addresses: `${SOL},${HOOD}`,
      group: "kol",
      slice_id: "20",
      min_max_x: "2",
    })
  })

  test("ledgerExport refuses a bad wallet filter, group, slice or max_x before any request", () => {
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async () => {
        throw new Error("no request expected")
      }),
    })
    const bad = [
      { wallet_ids: [] },
      { wallet_ids: [0] },
      { wallet_ids: Array.from({ length: HACC_LEDGER_EXPORT_WALLETS_MAX + 1 }, (_, i) => i + 1) },
      { addresses: ["not-an-address"] },
      { addresses: Array.from({ length: HACC_LEDGER_EXPORT_WALLETS_MAX + 1 }, () => SOL) },
      { group: " " },
      { group: "g".repeat(81) },
      { slice_id: 1.5 },
      { min_max_x: 0 },
      { min_max_x: HACC_LEDGER_EXPORT_MAX_X_MAX + 1 },
      { min_max_x: Number.NaN },
    ]
    for (const params of bad) expect(() => client.lab.ledgerExport(params)).toThrow(HaccValidationError)
  })

  test("slices.count posts a list or a predicate with at; backtest sends sizing and refuses a bad one", async () => {
    const calls: Array<[string, string, unknown]> = []
    const client = createHaccClient({
      apiKey: KEY,
      apiUrl: "https://hacc.example",
      fetch: asFetch(async (input, init) => {
        calls.push([init?.method ?? "GET", new URL(String(input)).pathname, JSON.parse(String(init?.body ?? "null"))])
        return String(input).endsWith("/count")
          ? Response.json({
              chain: "solana",
              as_of: "2026-12-07T10:00:00.000Z",
              members: 2806,
              untracked: 1989,
              slice_wallet_cap: 1000,
              population: "every trader on the first-buyer tape",
            })
          : Response.json({ job_id: 9, slice_id: 20, sizing: { max_concurrent: 50 } }, { status: 202 })
      }),
    })
    const where = [">=", "first20_reached_5x_30d", 3]
    const window = { from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z" }
    expect((await client.slices.count({ chain: "solana", where, at: "2026-12-07T00:00:00Z" })).members).toBe(2806)
    await client.slices.count({ chain: "hood", wallets: [HOOD] })
    const started = await client.slices.backtest(20, {
      ...window,
      exit: { max_hold_hours: 24 },
      sizing: { max_concurrent: 50 },
    })
    expect(started.sizing).toEqual({ max_concurrent: 50 })
    expect(calls).toEqual([
      ["POST", "/v1/slices/count", { chain: "solana", where, at: "2026-12-07T00:00:00Z" }],
      ["POST", "/v1/slices/count", { chain: "hood", wallets: [HOOD] }],
      ["POST", "/v1/slices/20/backtest", { ...window, exit: { max_hold_hours: 24 }, sizing: { max_concurrent: 50 } }],
    ])
    const refused = [
      () => client.slices.count({ chain: "solana" } as never),
      () => client.slices.count({ chain: "solana", wallets: [SOL], where } as never),
      () => client.slices.count({ chain: "eth" as "solana", where }),
      () => client.slices.count({ chain: "solana", where, at: "2026-12-07" }),
      () => client.slices.count({ chain: "solana", wallets: ["x".repeat(65)] }),
      () => client.slices.backtest(20, { ...window, exit: {}, sizing: { max_concurrent: 0 } }),
      () => client.slices.backtest(20, { ...window, exit: {}, sizing: { max_concurrent: 2.5 } }),
      () => client.slices.backtest(20, { ...window, exit: {}, sizing: { usd_per_trade: -1 } }),
    ]
    for (const call of refused) expect(call).toThrow(HaccValidationError)
    expect(calls.length).toBe(3)
  })
})

describe("createHaccClient: dataset day files and the first-buyer tape", () => {
  const SOL = "So11111111111111111111111111111111111111112"
  const HOOD = "0x1111111111111111111111111111111111111111"
  const FILE = new TextEncoder().encode("PAR1 day file bytes PAR1")
  const sha = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  const SHA = sha(FILE)
  const fileHeaders = (extra: Record<string, string> = {}) => ({
    "content-type": "application/vnd.apache.parquet",
    "x-dataset-sha256": SHA,
    "x-dataset-rows": "1527",
    "x-dataset-schema-version": "ledger.1",
    ...extra,
  })

  const codeOf = async (call: () => Promise<unknown>) => {
    try {
      await call()
      return "resolved"
    } catch (e) {
      return e instanceof HaccApiError || e instanceof HaccValidationError ? e.code : String(e)
    }
  }

  test("pit.firstBuyers maps a launch read and a trader page to the route and returns the body unchanged", async () => {
    const seen: string[] = []
    const body = { chain: "hood", as_of: "2026-12-08T00:00:00.000Z", wallet: HOOD, entries: [], next_cursor: "abc" }
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input) => {
        const url = new URL(String(input))
        seen.push(`${url.pathname}${url.search}`)
        return Response.json(body)
      }),
    })
    expect(await client.pit.firstBuyers({ wallet: HOOD, limit: 500, cursor: "abc", since: "2026-11-10" })).toEqual(body)
    await client.pit.firstBuyers({ mint: SOL, chain: "solana", at: "2026-12-07T12:00:00Z", limit: 1 })
    expect(seen).toEqual([
      `/v1/pit/first-buyers?wallet=${HOOD}&since=2026-11-10&limit=500&cursor=abc`,
      `/v1/pit/first-buyers?mint=${SOL}&chain=solana&as_of=2026-12-07T12%3A00%3A00Z&limit=1`,
    ])
  })

  test("pit.firstBuyers refuses what the route refuses, before any request", () => {
    let calls = 0
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async () => {
        calls++
        return Response.json({})
      }),
    })
    const refused: Array<[Parameters<typeof client.pit.firstBuyers>[0], string]> = [
      [{}, "INVALID_FIRST_BUYERS"],
      [{ mint: SOL, wallet: HOOD }, "INVALID_FIRST_BUYERS"],
      [{ mint: SOL, since: "2026-11-01" }, "INVALID_FIRST_BUYERS"],
      [{ mint: SOL, cursor: "abc" }, "INVALID_FIRST_BUYERS"],
      [{ mint: "a".repeat(HACC_PIT_ADDRESS_MIN - 1) }, "INVALID_ADDRESS"],
      [{ wallet: "a".repeat(HACC_PIT_ADDRESS_MAX + 1) }, "INVALID_ADDRESS"],
      [{ wallet: HOOD, limit: 0 }, "INVALID_LIMIT"],
      [{ wallet: HOOD, limit: HACC_FIRST_BUYERS_LIMIT_MAX + 1 }, "INVALID_LIMIT"],
      [{ wallet: HOOD, limit: 2.5 }, "INVALID_LIMIT"],
      [{ wallet: HOOD, at: "yesterday" }, "INVALID_AT"],
      [{ wallet: HOOD, since: "1700000000" }, "INVALID_AT"],
      [{ wallet: HOOD, cursor: "" }, "INVALID_CURSOR"],
      [{ wallet: HOOD, chain: "base" as never }, "INVALID_CHAIN"],
    ]
    for (const [params, code] of refused) {
      let caught: unknown
      try {
        void client.pit.firstBuyers(params)
      } catch (e) {
        caught = e
      }
      expect([params, caught instanceof HaccValidationError && caught.code]).toEqual([params, code])
    }
    expect(calls).toBe(0)
  })

  test("datasets.list maps its filters, returns the manifest unchanged, and refuses one without files", async () => {
    const manifest = {
      plan: "pro",
      window_days: 30,
      newest_settled_day: "2026-12-06",
      export_pages_spent: 0,
      datasets: [
        {
          dataset: "ledger",
          schema_version: "ledger.1",
          columns: [{ name: "key", type: "STRING", nullable: false, known_at: "emitted_at", feature: true }],
          files: [
            {
              chain: "hood",
              day: "2026-12-06",
              schema_version: "ledger.1",
              rows: 1527,
              bytes: FILE.byteLength,
              sha256: SHA,
              published_at: "2026-12-08T00:40:00.000Z",
              url: "/v1/datasets/ledger/hood/2026-12-06?schema_version=ledger.1",
            },
          ],
        },
      ],
    }
    let answer: unknown = manifest
    const seen: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input) => {
        const url = new URL(String(input))
        seen.push(`${url.pathname}${url.search}`)
        return Response.json(answer)
      }),
    })
    expect(await client.datasets.list({ dataset: "ledger", chain: "hood" })).toEqual(manifest as never)
    await client.datasets.list()
    expect(seen).toEqual(["/v1/datasets?dataset=ledger&chain=hood", "/v1/datasets"])
    answer = { datasets: [{ dataset: "ledger", files: [{ day: "2026-12-06" }] }] }
    expect(await codeOf(() => client.datasets.list())).toBe("BAD_RESPONSE")
    expect(await codeOf(() => client.datasets.list({ dataset: "../ledger" }))).toBe("INVALID_DATASET")
    expect(seen.length).toBe(3)
  })

  test("datasets.download returns the file only when it hashes to the manifest's sha256", async () => {
    let body: () => BodyInit = () => FILE
    let headers = fileHeaders()
    const seen: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input, init) => {
        const url = new URL(String(input))
        seen.push(`${init?.redirect} ${url.pathname}${url.search}`)
        return new Response(body(), { status: 200, headers })
      }),
    })
    const got = await client.datasets.download({
      dataset: "ledger",
      chain: "hood",
      day: "2026-12-06",
      schema_version: "ledger.1",
      sha256: SHA,
    })
    expect([got.sha256, got.rows, got.schema_version, [...got.data]]).toEqual([SHA, 1527, "ledger.1", [...FILE]])
    expect(seen).toEqual(["manual /v1/datasets/ledger/hood/2026-12-06?schema_version=ledger.1"])

    const flipped = FILE.slice()
    flipped[3] = (flipped[3] as number) ^ 1
    body = () => flipped
    expect(await codeOf(() => client.datasets.download({ dataset: "ledger", chain: "hood", day: "2026-12-06" }))).toBe(
      "DATASET_SHA256_MISMATCH",
    )
    headers = fileHeaders({ "x-dataset-sha256": sha(flipped) })
    expect(
      await codeOf(() =>
        client.datasets.download({ dataset: "ledger", chain: "hood", day: "2026-12-06", sha256: SHA }),
      ),
    ).toBe("DATASET_SHA256_MISMATCH")

    headers = fileHeaders({ "content-length": String(FILE.byteLength) })
    body = () => FILE.slice(0, 10)
    expect(await codeOf(() => client.datasets.download({ dataset: "ledger", chain: "hood", day: "2026-12-06" }))).toBe(
      "DOWNLOAD_INTERRUPTED",
    )
    headers = fileHeaders()
    body = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(FILE.slice(0, 8))
          controller.error(new Error("socket hang up"))
        },
      })
    expect(await codeOf(() => client.datasets.download({ dataset: "ledger", chain: "hood", day: "2026-12-06" }))).toBe(
      "DOWNLOAD_INTERRUPTED",
    )
  })

  test("datasets.download gives up on a body that stops sending", async () => {
    const client = createHaccClient({
      apiKey: KEY,
      callTimeoutMs: 50,
      fetch: asFetch(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(FILE.slice(0, 8))
              },
            }),
            { status: 200, headers: fileHeaders() },
          ),
      ),
    })
    expect(await codeOf(() => client.datasets.download({ dataset: "ledger", chain: "hood", day: "2026-12-06" }))).toBe(
      "DOWNLOAD_STALLED",
    )
  })

  test("datasets.download follows a redirect to an https download without the key, and refuses any other", async () => {
    let location = "https://bucket.example/ledger.parquet?sig=1"
    const seen: Array<[string, string | null]> = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input, init) => {
        const url = new URL(String(input))
        seen.push([url.host, new Headers(init?.headers).get("authorization")])
        if (url.host === "data.candle.tv")
          return new Response(null, { status: 302, headers: { ...fileHeaders(), location } })
        return new Response(FILE, { status: 200, headers: { "content-type": "application/octet-stream" } })
      }),
    })
    const got = await client.datasets.download({ dataset: "ledger", chain: "hood", day: "2026-12-06", sha256: SHA })
    expect(got.rows).toBe(1527)
    expect(seen).toEqual([
      ["data.candle.tv", `Bearer ${KEY}`],
      ["bucket.example", null],
    ])
    location = "http://bucket.example/ledger.parquet"
    expect(await codeOf(() => client.datasets.download({ dataset: "ledger", chain: "hood", day: "2026-12-06" }))).toBe(
      "BAD_REDIRECT",
    )
  })

  test("datasets.hours asks for hour files, and an hour opens as a stream with the reducer that wrote it", async () => {
    const entry = { dataset: "flow_pools", period: "hour", schema_version: "flow_pools.1", columns: [] }
    const listed = {
      chain: "solana",
      hour: "2026-12-11T16",
      schema_version: "flow_pools.1",
      reducer_version: "flow-r3",
      rows: 12,
      bytes: 9,
      sha256: SHA,
      url: "/x",
    }
    const manifest = { period: "hour", newest_hour: "2026-12-11T17", datasets: [{ ...entry, files: [listed] }] }
    let answer: unknown = manifest
    let cancelled = 0
    const seen: string[] = []
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async (input) => {
        const url = new URL(String(input))
        seen.push(`${url.pathname}${url.search}`)
        if (url.pathname === "/v1/datasets") return Response.json(answer)
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(FILE.slice(0, 8))
            controller.enqueue(FILE.slice(8))
            controller.close()
          },
          cancel() {
            cancelled++
          },
        })
        const length = String(FILE.byteLength)
        return new Response(body, {
          status: 200,
          headers: fileHeaders({ "content-length": length, "x-dataset-reducer-version": "flow-r3" }),
        })
      }),
    })
    expect(
      await client.datasets.hours({ dataset: "flow_pools", chain: "solana", from: "2026-12-10", to: "2026-12-11" }),
    ).toEqual(manifest as never)
    const file = {
      dataset: "flow_pools",
      chain: "solana",
      hour: "2026-12-11T16",
      schema_version: "flow_pools.1",
    } as const
    const got = await client.datasets.open(file)
    const chunks: number[] = []
    for await (const chunk of got.body) chunks.push(...chunk)
    expect([got.hour, got.day, got.reducer_version, got.sha256, got.bytes, chunks]).toEqual([
      "2026-12-11T16",
      "2026-12-11",
      "flow-r3",
      SHA,
      FILE.byteLength,
      [...FILE],
    ])
    for await (const _ of (await client.datasets.open(file)).body) break
    expect(cancelled).toBe(1)
    const whole = await client.datasets.download({ ...file, sha256: SHA })
    expect([whole.hour, [...whole.data]]).toEqual(["2026-12-11T16", [...FILE]])
    const route = "/v1/datasets/flow_pools/solana/2026-12-11T16?schema_version=flow_pools.1"
    expect(seen).toEqual([
      "/v1/datasets?period=hour&dataset=flow_pools&chain=solana&from=2026-12-10&to=2026-12-11",
      route,
      route,
      route,
    ])

    answer = { datasets: [{ ...entry, files: [{ ...listed, hour: undefined, day: "2026-12-11" }] }] }
    expect(await codeOf(() => client.datasets.hours())).toBe("BAD_RESPONSE")
    for (const [call, code] of [
      [() => client.datasets.hours({ from: "2026-12-11T16" }), "INVALID_DAY"],
      [() => client.datasets.open({ ...file, hour: "2026-12-11" }), "INVALID_HOUR"],
      [() => client.datasets.open({ ...file, hour: "2026-12-11T24" }), "INVALID_HOUR"],
      [() => client.datasets.open({ ...file, day: "2026-12-11" } as never), "INVALID_DAY"],
    ] as const)
      expect([code, await codeOf(call)]).toEqual([code, code])
    expect(seen.length).toBe(5)
  })

  test("datasets.download passes hacc's refusals through and refuses a bad name or day before any request", async () => {
    let calls = 0
    const refusal = { error: "already issued 3 times", code: "dataset_issue_limit", limit: 3, used: 3 }
    const client = createHaccClient({
      apiKey: KEY,
      fetch: asFetch(async () => {
        calls++
        return Response.json(refusal, { status: 429 })
      }),
    })
    let caught: unknown
    try {
      await client.datasets.download({ dataset: "ledger", chain: "hood", day: "2026-12-06" })
    } catch (e) {
      caught = e
    }
    expect(caught instanceof HaccApiError && [caught.status, caught.code, caught.body]).toEqual([
      429,
      "dataset_issue_limit",
      refusal,
    ])
    const bad: Array<[Record<string, string>, string]> = [
      [{ dataset: "ledger", chain: "hood", day: "2026-02-30" }, "INVALID_DAY"],
      [{ dataset: "ledger", chain: "hood", day: "2026-12-6" }, "INVALID_DAY"],
      [{ dataset: "Ledger", chain: "hood", day: "2026-12-06" }, "INVALID_DATASET"],
      [{ dataset: "ledger", chain: "base", day: "2026-12-06" }, "INVALID_CHAIN"],
      [{ dataset: "ledger", chain: "hood", day: "2026-12-06", sha256: "abc" }, "INVALID_SHA256"],
      [{ dataset: "ledger", chain: "hood", day: "2026-12-06", schema_version: "a/b" }, "INVALID_SCHEMA_VERSION"],
    ]
    for (const [params, code] of bad)
      expect([params, await codeOf(() => client.datasets.download(params as never))]).toEqual([params, code])
    expect(calls).toBe(1)
  })
})
