/**
 * Key signers K3 (spec docs/superpowers/specs/2026-09-25-key-signers-design.md, 5.1, 5.4 and 4.3):
 *
 *   - `candle tee signer new --key <prefix|label> [--out <pem>] [--force]`, on the TRADING machine,
 *     with that key's API key: generate the key's signer here, request it, wait for the owner.
 *   - `candle tee signer remove --key <prefix|label>`, on the machine holding the signer: tell the
 *     server it is gone and delete it locally, refusing while it still owns a wallet (BE-690).
 *   - `candle keys signer approve <code> --key <prefix|label> [--reject]`, the owner's terminal
 *     form of the approval screen, over the device token.
 *   - `candle keys signer move <prefix|label> [--to-key <live>]`, on the machine holding the
 *     SOURCE signer: move every wallet bound to the key onto its active signer, legacy per-wallet
 *     wallets included, or with `--to-key` onto a live key through the rebind.
 *
 * The private half of a signer never leaves the machine it was generated on. What crosses the
 * network is its public half (the request), an owner's typed confirmation (the approval), and an
 * owner-change signature that only the relay forwards.
 */

import { generateKeyPairSync } from "node:crypto"
import { parseArgs } from "../args"
import type { CheckRow } from "../checks"
import { type ApiResult, apiRequest } from "../client"
import type { CommandContext } from "../deps"
import { resolveApiKey, resolveDeviceToken } from "../deps"
import { writeFields, writeSuccess } from "../human-output"
import {
  activeSigner,
  allSignerWallets,
  approveSigner,
  confirmSignerPin,
  deleteKeySignerEntry,
  errorDetails,
  fingerprintMatches,
  fingerprintMismatchMessage,
  KEY_PREFIX_RE,
  type KeySignerEntry,
  keySignerFingerprint,
  keySignerRef,
  type LocalSigner,
  localKeySigners,
  localSignerFor,
  readSigner,
  relayOwner,
  requestSigner,
  retireSigner,
  type SignerAuth,
  type SignerView,
  type SignerWallet,
  saveKeySignerEntry,
  signerSlotProblem,
  signOwnerChange,
  spkiSha256Of,
} from "../key-signers"
import { SecretStoreLockedError } from "../keychain"
import { notice } from "../presentation"
import { apiKeyPrefix, printIdentity } from "../profiles"
import { formatTime } from "../render"
import { pemToStoredSigner, storedSignerToPem, walletSignerRef } from "../secret-store"
import { chunkWallets } from "../vault/promote-to-key"
import { keySignerPhrase, ownerOf, type WalletOwner } from "../wallet-owner"
import {
  writeScreenFailure as writeFailure,
  writeScreenLocalFailure as writeLocalFailure,
  writeScreenUsageFailure as writeUsageFailure,
} from "./key-output"
import { labelCell } from "./keys"
import {
  commitRebind,
  DEVICE_TOKEN_REQUIRED,
  missingSignerFailure,
  postRebind,
  REBIND_NOTHING_PINNED,
  type RebindResponse,
  rebindFailureDetails,
  resolveTargetKey,
} from "./tee-rebind"

const USAGE_TEE_SIGNER =
  "Usage: candle tee signer new --key <prefix|label> [--out <pem>] [--force] [--no-wait] [--json] | candle tee signer status --key <prefix|label> [--json] | candle tee signer remove --key <prefix|label> [--json]"
const USAGE_KEYS_SIGNER =
  "Usage: candle keys signer approve <code> --key <prefix|label> [--reject] | candle keys signer move <prefix|label> [--to-key <prefix|label>] [--dry-run] [--strict] [--json]"

/** How often `tee signer new` reads the key's signer while it waits for the owner. */
export const SIGNER_POLL_MS = 5_000

/**
 * D2: a device token next to a key signer can approve its own request, which collapses the
 * owner's approval into the bot machine. Printed by `tee signer new` and `keys signer approve`,
 * and reported by `doctor` on a trading machine. An owner machine's doctor row says to remove the
 * signer instead (BE-690): logging out would take the owner role off the vault machine.
 */
export const DEVICE_TOKEN_BESIDE_SIGNER_LINE =
  "Warning: this machine holds a device token as well as a key signer. A machine with both can approve its own signer request. Do not leave the trading machine logged in. If you signed in for a move, run candle auth logout --profile <that profile> here, and approve from the owner's machine."

/** Doctor's device-token row, informational (PASS). `idle` is null when the signer's wallets could not be read. */
export function deviceTokenBesideSignerDetail(args: {
  role: "owner" | "bot"
  idle: boolean | null
  prefixes: string[]
}): string {
  const remove =
    args.prefixes.length === 0
      ? "candle tee signer remove --key <prefix>"
      : args.prefixes.map((prefix) => `candle tee signer remove --key ${prefix}`).join("; ")
  if (args.role === "owner") {
    if (args.idle === true) {
      return `This machine holds a device token as well as a key signer that owns no wallets. Remove the signer: ${remove}. Do not log this machine out: that would move the owner role off the machine that holds the vault.`
    }
    return `This machine holds a device token as well as a key signer. A machine with both can approve its own signer request. This machine's role is owner, so remove the signer once it owns no wallets (${remove}) rather than logging out. Logging out would move the owner role off this machine.`
  }
  if (args.idle === true) {
    return `This machine holds a device token as well as a key signer that owns no wallets. Remove it: ${remove}. Do not leave the trading machine logged in. If you signed in for a move, run candle auth logout --profile <that profile> here, and approve from the owner's machine.`
  }
  return DOCTOR_DEVICE_TOKEN_LINE
}

/** Doctor states the device-token fact as information, not a warning: the line without its "Warning: " lead. */
const DOCTOR_DEVICE_TOKEN_LINE = DEVICE_TOKEN_BESIDE_SIGNER_LINE.replace(/^Warning: this/, "This")

const unsupported = {
  code: "KEY_SIGNER_UNSUPPORTED",
  message: "This Candle API does not serve key signers yet; nothing changed.",
  suggestion: "Try again once the API has been updated.",
}

function name(wallet: SignerWallet): string {
  return wallet.label ? `${labelCell(wallet.label)} (${wallet.id})` : wallet.id
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

// ── candle tee signer new ─────────────────────────────────────────────────────────────────────

export async function teeSigner(args: string[], ctx: CommandContext): Promise<number> {
  const [sub, ...rest] = args
  if (sub === "new") return teeSignerNew(rest, ctx)
  if (sub === "remove") return teeSignerRemove(rest, ctx)
  if (sub === "status") return teeSignerStatus(rest, ctx)
  writeUsageFailure(
    ctx.deps,
    sub === undefined ? USAGE_TEE_SIGNER : `Unknown subcommand: ${sub}. ${USAGE_TEE_SIGNER}`,
    ctx.json,
  )
  return 2
}

/** A fresh P-256 pair: the PKCS8 PEM kept here, the base64 SPKI DER sent. */
function generatePair(): { pem: string; publicKeyDer: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKeyDer: publicKey.export({ format: "der", type: "spki" }).toString("base64"),
  }
}

