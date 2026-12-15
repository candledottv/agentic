/**
 * Phase 2B verification suite for the unified Candle Data SDK surface:
 * - `CandleClient.data`, `CandleClient.data.lab`, `CandleClient.data.signalRecords`
 * - `createCandleDataClient`, `CANDLE_DATA_DEFAULT_URL`, `resolveCandleDataUrl`
 * - authHeader defaults (`x-api-key` vs legacy `Authorization: Bearer`) and consistent propagation
 * - local missing-key and `cndl_test_` refusal before authenticated calls while keeping keyless Agent ops
 * - matched-mode byte-for-byte request/error/cursor/stream/x402 parity
 * - single-default URL drift guard across sdk/cli/mcp
 */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import {
  CANDLE_DATA_DEFAULT_URL,
  CANDLE_DEFAULT_API_URL,
  CandleClient,
  createCandleDataClient,
  createHaccClient,
  createLabClient,
  createSignalRecordsClient,
  HACC_DEFAULT_URL,
  HaccApiError,
  type HaccSignalStreamEvent,
  HaccValidationError,
  type HaccWebSocketLike,
  LAB_DEFAULT_URL,
  MEASURE,
  PaymentRequiredError,
  resolveCandleDataUrl,
  resolveHaccApiUrl,
  SIGNAL_RECORDS_DEFAULT_URL,
} from "./index"

const LIVE_KEY = "cndl_live_unified_fixture_key"
const TEST_KEY = "cndl_test_unified_fixture_key"

interface CapturedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
  redirect: string | undefined
}

function normalizedHeaders(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  const entries = [...new Headers(headers).entries()].sort(([a], [b]) => a.localeCompare(b))
  for (const [k, v] of entries) out[k] = v
  return out
}

function captureFetch(responder: (req: CapturedRequest, index: number) => Response | Promise<Response>) {
  const requests: CapturedRequest[] = []
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const req: CapturedRequest = {
      url: input instanceof Request ? input.url : String(input),
      method: (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase(),
      headers: normalizedHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
      body:
        typeof init?.body === "string"
          ? init.body
          : init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : undefined,
      redirect: init?.redirect ?? (input instanceof Request ? input.redirect : undefined),
    }
    requests.push(req)
    return responder(req, requests.length - 1)
  }) as unknown as typeof fetch
  return { requests, impl }
}

function streamChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc.encode(chunk))
      controller.close()
    },
  })
}

function fakeWsFactory(scripts: Array<Array<{ type: "message"; data: string } | { type: "close" }>>) {
  const connections: Array<{ url: string; headers: Record<string, string> }> = []
  let idx = 0
  const factory = (url: string, headers: Record<string, string>): HaccWebSocketLike => {
    connections.push({ url, headers: normalizedHeaders(headers) })
    const events = scripts[idx++] ?? [{ type: "close" as const }]
    const listeners = new Map<string, Set<(ev: unknown) => void>>()
    queueMicrotask(() => {
      for (const ev of events) {
        if (ev.type === "message") {
          for (const fn of listeners.get("message") ?? []) fn({ data: ev.data })
        } else {
          for (const fn of listeners.get("close") ?? []) fn({})
        }
      }
    })
    return {
      addEventListener(type, fn) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(fn)
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn)
      },
      close() {},
    }
  }
  return { connections, factory }
}

function walkTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walkTsFiles(full))
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".fixture.ts")) out.push(full)
  }
  return out
}

