/**
 * `candle intel <prices|tokens|dev-trades|risk|trade-fee|clusters|wallet-clusters|leaderboard|token-pnl|
 *  regime|meta-clusters|hood-equities|hood-flows|hood-venues|hood-payer-bursts|launch-marks|holder-quality>`
 *
 * Direct hacc market, Hood alpha, and wallet intelligence commands using the profile's production agent key.
 * Read-only; never signs or moves funds.
 */

import {
  HACC_BATCH_MAX,
  HACC_CHAINS,
  HACC_HOOD_VENUES,
  HACC_INTEL_LIMIT_MAX,
  HACC_LAUNCH_MARK_OFFSETS,
  HACC_LEADERBOARD_SORTS,
  HACC_LEADERBOARD_WINDOWS,
  HACC_META_CLUSTER_WINDOWS,
  HACC_PAYER_BURST_STATES,
  HACC_REGIME_HISTORY_LIMIT_MAX,
  type HaccChain,
  isHaccChain,
  isHaccHoodVenue,
  isHaccLaunchMarkOffset,
  isHaccLeaderboardSort,
  isHaccLeaderboardWindow,
  isHaccMetaClusterWindow,
  isHaccPayerBurstState,
} from "../../../sdk/src/hacc"
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { haccFlag } from "../hacc-flags"
import { writeFields, writeTable } from "../human-output"
import { terminalText, writeUsageFailure } from "../render"
import { haccCell, haccObject, handleHaccFailure, parseCsvList, resolveHaccClient } from "./hacc-support"

const CHAINS = HACC_CHAINS.join("|")
const PRICES_USAGE = `Usage: candle intel prices <${CHAINS}> <addr1,addr2,...> (1-${HACC_BATCH_MAX} addresses)`
const TOKENS_USAGE = `Usage: candle intel tokens <${CHAINS}> <addr1,addr2,...> (1-${HACC_BATCH_MAX} addresses)`
const DEV_TRADES_USAGE = `Usage: candle intel dev-trades <mint> [--chain ${CHAINS}] [--limit 1-200]`
const RISK_USAGE = `Usage: candle intel risk <mint> [--chain ${CHAINS}] [--fresh]`
const TRADE_FEE_USAGE = `Usage: candle intel trade-fee <mint> [--chain ${CHAINS}]`
const CLUSTERS_USAGE = `Usage: candle intel clusters [--chain ${CHAINS}] [--wallet <addr>] [--min-size <n>] [--limit 1-200]`
const WALLET_CLUSTERS_USAGE =
  `Usage: candle intel wallet-clusters [--chain ${CHAINS}] [--as-of <YYYY-MM-DD>] [--wallet <addr>] ` +
  `[--min-size <n>] [--limit 1-${HACC_INTEL_LIMIT_MAX}] [--offset <n>]`
const LEADERBOARD_USAGE =
  `Usage: candle intel leaderboard [--chain ${CHAINS}] [--days ${HACC_LEADERBOARD_WINDOWS.join("|")}] ` +
  `[--sort ${HACC_LEADERBOARD_SORTS.join("|")}] [--limit 1-200]`
const TOKEN_PNL_USAGE = `Usage: candle intel token-pnl <address> <wallet1,wallet2,...> [--chain ${CHAINS}] (1-${HACC_BATCH_MAX} wallets)`
const REGIME_USAGE =
  `Usage: candle intel regime [--chain ${CHAINS}]\n` +
  `       candle intel regime --history [--chain ${CHAINS}] [--since <iso>] [--until <iso>] [--limit 1-${HACC_REGIME_HISTORY_LIMIT_MAX}]`
const META_CLUSTERS_USAGE =
  `Usage: candle intel meta-clusters [--chain ${CHAINS}] [--window ${HACC_META_CLUSTER_WINDOWS.join("|")}] ` +
  "[--min-size 2-50] [--limit 1-100]"
const HOOD_EQUITIES_USAGE =
  "Usage: candle intel hood-equities [--symbol <ticker>] [--dislocated-only] [--hours 1-168] [--include-history] [--limit 1-100]"
