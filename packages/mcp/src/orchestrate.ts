/**
 * Orchestration for the two multi-call tools (candle_trade, candle_launch_and_seed). The five
 * original tools stay pure one-request mappings in tools.ts's buildRequest; these two need
 * pre-request reads (decimals, wallet address, balance) or a follow-up read, so they live here,
 * behind an injectable fetch (FetchLike) so every path is unit-tested without a server.
 *
 * Same relay discipline as tools.ts: API response bodies (success or error envelope) pass
 * through verbatim; this module only ADDS context (the echoed idempotency id, the resolved
 * raw amount) and never reinterprets an error. That holds for the PRE-request reads too: a
 * non-ok wallet/market/balance read is relayed as-is rather than turned into a guess about what
 * it meant (`relayRead`).
 *
 * Two rules about amounts are worth stating once, because getting either wrong moves the wrong
 * amount of money:
 *   - A BUY is denominated in the asset it pays in. For a Candle-launched token that is its OWN
 *     quote asset, read from its market (`market.quoteDecimals`), not the caller's `quoteAsset`:
 *     the trade rail settles such a token in its own pair, unless the market lists the asked id
 *     among the assets it settles in (`market.quoteAssets`; CNDL takes usdc), which then decides.
 *   - A LAUNCH dev buy is denominated in the quote the caller is choosing for the new token, so
 *     the field is authoritative, defaulted per chain (sol on Solana, eth on Hood).
 *
 * And one about failures: once a write request is in flight, no throw may escape without the
 * idempotency id attached (`transportError`, code MCP_TRANSPORT), because that id is what makes
 * the retry a replay instead of a second trade or a second launch.
 */

import { randomUUID } from "node:crypto"
import { isEvmChain, requireChain } from "./chains"
import type { RequestConfig } from "./client"
import { decimalToRaw, defaultQuoteId, percentOfBalance, QUOTE_DECIMALS } from "./convert"
import { hideEchoed, hideField, hideNotConfirmedMessage, hideUnsupportedByDryRunMessage, isHideFlag } from "./hide"
import { checkedFields, type ImageFs, imageRefusalBody, resolveLaunchImage, uploadedFields } from "./image"
import { chainLaunchOptionsRefusal, socialsRefusal } from "./launch-schema"
import { paperIsOff, paperRetiredText } from "./paper-retired"
import {
  blockersFor,
  capsFor,
  type EmbeddedWallets,
  FUNDING_CHAINS,
  type FundingChain,
  fundingChainOf,
  fundingFor,
  fundingUrl,
  quoteAssetId,
  readWallets,
} from "./readiness"
import { requestAddressChain } from "./request-chain"
import { noteVersionHeaders, updateAvailable } from "./update-notice"

export type FetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

export interface ToolText {
  text: string
  isError?: boolean
}

function requireApiKey(cfg: RequestConfig): string {
  if (!cfg.apiKey) {
    throw new Error("CANDLE_AGENT_API_KEY is required for this tool. Set it in the environment or MCP client config.")
  }
  return cfg.apiKey
}

function headers(apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { "Content-Type": "application/json" }
  if (apiKey) h["x-api-key"] = apiKey
  return h
}

function base(cfg: RequestConfig): string {
  return cfg.apiUrl.replace(/\/$/, "")
}

// `extra` is opaque here (never inspects its keys) so the same helper serves any caller's
// echoed id: `{ clientTradeId }` for candle_trade, `{ clientLaunchId }` for
// candle_launch_and_seed, spread at the top level alongside the error envelope.
function errText(message: string, extra?: Record<string, unknown>): ToolText {
  return {
    text: JSON.stringify({ ...extra, success: false, error: { code: "MCP_VALIDATION", message } }),
    isError: true,
  }
}

/**
 * A PRE-request read (wallet, market, balance) that came back non-ok. Its body is relayed
 * verbatim under `api` rather than reinterpreted: a 401 on the wallet read is an expired key, not
 * "you have no embedded wallet", and a 500 on the market read is not "this token has no
 * decimals". MCP_VALIDATION stays reserved for bad arguments and for data genuinely absent from
 * an OK response. A body that is not JSON rides along as a string so nothing is ever swallowed.
 */
function relayRead(body: string, extra: Record<string, unknown>): ToolText {
  let api: unknown
  try {
    api = JSON.parse(body)
  } catch {
    api = body
  }
  return { text: JSON.stringify({ ...extra, success: false, api }), isError: true }
}

/**
 * ANY throw once the write request is in flight: a rejected fetch (transport timeout, exactly
 * when a retry matters most) or a body that is not JSON. The idempotency id MUST survive it,
 * because that id is the only thing that makes the retry safe, and for the composite a throw here
 * can sit on top of a real, confirmed launch.
 *
 * Exported for candle_swap (tools.ts), which sends its own request and needs the same envelope.
 */
export function transportError(
  idKey: "clientTradeId" | "clientLaunchId" | "clientSwapId" | "clientTransferId" | "clientOrderId",
  id: string,
  thrown: unknown,
  noun?: string,
): ToolText {
  const detail = thrown instanceof Error ? thrown.message : String(thrown)
  const second =
    noun ?? (idKey === "clientSwapId" ? "swap" : idKey === "clientTransferId" ? "transfer" : "trade or launch")
  return {
    text: JSON.stringify({
      [idKey]: id,
      success: false,
      error: {
        code: "MCP_TRANSPORT",
        message:
          `The request failed in transit (${detail}). It may or may not have reached Candle. ` +
          `Retry with THIS SAME ${idKey} ("${id}") and the same body: the same id replays the ` +
          "original result instead of executing a second time, while a NEW id is a second, independent " +
          `${second}.`,
        retryable: true,
      },
    }),
    isError: true,
  }
}

/** Compatibility at the request edge. An explicit network never falls back to Hood. */
function chainForMint(mint: string, chain?: string): string {
  const resolved = requestAddressChain(mint.trim(), chain)
  if (!resolved) throw new Error("Invalid token address")
  return resolved
}

/**
 * Decimals for a NAMED quote asset id, defaulted PER CHAIN the way the API defaults it. Shared by
 * the launch dev buy (where the caller's quoteAsset genuinely picks the new token's quote pair)
 * and by the one buy case that still honors the field (an arbitrary mint with no Candle market).
 */
function quoteIdDecimals(
  quoteAsset: string | undefined,
  chain: string | undefined,
  extra: Record<string, unknown>,
): { decimals: number } | { err: ToolText } {
  const quote = quoteAsset ?? defaultQuoteId(chain)
  const decimals = QUOTE_DECIMALS[quote]
  if (decimals === undefined) {
    return {
      err: errText(`unknown quoteAsset "${quote}"; expected one of ${Object.keys(QUOTE_DECIMALS).join(", ")}`, extra),
    }
  }
  return { decimals }
}

/** decimalToRaw with this module's error envelope, so a bad amount never throws out of a tool. */
function rawOrError(
  amount: string,
  decimals: number,
  extra: Record<string, unknown>,
): { raw: string } | { err: ToolText } {
  try {
    return { raw: decimalToRaw(amount, decimals) }
  } catch (err) {
    return { err: errText(err instanceof Error ? err.message : String(err), extra) }
  }
}

