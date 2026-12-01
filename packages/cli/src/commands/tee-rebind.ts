/**
 * `candle tee rebind` and `candle tee rebinds` (BE-303, spec
 * docs/superpowers/specs/2026-09-23-tee-wallet-rebind-design.md, D7 and D10): move promoted TEE
 * wallets to another API key on this account, and read the account's rebind history.
 *
 * Both take the device token, the owner's CLI credential for key management (`keysAuth` on the
 * API side). Neither opens the vault (D9): a rebind needs no custody, and requiring an unlock
 * would make the operator produce a factor to change a server-side authorization. The server
 * resolves every selector against the caller's own TEE rows, so no API key is needed either.
 *
 * `tee rebind` is preview, screen, `confirm`, commit. The commit sends exactly the ids and
 * bindings the preview showed (`expect`, a compare-and-swap on the server), never the selectors,
 * so a label edited after the preview cannot change what is committed. The typed `confirm` is
 * the same rule as `vault promote` (trimmed, case-insensitive, one attempt); it is not a security
 * boundary, the API is, but it stops a scripted or mistaken run on an owner's machine.
 */
import { parseArgs } from "../args"
import { type ApiResult, apiRequest } from "../client"
import type { CommandContext } from "../deps"
import { resolveDeviceToken } from "../deps"
import { writeFields, writeTable } from "../human-output"
import {
  activeSigner,
  confirmSignerPin,
  errorDetails,
  localSignerFor,
  type PinFailure,
  readSigner,
  type SignerView,
  signOwnerChange,
} from "../key-signers"
import { notice, terminalStyle } from "../presentation"
import { apiKeyPrefix, candleEnvironment, effectiveProfileFields, printIdentity } from "../profiles"
import { errorEnvelope, formatTime, renderTable, writeLocalFailure, writeUsageFailure } from "../render"
import { walletSignerRef } from "../secret-store"
import { CONFIRM_WORD, shortAddress } from "../vault/promote-support"
import { keySignerPhrase, ownerOf, recoveryLine, repairLine, type WalletOwner } from "../wallet-owner"
import { type KeyRow, labelCell } from "./keys"
import { refuseEnvPassphrase } from "./tee"

const REBIND_PATH = "/api/v1/agent/tee-wallets/rebind"
const REBINDS_PATH = "/api/v1/agent/tee-wallets/rebinds"
const KEYS_PATH = "/api/v1/agent/keys"

const USAGE_REBIND = "Usage: candle tee rebind <wallet...> --to-key <prefix|label> [--label-prefix <p>] [--json]"
const USAGE_REBINDS = "Usage: candle tee rebinds [wallet] [--json]"

/**
 * The one precondition both commands share: the device token, not an API key. `vault promote
 * --to-key` (BE-322) refuses with the same envelope before its unlock, since its rebind is this one.
 */
export const DEVICE_TOKEN_REQUIRED = {
  code: "DEVICE_TOKEN_REQUIRED",
  message: "Moving a TEE wallet needs the device token, the owner's credential; an API key cannot do it.",
  suggestion: "Run: candle auth login",
}

/** A key's 8-character prefix, as `keys list` prints it and as the server names it. */
const KEY_PREFIX_RE = /^[A-Za-z0-9_-]{8}$/

export interface RebindPreviewRow {
  id: string
  address: string
  label: string | null
  fromKeyPrefix: string
  allowLaunch: boolean
  /** Which quote pair the wallet trades. Absent from an older API, which means Solana. */
  chain?: "solana" | "evm"
  auditId?: string
}

export interface RebindResponse {
  success: true
  dryRun: boolean
  toKey: {
    keyPrefix: string
    label: string | null
    paused: boolean
    walletScope: "all" | "selected"
    tradeReady: { sol: boolean; usdc: boolean }
    /** ETH/USDG readiness for a Hood wallet. Absent from an older API. */
    hoodTradeReady?: { eth: boolean; usdg: boolean }
    /** The raw caps set to zero. */
    missingCaps: string[]
    launchScope: boolean
    /** Key signers (5.5): the target's active signer, or null. Absent from an older API. */
    signer?: { fingerprint: string; spkiSha256: string } | null
  }
  rebound: RebindPreviewRow[]
  unchanged: Array<{ id: string; address: string; label: string | null }>
  /** SWAR-136 F1: each named wallet's real owner, on a preview. Absent from an API that predates it. */
  owners?: Record<string, unknown>
  /**
   * Key signers (5.5), when the target has an active signer. The preview names the wallets whose
   * owner changes with the binding, and the owner each holds now; the commit reports which owner
   * changes were forwarded and which Privy already showed.
   */
  ownerChange?: {
    signerQuorumId: string
    wallets?: Array<{ id: string; privyWalletId: string; signerQuorumId: string | null }>
    forwarded?: string[]
    alreadyOwned?: string[]
  } | null
  /** The Privy app id the owner changes sign over, on a preview that names any. */
  privyAppId?: string | null
}

/**
 * The screen's wording for the quote assets a key cannot trade (D7). Only an explicit raw cap of
 * zero stops one; a missing cap or `txLimit` is unlimited. The pair is the chain's own quotes:
 * SOL/USDC, or ETH/USDG for a Hood wallet. With both at zero it is one line naming both: saying of
 * each that the other one "can trade" would claim more than the line checked.
 */
export function capWarnings(
  keyPrefix: string,
  [a, b]: [{ ready: boolean; asset: string }, { ready: boolean; asset: string }],
): string[] {
  if (!a.ready && !b.ready) {
    return [
      `Warning: key ${keyPrefix} has ${a.asset} and ${b.asset} caps of 0; it cannot trade ${a.asset}-quoted or ${b.asset}-quoted swaps until they are raised.`,
    ]
  }
  for (const { ready, asset } of [a, b]) {
    if (!ready) {
      // Read aloud: "an ETH", but "a SOL", "a USDC", "a USDG".
      const article = asset === "ETH" ? "an" : "a"
      return [
        `Warning: key ${keyPrefix} has ${article} ${asset} cap of 0; it cannot trade ${asset}-quoted swaps until the cap is raised.`,
      ]
    }
  }
  return []
}

