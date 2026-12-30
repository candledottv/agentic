/**
 * `wallets`: `GET /wallets/embedded` (the account's launch wallets, per chain, with delegation
 * state) and `GET /wallets` (linked wallets), both with the agent key -- these routes reject a
 * device token, so unlike the `keys` commands this one needs `CANDLE_API_KEY` or a stored key.
 *
 * `wallets import` is the CLI's safe path for linking a wallet you already own: the private key
 * comes from a file or a hidden prompt (never argv, never shell history), is HPKE-sealed locally
 * (the vendored ../wallet-import module, the SDK's exact crypto), and only ciphertext travels.
 * The generated signer's private key lands in the OS keychain via the SecretStore rather than a
 * loose PEM on disk -- which is the whole reason this exists in the CLI and not as an MCP tool
 * (MCP hosts log tool arguments; see packages/mcp/src/tools.ts's exclusion note).
 *
 * `wallets revoke` completes the lifecycle: `DELETE /wallets/:id`, plus removal of any stored
 * signer for that wallet id.
 *
 * The listing's `Signer` column is the view from the wallet side: a linked wallet's row lives on
 * a Candle account while its signer lives on ONE machine, and a trade from that wallet needs
 * both halves. See `probeSignerStates`.
 */

import { base58 } from "@scure/base"
import { parseArgs } from "../args"
import { type ApiResult, apiRequest } from "../client"
import type { CommandContext, Deps } from "../deps"
import { resolveApiKey } from "../deps"
import { writeFields, writeSuccess } from "../human-output"
import { localKeySigners, localSignerFor } from "../key-signers"
import { heading, notice, symbols, terminalStyle } from "../presentation"
import { printIdentity } from "../profiles"
import { renderTable } from "../render"
import { type SecretStore, walletSignerRef } from "../secret-store"
import { parseSolanaSecret, type WalletChain } from "../wallet-import"
import { runImportFlow } from "../wallet-import-flow"
import { ownerCell, ownerOf } from "../wallet-owner"
import {
  writeScreenFailure as writeFailure,
  writeScreenLocalFailure as writeLocalFailure,
  writeScreenMessage,
  writeScreenUsageFailure as writeUsageFailure,
} from "./key-output"

interface EmbeddedWalletsResponse {
  wallets: {
    solana: { address: string; delegated: boolean } | null
    evm: { address: string; delegated: boolean } | null
  }
}

interface LinkedWalletRow {
  /** The legacy row id GET /wallets returns verbatim: the handle `wallets revoke`, the trade
   * API's `from.linkedWalletId`, and the SDK's secretStore keying all take. */
  _id: string
  /** The wallet's owner quorum; a key signer's when the wallet is on one (key signers, 5.3). */
  signerQuorumId?: string
  address: string
  chain: string
  label?: string
  revokedAt?: number
  /** The account the row belongs to. Read only to name the account in `wallets import`'s
   * verification failure, never rendered in the listing. */
  userAddress?: string
  /**
   * BE-249: which Ember profile a row carries, and therefore whether it is a TEE trading wallet.
   *
   * `GET /wallets` is a passthrough, so this field was already arriving and simply was not shown.
   * That was the gap: `candle swap --wallet` wants a TEE wallet, `tee status` needs an address you
   * already know, and `vault status` is local and misses wallets enrolled elsewhere -- so someone
   * refused by the payer resolver had no command that answered "then which one?". This listing is
   * now that command.
   */
  profile?: string
  /** How the row was linked: a signed-in session, or an API key import. */
  addedVia?: "agent" | "session"
  /** BE-329: set when the owner marked the wallet trusted (`wallets trust`). */
  trustedAt?: number
  /** SWAR-136 F1: a TEE wallet's real owner across the account. Absent from an API that predates it. */
  owner?: unknown
}

/**
 * The Trusted cell (BE-329): the server's own rule, `isOwnLinkedWallet` in
 * apps/api/src/lib/linked-wallet-trust.ts. A wallet linked while signed in is the account's own; a
 * wallet an API key imported is only once the owner marks it. `-` for a revoked row, which is no
 * destination at all.
 */
export function trustedCell(row: LinkedWalletRow): string {
  if (row.revokedAt) return "-"
  return row.addedVia === "session" || typeof row.trustedAt === "number" ? "yes" : "no"
}

/**
 * The two profile values the server treats as TEE -- `TEE_PROFILE` and `LEGACY_TEE_PROFILE` in
 * `packages/db/model/lib/emberAccess.ts`, whose `isTeeProfile` is the one real test. Duplicated
 * rather than imported because the CLI ships to npm standalone and takes no dependency on the
 * legacy package; keep the two in step. `ember-hot` is the pre-2026-09-17 name, still carried by
 * rows written before the rename. A profile this list does not know renders as a plain linked
 * wallet, which is the truthful answer for a value this CLI has never heard of.
 */
const TEE_PROFILES = new Set(["ember-tee", "ember-hot"])

function isTeeRow(row: LinkedWalletRow): boolean {
  return row.profile !== undefined && TEE_PROFILES.has(row.profile)
}

/**
 * One page of `GET /wallets`. The three fields are the whole pagination contract, and the reason
 * this interface exists is that reading only `page` is exactly the bug BE-242 is about: the
 * payload carried `isDone: false` and `continueCursor: "20"` and both renderings threw them away.
 */
