/**
 * `candle monitor`: unified read-time wallet monitoring across Agent watchlist webhooks
 * (`/api/v1/agent/tracked-wallets`) and Candle Data personal follows (`/v1/me/follows`,
 * `/v1/me/limits`).
 *
 * Single-writer boundaries are strict:
 * - `watch`, `unwatch`, `import`, and `from-holdings` write ONLY to Agent `/api/v1/agent/tracked-wallets*`.
 * - `follow` and `unfollow` write ONLY to Candle Data `/v1/me/follows*` (production `cndl_live_` key, Pro/Max).
 * - Neither side ever mirrors writes to the other or sends `X-Hacc-Pay: x402`.
 */
import { HaccApiError, HaccValidationError, resolveCandleDataUrl } from "../../../sdk/src/hacc"
import {
  createWalletMonitorClient,
  type FollowsOwnerStatus,
  filterJoinWallets,
  isMonitoredChain,
  MONITORED_CHAINS,
  type MonitoredWalletEntry,
  normalizeMonitoredAddress,
  type WalletMonitorClient,
  type WalletMonitoringJoin,
  type WalletMonitoringSnapshot,
  WatchlistApiError,
} from "../../../sdk/src/wallet-monitor"
import { parseArgs, refuseUnexpandedTilde } from "../args"
import { withCliClientSurface } from "../client"
import { type CommandContext, resolveApiKey } from "../deps"
import { writeFields, writeTable } from "../human-output"
import { terminalText, writeLocalFailure, writeUsageFailure } from "../render"

const CHAINS = MONITORED_CHAINS.join("|")
const LIST_USAGE = `Usage: candle monitor [list] [--chain ${CHAINS}] [--json]`
const WATCH_USAGE = `Usage: candle monitor watch <${CHAINS}> <address> [--label <name>] [--reconcile] [--json]`
const UNWATCH_USAGE = "Usage: candle monitor unwatch <id> [--reconcile] [--json]"
const IMPORT_USAGE = `Usage: candle monitor import <${CHAINS}> (--file <path> | --text <paste>) [--label <name>] [--json]`
const FROM_HOLDINGS_USAGE = "Usage: candle monitor from-holdings <mint> [<mint>...] [--json]"
const FOLLOW_USAGE = `Usage: candle monitor follow <${CHAINS}> <address> [--reconcile] [--json]`
const UNFOLLOW_USAGE = "Usage: candle monitor unfollow <id> [--reconcile] [--json]"

function usage(ctx: CommandContext, message: string): number {
  writeUsageFailure(ctx.deps, message, ctx.json)
  return 2
}

async function resolveMonitorClient(ctx: CommandContext): Promise<WalletMonitorClient | undefined> {
  const apiKey = await resolveApiKey(ctx.deps, ctx.profile)
  if (!apiKey) {
    writeLocalFailure(
      ctx.deps,
      {
        code: "AUTH_REQUIRED",
        message: "Wallet monitoring requires a Candle API key. Run `candle auth login` or set CANDLE_API_KEY.",
      },
      ctx.json,
    )
    return undefined
  }
  let dataApiUrl: string
  try {
    dataApiUrl = resolveCandleDataUrl({ env: ctx.deps.env })
  } catch (err) {
    writeLocalFailure(
      ctx.deps,
      {
        code: "DATA_URL_INVALID",
        message: err instanceof Error ? err.message : "Invalid Candle Data URL.",
      },
      ctx.json,
    )
    return undefined
  }
  try {
    return createWalletMonitorClient({
      apiUrl: ctx.apiUrl,
      dataApiUrl,
      apiKey,
      fetch: withCliClientSurface(ctx.deps.fetch),
      dataFetch: ctx.deps.fetch,
    })
  } catch (err) {
    writeLocalFailure(
      ctx.deps,
      {
        code: "MONITOR_CONFIG_INVALID",
        message: err instanceof Error ? err.message : "Could not initialize wallet monitor client.",
      },
      ctx.json,
    )
    return undefined
  }
}

function handleMonitorError(ctx: CommandContext, err: unknown): number {
  if (err instanceof WatchlistApiError) {
    writeLocalFailure(ctx.deps, { code: err.code, message: terminalText(err.message) }, ctx.json)
    return 1
  }
  if (err instanceof HaccValidationError || err instanceof HaccApiError) {
    writeLocalFailure(ctx.deps, { code: err.code, message: terminalText(err.message) }, ctx.json)
    return 1
  }
  writeLocalFailure(
    ctx.deps,
    { code: "MONITOR_ERROR", message: terminalText(err instanceof Error ? err.message : "Wallet monitor error.") },
    ctx.json,
  )
  return 1
}

