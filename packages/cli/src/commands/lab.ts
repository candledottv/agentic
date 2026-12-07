import { writeFile as writeFileBytes } from "node:fs/promises"
import { parseArgs } from "../args"
import { apiRequest } from "../client"
import { type CommandContext, resolveApiKey } from "../deps"
import {
  HACC_ALPHA_EXPORT_FORMATS,
  HACC_ALPHA_EXPORT_LIMIT_MAX,
  HACC_CHAINS,
  HACC_EXPORT_MAX_DAYS,
  HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX,
  HACC_LEDGER_EXPORT_LIMIT_MAX,
  HACC_SIGNAL_PATTERNS,
  isHaccAlphaExportFormat,
  isHaccChain,
  isHaccSignalPattern,
} from "../hacc"
import { HACC_COST_BPS_MAX, HACC_REPLAY_ASSET_IDS_MAX, type HaccFlagKey, haccFlag } from "../hacc-flags"
import { writeFields, writeTable } from "../human-output"
import { createLabClient, type LabAnswer, type LabClient, type LabRecord, type LabReplayInput } from "../lab"
import { notice } from "../presentation"
import { terminalText, writeLocalFailure, writeUsageFailure } from "../render"
import { handleHaccFailure, resolveHaccClient } from "./hacc-support"

const PRODUCTION_KEY_MESSAGE = "The lab needs a production agent key. Create one with `candle keys create`."
const REPLAY_USAGE =
  "Usage: candle lab replay --definition <file|-> --from <iso> --to <iso> [--asset-ids a,b] [--fee-bps n] [--slippage-bps n] [--no-wait]"

function object(value: unknown): LabRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as LabRecord) : {}
}

function text(value: unknown): string {
  return value === undefined || value === null ? "—" : terminalText(String(value))
}

function usage(ctx: CommandContext, message: string): number {
  writeUsageFailure(ctx.deps, message, ctx.json)
  return 2
}

export async function labConnection(ctx: CommandContext): Promise<{ lab: LabClient; apiKey: string } | undefined> {
  const apiKey = await resolveApiKey(ctx.deps, ctx.profile)
  if (!apiKey?.startsWith("cndl_live_")) {
    writeLocalFailure(ctx.deps, { code: "LAB_PRODUCTION_KEY_REQUIRED", message: PRODUCTION_KEY_MESSAGE }, ctx.json)
    return
  }
  try {
    return {
      apiKey,
      lab: createLabClient({
        apiKey,
        apiUrl: ctx.deps.env.CANDLE_HACC_URL?.trim() || undefined,
        fetch: ctx.deps.fetch,
        now: ctx.deps.now,
        sleep: ctx.deps.sleep,
      }),
    }
  } catch {
    writeLocalFailure(
      ctx.deps,
      {
        code: "LAB_URL_INVALID",
        message: "The lab needs a valid HTTPS CANDLE_HACC_URL without credentials, query or fragment.",
      },
      ctx.json,
    )
  }
}

export function labFailure(
  answer: Extract<LabAnswer<unknown>, { ok: false }>,
  ctx: CommandContext,
  statusRoute = false,
): number {
  const { refusal } = answer
  if (ctx.json && refusal.body !== undefined) ctx.deps.stdout.write(`${JSON.stringify(refusal.body)}\n`)
  else {
    const body = object(refusal.body)
    const message =
      statusRoute && refusal.status === 404
        ? "the lab on this server predates `candle lab status`"
        : `${refusal.message}${refusal.status === 429 && body.resets_at ? ` Resets at ${text(body.resets_at)}.` : ""}`
    writeLocalFailure(ctx.deps, { code: refusal.code, message: terminalText(message) }, ctx.json)
  }
  return 1
}