/**
 * POST + read + parse with EVERY failure folded into a returned value instead of a throw: the
 * idempotency id lives at the call site, and an exception escaping from here would strand it.
 */
async function postJson(
  url: string,
  apiKey: string,
  payload: unknown,
  doFetch: FetchLike,
): Promise<{ ok: boolean; body: unknown } | { thrown: unknown }> {
  try {
    const res = await doFetch(url, { method: "POST", headers: headers(apiKey), body: JSON.stringify(payload) })
    return { ok: res.ok, body: JSON.parse(await res.text()) }
  } catch (thrown) {
    return { thrown }
  }
}

/** The market fields this module reads: the token's own scale, and its quote asset's scale. */
interface MarketRead {
  external?: boolean
  candleLaunched?: boolean
  /** The token's own pool pair, and every id a trade on it settles in (default first). */
  quoteAsset?: string | null
  quoteAssets?: string[]
  /** "dex" once a Candle token has graduated: it then trades against the asked ETH or USDG. */
  venue?: string
  decimals?: number
  quoteDecimals?: number
}

/**
 * GET /api/v1/markets/:chain/:mint, with a non-ok response relayed verbatim rather than
 * reinterpreted. The status rides along so a caller can tell "no Candle market for this mint"
 * (404) apart from "the read itself failed".
 */
async function readMarket(
  mint: string,
  cfg: RequestConfig,
  doFetch: FetchLike,
  extra: Record<string, unknown>,
  chain?: string,
): Promise<{ market: MarketRead } | { status: number; err: ToolText; reason?: string }> {
  const res = await doFetch(`${base(cfg)}/api/v1/markets/${chainForMint(mint, chain)}/${encodeURIComponent(mint)}`, {
    method: "GET",
    headers: headers(),
  })
  const text = await res.text()
  if (!res.ok) {
    let reason: string | undefined
    try {
      reason = JSON.parse(text)?.error?.routing?.reason
    } catch {
      /* relay the original body */
    }
    return { status: res.status, err: relayRead(text, extra), reason }
  }
  return { market: (JSON.parse(text) as { market?: MarketRead }).market ?? {} }
}

/** The opt-in set the build flags share (`deferExecution`, `hide`): true, "true", 1 or "1". */
export function isTruthyFlag(value: unknown): boolean {
  return value === true || value === "true" || value === 1 || value === "1"
}

export interface TradeArgs {
  mint: string
  side: "buy" | "sell"
  amount?: string
  percent?: number
  quoteAsset?: string
  maxSlippageBps?: number
  /** Solana Jupiter-venue trades: take Jupiter's route without waiting for DFlow's quote. */
  route?: "fast"
  clientTradeId?: string
  /** Retired. Anything but false, "false", 0 or "0" is refused with PAPER_RETIRED before any request. */
  paper?: unknown
  /** Build and quote only; the trade fires on candle_trade_execute with the same clientTradeId. */
  deferExecution?: unknown
  /** Keep this order out of the public activity stream; the API's echo is required. */
  hide?: unknown
}

/** A decimal amount in its asset's own units, the scale it was converted with, and the raw figure. */
export interface NormalizedAmount {
  amountDecimal: string
  decimals: number
  amountRaw: string
}

/**
 * The one decimal-to-raw conversion candle_quote and candle_trade share, so a quote and the trade
 * built from the same amount carry the same raw figure. A buy is denominated in the TOKEN'S OWN
 * quote asset: for a Candle-launched token the trade rail settles in the pair on its token row
 * whatever the caller's quoteAsset says, so the scale comes from the market read
 * (`market.quoteDecimals`). The caller's quoteAsset decides only where the API honors it: an
 * external market, a non-Candle token, a graduated Hood token (it settles on the DEX in the asset
 * named), a Candle market that lists the asked id in `quoteAssets` besides its own pair (CNDL in
 * usdc settles in USDC), and a mint with no Candle market at all (Jupiter,
 * `req.quoteAsset ?? "sol"`). A sell is denominated in the token's own decimals. `scaleUnknown`
 * marks the one refusal the API can still convert itself: a Candle market that reports no quote
 * scale for a buy.
 */
export async function normalizeTradeAmount(
  input: { mint: string; side: "buy" | "sell"; amount: string; quoteAsset?: string; chain?: string },
  cfg: RequestConfig,
  doFetch: FetchLike,
  extra: Record<string, unknown>,
): Promise<{ amount: NormalizedAmount } | { err: ToolText; scaleUnknown?: true }> {
  let chain: string
  try {
    chain = chainForMint(input.mint, input.chain)
  } catch (err) {
    return { err: errText(err instanceof Error ? err.message : String(err), extra) }
  }
  const read = await readMarket(input.mint, cfg, doFetch, extra, chain)
  let decimals: number
  if (input.side === "sell") {
    if (!("market" in read)) return { err: read.err }
    if (typeof read.market.decimals !== "number") {
      return {
        err: errText(`could not resolve decimals for mint ${input.mint}; pass a raw-ready amount instead`, extra),
      }
    }
    decimals = read.market.decimals
  } else if (
    "market" in read &&
    (read.market.external === true ||
      read.market.candleLaunched === false ||
      (isEvmChain(requireChain(chain)) && read.market.venue === "dex"))
  ) {
    const q = quoteIdDecimals(input.quoteAsset, chain, extra)
    if ("err" in q) return q
    decimals = q.decimals
  } else if (
    "market" in read &&
    input.quoteAsset !== undefined &&
    input.quoteAsset !== read.market.quoteAsset &&
    read.market.quoteAssets?.includes(input.quoteAsset) === true
  ) {
    const q = quoteIdDecimals(input.quoteAsset, chain, extra)
    if ("err" in q) return q
    decimals = q.decimals
  } else if ("market" in read) {
    if (typeof read.market.quoteDecimals !== "number") {
      return {
        err: errText(
          `could not resolve the quote decimals for mint ${input.mint}; a buy is denominated in that token's own quote asset and this market does not report its scale. Read the market with candle_get_market, then pass a raw amount instead`,
          extra,
        ),
        scaleUnknown: true,
      }
    }
    decimals = read.market.quoteDecimals
  } else if (read.status === 404 && read.reason !== "chain_mismatch") {
    const q = quoteIdDecimals(input.quoteAsset, chain, extra)
    if ("err" in q) return q
    decimals = q.decimals
  } else {
    return { err: read.err }
  }
  const converted = rawOrError(input.amount, decimals, extra)
  if ("err" in converted) return converted
  return { amount: { amountDecimal: input.amount, decimals, amountRaw: converted.raw } }
}

export interface QuoteArgs {
  chain: string
  mint: string
  side: "buy" | "sell"
  amount?: string
  amountRaw?: string
  quoteAsset?: string
  poolKey?: unknown
  includeRoundTrip?: boolean
}

/**
 * candle_quote. `amountRaw` is relayed as it always was. A decimal `amount` goes through
 * normalizeTradeAmount, the conversion candle_trade uses, and the answer carries both forms under
 * `resolved`, the API's quote under `api`, and on a buy whether the embedded wallet can pay it
 * (`funding`). Moves nothing.
 */
