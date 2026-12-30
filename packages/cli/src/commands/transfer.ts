/**
 * `candle transfer`: move one asset out of a linked wallet this machine can sign for, over the
 * transfer rail's linked-origin shape; or, from the embedded wallet (2026-11-13), through POST
 * /agent/transfer, where Candle signs (`embeddedTransfer` below). The linked-origin shape follows
 * (Read:Write:Transfer spec, 2026-09-24, D6 / R19):
 *
 *   POST /agent/transfer/build  ->  POST /agent/wallets/:id/sign (relay)  ->  POST /agent/transfer/submit
 *
 * The payer is resolved exactly as `candle swap` resolves it (`tradingPayer`): a TEE wallet bound
 * to this profile's key, named by id, address or label, whose relay authorization key this
 * machine holds. Candle builds the transaction, this machine approves the relay request with that
 * key, Privy signs, and Candle broadcasts. No vault or TEE private key is ever opened here.
 * Before it approves, this machine decodes the transaction and simulates it over its own RPC
 * (SEC-003, `solana-verify.ts`): the wallet pays the fee and sends exactly the confirmed amount of
 * the confirmed asset to the destination it resolved, and to no one else.
 *
 * Where the funds may go is Candle's decision, not this command's: from a TEE wallet, only that
 * wallet's own pinned vault, another of the account's wallets the owner linked while signed in
 * or marked trusted, or (BE-2601) an address on the account's withdrawal allowlist (the bound key must hold `transfer:bound`). `--to` names an
 * allowlisted address by its label, id or address. The confirmation names the destination and
 * which of those it is, so the operator reads what they are approving.
 *
 * `--json` is unchanged. A cancelled confirm is `{ success, status: "cancelled", walletId,
 * destination }` (Hood adds `chain`). A submitted transfer is the server receipt plus `transferId`,
 * `walletId`, `wallet` and `destination`. A cancel never carried a transfer id. The local preview
 * (Built, Checked locally) is stderr only. The embedded-wallet rail is POST /agent/transfer (see `embeddedTransfer`).
 *
 * D3 (2026-12-07): with no key on this profile that may move funds, the owner's own sign-in moves the
 * embedded wallet through POST /agent/transfer/owner, and the owner approves that exact transfer in the
 * browser (`payerOrOwner`). Only the embedded wallet: a TEE wallet or a vault key moves on the vault's rail.
 *
 * Phase 4b-2 (spec `2026-09-24-ember-phase-4b-hood-tee-wallets-design.md`, D9): from a Hood TEE
 * wallet, `--asset ETH|USDG` or `--token <0x...>`. The same destinations apply, with EVM addresses
 * compared case-blind. The one leg runs through the D4 leg loop: Candle sets its nonce and fees,
 * this machine checks the leg moves exactly what was confirmed to exactly that destination, the
 * relay signs it with `eth_signTransaction`, and Candle broadcasts it and reads its receipt.
 */
import { randomUUID } from "node:crypto"
import { parseArgs } from "../args"
import { type ApiResult, apiRequest } from "../client"
import { type CommandContext, resolveDeviceToken } from "../deps"
import { checkEvmAddress, decodeErc20Transfer, formatUnits, hexToBytes, sameEvmAddress } from "../evm-lite"
import { fields, heading, notice, terminalStyle } from "../presentation"
import { apiKeyPrefix } from "../profiles"
import { writeUsageFailure } from "../render"
import { solanaSpendProblem } from "../solana-verify"
import {
  BASES,
  chainMismatch,
  decimalAmount,
  HOOD_BASES,
  type Json,
  namesEmbeddedWallet,
  rawAmount,
  relaySign,
  request,
  runSequencedLegs,
  type SequencedLeg,
  type SwapPayer,
  safeText,
  sequencedSchema,
  type TradeChain,
  TradingError,
  type TradingWallet,
  tradingKey,
  tradingPayer,
  walletNameChain,
} from "../trading"
import {
  decimalsFor,
  hoodDecimals,
  lazyEvmRpc,
  lazySolanaClient,
  printCancelledResult,
  printTradingResult,
  tradingFailure,
  tradingRead,
} from "./swap"

const USAGE =
  "Usage: candle transfer --to <address|wallet name|allowlist label|vault> --asset <SOL|USDC|CNDL|ETH|USDG>|--mint <mint>|--token <0x...> --amount <decimal|max> [--wallet <tee>|embedded] [--client-id <id>] [--rpc-url <url>] [--yes] [--json]\n       candle transfer status <transfer id|client id> [--json]"

/** What `--client-id` may be: the API's own pattern for `clientTransferId` (1 to 128 of A-Za-z0-9._:-). */
const CLIENT_ID = /^[A-Za-z0-9._:-]{1,128}$/

/** The base assets a linked-origin transfer may name by key; anything else is a `--mint` (Solana) or `--token` (Hood). */
const TRANSFER_ASSETS = [...Object.keys(BASES), ...Object.keys(HOOD_BASES)]

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/

/** The linked-wallet rows `GET /wallets` returns, the fields `--to <wallet name>` resolves by. */
interface LinkedWalletRow {
  _id: string
  address: string
  chain: string
  label?: string
  revokedAt?: number
}

