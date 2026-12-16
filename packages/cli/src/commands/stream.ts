/**
 * Live Solana streaming commands (`candle stream firehose`, `candle stream swaps <mint>`).
 *
 * Imports the shared dependency-free leaf module `../../../sdk/src/firehose-stream` directly
 * (zero duplicated reconnect, cursor resume, gap handling, or frame parsing logic).
 */

import {
  createCandleDataFirehoseClient,
  type DataSwapStreamFrame,
  type FeedLiveSolanaSwap,
  FIREHOSE_BATCH_MAX_MS,
  FIREHOSE_BATCH_MIN_MS,
  FIREHOSE_EVENT_TYPES,
  FIREHOSE_LIFECYCLE_EVENTS,
  FIREHOSE_SCOPES,
  type FirehoseEvent,
  type FirehoseEventType,
  type FirehoseGapServerFrame,
  type FirehoseLifecycleEvent,
  type FirehoseScope,
  type FirehoseStreamReconnect,
  isFirehoseEventType,
  isFirehoseLifecycleEvent,
  isFirehoseScope,
  isValidSolanaMint,
  streamFeedSwaps,
} from "../../../sdk/src/firehose-stream"
import { HACC_STREAM_MAX_RECONNECTS, resolveCandleDataUrl } from "../../../sdk/src/hacc"
import { parseArgs } from "../args"
import { type CommandContext, resolveApiKey } from "../deps"
import { terminalText, writeLocalFailure, writeUsageFailure } from "../render"
import {
  HACC_PRODUCTION_KEY_MESSAGE,
  haccCell,
  handleHaccFailure,
  parseCsvList,
  parseStrictFloat,
  parseStrictInt,
} from "./hacc-support"

const FIREHOSE_USAGE =
  "Usage: candle stream firehose [--scope filtered|all] [--events <csv>] [--mints <csv>] [--wallets <csv>] " +
  "[--venues <csv>] [--min-usd <n>] [--min-sol <n>] [--batch-ms <n>] [--since <seq>] [--epoch <id>] " +
  "[--transport ws|sse] [--max-events <n>] [--reconnect] [--max-reconnects <n>] [--json]"

const SWAPS_USAGE =
  "Usage: candle stream swaps <mint> [--source feed|data] [--events <csv>] [--max-events <n>] " +
  "[--reconnect] [--max-reconnects <n>] [--json]"

function writeFirehoseReconnect(ctx: CommandContext, info: FirehoseStreamReconnect): void {
  const why = info.error ? terminalText(info.error.message) : "stream ended"
  ctx.deps.stderr.write(
    `[reconnect] attempt=${info.attempt} since=${haccCell(info.since)} epoch=${haccCell(info.epoch)} wait=${info.delay_ms / 1000}s reason=${why}\n`,
  )
}

function writeFirehoseGap(ctx: CommandContext, gap: FirehoseGapServerFrame): void {
  ctx.deps.stderr.write(
    `[gap] epoch=${haccCell(gap.epoch)} requested_since=${gap.requested_since} oldest_seq=${gap.oldest_seq} head_seq=${gap.head_seq}\n`,
  )
}