function formatWatchlistCell(wallet: MonitoredWalletEntry): string {
  if (wallet.watchlist.state === "subscribed") {
    return wallet.watchlist.label ? `watched (${wallet.watchlist.label})` : "watched"
  }
  if (wallet.watchlist.state === "not_subscribed") return "no"
  return `unknown (${wallet.watchlist.reason})`
}

function formatFollowsCell(wallet: MonitoredWalletEntry): string {
  if (wallet.follows.state === "subscribed") {
    return wallet.follows.heat === "live" ? "live" : `paused (${wallet.follows.pausedReason ?? "paused"})`
  }
  if (wallet.follows.state === "not_subscribed") return "no"
  if (wallet.follows.state === "plan_gated") return `plan-gated (${wallet.follows.reason})`
  return `unknown (${wallet.follows.reason})`
}

function followsSummary(fl: FollowsOwnerStatus): string {
  if (fl.status === "available") {
    return `${fl.used} / ${fl.cap ?? "unknown"} followed (${fl.liveCount} live, ${fl.pausedCount} paused${fl.plan ? `, plan: ${fl.plan}` : ""})`
  }
  if (fl.status === "plan_gated") {
    return `plan-gated (${fl.reason}${fl.cap !== null ? `, cap ${fl.cap}` : ""}${fl.used !== null ? `, ${fl.used} on record` : ""})`
  }
  return `unknown (${fl.reason}: ${fl.error})`
}

function joinSummary(join: WalletMonitoringJoin): string {
  return join.status === "joined"
    ? "combined: both lists belong to this account"
    : `not combined (${join.reason}): ${join.error}`
}

function renderSnapshot(ctx: CommandContext, snapshot: WalletMonitoringSnapshot): void {
  const wl = snapshot.owners.watchlist
  const wlSummary = wl.status === "available" ? `${wl.used} / ${wl.max} watched` : `unknown (${wl.reason}: ${wl.error})`

  writeFields(
    ctx.deps,
    "stdout",
    [
      [
        "Account",
        snapshot.account
          ? terminalText(`${snapshot.account}${snapshot.accountVerified ? "" : " (unverified)"}`)
          : "unknown",
      ],
      ["Watchlist (webhooks)", terminalText(wlSummary)],
      ["Follows (personal signals)", terminalText(followsSummary(snapshot.owners.follows))],
      ["Join", terminalText(joinSummary(snapshot.join))],
    ],
    "Wallet monitoring",
  )

  if (snapshot.wallets.length === 0) {
    ctx.deps.stdout.write("No monitored wallets returned from available owners.\n")
  } else {
    writeTable(
      ctx.deps,
      "stdout",
      ["Chain", "Address", "Watchlist", "Follows"],
      snapshot.wallets.map((w) => [
        w.chain,
        terminalText(w.address),
        terminalText(formatWatchlistCell(w)),
        terminalText(formatFollowsCell(w)),
      ]),
      [{}, { id: true }, {}, {}],
    )
  }

  const separate = snapshot.join.status === "unavailable" ? snapshot.join.follows : undefined
  if (!separate) return
  ctx.deps.stdout.write("\n")
  writeFields(
    ctx.deps,
    "stdout",
    [
      ["Account", separate.account ? terminalText(separate.account) : "unknown"],
      ["Follows (personal signals)", terminalText(followsSummary(separate.owner))],
    ],
    "Candle Data follows, reported separately (not merged)",
  )
  if (separate.wallets.length === 0) {
    ctx.deps.stdout.write("No follows returned.\n")
    return
  }
  writeTable(
    ctx.deps,
    "stdout",
    ["Chain", "Address", "Follows"],
    separate.wallets.map((w) => [w.chain, terminalText(w.address), terminalText(formatFollowsCell(w))]),
    [{}, { id: true }, {}],
  )
}