/** The rows `GET /withdrawal-addresses` returns, the fields `--to <allowlist label>` resolves by. */
interface WithdrawalAddressRow {
  id: string
  chain: string
  address: string
  label?: string
  revokedAt?: number
}

/** Where the funds go, as this command resolved it. Candle classifies it again at build. */
export type TransferDestination =
  | { kind: "vault"; address: string }
  | { kind: "linked"; address: string; id: string; label?: string }
  | { kind: "approved"; address: string; id: string; label?: string }
  | { kind: "address"; address: string }

/** Every page of the account's linked wallets, the same walk `candle wallets` makes. */
async function readLinkedWallets(ctx: CommandContext, key: string): Promise<LinkedWalletRow[]> {
  const rows: LinkedWalletRow[] = []
  let cursor: string | null = null
  const seen = new Set<string>()
  for (let page = 0; page < 25; page++) {
    const query = cursor === null ? "?limit=100" : `?limit=100&cursor=${encodeURIComponent(cursor)}`
    const body = await request(ctx, key, `/api/v1/agent/wallets${query}`)
    if (!Array.isArray(body.page)) throw new TradingError("INVALID_RESPONSE", "Wallet discovery did not return a page.")
    rows.push(...(body.page as LinkedWalletRow[]))
    if (body.isDone !== false || typeof body.continueCursor !== "string" || seen.has(body.continueCursor)) return rows
    seen.add(body.continueCursor)
    cursor = body.continueCursor
  }
  return rows
}

/** The account's withdrawal allowlist (BE-2601). Any key may read it; revoked rows are not listed. */
async function readWithdrawalAddresses(ctx: CommandContext, key: string): Promise<WithdrawalAddressRow[]> {
  const body = await request(ctx, key, "/api/v1/agent/withdrawal-addresses")
  if (!Array.isArray(body.addresses))
    throw new TradingError("INVALID_RESPONSE", "The withdrawal allowlist read did not return a list.")
  return body.addresses as WithdrawalAddressRow[]
}

/**
 * `--to`, resolved in this order: the literal word `vault` is the source wallet's own pinned
 * `vaultDestination` (read from its lifecycle); a value naming one of the account's active linked
 * wallets on the source's chain by label, id or address is that wallet; then (BE-2601) one naming
 * an active row of the account's withdrawal allowlist on that chain by label, id or address is that
 * approved address; an address on that chain that names none is sent as an address for Candle to
 * classify; anything else is refused here, before any build. Linked wallets come first, as Candle
 * classifies them first. On Hood (Phase 4b-2) addresses compare case-blind and go out checksummed.
 */
export async function resolveDestination(
  ctx: CommandContext,
  key: string,
  source: { id: string; address: string },
  to: string,
  chain: TradeChain = "solana",
): Promise<TransferDestination> {
  const hood = chain === "hood"
  const same = (a: string, b: string) => (hood ? sameEvmAddress(a, b) : a === b)
  if (to === "vault") {
    const lifecycle = await request(ctx, key, `/api/v1/agent/wallets/${encodeURIComponent(source.id)}/lifecycle`)
    const vault = lifecycle.vaultDestination
    if (typeof vault !== "string" || vault.length === 0)
      throw new TradingError(
        "VAULT_NOT_PINNED",
        "This wallet has no pinned vault recorded on Candle, so --to vault names nothing. Pass the address instead.",
      )
    if (!hood) return { kind: "vault", address: vault }
    const checked = checkEvmAddress(vault)
    if (!checked.ok)
      throw new TradingError(
        "INVALID_RESPONSE",
        "Candle recorded a vault for this Hood wallet that is not an EVM address; nothing was built.",
      )
    return { kind: "vault", address: checked.address }
  }
  const rowChain = hood ? "evm" : "solana"
  const rows = (await readLinkedWallets(ctx, key)).filter(
    (row) => row.chain === rowChain && row.revokedAt === undefined && !same(row.address, source.address),
  )
  const matches = rows.filter((row) => row.label === to || row._id === to || same(row.address, to))
  if (matches.length > 1)
    throw new TradingError(
      "DESTINATION_AMBIGUOUS",
      `"${to}" names ${matches.length} linked wallets: ${matches.map((row) => `${row.label ?? ""} (${row._id}, ${row.address})`.trim()).join("; ")}. Name one by id or address.`,
    )
  const match = matches[0]
  if (match)
    return { kind: "linked", address: match.address, id: match._id, ...(match.label ? { label: match.label } : {}) }
  if (same(to, source.address))
    throw new TradingError(
      "DESTINATION_IS_SOURCE",
      "--to names the wallet the funds would leave. Name a different destination.",
    )
  const allowlist = (await readWithdrawalAddresses(ctx, key)).filter(
    (row) => row.chain === chain && row.revokedAt === undefined && !same(row.address, source.address),
  )
  const approved = allowlist.filter((row) => row.label === to || row.id === to || same(row.address, to))
  if (approved.length > 1)
    throw new TradingError(
      "DESTINATION_AMBIGUOUS",
      `"${to}" names ${approved.length} approved withdrawal addresses: ${approved.map((row) => `${row.label ?? ""} (${row.id}, ${row.address})`.trim()).join("; ")}. Name one by id or address.`,
    )
  const listed = approved[0]
  if (listed) {
    const address = hood ? checkEvmAddress(listed.address) : undefined
    if (address !== undefined && !address.ok)
      throw new TradingError(
        "INVALID_RESPONSE",
        "Candle listed an approved Hood withdrawal address that is not an EVM address; nothing was built.",
      )
    return {
      kind: "approved",
      address: address?.ok ? address.address : listed.address,
      id: listed.id,
      ...(listed.label ? { label: listed.label } : {}),
    }
  }
  if (!hood && BASE58_ADDRESS.test(to)) return { kind: "address", address: to }
  const evm = hood ? checkEvmAddress(to) : undefined
  if (evm?.ok) return { kind: "address", address: evm.address }
  const name = hood ? "Hood" : "Solana"
  const known = [
    ...(rows.length > 0
      ? [`Linked wallets: ${rows.map((row) => `${row.label ?? ""} (${row._id}, ${row.address})`.trim()).join("; ")}.`]
      : []),
    ...(allowlist.length > 0
      ? [
          `Approved withdrawal addresses: ${allowlist.map((row) => `${row.label ?? ""} (${row.id}, ${row.address})`.trim()).join("; ")}.`,
        ]
      : []),
  ]
  throw new TradingError(
    "DESTINATION_UNKNOWN",
    known.length === 0
      ? `"${to}" is not vault, a ${name} address, a linked wallet or an approved withdrawal address on this account (it has no other active ${name} linked wallets or approved addresses).`
      : `"${to}" is not vault, a ${name} address, a linked wallet or an approved withdrawal address on this account. ${known.join(" ")}`,
  )
}