describe("URL defaults and resolver precedence", () => {
  test("all default URL constants point to the single CANDLE_DATA_DEFAULT_URL", () => {
    expect(CANDLE_DATA_DEFAULT_URL).toBe("https://data.candle.tv")
    expect(HACC_DEFAULT_URL).toBe(CANDLE_DATA_DEFAULT_URL)
    expect(LAB_DEFAULT_URL).toBe(CANDLE_DATA_DEFAULT_URL)
    expect(SIGNAL_RECORDS_DEFAULT_URL).toBe(CANDLE_DATA_DEFAULT_URL)
  })

  test("resolveCandleDataUrl follows explicit -> CANDLE_DATA_URL -> CANDLE_HACC_URL -> HACC_API_URL -> default", () => {
    expect(
      resolveCandleDataUrl({
        apiUrl: " https://explicit.example ",
        env: {
          CANDLE_DATA_URL: "https://data-env.example",
          CANDLE_HACC_URL: "https://hacc-env.example",
          HACC_API_URL: "https://legacy-env.example",
        },
      }),
    ).toBe("https://explicit.example")

    expect(
      resolveCandleDataUrl({
        apiUrl: "   ",
        env: {
          CANDLE_DATA_URL: " https://data-env.example ",
          CANDLE_HACC_URL: "https://hacc-env.example",
          HACC_API_URL: "https://legacy-env.example",
        },
      }),
    ).toBe("https://data-env.example")

    expect(
      resolveCandleDataUrl({
        env: {
          CANDLE_DATA_URL: "",
          CANDLE_HACC_URL: "https://hacc-env.example",
          HACC_API_URL: "https://legacy-env.example",
        },
      }),
    ).toBe("https://hacc-env.example")

    expect(
      resolveCandleDataUrl({
        env: {
          HACC_API_URL: "https://legacy-env.example",
        },
      }),
    ).toBe("https://legacy-env.example")

    expect(resolveCandleDataUrl({ env: {} })).toBe(CANDLE_DATA_DEFAULT_URL)
    expect(resolveCandleDataUrl()).toBe(CANDLE_DATA_DEFAULT_URL)

    expect(
      resolveHaccApiUrl({
        CANDLE_DATA_URL: "https://data-env.example",
        CANDLE_HACC_URL: "https://hacc-env.example",
      }),
    ).toBe("https://data-env.example")
    expect(resolveHaccApiUrl({})).toBeUndefined()
  })

  test("rollback override resolves https://api.hacc.fun via explicit apiUrl or env vars", () => {
    expect(resolveCandleDataUrl({ apiUrl: "https://api.hacc.fun" })).toBe("https://api.hacc.fun")
    expect(resolveCandleDataUrl({ env: { CANDLE_DATA_URL: "https://api.hacc.fun" } })).toBe("https://api.hacc.fun")
    expect(resolveCandleDataUrl({ env: { CANDLE_HACC_URL: "https://api.hacc.fun" } })).toBe("https://api.hacc.fun")
    expect(resolveCandleDataUrl({ env: { HACC_API_URL: "https://api.hacc.fun" } })).toBe("https://api.hacc.fun")
  })

  test("drift guard: https://data.candle.tv appears only once and api.hacc.fun appears nowhere across sdk/cli/mcp non-test sources", () => {
    const packagesDir = join(import.meta.dir, "../..")
    const scannedDirs = [
      join(packagesDir, "sdk/src"),
      join(packagesDir, "cli/src"),
      join(packagesDir, "mcp/src"),
    ].filter((d) => existsSync(d))

    const canonicalHits: string[] = []
    const legacyHits: string[] = []
    for (const dir of scannedDirs) {
      for (const file of walkTsFiles(dir)) {
        const text = readFileSync(file, "utf8")
        const lines = text.split("\n")
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i] ?? ""
          if (line.includes("data.candle.tv")) {
            canonicalHits.push(`${file.slice(packagesDir.length + 1)}:${i + 1}:${line.trim()}`)
          }
          if (line.includes("api.hacc.fun")) {
            legacyHits.push(`${file.slice(packagesDir.length + 1)}:${i + 1}:${line.trim()}`)
          }
        }
      }
    }
    expect(legacyHits).toEqual([])
    expect(canonicalHits).toHaveLength(1)
    expect(canonicalHits[0]).toMatch(
      /^sdk\/src\/hacc\.ts:\d+:export const CANDLE_DATA_DEFAULT_URL = "https:\/\/data\.candle\.tv"$/,
    )
  })
})