async function teeSignerNew(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, json } = ctx
  const parsed = parseArgs(args, {
    valueFlags: ["--key", "--out"],
    booleanFlags: ["--force", "--no-wait"],
    pathFlags: ["--out"],
  })
  if ("error" in parsed) {
    writeUsageFailure(deps, `${parsed.error}. ${USAGE_TEE_SIGNER}`, json)
    return 2
  }
  const keyRaw = parsed.values["--key"]
  if (!keyRaw) {
    writeUsageFailure(deps, `--key is required. ${USAGE_TEE_SIGNER}`, json)
    return 2
  }
  if (parsed.positionals.length > 0) {
    writeUsageFailure(deps, `Unexpected argument: ${parsed.positionals[0]}. ${USAGE_TEE_SIGNER}`, json)
    return 2
  }
  const out = parsed.values["--out"]
  const force = parsed.booleans.has("--force")
  const noWait = parsed.booleans.has("--no-wait")

  await printIdentity(ctx)
  const apiKey = await resolveApiKey(deps, ctx.profile)
  if (!apiKey) {
    writeLocalFailure(
      deps,
      {
        code: "NO_API_KEY",
        message:
          "tee signer new runs on the trading machine, with the API key it trades under; none is configured here.",
        suggestion: "Configure the key (candle auth login, or CANDLE_API_KEY) on the machine that will trade.",
      },
      json,
    )
    return 1
  }
  // D2, before anything is generated or sent.
  if ((await resolveDeviceToken(deps, ctx.profile)) !== undefined)
    if (json) {
      notice(deps, "stderr", "warning", `${DEVICE_TOKEN_BESIDE_SIGNER_LINE}\n`.trim())
    } else {
      notice(deps, "stderr", "warning", DEVICE_TOKEN_BESIDE_SIGNER_LINE.replace(/^Warning: /, ""))
    }

  // The key this API key is, from the server: `--key` must name it, by prefix or by label.
  const first = await readSigner(ctx, "self", { apiKey })
  if (!first.ok) return writeSignerReadFailure(ctx, first)
  let view = first.body as SignerView
  const keyPrefix = view.keyPrefix
  if (keyRaw !== keyPrefix && keyRaw !== view.keyLabel) {
    writeLocalFailure(
      deps,
      {
        code: "KEY_SIGNER_KEY_MISMATCH",
        message: `This machine's API key is key ${keyPrefix}${view.keyLabel ? ` (${labelCell(view.keyLabel ?? undefined)})` : ""}, not ${keyRaw}. A key's signer is generated on the machine that trades under it.`,
        suggestion: `Run this on the machine holding ${keyRaw}'s API key, or pass --key ${keyPrefix}.`,
      },
      json,
    )
    return 1
  }

  const locals = await localKeySigners(deps, keyPrefix)
  const active = activeSigner(view)
  // A local entry with no quorum is the pending pair (5.1). Resume it; never generate another.
  let entry = locals.filter((e) => e.signerQuorumId === undefined).at(-1)
  if (entry !== undefined && (await deps.store.get(keySignerRef(keyPrefix, entry.spkiSha256))) === null) {
    // Its private half is gone (a wiped store): the entry names nothing it could sign with.
    await deleteKeySignerEntry(deps, entry)
    entry = undefined
  }

  // The lost approval response: the server already shows this pair active. Record and stop.
  if (entry !== undefined && active !== null && active.spkiSha256 === entry.spkiSha256) {
    const recorded: KeySignerEntry = { ...entry, signerQuorumId: active.signerQuorumId, pendingRequest: undefined }
    await saveKeySignerEntry(deps, recorded)
    await writeOut(ctx, out, recorded)
    return reportApproved(ctx, view, recorded, { resumed: true, requested: false })
  }

  let replaces: { fingerprint: string; wallets: number } | null = null
  let resumed = entry !== undefined
  if (entry === undefined) {
    // 5.1 / T10: a different signer of this key on this machine that still owns wallets keeps
    // them tradable only while its slot stays; a new signer does not move them. Refuse unless
    // --force, which adds the new slot and leaves the old one exactly where it is.
    const all = allSignerWallets(view)
    const owning = locals
      .filter((e) => e.signerQuorumId !== undefined)
      .map((e) => ({ entry: e, count: all.filter((w) => w.signerQuorumId === e.signerQuorumId).length }))
      .filter((o) => o.count > 0)
    if (owning.length > 0 && !force) {
      const count = owning.reduce((n, o) => n + o.count, 0)
      writeLocalFailure(
        deps,
        {
          code: "KEY_SIGNER_ROTATION_REFUSED",
          message: `This machine's signer ${owning.map((o) => o.entry.fingerprint).join(", ")} for key ${keyPrefix} still owns ${plural(count, "wallet")}. A new signer does not move them. Nothing was generated.`,
          suggestion: `Pass --force to add a new signer and keep the old one here, so those wallets keep trading until candle keys signer move ${keyPrefix} moves them.`,
          details: { keyPrefix, wallets: count },
        },
        json,
      )
      return 1
    }
    if (active !== null) {
      replaces = { fingerprint: active.fingerprint, wallets: view.wallets.onSigner.length }
      if (json) {
        notice(
          deps,
          "stderr",
          "warning",
          `Key ${keyPrefix} already has active signer ${replaces.fingerprint}. Approving this request replaces it. ${replaces.wallets > 0 ? `Its ${plural(replaces.wallets, "wallet")} keep trading only from the machine that holds it until candle keys signer move ${keyPrefix} runs there.` : "It owns no wallets, so nothing has to move."}\n`.trim(),
        )
      } else {
        notice(
          deps,
          "stderr",
          "warning",
          `Key ${keyPrefix} already has active signer ${replaces.fingerprint}. Approving this request replaces it. ${replaces.wallets > 0 ? `Its ${plural(replaces.wallets, "wallet")} keep trading only from the machine that holds it until candle keys signer move ${keyPrefix} runs there.` : "It owns no wallets, so nothing has to move."}\n`.trimEnd(),
        )
      }
    }
    const pair = generatePair()
    const spkiSha256 = spkiSha256Of(pair.publicKeyDer)
    const ref = keySignerRef(keyPrefix, spkiSha256)
    // Never write over a slot (5.1). A fresh pair cannot collide; this is the guard, not a path.
    if ((await deps.store.get(ref)) !== null) {
      writeLocalFailure(
        deps,
        { code: "KEY_SIGNER_SLOT_EXISTS", message: `The slot ${ref} is already in use; nothing was written.` },
        json,
      )
      return 1
    }
    await deps.store.set(ref, pemToStoredSigner(pair.pem))
    entry = {
      keyPrefix,
      spkiSha256,
      fingerprint: keySignerFingerprint(spkiSha256),
      publicKeyDer: pair.publicKeyDer,
      createdAt: deps.now(),
    }
    await saveKeySignerEntry(deps, entry)
    resumed = false
  }
  await writeOut(ctx, out, entry)

  // Re-attach using public request facts only when this API still reports the same live pair.
  const cached = matchingPendingRequest(ctx, view, entry)
  const requested = cached
    ? {
        ok: true as const,
        status: 200,
        body: { ...cached, spkiSha256: entry.spkiSha256, fingerprint: entry.fingerprint },
      }
    : await requestSigner(ctx, apiKey, entry.publicKeyDer)
  if (!requested.ok) {
    if (requested.code === "KEY_SIGNER_ALREADY_ACTIVE") {
      const quorum = (errorDetails(requested).keySigner as { signerQuorumId?: unknown } | undefined)?.signerQuorumId
      if (typeof quorum === "string") {
        const recorded: KeySignerEntry = { ...entry, signerQuorumId: quorum, pendingRequest: undefined }
        await saveKeySignerEntry(deps, recorded)
        const reread = await readSigner(ctx, "self", { apiKey })
        return reportApproved(ctx, reread.ok ? (reread.body as SignerView) : view, recorded, {
          resumed,
          requested: true,
          replaces,
        })
      }
    }
    writeFailure(deps, requested, { apiUrl: ctx.apiUrl, authType: "key" }, json)
    if (!json)
      if (json) {
        notice(
          deps,
          "stderr",
          "note",
          `The signer ${entry.fingerprint} stays pending on this machine; run the same command again to request a new code.\n`.trim(),
        )
      } else {
        notice(
          deps,
          "stderr",
          "note",
          `The signer ${entry.fingerprint} stays pending on this machine; run the same command again to request a new code.\n`.trimEnd(),
        )
      }
    return 1
  }
  const body = requested.body as {
    fingerprint: string
    spkiSha256: string
    userCode: string
    verificationUri: string
    verificationUriComplete: string
    expiresAt: number
    supersededPending?: boolean
  }
  if (body.supersededPending)
    if (json) {
      notice(deps, "stderr", "note", "An earlier pending request for this key was cancelled.\n".trim())
    } else {
      notice(deps, "stderr", "warning", "An earlier pending request for this key was cancelled.\n".trimEnd())
    }
  // T1: the fingerprint printed is the one the server hashed from what was sent.
  if (body.spkiSha256 !== entry.spkiSha256) {
    writeLocalFailure(
      deps,
      {
        code: "KEY_SIGNER_CHANGED",
        message: `The server recorded a different public key (${body.fingerprint}) than this machine sent (${entry.fingerprint}). Do not approve it.`,
      },
      json,
    )
    return 1
  }

  entry = {
    ...entry,
    pendingRequest: {
      apiUrl: ctx.apiUrl,
      userCode: body.userCode,
      verificationUri: body.verificationUri,
      verificationUriComplete: body.verificationUriComplete,
      expiresAt: body.expiresAt,
    },
  }
  await saveKeySignerEntry(deps, entry)
  if (json) {
    deps.stdout.write(
      `${JSON.stringify({
        state: "pending",
        userCode: body.userCode,
        verificationUriComplete: body.verificationUriComplete,
        expiresAt: body.expiresAt,
        fingerprint: body.fingerprint,
      })}\n`,
    )
  }

  if (json) {
    writeFields(
      deps,
      "stderr",
      [
        ["Key", keyPrefix],
        ["Label", view.keyLabel ? labelCell(view.keyLabel) : undefined],
        ["Request", resumed ? "resumed" : "new"],
        ["Fingerprint", entry.fingerprint],
        ["Open", body.verificationUriComplete],
        ["Approve on owner machine", `candle keys signer approve ${body.userCode} --key ${keyPrefix}`],
        ["Expires", formatTime(body.expiresAt)],
      ],
      "Key signer request",
    )
    notice(
      deps,
      "stderr",
      "note",
      `The account owner approves it, typing this full fingerprint.${noWait ? "" : " Waiting for approval..."}`,
    )
  } else {
    writeFields(
      deps,
      "stderr",
      [
        ["Key", keyPrefix],
        ["Label", labelCell(view.keyLabel ?? undefined)],
        ["State", resumed ? "resumed" : "pending"],
        ["Fingerprint", entry.fingerprint],
        ["Approve at", body.verificationUriComplete],
        ["Expires", formatTime(body.expiresAt, { now: deps.now() })],
      ],
      "Key signer request",
    )
    notice(deps, "stderr", "warning", "The account owner approves it, typing this full fingerprint.")
    notice(
      deps,
      "stderr",
      "note",
      `Or, on the owner's machine:\ncandle keys signer approve ${body.userCode} --key ${keyPrefix}${noWait ? "" : "\nWaiting for approval..."}`,
    )
  }

  if (noWait) return 0

  // Like `candle login`: read until the owner approves, the request is superseded or it expires.
  while (deps.now() < body.expiresAt) {
    await deps.sleep(SIGNER_POLL_MS)
    const read = await readSigner(ctx, "self", { apiKey })
    if (!read.ok) continue
    view = read.body as SignerView
    const now = activeSigner(view)
    if (now !== null && now.spkiSha256 === entry.spkiSha256) {
      const recorded: KeySignerEntry = { ...entry, signerQuorumId: now.signerQuorumId, pendingRequest: undefined }
      await saveKeySignerEntry(deps, recorded)
      return reportApproved(ctx, view, recorded, { resumed, requested: cached === undefined, replaces })
    }
    if (view.pending === null || view.pending.spkiSha256 !== entry.spkiSha256) {
      writeLocalFailure(
        deps,
        {
          code: "KEY_SIGNER_NOT_APPROVED",
          message: `The request for ${entry.fingerprint} was ${view.pending === null ? "rejected or withdrawn" : "superseded by another request for this key"}. The pair stays pending on this machine.`,
          suggestion: `Run candle tee signer new --key ${keyPrefix} again to request a new code for the same signer.`,
          details: { keyPrefix, fingerprint: entry.fingerprint, spkiSha256: entry.spkiSha256, state: "pending" },
        },
        json,
      )
      return 1
    }
  }
  writeLocalFailure(
    deps,
    {
      code: "KEY_SIGNER_NOT_APPROVED",
      message: `The code expired before the owner approved ${entry.fingerprint}. The pair stays pending on this machine.`,
      suggestion: `Run candle tee signer new --key ${keyPrefix} again to request a new code for the same signer.`,
      details: { keyPrefix, fingerprint: entry.fingerprint, spkiSha256: entry.spkiSha256, state: "pending" },
    },
    json,
  )
  return 1
}

