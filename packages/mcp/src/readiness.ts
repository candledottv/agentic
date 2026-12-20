/**
 * Readiness for the first trade (hosted first-trade spec P0.3, P0.4): what this connection may do,
 * what each embedded wallet can spend, and what blocks an action, from the account's own reads.
 *
 * A balance is read or unknown, and the type keeps the two apart: an unread asset has no
 * `spendableRaw` at all, so nothing downstream can add it up as a zero. A portfolio valuation is
 * never read here. A missing or unread wallet on one chain blocks that chain only.
 */
import type { RequestConfig } from "./client"
import { QUOTE_BALANCE_MINTS, QUOTE_CHAINS, QUOTE_DECIMALS, rawToDecimal } from "./convert"
import type { FetchLike } from "./orchestrate"

export type FundingChain = "solana" | "hood"
export const FUNDING_CHAINS: readonly FundingChain[] = ["solana", "hood"]

export type AssetBalance =
  | { asset: string; decimals: number; read: true; spendableRaw: string; spendable: string }
  | { asset: string; decimals: number; read: false }

export interface WalletReadiness {
  chain: FundingChain
  address: string | null
  provisioned: boolean
  delegated: boolean | null
  spendable: AssetBalance[]
  readAt: number | null
}

export type BlockerReason =
  | "TRADE_NOT_APPROVED"
  | "EMBEDDED_WALLET_DENIED"
  | "WALLETS_UNREAD"
  | "WALLET_NOT_PROVISIONED"
  | "WALLET_NOT_DELEGATED"
  | "BALANCE_UNREAD"
  | "NO_FUNDS"
  | "STOPPED"
  | "RISK_UNREAD"

export interface Blocker {
  reason: BlockerReason
  actions: string[]
  chain?: FundingChain
  retryable: boolean
  next: string
  fundUrl?: string
}

/** Assets a buy can be paid in on each network, in the order a reply names them. */
export const SPEND_ASSETS: Record<FundingChain, readonly string[]> = {
  solana: ["sol", "usdc", "cndl"],
  hood: ["eth", "usdg"],
}

const MOVING_ACTIONS = ["trade", "swap", "launch"]

/**
 * The first-party page that funds the signed-in account's wallet on one network. Chain only: the
 * page shows the account's own receiving address after it checks the account.
 */
export function fundingUrl(cfg: RequestConfig, chain: FundingChain): string {
  const url = new URL("/", frontendOrigin(cfg))
  url.searchParams.set("deposit", "1")
  url.searchParams.set("chain", chain)
  return url.toString()
}

/** The configured frontend, else the API host without its `api.` label, else candle.tv. */
export function frontendOrigin(cfg: RequestConfig): string {
  if (cfg.frontendUrl) return new URL(cfg.frontendUrl).origin
  try {
    const api = new URL(cfg.apiUrl)
    if (api.protocol === "https:" && api.hostname.startsWith("api.")) {
      return `https://${api.hostname.slice("api.".length)}`
    }
  } catch {
    // An unparseable API URL falls through to the public site.
  }
  return "https://candle.tv"
}

const WRAPPED_NATIVE: Record<string, string> = {
  so11111111111111111111111111111111111111112: "sol",
  "0x0bd7d308f8e1639fab988df18a8011f41eacad73": "eth",
}

/** A quote asset named by id ("sol") or by its mint or contract, as an id; undefined when unknown. */
export function quoteAssetId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const lower = value.toLowerCase()
  if (QUOTE_DECIMALS[lower] !== undefined) return lower
  if (WRAPPED_NATIVE[lower]) return WRAPPED_NATIVE[lower]
  return Object.entries(QUOTE_BALANCE_MINTS).find(([, mint]) => mint.toLowerCase() === lower)?.[0]
}

export function fundingChainOf(assetOrChain: string): FundingChain | null {
  if ((FUNDING_CHAINS as readonly string[]).includes(assetOrChain)) return assetOrChain as FundingChain
  return QUOTE_CHAINS[assetOrChain] ?? null
}