export function replayOutput(body: LabRecord, ctx: CommandContext): number {
  if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
  else {
    const result = object(body.result)
    const lead = object(result.lead_card)
    if (Object.keys(lead).length) {
      const control = object(lead.control)
      const breakEven = object(lead.break_even)
      writeFields(
        ctx.deps,
        "stdout",
        [
          [
            "Control",
            control.unavailable
              ? text(control.unavailable)
              : `Beat ${text(control.strategy_beats_arms)} of ${text(control.arms)} random arms`,
          ],
          [
            "Break-even",
            `${text(breakEven.cost_bps_per_side)} bps per side; ${text(breakEven.round_trip_pct)}% round trip`,
          ],
          ["Regime", text(object(lead.regime).label)],
          ["Summary", text(lead.summary)],
        ],
        "Lead card",
      )
      if (lead.insufficient === true) ctx.deps.stdout.write("Insufficient evidence: fewer than five trades.\n")
      for (const line of Array.isArray(lead.evidence_limitations) ? lead.evidence_limitations : []) {
        ctx.deps.stdout.write(`${text(line)}\n`)
      }
      notice(ctx.deps, "stdout", "note", "Backtests are a model of the past. The lab never trades.")
      ctx.deps.stdout.write("\n")
    }
    writeFields(
      ctx.deps,
      "stdout",
      [
        ["Job", text(body.job_id)],
        ["Status", text(body.status)],
        ...(body.error ? [["Error", text(body.error)] as const] : []),
        ...(Object.keys(result).length
          ? [
              ["Verdict", text(result.verdict)] as const,
              ["Trades", text(result.trade_count)] as const,
              ["PnL USD", text(result.pnl_usd)] as const,
              ["Max drawdown %", text(result.max_drawdown_pct)] as const,
            ]
          : []),
      ],
      "Replay",
    )
  }
  return ["failed", "cancelled", "timed_out"].includes(String(body.status)) ? 1 : 0
}