describe("CandleClient.data and CandleClient.data.lab initialization and transport isolation", () => {
  test("one initialization selects Agent and Data origins and x-api-key auth with no signer", async () => {
    const { requests, impl } = captureFetch((req) => {
      if (req.url.startsWith(CANDLE_DEFAULT_API_URL)) {
        return Response.json({ success: true, market: { chain: "solana", mint: "Mint111" } })
      }
      if (req.url.includes("/v1/strategy-lab/status")) {
        return Response.json({
          plan: "pro",
          allowed: true,
          replays: { cap: 5, used: 0, resets_at: "2026-12-16T00:00:00Z" },
          active_job_id: null,
        })
      }
      if (req.url.includes("/v1/public/scorecard")) {
        return Response.json({ date: "2026-12-15", measure: MEASURE })
      }
      return Response.json({ signals: [{ id: 1 }] })
    })

    const client = new CandleClient({ apiKey: LIVE_KEY, fetch: impl })
    await client.getMarket("solana", "Mint111")
    await client.data.signals.list({ limit: 5 })
    const status = await client.data.lab.status()
    const scorecard = await client.data.signalRecords.scorecard()

    expect(status.ok).toBe(true)
    expect(scorecard.ok).toBe(true)

    expect(requests.map((r) => new URL(r.url).origin)).toEqual([
      CANDLE_DEFAULT_API_URL,
      CANDLE_DATA_DEFAULT_URL,
      CANDLE_DATA_DEFAULT_URL,
      CANDLE_DATA_DEFAULT_URL,
    ])
    // All Data/Lab/SignalRecords requests use x-api-key and never Authorization.
    for (const req of requests.slice(1)) {
      expect(req.headers["x-api-key"]).toBe(LIVE_KEY)
      expect(req.headers.authorization).toBeUndefined()
      expect(req.redirect).toBe("error")
    }
  })

  test("preserves explicit endpoints and independent Agent vs Data transport settings", async () => {
    const agent = captureFetch(() => Response.json({ success: true, market: { mint: "MintA" } }))
    const data = captureFetch((req) => {
      if (req.url.includes("/v1/strategy-lab/status")) {
        return Response.json({
          plan: "max",
          allowed: true,
          replays: { cap: 20, used: 1, resets_at: "2026-12-16T00:00:00Z" },
          active_job_id: null,
        })
      }
      return Response.json({ signals: [] })
    })

    const client = new CandleClient({
      apiUrl: "https://agent.custom.example/",
      dataApiUrl: "https://ignored-when-data-apiurl-set.example",
      apiKey: LIVE_KEY,
      fetch: agent.impl,
      data: {
        apiUrl: "https://data.custom.example/",
        fetch: data.impl,
        authHeader: "bearer",
        pay: "x402",
      },
    })

    await client.getMarket("solana", "MintA")
    await client.data.signals.list()
    await client.data.lab.status()

    expect(agent.requests).toHaveLength(1)
    expect(agent.requests[0]?.url).toBe("https://agent.custom.example/api/v1/markets/solana/MintA")
    expect(agent.requests[0]?.headers["x-api-key"]).toBe(LIVE_KEY)

    expect(data.requests).toHaveLength(2)
    expect(data.requests[0]?.url).toBe("https://data.custom.example/v1/signals")
    expect(data.requests[1]?.url).toBe("https://data.custom.example/v1/strategy-lab/status")
    for (const req of data.requests) {
      expect(req.headers.authorization).toBe(`Bearer ${LIVE_KEY}`)
      expect(req.headers["x-api-key"]).toBeUndefined()
      expect(req.headers["x-hacc-pay"]).toBe("x402")
    }
  })

  test("dataApiUrl shorthand overrides Data origin while keeping Agent origin independent", async () => {
    const { requests, impl } = captureFetch(() => Response.json({ signals: [] }))
    const client = new CandleClient({
      apiUrl: "http://127.0.0.1:3001",
      dataApiUrl: "https://data.stage.example",
      apiKey: LIVE_KEY,
      fetch: impl,
    })
    await client.data.signals.list()
    expect(requests[0]?.url).toBe("https://data.stage.example/v1/signals")
  })

  test("rejects invalid non-HTTPS Data URL eagerly at construction", () => {
    expect(
      () => new CandleClient({ apiUrl: "https://api.alpha.candle.tv", dataApiUrl: "http://data.example" }),
    ).toThrow(HaccValidationError)
    expect(() => createCandleDataClient({ apiKey: LIVE_KEY, apiUrl: "http://data.example" })).toThrow(
      HaccValidationError,
    )
  })
})