/** One asset in one wallet through the token balance route: read, or unknown. Never a guessed zero. */
export async function readAssetBalance(
  cfg: RequestConfig,
  doFetch: FetchLike,
  address: string,
  asset: string,
): Promise<AssetBalance> {
  const decimals = QUOTE_DECIMALS[asset] as number
  const mint = QUOTE_BALANCE_MINTS[asset]
  if (mint === undefined) return { asset, decimals, read: false }
  try {
    const res = await doFetch(
      `${cfg.apiUrl.replace(/\/$/, "")}/api/v1/tokens/${encodeURIComponent(mint)}/balance/${encodeURIComponent(address)}`,
      { method: "GET", headers: { "Content-Type": "application/json" } },
    )
    if (!res.ok) return { asset, decimals, read: false }
    const body = JSON.parse(await res.text()) as { payload?: { balance?: unknown } | null }
    if (!body || typeof body !== "object" || !("payload" in body)) return { asset, decimals, read: false }
    const raw = body.payload === null ? "0" : body.payload?.balance
    if (typeof raw !== "string" || !/^\d+$/.test(raw)) return { asset, decimals, read: false }
    return { asset, decimals, read: true, spendableRaw: raw, spendable: rawToDecimal(raw, decimals) }
  } catch {
    return { asset, decimals, read: false }
  }
}

export interface EmbeddedWallets {
  wallets?: {
    solana?: { address?: string; delegated?: boolean } | null
    evm?: { address?: string; delegated?: boolean } | null
  }
  embeddedWalletPermission?: string
}

export function embeddedAddress(body: EmbeddedWallets | undefined, chain: FundingChain): string | null {
  const wallet = chain === "solana" ? body?.wallets?.solana : body?.wallets?.evm
  return typeof wallet?.address === "string" && wallet.address.length > 0 ? wallet.address : null
}

/** Each embedded wallet on the networks asked about, with every spend asset read or unknown. */
export async function readWallets(
  cfg: RequestConfig,
  doFetch: FetchLike,
  embedded: EmbeddedWallets | undefined,
  chains: readonly FundingChain[],
  now: () => number,
): Promise<WalletReadiness[]> {
  return Promise.all(
    chains.map(async (chain): Promise<WalletReadiness> => {
      const address = embeddedAddress(embedded, chain)
      const wallet = chain === "solana" ? embedded?.wallets?.solana : embedded?.wallets?.evm
      const delegated = typeof wallet?.delegated === "boolean" ? wallet.delegated : null
      if (!address) return { chain, address: null, provisioned: false, delegated, spendable: [], readAt: null }
      const spendable = await Promise.all(
        SPEND_ASSETS[chain].map((asset) => readAssetBalance(cfg, doFetch, address, asset)),
      )
      return { chain, address, provisioned: true, delegated, spendable, readAt: now() }
    }),
  )
}

/**
 * What stops an action now, one entry per cause and network. `trades` is whether this connection is
 * allowed to move funds at all; a Read connection gets one TRADE_NOT_APPROVED and no wallet blockers
 * that only matter for spending, except an empty wallet, which still answers "what can I spend".
 */
