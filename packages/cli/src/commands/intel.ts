/**
 * `candle intel <prices|tokens|dev-trades|risk|trade-fee|clusters|leaderboard|token-pnl>`
 *
 * Direct hacc market and wallet intelligence commands using the profile's production agent key.
 * Read-only; never signs or moves funds.
 */
import { parseArgs } from "../args"
import type { CommandContext } from "../deps"
import { HACC_BATCH_MAX, HACC_CHAINS, isHaccChain } from "../hacc"
import { writeFields, writeTable } from "../human-output"
import { writeUsageFailure } from "../render"
import {
  haccCell,
  haccObject,
  handleHaccFailure,
  parseCsvList,
  parseStrictInt,
  resolveHaccClient,
} from "./hacc-support"

const CHAINS = HACC_CHAINS.join("|")
const PRICES_USAGE = `Usage: candle intel prices <${CHAINS}> <addr1,addr2,...> (1-${HACC_BATCH_MAX} addresses)`
const TOKENS_USAGE = `Usage: candle intel tokens <${CHAINS}> <addr1,addr2,...> (1-${HACC_BATCH_MAX} addresses)`
const DEV_TRADES_USAGE = `Usage: candle intel dev-trades <mint> [--chain ${CHAINS}] [--limit 1-200]`
const RISK_USAGE = `Usage: candle intel risk <mint> [--chain ${CHAINS}] [--fresh]`
const TRADE_FEE_USAGE = `Usage: candle intel trade-fee <mint> [--chain ${CHAINS}]`
const CLUSTERS_USAGE = `Usage: candle intel clusters [--chain ${CHAINS}] [--wallet <addr>] [--min-size <n>] [--limit 1-200]`
const LEADERBOARD_USAGE = `Usage: candle intel leaderboard [--chain ${CHAINS}] [--days 1-90] [--limit 1-500]`
const TOKEN_PNL_USAGE = `Usage: candle intel token-pnl <address> <wallet1,wallet2,...> [--chain ${CHAINS}] (1-${HACC_BATCH_MAX} wallets)`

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
  const limit = parseStrictInt(parsed.values["--limit"], 1, 200)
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
        "hacc risk report",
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
  const minSize = parseStrictInt(parsed.values["--min-size"], 1, 1_000)
  const limit = parseStrictInt(parsed.values["--limit"], 1, 200)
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

export async function intelLeaderboard(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: ["--chain", "--days", "--limit"] })
  if ("error" in parsed) return usage(ctx, `${parsed.error}\n${LEADERBOARD_USAGE}`)
  const chain = parsed.values["--chain"]
  const days = parseStrictInt(parsed.values["--days"], 1, 90)
  const limit = parseStrictInt(parsed.values["--limit"], 1, 500)
  if (parsed.positionals.length > 0 || (chain !== undefined && !isHaccChain(chain)) || days === null || limit === null)
    return usage(ctx, LEADERBOARD_USAGE)
  const hacc = await resolveHaccClient(ctx)
  if (!hacc) return 1
  try {
    const body = await hacc.wallet.leaderboardPnl({
      ...(chain !== undefined ? { chain } : {}),
      ...(days !== undefined ? { days } : {}),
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