describe("Auth header propagation and zero-probe failure behavior", () => {
  test("defaults: createCandleDataClient/client.data use x-api-key; createHaccClient/createLabClient/createSignalRecordsClient use Bearer", async () => {
    const { requests, impl } = captureFetch((req) => {
      if (req.url.includes("/v1/strategy-lab/status")) {
        return Response.json({
          plan: "pro",
          allowed: true,
          replays: { cap: 5, used: 0, resets_at: "2026-12-16T00:00:00Z" },
          active_job_id: null,
        })
      }
      if (req.url.includes("/v1/public/scorecard")) {
        return Response.json({ date: "2026-12-15", measure: MEASURE })
      }
      return Response.json({ signals: [] })
    })

    const dataClient = createCandleDataClient({ apiKey: LIVE_KEY, fetch: impl })
    await dataClient.signals.list()
    await dataClient.lab.status()
    await dataClient.signalRecords.scorecard()

    const legacyHacc = createHaccClient({ apiKey: LIVE_KEY, fetch: impl })
    const legacyLab = createLabClient({ apiKey: LIVE_KEY, fetch: impl })
    const legacyRecords = createSignalRecordsClient({ apiKey: LIVE_KEY, fetch: impl })
    await legacyHacc.signals.list()
    await legacyLab.status()
    await legacyRecords.scorecard()

    for (const req of requests.slice(0, 3)) {
      expect(req.headers["x-api-key"]).toBe(LIVE_KEY)
      expect(req.headers.authorization).toBeUndefined()
    }
    for (const req of requests.slice(3, 6)) {
      expect(req.headers.authorization).toBe(`Bearer ${LIVE_KEY}`)
      expect(req.headers["x-api-key"]).toBeUndefined()
    }
  })

  test("passes selected authHeader consistently to SSE and WebSocket stream handshakes", async () => {
    const sse = captureFetch(
      () =>
        new Response(streamChunks(['event: signal\nid: 55\ndata: {"id":55,"pattern":"confluence"}\n\n']), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    )
    const ws = fakeWsFactory([
      [{ type: "message", data: JSON.stringify({ type: "signal", id: 77 }) }, { type: "close" }],
    ])

    const client = createCandleDataClient({ apiKey: LIVE_KEY, fetch: sse.impl, webSocket: ws.factory })
    const sseEvents: HaccSignalStreamEvent[] = []
    for await (const ev of client.signals.stream({ transport: "sse", maxEvents: 1 })) sseEvents.push(ev)
    const wsEvents: HaccSignalStreamEvent[] = []
    for await (const ev of client.signals.stream({ transport: "ws", maxEvents: 1 })) wsEvents.push(ev)

    expect(sseEvents).toHaveLength(1)
    expect(wsEvents).toHaveLength(1)
    expect(sse.requests[0]?.headers["x-api-key"]).toBe(LIVE_KEY)
    expect(sse.requests[0]?.headers.authorization).toBeUndefined()
    expect(ws.connections[0]?.headers["x-api-key"]).toBe(LIVE_KEY)
    expect(ws.connections[0]?.headers.authorization).toBeUndefined()
  })

  test("never probes another auth header mode on 401 failure", async () => {
    const { requests, impl } = captureFetch(() =>
      Response.json({ error: "unauthorized", code: "UNAUTHORIZED" }, { status: 401 }),
    )
    const client = createCandleDataClient({ apiKey: LIVE_KEY, fetch: impl })

    await expect(client.signals.list()).rejects.toBeInstanceOf(HaccApiError)
    const labRes = await client.lab.status()
    expect(labRes.ok).toBe(false)
    const recRes = await client.signalRecords.scorecard()
    expect(recRes.ok).toBe(false)

    // Exactly 1 request per call, all using x-api-key, zero Bearer fallback probes.
    expect(requests).toHaveLength(3)
    for (const req of requests) {
      expect(req.headers["x-api-key"]).toBe(LIVE_KEY)
      expect(req.headers.authorization).toBeUndefined()
    }
  })
})

describe("Test keys and missing keys on CandleClient vs Data interfaces", () => {
  test("CandleClient allows keyless and cndl_test_ Agent ops, while Data/Lab/SignalRecords fail locally before fetch or WS", async () => {
    const { requests, impl } = captureFetch((req) => {
      if (req.url.includes("/api/v1/markets/")) return Response.json({ success: true, market: { mint: "Mint1" } })
      return Response.json({ success: true, wallets: [] })
    })
    const ws = fakeWsFactory([])

    const keyless = new CandleClient({ apiUrl: "https://agent.example", fetch: impl, data: { webSocket: ws.factory } })
    const testKeyed = new CandleClient({
      apiUrl: "https://agent.example",
      apiKey: TEST_KEY,
      fetch: impl,
      data: { webSocket: ws.factory },
    })

    // Keyless Agent read works.
    await expect(keyless.getMarket("solana", "Mint1")).resolves.toMatchObject({ mint: "Mint1" })
    // Test-keyed Agent op works.
    await expect(testKeyed.listWallets()).resolves.toMatchObject({ wallets: [] })
    const agentCountBeforeData = requests.length
    expect(agentCountBeforeData).toBe(2)

    // Every authenticated Data, Lab, and Signal Records call fails locally before network/WS.
    for (const [label, client, expectedCode] of [
      ["missing key (CandleClient)", keyless.data, "PRODUCTION_KEY_REQUIRED"],
      ["cndl_test_ (CandleClient)", testKeyed.data, "TEST_KEY_UNSUPPORTED"],
      [
        "missing key (createCandleDataClient)",
        createCandleDataClient({ fetch: impl, webSocket: ws.factory }),
        "PRODUCTION_KEY_REQUIRED",
      ],
      [
        "cndl_test_ (createCandleDataClient)",
        createCandleDataClient({ apiKey: TEST_KEY, fetch: impl, webSocket: ws.factory }),
        "TEST_KEY_UNSUPPORTED",
      ],
    ] as const) {
      const checkReject = async (p: Promise<unknown>) => {
        try {
          await p
          throw new Error(`${label}: expected local refusal`)
        } catch (err) {
          expect(err).toBeInstanceOf(HaccValidationError)
          expect((err as HaccValidationError).code).toBe(expectedCode)
        }
      }

      await checkReject(client.signals.list())
      await checkReject(client.preflight.get("solana", "Mint1"))
      await checkReject(client.lab.status())
      await checkReject(client.lab.ledgerExport())
      // /v1/public/scorecard and /v1/public/signal-records require authentication even on Free.
      await checkReject(client.signalRecords.scorecard())
      await checkReject(client.signalRecords.records())
      await checkReject(client.signalRecords.record("pattern", "123"))

      expect(() => client.signals.stream({ transport: "sse" })).toThrow(HaccValidationError)
      expect(() => client.signals.stream({ transport: "ws" })).toThrow(HaccValidationError)
      expect(() => client.slices.stream(1)).toThrow(HaccValidationError)
      expect(() => client.lab.alphaExportLines()).toThrow(HaccValidationError)
    }

    expect(requests).toHaveLength(agentCountBeforeData)
    expect(ws.connections).toHaveLength(0)
  })
})

describe("Matched-mode byte-for-byte parity and differing-defaults equivalence", () => {
  test("matched host and authHeader produce byte-for-byte identical requests, errors, cursors, stream reconnects, and x402 retries", async () => {
    const runScenario = async (kind: "unified" | "legacy") => {
      const log: CapturedRequest[] = []
      let sseAttempt = 0
      let x402Attempt = 0
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const req: CapturedRequest = {
          url: input instanceof Request ? input.url : String(input),
          method: (init?.method ?? "GET").toUpperCase(),
          headers: normalizedHeaders(init?.headers),
          body: typeof init?.body === "string" ? init.body : undefined,
          redirect: init?.redirect,
        }
        log.push(req)

        if (req.url.includes("/v1/signals/events")) {
          sseAttempt++
          if (sseAttempt === 1) {
            return new Response(streamChunks(['event: signal\nid: 10\ndata: {"id":10,"pattern":"confluence"}\n\n']), {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            })
          }
          return new Response(
            streamChunks([
              'event: signal\nid: 10\ndata: {"id":10,"pattern":"confluence"}\n\n',
              'event: signal\nid: 11\ndata: {"id":11,"pattern":"confluence"}\n\n',
            ]),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          )
        }
        if (req.url.includes("/v1/strategy-lab/launch-marks-export")) {
          return new Response('{"mint":"M1"}\n', {
            status: 200,
            headers: {
              "content-type": "application/x-ndjson",
              "x-schema-version": "1",
              "x-truncated": "true",
              "x-next-after-at": "2026-12-15T01:00:00Z",
              "x-next-after-mint": "M1",
            },
          })
        }
        if (req.url.includes("/v1/preflight/batch")) {
          x402Attempt++
          if (x402Attempt === 1) {
            return Response.json(
              { x402Version: 1, accepts: [{ scheme: "exact", network: "solana", maxAmountRequired: "1000" }] },
              { status: 402 },
            )
          }
          return Response.json({ items: [{ mint: "M1", ok: true }] })
        }
        if (req.url.includes("/v1/signals?chain=solana&limit=2")) {
          return Response.json({ error: "plan required", code: "PLAN_REQUIRED" }, { status: 403 })
        }
        if (req.url.includes("/v1/strategy-lab/status")) {
          return Response.json({ error: "quota reached", code: "lab_quota" }, { status: 429 })
        }
        if (req.url.includes("/v1/public/signal-records")) {
          return Response.json({ records: [{ id: 1 }], next_before: 1, measure: MEASURE })
        }
        return Response.json({ ok: true })
      }) as unknown as typeof fetch

      const onPaymentRequired = async () => "proof-token-xyz"
      const sleep = async () => {}

      const hacc =
        kind === "unified"
          ? createCandleDataClient({
              apiKey: LIVE_KEY,
              apiUrl: "https://parity.example",
              authHeader: "bearer",
              fetch: fetchImpl,
              pay: "x402",
              onPaymentRequired,
              sleep,
            })
          : createHaccClient({
              apiKey: LIVE_KEY,
              apiUrl: "https://parity.example",
              authHeader: "bearer",
              fetch: fetchImpl,
              pay: "x402",
              onPaymentRequired,
              sleep,
            })
      const lab =
        kind === "unified"
          ? (hacc as ReturnType<typeof createCandleDataClient>).lab
          : createLabClient({
              apiKey: LIVE_KEY,
              apiUrl: "https://parity.example",
              authHeader: "bearer",
              fetch: fetchImpl,
              pay: "x402",
              sleep,
            })
      const records =
        kind === "unified"
          ? (hacc as ReturnType<typeof createCandleDataClient>).signalRecords
          : createSignalRecordsClient({
              apiKey: LIVE_KEY,
              apiUrl: "https://parity.example",
              authHeader: "bearer",
              fetch: fetchImpl,
            })

      // 1. x402 paid retry
      const batch = await hacc.preflight.batch([{ chain: "solana", mint: "M1" }])
      // 2. Cursor headers on launchMarksExport
      const marks = await hacc.lab.launchMarksExport({ limit: 1 })
      // 3. Stream reconnect + dedup with last-event-id and after_id
      const events: HaccSignalStreamEvent[] = []
      for await (const ev of hacc.signals.stream({ transport: "sse", reconnect: true, maxEvents: 2 })) events.push(ev)
      // 4. Error parity
      let errInfo: { status: number; code: string; message: string } | undefined
      try {
        await hacc.signals.list({ chain: "solana", limit: 2 })
      } catch (e) {
        expect(e).toBeInstanceOf(HaccApiError)
        const he = e as HaccApiError
        errInfo = { status: he.status, code: he.code, message: he.message }
      }
      // 5. Lab refusal parity
      const labStatus = await lab.status()
      // 6. Signal records parity
      const recPage = await records.records({ limit: 1 })

      return { log, batch, marks, events, errInfo, labStatus, recPage }
    }

    const unified = await runScenario("unified")
    const legacy = await runScenario("legacy")

    expect(unified.log).toEqual(legacy.log)
    expect(unified.batch).toEqual(legacy.batch)
    expect(unified.marks).toEqual(legacy.marks)
    expect(unified.events).toEqual(legacy.events)
    expect(unified.errInfo).toEqual(legacy.errInfo)
    expect(unified.labStatus).toEqual(legacy.labStatus)
    expect(unified.recPage).toEqual(legacy.recPage)
  })

  test("differing defaults send their expected header and yield equivalent results on dual-mode server", async () => {
    const dualModeServer = captureFetch((req) => {
      const hasBearer = req.headers.authorization === `Bearer ${LIVE_KEY}`
      const hasApiKey = req.headers["x-api-key"] === LIVE_KEY
      // Simulate Phase 2A server: reject dual headers with 401, accept single valid header.
      if (hasBearer && hasApiKey) return Response.json({ error: "dual headers" }, { status: 401 })
      if (!hasBearer && !hasApiKey) return Response.json({ error: "unauthorized" }, { status: 401 })
      return Response.json({ signals: [{ id: 9, pattern: "confluence" }] })
    })

    const unified = createCandleDataClient({ apiKey: LIVE_KEY, fetch: dualModeServer.impl })
    const legacy = createHaccClient({ apiKey: LIVE_KEY, fetch: dualModeServer.impl })

    const r1 = await unified.signals.list()
    const r2 = await legacy.signals.list()

    expect(r1).toEqual(r2)
    expect(dualModeServer.requests[0]?.headers["x-api-key"]).toBe(LIVE_KEY)
    expect(dualModeServer.requests[0]?.headers.authorization).toBeUndefined()
    expect(dualModeServer.requests[1]?.headers.authorization).toBe(`Bearer ${LIVE_KEY}`)
    expect(dualModeServer.requests[1]?.headers["x-api-key"]).toBeUndefined()
  })

  test("datasets.download signed redirect preserves zero credential leakage under both x-api-key and Bearer", async () => {
    const payload = new Uint8Array([1, 2, 3, 4])
    const sha256 = createHash("sha256").update(payload).digest("hex")

    for (const authHeader of ["x-api-key", "bearer"] as const) {
      const { requests, impl } = captureFetch((req) => {
        if (req.url.startsWith("https://data.example/v1/datasets/")) {
          return new Response(null, {
            status: 302,
            headers: {
              location: "https://storage.signed.example/file.parquet?sig=abc",
              "x-dataset-sha256": sha256,
              "x-dataset-rows": "1",
            },
          })
        }
        return new Response(payload, { status: 200, headers: { "content-length": String(payload.byteLength) } })
      })

      const client = new CandleClient({
        apiUrl: "https://agent.example",
        apiKey: LIVE_KEY,
        data: { apiUrl: "https://data.example", authHeader, fetch: impl },
      })
      const downloaded = await client.data.datasets.download({
        dataset: "signals",
        chain: "solana",
        day: "2026-12-10",
      })
      expect(downloaded.data).toEqual(payload)
      expect(requests).toHaveLength(2)
      expect(requests[0]?.redirect).toBe("manual")
      if (authHeader === "x-api-key") {
        expect(requests[0]?.headers["x-api-key"]).toBe(LIVE_KEY)
        expect(requests[0]?.headers.authorization).toBeUndefined()
      } else {
        expect(requests[0]?.headers.authorization).toBe(`Bearer ${LIVE_KEY}`)
        expect(requests[0]?.headers["x-api-key"]).toBeUndefined()
      }
      // Signed storage origin NEVER receives either credential.
      expect(requests[1]?.url).toBe("https://storage.signed.example/file.parquet?sig=abc")
      expect(requests[1]?.headers["x-api-key"]).toBeUndefined()
      expect(requests[1]?.headers.authorization).toBeUndefined()
    }
  })

  test("x402 402 without onPaymentRequired throws PaymentRequiredError on createCandleDataClient", async () => {
    const { impl } = captureFetch(() =>
      Response.json(
        { x402Version: 1, accepts: [{ scheme: "exact", network: "solana", maxAmountRequired: "100" }] },
        { status: 402 },
      ),
    )
    const client = createCandleDataClient({ apiKey: LIVE_KEY, pay: "x402", fetch: impl })
    await expect(client.signals.list()).rejects.toBeInstanceOf(PaymentRequiredError)
  })
})