interface LinkedWalletsPage {
  page?: unknown
  isDone?: boolean
  continueCursor?: string | null
}

/** The page size every full read asks for; the server clamps `limit` to 100 (linkedWallets.listByUser). */
export const LINKED_WALLETS_PAGE_LIMIT = 100

/**
 * How many pages one full read will walk before it stops and says so. Only ever bounds a
 * misbehaving server: 25 pages of 100 is 2,500 rows against a Max tier ceiling of 1,000.
 */
export const LINKED_WALLETS_PAGE_CAP = 25

/**
 * A complete read of an account's linked wallets: every page, in server order (active rows
 * first), with the first page's envelope kept verbatim so `--json` can still echo what the
 * server actually said.
 *
 * `incomplete` is the honest half. A read that stopped short is not a shorter list, it is a list
 * whose end is unknown, and every caller here has to treat it differently from a finished one --
 * the listing prints a notice, and `verifyImportLanded` declines to call a wallet missing.
 */
interface LinkedWalletsListing {
  rows: LinkedWalletRow[]
  /** The first page's body, untouched, for the `--json` echo. */
  firstPageBody: unknown
  /** Why the walk stopped before the server said `isDone`, when it did. */
  incomplete?: "page-cap" | "malformed-page"
  /** Where a `page-cap` walk stopped, so a caller can carry on from it. `null` otherwise. */
  continueCursor: string | null
  /** The account the server says these rows belong to, from the first row that names one. */
  account?: string
}

type LinkedWalletsRead =
  | { ok: true; listing: LinkedWalletsListing }
  | { ok: false; response: Extract<ApiResult, { ok: false }> }

/**
 * Walks `GET /wallets` to the END of the list.
 *
 * This is the one place that follows the cursor, and it is shared on purpose. The walk used to
 * exist only inside `verifyImportLanded` -- the import-verification path -- while the LISTING,
 * the thing operators actually read, took a single default page and discarded the `isDone: false`
 * sitting in the same payload. Past an account's 20th wallet that printed 20 rows with no sign
 * there were more. Two copies of this loop is how that happened, so there is now one.
 */
async function readAllLinkedWallets(args: {
  apiKey: string
  apiUrl: string
  deps: Pick<Deps, "fetch" | "env">
  /** `wallets --all`: the server's revoked rows too, which it leaves out by default. */
  includeRevoked?: boolean
}): Promise<LinkedWalletsRead> {
  const rows: LinkedWalletRow[] = []
  let firstPageBody: unknown
  let account: string | undefined
  let cursor: string | null = null

  for (let pageCount = 0; pageCount < LINKED_WALLETS_PAGE_CAP; pageCount++) {
    const revoked = args.includeRevoked ? "&includeRevoked=true" : ""
    const query =
      cursor === null
        ? `?limit=${LINKED_WALLETS_PAGE_LIMIT}${revoked}`
        : `?limit=${LINKED_WALLETS_PAGE_LIMIT}${revoked}&cursor=${encodeURIComponent(cursor)}`
    const listed = await apiRequest(`/api/v1/agent/wallets${query}`, {
      method: "GET",
      auth: "key",
      credentials: { apiKey: args.apiKey },
      apiUrl: args.apiUrl,
      fetch: args.deps.fetch,
      env: args.deps.env,
    })
    // A failed page fails the whole read: half a wallet list reported as a wallet list is the
    // defect this function exists to remove, not a degraded mode worth offering.
    if (!listed.ok) return { ok: false, response: listed }

    const body = listed.body as LinkedWalletsPage
    if (pageCount === 0) firstPageBody = listed.body
    if (!Array.isArray(body.page)) {
      return { ok: true, listing: { rows, firstPageBody, incomplete: "malformed-page", continueCursor: null, account } }
    }
    const pageRows = body.page as LinkedWalletRow[]
    rows.push(...pageRows)
    account ??= pageRows.find((row) => typeof row.userAddress === "string")?.userAddress

    if (body.isDone !== false || typeof body.continueCursor !== "string") {
      return { ok: true, listing: { rows, firstPageBody, continueCursor: null, account } }
    }
    cursor = body.continueCursor
  }
  return { ok: true, listing: { rows, firstPageBody, incomplete: "page-cap", continueCursor: cursor, account } }
}

/** The stderr notice a read that stopped short prints, in BOTH renderings. */
function incompleteNotice(listing: LinkedWalletsListing): string {
  return listing.incomplete === "page-cap"
    ? `Warning: stopped after ${LINKED_WALLETS_PAGE_CAP} pages of ${LINKED_WALLETS_PAGE_LIMIT}; this list is NOT complete. ` +
        `Continue from cursor ${listing.continueCursor}.\n`
    : "Warning: the server sent a page without a wallet list; this list is NOT complete.\n"
}

/**
 * What THIS MACHINE can do with a linked wallet's signing key:
 *
 *   stored -- the signer for this wallet id is in this machine's store and the wallet is live;
 *   none   -- it is not here, so a trade run from here cannot sign for this wallet;
 *   stale  -- the wallet is revoked but its signer is still stored here.
 *
 * The human table prints `-` rather than `none` for a revoked row, where there is nothing to
 * say; the `--json` map carries `none` for it, since that row already carries `revokedAt`.
 */