/** A cached code is usable only while the server still names this pair and deadline. */
function matchingPendingRequest(ctx: CommandContext, view: SignerView, entry: KeySignerEntry) {
  const pending = entry.pendingRequest
  return pending?.apiUrl === ctx.apiUrl &&
    pending.expiresAt > ctx.deps.now() &&
    view.pending?.spkiSha256 === entry.spkiSha256 &&
    view.pending.expiresAt === pending.expiresAt
    ? pending
    : undefined
}

/** One server read; never generates a pair, requests a code or waits for approval. */
async function teeSignerStatus(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, json } = ctx
  const parsed = parseArgs(args, { valueFlags: ["--key"] })
  if ("error" in parsed || !parsed.values["--key"] || parsed.positionals.length > 0) {
    writeUsageFailure(deps, USAGE_TEE_SIGNER, json)
    return 2
  }
  await printIdentity(ctx)
  const apiKey = await resolveApiKey(deps, ctx.profile)
  const deviceToken = await resolveDeviceToken(deps, ctx.profile)
  if (!apiKey && !deviceToken) {
    writeLocalFailure(deps, { code: "NO_API_KEY", message: "tee signer status needs this key's API key." }, json)
    return 1
  }
  const keyRaw = parsed.values["--key"]
  let view: SignerView
  const own = apiKey ? await readSigner(ctx, "self", { apiKey }) : null
  if (own !== null && !own.ok && !deviceToken) return writeSignerReadFailure(ctx, own)
  const ownView = own?.ok ? (own.body as SignerView) : null
  if (ownView !== null && (keyRaw === ownView.keyPrefix || keyRaw === ownView.keyLabel)) {
    view = ownView
  } else if (deviceToken) {
    // F6: the owner's profile (the device token) reads any key's signer on the account.
    const target = await resolveTargetKey(ctx, deviceToken, keyRaw, { codePrefix: "KEY_SIGNER" })
    if (!target.ok) return target.code
    const other = await readSigner(ctx, target.keyPrefix, { deviceToken })
    if (!other.ok) {
      if (other.status === 404 && other.code === undefined) {
        writeLocalFailure(deps, unsupported, json)
        return 1
      }
      writeFailure(deps, other, { apiUrl: ctx.apiUrl, authType: "device" }, json)
      return 1
    }
    view = other.body as SignerView
  } else {
    writeLocalFailure(
      deps,
      {
        code: "KEY_SIGNER_KEY_MISMATCH",
        message: `This API key is ${ownView?.keyPrefix}, not ${keyRaw}.`,
        suggestion: "Use the device token (the owner's profile) to read another key's signer.",
      },
      json,
    )
    return 1
  }
  const locals = await localKeySigners(deps, view.keyPrefix)
  const entry = locals.find((local) => local.spkiSha256 === view.pending?.spkiSha256)
  const pending = entry ? matchingPendingRequest(ctx, view, entry) : undefined
  if (json) {
    deps.stdout.write(
      `${JSON.stringify({
        ok: true,
        command: "tee signer status",
        ...view,
        ...(pending
          ? {
              userCode: pending.userCode,
              verificationUriComplete: pending.verificationUriComplete,
              expiresAt: pending.expiresAt,
            }
          : {}),
      })}\n`,
    )
  } else {
    writeFields(
      deps,
      "stdout",
      [
        ["Key", view.keyPrefix],
        ["State", view.state],
        ["Fingerprint", view.pending?.fingerprint ?? view.fingerprint],
        ["Approve at", pending?.verificationUriComplete],
        ["Expires", view.pending?.expiresAt ? formatTime(view.pending.expiresAt, { now: deps.now() }) : undefined],
      ],
      "Key signer status",
    )
  }
  return 0
}

/** `--out` (5.1): an opt-in mode-0600 plaintext Privy authorization key. The store copy stays. */
async function writeOut(ctx: CommandContext, out: string | undefined, entry: KeySignerEntry): Promise<void> {
  if (out === undefined) return
  const stored = await ctx.deps.store.get(keySignerRef(entry.keyPrefix, entry.spkiSha256))
  if (stored === null) return
  await ctx.deps.writeFile(out, storedSignerToPem(stored))
  if (ctx.json) {
    notice(
      ctx.deps,
      "stderr",
      "warning",
      `Wrote the signer's private key to ${out} (mode 0600). It is plaintext on disk and weaker than the secret store, which still holds it.\n`.trim(),
    )
  } else {
    notice(
      ctx.deps,
      "stderr",
      "warning",
      `Wrote the signer's private key to ${out} (mode 0600). It is plaintext on disk and weaker than the secret store, which still holds it.\n`.trimEnd(),
    )
  }
}

function reportApproved(
  ctx: CommandContext,
  view: SignerView,
  entry: KeySignerEntry,
  how: { resumed: boolean; requested: boolean; replaces?: { fingerprint: string; wallets: number } | null },
): number {
  const { deps, json } = ctx
  const { onSigner, legacy, moving } = view.wallets
  const foreign = view.wallets.foreign ?? []
  if (json) {
    deps.stdout.write(
      `${JSON.stringify({
        ok: true,
        command: "tee signer new",
        keyPrefix: entry.keyPrefix,
        state: "active",
        fingerprint: entry.fingerprint,
        spkiSha256: entry.spkiSha256,
        signerQuorumId: entry.signerQuorumId,
        resumed: how.resumed,
        requested: how.requested,
        replaces: how.replaces ?? null,
        wallets: {
          onSigner: onSigner.map((w) => w.id),
          legacy: legacy.map((w) => w.id),
          moving: moving.map((w) => w.id),
          ...(foreign.length > 0 ? { foreign: foreign.map((w) => w.id) } : {}),
        },
      })}\n`,
    )
    return 0
  }
  const lines = [
    `Approved: key ${entry.keyPrefix}'s signer is ${entry.fingerprint}, held on this machine.`,
    onSigner.length > 0
      ? `${plural(onSigner.length, "wallet")} on this signer trade${onSigner.length === 1 ? "s" : ""} from this machine now.`
      : "No wallet is on this signer yet. Promote onto it with candle vault promote --to-key on the vault machine.",
  ]
  if (moving.length > 0) {
    lines.push(
      `${plural(moving.length, "wallet")} ${moving.length === 1 ? "is" : "are"} still on a previous signer of this key and keep${moving.length === 1 ? "s" : ""} trading from the machine that holds it until candle keys signer move ${entry.keyPrefix} runs there: ${moving.map(name).join(", ")}`,
    )
  }
  if (legacy.length > 0) {
    lines.push(
      `${plural(legacy.length, "wallet")} keep${legacy.length === 1 ? "s" : ""} a per-wallet signer on the machine that promoted ${legacy.length === 1 ? "it" : "them"} until candle keys signer move ${entry.keyPrefix} runs there: ${legacy.map(name).join(", ")}`,
    )
  }
  if (foreign.length > 0) {
    lines.push(
      `${plural(foreign.length, "wallet")} ${foreign.length === 1 ? "is" : "are"} bound to this key but owned by another key's signer, and ${foreign.length === 1 ? "trades" : "trade"} only from the machine holding it until candle keys signer move ${entry.keyPrefix} runs there: ${foreign.map(name).join(", ")}`,
    )
  }
  writeSuccess(deps, "stdout", "Key signer approved")
  writeFields(deps, "stdout", [
    ["Key", entry.keyPrefix],
    ["Fingerprint", entry.fingerprint],
    ["Held", "on this machine"],
  ])
  for (const line of lines.slice(1)) notice(deps, "stdout", "note", line)
  return 0
}