export async function executeQuote(
  args: QuoteArgs,
  cfg: RequestConfig,
  doFetch: FetchLike,
  quoteRequest: (amountRaw: unknown) => { url: string; init: Parameters<FetchLike>[1] },
): Promise<ToolText> {
  const apiKey = requireApiKey(cfg)
  const hasAmount = args.amount !== undefined && args.amount !== ""
  const hasRaw = args.amountRaw !== undefined && args.amountRaw !== ""
  if (hasAmount === hasRaw) {
    return errText(
      "pass exactly one of amount (a decimal in the asset's own units) or amountRaw (base units), not both and not neither",
    )
  }
  const send = async (amountRaw: unknown) => {
    const { url, init } = quoteRequest(amountRaw)
    const res = await doFetch(url, init)
    noteVersionHeaders(res)
    return { ok: res.ok, text: await res.text() }
  }
  const inTransit = "The quote request failed in transit. A quote moves nothing; ask again."
  if (!hasAmount) {
    try {
      const answer = await send(args.amountRaw)
      return { text: answer.text, ...(answer.ok ? {} : { isError: true }) }
    } catch {
      return errText(inTransit)
    }
  }
  const normalized = await normalizeTradeAmount(
    { mint: args.mint, side: args.side, amount: args.amount as string, quoteAsset: args.quoteAsset, chain: args.chain },
    cfg,
    doFetch,
    {},
  )
  if ("err" in normalized) return normalized.err
  const resolved = normalized.amount
  let answer: { ok: boolean; text: string }
  try {
    answer = await send(resolved.amountRaw)
  } catch {
    return errText(inTransit, { resolved })
  }
  let api: unknown
  try {
    api = JSON.parse(answer.text)
  } catch {
    api = answer.text
  }
  if (!answer.ok) return { text: JSON.stringify({ resolved, api }), isError: true }
  const quote = (api ?? {}) as {
    quoteAsset?: unknown
    quoteDecimals?: unknown
    fee?: { asset?: unknown; feeRaw?: unknown }
  }
  if (args.side === "buy" && typeof quote.quoteDecimals === "number" && quote.quoteDecimals !== resolved.decimals) {
    return {
      text: JSON.stringify({
        resolved,
        success: false,
        error: {
          code: "QUOTE_SCALE_MISMATCH",
          message: `The quote is priced in an asset with ${quote.quoteDecimals} decimals, but the amount was converted with ${resolved.decimals}. Nothing was traded. Ask again with amountRaw, or name the quoteAsset.`,
        },
        api,
      }),
      isError: true,
    }
  }
  let funding: unknown
  const asset = quoteAssetId(quote.quoteAsset)
  if (args.side === "buy" && asset) {
    const feeInAsset = quoteAssetId(quote.fee?.asset) === asset && typeof quote.fee?.feeRaw === "string"
    const [balanceFunding, limits] = await Promise.all([
      fundingFor({
        cfg,
        doFetch,
        embedded: await readEmbedded(cfg, doFetch, apiKey),
        asset,
        amountRaw: resolved.amountRaw,
        feeRaw: feeInAsset ? (quote.fee?.feeRaw as string) : null,
        now: Date.now,
      }),
      readLimits(cfg, doFetch, apiKey),
    ])
    funding = balanceFunding && {
      ...balanceFunding,
      caps: capsFor({ limits, asset, amountRaw: resolved.amountRaw }),
    }
  }
  return { text: JSON.stringify({ resolved, ...(funding ? { funding } : {}), api }) }
}

function apiErrorCode(body: unknown): unknown {
  return (body as { error?: { code?: unknown } } | null)?.error?.code
}

/** The calling key's own limits body, or undefined when the read fails (never an empty set of limits). */
async function readLimits(cfg: RequestConfig, doFetch: FetchLike, apiKey: string): Promise<unknown> {
  try {
    const res = await doFetch(`${base(cfg)}/api/v1/agent/keys/self/limits`, { method: "GET", headers: headers(apiKey) })
    if (!res.ok) return undefined
    return JSON.parse(await res.text())
  } catch {
    return undefined
  }
}

/** The account's embedded wallets, or undefined when the read fails (never an empty account). */
async function readEmbedded(
  cfg: RequestConfig,
  doFetch: FetchLike,
  apiKey: string,
): Promise<EmbeddedWallets | undefined> {
  try {
    const res = await doFetch(`${base(cfg)}/api/v1/agent/wallets/embedded`, { method: "GET", headers: headers(apiKey) })
    if (!res.ok) return undefined
    return JSON.parse(await res.text()) as EmbeddedWallets
  } catch {
    return undefined
  }
}