export function blockersFor(args: {
  cfg: RequestConfig
  trades: boolean
  walletsRead: boolean
  embeddedDenied: boolean
  wallets: readonly WalletReadiness[]
  stopped: boolean | null
  stopNext: string
}): Blocker[] {
  const out: Blocker[] = []
  if (!args.trades) {
    out.push({
      reason: "TRADE_NOT_APPROVED",
      actions: ["quote", ...MOVING_ACTIONS],
      retryable: false,
      next: "This connection reads only. Offer the user Trade access: they reconnect Candle in this app and choose Trade on the Candle page. Never assume it.",
    })
  }
  if (args.stopped === true) {
    out.push({ reason: "STOPPED", actions: ["trade", "launch"], retryable: false, next: args.stopNext })
  } else if (args.stopped === null && args.trades) {
    out.push({
      reason: "RISK_UNREAD",
      actions: ["trade", "launch"],
      retryable: true,
      next: "The stop state could not be read; check again before trading.",
    })
  }
  if (args.trades && args.embeddedDenied) {
    out.push({
      reason: "EMBEDDED_WALLET_DENIED",
      actions: MOVING_ACTIONS,
      retryable: false,
      next: "This connection may not spend the embedded wallet. The account owner changes that in Candle.",
    })
  }
  if (!args.walletsRead) {
    out.push({
      reason: "WALLETS_UNREAD",
      actions: MOVING_ACTIONS,
      retryable: true,
      next: "The wallets could not be read; check again. This is not an empty wallet.",
    })
    return out
  }
  for (const wallet of args.wallets) {
    if (!wallet.provisioned) {
      out.push({
        reason: "WALLET_NOT_PROVISIONED",
        actions: MOVING_ACTIONS,
        chain: wallet.chain,
        retryable: true,
        next: `This account has no ${wallet.chain} wallet yet. It does not affect the other network. Open Candle to finish setting it up, then check again.`,
      })
      continue
    }
    if (args.trades && wallet.delegated === false) {
      out.push({
        reason: "WALLET_NOT_DELEGATED",
        actions: MOVING_ACTIONS,
        chain: wallet.chain,
        retryable: false,
        next: "Candle cannot sign for this wallet. The user reconnects Candle in this app and approves Trade again.",
      })
    }
    const unread = wallet.spendable.filter((a) => !a.read)
    const held = wallet.spendable.some((a) => a.read && a.spendableRaw !== "0")
    if (unread.length > 0 && !held) {
      out.push({
        reason: "BALANCE_UNREAD",
        actions: ["trade", "swap"],
        chain: wallet.chain,
        retryable: true,
        next: `${unread.map((a) => a.asset.toUpperCase()).join(", ")} could not be read; this is unknown, not zero. Check again.`,
      })
    } else if (!held) {
      out.push({
        reason: "NO_FUNDS",
        actions: ["trade", "swap"],
        chain: wallet.chain,
        retryable: true,
        next: `The ${wallet.chain} wallet holds none of ${SPEND_ASSETS[wallet.chain].map((a) => a.toUpperCase()).join(", ")}. Offer the funding page; research still works. Check again after the user says it is funded; never buy on your own after a deposit.`,
        fundUrl: fundingUrl(args.cfg, wallet.chain),
      })
    }
  }
  return out
}

export interface Funding {
  chain: FundingChain
  asset: string
  sourceWallet: string | null
  state: "enough" | "short" | "unknown"
  neededRaw: string
  needed: string
  spendableRaw?: string
  spendable?: string
  shortfallRaw?: string
  shortfall?: string
  includes: string
  fundUrl?: string
  caps?: QuoteCaps
  checkedAt: number
}

type CapVerdict = "within" | "over" | "none" | "unknown"

/** What the connection's own limits say about a buy: the per-trade cap and the USD spending limit. Balance never changes with it. */
export interface QuoteCaps {
  verdict: "within" | "refused" | "unknown"
  perTrade: { state: CapVerdict; capRaw?: string; cap?: string; overRaw?: string; over?: string }
  spendLimit: { state: CapVerdict; remainingUsd?: string; neededUsd?: string; overUsd?: string }
  note: string
}

const STABLE_USD = new Set(["usdc", "usdg"])

function microsToUsd(micros: bigint): string {
  return rawToDecimal(micros.toString(), 6)
}

/**
 * The quote's amount against the key's own limits (`/keys/self/limits` body, undefined when it could
 * not be read). A cap that could not be read is unknown, never within. The USD value is known only
 * for a USD stablecoin quote asset; a spending limit with another asset reads unknown. Buys only.
 */