function writeSignerReadFailure(ctx: CommandContext, result: Extract<ApiResult, { ok: false }>): number {
  // A 404 with no code is the route missing (an API before key signers); a coded 404 is the server's.
  if (result.status === 404 && result.code === undefined) {
    writeLocalFailure(ctx.deps, unsupported, ctx.json)
    return 1
  }
  writeFailure(ctx.deps, result, { apiUrl: ctx.apiUrl, authType: "key" }, ctx.json)
  return 1
}

// ── candle keys signer approve | move ─────────────────────────────────────────────────────────

export async function keysSigner(args: string[], ctx: CommandContext): Promise<number> {
  const [sub, ...rest] = args
  if (sub === "approve") return keysSignerApprove(rest, ctx)
  if (sub === "move") return keysSignerMove(rest, ctx)
  writeUsageFailure(
    ctx.deps,
    sub === undefined ? USAGE_KEYS_SIGNER : `Unknown subcommand: ${sub}. ${USAGE_KEYS_SIGNER}`,
    ctx.json,
  )
  return 2
}

/**
 * 4.3's terminal form: the owner approves (or rejects) a key's pending signer request with the
 * device token. The screen names the key, the full fingerprint and what the approval does to the
 * key's wallets; the approval takes the FULL group string, typed without echo, never one group.
 */
async function keysSignerApprove(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, json } = ctx
  const parsed = parseArgs(args, { valueFlags: ["--key"], booleanFlags: ["--reject"] })
  if ("error" in parsed) {
    writeUsageFailure(deps, `${parsed.error}. ${USAGE_KEYS_SIGNER}`, json)
    return 2
  }
  const [code, extra] = parsed.positionals
  const keyRaw = parsed.values["--key"]
  if (code === undefined || extra !== undefined || !keyRaw) {
    writeUsageFailure(deps, USAGE_KEYS_SIGNER, json)
    return 2
  }
  const reject = parsed.booleans.has("--reject")

  await printIdentity(ctx)
  const deviceToken = await resolveDeviceToken(deps, ctx.profile)
  if (!deviceToken) {
    writeLocalFailure(
      deps,
      {
        ...DEVICE_TOKEN_REQUIRED,
        message: "Approving a key signer needs the device token, the owner's credential; an API key cannot.",
      },
      json,
    )
    return 1
  }
  if (!reject && (!deps.isTTY.stdin || !deps.isTTY.stdout)) {
    writeLocalFailure(
      deps,
      {
        code: "KEY_SIGNER_REQUIRES_TTY",
        message: "candle keys signer approve needs a terminal: the fingerprint is typed, and nothing else supplies it.",
      },
      json,
    )
    return 1
  }
  const target = await resolveTargetKey(ctx, deviceToken, keyRaw, { codePrefix: "KEY_SIGNER" })
  if (!target.ok) return target.code
  const keyPrefix = target.keyPrefix

  const read = await readSigner(ctx, keyPrefix, { deviceToken })
  if (!read.ok) {
    if (read.status === 404 && read.code === undefined) {
      writeLocalFailure(deps, unsupported, json)
      return 1
    }
    writeFailure(deps, read, { apiUrl: ctx.apiUrl, authType: "device" }, json)
    return 1
  }
  const view = read.body as SignerView
  const pending = view.pending
  if (pending === null) {
    writeLocalFailure(
      deps,
      {
        code: "KEY_SIGNER_CODE_INVALID",
        message: `Key ${keyPrefix} has no pending signer request.`,
        suggestion: `Run candle tee signer new --key ${keyPrefix} on the trading machine first.`,
      },
      json,
    )
    return 1
  }
  // D2: approving a request this very machine made is the device token approving its own signer.
  if ((await localKeySigners(deps, keyPrefix)).some((e) => e.spkiSha256 === pending.spkiSha256)) {
    if (json) {
      notice(deps, "stderr", "warning", `${DEVICE_TOKEN_BESIDE_SIGNER_LINE}\n`.trim())
    } else {
      notice(deps, "stderr", "warning", DEVICE_TOKEN_BESIDE_SIGNER_LINE.replace(/^Warning: /, ""))
    }
  }
  const active = activeSigner(view)
  const all = allSignerWallets(view)
  const onActive = active !== null ? view.wallets.onSigner.length : 0
  if (json) {
    writeFields(
      deps,
      "stderr",
      [
        ["Key", keyPrefix],
        ["Label", view.keyLabel ? labelCell(view.keyLabel) : undefined],
        ["Fingerprint", pending.fingerprint],
        ["Wallets on this key", all.length],
      ],
      "Signer request",
    )
    notice(
      deps,
      "stderr",
      "warning",
      `Requested from a machine using this key. Compare the fingerprint with what that machine printed.${active !== null ? ` Approving replaces signer ${active.fingerprint} as this key's active signer.` : ""}${active !== null && onActive > 0 ? ` ${plural(onActive, "wallet")} ${onActive === 1 ? "is" : "are"} owned by signer ${active.fingerprint}. They keep trading from the machine that holds that signer until you move them.` : ""}`,
    )
  } else {
    writeFields(
      deps,
      "stderr",
      [
        ["Key", keyPrefix],
        ["Label", labelCell(view.keyLabel ?? undefined)],
        ["Fingerprint", pending.fingerprint],
        ["Wallets", all.length],
      ],
      "Signer approval",
    )
    notice(
      deps,
      "stderr",
      "warning",
      "Requested from a machine using this key. Compare the fingerprint with what that machine printed.",
    )
    if (active !== null)
      notice(deps, "stderr", "warning", `Approving replaces signer ${active.fingerprint} as this key's active signer.`)
    if (active !== null && onActive > 0)
      notice(
        deps,
        "stderr",
        "warning",
        `${plural(onActive, "wallet")} ${onActive === 1 ? "is" : "are"} owned by signer ${active.fingerprint}. They keep trading from the machine that holds that signer until you move them.`,
      )
  }

  let typed: string | undefined
  if (!reject) {
    typed = await deps.promptLine("Type the full fingerprint the trading machine printed, all three groups: ")
    if (!fingerprintMatches(typed, pending.fingerprint)) {
      writeLocalFailure(
        deps,
        {
          code: "KEY_SIGNER_FINGERPRINT_MISMATCH",
          message: `${fingerprintMismatchMessage(typed, pending.fingerprint)} Nothing was approved.`,
          suggestion:
            "Type all three groups exactly as the trading machine printed them, for example CNDL-7K2Q-94XM-A1TD.",
        },
        json,
      )
      return 1
    }
  }
  const answered = await approveSigner(ctx, deviceToken, keyPrefix, {
    userCode: code,
    ...(typed !== undefined ? { fingerprint: pending.fingerprint } : {}),
    decision: reject ? "reject" : "approve",
  })
  if (!answered.ok) {
    writeFailure(deps, answered, { apiUrl: ctx.apiUrl, authType: "device" }, json)
    return 1
  }
  if (json) {
    deps.stdout.write(`${JSON.stringify({ ...(answered.body as object), command: "keys signer approve" })}\n`)
    return 0
  }
  if (reject) {
    writeSuccess(deps, "stdout", `Rejected the signer request ${pending.fingerprint} for key ${keyPrefix}.`)
    return 0
  }
  const after = answered.body as Partial<SignerView>
  const moving = after.wallets?.moving?.length ?? 0
  writeSuccess(deps, "stdout", "Key signer approved")
  writeFields(deps, "stdout", [
    ["Key", keyPrefix],
    ["Fingerprint", pending.fingerprint],
  ])
  if (moving > 0)
    notice(
      deps,
      "stdout",
      "warning",
      `${plural(moving, "wallet")} ${moving === 1 ? "is" : "are"} moving: ${moving === 1 ? "it keeps" : "they keep"} trading from the machine holding the previous signer until candle keys signer move ${keyPrefix} runs there.`,
    )
  return 0
}

interface MoveOutcome {
  walletId: string
  label: string | null
  state: "moved" | "already" | "failed" | "not-here" | "would-move"
  code?: string
  message?: string
  upstreamClass?: string
  upstreamStatus?: number
  /** The wallet's real owner (F1), for a wallet this machine cannot move. */
  owner?: WalletOwner
}

/** How a wallet this machine cannot move is named: by whose signer owns it, when the server said. */
function ownedBy(owner: WalletOwner | undefined): string {
  if (owner?.kind === "key-signer") return `owned by ${keySignerPhrase(owner)}`
  if (owner?.kind === "per-wallet") return "owned by a per-wallet signer"
  return "owned by a signer this machine does not hold"
}