function writeFirehoseEvent(ctx: CommandContext, event: FirehoseEvent, replay?: true): void {
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(replay ? { ...event, replay: true } : event)}\n`)
    return
  }
  if (event.type === "trade") {
    ctx.deps.stdout.write(
      `[trade] seq=${event.seq} side=${event.side} mint=${haccCell(event.mint)} price_usd=${haccCell(event.price_usd)} ` +
        `usd=${haccCell(event.usd_amount)} venue=${haccCell(event.venue)} tx=${haccCell(event.tx_hash)}\n`,
    )
    return
  }
  ctx.deps.stdout.write(
    `[${event.type}] seq=${event.seq} mint=${haccCell(event.mint)} venue=${haccCell(event.venue)} tx=${haccCell(event.tx_hash)}\n`,
  )
}

function writeFeedSwap(
  ctx: CommandContext,
  channel: string,
  mint: string,
  swap: FeedLiveSolanaSwap,
  snapshot: boolean,
): void {
  if (ctx.json) {
    ctx.deps.stdout.write(
      `${JSON.stringify({
        type: "swap",
        channel,
        mint,
        ...swap,
        ...(snapshot ? { snapshot: true } : {}),
      })}\n`,
    )
    return
  }
  ctx.deps.stdout.write(
    `[swap${snapshot ? ":snap" : ""}] side=${swap.side} mint=${haccCell(mint)} price_usd=${haccCell(swap.priceUsd)} ` +
      `usd=${haccCell(swap.usd)} venue=${haccCell(swap.venue)} tx=${haccCell(swap.txHash)}\n`,
  )
}

function writeDataSwapFrame(ctx: CommandContext, frame: DataSwapStreamFrame): void {
  if (ctx.json) {
    ctx.deps.stdout.write(`${JSON.stringify(frame)}\n`)
    return
  }
  if (frame.type === "swap") {
    ctx.deps.stdout.write(
      `[swap] side=${frame.side} mint=${haccCell(frame.mint)} price_usd=${haccCell(frame.price_usd)} ` +
        `usd=${haccCell(frame.usd_amount)} venue=${haccCell(frame.venue)} tx=${haccCell(frame.tx_hash)}\n`,
    )
    return
  }
  if (frame.type === "create" || frame.type === "createPool" || frame.type === "migrate") {
    ctx.deps.stdout.write(
      `[${frame.type}] mint=${haccCell(frame.mint)} venue=${haccCell(frame.venue)} tx=${haccCell(frame.tx_hash)}\n`,
    )
  }
}

export async function streamFirehose(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: [
      "--scope",
      "--events",
      "--mints",
      "--wallets",
      "--venues",
      "--min-usd",
      "--min-sol",
      "--batch-ms",
      "--since",
      "--epoch",
      "--transport",
      "--max-events",
      "--max-reconnects",
      "--heartbeat-ms",
    ],
    booleanFlags: ["--reconnect"],
  })
  if ("error" in parsed) {
    writeUsageFailure(ctx.deps, `${parsed.error}\n${FIREHOSE_USAGE}`, ctx.json)
    return 2
  }
  if (parsed.positionals.length > 0) {
    writeUsageFailure(ctx.deps, FIREHOSE_USAGE, ctx.json)
    return 2
  }

  const v = parsed.values
  let scope: FirehoseScope | undefined
  if (v["--scope"] !== undefined) {
    if (!isFirehoseScope(v["--scope"])) {
      writeUsageFailure(ctx.deps, `--scope must be one of: ${FIREHOSE_SCOPES.join(", ")}`, ctx.json)
      return 2
    }
    scope = v["--scope"]
  }

  const transport = v["--transport"]
  if (transport !== undefined && transport !== "ws" && transport !== "sse") {
    writeUsageFailure(ctx.deps, "--transport must be ws or sse", ctx.json)
    return 2
  }

  let events: FirehoseEventType[] | undefined
  if (v["--events"] !== undefined) {
    const raw = parseCsvList(v["--events"])
    if (raw.length === 0 || raw.some((item) => !isFirehoseEventType(item))) {
      writeUsageFailure(
        ctx.deps,
        `--events must be a comma-separated subset of: ${FIREHOSE_EVENT_TYPES.join(", ")}`,
        ctx.json,
      )
      return 2
    }
    events = raw as FirehoseEventType[]
  }

  const mints = v["--mints"] !== undefined ? parseCsvList(v["--mints"]) : undefined
  const wallets = v["--wallets"] !== undefined ? parseCsvList(v["--wallets"]) : undefined
  const venues = v["--venues"] !== undefined ? parseCsvList(v["--venues"]) : undefined

  const minUsd = parseStrictFloat(v["--min-usd"], 0, Number.MAX_SAFE_INTEGER)
  const minSol = parseStrictFloat(v["--min-sol"], 0, Number.MAX_SAFE_INTEGER)
  const batchMs = parseStrictInt(v["--batch-ms"], 0, FIREHOSE_BATCH_MAX_MS)
  const since = parseStrictInt(v["--since"], 0, Number.MAX_SAFE_INTEGER)
  const maxEvents = parseStrictInt(v["--max-events"], 1, 10_000_000)
  const maxReconnects = parseStrictInt(v["--max-reconnects"], 0, 10_000)
  const heartbeatMs = parseStrictInt(v["--heartbeat-ms"], 0, 600_000)
  const epoch = v["--epoch"]?.trim()

  if (
    minUsd === null ||
    minSol === null ||
    batchMs === null ||
    (batchMs !== undefined && batchMs !== 0 && batchMs < FIREHOSE_BATCH_MIN_MS) ||
    since === null ||
    maxEvents === null ||
    maxReconnects === null ||
    heartbeatMs === null
  ) {
    writeUsageFailure(ctx.deps, FIREHOSE_USAGE, ctx.json)
    return 2
  }

  const apiKey = await resolveApiKey(ctx.deps, ctx.profile)
  if (!apiKey?.startsWith("cndl_live_")) {
    writeLocalFailure(
      ctx.deps,
      { code: "HACC_PRODUCTION_KEY_REQUIRED", message: HACC_PRODUCTION_KEY_MESSAGE },
      ctx.json,
    )
    return 1
  }

  let dataUrl: string
  try {
    dataUrl = resolveCandleDataUrl({ env: ctx.deps.env })
  } catch {
    writeLocalFailure(
      ctx.deps,
      {
        code: "HACC_URL_INVALID",
        message: "Candle Data needs a valid HTTPS CANDLE_DATA_URL without credentials, query or fragment.",
      },
      ctx.json,
    )
    return 1
  }

  const reconnect = parsed.booleans.has("--reconnect") || maxReconnects !== undefined
  const controller = new AbortController()
  const stopTerminate = ctx.deps.onTerminate?.(() => controller.abort())
  let emitted = 0

  try {
    const client = createCandleDataFirehoseClient({
      apiKey,
      apiUrl: dataUrl,
      authHeader: "x-api-key",
      fetch: ctx.deps.fetch,
      webSocket: ctx.deps.webSocket,
      sleep: ctx.deps.sleep,
      now: ctx.deps.now,
    })

    for await (const frame of client.stream({
      transport: transport === "sse" ? "sse" : "ws",
      ...(scope !== undefined ? { scope } : {}),
      ...(events !== undefined ? { events } : {}),
      ...(mints !== undefined ? { mints } : {}),
      ...(wallets !== undefined ? { wallets } : {}),
      ...(venues !== undefined ? { venues } : {}),
      ...(minUsd !== undefined ? { min_usd: minUsd } : {}),
      ...(minSol !== undefined ? { min_sol: minSol } : {}),
      ...(batchMs !== undefined ? { batch_ms: batchMs } : {}),
      ...(since !== undefined ? { since } : {}),
      ...(epoch ? { epoch } : {}),
      ...(heartbeatMs !== undefined ? { heartbeatTimeoutMs: heartbeatMs } : {}),
      signal: controller.signal,
      ...(reconnect
        ? {
            reconnect: true,
            maxReconnects: maxReconnects ?? HACC_STREAM_MAX_RECONNECTS,
            onReconnect: (info) => writeFirehoseReconnect(ctx, info),
          }
        : {}),
      onGap: (gap) => writeFirehoseGap(ctx, gap),
    })) {
      if (frame.type === "event") {
        writeFirehoseEvent(ctx, frame.event, frame.replay)
        emitted++
        if (maxEvents !== undefined && emitted >= maxEvents) break
      } else if (frame.type === "batch") {
        for (const ev of frame.events) {
          writeFirehoseEvent(ctx, ev)
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) break
        }
        if (maxEvents !== undefined && emitted >= maxEvents) break
      } else if (frame.type === "gap") {
        if (ctx.json) {
          ctx.deps.stdout.write(`${JSON.stringify(frame)}\n`)
        }
      } else if (frame.type === "error") {
        ctx.deps.stderr.write(`[error] ${terminalText(frame.error)}\n`)
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  } finally {
    stopTerminate?.()
  }
}

export async function streamSwaps(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--source", "--events", "--max-events", "--max-reconnects", "--heartbeat-ms"],
    booleanFlags: ["--reconnect"],
  })
  if ("error" in parsed) {
    writeUsageFailure(ctx.deps, `${parsed.error}\n${SWAPS_USAGE}`, ctx.json)
    return 2
  }
  if (parsed.positionals.length !== 1) {
    writeUsageFailure(ctx.deps, SWAPS_USAGE, ctx.json)
    return 2
  }

  const mints = parseCsvList(parsed.positionals[0] ?? "")
  if (mints.length === 0 || mints.some((m) => !isValidSolanaMint(m))) {
    writeUsageFailure(ctx.deps, `Invalid Solana mint address.\n${SWAPS_USAGE}`, ctx.json)
    return 2
  }

  const v = parsed.values
  const source = v["--source"] ?? "feed"
  if (source !== "feed" && source !== "data") {
    writeUsageFailure(ctx.deps, "--source must be feed or data", ctx.json)
    return 2
  }

  let lifecycleEvents: FirehoseLifecycleEvent[] | undefined
  if (v["--events"] !== undefined) {
    if (source !== "data") {
      writeUsageFailure(ctx.deps, "--events is only supported with --source data", ctx.json)
      return 2
    }
    const raw = parseCsvList(v["--events"])
    if (raw.length === 0 || raw.some((item) => !isFirehoseLifecycleEvent(item))) {
      writeUsageFailure(
        ctx.deps,
        `--events must be a comma-separated subset of: ${FIREHOSE_LIFECYCLE_EVENTS.join(", ")}`,
        ctx.json,
      )
      return 2
    }
    lifecycleEvents = raw as FirehoseLifecycleEvent[]
  }

  const maxEvents = parseStrictInt(v["--max-events"], 1, 10_000_000)
  const maxReconnects = parseStrictInt(v["--max-reconnects"], 0, 10_000)
  const heartbeatMs = parseStrictInt(v["--heartbeat-ms"], 0, 600_000)
  if (maxEvents === null || maxReconnects === null || heartbeatMs === null) {
    writeUsageFailure(ctx.deps, SWAPS_USAGE, ctx.json)
    return 2
  }

  const reconnect = parsed.booleans.has("--reconnect") || maxReconnects !== undefined
  const controller = new AbortController()
  const stopTerminate = ctx.deps.onTerminate?.(() => controller.abort())
  let emitted = 0

  try {
    if (source === "data") {
      const apiKey = await resolveApiKey(ctx.deps, ctx.profile)
      if (!apiKey?.startsWith("cndl_live_")) {
        writeLocalFailure(
          ctx.deps,
          { code: "HACC_PRODUCTION_KEY_REQUIRED", message: HACC_PRODUCTION_KEY_MESSAGE },
          ctx.json,
        )
        return 1
      }
      const client = createCandleDataFirehoseClient({
        apiKey,
        apiUrl: resolveCandleDataUrl({ env: ctx.deps.env }),
        authHeader: "x-api-key",
        fetch: ctx.deps.fetch,
        webSocket: ctx.deps.webSocket,
        sleep: ctx.deps.sleep,
        now: ctx.deps.now,
      })
      for await (const frame of client.streamSwaps({
        mints,
        ...(lifecycleEvents ? { events: lifecycleEvents } : {}),
        ...(heartbeatMs !== undefined ? { heartbeatTimeoutMs: heartbeatMs } : {}),
        signal: controller.signal,
        ...(reconnect
          ? {
              reconnect: true,
              maxReconnects: maxReconnects ?? HACC_STREAM_MAX_RECONNECTS,
              onReconnect: (info) => writeFirehoseReconnect(ctx, info),
            }
          : {}),
      })) {
        if (
          frame.type === "swap" ||
          frame.type === "create" ||
          frame.type === "createPool" ||
          frame.type === "migrate"
        ) {
          writeDataSwapFrame(ctx, frame)
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) break
        } else if (frame.type === "error") {
          ctx.deps.stderr.write(`[error] ${terminalText(frame.error)}\n`)
        }
      }
      return 0
    }

    for await (const frame of streamFeedSwaps(mints, {
      apiUrl: ctx.apiUrl,
      webSocket: ctx.deps.webSocket,
      sleep: ctx.deps.sleep,
      now: ctx.deps.now,
      ...(heartbeatMs !== undefined ? { heartbeatTimeoutMs: heartbeatMs } : {}),
      signal: controller.signal,
      ...(reconnect
        ? {
            reconnect: true,
            maxReconnects: maxReconnects ?? HACC_STREAM_MAX_RECONNECTS,
            onReconnect: (info) => writeFirehoseReconnect(ctx, info),
          }
        : {}),
    })) {
      const mint = frame.channel.replace(/^swaps:solana:/, "")
      if (frame.type === "swaps_snapshot") {
        for (const swap of frame.swaps) {
          writeFeedSwap(ctx, frame.channel, mint, swap, true)
          emitted++
          if (maxEvents !== undefined && emitted >= maxEvents) break
        }
        if (maxEvents !== undefined && emitted >= maxEvents) break
      } else {
        writeFeedSwap(ctx, frame.channel, mint, frame.swap, false)
        emitted++
        if (maxEvents !== undefined && emitted >= maxEvents) break
      }
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  } finally {
    stopTerminate?.()
  }
}