export async function labStatus(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed || parsed.positionals.length) return usage(ctx, "Usage: candle lab status")
  const connected = await labConnection(ctx)
  if (!connected) return 1
  const answer = await connected.lab.status()
  if (!answer.ok) return labFailure(answer, ctx, true)
  if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(answer.body)}\n`)
  else
    writeFields(
      ctx.deps,
      "stdout",
      [
        ["Plan", text(answer.body.plan)],
        ["Allowed", answer.body.allowed ? "yes" : "no"],
        ["Replays", `${text(answer.body.replays.used)} of ${text(answer.body.replays.cap)}`],
        ["Resets at", text(answer.body.replays.resets_at)],
        ["Active job", text(answer.body.active_job_id)],
      ],
      "Lab status",
    )
  return 0
}

function numberFlag(key: HaccFlagKey, value: string | undefined): number | undefined {
  const n = haccFlag(key, value)
  if (n === null) throw new Error("Invalid number")
  return n
}

export async function memberFee(ctx: CommandContext, apiKey: string): Promise<number | undefined> {
  const answer = await apiRequest("/api/v1/agent/tier", {
    apiUrl: ctx.apiUrl,
    auth: "key",
    credentials: { apiKey },
    env: ctx.deps.env,
    fetch: ((input, init) => ctx.deps.fetch(input, { ...init, signal: AbortSignal.timeout(10_000) })) as typeof fetch,
  })
  const fee = answer.ok ? object(answer.body).feeBps : undefined
  return typeof fee === "number" && Number.isInteger(fee) && fee >= 0 && fee <= 1_000 ? fee : undefined
}

export async function labReplay(args: string[], ctx: CommandContext): Promise<number> {
  if (args[0] === "get" || args[0] === "cancel") {
    const action = args[0]
    const parsed = parseArgs(args.slice(1), {})
    if ("error" in parsed || parsed.positionals.length !== 1)
      return usage(ctx, `Usage: candle lab replay ${action} <job-id>`)
    const connected = await labConnection(ctx)
    if (!connected) return 1
    const id = parsed.positionals[0] as string
    const answer = action === "get" ? await connected.lab.replayGet(id) : await connected.lab.replayCancel(id)
    if (!answer.ok) return labFailure(answer, ctx)
    if (action === "get") return replayOutput(answer.body, ctx)
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(answer.body)}\n`)
    else
      writeFields(ctx.deps, "stdout", [
        ["Job", text(id)],
        ["Cancelled", text(answer.body.cancelled)],
      ])
    return 0
  }
  // The shared parser refuses values beginning with '-'. This command alone accepts a literal
  // '-' as a file source; normalize that token for parsing, then read stdin through Deps.
  const stdin = args[args.lastIndexOf("--definition") + 1] === "-"
  const parsed = parseArgs(
    args.map((arg, i) => (arg === "-" && args[i - 1] === "--definition" ? "<stdin>" : arg)),
    {
      valueFlags: ["--definition", "--from", "--to", "--asset-ids", "--fee-bps", "--slippage-bps"],
      booleanFlags: ["--no-wait"],
      pathFlags: ["--definition"],
    },
  )
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${REPLAY_USAGE}`)
  const v = parsed.values
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
  if (
    parsed.positionals.length ||
    !v["--definition"] ||
    !v["--from"] ||
    !v["--to"] ||
    !iso.test(v["--from"]) ||
    !iso.test(v["--to"]) ||
    !Number.isFinite(Date.parse(v["--from"])) ||
    !Number.isFinite(Date.parse(v["--to"])) ||
    Date.parse(v["--to"]) <= Date.parse(v["--from"])
  )
    return usage(ctx, REPLAY_USAGE)
  let fee: number | undefined
  let slippage: number | undefined
  let assetIds: number[] | undefined
  try {
    fee = numberFlag("lab replay --fee-bps", v["--fee-bps"])
    slippage = numberFlag("lab replay --slippage-bps", v["--slippage-bps"])
    if (v["--asset-ids"] !== undefined) {
      const ids = v["--asset-ids"].split(",")
      if (!ids.length || ids.length > HACC_REPLAY_ASSET_IDS_MAX) throw new Error("Invalid asset ids")
      assetIds = ids.map((id) => {
        const n = /^\d+$/.test(id) ? Number(id) : Number.NaN
        if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid asset id")
        return n
      })
    }
  } catch {
    return usage(
      ctx,
      `Costs must be integers from 0 to ${HACC_COST_BPS_MAX} bps; asset ids must be 1 to ${HACC_REPLAY_ASSET_IDS_MAX} positive integers.\n${REPLAY_USAGE}`,
    )
  }
  let definition: LabRecord
  try {
    const source = stdin
      ? new TextDecoder().decode(await ctx.deps.readStdin())
      : await ctx.deps.readFile(v["--definition"])
    const value: unknown = JSON.parse(source)
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid definition")
    definition = value as LabRecord
  } catch {
    return usage(ctx, "--definition must name a readable JSON object file, or - for JSON on stdin.")
  }
  const connected = await labConnection(ctx)
  if (!connected) return 1
  if (fee === undefined) fee = await memberFee(ctx, connected.apiKey)
  const body: LabReplayInput = {
    definition,
    from: v["--from"],
    to: v["--to"],
    ...(assetIds ? { asset_ids: assetIds } : {}),
    ...(fee !== undefined
      ? { cost: { fee_bps_per_side: fee, ...(slippage !== undefined ? { slippage_bps_per_side: slippage } : {}) } }
      : {}),
  }
  const started = await connected.lab.replay(body)
  if (!started.ok) return labFailure(started, ctx)
  if (parsed.booleans.has("--no-wait")) {
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(started.body)}\n`)
    else writeFields(ctx.deps, "stdout", [["Job", text(started.body.job_id)]])
    return 0
  }
  const result = await connected.lab.waitForReplay(started.body.job_id)
  return result.ok ? replayOutput(result.body, ctx) : labFailure(result, ctx)
}