/**
 * `keys signer move --dry-run` (F7): what a move on THIS machine would do, with nothing signed,
 * nothing relayed and no slot deleted. Exit 0, or 1 with `--strict` when a wallet is not here.
 */
function reportDryRun(
  ctx: CommandContext,
  report: {
    source: string
    target: { keyPrefix: string; fingerprint: string }
    onSigner: Array<{ walletId: string; label: string | null }>
    outcomes: MoveOutcome[]
    strict: boolean
  },
): number {
  const { deps, json } = ctx
  const would = report.outcomes.filter((o) => o.state === "would-move")
  const notHere = report.outcomes.filter((o) => o.state === "not-here")
  const exit = report.strict && notHere.length > 0 ? 1 : 0
  if (json) {
    deps.stdout.write(
      `${JSON.stringify({
        ok: exit === 0,
        command: "keys signer move",
        dryRun: true,
        keyPrefix: report.source,
        target: report.target,
        wouldMove: would.map((o) => o.walletId),
        alreadyOnSigner: report.onSigner.map((o) => o.walletId),
        notOnThisMachine: notHere.map((o) => o.walletId),
        owners: Object.fromEntries(notHere.flatMap((o) => (o.owner ? [[o.walletId, o.owner]] : []))),
      })}\n`,
    )
    return exit
  }
  writeFields(
    deps,
    "stdout",
    [
      ["Key", report.source],
      ["Fingerprint", report.target.fingerprint],
      ["Would move", would.length],
      ["Already on the signer", report.onSigner.length],
      ["Not on this machine", notHere.length],
    ],
    "Signer move (dry run, nothing signed or changed)",
  )
  const label = (o: { walletId: string; label: string | null }) => o.label ?? o.walletId
  for (const o of would) notice(deps, "stdout", "note", `would move ${label(o)}`)
  for (const o of report.onSigner) notice(deps, "stdout", "note", `already on the signer: ${label(o)}`)
  for (const o of notHere) notice(deps, "stdout", "warning", `not on this machine (${ownedBy(o.owner)}): ${label(o)}`)
  return exit
}

/**
 * 5.4, on the machine holding the SOURCE signer. Without `--to-key`: for every wallet bound to the
 * key whose owner is not its active quorum and whose owner this machine holds, sign the owner
 * change and send it through the owner relay, with the key's own API key or the device token.
 * With `--to-key <live>` (a revoked key has no active quorum): the device token, and the rebind,
 * which changes the owner and the binding together when the live key has a signer, and only the
 * binding when it has none.
 *
 * Resumable: the relay and the rebind GET first, so a wallet whose owner already landed completes
 * with no new signature, and `GET …/signer` reconciles those before listing. A slot is deleted
 * only after a read-back: a key signer's once no wallet on the account is left on its quorum
 * (never the active one), a legacy per-wallet one once its wallet shows the new owner.
 */
async function keysSignerMove(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, json } = ctx
  const parsed = parseArgs(args, {
    valueFlags: ["--to-key"],
    keyPrefixValueFlags: ["--to-key"],
    booleanFlags: ["--dry-run", "--strict"],
  })
  if ("error" in parsed) {
    writeUsageFailure(deps, `${parsed.error}. ${USAGE_KEYS_SIGNER}`, json)
    return 2
  }
  const [sourceRaw, extra] = parsed.positionals
  if (sourceRaw === undefined || extra !== undefined) {
    writeUsageFailure(deps, USAGE_KEYS_SIGNER, json)
    return 2
  }
  const toKeyRaw = parsed.values["--to-key"]
  const dryRun = parsed.booleans.has("--dry-run")
  const strict = parsed.booleans.has("--strict")
  if (dryRun && toKeyRaw !== undefined) {
    writeUsageFailure(
      deps,
      `--dry-run previews the move onto the key's own signer. To preview a move to another key, run candle tee rebind, which shows the preview before it asks. ${USAGE_KEYS_SIGNER}`,
      json,
    )
    return 2
  }

  await printIdentity(ctx)
  const apiKey = await resolveApiKey(deps, ctx.profile)
  const deviceToken = await resolveDeviceToken(deps, ctx.profile)
  const ownKeyPrefix = apiKey !== undefined ? apiKeyPrefix(apiKey) : undefined

  // The source key: its own API key reads it as `self`; anything else is the device token's.
  let source: string
  let auth: SignerAuth
  if (apiKey !== undefined && toKeyRaw === undefined && (sourceRaw === ownKeyPrefix || sourceRaw === "self")) {
    source = ownKeyPrefix ?? sourceRaw
    auth = { apiKey }
  } else if (deviceToken !== undefined) {
    const resolved = await resolveTargetKey(ctx, deviceToken, sourceRaw, { codePrefix: "KEY_SIGNER" })
    if (!resolved.ok) return resolved.code
    source = resolved.keyPrefix
    auth = { deviceToken }
  } else if (apiKey !== undefined && toKeyRaw === undefined) {
    // Only an API key: `sourceRaw` may be its label, which the key's own read names.
    const self = await readSigner(ctx, "self", { apiKey })
    if (!self.ok) return writeSignerReadFailure(ctx, self)
    const view = self.body as SignerView
    if (sourceRaw !== view.keyPrefix && sourceRaw !== view.keyLabel) {
      writeLocalFailure(
        deps,
        {
          code: "KEY_SIGNER_KEY_MISMATCH",
          message: `This machine's API key is key ${view.keyPrefix}; moving key ${sourceRaw}'s wallets needs that key's API key or the device token.`,
        },
        json,
      )
      return 1
    }
    source = view.keyPrefix
    auth = { apiKey }
  } else {
    writeLocalFailure(
      deps,
      toKeyRaw !== undefined
        ? DEVICE_TOKEN_REQUIRED
        : {
            code: "NO_CREDENTIAL",
            message: "keys signer move needs the key's API key or the device token; this machine has neither.",
          },
      json,
    )
    return 1
  }
  if (!KEY_PREFIX_RE.test(source)) {
    writeUsageFailure(deps, `Not a key prefix: ${source}. ${USAGE_KEYS_SIGNER}`, json)
    return 2
  }

  if (toKeyRaw !== undefined) {
    if (deviceToken === undefined) {
      writeLocalFailure(deps, DEVICE_TOKEN_REQUIRED, json)
      return 1
    }
    return moveToLiveKey(ctx, deviceToken, source, toKeyRaw, strict)
  }

  const read = await readSigner(ctx, "apiKey" in auth ? "self" : source, auth)
  if (!read.ok) return writeSignerReadFailure(ctx, read)
  const view = read.body as SignerView
  const active = activeSigner(view)
  if (active === null) {
    writeLocalFailure(
      deps,
      {
        code: "KEY_SIGNER_MISSING",
        message: `Key ${source} has no active signer, so there is nothing to move its wallets onto. Nothing changed.`,
        suggestion: `Approve one first (candle tee signer new --key ${source} on the trading machine), or, for a revoked key, move the wallets to a live key: candle keys signer move ${source} --to-key <prefix|label> (device token).`,
      },
      json,
    )
    return 1
  }
  if (!view.privyAppId) {
    writeLocalFailure(deps, unsupported, json)
    return 1
  }

  const outcomes: MoveOutcome[] = []
  const used: LocalSigner[] = []
  // `foreign` wallets are bound here but owned by another key's signer: this is the command that
  // moves them, from the machine holding that signer.
  const candidates = [...view.wallets.legacy, ...view.wallets.moving, ...(view.wallets.foreign ?? [])]
  if (dryRun) {
    for (const wallet of candidates) {
      const signer = await localSignerFor(deps, wallet.id, wallet.signerQuorumId)
      outcomes.push({
        walletId: wallet.id,
        label: wallet.label ?? null,
        state: signer === null ? "not-here" : "would-move",
        ...(signer === null ? { owner: ownerOf(wallet) } : {}),
      })
    }
    return reportDryRun(ctx, {
      source,
      target: { keyPrefix: source, fingerprint: active.fingerprint },
      onSigner: view.wallets.onSigner.map((w) => ({ walletId: w.id, label: w.label ?? null })),
      outcomes,
      strict,
    })
  }
  for (const wallet of candidates) {
    const signer = await localSignerFor(deps, wallet.id, wallet.signerQuorumId)
    if (signer === null) {
      outcomes.push({ walletId: wallet.id, label: wallet.label ?? null, state: "not-here", owner: ownerOf(wallet) })
      continue
    }
    const relayed = await relayOwner(
      ctx,
      wallet.id,
      auth,
      signOwnerChange(signer.pem, {
        privyWalletId: wallet.privyWalletId,
        ownerId: active.signerQuorumId,
        appId: view.privyAppId,
      }),
    )
    if (relayed.ok) {
      const forwarded = (relayed.body as { forwarded?: unknown }).forwarded !== false
      outcomes.push({ walletId: wallet.id, label: wallet.label ?? null, state: forwarded ? "moved" : "already" })
      used.push(signer)
      if (!json) writeSuccess(deps, "stderr", `  moved ${name(wallet)}\n`.trim())
    } else {
      const details = errorDetails(relayed)
      const upstreamClass = typeof details.upstreamClass === "string" ? details.upstreamClass : undefined
      const upstreamStatus = typeof details.upstreamStatus === "number" ? details.upstreamStatus : undefined
      outcomes.push({
        walletId: wallet.id,
        label: wallet.label ?? null,
        state: "failed",
        code: relayed.code ?? `HTTP ${relayed.status}`,
        message: relayed.message,
        ...(upstreamClass !== undefined ? { upstreamClass } : {}),
        ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
      })
      if (!json) {
        const suffix = upstreamClass !== undefined ? ` (upstreamClass: ${upstreamClass})` : ""
        notice(
          deps,
          "stderr",
          "danger",
          `  failed ${name(wallet)}: ${relayed.code ?? relayed.status} ${relayed.message}${suffix}\n`.trim(),
        )
      }
    }
  }

  const cleanup = await deleteDrainedSlots(ctx, {
    source,
    auth,
    deviceToken,
    apiKey,
    used,
    targetQuorumId: active.signerQuorumId,
  })
  return reportMove(ctx, {
    source,
    target: { keyPrefix: source, fingerprint: active.fingerprint },
    alreadyOn: view.wallets.onSigner.length,
    outcomes,
    cleanup,
    strict,
  })
}