/** One line naming the destination and which kind it is, for the confirmation and the receipt. */
export function describeDestination(destination: TransferDestination): string {
  switch (destination.kind) {
    case "vault":
      return `this wallet's pinned vault ${destination.address}`
    case "linked":
      return `linked wallet ${destination.label ? `${destination.label} ` : ""}(${destination.id}, ${destination.address})`
    case "approved":
      return `approved withdrawal address ${destination.label ? `${destination.label} ` : ""}(${destination.id}, ${destination.address})`
    case "address":
      return `address ${destination.address} (not one of this account's linked wallets or approved withdrawal addresses; Candle decides whether it is allowed)`
  }
}

/** The confirmation's second line: what Candle will allow for this kind of destination. */
function destinationNote(destination: TransferDestination, hood: boolean): string {
  switch (destination.kind) {
    case "vault":
      return "Destination: this wallet's own vault, pinned when it was imported."
    case "linked":
      return `Destination: a linked wallet on this account. Candle allows it only if you linked it while signed in or marked it trusted,${hood ? " only for ETH or USDG," : ""} and the amount counts against this key's spend caps.`
    case "approved":
      return `Destination: an address on this account's withdrawal allowlist, approved while signed in. Candle allows it from a TEE wallet only where TEE withdrawals are switched on,${hood ? " only for ETH or USDG," : " for base assets only,"} and the amount counts against this key's spend caps.`
    case "address":
      return "Destination: an address Candle will classify at build; from a TEE wallet only its vault, a trusted linked wallet or an approved withdrawal address is allowed."
  }
}

/** The preview's To row, from the build's own classification. */
function builtDestination(built: Json): ReadonlyArray<readonly [string, string]> {
  if (built.destinationClass === "approved") return [["To", "an approved withdrawal address"]]
  if (typeof built.destinationKind === "string")
    return [["To", built.destinationKind === "vault" ? "the vault" : "a linked wallet"]]
  return []
}

/**
 * The local preview after a build, on stderr (where these lines go today). Addresses stay full:
 * they are what the operator is about to approve. `--json` does not print this.
 */
function writePreview(
  ctx: CommandContext,
  title: string,
  rows: ReadonlyArray<readonly [string, string]>,
  note?: string,
): void {
  const style = terminalStyle(ctx.deps, "stderr")
  ctx.deps.stderr.write(`${heading(title, style)}\n\n${fields(rows, style).join("\n")}\n`)
  if (note) notice(ctx.deps, "stderr", "note", note)
}

/**
 * The embedded wallet (2026-11-13, Andrew: an agent on the embedded wallet has the features it has on
 * a TEE wallet). Candle signs for the embedded wallet, so this machine signs nothing: one POST /transfer,
 * the rail MCP `candle_transfer` uses, with its rules (`transfer:write`; one of the account's own wallets
 * or an owner-approved withdrawal address; caps on withdrawals). --to is a plain address here: the names
 * this command resolves for a TEE wallet (linked labels, `vault`) are that wallet's. The server keeps the
 * client id in the transfer ledger the TEE rail uses (BE-3398): a repeat of a sent transfer replays its
 * answer, an id that may have landed is refused, and `candle transfer status <id>` reads it.
 */