type SignerState = "stored" | "none" | "stale"

/** The two lines printed under the table when any row reads `none`. */
const NONE_HINT =
  "A wallet marked none has no signer on this machine, so a trade from here cannot sign with it.\n" +
  "Import it here (candle wallets import), or run the trade from the machine that imported it.\n"

/** The line printed under the table when any row is a TEE trading wallet. */
const TEE_HINT =
  "A wallet marked tee is a TEE trading wallet: name it by id, address or label as wallet under candle mcp, or as candle bridge --wallet.\n" +
  "This account's embedded wallet, shown above, can pay for a token trade too.\n"

/** The line printed under the table when any active row is not trusted (BE-329). */
const UNTRUSTED_HINT =
  "A wallet marked Trusted no was linked by an API key: agents can move funds into it only once you mark it.\n" +
  "Run: candle wallets trust <label|address|prefix*>  (the device token, never an API key)\n"

/** The line printed under the table when any row reads `stale`. */
const STALE_HINT =
  "A wallet marked stale is revoked but its signer is still stored here. Run: candle wallets revoke <id>\n"

/**
 * Probes the local secret store once per linked row, keyed by wallet id.
 *
 * Deliberately a probe of exactly the ids the API returned, never an enumeration of the store:
 * `SecretStore` is get/set/delete only and the macOS backend shells out per ref, so listing
 * every `wallet_signer_*` would mean a new capability on three backends for one column. The
 * consequence is stated in the docs: a signer for a wallet on ANOTHER account is not shown here,
 * it shows as `stored` when you list under that account's profile.
 *
 * A store that throws (a locked keychain, a missing `secret-tool`) is not a failed listing: the
 * row falls back to `none` and the caller prints ONE warning for the whole listing rather than
 * one per row, keeping the exit code at 0. The rows themselves are still worth printing.
 */
async function probeSignerStates(
  rows: LinkedWalletRow[],
  store: SecretStore,
  /** The quorums of the key signers this machine holds: a wallet one of them owns is signed here. */
  keySignerQuorums: ReadonlySet<string> = new Set(),
): Promise<{ states: Map<string, SignerState>; storeError?: string }> {
  const states = new Map<string, SignerState>()
  let storeError: string | undefined
  for (const row of rows) {
    // The type says `_id` is always present. A row without one is skipped rather than probed
    // under `wallet_signer_undefined`, and is left out of the map.
    if (typeof row._id !== "string" || row._id.length === 0) continue
    // A key signer is shared by every wallet on it, so a revoked wallet leaves nothing of its own
    // behind to clean up: it is never `stale`.
    if (row.signerQuorumId !== undefined && keySignerQuorums.has(row.signerQuorumId)) {
      states.set(row._id, row.revokedAt ? "none" : "stored")
      continue
    }
    let stored = false
    try {
      stored = (await store.get(walletSignerRef(row._id))) !== null
    } catch (error) {
      storeError ??= error instanceof Error ? error.message : String(error)
    }
    states.set(row._id, stored ? (row.revokedAt ? "stale" : "stored") : "none")
  }
  return { states, ...(storeError !== undefined ? { storeError } : {}) }
}

/** What `wallet --all --json` reports per TEE wallet: the server's owner, and whether this machine holds it. */
export interface WalletOwnerEntry {
  kind: "key-signer" | "per-wallet" | "unknown"
  keyPrefix?: string
  fingerprint?: string
  state?: string
  here: boolean
}

/**
 * F5: `owners[id]` for every row the server sent an `owner` for. `here` asks `localSignerFor`, and
 * counts only a signer of the owner's own kind: a stale per-wallet slot left beside a wallet that a
 * key signer owns now does not make that signer "here".
 */
async function ownersOf(
  deps: Deps,
  rows: LinkedWalletRow[],
): Promise<{ owners: Map<string, WalletOwnerEntry>; storeError?: string }> {
  const out = new Map<string, WalletOwnerEntry>()
  let storeError: string | undefined
  for (const row of rows) {
    const owner = ownerOf(row)
    if (owner === undefined || typeof row._id !== "string") continue
    // An unreadable secret store means "not held here", never a failed listing.
    let held: Awaited<ReturnType<typeof localSignerFor>> = null
    try {
      held = await localSignerFor(deps, row._id, row.signerQuorumId)
    } catch (error) {
      storeError ??= error instanceof Error ? error.message : String(error)
    }
    const here =
      owner.kind === "key-signer" ? held?.kind === "key" : owner.kind === "per-wallet" && held?.kind === "legacy"
    out.set(
      row._id,
      owner.kind === "key-signer"
        ? { kind: owner.kind, keyPrefix: owner.keyPrefix, fingerprint: owner.fingerprint, state: owner.state, here }
        : { kind: owner.kind, here },
    )
  }
  return { owners: out, storeError }
}

/** The `Owner` cell: `key VOZ4ti6Z`, `per-wallet`, `unknown`, with `(here)` when held locally. */
function ownerColumn(entry: WalletOwnerEntry | undefined): string | undefined {
  if (entry === undefined) return undefined
  return ownerCell(
    entry.kind === "key-signer"
      ? {
          kind: "key-signer",
          keyPrefix: entry.keyPrefix as string,
          fingerprint: entry.fingerprint as string,
          state: entry.state as "active",
        }
      : { kind: entry.kind },
    entry.here,
  )
}