export async function executeTrade(args: TradeArgs, cfg: RequestConfig, doFetch: FetchLike): Promise<ToolText> {
  if (!paperIsOff(args.paper)) return paperRetiredText()
  const apiKey = requireApiKey(cfg)
  const clientTradeId = args.clientTradeId ?? randomUUID()

  if (args.amount !== undefined && args.percent !== undefined) {
    return errText("pass exactly one of amount or percent, not both", { clientTradeId })
  }
  if (args.amount === undefined && args.percent === undefined) {
    return errText("pass exactly one of amount or percent", { clientTradeId })
  }
  if (args.percent !== undefined && args.side !== "sell") {
    return errText("percent is only valid on sells; buys take a quote-asset amount", { clientTradeId })
  }
  const deferExecution = isTruthyFlag(args.deferExecution)
  const hide = isHideFlag(args.hide)
  const build = async (amount: Record<string, unknown>, resolved: Record<string, unknown>): Promise<ToolText> => {
    // The caller's quoteAsset still rides along untouched: the API validates it and uses it where
    // it applies (an arbitrary mint with no `tokens` row). It never drives the conversion here.
    const posted = await postJson(
      `${base(cfg)}/api/v1/trade/agent/build`,
      apiKey,
      {
        clientTradeId,
        mint: args.mint,
        side: args.side,
        ...amount,
        payer: { type: "main" },
        ...(args.quoteAsset !== undefined ? { quoteAsset: args.quoteAsset } : {}),
        ...(args.maxSlippageBps !== undefined ? { maxSlippageBps: args.maxSlippageBps } : {}),
        ...(args.route !== undefined ? { route: args.route } : {}),
        ...(deferExecution ? { deferExecution: true } : {}),
        ...hideField(args.hide),
      },
      doFetch,
    )
    if ("thrown" in posted) return transportError("clientTradeId", clientTradeId, posted.thrown)
    if (hide && posted.ok && !hideEchoed(posted.body)) {
      // An API that predates `hide` ignored it. The build above may have executed, so say so.
      return errText(hideNotConfirmedMessage("candle_trade"), { clientTradeId, api: posted.body })
    }
    // One JSON document: clientTradeId and resolved at the top level (so an agent reading even
    // truncated output sees the retry id first), the API body verbatim under `api`, identical
    // shape on success and error paths.
    const short = !posted.ok && apiErrorCode(posted.body) === "INSUFFICIENT_OWNER_BALANCE"
    const chain = short ? fundingChainOf(chainForMint(args.mint)) : null
    const funding = chain
      ? {
          chain,
          fundUrl: fundingUrl(cfg, chain),
          next: "Nothing was traded. Offer the funding page or a smaller amount; after the user funds it, quote again before trading.",
        }
      : undefined
    const wrapped = JSON.stringify({ clientTradeId, resolved, ...(funding ? { funding } : {}), api: posted.body })
    return posted.ok ? { text: wrapped } : { text: wrapped, isError: true }
  }

  try {
    if (args.amount !== undefined) {
      const normalized = await normalizeTradeAmount(
        { mint: args.mint, side: args.side, amount: args.amount, quoteAsset: args.quoteAsset },
        cfg,
        doFetch,
        { clientTradeId },
      )
      if ("err" in normalized) {
        // The API converts a decimal amount with its own trusted decimals (BE-3924) when the market
        // names no quote scale for a buy. No decimal quote exists for such a token to differ from.
        if (normalized.scaleUnknown && args.side === "buy") {
          return build({ amountDecimal: args.amount }, { amountDecimal: args.amount })
        }
        return normalized.err
      }
      const { amountRaw, decimals } = normalized.amount
      return build({ amountRaw, amountDecimals: decimals }, { ...normalized.amount })
    }
    const percent = args.percent as number
    const walletsRes = await doFetch(`${base(cfg)}/api/v1/agent/wallets/embedded`, {
      method: "GET",
      headers: headers(apiKey),
    })
    const walletsText = await walletsRes.text()
    if (!walletsRes.ok) return relayRead(walletsText, { clientTradeId })
    const walletsBody = JSON.parse(walletsText) as {
      wallets?: { solana?: { address: string } | null; evm?: { address: string } | null }
    }
    // A hood token is held by the embedded EVM wallet, not the Solana one. These are the two
    // different chain axes the wallets table names as "Wallet" and "Launches on"; see
    // docs/reference/chain-vocabulary.md.
    const chain = chainForMint(args.mint)
    const address = isEvmChain(requireChain(chain))
      ? walletsBody.wallets?.evm?.address
      : walletsBody.wallets?.solana?.address
    if (!address) {
      return errText(
        `percent sells need an embedded ${isEvmChain(requireChain(chain)) ? "EVM" : "Solana"} wallet, and this account has none`,
        { clientTradeId },
      )
    }
    const balRes = await doFetch(
      `${base(cfg)}/api/v1/tokens/${encodeURIComponent(args.mint)}/balance/${encodeURIComponent(address)}`,
      { method: "GET", headers: headers() },
    )
    const balText = await balRes.text()
    if (!balRes.ok) return relayRead(balText, { clientTradeId })
    const balBody = JSON.parse(balText) as { payload?: { balance: string } | null }
    const balance = balBody.payload?.balance
    if (!balance) {
      return errText(`the embedded wallet ${address} holds no ${args.mint}; nothing to sell`, { clientTradeId })
    }
    const amountRaw = percentOfBalance(balance, percent)
    return build({ amountRaw }, { percent, balanceRaw: balance, amountRaw })
  } catch (err) {
    return errText(err instanceof Error ? err.message : String(err), { clientTradeId })
  }
}

export interface LaunchAndSeedArgs {
  clientLaunchId?: string
  name: string
  symbol: string
  /** Required by the API. Optional here only where `imagePath` may stand in for it (image.ts). */
  imageUrl?: string
  /** Never forwarded: uploaded first, and the launch is made with the URL that comes back. */
  imagePath?: string
  /** Optional https URL to wide banner artwork. Not combined with `bannerPath`. */
  bannerUrl?: string
  /** Never forwarded: uploaded first (`kind=banner`), and the launch is made with the `bannerUrl` that comes back. */
  bannerPath?: string
  chain?: string
  quoteAsset?: string
  mode?: string
  stakerAllocationBps?: number
  /** Solana only; forwarded as given. See `launchTokenShape.poolFee`. */
  poolFee?: { tier: 25 | 50 | 100 } | { startBps: number; endBps: 25 | 50 | 100; minutes: number }
  poolOpen?: "legacy" | "curve_price"
  expPoolShape?: "floor" | "full_range"
  /** BE-2794 / BE-4350: launch rules in seconds and raw units; forwarded as given. See `launchTokenShape.launchRules`. */
  launchRules?: Record<string, unknown>
  /** BE-4350: Hood generation 2 options; forwarded as top-level keys on `chain: "hood"`. */
  snipeExempt?: string[]
  creatorFeeBps?: number | null
  teamAllocation?: Record<string, unknown>
  dexVersion?: string | null
  description?: string
  socials?: Record<string, string>
  visibility?: string
  devBuy?: string
  dryRun?: boolean
  /** Keep the launch and its seed out of the public activity stream; the API's echo is required. */
  hide?: unknown
  /**
   * Accepted only to be STRIPPED. This tool's seed input is `devBuy`, in decimal quote units;
   * forwarding a caller-supplied raw `buyAmount` would seed in units the tool never converted or
   * validated, and would silently win over `devBuy` on the API side.
   */
  buyAmount?: unknown
}