async function embeddedTransfer(
  ctx: CommandContext,
  credential: EmbeddedCredential,
  t: {
    chain: TradeChain
    asset: string | undefined
    token: string | undefined
    to: string
    isMax: boolean
    amount: string
    clientId: string | undefined
    yes: boolean
    decimals: () => Promise<number>
  },
): Promise<number> {
  // chain-lint-allowed: the embedded rail checks the address shape for the two rails this command serves; not chain routing
  const plain = t.chain === "hood" ? checkEvmAddress(t.to).ok : BASE58_ADDRESS.test(t.to)
  if (!plain)
    throw new TradingError(
      "VALIDATION_FAILED",
      // chain-lint-allowed: names the address shape of the rail the error is about, not a chain route
      `From the embedded wallet, --to must be a ${t.chain === "hood" ? "0x" : "Solana"} address: one of the account's own wallets or an owner-approved withdrawal address. Nothing was sent.`,
    )
  const amountRaw = t.isMax ? "max" : rawAmount(t.amount, await t.decimals())
  const label = t.asset ?? (t.token as string)
  const amountText = t.isMax ? `the full spendable balance of ${label}` : `${t.amount} ${label}`
  // The id is fixed and shown before the POST, so a caller who loses the answer can still read the transfer back.
  const clientTransferId = t.clientId ?? `transfer-${randomUUID()}`
  if (credential.via === "owner") {
    // The browser approval is the confirm: there is no second prompt here, and --yes skips nothing.
    writeTransferLines(ctx, [
      `Transfer ${amountText} from your embedded wallet (${t.chain}) to ${t.to}`,
      `Client id: ${clientTransferId} (if the answer is lost, run this command again with --client-id ${clientTransferId}: Candle answers with that transfer and never sends it twice)`,
      "This profile has no Withdraw key, so Candle asks you to approve this exact transfer in the browser. Nothing moves until you do.",
    ])
  } else {
    const confirmed = await confirmTransfer(
      ctx,
      [
        `Transfer ${amountText} from the embedded wallet (${t.chain}) to ${t.to}`,
        `Client id: ${clientTransferId} (if the answer is lost, read it with candle transfer status ${clientTransferId}; do not send again under a new id)`,
      ],
      t.yes,
    )
    if (!confirmed)
      return printCancelledResult(ctx, { success: true, status: "cancelled", wallet: "embedded", to: t.to })
  }
  const body: Record<string, string> = { chain: t.chain }
  if (t.asset !== undefined) body.asset = t.asset
  else body.mint = t.token as string
  body.amountRaw = amountRaw
  body.to = t.to
  body.clientTransferId = clientTransferId
  const result = await apiRequest(
    credential.via === "owner" ? "/api/v1/agent/transfer/owner" : "/api/v1/agent/transfer",
    {
      apiUrl: ctx.apiUrl,
      ...(credential.via === "owner"
        ? { credentials: { deviceToken: credential.deviceToken }, auth: "device" as const }
        : { credentials: { apiKey: credential.key }, auth: "key" as const }),
      method: "POST",
      body,
      fetch: ctx.deps.fetch,
      env: ctx.deps.env,
    },
  )
  // An API before D3 has no such route: its bare 404 is not a Candle refusal, and nothing was sent.
  if (!result.ok && credential.via === "owner" && result.status === 404 && !candleRefusal(result.raw))
    throw new TradingError(
      "OWNER_TRANSFER_UNAVAILABLE",
      "This Candle API does not take the owner's transfer from the embedded wallet yet. Nothing was sent. Move it with a Withdraw key (candle keys create --access withdraw --embedded-wallet allow), or from candle.tv.",
    )
  if (!result.ok) throw embeddedTransferFailure(result, clientTransferId, credential.via)
  if (!result.body || typeof result.body !== "object")
    // The POST was answered, so the transfer may have been sent: say so, and name the id.
    throw new TradingError("INVALID_RESPONSE", "Candle returned an invalid response.", {
      exitCode: 3,
      suggestion: readBack(clientTransferId, credential.via),
      details: { clientTransferId },
    })
  return printTradingResult(ctx, { ...(result.body as Json), clientTransferId })
}

/**
 * A failed embedded POST. Only a definite server refusal (a 4xx other than 408 and 429) is exit 1.
 * Anything else (no answer, a gateway timeout, a 5xx, a rate limit, TRANSFER_FAILED) may have
 * landed, so it is exit 3 and always names the client id.
 */
function embeddedTransferFailure(
  result: Extract<ApiResult, { ok: false }>,
  id: string,
  via: EmbeddedCredential["via"] = "key",
): TradingError {
  const error = (result.raw as { error?: { signature?: unknown; stage?: unknown } } | undefined)?.error
  const signature = typeof error?.signature === "string" ? error.signature : undefined
  const stage = typeof error?.stage === "string" ? error.stage : undefined
  const code = result.code ?? "REQUEST_FAILED"
  const details = { clientTransferId: id, ...(signature ? { signature } : {}), ...(stage ? { stage } : {}) }
  const definite =
    code !== "TRANSFER_FAILED" &&
    result.status >= 400 &&
    result.status < 500 &&
    result.status !== 408 &&
    result.status !== 429
  if (definite)
    return new TradingError(code, result.message, {
      ...(result.uiHint ? { suggestion: result.uiHint } : {}),
      details,
    })
  const named =
    via === "owner"
      ? `Run this command again with --client-id ${id}, or check candle activity or the chain, before sending again: Candle answers with that transfer under the same id, and a new client id sends again and can move the funds twice.`
      : `Read it with candle transfer status ${id}, or check candle activity or the chain, before sending again: a new client id sends again and can move the funds twice.`
  if (code === "TRANSFER_FAILED")
    return new TradingError(
      code,
      `Candle could not confirm the embedded transfer, so it may have landed on chain. ${named}${signature ? ` Signature: ${signature}.` : ""}`,
      { exitCode: 3, suggestion: readBack(id, via), details },
    )
  return new TradingError(
    code,
    `${result.message} The request was sent, so the embedded transfer may have landed on chain (client id ${id}). ${named}`,
    { exitCode: 3, suggestion: readBack(id, via), details },
  )
}