async function report(args: string[], ctx: CommandContext, kind: "runners" | "edges"): Promise<number> {
  const flags = kind === "runners" ? ["--hours", "--min-wallets"] : ["--days", "--min-n"]
  const parsed = parseArgs(args, { valueFlags: flags })
  const help = `Usage: candle lab ${kind} ${kind === "runners" ? "[--hours n] [--min-wallets n]" : "[--days n] [--min-n n]"}`
  if ("error" in parsed || parsed.positionals.length) return usage(ctx, help)
  let q: Record<string, number | undefined>
  try {
    q =
      kind === "runners"
        ? {
            hours: numberFlag("lab runners --hours", parsed.values["--hours"]),
            min_wallets: numberFlag("lab runners --min-wallets", parsed.values["--min-wallets"]),
          }
        : {
            days: numberFlag("lab edges --days", parsed.values["--days"]),
            min_n: numberFlag("lab edges --min-n", parsed.values["--min-n"]),
          }
  } catch {
    return usage(ctx, help)
  }
  const connected = await labConnection(ctx)
  if (!connected) return 1
  const answer = kind === "runners" ? await connected.lab.runners(q) : await connected.lab.edges(q)
  if (!answer.ok) return labFailure(answer, ctx)
  if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(answer.body)}\n`)
  else {
    const body = answer.body
    const list = kind === "runners" ? body.leaderboard : body.edges
    const columns =
      kind === "runners"
        ? ["asset_id", "symbol", "peak_gain_pct", "now_gain_pct", "wallets"]
        : [
            "pattern",
            "group_name",
            "age_bucket",
            "mcap_bucket",
            "held_bucket",
            "n",
            "net_med_1h_pct",
            "net_med_24h_pct",
          ]
    const labels =
      kind === "runners"
        ? ["Asset", "Symbol", "Peak gain %", "Current gain %", "Wallets"]
        : ["Pattern", "Group", "Age", "Market cap", "Held", "Samples", "Net median 1h %", "Net median 24h %"]
    if (kind === "edges")
      ctx.deps.stdout.write(`Edges net of ${text(body.cost_pct)}% round-trip cost (server's table).\n`)
    const rows = Array.isArray(list) ? list.map((row) => columns.map((column) => text(object(row)[column]))) : []
    if (!rows.length) ctx.deps.stdout.write(`No ${kind} in this window.\n`)
    else
      writeTable(
        ctx.deps,
        "stdout",
        labels,
        rows,
        columns.map(() => ({})),
      )
  }
  return 0
}

export const labRunners = (args: string[], ctx: CommandContext) => report(args, ctx, "runners")
export const labEdges = (args: string[], ctx: CommandContext) => report(args, ctx, "edges")

const EXPORT_USAGE =
  `Usage: candle lab export [--days 1-${HACC_EXPORT_MAX_DAYS}] [--chain ${HACC_CHAINS.join("|")}] ` +
  `[--pattern ${HACC_SIGNAL_PATTERNS.join("|")}] [--source-kind <kind>] [--min-score <0-1>] ` +
  `[--format ${HACC_ALPHA_EXPORT_FORMATS.join("|")}] [--alpha|--ledger] [--limit 1-${HACC_LEDGER_EXPORT_LIMIT_MAX}, alpha 1-${HACC_ALPHA_EXPORT_LIMIT_MAX}] ` +
  "[--after-at <iso>] [--after-key <key>] [--out <path>]\n" +
  `       candle lab export --launch-marks [--since <iso>] [--until <iso>] [--limit 1-${HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX}] ` +
  "[--after-at <iso> --after-mint <mint>] [--out <path>]"