export async function monitorList(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain"] })
  if ("error" in parsed || parsed.positionals.length > 0) {
    return usage(ctx, "error" in parsed ? `${parsed.error}\n${LIST_USAGE}` : LIST_USAGE)
  }
  const chain = parsed.values["--chain"]
  if (chain !== undefined && !isMonitoredChain(chain)) {
    return usage(ctx, `--chain must be one of: ${CHAINS}.\n${LIST_USAGE}`)
  }
  const client = await resolveMonitorClient(ctx)
  if (!client) return 1
  try {
    const snapshot = await client.read()
    const onChain = (w: MonitoredWalletEntry) => w.chain === chain
    const filtered: WalletMonitoringSnapshot = chain
      ? { ...snapshot, wallets: snapshot.wallets.filter(onChain), join: filterJoinWallets(snapshot.join, onChain) }
      : snapshot
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(filtered)}\n`)
    } else {
      renderSnapshot(ctx, filtered)
    }
    return 0
  } catch (err) {
    return handleMonitorError(ctx, err)
  }
}

export async function monitorWatch(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--label"], booleanFlags: ["--reconcile"] })
  if ("error" in parsed || parsed.positionals.length !== 2) {
    return usage(ctx, "error" in parsed ? `${parsed.error}\n${WATCH_USAGE}` : WATCH_USAGE)
  }
  const [chain, rawAddress] = parsed.positionals as [string, string]
  if (!isMonitoredChain(chain)) return usage(ctx, `chain must be one of: ${CHAINS}.\n${WATCH_USAGE}`)
  const normalized = normalizeMonitoredAddress(chain, rawAddress)
  if (!normalized.ok) return usage(ctx, `Invalid ${chain} wallet address.\n${WATCH_USAGE}`)
  const client = await resolveMonitorClient(ctx)
  if (!client) return 1
  const label = parsed.values["--label"]
  try {
    const result = parsed.booleans.has("--reconcile")
      ? await client.watchlist.reconcileAdd({ chain, address: normalized.address, ...(label ? { label } : {}) })
      : await client.watchlist.add({ chain, address: normalized.address, ...(label ? { label } : {}) })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      const status =
        "alreadyInDesiredState" in result
          ? result.alreadyInDesiredState
            ? "already watched (reconciled)"
            : result.response.created
              ? "added"
              : "already watched"
          : result.created
            ? "added"
            : "already watched"
      writeFields(ctx.deps, "stdout", [
        ["Owner", "Agent watchlist (webhooks)"],
        ["Chain", chain],
        ["Address", normalized.address],
        ["Status", status],
      ])
    }
    return 0
  } catch (err) {
    return handleMonitorError(ctx, err)
  }
}

export async function monitorUnwatch(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { booleanFlags: ["--reconcile"] })
  if ("error" in parsed || parsed.positionals.length !== 1) {
    return usage(ctx, "error" in parsed ? `${parsed.error}\n${UNWATCH_USAGE}` : UNWATCH_USAGE)
  }
  const id = (parsed.positionals[0] as string).trim()
  if (!id) return usage(ctx, UNWATCH_USAGE)
  const client = await resolveMonitorClient(ctx)
  if (!client) return 1
  try {
    const result = parsed.booleans.has("--reconcile")
      ? await client.watchlist.reconcileRemove({ id })
      : await client.watchlist.remove(id)
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      writeFields(ctx.deps, "stdout", [
        ["Owner", "Agent watchlist (webhooks)"],
        ["Id", id],
        [
          "Status",
          "alreadyInDesiredState" in result && result.alreadyInDesiredState
            ? "already removed (reconciled)"
            : "removed",
        ],
      ])
    }
    return 0
  } catch (err) {
    return handleMonitorError(ctx, err)
  }
}

export async function monitorImport(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--file", "--text", "--label"], pathFlags: ["--file"] })
  if ("error" in parsed || parsed.positionals.length !== 1) {
    return usage(ctx, "error" in parsed ? `${parsed.error}\n${IMPORT_USAGE}` : IMPORT_USAGE)
  }
  const chain = parsed.positionals[0] as string
  if (!isMonitoredChain(chain)) return usage(ctx, `chain must be one of: ${CHAINS}.\n${IMPORT_USAGE}`)
  const filePath = parsed.values["--file"]
  const inlineText = parsed.values["--text"]
  if ((filePath === undefined) === (inlineText === undefined)) {
    return usage(ctx, `Pass exactly one of --file or --text.\n${IMPORT_USAGE}`)
  }
  let text: string
  if (filePath !== undefined) {
    const tilde = refuseUnexpandedTilde("--file", filePath)
    if (tilde) return usage(ctx, tilde)
    try {
      text = await ctx.deps.readFile(filePath)
    } catch {
      writeLocalFailure(ctx.deps, { code: "FILE_UNREADABLE", message: `Could not read ${filePath}.` }, ctx.json)
      return 1
    }
  } else {
    text = inlineText as string
  }
  const client = await resolveMonitorClient(ctx)
  if (!client) return 1
  const label = parsed.values["--label"]
  try {
    const result = await client.watchlist.importBulk({ chain, text, ...(label ? { label } : {}) })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      writeFields(ctx.deps, "stdout", [
        ["Owner", "Agent watchlist (webhooks)"],
        ["Chain", chain],
        ["Added", String(result.added)],
        ["Already watched", String(result.alreadyWatched)],
        ["Skipped (over cap)", String(result.skipped)],
        ["Rejected", String(result.rejected.length)],
        ["Watchlist max", String(result.max)],
      ])
    }
    return 0
  } catch (err) {
    return handleMonitorError(ctx, err)
  }
}

export async function monitorFromHoldings(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed || parsed.positionals.length === 0) {
    return usage(ctx, "error" in parsed ? `${parsed.error}\n${FROM_HOLDINGS_USAGE}` : FROM_HOLDINGS_USAGE)
  }
  const client = await resolveMonitorClient(ctx)
  if (!client) return 1
  try {
    const result = await client.watchlist.addFromHoldings({ mints: parsed.positionals })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      writeFields(ctx.deps, "stdout", [
        ["Owner", "Agent watchlist (webhooks)"],
        ["Resolved devs", String(result.resolved)],
        ["Added", String(result.added)],
        ["Already watched", String(result.alreadyWatched)],
        ["Skipped (over cap)", String(result.skipped)],
        ["Watchlist max", String(result.max)],
      ])
    }
    return 0
  } catch (err) {
    return handleMonitorError(ctx, err)
  }
}

export async function monitorFollow(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { booleanFlags: ["--reconcile"] })
  if ("error" in parsed || parsed.positionals.length !== 2) {
    return usage(ctx, "error" in parsed ? `${parsed.error}\n${FOLLOW_USAGE}` : FOLLOW_USAGE)
  }
  const [chain, rawAddress] = parsed.positionals as [string, string]
  if (!isMonitoredChain(chain)) return usage(ctx, `chain must be one of: ${CHAINS}.\n${FOLLOW_USAGE}`)
  const normalized = normalizeMonitoredAddress(chain, rawAddress)
  if (!normalized.ok) return usage(ctx, `Invalid ${chain} wallet address.\n${FOLLOW_USAGE}`)
  const client = await resolveMonitorClient(ctx)
  if (!client) return 1
  try {
    if (parsed.booleans.has("--reconcile")) {
      const result = await client.follows.reconcileAdd({ chain, address: normalized.address })
      if (ctx.json) {
        ctx.deps.stdout.write(`${JSON.stringify(result)}\n`)
      } else {
        const follow = result.alreadyInDesiredState ? result.follow : result.response.follow
        const status = result.alreadyInDesiredState
          ? "already followed (reconciled)"
          : result.response.already
            ? "already followed"
            : "followed"
        writeFields(ctx.deps, "stdout", [
          ["Owner", "Candle Data follows (personal signals)"],
          ["Chain", follow.chain],
          ["Address", follow.address],
          ["Follow id", String(follow.id)],
          ["Heat", follow.heat === "paused" ? `paused (${follow.paused_reason ?? "paused"})` : "live"],
          ["Status", status],
        ])
      }
      return 0
    }
    const result = await client.follows.add({ chain, address: normalized.address })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(result)}\n`)
    } else {
      const follow = result.follow
      const status = result.already ? "already followed" : "followed"
      writeFields(ctx.deps, "stdout", [
        ["Owner", "Candle Data follows (personal signals)"],
        ["Chain", follow.chain],
        ["Address", follow.address],
        ["Follow id", String(follow.id)],
        ["Heat", follow.heat === "paused" ? `paused (${follow.paused_reason ?? "paused"})` : "live"],
        ["Status", status],
      ])
    }
    return 0
  } catch (err) {
    return handleMonitorError(ctx, err)
  }
}