/** 5.4 with `--to-key`: the rebind route, device token only, chunked like `vault promote --to-key`. */
async function moveToLiveKey(
  ctx: CommandContext,
  deviceToken: string,
  source: string,
  toKeyRaw: string,
  strict = false,
): Promise<number> {
  const { deps, json } = ctx
  const target = await resolveTargetKey(ctx, deviceToken, toKeyRaw, { codePrefix: "KEY_SIGNER" })
  if (!target.ok) return target.code
  const read = await readSigner(ctx, source, { deviceToken })
  if (!read.ok) return writeSignerReadFailure(ctx, read)
  const ids = allSignerWallets(read.body as SignerView).map((w) => w.id)
  const outcomes: MoveOutcome[] = []
  let toKey: RebindResponse["toKey"] | undefined
  // D3: the full hash of the target signer the operator confirmed; owner changes sign to nothing else.
  let pinned: string | null = null
  const used: LocalSigner[] = []
  for (const chunk of chunkWallets(ids)) {
    const preview = await postRebind(ctx, deviceToken, { dryRun: true, toKeyPrefix: target.keyPrefix, wallets: chunk })
    if (!preview.ok) {
      const failure = rebindFailureDetails(preview, {})
      writeLocalFailure(deps, failure, json)
      return 1
    }
    const shown = preview.body as RebindResponse
    toKey ??= shown.toKey
    for (const row of shown.unchanged) outcomes.push({ walletId: row.id, label: row.label, state: "already" })
    if (shown.rebound.length === 0) continue
    // The same rebind `tee rebind` makes, so the same pin check before the first owner change (D3).
    const signer = shown.toKey.signer ?? null
    if (signer !== null && signer.spkiSha256 !== pinned) {
      const confirmed = await confirmSignerPin(ctx, target.keyPrefix, signer, { nothing: REBIND_NOTHING_PINNED })
      if (!confirmed.ok) {
        writeLocalFailure(deps, confirmed.failure, json)
        return 1
      }
      pinned = signer.spkiSha256
    }
    // Remember which key signer owns each wallet now, so its slot can be judged afterwards. A
    // legacy slot is the commit's own to delete (commitRebind), once the owner moved.
    for (const change of shown.ownerChange?.wallets ?? []) {
      const signer = await localSignerFor(deps, change.id, change.signerQuorumId)
      if (signer?.kind === "key") used.push(signer)
    }
    const committed = await commitRebind(
      ctx,
      deviceToken,
      {
        toKeyPrefix: target.keyPrefix,
        walletIds: shown.rebound.map((row) => row.id),
        expect: Object.fromEntries(shown.rebound.map((row) => [row.id, row.fromKeyPrefix])),
      },
      {
        appId: shown.privyAppId,
        fromKeyPrefixes: Object.fromEntries(shown.rebound.map((row) => [row.id, row.fromKeyPrefix])),
        signerSpkiSha256: pinned,
      },
    )
    if (!committed.ok) {
      if ("missing" in committed) writeLocalFailure(deps, missingSignerFailure(committed.missing), json)
      else if ("changed" in committed) writeLocalFailure(deps, committed.changed, json)
      else writeLocalFailure(deps, rebindFailureDetails(committed.result, { fromKeyPrefixes: [source] }), json)
      return 1
    }
    for (const row of (committed.result.body as RebindResponse).rebound) {
      outcomes.push({ walletId: row.id, label: row.label, state: "moved" })
      if (!json) writeSuccess(deps, "stderr", `  moved ${row.label ?? row.id} to ${target.keyPrefix}\n`.trim())
    }
  }
  const cleanup = await deleteDrainedSlots(ctx, { source, auth: { deviceToken }, deviceToken, apiKey: undefined, used })
  return reportMove(ctx, {
    source,
    target: { keyPrefix: target.keyPrefix, fingerprint: toKey?.signer?.fingerprint ?? null },
    alreadyOn: 0,
    outcomes,
    cleanup,
    strict,
  })
}

/**
 * The read-back before any slot is deleted (5.4, T9). Every TEE wallet on the account, with the
 * owner Candle recorded from Privy's read-back: from `GET /wallets` with the API key when it can
 * read the account, else from every key's `GET …/signer` with the device token. `null` when
 * neither can: then nothing is deleted.
 */