/**
 * The rebind screen's cap lines: the Solana pair when a moving wallet is a Solana one, the Hood
 * pair when one is a Hood (EVM) one, both for a mixed batch. A row without `chain` comes from an
 * older API and is read as Solana, as the screen always did; an older API without
 * `hoodTradeReady` prints no Hood lines rather than guess.
 */
export function rebindCapWarnings(toKey: RebindResponse["toKey"], rows: RebindPreviewRow[]): string[] {
  const hood = toKey.hoodTradeReady
  return [
    ...(rows.some((row) => row.chain !== "evm")
      ? capWarnings(toKey.keyPrefix, [
          { ready: toKey.tradeReady.sol, asset: "SOL" },
          { ready: toKey.tradeReady.usdc, asset: "USDC" },
        ])
      : []),
    ...(hood !== undefined && rows.some((row) => row.chain === "evm")
      ? capWarnings(toKey.keyPrefix, [
          { ready: hood.eth, asset: "ETH" },
          { ready: hood.usdg, asset: "USDG" },
        ])
      : []),
  ]
}

/**
 * The launch warning: the target lacks `launch:write`, so no moved wallet can launch under it (D5).
 * `allowLaunch` no longer matters, so every moved TEE wallet is named.
 */
export function launchWarning(
  keyPrefix: string,
  toKey: RebindResponse["toKey"],
  rows: RebindPreviewRow[],
): string | null {
  if (toKey.launchScope) return null
  if (rows.length === 0) return null
  const wallets = rows.map((row) => row.label ?? shortAddress(row.address))
  return `Warning: key ${keyPrefix} lacks launch:write, so it cannot launch from ${wallets.join(", ")}.`
}

/** The pin refusal's "what did not happen" sentence for an owner-changing rebind (D3). */
export const REBIND_NOTHING_PINNED = "Nothing was signed, nothing moved and nothing was pinned."

export const RELAY_SIGNER_LINE =
  "The relay signer does not move: trade these wallets from the machine that promoted them."

/**
 * The owner lines for a binding-only rebind (the target has no signer, so no owner changes; spec
 * 5.5 and the BE-419 PASS note). A wallet on a key signer stays owned by it and trades from the
 * machine holding THAT signer, not "the machine that promoted it". With the server's `owners`
 * (SWAR-136 F1) each wallet is named by what owns it NOW, so a wallet lent C to G to L and back to
 * C is named by L's signer, not by C's. Without them (an older API) each source key is read and its
 * wallets are named by what that key's signer owns. Only per-wallet owners get RELAY_SIGNER_LINE.
 */
