/**
 * Unified dependency-free Candle Data client (`createCandleDataClient`).
 *
 * Composes Candle Data (`hacc.ts`), Strategy Lab (`lab.ts`), and Signal Records
 * (`signal-records.ts`) behind one client with one endpoint, one auth header mode
 * (defaulting to `x-api-key`), shared cross-origin redirect protection, and local
 * missing/test-key checks before authenticated calls.
 */
import {
  type CandleDataFirehoseClient,
  createCandleDataFirehoseClient,
  type DataPriceStreamFrame,
  type DataPricesStreamOptions,
  type DataSwapStreamFrame,
  type DataSwapsStreamOptions,
} from "./firehose-stream"
import {
  CANDLE_DATA_DEFAULT_URL,
  type CandleDataAuthHeader,
  createHaccClient,
  type HACC_PAY_X402,
  type HaccClient,
  HaccValidationError,
  type HaccWebSocketFactory,
  type X402Offer,
} from "./hacc"
import { createLabClient, type LabClient } from "./lab"
import { keyedRedirectGuard } from "./redirect-guard"
import { createSignalRecordsClient, type SignalRecordsClient } from "./signal-records"

export interface CandleDataTransportOptions {
  /** Explicit Candle Data base URL override (HTTPS only). Defaults to {@link CANDLE_DATA_DEFAULT_URL}. */
  apiUrl?: string
  /** Auth header mode. Defaults to `"x-api-key"` on `createCandleDataClient` and `CandleClient.data`. */
  authHeader?: CandleDataAuthHeader
  /** Injectable fetch for Candle Data requests. */
  fetch?: typeof fetch
  /** Optional custom WebSocket factory for Candle Data streams. */
  webSocket?: HaccWebSocketFactory
  /** Timeout per Candle Data HTTP request in ms. */
  callTimeoutMs?: number
  /** Timeout per Signal Records HTTP request in ms (defaults to `callTimeoutMs` or `SIGNAL_RECORDS_TIMEOUT_MS`). */
  signalRecordsTimeoutMs?: number
  /** Waits between stream reconnects or lab replay polls (primarily for tests). */
  sleep?: (ms: number) => Promise<void>
  /** Clock for stream health and lab replay polling (primarily for tests). */
  now?: () => number
  /**
   * `"x402"` asks Candle Data for a payment offer past a plan's daily cap (`X-Hacc-Pay: x402`).
   * Asking pays nothing by itself: an offer still needs `onPaymentRequired`.
   */
  pay?: typeof HACC_PAY_X402
  /** Optional x402 overflow callback for Data endpoints. */
  onPaymentRequired?: (offer: X402Offer) => Promise<string | null>
}

export interface CandleDataClientOptions extends CandleDataTransportOptions {
  /** Production Candle API key (`cndl_live_...`). Optional at construction; required before authenticated calls. */
  apiKey?: string
}

/** Strategy Lab operations plus Lab export endpoints under `client.data.lab`. */
export type CandleDataLabClient = HaccClient["lab"] & LabClient

/** Live Solana Firehose status, ring snapshots, WebSocket, and SSE streams under `client.data.firehose`. */
export type CandleDataFirehoseSurface = Pick<
  CandleDataFirehoseClient,
  "status" | "swaps" | "flow" | "stream" | "events"
>

/** Per-mint Solana live swap WebSocket stream under `client.data.swaps`. */
export interface CandleDataSwapsSurface {
  /** `GET /v1/swaps/stream` per-mint Solana swaps and optional lifecycle events over WebSocket. */
  stream(opts?: DataSwapsStreamOptions): AsyncIterable<DataSwapStreamFrame>
}

/** Per-mint Solana coalesced price tick WebSocket stream under `client.data.prices`. */
export interface CandleDataPricesSurface {
  /** `GET /v1/prices/stream` per-mint coalesced 250ms price ticks over WebSocket. */
  stream(opts?: DataPricesStreamOptions): AsyncIterable<DataPriceStreamFrame>
}

/** Unified Candle Data client returned by `createCandleDataClient` and exposed as `CandleClient.data`. */
export interface CandleDataClient extends Omit<HaccClient, "lab"> {
  /** Strategy Lab status, replays, runners, edges, and exports. */
  lab: CandleDataLabClient
  /** Public measured signal scorecard and per-signal records (authenticated, Free+). */
  signalRecords: SignalRecordsClient
  /** Solana Firehose status, bounded ring snapshots (`swaps`, `flow`), WebSocket (`stream`), and SSE (`events`). */
  firehose: CandleDataFirehoseSurface
  /** Per-mint Solana live swap & lifecycle WebSocket stream (`/v1/swaps/stream`). */
  swaps: CandleDataSwapsSurface
  /** Per-mint Solana live coalesced price tick WebSocket stream (`/v1/prices/stream`). */
  prices: CandleDataPricesSurface
}