const candleRefusal = (raw: unknown): boolean =>
  typeof raw === "object" && raw !== null && typeof (raw as { error?: unknown }).error === "object"

/** How a caller reads a may-have-landed embedded transfer back: the status read with a key, or the same id again. */
function readBack(id: string, via: EmbeddedCredential["via"]): string {
  return via === "owner" ? `the same candle transfer command with --client-id ${id}` : `candle transfer status ${id}`
}

/** Who moves the embedded wallet on this run: the profile's key, or (D3) the owner over the browser confirm. */
type EmbeddedCredential = { via: "key"; key: string } | { via: "owner"; deviceToken: string }

/** A key that cannot move funds: none on this profile, or one without transfer:write. */
const NO_WITHDRAW_KEY = new Set(["API_KEY_REQUIRED", "SCOPE_MISSING"])

/**
 * The payer as the key chooses it, unchanged; or, when this profile holds no key that may move funds and
 * the run names no wallet but the embedded one, the owner's sign-in (D3). The owner path moves only the
 * embedded wallet, so a named TEE wallet keeps the key's own refusal. A profile with no sign-in is told to sign in.
 */
async function payerOrOwner(
  ctx: CommandContext,
  walletName: string | undefined,
  chain: TradeChain,
): Promise<{ via: "key"; key: string; payer: SwapPayer } | { via: "owner"; deviceToken: string }> {
  try {
    const key = await tradingKey(ctx)
    return { via: "key", key, payer: await tradingPayer(ctx, key, walletName, "transfer:write", chain) }
  } catch (error) {
    if (!(error instanceof TradingError) || !NO_WITHDRAW_KEY.has(error.code)) throw error
    if (walletName !== undefined && !namesEmbeddedWallet(walletName)) throw error
    const deviceToken = await resolveDeviceToken(ctx.deps, ctx.profile)
    if (!deviceToken) throw embeddedNeedsSignIn(ctx, error.code)
    return { via: "owner", deviceToken }
  }
}

/** No key that may move funds and no sign-in, for the embedded wallet: what is missing, and what to run. */
function embeddedNeedsSignIn(ctx: CommandContext, code: string): TradingError {
  const profile = ctx.profile === undefined ? "This profile" : `Profile ${ctx.profile}`
  const key = code === "SCOPE_MISSING" ? "its API key cannot move funds" : "it holds no API key"
  const login = `candle auth login${ctx.profile === undefined ? "" : ` --profile ${ctx.profile}`}`
  return new TradingError(code, `${profile} cannot move the embedded wallet: it is not signed in, and ${key}.`, {
    suggestion: `Run ${login}, then run this again: Candle asks you to approve the transfer in the browser.`,
  })
}

function writeTransferLines(ctx: CommandContext, lines: string[]): void {
  const output = ctx.json ? ctx.deps.stderr : ctx.deps.stdout
  for (const line of lines) output.write(`${safeText(line)}\n`)
}

async function confirmTransfer(ctx: CommandContext, lines: string[], yes: boolean): Promise<boolean> {
  writeTransferLines(ctx, lines)
  if (yes) return true
  if (!ctx.deps.isTTY.stdin)
    throw new TradingError(
      "CONFIRMATION_REQUIRED",
      "Run interactively to confirm, or use --yes for an ordinary transfer prompt.",
    )
  return (await ctx.deps.promptLine("Proceed? [y/N] ")).trim().toLowerCase() === "y"
}

/**
 * `candle transfer status <id>` (BE-2673, R27): where a transfer stands, by the id the build
 * returned or the `--client-id` it was sent under. Reads the server's ledger (24 hours); an older
 * transfer is in `candle activity`.
 */
async function transferStatus(args: string[], ctx: CommandContext): Promise<number> {
  const parsed = parseArgs(args, { valueFlags: [], booleanFlags: [] })
  if ("error" in parsed || parsed.positionals.length !== 1 || !CLIENT_ID.test(parsed.positionals[0] ?? "")) {
    writeUsageFailure(ctx.deps, "Usage: candle transfer status <transfer id|client id> [--json]", ctx.json)
    return 2
  }
  try {
    const key = await tradingKey(ctx)
    const id = parsed.positionals[0] as string
    const found = await request(ctx, key, `/api/v1/agent/transfer/${encodeURIComponent(id)}`)
    return printTradingResult(ctx, found)
  } catch (error) {
    return tradingFailure(ctx, error)
  }
}