export async function ownerLines(
  ctx: CommandContext,
  deviceToken: string,
  rows: Array<{ id: string; address: string; label: string | null; fromKeyPrefix: string }>,
  owners?: Record<string, unknown>,
): Promise<string[]> {
  const lines: string[] = []
  let legacy = false
  const name = (row: (typeof rows)[number]) => row.label ?? shortAddress(row.address)
  const plain = (list: typeof rows) => list.map(name).join(", ")
  const stays = (list: typeof rows) => `stay${list.length === 1 ? "s" : ""}`
  const it = (list: typeof rows) => (list.length === 1 ? "it" : "them")
  const known = rows.filter((row) => ownerOf({ owner: owners?.[row.id] }) !== undefined)
  const unread = rows.filter((row) => !known.includes(row))

  // Group by the owner's phrase, so wallets with the same owner share one line.
  const groups = new Map<string, typeof rows>()
  for (const row of known) {
    const owner = ownerOf({ owner: owners?.[row.id] }) as WalletOwner
    if (owner.kind === "per-wallet") {
      legacy = true
      continue
    }
    const key =
      owner.kind === "unknown"
        ? "unknown"
        : owner.state === "active"
          ? `${keySignerPhrase(owner)}`
          : owner.state === "superseded"
            ? `a previous signer of key ${owner.keyPrefix}`
            : `${keySignerPhrase(owner)} (the key is revoked)`
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  for (const [phrase, list] of groups) {
    if (phrase === "unknown") {
      lines.push(`Candle cannot tell which signer owns ${plain(list)}.`)
      continue
    }
    lines.push(
      `${plain(list)} ${stays(list)} owned by ${phrase}: trade ${it(list)} from the machine that holds that signer.`,
    )
  }

  const byKey = new Map<string, typeof rows>()
  for (const row of unread) byKey.set(row.fromKeyPrefix, [...(byKey.get(row.fromKeyPrefix) ?? []), row])
  for (const [fromKeyPrefix, keyRows] of byKey) {
    const read = await readSigner(ctx, fromKeyPrefix, { deviceToken })
    const view = read.ok ? (read.body as SignerView) : null
    const active = view !== null ? activeSigner(view) : null
    const onSigner = new Set(view?.wallets?.onSigner?.map((w) => w.id) ?? [])
    const moving = new Set(view?.wallets?.moving?.map((w) => w.id) ?? [])
    const onActive = keyRows.filter((row) => onSigner.has(row.id))
    const onPrevious = keyRows.filter((row) => moving.has(row.id))
    if (onActive.length > 0 && active !== null) {
      lines.push(
        `${plain(onActive)} ${stays(onActive)} owned by key ${fromKeyPrefix}'s signer ${active.fingerprint}: trade ${it(onActive)} from the machine that holds that signer.`,
      )
    }
    if (onPrevious.length > 0) {
      lines.push(
        `${plain(onPrevious)} ${stays(onPrevious)} owned by a previous signer of key ${fromKeyPrefix}: trade ${it(onPrevious)} from the machine that holds that signer.`,
      )
    }
    if (keyRows.length > onActive.length + onPrevious.length) legacy = true
  }
  if (legacy) lines.push(RELAY_SIGNER_LINE)
  return lines
}

/**
 * Where a wallet's current owner is, for a refusal that has to send the operator to that machine
 * (5.5: "names the machine that holds the current owner"). With the server's `owner` the answer
 * follows it: a key signer's machine, or "the machine that promoted it" ONLY for a per-wallet
 * owner. Without it (an older API), `ownerId` is the owner Privy or the row reports and the source
 * key is read with the device token.
 */
export async function ownerMachine(
  ctx: CommandContext,
  deviceToken: string,
  wallet: { id: string; fromKeyPrefix?: string; ownerId: string | null; owner?: unknown },
): Promise<string> {
  const owner = ownerOf(wallet)
  if (owner !== undefined) {
    if (owner.kind === "key-signer") {
      return owner.state === "active"
        ? `the machine that holds ${keySignerPhrase(owner)}`
        : `the machine that holds a previous signer of key ${owner.keyPrefix}`
    }
    if (owner.kind === "per-wallet") return "the machine that promoted it (its per-wallet signer)"
    return "a machine Candle cannot name (it cannot tell which signer owns this wallet)"
  }
  if (wallet.fromKeyPrefix !== undefined) {
    const read = await readSigner(ctx, wallet.fromKeyPrefix, { deviceToken })
    if (read.ok) {
      const view = read.body as SignerView
      const active = activeSigner(view)
      if (active !== null && wallet.ownerId !== null && active.signerQuorumId === wallet.ownerId) {
        return `the machine that holds key ${wallet.fromKeyPrefix}'s signer ${active.fingerprint}`
      }
      if (view.wallets?.moving?.some((w) => w.id === wallet.id)) {
        return `the machine that holds a previous signer of key ${wallet.fromKeyPrefix}`
      }
    }
  }
  return "the machine that promoted it (its per-wallet signer)"
}

export interface OwnerSigning {
  /** Wallet id to the relay request the commit's `owner` carries. */
  owner: Record<string, { body: { owner_id: string }; authorizationSignature: string }>
  /** Wallet ids signed with a legacy per-wallet signer: their slot is deleted once the owner moved. */
  legacy: string[]
}

/**
 * Signs each owner change a rebind needs with the local signer that owns the wallet now (5.3's
 * rule). `null` in `missing` for every wallet this machine holds no signer for: nothing is sent
 * then, and the caller names where that owner is.
 */
export async function signOwnerChanges(
  ctx: CommandContext,
  wallets: Array<{ walletId: string; privyWalletId: string; ownerId: string | null }>,
  target: { signerQuorumId: string; appId: string },
): Promise<
  { ok: true; signing: OwnerSigning } | { ok: false; missing: Array<{ walletId: string; ownerId: string | null }> }
> {
  const signing: OwnerSigning = { owner: {}, legacy: [] }
  const missing: Array<{ walletId: string; ownerId: string | null }> = []
  for (const wallet of wallets) {
    const signer = await localSignerFor(ctx.deps, wallet.walletId, wallet.ownerId)
    if (signer === null) {
      missing.push({ walletId: wallet.walletId, ownerId: wallet.ownerId })
      continue
    }
    signing.owner[wallet.walletId] = signOwnerChange(signer.pem, {
      privyWalletId: wallet.privyWalletId,
      ownerId: target.signerQuorumId,
      appId: target.appId,
    })
    if (signer.kind === "legacy") signing.legacy.push(wallet.walletId)
  }
  return missing.length > 0 ? { ok: false, missing } : { ok: true, signing }
}

/**
 * The refusal when the signer a commit would sign to is not the one the operator confirmed (D3).
 * The rebind commit carries no server-side pin, so the CLI holds the line: nothing is signed.
 */
export function signerChangedFailure(keyPrefix: string, now: string | undefined): PinFailure {
  return {
    code: "KEY_SIGNER_CHANGED",
    message: `Key ${keyPrefix}'s signer is not the one you confirmed${now !== undefined ? `; the server now names ${now}` : ""}. Nothing was signed and nothing moved.`,
    suggestion:
      "Read the key's full fingerprint on the trading machine, then run the same command again; it asks for the full fingerprint.",
  }
}

/**
 * BE-4315: CLI-local code. The commit's approved owner confirm was spent on a
 * KEY_SIGNER_SIGNATURE_REQUIRED, so the CLI stopped instead of asking for a second approval.
 */
export const REBIND_CONFIRM_SPENT = "REBIND_CONFIRM_SPENT"
/**
 * BE-4315: CLI-local code. The approved resend was refused BEFORE the server used the approval
 * (the wallets' owners changed while it was pending), so the CLI stopped instead of minting another.
 */
export const REBIND_OWNERS_CHANGED = "REBIND_OWNERS_CHANGED"

/**
 * A rebind commit onto a key that may have an active signer (5.5). The commit goes first with no
 * `owner`: the server GETs each wallet, so one whose owner change already landed (a lost record)
 * completes from the GET with no new signature. When the server answers
 * KEY_SIGNER_SIGNATURE_REQUIRED, it names the wallets that still need one and the owner Privy
 * shows for each; those are signed here and the commit is sent once more with `owner`. After a
 * success, a legacy per-wallet slot used to sign is deleted: the read-back showed the new owner.
 *
 * `signerSpkiSha256` is the full hash of the target signer the operator confirmed against the pin
 * (D3), or null when none was. The owner changes are signed only to a signer with exactly that
 * hash: a different one (approved after the pin) or none confirmed refuses KEY_SIGNER_CHANGED and
 * signs nothing.
 */
export async function commitRebind(
  ctx: CommandContext,
  deviceToken: string,
  body: { toKeyPrefix: string; walletIds: string[]; expect: Record<string, string> },
  opts: {
    appId: string | null | undefined
    fromKeyPrefixes: Record<string, string>
    signerSpkiSha256: string | null
    /** The preview's `owners` (F1), so a missing-signer refusal names the real owner. */
    owners?: Record<string, unknown>
  },
): Promise<
  | { ok: true; result: ApiResult & { ok: true }; signed: string[] }
  | { ok: false; result: Extract<ApiResult, { ok: false }> }
  | { ok: false; missing: Array<{ walletId: string; ownerId: string | null; where: string }> }
  | { ok: false; changed: PinFailure }
> {
  const first = await postRebind(ctx, deviceToken, body)
  if (first.ok) return { ok: true, result: first, signed: [] }
  if (first.code !== "KEY_SIGNER_SIGNATURE_REQUIRED") return { ok: false, result: first }
  // BE-4315: the owner already approved this commit and the server spent that approval before it
  // asked for the owner signatures (an API older than BE-4315). The signed request would be a
  // different request needing a second approval, which reads as a loop. Stop and say so.
  if (first.ownerConfirmed === "spent") {
    return {
      ok: false,
      result: {
        ...first,
        code: REBIND_CONFIRM_SPENT,
        message:
          "Approved, but the server then asked for the wallets' owner signatures, which would need a second approval; nothing changed and nothing more was sent.",
      },
    }
  }
  // A current API refused before using the approval: an owner changed while it was pending.
  if (first.ownerConfirmed === "unspent") {
    return {
      ok: false,
      result: {
        ...first,
        code: REBIND_OWNERS_CHANGED,
        message:
          "Approved, but a wallet's owner changed while the approval was pending, so the server refused before using it; nothing changed and nothing more was sent.",
      },
    }
  }
  const details = errorDetails(first)
  const owners = Array.isArray(details.owners)
    ? (details.owners as Array<{ walletId: string; privyWalletId: string; ownerId: string | null }>)
    : []
  const keySigner = (details.keySigner ?? {}) as {
    signerQuorumId?: unknown
    spkiSha256?: unknown
    fingerprint?: unknown
  }
  const quorum = keySigner.signerQuorumId
  if (opts.signerSpkiSha256 === null || keySigner.spkiSha256 !== opts.signerSpkiSha256) {
    return {
      ok: false,
      changed: signerChangedFailure(
        body.toKeyPrefix,
        typeof keySigner.fingerprint === "string" ? keySigner.fingerprint : undefined,
      ),
    }
  }
  if (owners.length === 0 || typeof quorum !== "string" || !opts.appId) return { ok: false, result: first }
  const signed = await signOwnerChanges(ctx, owners, { signerQuorumId: quorum, appId: opts.appId })
  if (!signed.ok) {
    const missing: Array<{ walletId: string; ownerId: string | null; where: string }> = []
    for (const wallet of signed.missing) {
      missing.push({
        ...wallet,
        where: await ownerMachine(ctx, deviceToken, {
          id: wallet.walletId,
          fromKeyPrefix: opts.fromKeyPrefixes[wallet.walletId],
          ownerId: wallet.ownerId,
          owner: opts.owners?.[wallet.walletId],
        }),
      })
    }
    return { ok: false, missing }
  }
  const second = await postRebind(ctx, deviceToken, { ...body, owner: signed.signing.owner })
  if (!second.ok) return { ok: false, result: second }
  const moved = new Set([
    ...(((second.body as RebindResponse).ownerChange?.forwarded as string[] | undefined) ?? []),
    ...(((second.body as RebindResponse).ownerChange?.alreadyOwned as string[] | undefined) ?? []),
  ])
  for (const walletId of signed.signing.legacy) {
    if (moved.has(walletId)) await ctx.deps.store.delete(walletSignerRef(walletId)).catch(() => {})
  }
  return { ok: true, result: second, signed: Object.keys(signed.signing.owner) }
}

/** The refusal when this machine holds no signer for a wallet whose owner must change (5.5). */
export function missingSignerFailure(missing: Array<{ walletId: string; where: string }>): {
  code: string
  message: string
  suggestion: string
} {
  return {
    code: "KEY_SIGNER_SIGNATURE_REQUIRED",
    message: `The target key has a signer, so the owner of ${missing.length === 1 ? "this wallet" : "these wallets"} must change with the binding, and this machine does not hold the current owner. Nothing changed.\n${missing
      .map((m) => `  ${m.walletId}: on ${m.where}`)
      .join("\n")}`,
    suggestion:
      "Run the same rebind on the machine named for each wallet. If that is a trading machine with no login, sign in there on a temporary profile for the move: https://docs.candle.tv/developers/cli-headless#moving-wallets-onto-a-key-that-has-a-signer",
  }
}

export interface RebindFailureDetails {
  code: string
  message: string
  suggestion?: string
  status: number
}

/**
 * The server's refusal, with the suggestion the spec gives each code (D7), as facts: `tee rebind`
 * writes them below, and `vault promote --to-key` (BE-322) folds them into its own report, where a
 * second envelope on stdout would break the one-document rule.
 */
export function rebindFailureDetails(
  result: Extract<ApiResult, { ok: false }>,
  context: { fromKeyPrefixes?: string[] },
): RebindFailureDetails {
  let code = result.code
  let message = result.message
  let suggestion: string | undefined
  if (result.status === 404 && result.code !== "REBIND_WALLET_INVALID") {
    code = "REBIND_UNSUPPORTED"
    message = "This Candle API does not support rebinding yet; nothing changed."
  } else if (result.code === "REBIND_BUILD_OPEN") {
    const retryAfter = (result.raw as { error?: { retryAfter?: unknown } } | null)?.error?.retryAfter
    const when = typeof retryAfter === "number" ? new Date(retryAfter).toLocaleString() : "the build window closes"
    const keys = context.fromKeyPrefixes ?? []
    const stop =
      keys.length === 1
        ? `Stop the agent on key ${keys[0]} (candle keys stop ${keys[0]})`
        : keys.length > 1
          ? `Stop the agents on keys ${keys.join(", ")} (candle keys stop <prefix>)`
          : "Stop the agent on the wallet's current key (candle keys stop <prefix>)"
    suggestion = `${stop}, then run this again after ${when}.`
  } else if (result.code === "REBIND_FORWARD_OPEN") {
    message = "A sign for these wallets is still in flight or not yet expired; nothing changed."
  } else if (result.code === "REBIND_RECONCILE_INCOMPLETE") {
    suggestion = "Run the same command again; nothing changed."
  } else if (result.code === "REBIND_STALE") {
    suggestion = "Run the command again; the preview will show the current binding."
  } else if (result.code === REBIND_CONFIRM_SPENT) {
    // Only an API without the BE-4315 fix answers this way, and against it every run spends another
    // approval and stops here; so the advice is to wait for the fix, never to repeat now.
    suggestion =
      "Do not run it again yet: this Candle API uses the approval before asking for the signatures, so each run would spend another approval and stop here. Once the API carries the BE-4315 fix (an unsigned rebind is refused before any approval), run the same command again and one approval finishes it."
  } else if (result.code === REBIND_OWNERS_CHANGED) {
    suggestion = "Run the same command again; the preview and the approval will cover the current owners."
  }
  return {
    code: code ?? `HTTP ${result.status}`,
    message,
    ...(suggestion !== undefined ? { suggestion } : {}),
    status: result.status,
  }
}

/**
 * The refusal, written like every other failure: the envelope on stdout under `--json`, one line
 * on stderr otherwise. Exit 1.
 */
function writeRebindFailure(
  ctx: CommandContext,
  result: Extract<ApiResult, { ok: false }>,
  context: { fromKeyPrefixes?: string[] },
): number {
  const { deps, apiUrl, json } = ctx
  const { code, message, suggestion } = rebindFailureDetails(result, context)
  const envelope = errorEnvelope({ ...result, code, message }, { apiUrl, authType: "device" })
  if (json) {
    deps.stdout.write(`${JSON.stringify({ ...envelope, ...(suggestion ? { suggestion } : {}) })}\n`)
  } else {
    writeLocalFailure(deps, { code, message, ...(suggestion ? { suggestion } : {}) }, false)
  }
  return 1
}

/** `GET /keys` with the device token, the read `keys list` makes: every key on this account. */
export async function listAccountKeys(ctx: CommandContext, deviceToken: string): Promise<ApiResult> {
  const { deps, apiUrl } = ctx
  return apiRequest(KEYS_PATH, {
    auth: "device",
    credentials: { deviceToken },
    apiUrl,
    fetch: deps.fetch,
    env: deps.env,
  })
}

/** One `POST /tee-wallets/rebind` with the device token: a preview (`dryRun: true`) or a commit. */
export async function postRebind(
  ctx: CommandContext,
  deviceToken: string,
  body: Record<string, unknown>,
): Promise<ApiResult> {
  const { deps, apiUrl } = ctx
  return apiRequest(REBIND_PATH, {
    method: "POST",
    body,
    auth: "device",
    credentials: { deviceToken },
    apiUrl,
    fetch: deps.fetch,
    env: deps.env,
  })
}

/**
 * `--to-key` (and `keys access <key>`, `keys update`, `keys limit`): a token is matched against
 * the non-revoked keys from `GET /keys` (the same device-token read `keys list` makes). An exact
 * prefix wins. An exact label wins when it is not also some other key's prefix, including a label
 * that happens to be 8 characters (`cov-main` is a label, not a prefix). When the list cannot be
 * read, an 8-character token is still sent as a prefix so a list outage does not block a prefix
 * the operator already copied. No match lists the labelled keys; more than one match is refused
 * with the prefixes listed. The server only ever receives a prefix.
 *
 * `opts.keys` (BE-322) is the listing when the caller has already made that read; `vault promote
 * --to-key` reads it once for the target checks it makes before its unlock, and resolves through
 * here so the two commands cannot drift on what a label means. The refusal is written here in
 * both cases, so the caller returns the exit code and nothing else.
 */
export async function resolveTargetKey(
  ctx: CommandContext,
  deviceToken: string,
  raw: string,
  opts: {
    keys?: KeyRow[]
    /** The refusal codes' prefix: `REBIND` here, `KEY_ACCESS` for `keys access` (BE-361). */
    codePrefix?: string
    /** How a failed `GET /keys` is written; the rebind envelope unless the caller names another. */
    writeListFailure?: (result: Extract<ApiResult, { ok: false }>) => number
  } = {},
): Promise<{ ok: true; keyPrefix: string; embeddedWallet?: KeyRow["embeddedWallet"] } | { ok: false; code: number }> {
  const { deps, json } = ctx
  const codePrefix = opts.codePrefix ?? "REBIND"
  const prefixShaped = KEY_PREFIX_RE.test(raw)
  let listed = opts.keys
  if (listed === undefined) {
    const result = await listAccountKeys(ctx, deviceToken)
    if (!result.ok) {
      // A prefix the operator copied still works when the account list cannot be read.
      if (prefixShaped) return { ok: true, keyPrefix: raw }
      return {
        ok: false,
        code: opts.writeListFailure ? opts.writeListFailure(result) : writeRebindFailure(ctx, result, {}),
      }
    }
    listed = (result.body as { keys?: KeyRow[] } | null)?.keys ?? []
  }
  const keys = listed.filter((key) => !key.revokedAt)
  if (prefixShaped) {
    const byPrefix = keys.find((key) => key.keyPrefix === raw)
    const byLabel = keys.filter((key) => key.label === raw && key.keyPrefix !== byPrefix?.keyPrefix)
    if (byPrefix && byLabel.length > 0) {
      const matches = [byPrefix, ...byLabel]
      writeLocalFailure(
        deps,
        {
          code: `${codePrefix}_KEY_AMBIGUOUS`,
          message: `${JSON.stringify(raw)} is a key prefix and also the name of another key; pass the prefix you mean.`,
          suggestion: `Matching prefixes: ${matches.map((key) => key.keyPrefix).join(", ")}`,
        },
        json,
      )
      return { ok: false, code: 1 }
    }
    if (byPrefix) return { ok: true, keyPrefix: byPrefix.keyPrefix, embeddedWallet: byPrefix.embeddedWallet }
    if (byLabel.length === 1) {
      const only = byLabel[0] as KeyRow
      return { ok: true, keyPrefix: only.keyPrefix, embeddedWallet: only.embeddedWallet }
    }
    if (byLabel.length > 1) {
      writeLocalFailure(
        deps,
        {
          code: `${codePrefix}_KEY_AMBIGUOUS`,
          message: `${byLabel.length} active keys are named ${JSON.stringify(raw)}; pass a prefix instead.`,
          suggestion: `Matching prefixes: ${byLabel.map((key) => key.keyPrefix).join(", ")}`,
        },
        json,
      )
      return { ok: false, code: 1 }
    }
    // Not on the list. The API reports a missing prefix; a stale list must not hide a real one.
    return { ok: true, keyPrefix: raw }
  }
  const matches = keys.filter((key) => key.label === raw)
  if (matches.length === 1) {
    const only = matches[0] as KeyRow
    return { ok: true, keyPrefix: only.keyPrefix, embeddedWallet: only.embeddedWallet }
  }
  if (matches.length === 0) {
    const labelled = keys.filter((key) => key.label).map((key) => `${key.keyPrefix} ${labelCell(key.label)}`)
    writeLocalFailure(
      deps,
      {
        code: `${codePrefix}_KEY_NOT_FOUND`,
        message: `No active key on this account is named ${JSON.stringify(raw)}.`,
        suggestion:
          labelled.length > 0
            ? `Named keys on this account:\n${labelled.map((line) => `  ${line}`).join("\n")}`
            : "No key on this account has a name; pass the key's 8-character prefix from: candle keys list",
      },
      json,
    )
    return { ok: false, code: 1 }
  }
  writeLocalFailure(
    deps,
    {
      code: `${codePrefix}_KEY_AMBIGUOUS`,
      message: `${matches.length} active keys are named ${JSON.stringify(raw)}; pass a prefix instead.`,
      suggestion: `Matching prefixes: ${matches.map((key) => key.keyPrefix).join(", ")}`,
    },
    json,
  )
  return { ok: false, code: 1 }
}

/** F3: every named wallet is already bound to the target, and at least one is owned elsewhere. */
export const REBIND_OWNER_ELSEWHERE = "REBIND_OWNER_ELSEWHERE"

/**
 * The wallets a preview shows as already bound to the target but owned by something a rebind
 * cannot change: onto a target with a signer, anything but that signer; onto one with none,
 * another key's signer. An owner the server did not name, or named `unknown`, is no claim.
 */
export function ownerElsewhere(shown: RebindResponse): Array<{ message: string; suggestion: string }> {
  const target = shown.toKey.keyPrefix
  const out: Array<{ message: string; suggestion: string }> = []
  for (const row of shown.unchanged) {
    const owner = ownerOf({ owner: shown.owners?.[row.id] })
    if (owner === undefined || owner.kind === "unknown") continue
    const ownedByTarget =
      owner.kind === "key-signer" &&
      owner.keyPrefix === target &&
      (shown.toKey.signer ? owner.state === "active" : true)
    if (ownedByTarget) continue
    // Per-wallet onto a target with no signer is today's state, and not this refusal.
    if (owner.kind === "per-wallet" && !shown.toKey.signer) continue
    // Another key's own previous signer, onto no signer, is still that key's: only a key-signer
    // of a different key (or of the target but not active, when it has a signer) is elsewhere.
    const name = row.label ?? shortAddress(row.address)
    const wallet = { id: row.id, label: row.label, address: row.address }
    let who: string
    let repair: string
    if (owner.kind === "key-signer" && owner.keyPrefix !== target) {
      who = `key ${owner.keyPrefix}'s signer`
      repair = repairLine(target, owner)
    } else if (owner.kind === "key-signer") {
      // The target's own signer, but not its active one: the owner is still a previous signer.
      who = `a previous signer of key ${owner.keyPrefix}`
      repair = `To trade it from here, run candle keys signer move ${target} on the machine that holds that previous signer.`
    } else {
      who = "its per-wallet signer"
      repair = `To trade it from here, run candle keys signer move ${target} on the machine that promoted it (its per-wallet signer).`
    }
    out.push({
      message: `${name} is already bound to ${target} but owned by ${who}. A rebind cannot change that. ${repair}`,
      suggestion: recoveryLine(wallet),
    })
  }
  return out
}

export async function teeRebind(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, apiUrl, json } = ctx
  if (!refuseEnvPassphrase(ctx)) return 1
  const parsed = parseArgs(args, { valueFlags: ["--to-key", "--label-prefix"], keyPrefixValueFlags: ["--to-key"] })
  if ("error" in parsed) {
    writeUsageFailure(deps, parsed.error, json)
    return 2
  }
  const toKey = parsed.values["--to-key"]
  const labelPrefix = parsed.values["--label-prefix"]
  if (!toKey) {
    writeUsageFailure(deps, `--to-key is required. ${USAGE_REBIND}`, json)
    return 2
  }
  if (parsed.positionals.length === 0 && labelPrefix === undefined) {
    writeUsageFailure(deps, `Name at least one wallet, or pass --label-prefix. ${USAGE_REBIND}`, json)
    return 2
  }

  await printIdentity(ctx)
  const deviceToken = await resolveDeviceToken(deps, ctx.profile)
  if (!deviceToken) {
    writeLocalFailure(deps, DEVICE_TOKEN_REQUIRED, json)
    return 1
  }
  // D7: a TTY, before the preview. No flag and no environment variable supplies `confirm`.
  if (!deps.isTTY.stdin || !deps.isTTY.stdout) {
    writeLocalFailure(
      deps,
      {
        code: "REBIND_REQUIRES_TTY",
        message: "candle tee rebind needs a terminal: the acknowledgement is typed, and nothing else supplies it.",
        suggestion: "Run it in an interactive shell; there is no flag and no environment variable for confirm.",
      },
      json,
    )
    return 1
  }

  const target = await resolveTargetKey(ctx, deviceToken, toKey)
  if (!target.ok) return target.code

  const call = (body: Record<string, unknown>) => postRebind(ctx, deviceToken, body)

  // Preview: every check the commit makes, nothing written.
  const preview = await call({
    dryRun: true,
    toKeyPrefix: target.keyPrefix,
    wallets: parsed.positionals,
    ...(labelPrefix !== undefined ? { labelPrefix } : {}),
  })
  if (!preview.ok) return writeRebindFailure(ctx, preview, {})
  const shown = preview.body as RebindResponse
  const moving = shown.rebound
  if (moving.length === 0) {
    // F3: "already bound" is not "nothing to move" when the owner is somewhere else. A rebind
    // changes the binding only, and cannot change that.
    const elsewhere = ownerElsewhere(shown)
    if (elsewhere.length > 0) {
      writeLocalFailure(
        deps,
        {
          code: REBIND_OWNER_ELSEWHERE,
          message: elsewhere.map((line) => line.message).join("\n"),
          suggestion: elsewhere.map((line) => line.suggestion).join("\n"),
        },
        json,
      )
      return 1
    }
    if (json) {
      deps.stdout.write(`${JSON.stringify({ ...shown, command: "tee rebind" })}\n`)
    } else {
      notice(
        deps,
        "stdout",
        "note",
        `Nothing to move: every named wallet is already bound to ${shown.toKey.keyPrefix}.\n`.trim(),
      )
    }
    return 0
  }

  // Key signers (5.5): onto a key with an active signer the owner changes with the binding, signed
  // here by the owner each wallet has now. Check this machine holds every one of those owners, and
  // the target's signer against the pin (D3), before the screen and before `confirm`. Onto a key
  // with none, the rebind stays binding-only, and each wallet is named by what still owns it.
  const targetSigner = shown.toKey.signer ?? null
  const ownerChanges = shown.ownerChange?.wallets ?? []
  const fromKeyPrefixes = Object.fromEntries(moving.map((row) => [row.id, row.fromKeyPrefix]))
  let ownerSection: string[]
  let pinnedSpkiSha256: string | null = null
  if (targetSigner !== null && shown.ownerChange) {
    const missing: Array<{ walletId: string; where: string }> = []
    for (const change of ownerChanges) {
      if ((await localSignerFor(deps, change.id, change.signerQuorumId)) !== null) continue
      missing.push({
        walletId: change.id,
        where: await ownerMachine(ctx, deviceToken, {
          id: change.id,
          fromKeyPrefix: fromKeyPrefixes[change.id],
          ownerId: change.signerQuorumId,
          owner: shown.owners?.[change.id],
        }),
      })
    }
    if (missing.length > 0) {
      writeLocalFailure(deps, missingSignerFailure(missing), json)
      return 1
    }
    const pinned = await confirmSignerPin(ctx, shown.toKey.keyPrefix, targetSigner, { nothing: REBIND_NOTHING_PINNED })
    if (!pinned.ok) {
      writeLocalFailure(deps, pinned.failure, json)
      return 1
    }
    pinnedSpkiSha256 = targetSigner.spkiSha256
    ownerSection =
      ownerChanges.length > 0
        ? [
            `The owner of ${ownerChanges.length === 1 ? "this wallet" : `these ${ownerChanges.length} wallets`} moves to key ${shown.toKey.keyPrefix}'s signer ${targetSigner.fingerprint}, signed here by the current owner. Afterwards ${ownerChanges.length === 1 ? "it trades" : "they trade"} from the machine that holds that signer.`,
            `The owner moves to key ${shown.toKey.keyPrefix}'s signer with the binding. Moving these wallets back to a key without a signer will not move the owner back; that needs the machine holding ${shown.toKey.keyPrefix}'s signer.`,
          ]
        : [
            `Already owned by key ${shown.toKey.keyPrefix}'s signer ${targetSigner.fingerprint}; only the binding moves.`,
          ]
  } else {
    ownerSection = await ownerLines(ctx, deviceToken, moving, shown.owners)
  }

  // The screen, on stderr, so `--json` stdout carries exactly one document (D7).
  const table = renderTable(
    ["line", "label", "address", "from", "allowLaunch"],
    moving.map((row, i) => [
      String(i + 1),
      labelCell(row.label ?? undefined),
      row.address,
      row.fromKeyPrefix,
      row.allowLaunch ? "yes" : "no",
    ]),
  )
  const config = await deps.readConfig()
  const fields = effectiveProfileFields(config, ctx.profile)
  const account = fields.account ? shortAddress(fields.account) : "unknown"
  const accountLine = fields.username ? `${fields.username}  (${account})` : account
  const environment = candleEnvironment(apiUrl) ?? "not a Candle host"
  const keyLabel = shown.toKey.label ? `  ${labelCell(shown.toKey.label)}` : ""
  const n = moving.length
  const screen = [
    table,
    ...(shown.unchanged.length > 0
      ? [
          `${shown.unchanged.length} already bound to this key: ${shown.unchanged
            .map((row) => row.label ?? shortAddress(row.address))
            .join(", ")}`,
        ]
      : []),
    "",
    `${n === 1 ? "This wallet" : `These ${n} wallets`} will move to:`,
    `  API key         ${shown.toKey.keyPrefix}${keyLabel}${shown.toKey.paused ? "  (paused)" : ""}`,
    `  Candle account  ${accountLine}`,
    `  API             ${apiUrl}  (${environment})`,
    "",
    ...rebindCapWarnings(shown.toKey, moving),
    ...(launchWarning(shown.toKey.keyPrefix, shown.toKey, moving)
      ? [launchWarning(shown.toKey.keyPrefix, shown.toKey, moving) as string]
      : []),
    ...ownerSection,
    "",
  ]
  if (json) deps.stderr.write(`${screen.join("\n")}\n`)
  else {
    writeTable(
      deps,
      "stderr",
      ["Line", "Label", "Address", "From key", "Launch"],
      moving.map((row, i) => [
        String(i + 1),
        labelCell(row.label ?? undefined),
        row.address,
        row.fromKeyPrefix,
        row.allowLaunch ? "yes" : "no",
      ]),
      [{ priority: 3 }, { priority: 2 }, { id: true }, { id: true }, { priority: 1 }],
    )
    writeFields(deps, "stderr", [
      ["Wallets moving", n],
      ["API key", `${shown.toKey.keyPrefix}${keyLabel}${shown.toKey.paused ? " (paused)" : ""}`],
      ["Candle account", accountLine],
      ["API", apiUrl],
      ["Environment", environment],
    ])
    if (shown.unchanged.length > 0)
      notice(
        deps,
        "stderr",
        "note",
        `${shown.unchanged.length} already bound to this key: ${shown.unchanged.map((row) => row.label ?? row.address).join(", ")}`,
      )
    for (const warning of rebindCapWarnings(shown.toKey, moving)) notice(deps, "stderr", "warning", warning)
    const launch = launchWarning(shown.toKey.keyPrefix, shown.toKey, moving)
    if (launch) notice(deps, "stderr", "warning", launch)
    for (const line of ownerSection) notice(deps, "stderr", "warning", line)
  }

  const typed = await deps.promptLine(
    `Type ${CONFIRM_WORD} to move ${n === 1 ? "this wallet" : `these ${n} wallets`}: `,
  )
  if (typed.trim().toLowerCase() !== CONFIRM_WORD) {
    writeLocalFailure(
      deps,
      {
        code: "REBIND_NOT_ACKNOWLEDGED",
        message: `The acknowledgement is the word ${CONFIRM_WORD}; nothing was moved.`,
        suggestion: `Run the command again and type ${CONFIRM_WORD} at the prompt.`,
      },
      json,
    )
    return 1
  }

  // Commit: exactly the preview's ids and bindings, no selectors (D6, L4). Onto a key with a
  // signer, the owner changes the server asks for are signed and sent with it (5.5).
  const committed = await commitRebind(
    ctx,
    deviceToken,
    {
      toKeyPrefix: shown.toKey.keyPrefix,
      walletIds: moving.map((row) => row.id),
      expect: Object.fromEntries(moving.map((row) => [row.id, row.fromKeyPrefix])),
    },
    { appId: shown.privyAppId, fromKeyPrefixes, signerSpkiSha256: pinnedSpkiSha256, owners: shown.owners },
  )
  if (!committed.ok) {
    if ("missing" in committed) {
      writeLocalFailure(deps, missingSignerFailure(committed.missing), json)
      return 1
    }
    if ("changed" in committed) {
      writeLocalFailure(deps, committed.changed, json)
      return 1
    }
    return writeRebindFailure(ctx, committed.result, {
      fromKeyPrefixes: Array.from(new Set(moving.map((row) => row.fromKeyPrefix))),
    })
  }
  const result = committed.result.body as RebindResponse
  if (json) {
    deps.stdout.write(`${JSON.stringify({ ...result, command: "tee rebind" })}\n`)
    return 0
  }
  const auditIds = result.rebound.map((row) => row.auditId).filter((id): id is string => typeof id === "string")
  const owners = result.ownerChange
  writeFields(deps, "stdout", [
    ["Wallets moved", result.rebound.length],
    ["To key", result.toKey.keyPrefix],
    ["Audit ids", auditIds.join(", ")],
    [
      "Owner",
      owners && targetSigner !== null ? `key ${result.toKey.keyPrefix} signer ${targetSigner.fingerprint}` : undefined,
    ],
    ["Owners changed", owners?.forwarded?.length],
    ["Owners already there", owners?.alreadyOwned?.length],
  ])
  return 0
}