const HOOD_FLOWS_USAGE =
  "Usage: candle intel hood-flows [--hours 1-168] [--token <addr>] [--exclude-payer-burst|--include-payer-burst] [--limit 1-200]"
const HOOD_VENUES_USAGE = `Usage: candle intel hood-venues [--hours 1-720] [--token <addr>] [--venue ${HACC_HOOD_VENUES.join("|")}] [--limit 1-200]`
const HOOD_PAYER_BURSTS_USAGE =
  `Usage: candle intel hood-payer-bursts [--asset <addr>] [--state ${HACC_PAYER_BURST_STATES.join("|")}] ` +
  "[--days 1-90] [--from-day YYYY-MM-DD] [--to-day YYYY-MM-DD] [--limit 1-200]"
const LAUNCH_MARKS_USAGE =
  `Usage: candle intel launch-marks [<mint>] [--offset-s ${HACC_LAUNCH_MARK_OFFSETS.join("|")}] ` +
  "[--pool <name>] [--coverage full|partial] [--limit 1-200]"
const HOLDER_QUALITY_USAGE = "Usage: candle intel holder-quality <mint>"

function usage(ctx: CommandContext, msg: string): number {
  writeUsageFailure(ctx.deps, msg, ctx.json)
  return 2
}

export async function intelPrices(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${PRICES_USAGE}`)
  const [chain, rawAddrs] = parsed.positionals
  if (parsed.positionals.length !== 2 || !isHaccChain(chain) || !rawAddrs) return usage(ctx, PRICES_USAGE)
  const addresses = parseCsvList(rawAddrs)
  if (addresses.length === 0 || addresses.length > HACC_BATCH_MAX) return usage(ctx, PRICES_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.prices(chain, addresses)
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const prices = haccObject(body.prices)
      const entries = Object.entries(prices)
      if (entries.length === 0) ctx.deps.stdout.write("No prices returned.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Address", "Price USD"],
          entries.map(([addr, val]) => [
            haccCell(addr),
            haccCell(
              typeof val === "object" && val !== null ? (haccObject(val).price_usd ?? haccObject(val).value) : val,
            ),
          ]),
          [{ id: true }, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelTokens(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${TOKENS_USAGE}`)
  const [chain, rawAddrs] = parsed.positionals
  if (parsed.positionals.length !== 2 || !isHaccChain(chain) || !rawAddrs) return usage(ctx, TOKENS_USAGE)
  const addresses = parseCsvList(rawAddrs)
  if (addresses.length === 0 || addresses.length > HACC_BATCH_MAX) return usage(ctx, TOKENS_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.tokensBatch(chain, addresses)
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const tokens = Array.isArray(body.tokens) ? body.tokens.map(haccObject) : []
      if (tokens.length === 0) ctx.deps.stdout.write("No token summaries returned.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Address", "Symbol", "Price USD", "Market cap USD", "Liquidity USD"],
          tokens.map((t) => [
            haccCell(t.address ?? t.mint),
            haccCell(t.symbol),
            haccCell(t.price_usd),
            haccCell(t.market_cap_usd ?? t.mcap_usd),
            haccCell(t.liquidity_usd),
          ]),
          [{ id: true }, {}, {}, {}, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelDevTrades(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${DEV_TRADES_USAGE}`)
  const [mint] = parsed.positionals
  const chain = parsed.values["--chain"]
  const limit = haccFlag("intel dev-trades --limit", parsed.values["--limit"])
  if (
    parsed.positionals.length !== 1 ||
    !mint?.trim() ||
    (chain !== undefined && !isHaccChain(chain)) ||
    limit === null
  )
    return usage(ctx, DEV_TRADES_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.developerTrades(mint.trim(), {
      ...(chain !== undefined ? { chain } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const trades = Array.isArray(body.trades) ? body.trades.map(haccObject) : []
      if (trades.length === 0) ctx.deps.stdout.write("No developer trades recorded.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Time", "Side", "Wallet", "USD", "Signature"],
          trades.map((t) => [
            haccCell(t.block_time ?? t.timestamp),
            haccCell(t.side ?? t.kind),
            haccCell(t.wallet ?? t.address),
            haccCell(t.usd_value ?? t.amount_usd),
            haccCell(t.signature ?? t.tx_hash),
          ]),
          [{}, {}, { id: true }, {}, { id: true }],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelRisk(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain"], booleanFlags: ["--fresh"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${RISK_USAGE}`)
  const [mint] = parsed.positionals
  const chain = parsed.values["--chain"]
  if (parsed.positionals.length !== 1 || !mint?.trim() || (chain !== undefined && !isHaccChain(chain)))
    return usage(ctx, RISK_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.riskReport(mint.trim(), {
      ...(chain !== undefined ? { chain } : {}),
      fresh: parsed.booleans.has("--fresh"),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      writeFields(
        ctx.deps,
        "stdout",
        [
          ["Mint", haccCell(body.mint ?? mint.trim())],
          ["Score", haccCell(body.score)],
          ["Rugged", haccCell(body.rugged)],
          ["Insiders detected", haccCell(body.insiders_detected ?? body.total_insiders)],
          ["LP locked %", haccCell(body.lp_locked_pct)],
          ["Updated", haccCell(body.updated_at ?? body.fetched_at)],
        ],
        "Candle Data risk report",
      )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelTradeFee(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${TRADE_FEE_USAGE}`)
  const [mint] = parsed.positionals
  const chain = parsed.values["--chain"]
  if (parsed.positionals.length !== 1 || !mint?.trim() || (chain !== undefined && !isHaccChain(chain)))
    return usage(ctx, TRADE_FEE_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.tradeFee(mint.trim(), { ...(chain !== undefined ? { chain } : {}) })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      writeFields(
        ctx.deps,
        "stdout",
        [
          ["Mint", haccCell(body.mint ?? mint.trim())],
          ["Venue", haccCell(body.venue ?? body.dex)],
          ["Buy bps", haccCell(body.buy_bps)],
          ["Sell bps", haccCell(body.sell_bps)],
          ["Creator bps", haccCell(body.creator_bps)],
          ["Dynamic fee", haccCell(body.dynamic_fee)],
        ],
        "hacc trade fee",
      )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelClusters(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain", "--wallet", "--min-size", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${CLUSTERS_USAGE}`)
  const chain = parsed.values["--chain"]
  const minSize = haccFlag("intel clusters --min-size", parsed.values["--min-size"])
  const limit = haccFlag("intel clusters --limit", parsed.values["--limit"])
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    minSize === null ||
    limit === null
  )
    return usage(ctx, CLUSTERS_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.clusters({
      ...(chain !== undefined ? { chain } : {}),
      ...(parsed.values["--wallet"] ? { wallet: parsed.values["--wallet"] } : {}),
      ...(minSize !== undefined ? { min_size: minSize } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const clusters = Array.isArray(body.clusters) ? body.clusters.map(haccObject) : []
      if (clusters.length === 0) ctx.deps.stdout.write("No funding clusters matched.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Cluster", "Chain", "Funder", "Size"],
          clusters.map((c) => [
            haccCell(c.cluster_id ?? c.id),
            haccCell(c.chain),
            haccCell(c.funder ?? c.root_address),
            haccCell(c.size ?? c.wallet_count ?? (Array.isArray(c.wallets) ? c.wallets.length : undefined)),
          ]),
          [{}, {}, { id: true }, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

/** How many of a cluster's members the table names before "and N more". */
const CLUSTER_MEMBERS_SHOWN = 3

export async function intelWalletClusters(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--chain", "--as-of", "--wallet", "--min-size", "--limit", "--offset"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${WALLET_CLUSTERS_USAGE}`)
  const chain = parsed.values["--chain"]
  const wallet = parsed.values["--wallet"]
  const minSize = haccFlag("intel wallet-clusters --min-size", parsed.values["--min-size"])
  const limit = haccFlag("intel wallet-clusters --limit", parsed.values["--limit"])
  const offset = haccFlag("intel wallet-clusters --offset", parsed.values["--offset"])
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    minSize === null ||
    limit === null ||
    offset === null
  )
    return usage(ctx, WALLET_CLUSTERS_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.wallet.clusters({
      ...(chain !== undefined ? { chain } : {}),
      ...(parsed.values["--as-of"] !== undefined ? { as_of: parsed.values["--as-of"] } : {}),
      ...(wallet !== undefined ? { wallet } : {}),
      ...(minSize !== undefined ? { min_size: minSize } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      return 0
    }
    const clusters = Array.isArray(body.clusters) ? body.clusters.map(haccObject) : []
    const only = wallet !== undefined ? clusters[0] : undefined
    if (only) {
      ctx.deps.stdout.write(
        `${terminalText(wallet ?? "")} is in cluster ${haccCell(only.cluster_id)} on ${haccCell(body.as_of)}: ` +
          `${haccCell(only.size)} wallets, linked by ${haccCell(Array.isArray(only.basis) ? only.basis.join(", ") : only.basis)}.\n`,
      )
      writeTable(
        ctx.deps,
        "stdout",
        ["Member", "Linked by"],
        (Array.isArray(only.members) ? only.members.map(haccObject) : []).map((m) => [
          haccCell(m.address),
          haccCell(Array.isArray(m.basis) ? m.basis.join(", ") : m.basis),
        ]),
        [{ id: true }, {}],
      )
      return 0
    }
    if (clusters.length === 0) {
      ctx.deps.stdout.write("No wallet clusters matched.\n")
      return 0
    }
    ctx.deps.stdout.write(`Wallet clusters on ${haccCell(body.as_of)}, largest first:\n`)
    writeTable(
      ctx.deps,
      "stdout",
      ["Cluster", "Size", "Linked by", "Members"],
      clusters.map((c) => {
        const members = Array.isArray(c.members) ? c.members.map(haccObject) : []
        const named = members.slice(0, CLUSTER_MEMBERS_SHOWN).map((m) => String(m.address ?? "-"))
        const rest = members.length - named.length
        return [
          haccCell(c.cluster_id),
          haccCell(c.size),
          haccCell(Array.isArray(c.basis) ? c.basis.join(", ") : c.basis),
          terminalText(`${named.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`),
        ]
      }),
      [{}, {}, { priority: 2 }, { priority: 1 }],
    )
    if (typeof body.next_offset === "number") ctx.deps.stdout.write(`More: --offset ${body.next_offset}\n`)
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelLeaderboard(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain", "--days", "--sort", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${LEADERBOARD_USAGE}`)
  const chain = parsed.values["--chain"]
  const days = haccFlag("intel leaderboard --days", parsed.values["--days"])
  const sort = parsed.values["--sort"]
  const limit = haccFlag("intel leaderboard --limit", parsed.values["--limit"])
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    days === null ||
    (days !== undefined && !isHaccLeaderboardWindow(days)) ||
    (sort !== undefined && !isHaccLeaderboardSort(sort)) ||
    limit === null
  )
    return usage(ctx, LEADERBOARD_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.wallet.leaderboardPnl({
      ...(chain !== undefined ? { chain } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(sort !== undefined ? { sort } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const rows = Array.isArray(body.wallets)
        ? body.wallets.map(haccObject)
        : Array.isArray(body.rows)
          ? body.rows.map(haccObject)
          : []
      if (rows.length === 0) ctx.deps.stdout.write("No leaderboard rows returned.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Wallet", "Chain", "Realized PnL USD", "All-in PnL USD", "Win rate LB", "Trades"],
          rows.map((r) => [
            haccCell(r.address ?? r.wallet),
            haccCell(r.chain),
            haccCell(r.realized_pnl_usd),
            haccCell(r.all_in_pnl_usd),
            haccCell(r.win_rate_lb),
            haccCell(r.round_trips ?? r.trades),
          ]),
          [{ id: true }, {}, {}, {}, {}, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelTokenPnl(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${TOKEN_PNL_USAGE}`)
  const [address, rawWallets] = parsed.positionals
  const chain = parsed.values["--chain"]
  if (
    parsed.positionals.length !== 2 ||
    !address?.trim() ||
    !rawWallets ||
    (chain !== undefined && !isHaccChain(chain))
  )
    return usage(ctx, TOKEN_PNL_USAGE)
  const wallets = parseCsvList(rawWallets)
  if (wallets.length === 0 || wallets.length > HACC_BATCH_MAX) return usage(ctx, TOKEN_PNL_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.wallet.tokenPnl(address.trim(), wallets, { ...(chain !== undefined ? { chain } : {}) })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const rows = Array.isArray(body.wallets)
        ? body.wallets.map(haccObject)
        : Array.isArray(body.results)
          ? body.results.map(haccObject)
          : []
      if (rows.length === 0) ctx.deps.stdout.write("No per-token wallet PnL rows returned.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Wallet", "Realized PnL USD", "Unrealized PnL USD", "Bought USD", "Sold USD"],
          rows.map((r) => [
            haccCell(r.wallet ?? r.address),
            haccCell(r.realized_pnl_usd),
            haccCell(r.unrealized_pnl_usd),
            haccCell(r.bought_usd),
            haccCell(r.sold_usd),
          ]),
          [{ id: true }, {}, {}, {}, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

async function regimeHistory(
  ctx: CommandContext,
  chain: HaccChain | undefined,
  values: Record<string, string | undefined>,
): Promise<number> {
  const limit = haccFlag("intel regime --history --limit", values["--limit"])
  if (limit === null) return usage(ctx, REGIME_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.regimeHistory({
      ...(chain !== undefined ? { chain } : {}),
      ...(values["--since"] ? { since: values["--since"] } : {}),
      ...(values["--until"] ? { until: values["--until"] } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) {
      ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
      return 0
    }
    const snapshots = Array.isArray(body.snapshots) ? body.snapshots.map(haccObject) : []
    if (!snapshots.length) {
      ctx.deps.stdout.write("No regime snapshots in that window.\n")
      return 0
    }
    writeTable(
      ctx.deps,
      "stdout",
      ["Observed", "Regime", "1h launches/hr", "1h grad rate", "1h buy/sell", "Native USD", "Ingest OK"],
      snapshots.map((row) => {
        const snap = haccObject(row.snapshot)
        const w1h = haccObject(haccObject(snap.windows)["1h"])
        return [
          haccCell(row.observed_at),
          haccCell(row.regime_label),
          haccCell(w1h.launch_rate_per_hour),
          haccCell(w1h.graduation_rate),
          haccCell(w1h.buy_sell_ratio),
          haccCell(haccObject(snap.native).price_usd),
          haccCell(haccObject(snap.health).ingest_ok),
        ]
      }),
      Array.from({ length: 7 }, () => ({})),
    )
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelRegime(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--chain", "--since", "--until", "--limit"],
    booleanFlags: ["--history"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${REGIME_USAGE}`)
  const chain = parsed.values["--chain"]
  const history = parsed.booleans.has("--history")
  const historyFlags = ["--since", "--until", "--limit"].some((f) => parsed.values[f] !== undefined)
  if (parsed.positionals.length > 0 || (chain !== undefined && !isHaccChain(chain)) || (historyFlags && !history))
    return usage(ctx, REGIME_USAGE)
  if (history) return regimeHistory(ctx, chain, parsed.values)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.regime({ ...(chain !== undefined ? { chain } : {}) })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const windows = haccObject(body.windows)
      const w1h = haccObject(windows["1h"])
      const w24h = haccObject(windows["24h"])
      const native = haccObject(body.native)
      const health = haccObject(body.health)
      writeFields(
        ctx.deps,
        "stdout",
        [
          ["Chain", haccCell(body.chain ?? chain)],
          ["Regime", haccCell(body.regime_label)],
          ["As of", haccCell(body.as_of)],
          ["1h launches/hr", haccCell(w1h.launch_rate_per_hour)],
          ["1h grad rate", haccCell(w1h.graduation_rate)],
          ["1h buy/sell", haccCell(w1h.buy_sell_ratio)],
          ["24h launches/hr", haccCell(w24h.launch_rate_per_hour)],
          ["Native price USD", `${haccCell(native.symbol)} ${haccCell(native.price_usd)}`],
          ["Ingest OK", haccCell(health.ingest_ok)],
          ["Freshness ms", haccCell(health.freshness_ms)],
        ],
        "hacc market regime",
      )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelMetaClusters(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain", "--window", "--min-size", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${META_CLUSTERS_USAGE}`)
  const chain = parsed.values["--chain"]
  const window = parsed.values["--window"]
  const minSize = haccFlag("intel meta-clusters --min-size", parsed.values["--min-size"])
  const limit = haccFlag("intel meta-clusters --limit", parsed.values["--limit"])
  if (
    parsed.positionals.length > 0 ||
    (chain !== undefined && !isHaccChain(chain)) ||
    (window !== undefined && !isHaccMetaClusterWindow(window)) ||
    minSize === null ||
    limit === null
  )
    return usage(ctx, META_CLUSTERS_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.metaClusters({
      ...(chain !== undefined ? { chain } : {}),
      ...(window !== undefined ? { window } : {}),
      ...(minSize !== undefined ? { min_cluster_size: minSize } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const clusters = Array.isArray(body.clusters) ? body.clusters.map(haccObject) : []
      if (clusters.length === 0) ctx.deps.stdout.write("No launch meta-clusters matched.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Label", "Window", "Launches", "Chains", "Volume USD", "Leader", "PvP flip"],
          clusters.map((c) => {
            const leader = haccObject(c.leader)
            return [
              haccCell(c.label),
              haccCell(c.window),
              haccCell(c.launch_count),
              Array.isArray(c.chains) ? c.chains.map(String).join(",") : haccCell(c.chains),
              haccCell(c.total_volume_usd),
              haccCell(leader.symbol ?? leader.mint),
              haccCell(c.pvp_leader_flipped),
            ]
          }),
          [{}, {}, {}, {}, {}, { id: true }, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelHoodEquities(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--symbol", "--hours", "--limit"],
    booleanFlags: ["--dislocated-only", "--include-history"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${HOOD_EQUITIES_USAGE}`)
  const hours = haccFlag("intel hood-equities --hours", parsed.values["--hours"])
  const limit = haccFlag("intel hood-equities --limit", parsed.values["--limit"])
  if (parsed.positionals.length > 0 || hours === null || limit === null) return usage(ctx, HOOD_EQUITIES_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.hood.equitySpreads({
      ...(parsed.values["--symbol"] ? { symbol: parsed.values["--symbol"] } : {}),
      ...(parsed.booleans.has("--dislocated-only") ? { dislocated_only: true } : {}),
      ...(hours !== undefined ? { hours } : {}),
      ...(parsed.booleans.has("--include-history") ? { include_history: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const rows = Array.isArray(body.equities) ? body.equities.map(haccObject) : []
      if (rows.length === 0) ctx.deps.stdout.write("No Hood tokenized equity spreads matched.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Ticker", "On-chain USD", "Ref USD", "Spread bps", "Direction", "Session", "Dislocated"],
          rows.map((r) => [
            haccCell(r.ticker ?? r.symbol),
            haccCell(r.on_chain_price_usd),
            haccCell(r.reference_price_usd),
            haccCell(r.spread_bps),
            haccCell(r.direction),
            haccCell(r.session),
            haccCell(r.dislocation_flag),
          ]),
          [{}, {}, {}, {}, {}, {}, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelHoodFlows(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {
    valueFlags: ["--hours", "--token", "--limit"],
    booleanFlags: ["--exclude-payer-burst", "--include-payer-burst"],
  })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${HOOD_FLOWS_USAGE}`)
  const excludeFlag = parsed.booleans.has("--exclude-payer-burst")
  const includeFlag = parsed.booleans.has("--include-payer-burst")
  const hours = haccFlag("intel hood-flows --hours", parsed.values["--hours"])
  const limit = haccFlag("intel hood-flows --limit", parsed.values["--limit"])
  if (parsed.positionals.length > 0 || (excludeFlag && includeFlag) || hours === null || limit === null)
    return usage(ctx, HOOD_FLOWS_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.hood.crossChainFlows({
      ...(hours !== undefined ? { hours } : {}),
      ...(parsed.values["--token"] ? { token: parsed.values["--token"] } : {}),
      ...(includeFlag ? { exclude_payer_burst: false } : excludeFlag ? { exclude_payer_burst: true } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const tokens = Array.isArray(body.tokens) ? body.tokens.map(haccObject) : []
      if (tokens.length === 0) ctx.deps.stdout.write("No cross-chain bridge flows matched.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Symbol", "Token", "Inflow USD", "Outflow USD", "Net USD", "Fills", "Burst flagged"],
          tokens.map((t) => [
            haccCell(t.symbol),
            haccCell(t.token),
            haccCell(t.sol_to_hood_inflow_usd),
            haccCell(t.hood_to_sol_outflow_usd),
            haccCell(t.net_inflow_usd),
            haccCell(t.fill_count),
            haccCell(t.payer_burst_flagged),
          ]),
          [{}, { id: true }, {}, {}, {}, {}, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelHoodVenues(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--hours", "--token", "--venue", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${HOOD_VENUES_USAGE}`)
  const hours = haccFlag("intel hood-venues --hours", parsed.values["--hours"])
  const venue = parsed.values["--venue"]
  const limit = haccFlag("intel hood-venues --limit", parsed.values["--limit"])
  if (
    parsed.positionals.length > 0 ||
    hours === null ||
    (venue !== undefined && !isHaccHoodVenue(venue)) ||
    limit === null
  )
    return usage(ctx, HOOD_VENUES_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.hood.venueMix({
      ...(hours !== undefined ? { hours } : {}),
      ...(parsed.values["--token"] ? { token: parsed.values["--token"] } : {}),
      ...(venue !== undefined ? { venue } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const venues = Array.isArray(body.venues) ? body.venues.map(haccObject) : []
      if (venues.length === 0) ctx.deps.stdout.write("No Hood venue mix rows returned.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Venue", "Launches", "Graduated", "Liquidity USD", "High-risk hooks"],
          venues.map((v) => [
            haccCell(v.venue),
            haccCell(v.launch_count ?? v.launches),
            haccCell(v.graduated_count ?? v.graduated),
            haccCell(v.total_liquidity_usd ?? v.liquidity_usd),
            haccCell(v.high_risk_hook_count),
          ]),
          [{}, {}, {}, {}, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelHoodPayerBursts(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--asset", "--state", "--days", "--from-day", "--to-day", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${HOOD_PAYER_BURSTS_USAGE}`)
  const state = parsed.values["--state"]
  const days = haccFlag("intel hood-payer-bursts --days", parsed.values["--days"])
  const fromDay = parsed.values["--from-day"]
  const toDay = parsed.values["--to-day"]
  const limit = haccFlag("intel hood-payer-bursts --limit", parsed.values["--limit"])
  const dayRe = /^\d{4}-\d{2}-\d{2}$/
  if (
    parsed.positionals.length > 0 ||
    (state !== undefined && !isHaccPayerBurstState(state)) ||
    days === null ||
    (fromDay !== undefined && !dayRe.test(fromDay)) ||
    (toDay !== undefined && !dayRe.test(toDay)) ||
    limit === null
  )
    return usage(ctx, HOOD_PAYER_BURSTS_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.hood.payerBurstDays({
      ...(parsed.values["--asset"] ? { asset: parsed.values["--asset"] } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(days !== undefined ? { days } : {}),
      ...(fromDay !== undefined ? { from_day: fromDay } : {}),
      ...(toDay !== undefined ? { to_day: toDay } : {}),
      ...(limit !== undefined ? { limit } : {}),
    })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const rows = Array.isArray(body.days) ? body.days.map(haccObject) : []
      if (rows.length === 0) ctx.deps.stdout.write("No Hood payer-burst days matched.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Day", "Asset", "State", "Wallets", "Buys", "Payer share", "USD"],
          rows.map((r) => [
            haccCell(r.day),
            haccCell(r.asset),
            haccCell(r.state),
            haccCell(r.wallets),
            haccCell(r.buys),
            haccCell(r.payer_share),
            haccCell(r.usd),
          ]),
          [{}, { id: true }, {}, {}, {}, {}, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelLaunchMarks(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--offset-s", "--pool", "--coverage", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${LAUNCH_MARKS_USAGE}`)
  const [mint] = parsed.positionals
  const offsetS = haccFlag("intel launch-marks --offset-s", parsed.values["--offset-s"])
  const coverage = parsed.values["--coverage"]
  const limit = haccFlag("intel launch-marks --limit", parsed.values["--limit"])
  if (
    parsed.positionals.length > 1 ||
    (mint !== undefined && !mint.trim()) ||
    offsetS === null ||
    (offsetS !== undefined && !isHaccLaunchMarkOffset(offsetS)) ||
    (coverage !== undefined && coverage !== "full" && coverage !== "partial") ||
    limit === null
  )
    return usage(ctx, LAUNCH_MARKS_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const hasListFilters =
      offsetS !== undefined || parsed.values["--pool"] !== undefined || coverage !== undefined || limit !== undefined
    const body =
      mint && !hasListFilters
        ? await hacc.market.tokenLaunchMarks(mint.trim())
        : await hacc.market.launchMarks({
            ...(mint ? { mint: mint.trim() } : {}),
            ...(offsetS !== undefined ? { offset_s: offsetS } : {}),
            ...(parsed.values["--pool"] ? { pool: parsed.values["--pool"] } : {}),
            ...(coverage !== undefined ? { coverage } : {}),
            ...(limit !== undefined ? { limit } : {}),
          })
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const marks = Array.isArray(body.marks) ? body.marks.map(haccObject) : []
      if (marks.length === 0) ctx.deps.stdout.write("No launch marks returned.\n")
      else
        writeTable(
          ctx.deps,
          "stdout",
          ["Mint", "Offset s", "Price USD", "MCap USD", "Trades", "Buy/Sell", "Coverage"],
          marks.map((m) => [
            haccCell(m.mint ?? mint),
            haccCell(m.offset_s),
            haccCell(m.price_usd),
            haccCell(m.market_cap_usd),
            haccCell(m.trade_count),
            haccCell(m.buy_sell_ratio),
            haccCell(m.coverage),
          ]),
          [{ id: true }, {}, {}, {}, {}, {}, {}],
        )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}

export async function intelHolderQuality(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, {})
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${HOLDER_QUALITY_USAGE}`)
  const [mint] = parsed.positionals
  if (parsed.positionals.length !== 1 || !mint?.trim()) return usage(ctx, HOLDER_QUALITY_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.market.holderQuality(mint.trim())
    if (ctx.json) ctx.deps.stdout.write(`${JSON.stringify(body)}\n`)
    else {
      const band = haccObject(body.holder_band)
      writeFields(
        ctx.deps,
        "stdout",
        [
          ["Mint", haccCell(body.mint ?? mint.trim())],
          ["Chain", haccCell(body.chain)],
          ["Venue", haccCell(body.venue)],
          ["Available", haccCell(body.available)],
          ["Calibration", haccCell(body.calibration_status)],
          ["Band", haccCell(band.band)],
          ["Cluster buyers", haccCell(body.cluster_buyers)],
          ["Qualified buyers", haccCell(body.qualified_buyers)],
          ["Long holder share", haccCell(body.long_holder_share)],
          ["Good holder share", haccCell(body.good_holder_share)],
          ["New wallet share", haccCell(body.new_wallet_share)],
          ["Flipper share", haccCell(body.flipper_share)],
          ["Computed at", haccCell(body.computed_at)],
        ],
        "hacc holder quality",
      )
    }
    return 0
  } catch (err) {
    return handleHaccFailure(ctx, err)
  }
}