export async function executeLaunchAndSeed(
  args: LaunchAndSeedArgs,
  cfg: RequestConfig,
  doFetch: FetchLike,
  /** The operator's CANDLE_IMAGE_DIR, when this registration has one. Undefined offers no imagePath. */
  imageDir?: string,
  imageFs?: ImageFs,
  /** `headlessSeed`: the hosted server's (ToolSubsetOptions.headlessSeed), which keeps every seed on the headless route. */
  opts: { headlessSeed?: boolean } = {},
): Promise<ToolText> {
  const apiKey = requireApiKey(cfg)
  const clientLaunchId = args.clientLaunchId ?? randomUUID()
  const chainProblem = chainLaunchOptionsRefusal(args as unknown as Record<string, unknown>)
  if (chainProblem) return { text: imageRefusalBody(chainProblem, { clientLaunchId }), isError: true }
  const socialsProblem = socialsRefusal(args.socials)
  if (socialsProblem) return { text: imageRefusalBody(socialsProblem, { clientLaunchId }), isError: true }
  // buyAmount is destructured off and never forwarded: see LaunchAndSeedArgs.buyAmount.
  const { devBuy, dryRun, hide: hideArg, buyAmount: _rawBuyAmount, ...imageFields } = args
  const hide = isHideFlag(hideArg)

  let buyAmount: string | undefined
  if (devBuy !== undefined) {
    // Unlike a trade, the caller's quoteAsset here genuinely picks the NEW token's quote pair, so
    // the id lookup is the right resolution; only the default was wrong. The API defaults per
    // chain, sol on Solana and eth on Hood, so a Hood dev buy converts at 18 decimals.
    const q = quoteIdDecimals(args.quoteAsset, args.chain, { clientLaunchId })
    if ("err" in q) return q.err
    const converted = rawOrError(devBuy, q.decimals, { clientLaunchId })
    if ("err" in converted) return converted.err
    buyAmount = converted.raw
  }
  // BE-1849: on Solana a seed is the first buy of an atomic launch (launch plus first buy as one
  // Jito bundle), because a launch with a dev buy in its own transaction never fits Solana's
  // packet size (BE-1847). Hood keeps its follow-up dev buy on the headless route.
  const atomic = buyAmount !== undefined && (args.chain ?? "solana") === "solana" && !opts.headlessSeed
  if (atomic) {
    const refused = seedCeilingRefusal(args.quoteAsset ?? "sol", args.mode, buyAmount as string, clientLaunchId)
    if (refused) return refused
  }

  // After every refusal this tool can decide for itself, and before the launch: an upload is a
  // publication that cannot be taken back, so a bad devBuy must not cost one.
  const image = await resolveLaunchImage(imageFields, imageDir, cfg, doFetch, imageFs, { dryRun: dryRun === true })
  if ("refused" in image) return { text: imageRefusalBody(image.refused, { clientLaunchId }), isError: true }
  if ("uploadFailed" in image) {
    let api: unknown
    try {
      api = JSON.parse(image.uploadFailed)
    } catch {
      api = image.uploadFailed
    }
    return { text: JSON.stringify({ clientLaunchId, api }), isError: true }
  }
  // Once a file was uploaded, every result says where, the failures included: it is public either way.
  const uploaded = { ...uploadedFields(image), ...checkedFields(image) }

  const transportFailure = (thrown: unknown): ToolText => {
    const failed = transportError("clientLaunchId", clientLaunchId, thrown)
    return Object.keys(uploaded).length === 0
      ? failed
      : { ...failed, text: JSON.stringify({ ...JSON.parse(failed.text), ...uploaded }) }
  }
  if (atomic)
    return launchAndSeedAtomic(
      { ...image.args, ...hideField(hide), clientLaunchId },
      buyAmount as string,
      { clientLaunchId, uploaded, dryRun: dryRun === true, transportFailure, hide },
      cfg,
      doFetch,
    )

  // A hidden headless launch is gated on a dry run's echo first (design 5.6): an API that
  // predates hide would publish the launch before the live response could be checked. The dry
  // run publishes nothing, so a refusal here means nothing was launched.
  if (hide && !dryRun) {
    const probe = await postJson(
      `${base(cfg)}/api/v1/launch/headless/dry-run`,
      apiKey,
      {
        ...image.args,
        clientLaunchId,
        ...(buyAmount !== undefined ? { buyAmount } : {}),
        ...hideField(hide),
      },
      doFetch,
    )
    if ("thrown" in probe) return transportFailure(probe.thrown)
    if (!probe.ok) return { text: JSON.stringify({ clientLaunchId, ...uploaded, api: probe.body }), isError: true }
    if (!hideEchoed(probe.body))
      return {
        text: JSON.stringify({
          clientLaunchId,
          ...uploaded,
          error: hideUnsupportedByDryRunMessage("candle_launch_and_seed"),
          api: probe.body,
        }),
        isError: true,
      }
  }
  const path = dryRun ? "/api/v1/launch/headless/dry-run" : "/api/v1/launch/headless"
  const posted = await postJson(
    `${base(cfg)}${path}`,
    apiKey,
    {
      ...image.args,
      clientLaunchId,
      ...(buyAmount !== undefined ? { buyAmount } : {}),
      ...hideField(hide),
    },
    doFetch,
  )
  if ("thrown" in posted) return transportFailure(posted.thrown)
  if (!posted.ok) {
    return { text: JSON.stringify({ clientLaunchId, ...uploaded, api: posted.body }), isError: true }
  }
  if (hide && !hideEchoed(posted.body)) {
    return {
      text: JSON.stringify({
        clientLaunchId,
        ...uploaded,
        error: hideNotConfirmedMessage("candle_launch_and_seed"),
        api: posted.body,
      }),
      isError: true,
    }
  }
  if (dryRun) {
    return { text: JSON.stringify({ clientLaunchId, dryRun: true, ...uploaded, api: posted.body }) }
  }

  const launch = posted.body as { chain?: string; mint?: string }
  const { market, note } = await readLaunchedMarket(launch.chain ?? "solana", launch.mint, cfg, doFetch)
  return {
    text: JSON.stringify({ clientLaunchId, ...uploaded, launch, market, ...(note ? { note } : {}) }),
  }
}

/**
 * The fresh market after a confirmed launch. The read is best-effort context. The launch is REAL
 * and already confirmed; a transient failure here must never turn a successful launch into a tool
 * error the caller might retry into a duplicate.
 */
async function readLaunchedMarket(
  chain: string,
  mint: string | undefined,
  cfg: RequestConfig,
  doFetch: FetchLike,
): Promise<{ market: unknown; note?: string }> {
  const note = "launch confirmed; the follow-up market read failed, read it via candle_get_market"
  try {
    // No mint means there is no market to read. Interpolating it unchecked used to request
    // `/markets/<chain>/undefined` and rely on that 404ing into the note below; asking for the
    // mint we actually have, or not asking at all, says the same thing without the round trip.
    if (mint === undefined) throw new Error("the launch response carried no mint")
    const marketRes = await doFetch(
      `${base(cfg)}/api/v1/markets/${encodeURIComponent(chain)}/${encodeURIComponent(mint)}`,
      {
        method: "GET",
        headers: headers(),
      },
    )
    if (!marketRes.ok) return { market: null, note }
    return { market: (JSON.parse(await marketRes.text()) as { market?: unknown }).market ?? null }
  } catch {
    return { market: null, note }
  }
}

/**
 * The API's per-launch dev-buy ceilings on Solana, raw (DEV_BUY_MAX_* in the API's
 * headless-validation.ts), and the experimental presets' own creator-buy caps
 * (EXP_CURVE_DEV_BUY_MAX_RAW in @candle/shared): on an exp- preset the effective cap is
 * min(10% of G, the ordinary ceiling), as the server's `devBuyCeiling()` computes it. The server
 * holds the creator's own first-buy leg to the effective ceiling on the atomic route (BE-1849
 * review), env overrides included; this local refusal is the early, no-upload answer in the API's
 * words, not the authority -- a tighter server ceiling is refused by the dry run and the build,
 * and nothing is sent. Inlined: this package builds without @candle/shared. An `exp-custom`
 * curve's own cap is 10% of its G, which only the server can see; the server guard holds that leg.
 */
const SOLANA_SEED_CEILINGS: Record<string, { raw: bigint; unit: string; expRaw?: bigint }> = {
  sol: { raw: 500_000_000n, unit: "lamports", expRaw: 500_000_000n },
  usdc: { raw: 500_000_000n, unit: "USDC raw units" },
  cndl: { raw: 2_000_000_000_000n, unit: "CNDL raw units", expRaw: 33_000_000_000n },
}

