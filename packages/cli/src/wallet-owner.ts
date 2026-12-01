/**
 * Who owns a TEE wallet, as the server's `owner` field says it (SWAR-136 F1), and the words the CLI
 * uses for it. One place, so `tee check`, `tee rebind`, `wallet --all`, `keys wallets`, `tee status`
 * and `keys signer move` cannot describe the same wallet three ways.
 *
 * The field is absent from an API that has not been promoted yet. Every caller treats absence as
 * "unknown to this reader" and keeps its older text; `unknown` here is the server's own answer for
 * a wallet with no recorded owner, which is a different thing.
 */

import type { Deps } from "./deps"
import { keySignerRef, localKeySigners } from "./key-signers"
import { walletSignerRef } from "./secret-store"

export type WalletOwnerState = "active" | "superseded" | "revoked-key"

export type WalletOwner =
  | { kind: "key-signer"; keyPrefix: string; fingerprint: string; state: WalletOwnerState; keyLabel?: string }
  | { kind: "per-wallet" }
  | { kind: "unknown" }

export function isWalletOwner(value: unknown): value is WalletOwner {
  if (!value || typeof value !== "object") return false
  const owner = value as Record<string, unknown>
  if (owner.kind === "per-wallet" || owner.kind === "unknown") return true
  return (
    owner.kind === "key-signer" &&
    typeof owner.keyPrefix === "string" &&
    typeof owner.fingerprint === "string" &&
    (owner.state === "active" || owner.state === "superseded" || owner.state === "revoked-key")
  )
}

/** The owner a row carries, or `undefined` when the server did not send a well-formed one. */
export function ownerOf(row: { owner?: unknown } | undefined | null): WalletOwner | undefined {
  return row && isWalletOwner(row.owner) ? row.owner : undefined
}

/** `key VOZ4ti6Z's signer CNDL-XXXX-XXXX-XXXX`. */
export function keySignerPhrase(owner: Extract<WalletOwner, { kind: "key-signer" }>): string {
  return `key ${owner.keyPrefix}'s signer ${owner.fingerprint}`
}

/** The owner column and the `owner` line: `key VOZ4ti6Z`, `per-wallet`, `unknown`, `(here)` when held locally. */
export function ownerCell(owner: WalletOwner, here: boolean | undefined): string {
  const base =
    owner.kind === "key-signer"
      ? `key ${owner.keyPrefix}${owner.state === "superseded" ? " (previous signer)" : owner.state === "revoked-key" ? " (revoked key)" : ""}`
      : owner.kind
  return here === true ? `${base} (here)` : base
}

/** The second line of every refusal that names an owner this machine cannot reach. */
export function recoveryLine(wallet: { label?: string | null; id: string; address?: string }): string {
  const name = wallet.label ? wallet.label : wallet.id
  return `If that machine is gone, the funds come back with candle tee disable ${name}, then candle tee sweep ${wallet.address ?? "<address>"}.`
}

/** The repair for a wallet bound to `homeKey` but owned by another key's signer. */
export function repairLine(homeKey: string, owner: Extract<WalletOwner, { kind: "key-signer" }>): string {
  return `To trade it from here, give key ${homeKey} a signer, then run candle keys signer move ${homeKey} on the machine holding ${owner.keyPrefix}'s signer.`
}

/**
 * Whether this machine holds the signer that owns the wallet. A key signer is matched by its key
 * prefix and fingerprint (the lifecycle and assignment reads carry no quorum id); a per-wallet
 * owner by the wallet's own slot. `unknown` is never here.
 */
export async function ownerHere(deps: Deps, owner: WalletOwner, walletId: string): Promise<boolean> {
  if (owner.kind === "key-signer") {
    const entries = await localKeySigners(deps, owner.keyPrefix)
    // Matched like `localSignerFor`: the config entry AND the secret behind it, so a copied
    // config or a locked or missing keychain slot is not "here".
    for (const entry of entries) {
      if (entry.fingerprint !== owner.fingerprint || entry.signerQuorumId === undefined) continue
      try {
        if ((await deps.store.get(keySignerRef(entry.keyPrefix, entry.spkiSha256))) !== null) return true
      } catch {}
    }
    return false
  }
  if (owner.kind === "per-wallet") {
    try {
      return (await deps.store.get(walletSignerRef(walletId))) !== null
    } catch {
      return false
    }
  }
  return false
}