export async function transfer(args: string[], ctx: CommandContext): Promise<number> {
  if (args[0] === "status") return await transferStatus(args.slice(1), ctx)
  const parsed = parseArgs(args, {
    valueFlags: ["--wallet", "--to", "--asset", "--mint", "--token", "--amount", "--rpc-url", "--client-id"],
    booleanFlags: ["--yes"],
  })
  if ("error" in parsed) {
    writeUsageFailure(ctx.deps, parsed.error, ctx.json)
    return 2
  }
  const flags = parsed.values
  const asset = flags["--asset"]?.toUpperCase()
  if (
    parsed.positionals.length !== 0 ||
    !flags["--to"] ||
    !flags["--amount"] ||
    [flags["--asset"], flags["--mint"], flags["--token"]].filter(Boolean).length !== 1 ||
    (asset !== undefined && !TRANSFER_ASSETS.includes(asset)) ||
    (flags["--mint"] !== undefined && !BASE58_ADDRESS.test(flags["--mint"])) ||
    (flags["--token"] !== undefined && !checkEvmAddress(flags["--token"]).ok) ||
    (flags["--client-id"] !== undefined && !CLIENT_ID.test(flags["--client-id"]))
  ) {
    writeUsageFailure(ctx.deps, USAGE, ctx.json)
    return 2
  }
  const to = flags["--to"]
  const isMax = flags["--amount"] === "max"
  try {
    // Phase 4b-2 (D6): the asset decides the chain, and a 0x --wallet or --to must agree, before any request.
    const chain: TradeChain =
      flags["--token"] !== undefined || (asset !== undefined && HOOD_BASES[asset]) ? "hood" : "solana"
    const named = walletNameChain(flags["--wallet"] ?? "")
    if (named !== undefined && named !== chain)
      throw chainMismatch(`--wallet ${safeText(flags["--wallet"])}`, named, chain)
    const toNamed = walletNameChain(to)
    if (toNamed !== undefined && toNamed !== chain)
      throw new TradingError(
        "CHAIN_MISMATCH",
        `--to ${safeText(to)} is a Hood address and ${asset ?? "this mint"} is on Solana; a transfer stays on one chain. Nothing was built.`,
      )
    if (chain === "hood") return await hoodTransfer(ctx, { flags, asset, to, isMax, yes: parsed.booleans.has("--yes") })
    // Syntax before network access; the mint's own precision is checked after its RPC read.
    if (!isMax) rawAmount(flags["--amount"], 18)
    const embedded = {
      chain: "solana" as const,
      asset,
      token: flags["--mint"],
      to,
      isMax,
      amount: flags["--amount"],
      clientId: flags["--client-id"],
      yes: parsed.booleans.has("--yes"),
      decimals: async () =>
        asset
          ? (BASES[asset]?.decimals ?? 9)
          : await decimalsFor(ctx, flags["--mint"] as string, lazySolanaClient(ctx, flags["--rpc-url"])),
    }
    const spend = await payerOrOwner(ctx, flags["--wallet"], "solana")
    if (spend.via === "owner") return await embeddedTransfer(ctx, spend, embedded)
    const { key, payer } = spend
    if (payer.kind === "embedded") return await embeddedTransfer(ctx, { via: "key", key }, embedded)
    if (!payer.scopes.includes("transfer:bound"))
      throw new TradingError(
        "SCOPE_MISSING",
        `Moving funds out of a TEE wallet needs a Withdraw key. Widen the bound key with: candle keys access ${apiKeyPrefix(key) ?? "<bound prefix>"} --access withdraw. Or mint one with: candle keys create --access withdraw, then bind the wallet to it with: candle tee rebind`,
      )
    const wallet = payer.wallet
    const destination = await resolveDestination(ctx, key, wallet, to)
    const label = asset ?? (flags["--mint"] as string)
    const solana = lazySolanaClient(ctx, flags["--rpc-url"])
    let amountRaw: string
    if (isMax) amountRaw = "max"
    else {
      const decimals = asset ? (BASES[asset]?.decimals ?? 9) : await decimalsFor(ctx, flags["--mint"] as string, solana)
      amountRaw = rawAmount(flags["--amount"], decimals)
    }
    const amountText = isMax ? `the full spendable balance of ${label}` : `${flags["--amount"]} ${label}`
    const confirmed = await confirmTransfer(
      ctx,
      [
        `Transfer ${amountText} from ${wallet.address} (${wallet.id}) to ${describeDestination(destination)}`,
        destinationNote(destination, false),
      ],
      parsed.booleans.has("--yes"),
    )
    if (!confirmed)
      return printCancelledResult(ctx, { success: true, status: "cancelled", walletId: wallet.id, destination })
    const built = await request(ctx, key, "/api/v1/agent/transfer/build", {
      walletId: wallet.id,
      chain: "solana",
      ...(asset ? { asset } : { mint: flags["--mint"] }),
      amountRaw,
      to: destination.address,
      ...(flags["--client-id"] !== undefined ? { clientTransferId: flags["--client-id"] } : {}),
    })
    const transferId = built.transferId
    const unsigned = built.unsignedTransactionsBase64
    if (
      typeof transferId !== "string" ||
      !Array.isArray(unsigned) ||
      unsigned.length !== 1 ||
      typeof unsigned[0] !== "string"
    )
      throw new TradingError(
        "INVALID_RESPONSE",
        "Candle did not return one unsigned transfer transaction; nothing was signed.",
      )
    if (typeof built.payerAddress === "string" && built.payerAddress !== wallet.address)
      throw new TradingError(
        "INVALID_RESPONSE",
        "The transfer build does not name the requested payer; nothing was signed.",
      )
    // SEC-003: the amount the transaction must move. A "max" build names it; any other must echo it.
    const builtAmount =
      typeof built.amountRaw === "string" && /^[1-9]\d*$/.test(built.amountRaw) ? built.amountRaw : null
    if (builtAmount === null || (!isMax && builtAmount !== amountRaw))
      throw new TradingError(
        "INVALID_RESPONSE",
        "The transfer build does not name the confirmed amount; nothing was signed.",
      )
    const amountShown = asset
      ? `${decimalAmount(builtAmount, BASES[asset]?.decimals ?? 0)} ${asset}`
      : `${builtAmount} raw units of ${label}`
    writePreview(ctx, "Built", [["Transfer", transferId], ["Amount", amountShown], ...builtDestination(built)])
    // SEC-003: decode and simulate before the relay signs. The wallet must pay the fee, send
    // exactly that amount of that asset, and nothing it moves may land anywhere but the wallet and
    // the destination this command resolved; no account of the wallet's may change hands.
    const reader = await solana()
    const problem = await tradingRead(ctx, reader, () =>
      solanaSpendProblem(unsigned[0] as string, wallet.address, reader.rpc, {
        kind: "transfer",
        asset:
          asset === undefined ? (flags["--mint"] as string) : asset === "SOL" ? "SOL" : (BASES[asset]?.mint ?? asset),
        amountRaw: BigInt(builtAmount),
        recipient: destination.address,
      }),
    )
    if (problem)
      throw new TradingError(
        "INVALID_RESPONSE",
        `The transaction Candle built does not move ${safeText(amountShown)} to ${destination.address} and nothing else (${safeText(problem)}); nothing was signed.`,
      )
    writePreview(
      ctx,
      "Checked locally",
      [
        ["Moves", safeText(amountShown)],
        ["From", wallet.address],
        ["To", destination.address],
        ["Else", "nothing else"],
      ],
      "Simulated. A program can still behave differently once signed.",
    )
    const signed = await relaySign(ctx, key, wallet, unsigned[0])
    const result = await request(ctx, key, "/api/v1/agent/transfer/submit", {
      transferId,
      signedTransactionsBase64: [signed],
    })
    const receipt: Json = {
      ...result,
      transferId,
      ...(flags["--client-id"] !== undefined ? { clientTransferId: flags["--client-id"] } : {}),
      walletId: wallet.id,
      wallet: safeText(wallet.address),
      destination,
      ...(typeof built.destinationKind === "string" ? { destinationKind: built.destinationKind } : {}),
    }
    return printTradingResult(ctx, receipt)
  } catch (error) {
    return tradingFailure(ctx, error)
  }
}