/** A Solana seed over the effective dev-buy ceiling, refused in the API's words before any upload or request. */
function seedCeilingRefusal(
  quoteAsset: string,
  mode: string | undefined,
  buyAmount: string,
  clientLaunchId: string,
): ToolText | undefined {
  const quote = quoteAsset.toLowerCase()
  const ceiling = SOLANA_SEED_CEILINGS[quote]
  if (!ceiling) return undefined
  const expCap = ceiling.expRaw
  const preset = mode === "exp-a" || mode === "exp-b" || mode === "exp-c"
  const effective = preset && expCap !== undefined && expCap < ceiling.raw ? expCap : ceiling.raw
  if (BigInt(buyAmount) <= effective) return undefined
  if (preset && expCap !== undefined) {
    return {
      text: JSON.stringify({
        clientLaunchId,
        success: false,
        error: {
          code: "DEV_BUY_TOO_HIGH",
          message: `buyAmount exceeds this launch's dev-buy ceiling of ${effective} ${ceiling.unit}: at most ${ceiling.raw} ${ceiling.unit}, or 10% of the threshold when that is lower`,
          field: "devBuy",
          retryable: false,
        },
      }),
      isError: true,
    }
  }
  return {
    text: JSON.stringify({
      clientLaunchId,
      success: false,
      error: {
        code: "DEV_BUY_TOO_HIGH",
        message: `buyAmount exceeds the per-launch dev-buy ceiling of ${effective} ${ceiling.unit} for ${quote} on solana`,
        field: "devBuy",
        retryable: false,
      },
    }),
    isError: true,
  }
}

/** The embedded wallet pays for both legs of an atomic launch, and Candle signs both at /submit. */
const MAIN_PAYER = { type: "main" } as const

/**
 * BE-1849: a Solana launch and its seed as one atomic launch, on the route a TEE launch with a buy
 * takes. The embedded wallet is the creator and the only first buyer. A dry run goes to
 * `/launch/atomic/dry-run`, which writes nothing. A launch is `/launch/atomic/build`, then one
 * `/launch/atomic/submit` with no client legs: Candle signs both and relays them to Jito, so the
 * launch and the seed land together or not at all. Pro or Max only, and the key needs swap:write.
 */
async function launchAndSeedAtomic(
  launchBody: Record<string, unknown>,
  buyAmount: string,
  ctx: {
    clientLaunchId: string
    uploaded: Record<string, unknown>
    dryRun: boolean
    hide: boolean
    transportFailure: (thrown: unknown) => ToolText
  },
  cfg: RequestConfig,
  doFetch: FetchLike,
): Promise<ToolText> {
  const apiKey = requireApiKey(cfg)
  const { clientLaunchId, uploaded } = ctx
  const failed = (api: unknown, extra: Record<string, unknown> = {}): ToolText => ({
    text: JSON.stringify({ clientLaunchId, ...uploaded, ...extra, api }),
    isError: true,
  })
  const body = { ...launchBody, payer: MAIN_PAYER, firstBuys: [{ payer: MAIN_PAYER, amountRaw: buyAmount }] }
  const built = await postJson(
    `${base(cfg)}/api/v1/launch/atomic/${ctx.dryRun ? "dry-run" : "build"}`,
    apiKey,
    body,
    doFetch,
  )
  if ("thrown" in built) return ctx.transportFailure(built.thrown)
  if (!built.ok) return failed(built.body)
  // Before anything is submitted: a build without the echo is never signed, so nothing goes public.
  if (ctx.hide && !hideEchoed(built.body))
    return failed(built.body, { error: hideNotConfirmedMessage("candle_launch_and_seed") })
  if (ctx.dryRun) return { text: JSON.stringify({ clientLaunchId, dryRun: true, ...uploaded, api: built.body }) }

  const bundle = built.body as { bundleId?: unknown; legs?: Array<{ signer?: unknown }> }
  // Every leg is the embedded wallet's, so Candle signs every one. A bundle that hands this tool a
  // leg to sign is not this launch: nothing is sent, and the build expires unsent.
  if (
    typeof bundle.bundleId !== "string" ||
    !Array.isArray(bundle.legs) ||
    bundle.legs.length !== 2 ||
    bundle.legs.some((leg) => leg?.signer !== "server")
  )
    return failed(built.body, {
      success: false,
      error: {
        code: "MCP_INVALID_RESPONSE",
        message:
          "Candle did not build this launch and its seed as two legs it signs from the embedded wallet; nothing was sent. Retry with the same clientLaunchId to build it again.",
      },
    })
  const bundleId = bundle.bundleId
  const submitted = await postJson(
    `${base(cfg)}/api/v1/launch/atomic/submit`,
    apiKey,
    { bundleId, signedTxsBase64: [] },
    doFetch,
  )
  if ("thrown" in submitted) return ctx.transportFailure(submitted.thrown)
  const outcome = submitted.body as { status?: string; mint?: string }
  if (!submitted.ok || outcome.status !== "landed") {
    const next =
      outcome.status === "failed"
        ? "Neither the launch nor the seed is on chain. Retry with the same clientLaunchId: Candle starts a clean attempt under it."
        : outcome.status === "timeout"
          ? "The bundle is unresolved and may still land. Call candle_get_operation with this clientLaunchId and kind launch; never relaunch under a new id, which would be a second token."
          : undefined
    return failed(submitted.body, { bundleId, ...(next ? { next } : {}) })
  }
  const { market, note } = await readLaunchedMarket("solana", outcome.mint, cfg, doFetch)
  return {
    text: JSON.stringify({
      clientLaunchId,
      bundleId,
      ...uploaded,
      launch: submitted.body,
      market,
      ...(note ? { note } : {}),
    }),
  }
}

// ---------------------------------------------------------------------------------------------
// candle_sweep (agent transfers spec, slice 3)
// ---------------------------------------------------------------------------------------------

/** Sweep order is deliberate: tokens FIRST, the chain's native asset LAST. The native asset
 * pays every transfer's fee (and any destination-ATA rent on Solana), so sweeping it first
 * would strand the tokens behind an empty fee wallet. */
const SWEEP_BASE_ASSETS: Record<"solana" | "hood", string[]> = {
  solana: ["USDC", "CNDL", "SOL"],
  hood: ["USDG", "ETH"],
}

export interface SweepArgs {
  chain: "solana" | "hood"
  to: string
  mints?: string[]
}

interface SweepResult {
  asset: string
  status: "transferred" | "empty" | "error"
  amountRaw?: string
  signature?: string
  error?: unknown
}

/**
 * One transfer per asset with amountRaw "max", the transfer rail's sweep primitive: the chain's
 * base assets (plus any explicitly named mints), tokens before the native asset. An asset with
 * nothing spendable (TRANSFER_AMOUNT_UNAVAILABLE) reports "empty", not an error, and a failed
 * asset never stops the rest -- the launch-and-seed partial-failure discipline. isError is set
 * only when NOTHING transferred and at least one asset genuinely failed.
 */