export async function monitorUnfollow(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { booleanFlags: ["--reconcile"] })
  if ("error" in parsed || parsed.positionals.length !== 1) {
    return usage(ctx, "error" in parsed ? `${parsed.error}\n${UNFOLLOW_USAGE}` : UNFOLLOW_USAGE)
  }
  const idNum = Number(parsed.positionals[0])
  if (!Number.isSafeInteger(idNum) || idNum <= 0) {
    return usage(ctx, `Follow id must be a positive integer.\n${UNFOLLOW_USAGE}`)
  }
  const client = await resolveMonitorClient(ctx)
  if (!client) return 1
  try {
    if (parsed.booleans.has("--reconcile")) {
      const result = await client.follows.reconcileRemove({ id: idNum })
      if (ctx.json) {
        ctx.deps.stdout.write(`${JSON.stringify(result)}\n`)
      } else {
        writeFields(ctx.deps, "stdout", [
          ["Owner", "Candle Data follows (personal signals)"],
          ["Follow id", String(idNum)],
          ["Status", result.alreadyInDesiredState ? "already removed (reconciled)" : "removed"],
        ])
      }
    } else {
      await client.follows.remove(idNum)
      if (ctx.json) {
        ctx.deps.stdout.write(`${JSON.stringify({ success: true, id: idNum })}\n`)
      } else {
        writeFields(ctx.deps, "stdout", [
          ["Owner", "Candle Data follows (personal signals)"],
          ["Follow id", String(idNum)],
          ["Status", "removed"],
        ])
      }
    }
    return 0
  } catch (err) {
    return handleMonitorError(ctx, err)
  }
}