// ── Phase 4b-2: from a Hood TEE wallet (D9) ───────────────────────────────────────────────────

/**
 * Whether a leg moves exactly `amountRaw` of the asset to `to`: a plain ETH send (empty data,
 * that value) or the ERC-20's own `transfer(to, amountRaw)` with no ETH. Checked on every
 * sequenced leg before it is signed, so a later leg to another address or of another amount never is.
 */
export function transferLegMoves(
  leg: SequencedLeg,
  expected: { token: string | null; to: string; amountRaw: string },
): boolean {
  if (expected.token === null)
    return leg.data === "0x" && leg.value === expected.amountRaw && sameEvmAddress(leg.to, expected.to)
  if (leg.value !== "0" || !sameEvmAddress(leg.to, expected.token)) return false
  const decoded = decodeErc20Transfer(hexToBytes(leg.data))
  return (
    decoded !== undefined &&
    sameEvmAddress(decoded.recipient, expected.to) &&
    decoded.amount.toString() === expected.amountRaw
  )
}

async function hoodTransfer(
  ctx: CommandContext,
  args: { flags: Record<string, string>; asset: string | undefined; to: string; isMax: boolean; yes: boolean },
): Promise<number> {
  const { flags, asset, to, isMax, yes } = args
  // ETH is native (null); USDG and a --token are ERC-20 contracts. --token was checked at parse.
  const checked = flags["--token"] === undefined ? undefined : checkEvmAddress(flags["--token"])
  const tokenAddress: string | null =
    asset !== undefined ? (HOOD_BASES[asset]?.address ?? null) : checked?.ok ? checked.address : null
  const label = asset ?? (tokenAddress as string)
  // Syntax before network access; a token's own precision is checked after its RPC read.
  if (!isMax) rawAmount(flags["--amount"] as string, 18)
  const embedded = {
    chain: "hood" as const,
    asset,
    token: tokenAddress ?? undefined,
    to,
    isMax,
    amount: flags["--amount"] as string,
    clientId: flags["--client-id"],
    yes,
    decimals: async () =>
      asset
        ? (HOOD_BASES[asset]?.decimals ?? 18)
        : await hoodDecimals({ chain: "hood", asset: tokenAddress as string }, lazyEvmRpc(ctx, flags["--rpc-url"])),
  }
  const spend = await payerOrOwner(ctx, flags["--wallet"], "hood")
  if (spend.via === "owner") return await embeddedTransfer(ctx, spend, embedded)
  const { key, payer } = spend
  if (payer.kind === "embedded") return await embeddedTransfer(ctx, { via: "key", key }, embedded)
  if (!payer.scopes.includes("transfer:bound"))
    throw new TradingError(
      "SCOPE_MISSING",
      `Moving funds out of a TEE wallet needs a Withdraw key. Widen the bound key with: candle keys access ${apiKeyPrefix(key) ?? "<bound prefix>"} --access withdraw. Or mint one with: candle keys create --access withdraw, then bind the wallet to it with: candle tee rebind`,
    )
  const wallet: TradingWallet = payer.wallet
  const destination = await resolveDestination(ctx, key, wallet, to, "hood")
  const decimals = asset
    ? (HOOD_BASES[asset]?.decimals ?? 18)
    : await hoodDecimals({ chain: "hood", asset: tokenAddress as string }, lazyEvmRpc(ctx, flags["--rpc-url"]))
  const requested = isMax ? "max" : rawAmount(flags["--amount"] as string, decimals)
  const amountText = isMax ? `the full spendable balance of ${label}` : `${flags["--amount"]} ${label}`
  const confirmed = await confirmTransfer(
    ctx,
    [
      `Transfer ${amountText} on Hood from ${wallet.address} (${wallet.id}) to ${describeDestination(destination)}`,
      destinationNote(destination, true),
      ...(asset === "ETH"
        ? [
            "ETH keeps this send's gas and the sweep-home gas reserve in the wallet; Candle refuses an amount that would spend them.",
          ]
        : []),
    ],
    args.yes,
  )
  if (!confirmed)
    return printCancelledResult(ctx, {
      success: true,
      status: "cancelled",
      chain: "hood",
      walletId: wallet.id,
      destination,
    })
  const built = await request(ctx, key, "/api/v1/agent/transfer/build", {
    walletId: wallet.id,
    chain: "hood",
    ...(asset ? { asset } : { mint: tokenAddress }),
    amountRaw: requested,
    to: destination.address,
    ...(flags["--client-id"] !== undefined ? { clientTransferId: flags["--client-id"] } : {}),
  })
  // D4: a Hood TEE wallet signs one leg at a time; anything else is never signed from it.
  const parsed = sequencedSchema.safeParse(built)
  if (!parsed.success)
    throw new TradingError(
      "SEQUENCED_RAIL_REQUIRED",
      "A Hood TEE wallet transfers one leg at a time, and this Candle deployment did not answer with a sequenced leg. Nothing was signed.",
    )
  const first = parsed.data
  const transferId = built.transferId
  const amountRaw = typeof built.amountRaw === "string" && /^[1-9]\d*$/.test(built.amountRaw) ? built.amountRaw : null
  if (
    typeof transferId !== "string" ||
    typeof built.payerAddress !== "string" ||
    !sameEvmAddress(built.payerAddress, wallet.address) ||
    amountRaw === null ||
    (requested !== "max" && amountRaw !== requested)
  )
    throw new TradingError(
      "INVALID_RESPONSE",
      "The Hood transfer build does not name this payer and amount; nothing was signed.",
    )
  if (
    first.legKind !== "transfer" ||
    first.plannedLegCount !== 1 ||
    !transferLegMoves(first.nextLeg, { token: tokenAddress, to: destination.address, amountRaw })
  )
    throw new TradingError(
      "INVALID_RESPONSE",
      `The leg Candle built does not move ${decimalAmount(amountRaw, decimals)} ${label} to ${destination.address}; nothing was signed.`,
    )
  const leg = first.nextLeg
  const maxFee = BigInt(leg.maxFeePerGas)
  writePreview(ctx, "Built", [
    ["Transfer", safeText(transferId)],
    ["Amount", `${decimalAmount(amountRaw, decimals)} ${safeText(label)}`],
    ...builtDestination(built),
    [
      "Gas",
      `up to ${formatUnits(BigInt(leg.gas) * maxFee, 18)} ETH (gas ${leg.gas} at ${formatUnits(maxFee, 9)} gwei)`,
    ],
  ])
  const run = await runSequencedLegs(ctx, key, {
    wallet,
    first,
    submitPath: "/api/v1/agent/transfer/submit",
    submitFields: { transferId },
    unwrap: (answer) => answer,
    primaryLeg: "transfer",
    allowedLegs: ["transfer"],
    checkLeg: (_kind, leg) => transferLegMoves(leg, { token: tokenAddress, to: destination.address, amountRaw }),
    onLanded: async () => {},
  })
  const receipt: Json = {
    ...run.final,
    transferId,
    ...(flags["--client-id"] !== undefined ? { clientTransferId: flags["--client-id"] } : {}),
    chain: "hood",
    walletId: wallet.id,
    wallet: safeText(wallet.address),
    destination,
    ...(typeof built.destinationKind === "string" ? { destinationKind: built.destinationKind } : {}),
    operationId: first.operationId,
    landedLegs: run.landed,
  }
  return printTradingResult(ctx, receipt)
}