export async function executeSweep(args: SweepArgs, cfg: RequestConfig, doFetch: FetchLike): Promise<ToolText> {
  const apiKey = cfg.apiKey
  if (!apiKey) {
    throw new Error("CANDLE_AGENT_API_KEY is required for this tool. Set it in the environment or MCP client config.")
  }
  const base = cfg.apiUrl.replace(/\/$/, "")
  const baseAssets = SWEEP_BASE_ASSETS[args.chain]
  const targets: { field: "asset" | "mint"; value: string }[] = [
    // Extra mints sweep before the native asset too, for the same fee reason.
    ...baseAssets.slice(0, -1).map((value) => ({ field: "asset" as const, value })),
    ...(args.mints ?? []).map((value) => ({ field: "mint" as const, value })),
    { field: "asset" as const, value: baseAssets[baseAssets.length - 1] as string },
  ]

  const results: SweepResult[] = []
  for (const target of targets) {
    let body: unknown
    let ok = false
    try {
      const res = await doFetch(`${base}/api/v1/agent/transfer`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": apiKey },
        body: JSON.stringify({
          chain: args.chain,
          [target.field]: target.value,
          amountRaw: "max",
          to: args.to,
        }),
      })
      ok = res.ok
      // FetchLike exposes text(), not json() -- parse defensively like relayRead does.
      const text = await res.text()
      try {
        body = JSON.parse(text)
      } catch {
        body = text
      }
    } catch (err) {
      results.push({ asset: target.value, status: "error", error: String(err) })
      continue
    }
    if (ok) {
      const payload = body as { amountRaw?: string; signature?: string }
      results.push({
        asset: target.value,
        status: "transferred",
        amountRaw: payload.amountRaw,
        signature: payload.signature,
      })
      continue
    }
    const code = ((body as { error?: { code?: string } } | null)?.error?.code ?? "") as string
    if (code === "TRANSFER_AMOUNT_UNAVAILABLE") {
      results.push({ asset: target.value, status: "empty" })
    } else {
      results.push({ asset: target.value, status: "error", error: body })
    }
  }

  const transferred = results.filter((r) => r.status === "transferred").length
  const failed = results.filter((r) => r.status === "error").length
  return {
    text: JSON.stringify({ chain: args.chain, to: args.to, transferred, failed, results }),
    ...(transferred === 0 && failed > 0 ? { isError: true } : {}),
  }
}

/**
 * candle_resolve_token: a contract address in, the token's market out.
 *
 * A caller can name the network. A bare EVM address uses the registry's documented Hood
 * default. Address format identifies the signing family, not which EVM network owns an asset.
 *
 * The market body is relayed as-is, 404 included: "Candle has no market for this mint" is a real
 * answer an agent must be able to act on, and turning it into a guess about the token would be
 * worse than returning nothing.
 */
export interface ResolveTokenArgs {
  mint: string
  chain?: string
}

export async function resolveToken(args: ResolveTokenArgs, cfg: RequestConfig, doFetch: FetchLike): Promise<ToolText> {
  let chain: string
  try {
    chain = chainForMint(args.mint, args.chain)
  } catch (error) {
    return errText(error instanceof Error ? error.message : String(error), { mint: args.mint })
  }
  const read = await readMarket(args.mint, cfg, doFetch, { mint: args.mint, chain }, chain)
  if ("err" in read) return read.err
  return { text: JSON.stringify({ success: true, chain, mint: args.mint, market: read.market }, null, 2) }
}

/** One `/wallets/trading` row, as execution status reports it. */
interface TeePayer {
  id: string
  address: string
  chain: string
  label?: string
  active: boolean
  allowLaunch: boolean
  /**
   * Active, the key not paused, and the key holding a spend scope (swap:write, transfer:write or
   * launch:write — the same set /wallets/self/balances gates on, apps/api lib/self-balances.ts).
   * /wallets/trading admits any scope, so the row alone proves nothing about spending: a
   * read-only key sees its wallets with spendable false. Absent scopes are read as none.
   */
  spendable: boolean
}

/** The scopes /wallets/self/balances treats as authorization to spend (SPEND_SCOPES). */
const TEE_SPEND_SCOPES = ["swap:write", "transfer:write", "launch:write"] as const

function teePayers(
  body: unknown,
): { paused: boolean; scopes: string[]; wallets: TeePayer[]; complete: boolean } | undefined {
  const page = body as {
    paused?: unknown
    scopes?: unknown
    page?: unknown
    isDone?: unknown
  }
  if (!Array.isArray(page?.page)) return undefined
  const paused = page.paused === true
  // Absent or malformed scopes are read as none: the conservative answer for a key whose
  // authorization the response did not establish is "cannot spend", never "can".
  const scopes = Array.isArray(page.scopes) ? page.scopes.filter((s): s is string => typeof s === "string") : []
  const spendAuthorized = TEE_SPEND_SCOPES.some((scope) => scopes.includes(scope))
  const wallets = (page.page as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id),
    address: String(row.address),
    chain: String(row.chain),
    ...(typeof row.label === "string" ? { label: row.label } : {}),
    active: row.active === true,
    allowLaunch: row.allowLaunch === true,
    spendable: row.active === true && !paused && spendAuthorized,
  }))
  return { paused, scopes, wallets, complete: page.isDone === true }
}

export interface ExecutionStatusOptions {
  teeWallets?: boolean
  /** Only this network's wallets, balances and blockers in `readiness`. */
  chain?: unknown
  /** The hosted connection's level; absent on a local key. */
  access?: "read" | "trade"
  /** Every tool this server registered for the caller. */
  offered?: readonly string[]
  now?: () => number
}

const ACTION_TOOLS: ReadonlyArray<[string, string]> = [
  ["account", "candle_get_wallets"],
  ["quote", "candle_quote"],
  ["trade", "candle_trade"],
  ["swap", "candle_swap"],
  ["launch", "candle_launch_token"],
  ["orders", "candle_place_limit_order"],
  ["lp", "candle_lp_add"],
  ["perps", "candle_perps_open"],
  ["staking", "candle_stake"],
  ["fees", "candle_claim_fees"],
  ["transfer", "candle_transfer"],
]

export const RESEARCH_TOOLS = [
  "candle_get_feed",
  "candle_resolve_token",
  "candle_get_market",
  "candle_get_price_history",
  "candle_token_events",
  "candle_token_card",
  "candle_token_forensics",
  "candle_signals",
  "candle_signal_catalog",
  "candle_preflight",
  "candle_signal_records",
  "candle_signal_record",
  "candle_signal_scorecard",
  "candle_recent_swaps",
  "candle_live_flow",
]

/** The actions the key's caps gate on the API (trade, launch, LP, perps and transfer routes). A swap is never capped. */
const CAPPED_ACTIONS = ["trade", "launch", "lp", "perps", "transfer"]

function limitFacts(limits: unknown, risk: unknown, actions: readonly string[]): unknown[] {
  const covers = CAPPED_ACTIONS.filter((action) => actions.includes(action))
  const body = (limits ?? {}) as {
    keyLimits?: Array<{ asset?: unknown; maxPerTxRaw?: unknown }> | null
    txLimit?: { usdMicros?: unknown; reset?: unknown } | null
    txLimitUse?: unknown
  }
  const out: unknown[] = []
  for (const cap of body.keyLimits ?? []) {
    out.push({ kind: "per_trade_cap", asset: cap.asset, maxRaw: cap.maxPerTxRaw, covers })
  }
  if (body.txLimit) {
    out.push({
      kind: "spend_limit",
      usdMicros: body.txLimit.usdMicros,
      reset: body.txLimit.reset,
      use: body.txLimitUse ?? null,
      covers,
      exempt: ["token sells"],
    })
  }
  const lossLimits = (risk as { lossLimits?: unknown } | undefined)?.lossLimits
  if (lossLimits)
    out.push({ kind: "loss_limits", limits: lossLimits, covers: actions.includes("trade") ? ["trade"] : [] })
  return out
}