/** The `Signer` cell for a row: `none` on a revoked wallet has nothing to say, so it prints `-`. */
function signerCell(state: SignerState | undefined, row: LinkedWalletRow): string {
  if (state === undefined || (state === "none" && row.revokedAt)) return "-"
  return state
}

export async function wallets(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, apiUrl, json } = ctx
  const parsed = parseArgs(args, { booleanFlags: ["--all"] })
  if ("error" in parsed) {
    writeUsageFailure(deps, parsed.error, json)
    return 2
  }
  if (parsed.positionals.length > 0) {
    writeUsageFailure(deps, `Unexpected argument: ${parsed.positionals[0]}`, json)
    return 2
  }

  await printIdentity(ctx)

  const apiKey = await resolveApiKey(deps, ctx.profile)
  if (!apiKey) {
    // Through the json-aware path, same as every API failure below: a `--json` caller gets an
    // object for this exit too, not a sentence it would have to parse.
    writeLocalFailure(
      deps,
      { code: "NO_API_KEY", message: "No API key available.", suggestion: "Run: candle keys create" },
      json,
    )
    return 1
  }

  const embedded = await apiRequest("/api/v1/agent/wallets/embedded", {
    auth: "key",
    credentials: { apiKey },
    apiUrl,
    fetch: deps.fetch,
    env: deps.env,
  })
  if (!embedded.ok) {
    writeFailure(deps, embedded, { apiUrl, authType: "key" }, json)
    return 1
  }

  // Every page, not the default first 20. See `readAllLinkedWallets`.
  // Disabled wallets (a demoted TEE wallet among them) stay hidden unless --all, as in vault list.
  const linked = await readAllLinkedWallets({ apiKey, apiUrl, deps, includeRevoked: parsed.booleans.has("--all") })
  if (!linked.ok) {
    writeFailure(deps, linked.response, { apiUrl, authType: "key" }, json)
    return 1
  }
  const listing = linked.listing
  const linkedRows = listing.rows
  const keySignerQuorums = new Set(
    (await localKeySigners(deps)).flatMap((entry) => (entry.signerQuorumId ? [entry.signerQuorumId] : [])),
  )
  const probed = await probeSignerStates(linkedRows, deps.store, keySignerQuorums)
  const signerStates = probed.states
  const { owners, storeError: ownersStoreError } = await ownersOf(deps, linkedRows)
  // One warning for the store, whichever read hit it first.
  const storeError = probed.storeError ?? ownersStoreError
  // On STDERR in both modes: a warning must never land in the middle of the JSON document
  // stdout is contracted to carry, and it is not a failure of the listing either way.
  if (storeError !== undefined) {
    if (json) deps.stderr.write(`Could not read the signer store: ${storeError}\n`)
    else notice(deps, "stderr", "warning", `Could not read the signer store: ${storeError}`)
  }
  // Item 3: a bounded fetch that stopped short says so, rather than truncating silently a second
  // time. On stderr in both modes, for the same reason the store warning is: stdout is the JSON
  // document, and this is not a failure of the listing either way.
  if (listing.incomplete !== undefined) {
    if (json) deps.stderr.write(incompleteNotice(listing))
    else notice(deps, "stderr", "warning", incompleteNotice(listing).trimEnd())
  }

  if (json) {
    // `linked` keeps the server's own envelope, with `page` replaced by EVERY row and `isDone` /
    // `continueCursor` restated for the whole read rather than for its first page. That is the
    // deliberate contract choice in item 2: the table and the JSON must not disagree about what
    // "your wallets" means, and the shape stays the one callers already parse, so a consumer
    // reading `linked.page` gets more rows rather than a different document. `truncated` is the
    // flat assertion a script can check without reasoning about the cursor.
    deps.stdout.write(
      `${JSON.stringify({
        embedded: embedded.body,
        linked: {
          ...(typeof listing.firstPageBody === "object" && listing.firstPageBody !== null ? listing.firstPageBody : {}),
          page: linkedRows,
          isDone: listing.incomplete === undefined,
          continueCursor: listing.continueCursor,
        },
        signers: Object.fromEntries(signerStates),
        owners: Object.fromEntries(owners),
        walletCount: linkedRows.length,
        truncated: listing.incomplete !== undefined,
      })}\n`,
    )
    return 0
  }

  const style = terminalStyle(deps, "stdout")
  const tableOptions = { style, width: style.width, indent: 2, rule: false }
  const embeddedBody = embedded.body as EmbeddedWalletsResponse

  // Two vocabularies meet in this table: the rows are WALLETS ("solana" | "evm", an address and
  // signing family) while the value a caller passes to launch/trade is a LAUNCH CHAIN
  // ("solana" | "hood"). Heading the column "Chain" made them look like one axis and left
  // nothing on screen to say that a Hood launch spends from the `evm` row, so the mapping is
  // stated outright. See docs/reference/chain-vocabulary.md.
  deps.stdout.write(`${heading("Embedded (launch) wallets", style)}\n\n`)
  deps.stdout.write(
    `${renderTable(
      ["Wallet", "Address", "Delegated", "Launches on"],
      [
        [
          "solana",
          embeddedBody.wallets.solana?.address ?? symbols(style).missing,
          embeddedBody.wallets.solana?.delegated ? "yes" : "no",
          "solana",
        ],
        [
          "evm",
          embeddedBody.wallets.evm?.address ?? symbols(style).missing,
          embeddedBody.wallets.evm?.delegated ? "yes" : "no",
          "hood",
        ],
      ],
      { ...tableOptions, columns: [{ priority: 3 }, { id: true }, { priority: 2 }, { priority: 1 }] },
    )}\n`,
  )
  // An embedded wallet without Candle's signer cannot be used by any key; the grant is the member's
  // browser, and this names the command that opens it (BE-2698).
  if ([embeddedBody.wallets.solana, embeddedBody.wallets.evm].some((wallet) => wallet && !wallet.delegated)) {
    notice(deps, "stdout", "note", "To delegate, run: candle wallets authorize (grants agent access in your browser).")
  }

  // The count is on the heading because the old failure was invisible: 20 rows looked exactly
  // like an account with 20 wallets. A number the operator can check against what they expect is
  // what makes a wrong list say so.
  deps.stdout.write(`\n${heading(`Linked wallets (${linkedRows.length})`, style)}\n\n`)
  if (linkedRows.length === 0) {
    notice(deps, "stdout", "note", "No linked wallets.")
  } else {
    // Rendered once, then read back for the hints, so what the hint says about "a wallet marked
    // none" is the same value the table actually printed and cannot drift from it.
    const cells = linkedRows.map((wallet) => signerCell(signerStates.get(wallet._id), wallet))
    if (style.width < 100) {
      for (const [index, wallet] of linkedRows.entries()) {
        writeFields(deps, "stdout", [
          ["Id", wallet._id],
          ["Address", wallet.address],
          ["Label", wallet.label],
          ["Wallet", wallet.chain],
          ["Kind", isTeeRow(wallet) ? "tee" : "linked"],
          ["Revoked", wallet.revokedAt ? "yes" : "no"],
          ["Trusted", trustedCell(wallet) === "-" ? undefined : trustedCell(wallet)],
          ["Signer", cells[index] === "-" ? undefined : cells[index]],
          ["Owner", ownerColumn(owners.get(wallet._id))],
        ])
        deps.stdout.write("\n")
      }
    } else {
      deps.stdout.write(
        `${renderTable(
          // "Kind" rather than a bare TEE flag: the column has to be readable by someone who does
          // not know what Ember is, and "tee" / "linked" is the distinction that decides which
          // wallets `candle swap --wallet` and `candle launch --wallet` will accept.
          [
            "Id",
            "Wallet",
            "Address",
            "Label",
            "Kind",
            "Revoked",
            "Trusted",
            "Signer",
            ...(owners.size > 0 ? ["Owner"] : []),
          ],
          linkedRows.map((wallet, index) => [
            wallet._id,
            wallet.chain,
            wallet.address,
            wallet.label ?? symbols(style).missing,
            isTeeRow(wallet) ? "tee" : "linked",
            wallet.revokedAt ? "yes" : "no",
            trustedCell(wallet) === "-" ? symbols(style).missing : trustedCell(wallet),
            cells[index] === "-" ? symbols(style).missing : (cells[index] ?? symbols(style).missing),
            ...(owners.size > 0 ? [ownerColumn(owners.get(wallet._id)) ?? symbols(style).missing] : []),
          ]),
          {
            ...tableOptions,
            columns: [
              { id: true },
              { priority: 5 },
              { id: true },
              { priority: 2 },
              { priority: 4 },
              { priority: 1 },
              { priority: 3 },
              { priority: 6 },
              ...(owners.size > 0 ? [{ priority: 7 }] : []),
            ],
          },
        )}\n`,
      )
    }
    // Only for a state some row is actually in: a listing where every signer is present says
    // nothing extra.
    const anyNone = cells.includes("none")
    const anyStale = cells.includes("stale")
    const anyTee = linkedRows.some(isTeeRow)
    const anyUntrusted = linkedRows.some((row) => trustedCell(row) === "no")
    if (anyNone || anyStale || anyTee || anyUntrusted) deps.stdout.write("\n")
    if (anyTee) notice(deps, "stdout", "note", TEE_HINT.trimEnd())
    if (anyUntrusted) notice(deps, "stdout", "warning", UNTRUSTED_HINT.trimEnd())
    if (anyNone) notice(deps, "stdout", "warning", NONE_HINT.trimEnd())
    if (anyStale) notice(deps, "stdout", "warning", STALE_HINT.trimEnd())
  }
  return 0
}