function assertProductionDataKey(apiKey: string | undefined): string {
  const trimmed = apiKey?.trim() ?? ""
  if (trimmed.length === 0) {
    throw new HaccValidationError(
      "PRODUCTION_KEY_REQUIRED",
      "Candle Data requires a production API key (cndl_live_). Provide apiKey on CandleClient or createCandleDataClient.",
    )
  }
  if (trimmed.startsWith("cndl_test_")) {
    throw new HaccValidationError(
      "TEST_KEY_UNSUPPORTED",
      "Candle Data does not accept test keys (cndl_test_). Use a production Candle API key (cndl_live_).",
    )
  }
  return trimmed
}

function guardAsync<Args extends unknown[], Result>(
  check: () => void,
  fn: (...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args: Args): Promise<Result> => {
    check()
    return fn(...args)
  }
}

function guardSync<Args extends unknown[], Result>(
  check: () => void,
  fn: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args: Args): Result => {
    check()
    return fn(...args)
  }
}

export function createCandleDataClient(options: CandleDataClientOptions = {}): CandleDataClient {
  const authHeader: CandleDataAuthHeader = options.authHeader ?? "x-api-key"
  const apiUrl = options.apiUrl ?? CANDLE_DATA_DEFAULT_URL
  const rawKey = options.apiKey?.trim() ?? ""
  const guardedFetch = keyedRedirectGuard(options.fetch ?? globalThis.fetch)

  // Validate URL and pay options eagerly through the shared leaf constructors even when apiKey is
  // absent or cndl_test_, so misconfiguration fails fast at construction while missing/test keys
  // fail locally before any authenticated call.
  const hacc = createHaccClient({
    apiKey: rawKey,
    apiUrl,
    authHeader,
    fetch: guardedFetch,
    ...(options.webSocket !== undefined ? { webSocket: options.webSocket } : {}),
    ...(options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.pay !== undefined ? { pay: options.pay } : {}),
    ...(options.onPaymentRequired !== undefined ? { onPaymentRequired: options.onPaymentRequired } : {}),
  })

  const labClient = createLabClient({
    apiKey: rawKey,
    apiUrl,
    authHeader,
    fetch: guardedFetch,
    ...(options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : {}),
    ...(options.pay !== undefined ? { pay: options.pay } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  })

  const signalRecordsClient = createSignalRecordsClient({
    apiKey: rawKey,
    apiUrl,
    authHeader,
    fetch: guardedFetch,
    ...(options.signalRecordsTimeoutMs !== undefined
      ? { timeoutMs: options.signalRecordsTimeoutMs }
      : options.callTimeoutMs !== undefined
        ? { timeoutMs: options.callTimeoutMs }
        : {}),
  })

  const firehoseClient = createCandleDataFirehoseClient({
    apiKey: rawKey,
    apiUrl,
    authHeader,
    fetch: guardedFetch,
    ...(options.webSocket !== undefined ? { webSocket: options.webSocket } : {}),
    ...(options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  })

  const checkKey = () => {
    assertProductionDataKey(options.apiKey)
  }

  return {
    signals: {
      list: guardAsync(checkKey, hacc.signals.list),
      risk: guardAsync(checkKey, hacc.signals.risk),
      scores: guardAsync(checkKey, hacc.signals.scores),
      tradeSignals: guardAsync(checkKey, hacc.signals.tradeSignals),
      catalog: guardAsync(checkKey, hacc.signals.catalog),
      stream: guardSync(checkKey, hacc.signals.stream),
      health: guardAsync(checkKey, hacc.signals.health),
      scorecard: guardAsync(checkKey, hacc.signals.scorecard),
    },
    slices: {
      create: guardAsync(checkKey, hacc.slices.create),
      count: guardAsync(checkKey, hacc.slices.count),
      list: guardAsync(checkKey, hacc.slices.list),
      get: guardAsync(checkKey, hacc.slices.get),
      delete: guardAsync(checkKey, hacc.slices.delete),
      coverage: guardAsync(checkKey, hacc.slices.coverage),
      backtest: guardAsync(checkKey, hacc.slices.backtest),
      scorecard: guardAsync(checkKey, hacc.slices.scorecard),
      live: guardAsync(checkKey, hacc.slices.live),
      stream: guardSync(checkKey, hacc.slices.stream),
    },
    groups: {
      list: guardAsync(checkKey, hacc.groups.list),
      get: guardAsync(checkKey, hacc.groups.get),
      mine: guardAsync(checkKey, hacc.groups.mine),
    },
    pit: {
      attributes: guardAsync(checkKey, hacc.pit.attributes),
      wallet: guardAsync(checkKey, hacc.pit.wallet),
      firstBuyers: guardAsync(checkKey, hacc.pit.firstBuyers),
    },
    datasets: {
      list: guardAsync(checkKey, hacc.datasets.list),
      hours: guardAsync(checkKey, hacc.datasets.hours),
      download: guardAsync(checkKey, hacc.datasets.download),
      open: guardAsync(checkKey, hacc.datasets.open),
    },
    preflight: {
      get: guardAsync(checkKey, hacc.preflight.get),
      batch: guardAsync(checkKey, hacc.preflight.batch),
    },
    market: {
      prices: guardAsync(checkKey, hacc.market.prices),
      tokensBatch: guardAsync(checkKey, hacc.market.tokensBatch),
      developerTrades: guardAsync(checkKey, hacc.market.developerTrades),
      riskReport: guardAsync(checkKey, hacc.market.riskReport),
      tradeFee: guardAsync(checkKey, hacc.market.tradeFee),
      clusters: guardAsync(checkKey, hacc.market.clusters),
      regime: guardAsync(checkKey, hacc.market.regime),
      regimeHistory: guardAsync(checkKey, hacc.market.regimeHistory),
      metaClusters: guardAsync(checkKey, hacc.market.metaClusters),
      launchMarks: guardAsync(checkKey, hacc.market.launchMarks),
      tokenLaunchMarks: guardAsync(checkKey, hacc.market.tokenLaunchMarks),
      holderQuality: guardAsync(checkKey, hacc.market.holderQuality),
      runnerHours: guardAsync(checkKey, hacc.market.runnerHours),
      runnerHourTokens: guardAsync(checkKey, hacc.market.runnerHourTokens),
    },
    hood: {
      equitySpreads: guardAsync(checkKey, hacc.hood.equitySpreads),
      crossChainFlows: guardAsync(checkKey, hacc.hood.crossChainFlows),
      venueMix: guardAsync(checkKey, hacc.hood.venueMix),
      payerBurstDays: guardAsync(checkKey, hacc.hood.payerBurstDays),
    },
    wallet: {
      leaderboardPnl: guardAsync(checkKey, hacc.wallet.leaderboardPnl),
      tokenPnl: guardAsync(checkKey, hacc.wallet.tokenPnl),
      clusters: guardAsync(checkKey, hacc.wallet.clusters),
    },
    runners: {
      scores: guardAsync(checkKey, hacc.runners.scores),
      wallet: guardAsync(checkKey, hacc.runners.wallet),
      recall: guardAsync(checkKey, hacc.runners.recall),
      rerank: guardAsync(checkKey, hacc.runners.rerank),
    },
    flow: {
      census: guardAsync(checkKey, hacc.flow.census),
      token: guardAsync(checkKey, hacc.flow.token),
      recall: guardAsync(checkKey, hacc.flow.recall),
    },
    lab: {
      ledgerExport: guardAsync(checkKey, hacc.lab.ledgerExport),
      alphaExport: guardAsync(checkKey, hacc.lab.alphaExport),
      alphaExportLines: guardSync(checkKey, hacc.lab.alphaExportLines),
      launchMarksExport: guardAsync(checkKey, hacc.lab.launchMarksExport),
      status: guardAsync(checkKey, labClient.status),
      replay: guardAsync(checkKey, labClient.replay),
      replayGet: guardAsync(checkKey, labClient.replayGet),
      replayCancel: guardAsync(checkKey, labClient.replayCancel),
      runners: guardAsync(checkKey, labClient.runners),
      edges: guardAsync(checkKey, labClient.edges),
      waitForReplay: guardAsync(checkKey, labClient.waitForReplay),
    },
    signalRecords: {
      scorecard: guardAsync(checkKey, signalRecordsClient.scorecard),
      records: guardAsync(checkKey, signalRecordsClient.records),
      record: guardAsync(checkKey, signalRecordsClient.record),
    },
    firehose: {
      status: guardAsync(checkKey, firehoseClient.status),
      swaps: guardAsync(checkKey, firehoseClient.swaps),
      flow: guardAsync(checkKey, firehoseClient.flow),
      stream: guardSync(checkKey, firehoseClient.stream),
      events: guardSync(checkKey, firehoseClient.events),
    },
    swaps: {
      stream: guardSync(checkKey, firehoseClient.streamSwaps),
    },
    prices: {
      stream: guardSync(checkKey, firehoseClient.streamPrices),
    },
    me: {
      limits: guardAsync(checkKey, hacc.me.limits),
      follows: {
        list: guardAsync(checkKey, hacc.me.follows.list),
        add: guardAsync(checkKey, hacc.me.follows.add),
        remove: guardAsync(checkKey, hacc.me.follows.remove),
      },
      signals: guardAsync(checkKey, hacc.me.signals),
    },
  }
}