/**
 * candle_execution_status: one call answering "can this key execute right now, and if not, what is
 * missing".
 *
 * Five reads that an agent would otherwise have to know to make separately and in the right
 * order: the embedded wallets it executes with, the TEE wallets bound to the calling key (BE-2650,
 * R33: before them an agent saw no TEE payer at all), the tier that decides what it may trade, the
 * calling key's own spend limits, and its own loss limits and stop state (BE-2692: the key's
 * `/keys/self/risk`, any scope, so a swap-only key can read why it was stopped). The hosted server
 * passes `teeWallets: false`: it exposes no TEE wallet and its route list does not admit the read.
 *
 * Each read is reported as it came back. A failing read is NOT flattened into "not ready": a 500
 * on the tier endpoint and a key that genuinely lacks a tier are different situations, and an
 * agent told "not ready" for the first one would go and re-run setup that was never broken. The
 * `ready` flag is therefore only ever false because a read SUCCEEDED and said so: today, the risk
 * read saying the profile is stopped.
 *
 * `readiness` (hosted first-trade spec P0.3) adds, without changing any field above it: the
 * connection's access, actions and limits, each embedded wallet's spendable assets read from the
 * chain now, the research this connection offers, and the blockers per action and network.
 */
/** Who clears a stop, in the words the API's own RISK_LIMIT_REACHED hint uses. */
const STOP_CLEARED_BY =
  "An account owner reviews the profile and resumes it from the agent console; an API key cannot resume it."

export async function executionStatus(
  cfg: RequestConfig,
  doFetch: FetchLike,
  options: ExecutionStatusOptions = {},
): Promise<ToolText> {
  const readTee = options.teeWallets !== false
  const now = options.now ?? Date.now
  const apiKey = requireApiKey(cfg)
  if (options.chain !== undefined && !(FUNDING_CHAINS as readonly unknown[]).includes(options.chain)) {
    return errText('chain must be "solana" or "hood"')
  }
  const chains = options.chain === undefined ? FUNDING_CHAINS : [options.chain as FundingChain]
  const get = async (path: string) => {
    const res = await doFetch(`${base(cfg)}${path}`, { method: "GET", headers: headers(apiKey) })
    noteVersionHeaders(res)
    const text = await res.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      body = text
    }
    return { ok: res.ok, status: res.status, body }
  }

  const [wallets, trading, tier, limits, risk] = await Promise.all([
    get("/api/v1/agent/wallets/embedded"),
    readTee ? get("/api/v1/agent/wallets/trading") : Promise.resolve(undefined),
    get("/api/v1/agent/tier"),
    get("/api/v1/agent/keys/self/limits"),
    get("/api/v1/agent/keys/self/risk"),
  ])

  const tee = trading?.ok ? teePayers(trading.body) : undefined
  const unreadable = [
    ["wallets", wallets],
    // A 200 that is not a wallet page is as unknown as a failed read.
    ...(trading ? [["tee", tee ? trading : { ok: false }]] : []),
    ["tier", tier],
    ["limits", limits],
    ["risk", risk],
  ].filter(([, r]) => !(r as { ok: boolean }).ok)

  const tierBody = tier.ok
    ? (tier.body as { maxExpired?: boolean; maxExpiredNotice?: string; feeBps?: number; tier?: unknown })
    : undefined
  // A stopped profile answers RISK_LIMIT_REACHED to every build until an account owner resumes it,
  // so it is the one read that can say "not ready" outright. Only `stopped: true` decides it; any
  // other body leaves `ready` to the reads.
  const riskBody = risk.ok ? (risk.body as { stopped?: unknown; tripped?: unknown }) : undefined
  const stopped = riskBody?.stopped === true

  const embedded = wallets.ok ? (wallets.body as EmbeddedWallets) : undefined
  const walletReadiness = embedded ? await readWallets(cfg, doFetch, embedded, chains, now) : []
  const offered = options.offered ?? []
  const actions = [
    ...(offered.some((name) => RESEARCH_TOOLS.includes(name)) ? ["research"] : []),
    ...ACTION_TOOLS.filter(([, tool]) => offered.includes(tool)).map(([action]) => action),
  ]
  const trades = options.access
    ? options.access === "trade"
    : tee
      ? tee.scopes.includes("swap:write")
      : offered.includes("candle_trade")

  return {
    text: JSON.stringify(
      {
        success: true,
        // Undefined rather than false when a read failed: the honest answer is "not known", and a
        // false here would read as "authorized: no" to a model that cannot see the reads.
        ready: stopped ? false : unreadable.length === 0 ? true : undefined,
        // At the top for the reason `notice` is: it changes what to do next. Waiting and retrying
        // will not clear it; the agent should stop trading on this key and say why.
        stopped: stopped ? { tripped: riskBody?.tripped ?? null, clearedBy: STOP_CLEARED_BY } : undefined,
        // Surfaced at the TOP of the context, not buried in tier.body, because it changes what a
        // trading agent should do next: an account whose Max lapsed pays a per-trade platform fee
        // it may be assuming is zero. The sentence is the server's own copy, so the agent relays
        // the same words the CLI and the refusal messages use.
        notice: tierBody?.maxExpired ? tierBody.maxExpiredNotice : undefined,
        // Structured so an agent can act (relay it, or run the command); null-when-current is
        // omitted entirely rather than sent as noise.
        updateAvailable: updateAvailable() ?? undefined,
        unreadable: unreadable.length > 0 ? unreadable.map(([name]) => name) : undefined,
        wallets: wallets.body,
        // The first page of TEE wallets bound to this key, each with its chain and whether it can pay
        // now. teeComplete false means more pages: candle_get_trading_wallets lists them all. A failed
        // read leaves both out and names "tee" in unreadable; it is never an empty list.
        tee: tee?.wallets,
        // The key's own scopes, so an agent told "not spendable" can see why (a read-only key)
        // without a second call; /wallets/trading returns them with every page.
        teeScopes: tee ? tee.scopes : undefined,
        teePaused: tee ? tee.paused : undefined,
        teeComplete: tee ? tee.complete : undefined,
        teeError: trading && !tee ? trading.body : undefined,
        tier: tier.body,
        limits: limits.body,
        risk: risk.body,
        readiness: {
          connection: {
            access: options.access ?? "key",
            actions,
            limits: limits.ok && risk.ok ? limitFacts(limits.body, risk.body, actions) : null,
            stopped: risk.ok ? stopped : null,
          },
          wallets: walletReadiness,
          data: {
            actions: RESEARCH_TOOLS.filter((name) => offered.includes(name)),
            plan: typeof tierBody?.tier === "string" ? tierBody.tier : null,
            quota: null,
          },
          blockers: blockersFor({
            cfg,
            trades,
            walletsRead: wallets.ok,
            embeddedDenied: embedded?.embeddedWalletPermission === "denied",
            wallets: walletReadiness,
            stopped: risk.ok ? stopped : null,
            stopNext: STOP_CLEARED_BY,
          }),
          asOf: now(),
        },
      },
      null,
      2,
    ),
    ...(unreadable.length > 0 ? { isError: true } : {}),
  }
}