/**
 * Resolves the raw private-key string for `wallets import`: `--key-file`'s contents when given,
 * else a hidden interactive prompt. Returned to the caller for immediate sealing; nothing here
 * stores or logs it.
 */
async function resolveKeyMaterial(
  keyFile: string | undefined,
  chain: WalletChain,
  ctx: CommandContext,
): Promise<{ ok: true; privateKey: string } | { ok: false; message: string }> {
  if (keyFile !== undefined) {
    try {
      return { ok: true, privateKey: (await ctx.deps.readFile(keyFile)).trim() }
    } catch (error) {
      return { ok: false, message: `Could not read --key-file: ${error instanceof Error ? error.message : error}` }
    }
  }
  if (!ctx.deps.isTTY.stdin)
    return { ok: false, message: "No TTY available for private key input; pass --key-file instead" }
  try {
    const promptText =
      chain === "solana"
        ? "Solana private key (base58 or id.json contents; input hidden): "
        : "EVM private key (hex; input hidden): "
    const entered = (await ctx.deps.promptSecret(promptText)).trim()
    if (entered.length === 0) return { ok: false, message: "No private key entered" }
    return { ok: true, privateKey: entered }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * The address the import will be registered under. For Solana the decoded 64-byte secret embeds
 * its own public key (bytes 32..64), so the address is DERIVED and any `--address` given is
 * verified against it -- a mismatch means the key and the address belong to different wallets,
 * which sealed-and-submitted would provision a wallet whose key cannot actually sign (the
 * "garbage-keyed wallet" failure the SDK's module doc warns about). For EVM the address cannot
 * be derived without keccak (not in node:crypto), so `--address` is required and the server's
 * own validation is the guard.
 */
function resolveImportAddress(
  chain: WalletChain,
  privateKey: string,
  addressFlag: string | undefined,
): { ok: true; address: string } | { ok: false; message: string } {
  if (chain === "evm") {
    if (!addressFlag) return { ok: false, message: "--address is required for --chain evm" }
    return { ok: true, address: addressFlag }
  }
  let secret: Uint8Array
  try {
    secret = parseSolanaSecret(privateKey)
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  if (secret.length !== 64) {
    return { ok: false, message: `Invalid Solana private key: expected 64 bytes, got ${secret.length}` }
  }
  const derived = base58.encode(secret.slice(32))
  if (addressFlag !== undefined && addressFlag !== derived) {
    return {
      ok: false,
      message: `--address does not match this private key (the key derives ${derived}). Refusing to import a mismatched pair.`,
    }
  }
  return { ok: true, address: derived }
}

export async function walletsImport(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, apiUrl, json } = ctx
  const parsed = parseArgs(args, {
    valueFlags: ["--chain", "--address", "--label", "--key-file", "--signer-out"],
    pathFlags: ["--key-file", "--signer-out"],
  })
  if ("error" in parsed) {
    writeUsageFailure(deps, parsed.error, json)
    return 2
  }
  if (parsed.positionals.length > 0) {
    writeUsageFailure(deps, `Unexpected argument: ${parsed.positionals[0]}`, json)
    return 2
  }
  // Every missing requirement at once. Reporting them one per invocation makes the caller
  // rediscover the command by trial: the 2026-08-19 import took three runs to learn --chain and
  // then --address. An agent relaying this to a human pays that cost twice over.
  const chainFlag = parsed.values["--chain"]
  const chainValid = chainFlag === "solana" || chainFlag === "evm"
  const missing: string[] = []
  if (!chainValid) missing.push("--chain <solana|evm>")
  // Required for EVM only: a Solana secret embeds its own public key, so the address is derived.
  // Checked before the key prompt so nobody types a private key and then learns a flag is absent.
  if (chainFlag === "evm" && parsed.values["--address"] === undefined) missing.push("--address <0x...>")
  if (missing.length > 0) {
    if (json) {
      deps.stderr.write(`Missing required: ${missing.join(", ")}\n`)
      deps.stderr.write(`Example: candle wallets import --chain evm --address 0xYourWallet --api-url ${apiUrl}\n`)
    } else
      writeScreenMessage(
        deps,
        `Missing required: ${missing.join(", ")}`,
        `Run: candle wallets import --chain evm --address 0xYourWallet --api-url ${apiUrl}`,
      )
    return 2
  }
  const chain: WalletChain = chainFlag as WalletChain

  await printIdentity(ctx)

  // Everything local happens BEFORE any network call: key material, decode, address derivation.
  // A typo'd key or mismatched address must never cost an init round trip, and must never leave
  // this process in any form.
  const material = await resolveKeyMaterial(parsed.values["--key-file"], chain, ctx)
  if (!material.ok) {
    writeLocalFailure(deps, { code: "KEY_INPUT_FAILED", message: material.message }, json)
    return 1
  }
  const resolvedAddress = resolveImportAddress(chain, material.privateKey, parsed.values["--address"])
  if (!resolvedAddress.ok) {
    writeLocalFailure(deps, { code: "KEY_INPUT_FAILED", message: resolvedAddress.message }, json)
    return 1
  }
  const address = resolvedAddress.address

  const apiKey = await resolveApiKey(deps, ctx.profile)
  if (!apiKey) {
    writeLocalFailure(
      deps,
      { code: "NO_API_KEY", message: "No API key available.", suggestion: "Run: candle keys create" },
      json,
    )
    return 1
  }

  const flow = await runImportFlow({
    chain,
    address,
    privateKey: material.privateKey,
    ...(parsed.values["--label"] !== undefined ? { label: parsed.values["--label"] } : {}),
    apiKey,
    apiUrl,
    deps,
  })
  if (!flow.ok) {
    const failure = flow.failure
    if (failure.kind === "api") {
      writeFailure(deps, failure.response, { apiUrl, authType: "key" }, json)
      return 1
    }
    if (failure.kind === "signer-store") {
      writeLocalFailure(
        deps,
        {
          code: "SIGNER_STORE_FAILED",
          message: `Could not store the new signer in the ${deps.backend} store: ${failure.error instanceof Error ? failure.error.message : failure.error}`,
          suggestion: "Nothing was imported. Unlock the store (or fix the error above) and run the command again.",
        },
        json,
      )
      return 1
    }
    writeLocalFailure(
      deps,
      {
        code: "SIGNER_COMMIT_FAILED",
        message:
          `Wallet ${failure.walletId} was imported, but its signer could not be stored under the wallet's own ` +
          `ref: ${failure.error instanceof Error ? failure.error.message : failure.error}`,
        suggestion:
          `The signer is not lost: it is in the ${deps.backend} store under "${failure.pendingRef}". Copy it to ` +
          `"${walletSignerRef(failure.walletId)}", or revoke the wallet with: candle wallets revoke ${failure.walletId}`,
      },
      json,
    )
    return 1
  }
  const result = flow.submitted

  const signerOut = parsed.values["--signer-out"]
  // `wallets import` never imports onto a key signer, so a per-wallet signer always exists here.
  if (signerOut !== undefined && flow.signerPrivateKeyPem !== null) {
    try {
      await deps.writeFile(signerOut, flow.signerPrivateKeyPem)
    } catch (error) {
      // The import itself succeeded and the keychain holds the signer; report the export
      // failure without failing the command, and say where the signer still lives.
      if (json)
        deps.stderr.write(
          `Warning: could not write --signer-out (${error instanceof Error ? error.message : error}); the signer is stored in the ${deps.backend} store\n`,
        )
      else
        notice(
          deps,
          "stderr",
          "warning",
          `Could not write --signer-out (${error instanceof Error ? error.message : error}); the signer is stored in the ${deps.backend} store`,
        )
    }
  }

  // Read the wallet back from the account it was supposed to land on, BEFORE reporting success.
  //
  // On 2026-08-19 this command printed a wallet id and a stored signer for an EVM import that
  // never appeared on the agent's account: the credentials in the keychain belonged to a
  // different Candle login, so the row was created under someone else. Nothing in the output
  // named an account, so a wrong-account import was indistinguishable from a right one, and it
  // took a database query to find out. Trusting our own POST is what made that invisible.
  const verification = await verifyImportLanded({ id: result.id, apiKey, apiUrl, ctx })
  if (verification.status === "missing") {
    writeLocalFailure(
      deps,
      {
        code: "IMPORT_NOT_VISIBLE",
        message:
          `The server accepted the import (wallet id ${result.id}) but it is not on the account these ` +
          `credentials belong to${verification.account !== undefined ? ` (${verification.account})` : ""}. ` +
          `That usually means the CLI is logged in as a different Candle account than you expect. ` +
          `Run: candle doctor --api-url ${apiUrl}`,
      },
      json,
    )
    return 1
  }

  if (json) {
    deps.stdout.write(
      `${JSON.stringify({
        id: result.id,
        address: result.address,
        chain: result.chain,
        privyWalletId: result.privyWalletId,
        account: verification.account,
        apiUrl,
        signerStore: deps.backend,
        verified: verification.status === "verified",
        ...(signerOut !== undefined ? { signerOut } : {}),
      })}\n`,
    )
    return 0
  }

  writeSuccess(deps, "stdout", `Imported ${result.chain} wallet`)
  // The account and host lead, because they are the two facts that were missing when this went
  // wrong, and the only two the caller cannot check from the rest of this output.
  writeFields(deps, "stdout", [
    ["Account", verification.account],
    ["API", apiUrl],
    ["Address", result.address],
    ["Wallet id", result.id],
    ["Privy wallet id", result.privyWalletId],
  ])
  if (signerOut !== undefined) {
    writeFields(deps, "stdout", [["Signer key", `exported to ${signerOut} (and in the ${deps.backend} store)`]])
    notice(
      deps,
      "stdout",
      "warning",
      `Back up ${signerOut}: trades from this wallet sign with it, and it cannot be re-downloaded.`,
    )
  } else {
    // Previously this said "stored in the keychain" and then "keep the signer key", which asks
    // for an action against something the caller was never handed.
    writeFields(deps, "stdout", [["Signer key", `stored in your ${deps.backend} store; nothing to save by hand`]])
  }
  if (verification.status === "unchecked") {
    notice(
      deps,
      "stdout",
      "warning",
      `Could not read the wallet back to confirm which account it landed on. Run:\ncandle wallets --api-url ${apiUrl}`,
    )
  }
  return 0
}

/**
 * Confirm an imported wallet is visible on the account the calling credentials belong to.
 *
 * Three outcomes, deliberately distinct: "verified" (the row is there), "missing" (the account
 * answered and the wallet is NOT in it, which is a real failure and the case this exists for),
 * and "unchecked" (the read itself failed, which is not evidence of anything and must never fail
 * an import that already succeeded).
 */
async function verifyImportLanded(args: {
  id: string
  apiKey: string
  apiUrl: string
  ctx: CommandContext
}): Promise<{ status: "verified" | "missing" | "unchecked"; account?: string }> {
  const { deps } = args.ctx
  // Reads the END of the list, never just the first page, through the same walker the listing
  // uses. The list serves 20 rows by default, active rows first in insertion order, so a freshly
  // imported wallet is always the LAST active row -- which put every import past an account's
  // 20th onto page 2, where the old single-page read could not see it. That fired a false
  // IMPORT_NOT_VISIBLE on a healthy import, and the "account these credentials belong to" it
  // printed came from page one of the caller's own list, so the message named the very account
  // the wallet was on.
  const read = await readAllLinkedWallets({ apiKey: args.apiKey, apiUrl: args.apiUrl, deps })
  if (!read.ok) return { status: "unchecked" }
  const { rows, account, incomplete } = read.listing
  const found = rows.some((row) => row._id === args.id)
  const withAccount = account !== undefined ? { account } : {}
  if (found) return { status: "verified", ...withAccount }
  // A list that stopped short is not evidence of absence. Reporting "missing" off a truncated
  // read would print the wrong-account refusal for a wallet that is simply on a page nobody
  // reached -- the same silent truncation in a second costume.
  if (incomplete !== undefined) return { status: "unchecked", ...withAccount }
  return { status: "missing", ...withAccount }
}

export async function walletsRevoke(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, apiUrl, json } = ctx
  const parsed = parseArgs(args, {})
  if ("error" in parsed) {
    writeUsageFailure(deps, parsed.error, json)
    return 2
  }
  const [walletId, extra] = parsed.positionals
  if (!walletId || extra !== undefined) {
    deps.stderr.write("Usage: candle wallets revoke <wallet-id>\n")
    return 2
  }

  await printIdentity(ctx)

  const apiKey = await resolveApiKey(deps, ctx.profile)
  if (!apiKey) {
    writeLocalFailure(
      deps,
      { code: "NO_API_KEY", message: "No API key available.", suggestion: "Run: candle keys create" },
      json,
    )
    return 1
  }

  const result = await apiRequest(`/api/v1/agent/wallets/${encodeURIComponent(walletId)}`, {
    method: "DELETE",
    auth: "key",
    credentials: { apiKey },
    apiUrl,
    fetch: deps.fetch,
    env: deps.env,
  })
  if (!result.ok) {
    writeFailure(deps, result, { apiUrl, authType: "key" }, json)
    return 1
  }

  // Ember Phase 0 (BE-93): the API now answers with a typed lifecycle state. `quarantined` means
  // Privy READ BACK an empty policy still attached to the wallet: the stop is verified. Anything
  // else (`disable-pending`, or an older API that sent only `success: true`) means the stop was
  // accepted at Candle but remote enforcement is unconfirmed, and this command must say so and
  // exit non-zero (3, the pending code) rather than print "Revoked" and exit 0.
  const outcome = readDisableOutcome(result.body)

  // Best-effort cleanup of the stored signer, but ONLY once the stop is verified: while the remote
  // side is unconfirmed the signer is still the operator's evidence of what was registered, and
  // deleting it is hygiene the contract defers until reconciliation (SC-11: "local deletion is
  // hygiene, not revocation evidence").
  if (outcome.complete) {
    try {
      await deps.store.delete(walletSignerRef(walletId))
    } catch {
      // The revoke succeeded; a stale signer entry is harmless.
    }
  }

  if (json) {
    deps.stdout.write(`${JSON.stringify({ revoked: walletId, ...(result.body as object) })}\n`)
    return outcome.complete ? 0 : 3
  }
  if (outcome.complete) {
    notice(
      deps,
      "stdout",
      "note",
      outcome.remoteAuthority === "none"
        ? `Revoked linked wallet ${walletId} (attribution-only link; no agent signer to neutralize).\n`
        : `Revoked linked wallet ${walletId}. Remote signing denial verified; the wallet is quarantined.\n`,
    )
    return 0
  }
  notice(
    deps,
    "stdout",
    "warning",
    `Agent trading stopped at Candle for ${walletId}. Remote policy verification is pending` +
      `${outcome.reasonCode ? ` (${outcome.reasonCode})` : ""}.\n` +
      `Funds remain in the wallet and its TEE signing authority may still be active. Re-run:\ncandle wallets revoke ${walletId}`,
  )
  return 3
}

/**
 * The typed disable body (apps/api DELETE /wallets/:id, Ember Phase 0). Defensive on purpose: an
 * older API answers `{ success: true, policyNeutralized?: boolean }` with no `state`, and that
 * must read as UNVERIFIED (pending), not as complete -- the whole point of the typed state is that
 * a bare 200 is not evidence.
 */
export function readDisableOutcome(body: unknown): {
  complete: boolean
  state: string
  remoteAuthority: string
  reasonCode?: string
} {
  const record = body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {}
  const state = typeof record.state === "string" ? record.state : "unknown"
  const remoteAuthority = typeof record.remoteAuthority === "string" ? record.remoteAuthority : "unknown"
  const reasonCode = typeof record.reasonCode === "string" ? record.reasonCode : undefined
  const complete = record.complete === true && state === "quarantined"
  return { complete, state, remoteAuthority, ...(reasonCode !== undefined ? { reasonCode } : {}) }
}