export function capsFor(args: { limits: unknown; asset: string; amountRaw: string }): QuoteCaps {
  const decimals = QUOTE_DECIMALS[args.asset] as number
  const amount = BigInt(args.amountRaw)
  const body = args.limits && typeof args.limits === "object" ? (args.limits as Record<string, unknown>) : undefined
  const perTrade: QuoteCaps["perTrade"] = { state: "unknown" }
  const spendLimit: QuoteCaps["spendLimit"] = { state: "unknown" }
  if (body) {
    const caps = (Array.isArray(body.keyLimits) ? body.keyLimits : []) as Array<{
      asset?: unknown
      maxPerTxRaw?: unknown
    }>
    let lowest: bigint | undefined
    let unreadable = false
    for (const cap of caps) {
      if (quoteAssetId(cap.asset) !== args.asset) continue
      if (typeof cap.maxPerTxRaw !== "string" || !/^\d+$/.test(cap.maxPerTxRaw)) {
        unreadable = true
        continue
      }
      const value = BigInt(cap.maxPerTxRaw)
      if (lowest === undefined || value < lowest) lowest = value
    }
    if (lowest !== undefined) {
      const capRaw = lowest.toString()
      Object.assign(perTrade, { capRaw, cap: rawToDecimal(capRaw, decimals) })
      if (amount > lowest) {
        const overRaw = (amount - lowest).toString()
        Object.assign(perTrade, { state: "over", overRaw, over: rawToDecimal(overRaw, decimals) })
      } else perTrade.state = "within"
    } else perTrade.state = unreadable ? "unknown" : "none"

    if (body.txLimit === null || body.txLimit === undefined) {
      if ("txLimit" in body) spendLimit.state = "none"
    } else {
      const use = body.txLimitUse as { remainingUsdMicros?: unknown } | null | undefined
      const remaining = use?.remainingUsdMicros
      if (typeof remaining === "string" || typeof remaining === "number") {
        let remainingMicros: bigint | undefined
        try {
          remainingMicros = BigInt(remaining)
        } catch {
          remainingMicros = undefined
        }
        if (remainingMicros !== undefined) {
          spendLimit.remainingUsd = microsToUsd(remainingMicros)
          if (STABLE_USD.has(args.asset)) {
            const neededMicros = amount
            spendLimit.neededUsd = microsToUsd(neededMicros)
            if (neededMicros > remainingMicros) {
              spendLimit.state = "over"
              spendLimit.overUsd = microsToUsd(neededMicros - remainingMicros)
            } else spendLimit.state = "within"
          }
        }
      }
    }
  }
  const over = perTrade.state === "over" || spendLimit.state === "over"
  const unknown = perTrade.state === "unknown" || spendLimit.state === "unknown"
  const verdict = over ? "refused" : unknown ? "unknown" : "within"
  const parts: string[] = []
  if (perTrade.state === "over") {
    parts.push(
      `The per-trade cap is ${perTrade.cap} ${args.asset.toUpperCase()} and this buy is ${perTrade.over} over it; the API would refuse it.`,
    )
  }
  if (spendLimit.state === "over") {
    parts.push(
      `The spending limit has ${spendLimit.remainingUsd} USD left and this buy is about ${spendLimit.neededUsd} USD, ${spendLimit.overUsd} over; the API would refuse it.`,
    )
  }
  if (!parts.length) {
    parts.push(
      verdict === "unknown"
        ? "The connection's limits could not be fully checked against this buy; do not assume it is within them."
        : "This buy is within the connection's per-trade cap and spending limit.",
    )
  }
  return { verdict, perTrade, spendLimit, note: parts.join(" ") }
}

/**
 * Whether the embedded wallet can pay a buy of `amountRaw` (plus the platform fee when it is in the
 * same asset), read now. Unknown when the asset, the wallet or the read is unknown; then the fund
 * link is still offered, since the user cannot be told the wallet is enough.
 */
export async function fundingFor(args: {
  cfg: RequestConfig
  doFetch: FetchLike
  embedded: EmbeddedWallets | undefined
  asset: string
  amountRaw: string
  feeRaw: string | null
  now: () => number
}): Promise<Funding | undefined> {
  const chain = fundingChainOf(args.asset)
  const decimals = QUOTE_DECIMALS[args.asset]
  if (!chain || decimals === undefined) return undefined
  const needed = BigInt(args.amountRaw) + BigInt(args.feeRaw ?? "0")
  const includes =
    args.feeRaw === null ? "amount only; network fees not included" : "amount and Candle fee; network fees not included"
  const neededRaw = needed.toString()
  const base = { chain, asset: args.asset, neededRaw, needed: rawToDecimal(neededRaw, decimals), includes }
  const sourceWallet = embeddedAddress(args.embedded, chain)
  if (!sourceWallet) {
    return { ...base, sourceWallet, state: "unknown", fundUrl: fundingUrl(args.cfg, chain), checkedAt: args.now() }
  }
  const balance = await readAssetBalance(args.cfg, args.doFetch, sourceWallet, args.asset)
  const checkedAt = args.now()
  if (!balance.read) return { ...base, sourceWallet, state: "unknown", fundUrl: fundingUrl(args.cfg, chain), checkedAt }
  const held = BigInt(balance.spendableRaw)
  const spend = { spendableRaw: balance.spendableRaw, spendable: balance.spendable }
  if (held >= needed) return { ...base, sourceWallet, state: "enough", ...spend, checkedAt }
  const shortfallRaw = (needed - held).toString()
  return {
    ...base,
    sourceWallet,
    state: "short",
    ...spend,
    shortfallRaw,
    shortfall: rawToDecimal(shortfallRaw, decimals),
    fundUrl: fundingUrl(args.cfg, chain),
    checkedAt,
  }
}