interface RebindHistoryRow {
  id: string
  at: number
  linkedWalletId: string
  address: string
  fromKeyPrefix: string
  toKeyPrefix: string
  actor: "session" | "device"
  actorDevicePrefix?: string
  batchId: string
}

export const PORTAL_REVOKE_LINE =
  "A device token cannot revoke devices: revoke a device you do not recognise from the portal, with a signed-in session."

/** `candle tee rebinds [wallet]`: the account's rebind history (D10). Device token; no TTY; no vault. */
export async function teeRebinds(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, apiUrl, json } = ctx
  if (!refuseEnvPassphrase(ctx)) return 1
  const parsed = parseArgs(args, {})
  if ("error" in parsed) {
    writeUsageFailure(deps, parsed.error, json)
    return 2
  }
  const [walletId, extra] = parsed.positionals
  if (extra !== undefined) {
    writeUsageFailure(deps, `Unexpected argument: ${extra}. ${USAGE_REBINDS}`, json)
    return 2
  }

  await printIdentity(ctx)
  const deviceToken = await resolveDeviceToken(deps, ctx.profile)
  if (!deviceToken) {
    writeLocalFailure(deps, DEVICE_TOKEN_REQUIRED, json)
    return 1
  }
  const query = walletId ? `?walletId=${encodeURIComponent(walletId)}` : ""
  const result = await apiRequest(`${REBINDS_PATH}${query}`, {
    auth: "device",
    credentials: { deviceToken },
    apiUrl,
    fetch: deps.fetch,
    env: deps.env,
  })
  if (!result.ok) return writeRebindFailure(ctx, result, {})
  const body = result.body as { rebinds?: RebindHistoryRow[] }
  if (json) {
    deps.stdout.write(`${JSON.stringify({ ...(result.body as object), command: "tee rebinds" })}\n`)
    return 0
  }
  const rows = body.rebinds ?? []
  if (rows.length === 0) {
    notice(deps, "stdout", "note", `No rebinds on this account${walletId ? ` for ${walletId}` : ""}.\n`.trim())
    return 0
  }
  deps.stdout.write(
    `${renderTable(
      ["Time", "Wallet", "From", "To", "Actor", "Device"],
      rows.map((row) => [
        formatTime(row.at),
        row.address,
        row.fromKeyPrefix,
        row.toKeyPrefix,
        row.actor,
        row.actorDevicePrefix ?? "",
      ]),
      {
        style: terminalStyle(deps, "stdout"),
        width: terminalStyle(deps, "stdout").width,
        indent: 2,
        rule: false,
        columns: [
          { priority: 2 },
          { id: true },
          { id: true },
          { id: true },
          { priority: 1 },
          { id: true, priority: 3 },
        ],
      },
    )}\n`,
  )
  if (rows.some((row) => row.actor === "device")) notice(deps, "stdout", "note", `${PORTAL_REVOKE_LINE}\n`.trim())
  return 0
}

/** Exposed for the help drift test: `--to-key` accepts what `apiKeyPrefix` would print, or a label. */
export function isKeyPrefix(value: string): boolean {
  return KEY_PREFIX_RE.test(value) || apiKeyPrefix(value) !== undefined
}