async function accountOwners(
  ctx: CommandContext,
  creds: { apiKey?: string; deviceToken?: string },
): Promise<Array<{ id: string; signerQuorumId?: string | null }> | null> {
  if (creds.apiKey !== undefined) {
    const rows: Array<{ _id: string; signerQuorumId?: string }> = []
    let cursor: string | null = null
    let complete = false
    for (let page = 0; page < 1000; page++) {
      const result = await apiRequest(
        `/api/v1/agent/wallets?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        {
          auth: "key",
          credentials: { apiKey: creds.apiKey },
          apiUrl: ctx.apiUrl,
          fetch: ctx.deps.fetch,
          env: ctx.deps.env,
        },
      )
      if (!result.ok) break
      const body = result.body as {
        page?: Array<{ _id: string; signerQuorumId?: string }>
        isDone?: boolean
        continueCursor?: string | null
      }
      rows.push(...(body.page ?? []))
      if (body.isDone === true) {
        complete = true
        break
      }
      cursor = body.continueCursor ?? null
      if (cursor === null) break
    }
    if (complete) return rows.map((row) => ({ id: row._id, signerQuorumId: row.signerQuorumId ?? null }))
  }
  if (creds.deviceToken !== undefined) {
    const keys = await apiRequest("/api/v1/agent/keys", {
      auth: "device",
      credentials: { deviceToken: creds.deviceToken },
      apiUrl: ctx.apiUrl,
      fetch: ctx.deps.fetch,
      env: ctx.deps.env,
    })
    if (!keys.ok) return null
    const out: Array<{ id: string; signerQuorumId?: string | null }> = []
    for (const key of (keys.body as { keys?: Array<{ keyPrefix: string }> } | null)?.keys ?? []) {
      const read = await readSigner(ctx, key.keyPrefix, { deviceToken: creds.deviceToken })
      if (!read.ok) return null
      out.push(...allSignerWallets(read.body as SignerView))
    }
    return out
  }
  return null
}

interface Cleanup {
  deleted: string[]
  kept: Array<{ slot: string; reason: string }>
}

async function deleteDrainedSlots(
  ctx: CommandContext,
  opts: {
    source: string
    auth: SignerAuth
    deviceToken?: string
    apiKey?: string
    /** Signers that moved a wallet in this run. A legacy one is judged by its wallet alone. */
    used: LocalSigner[]
    /** The quorum the wallets moved onto, when there is one. */
    targetQuorumId?: string
  },
): Promise<Cleanup> {
  const { deps } = ctx
  const cleanup: Cleanup = { deleted: [], kept: [] }
  // Key-signer slots to judge: the source key's approved ones, and any used as a signer here.
  const candidates = new Map<string, KeySignerEntry>()
  for (const entry of await localKeySigners(deps, opts.source)) {
    if (entry.signerQuorumId !== undefined) candidates.set(keySignerRef(entry.keyPrefix, entry.spkiSha256), entry)
  }
  for (const signer of opts.used) {
    if (signer.kind === "key")
      candidates.set(keySignerRef(signer.entry.keyPrefix, signer.entry.spkiSha256), signer.entry)
  }
  const legacyUsed = opts.used.filter((s): s is Extract<LocalSigner, { kind: "legacy" }> => s.kind === "legacy")
  if (candidates.size === 0 && legacyUsed.length === 0) return cleanup

  const owners = await accountOwners(ctx, { apiKey: opts.apiKey, deviceToken: opts.deviceToken })
  if (owners === null) {
    const reason = "could not read every wallet's owner back (needs the device token, or a key with account:read)"
    for (const ref of candidates.keys()) cleanup.kept.push({ slot: ref, reason })
    for (const signer of legacyUsed) cleanup.kept.push({ slot: walletSignerRef(signer.walletId), reason })
    return cleanup
  }
  const quorumOf = new Map(owners.map((w) => [w.id, w.signerQuorumId ?? null]))

  for (const [ref, entry] of candidates) {
    // Never the active signer of its key (5.4).
    const read = await readSigner(
      ctx,
      opts.apiKey !== undefined && apiKeyPrefix(opts.apiKey) === entry.keyPrefix ? "self" : entry.keyPrefix,
      opts.apiKey !== undefined && apiKeyPrefix(opts.apiKey) === entry.keyPrefix
        ? { apiKey: opts.apiKey }
        : opts.deviceToken !== undefined
          ? { deviceToken: opts.deviceToken }
          : opts.auth,
    )
    if (!read.ok) {
      cleanup.kept.push({ slot: ref, reason: `could not read key ${entry.keyPrefix}'s signer` })
      continue
    }
    const active = activeSigner(read.body as SignerView)
    if (active !== null && active.spkiSha256 === entry.spkiSha256) continue
    const left = owners.filter((w) => w.signerQuorumId === entry.signerQuorumId).length
    if (left > 0) {
      cleanup.kept.push({ slot: ref, reason: `${plural(left, "wallet")} still on it` })
      continue
    }
    await deleteKeySignerEntry(deps, entry)
    cleanup.deleted.push(ref)
  }
  for (const signer of legacyUsed) {
    // A legacy slot goes only once its wallet's read-back shows the target quorum (5.4).
    if (opts.targetQuorumId === undefined || quorumOf.get(signer.walletId) !== opts.targetQuorumId) {
      cleanup.kept.push({ slot: walletSignerRef(signer.walletId), reason: "the read-back does not show the new owner" })
      continue
    }
    await deps.store.delete(walletSignerRef(signer.walletId))
    cleanup.deleted.push(walletSignerRef(signer.walletId))
  }
  return cleanup
}

function reportMove(
  ctx: CommandContext,
  report: {
    source: string
    target: { keyPrefix: string; fingerprint: string | null }
    alreadyOn: number
    outcomes: MoveOutcome[]
    cleanup: Cleanup
    /** `--strict`: a wallet this machine could not move is a failure (exit 1). */
    strict?: boolean
  },
): number {
  const { deps, json } = ctx
  const count = (state: MoveOutcome["state"]) => report.outcomes.filter((o) => o.state === state)
  const failed = count("failed")
  const notHere = count("not-here")
  const exit = failed.length > 0 || (report.strict === true && notHere.length > 0) ? 1 : 0
  if (json) {
    deps.stdout.write(
      `${JSON.stringify({
        ok: exit === 0,
        command: "keys signer move",
        keyPrefix: report.source,
        target: report.target,
        moved: count("moved").map((o) => o.walletId),
        already: count("already").map((o) => o.walletId),
        failed: failed.map(({ walletId, code, message, upstreamClass, upstreamStatus }) => ({
          walletId,
          code,
          message,
          ...(upstreamClass !== undefined ? { upstreamClass } : {}),
          ...(upstreamStatus !== undefined ? { upstreamStatus } : {}),
        })),
        notOnThisMachine: notHere.map((o) => o.walletId),
        slots: report.cleanup,
      })}\n`,
    )
    return exit
  }
  writeFields(
    deps,
    "stdout",
    [
      ["Source key", report.source],
      ["Target key", report.target.keyPrefix],
      ["Fingerprint", report.target.fingerprint],
      ["Moved", count("moved").length],
      ["Already there", count("already").length],
      ["Before this run", report.alreadyOn],
    ],
    "Signer move",
  )
  if (!report.target.fingerprint)
    notice(deps, "stdout", "warning", "Binding only: the target key has no signer, so the owners stay.")
  const lines: string[] = []
  if (failed.length > 0) {
    lines.push(`${plural(failed.length, "wallet")} failed; run the same command again:`)
    for (const o of failed) {
      const suffix = o.upstreamClass !== undefined ? ` (upstreamClass: ${o.upstreamClass})` : ""
      lines.push(`  ${o.label ?? o.walletId}: ${o.code} ${o.message ?? ""}${suffix}`)
    }
  }
  if (notHere.length > 0) {
    lines.push(
      `${plural(notHere.length, "wallet")} ${notHere.length === 1 ? "is" : "are"} owned by a signer this machine does not hold; run this on the machine that holds it: ${notHere.map((o) => `${o.label ?? o.walletId}${o.owner ? ` (${ownedBy(o.owner)})` : ""}`).join(", ")}`,
    )
  }
  for (const slot of report.cleanup.deleted) lines.push(`Deleted ${slot}: no wallet is left on it.`)
  for (const kept of report.cleanup.kept) lines.push(`Kept ${kept.slot}: ${kept.reason}.`)
  for (const line of lines) notice(deps, "stdout", failed.length > 0 ? "warning" : "note", line)
  return exit
}

// ── candle tee signer remove (BE-690) ─────────────────────────────────────────────────────────

const USAGE_TEE_SIGNER_REMOVE = "Usage: candle tee signer remove --key <prefix|label> [--json]"

/**
 * Deletes a key signer stored on this machine, after the server has recorded it gone. Refuses,
 * and deletes nothing, while a live TEE wallet is still owned by that quorum. The server is told
 * first: a failure leaves the local key where it is, and a retry after `absent` finishes the delete.
 */
async function teeSignerRemove(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, json } = ctx
  const parsed = parseArgs(args, { valueFlags: ["--key"] })
  if ("error" in parsed) {
    writeUsageFailure(deps, `${parsed.error}. ${USAGE_TEE_SIGNER_REMOVE}`, json)
    return 2
  }
  const keyRaw = parsed.values["--key"]
  if (!keyRaw) {
    writeUsageFailure(deps, `--key is required. ${USAGE_TEE_SIGNER_REMOVE}`, json)
    return 2
  }
  if (parsed.positionals.length > 0) {
    writeUsageFailure(deps, `Unexpected argument: ${parsed.positionals[0]}. ${USAGE_TEE_SIGNER_REMOVE}`, json)
    return 2
  }

  await printIdentity(ctx)
  const deviceToken = await resolveDeviceToken(deps, ctx.profile)
  const apiKey = deviceToken ? undefined : await resolveApiKey(deps, ctx.profile)
  if (!deviceToken && !apiKey) {
    writeLocalFailure(
      deps,
      {
        code: "KEY_SIGNER_AUTH_REQUIRED",
        message: "Removing a signer tells the server it is gone, which needs the device token or this key's API key.",
        suggestion:
          "Run candle auth login on the owner machine, or configure the key's API key on the trading machine.",
      },
      json,
    )
    return 1
  }

  let keyPrefix: string
  let auth: SignerAuth
  if (deviceToken) {
    const target = await resolveTargetKey(ctx, deviceToken, keyRaw, { codePrefix: "KEY_SIGNER" })
    if (!target.ok) return target.code
    keyPrefix = target.keyPrefix
    auth = { deviceToken }
  } else {
    const first = await readSigner(ctx, "self", { apiKey: apiKey as string })
    if (!first.ok) return writeSignerReadFailure(ctx, first)
    const view = first.body as SignerView
    if (keyRaw !== view.keyPrefix && keyRaw !== view.keyLabel) {
      writeLocalFailure(
        deps,
        {
          code: "KEY_SIGNER_KEY_MISMATCH",
          message: `This machine's API key is key ${view.keyPrefix}${view.keyLabel ? ` (${labelCell(view.keyLabel)})` : ""}, not ${keyRaw}.`,
          suggestion: `Pass --key ${view.keyPrefix}, or run this on the owner machine with the device token.`,
        },
        json,
      )
      return 1
    }
    keyPrefix = view.keyPrefix
    auth = { apiKey: apiKey as string }
  }

  const entries = await localKeySigners(deps, keyPrefix)
  if (entries.length === 0) {
    writeLocalFailure(
      deps,
      {
        code: "KEY_SIGNER_NOT_LOCAL",
        message: `This machine holds no key signer for key ${keyPrefix}.`,
        suggestion: "Nothing was sent. A signer lives on the machine that ran candle tee signer new.",
      },
      json,
    )
    return 1
  }

  const removed: { fingerprint: string; spkiSha256: string; state: string }[] = []
  const kept: { fingerprint: string; code: string; message: string; suggestion?: string }[] = []
  for (const entry of entries) {
    const result = await retireSigner(ctx, auth, keyPrefix, {
      spkiSha256: entry.spkiSha256,
      ...(entry.signerQuorumId ? { signerQuorumId: entry.signerQuorumId } : {}),
    })
    if (!result.ok) {
      if (result.status === 404 && result.code === undefined) {
        if (removed.length === 0 && kept.length === 0) {
          writeLocalFailure(deps, unsupported, json)
          return 1
        }
        kept.push({ fingerprint: entry.fingerprint, code: unsupported.code, message: unsupported.message })
        continue
      }
      kept.push({
        fingerprint: entry.fingerprint,
        code: result.code ?? "REQUEST_FAILED",
        message: result.message,
        ...(result.code === "KEY_SIGNER_OWNS_WALLETS"
          ? { suggestion: `Move them first: candle keys signer move ${keyPrefix}` }
          : {}),
      })
      continue
    }
    const state = (result.body as { state?: string } | null)?.state ?? "retired"
    try {
      await deleteKeySignerEntry(deps, entry)
    } catch (error) {
      kept.push({
        fingerprint: entry.fingerprint,
        code: "KEY_SIGNER_LOCAL_DELETE_FAILED",
        message: `The server no longer has this signer, but this machine could not delete it: ${error instanceof Error ? error.message : String(error)}`,
        suggestion: `Run candle tee signer remove --key ${keyPrefix} again.`,
      })
      continue
    }
    removed.push({ fingerprint: entry.fingerprint, spkiSha256: entry.spkiSha256, state })
  }

  const exit = kept.length > 0 ? 1 : 0
  if (json) {
    deps.stdout.write(`${JSON.stringify({ ok: exit === 0, command: "tee signer remove", keyPrefix, removed, kept })}\n`)
    return exit
  }
  const lines: string[] = []
  for (const row of removed) {
    const where = row.state === "absent" ? "already gone on the server" : "gone on the server"
    lines.push(`Removed signer ${row.fingerprint} for key ${keyPrefix} (${where}).`)
  }
  for (const row of kept) {
    lines.push(`Kept signer ${row.fingerprint}: ${row.code} ${row.message}`)
    if (row.suggestion) lines.push(row.suggestion)
  }
  deps.stdout.write(`${lines.join("\n")}\n`)
  return exit
}