async function launchMarksExport(ctx: CommandContext, v: Record<string, string | undefined>): Promise<number> {
  const limit = haccFlag("lab export --launch-marks --limit", v["--limit"])
  if (limit === null || (v["--after-at"] === undefined) !== (v["--after-mint"] === undefined))
    return usage(ctx, EXPORT_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const page = await hacc.lab.launchMarksExport({
      ...(v["--since"] ? { since: v["--since"] } : {}),
      ...(v["--until"] ? { until: v["--until"] } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(v["--after-at"] ? { after_at: v["--after-at"], after_mint: v["--after-mint"] } : {}),
    })
    const { rows, ...cursor } = page
    const outPath = v["--out"]
    if (outPath) await ctx.deps.writeFile(outPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""))
    if (ctx.json && outPath) ctx.deps.stdout.write(`${JSON.stringify({ ok: true, path: outPath, ...cursor })}\n`)
    else if (!outPath) for (const row of rows) ctx.deps.stdout.write(`${JSON.stringify(row)}\n`)
    const kept = (["--since", "--until", "--limit"] as const).flatMap((flag) => (v[flag] ? [flag, v[flag]] : []))
    const next = cursor.next_after_at
      ? [
          "candle lab export --launch-marks",
          ...kept,
          "--after-at",
          cursor.next_after_at,
          "--after-mint",
          cursor.next_after_mint,
        ].join(" ")
      : undefined
    if (!ctx.json)
      writeFields(
        ctx.deps,
        outPath ? "stdout" : "stderr",
        [
          ...(outPath ? [["Path", terminalText(outPath)] as [string, string]] : []),
          ["Rows", String(cursor.row_count)],
          ["Schema", text(cursor.schema_version)],
          ["Truncated", cursor.truncated ? "yes" : "no"],
          ...(next ? [["Next page", terminalText(next)] as [string, string]] : []),
        ],
        "Launch marks export",
      )
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function labExport(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: [
      "--days",
      "--chain",
      "--pattern",
      "--source-kind",
      "--min-score",
      "--format",
      "--limit",
      "--after-at",
      "--after-key",
      "--after-mint",
      "--since",
      "--until",
      "--out",
    ],
    booleanFlags: ["--alpha", "--ledger", "--launch-marks"],
    pathFlags: ["--out"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${EXPORT_USAGE}`)
  const v = parsed.values
  const alphaFlag = parsed.booleans.has("--alpha")
  const ledgerFlag = parsed.booleans.has("--ledger")
  const marksFlag = parsed.booleans.has("--launch-marks")
  if ([alphaFlag, ledgerFlag, marksFlag].filter(Boolean).length > 1)
    return usage(ctx, `Choose one of --alpha, --ledger or --launch-marks.\n${EXPORT_USAGE}`)
  const marksOnly = ["--since", "--until", "--after-mint"].filter((f) => v[f] !== undefined)
  const notMarks = ["--days", "--chain", "--pattern", "--source-kind", "--min-score", "--format", "--after-key"]
  if (marksFlag) {
    if (parsed.positionals.length || notMarks.some((f) => v[f] !== undefined))
      return usage(
        ctx,
        `--launch-marks takes --since, --until, --limit, --after-at with --after-mint, and --out.\n${EXPORT_USAGE}`,
      )
    return launchMarksExport(ctx, v)
  }
  if (marksOnly.length) return usage(ctx, `${marksOnly.join(", ")} go with --launch-marks.\n${EXPORT_USAGE}`)

  const format = v["--format"]
  const useAlpha = alphaFlag || (!ledgerFlag && format !== undefined)
  const mode = useAlpha ? "--alpha" : "--ledger"
  const days = haccFlag(`lab export ${mode} --days` as const, v["--days"])
  const chain = v["--chain"]
  const pattern = v["--pattern"]
  const minScore = haccFlag(`lab export ${mode} --min-score` as const, v["--min-score"])
  const limit = haccFlag(`lab export ${mode} --limit` as const, v["--limit"])
  const outPath = v["--out"]
  if (
    parsed.positionals.length > 0 ||
    days === null ||
    (chain !== undefined && !isHaccChain(chain)) ||
    (pattern !== undefined && !isHaccSignalPattern(pattern)) ||
    minScore === null ||
    (format !== undefined && !isHaccAlphaExportFormat(format)) ||
    limit === null
  )
    return usage(ctx, EXPORT_USAGE)

  if (!useAlpha && format !== undefined) {
    return usage(ctx, `--format is only supported with --alpha exports.\n${EXPORT_USAGE}`)
  }
  if (useAlpha && (v["--after-at"] !== undefined || v["--after-key"] !== undefined)) {
    return usage(ctx, `--after-at and --after-key are only supported with --ledger exports.\n${EXPORT_USAGE}`)
  }
  const effectiveFormat = format ?? "ndjson"
  if (useAlpha && effectiveFormat === "parquet" && !outPath) {
    return usage(ctx, `--format parquet writes binary bytes and requires --out <path>.\n${EXPORT_USAGE}`)
  }

  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    if (useAlpha) {
      const res = await hacc.lab.alphaExport({
        ...(days !== undefined ? { days } : {}),
        format: effectiveFormat,
        ...(chain !== undefined ? { chain } : {}),
        ...(v["--source-kind"] ? { source_kind: v["--source-kind"] } : {}),
        ...(pattern !== undefined ? { pattern } : {}),
        ...(minScore !== undefined ? { min_score_1h: minScore } : {}),
        ...(limit !== undefined ? { limit } : {}),
      })
      if (effectiveFormat === "parquet") {
        const bytes = await res.bytes()
        await writeFileBytes(outPath as string, bytes)
        if (ctx.json) {
          ctx.deps.stdout.write(
            `${JSON.stringify({ ok: true, mode: "alpha", format: "parquet", path: outPath, bytes: bytes.byteLength })}\n`,
          )
        } else {
          writeFields(
            ctx.deps,
            "stdout",
            [
              ["Mode", "alpha"],
              ["Format", "parquet"],
              ["Path", terminalText(outPath as string)],
              ["Bytes", String(bytes.byteLength)],
            ],
            "Lab export",
          )
        }
        return 0
      }

      if (outPath) {
        const raw = await res.text()
        await ctx.deps.writeFile(outPath, raw)
        const rowCount = raw
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean).length
        if (ctx.json) {
          ctx.deps.stdout.write(
            `${JSON.stringify({ ok: true, mode: "alpha", format: "ndjson", path: outPath, rows: rowCount, bytes: Buffer.byteLength(raw, "utf8") })}\n`,
          )
        } else {
          writeFields(
            ctx.deps,
            "stdout",
            [
              ["Mode", "alpha"],
              ["Format", "ndjson"],
              ["Path", terminalText(outPath)],
              ["Rows", String(rowCount)],
            ],
            "Lab export",
          )
        }
        return 0
      }

      for await (const row of res.lines()) {
        ctx.deps.stdout.write(`${JSON.stringify(row)}\n`)
      }
      return 0
    }

    const body = await hacc.lab.ledgerExport({
      ...(days !== undefined ? { days } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(v["--after-at"] ? { after_at: v["--after-at"] } : {}),
      ...(v["--after-key"] ? { after_key: v["--after-key"] } : {}),
      ...(chain !== undefined ? { chain } : {}),
      ...(v["--source-kind"] ? { source_kind: v["--source-kind"] } : {}),
      ...(pattern !== undefined ? { pattern } : {}),
      ...(minScore !== undefined ? { min_score_1h: minScore } : {}),
    })
    const rows = Array.isArray(body.rows) ? body.rows : []
    if (outPath) {
      const serialized = `${JSON.stringify(body, null, 2)}\n`
      await ctx.deps.writeFile(outPath, serialized)
      if (ctx.json) {
        ctx.deps.stdout.write(
          `${JSON.stringify({
            ok: true,
            mode: "ledger",
            path: outPath,
            rows: rows.length,
            truncated: body.truncated ?? false,
            ...(body.next_after_at !== undefined ? { next_after_at: body.next_after_at } : {}),
            ...(body.next_after_key !== undefined ? { next_after_key: body.next_after_key } : {}),
          })}\n`,
        )
      } else {
        writeFields(
          ctx.deps,
          "stdout",
          [
            ["Mode", "ledger"],
            ["Path", terminalText(outPath)],
            ["Rows", String(rows.length)],
            ["Truncated", body.truncated === true ? "yes" : "no"],
          ],
          "Lab export",
        )
      }
      return 0
    }

    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    } else {
      writeFields(
        ctx.deps,
        "stdout",
        [
          ["Days", text(body.days)],
          ["From", text(body.from)],
          ["To", text(body.to)],
          ["Rows", String(rows.length)],
          ["Truncated", body.truncated === true ? "yes" : "no"],
          ...(body.next_after_at ? [["Next after_at", text(body.next_after_at)] as const] : []),
          ...(body.next_after_key ? [["Next after_key", text(body.next_after_key)] as const] : []),
        ],
        "Lab ledger export",
      )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}