// ── doctor (5.6) ──────────────────────────────────────────────────────────────────────────────

/**
 * `doctor`'s key-signer rows, on a machine that holds a key signer: every `key_signer_*` it
 * indexes and every `wallet_signer_*` the current key's wallets need, each opened and checked
 * (FAIL when it cannot be); the key's active signer when its full hash matches no local slot
 * (WARN: its wallets trade from another machine); and a device token beside a key signer (WARN,
 * D2). On an owner machine the warning says to remove the signer; when every local signer owns
 * no wallets, it says so and names `tee signer remove` (BE-690). The network read is best-effort:
 * a failed read adds no row and does not claim the signer is idle.
 *
 * `reachableWalletIds` are the wallets `localSignerFor` finds a signer for that opens: the key
 * signer holding the wallet's quorum, else its own `wallet_signer_<id>`. On a machine with no key
 * signer only `walletIds` (the key's active wallets) are looked up, with no request; there a store
 * that cannot be opened adds no row, as it never did, since nothing says this machine signs, and
 * its first error ends the look-up.
 */
export async function keySignerDoctorReport(
  ctx: CommandContext,
  creds: { apiKey?: string; deviceToken?: string; role?: "owner" | "bot"; walletIds?: readonly string[] },
): Promise<{ rows: CheckRow[]; hasSigners: boolean; reachableWalletIds: string[]; locked: boolean }> {
  const { deps } = ctx
  const rows: CheckRow[] = []
  const entries = await localKeySigners(deps)
  if (entries.length === 0) {
    const reachableWalletIds: string[] = []
    for (const id of creds.walletIds ?? []) {
      let stored: string | null
      try {
        stored = await deps.store.get(walletSignerRef(id))
      } catch {
        // A locked or hung store answers every slot alike, each after its own wait and perhaps
        // its own unlock prompt, so the first error ends the look-up.
        break
      }
      if (stored === null) continue
      const problem = signerSlotProblem(stored)
      if (problem === null) reachableWalletIds.push(id)
      else rows.push({ check: "Signer slot", state: "FAIL", detail: `${walletSignerRef(id)}: ${problem}` })
    }
    return { rows, hasSigners: rows.length + reachableWalletIds.length > 0, reachableWalletIds, locked: false }
  }
  let view: SignerView | null = null
  if (creds.apiKey !== undefined) {
    const read = await readSigner(ctx, "self", { apiKey: creds.apiKey }).catch(() => null)
    if (read?.ok) view = read.body as SignerView
  }

  const problems: string[] = []
  const readableQuorums = new Set<string>()
  let locked = false
  for (const entry of entries) {
    const ref = keySignerRef(entry.keyPrefix, entry.spkiSha256)
    let stored: string | null
    try {
      stored = await deps.store.get(ref)
    } catch (error) {
      locked ||= error instanceof SecretStoreLockedError
      problems.push(
        error instanceof SecretStoreLockedError
          ? "cannot be opened: keychain locked"
          : `${entry.fingerprint}: cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
      )

      continue
    }
    if (stored === null) {
      problems.push(`${ref} (${entry.fingerprint}): missing from the secret store`)
      continue
    }
    const problem = signerSlotProblem(stored, entry.spkiSha256)
    if (problem !== null) problems.push(`${ref} (${entry.fingerprint}): ${problem}`)
    else if (entry.signerQuorumId) readableQuorums.add(entry.signerQuorumId)
  }

  // The legacy per-wallet signers the current key's wallets need: those not on a local key signer.
  const perWalletReachable: string[] = []
  if (creds.apiKey !== undefined && view !== null) {
    const quorums = new Set(entries.flatMap((e) => (e.signerQuorumId ? [e.signerQuorumId] : [])))
    for (const wallet of allSignerWallets(view)) {
      if (wallet.signerQuorumId && quorums.has(wallet.signerQuorumId)) continue
      const ref = walletSignerRef(wallet.id)
      let stored: string | null
      try {
        stored = await deps.store.get(ref)
      } catch (error) {
        locked ||= error instanceof SecretStoreLockedError
        problems.push(
          error instanceof SecretStoreLockedError
            ? "cannot be opened: keychain locked"
            : `${ref}: cannot be opened: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }
      if (stored === null) continue // on another machine, which is not a fault
      const problem = signerSlotProblem(stored)
      if (problem !== null) problems.push(`${ref}: ${problem}`)
      else perWalletReachable.push(wallet.id)
    }
  }

  for (const problem of problems) rows.push({ check: "Signer slot", state: "FAIL", detail: problem })
  if (entries.length > 0 && problems.length === 0) {
    rows.push({
      check: "Key signers",
      state: "PASS",
      detail: entries
        .map((e) => `${e.keyPrefix} ${e.fingerprint}${e.signerQuorumId === undefined ? " (pending)" : ""}`)
        .join(", "),
    })
  }
  const active = view !== null ? activeSigner(view) : null
  if (active !== null && !entries.some((e) => e.spkiSha256 === active.spkiSha256)) {
    rows.push({
      check: "Key signer",
      state: "WARN",
      detail: `key ${view?.keyPrefix}'s active signer ${active.fingerprint} is not on this machine; its wallets trade from the machine that holds it`,
    })
  }
  if (creds.deviceToken !== undefined && entries.length > 0) {
    const idle = creds.role === undefined ? null : await localSignersIdle(ctx, entries, view, creds)
    const prefixes = [...new Set(entries.map((entry) => entry.keyPrefix))]
    rows.push({
      check: "Device token beside signer",
      // Information, not a warning: holding both is a normal state on an owner machine and during a move.
      state: "PASS",
      detail:
        creds.role === undefined
          ? DOCTOR_DEVICE_TOKEN_LINE
          : deviceTokenBesideSignerDetail({ role: creds.role, idle, prefixes }),
    })
  }
  const reachableWalletIds =
    view === null
      ? []
      : [
          ...allSignerWallets(view)
            .filter((wallet) => wallet.signerQuorumId && readableQuorums.has(wallet.signerQuorumId))
            .map((wallet) => wallet.id),
          ...perWalletReachable,
        ]
  return { rows, hasSigners: true, reachableWalletIds, locked }
}

/** True when every local quorum was read and owns no wallet on its key. Null when a read failed. */
async function localSignersIdle(
  ctx: CommandContext,
  entries: KeySignerEntry[],
  selfView: SignerView | null,
  creds: { deviceToken?: string },
): Promise<boolean | null> {
  const views = new Map<string, SignerView | null>()
  for (const prefix of new Set(entries.map((entry) => entry.keyPrefix))) {
    if (selfView?.keyPrefix === prefix) {
      views.set(prefix, selfView)
      continue
    }
    if (creds.deviceToken === undefined) {
      views.set(prefix, null)
      continue
    }
    const read = await readSigner(ctx, prefix, { deviceToken: creds.deviceToken }).catch(() => null)
    views.set(prefix, read?.ok ? (read.body as SignerView) : null)
  }
  let idle = true
  for (const entry of entries) {
    if (!entry.signerQuorumId) continue
    const loaded = views.get(entry.keyPrefix)
    if (!loaded) return null
    if (allSignerWallets(loaded).some((wallet) => wallet.signerQuorumId === entry.signerQuorumId)) idle = false
  }
  return idle
}

export async function keySignerDoctorRows(
  ctx: CommandContext,
  creds: { apiKey?: string; deviceToken?: string; role?: "owner" | "bot" },
): Promise<CheckRow[]> {
  return (await keySignerDoctorReport(ctx, creds)).rows
}
