/**
 * Ember Phase 2 (BE-136, CC-02, ED-2, ED-3, ED-4): the vault's crypto primitives, and only those.
 *
 * Four of them, which is the count the appendix promises: Argon2id, AES-256-GCM, HKDF-SHA-256 and
 * canonical JSON (that one lives in `canonical-json.ts`). There is deliberately no fifth: ED-1
 * chose the canonical header as the index blob's associated data precisely so that the format
 * needs no header MAC and no header key.
 *
 * Argon2id comes from `@noble/hashes/argon2` (ED-2) because a KDF compiled into a signed binary
 * has to be a fixed set of bytes that behaves identically in the npm bundle under Node, in the
 * Bun-compiled binaries, and in the agentic mirror. It is pure JavaScript, so `bun build` inlines
 * it; a native addon cannot be compiled into a single-file binary and a WASM blob is a second
 * artifact to pin. ED-2 records `hash-wasm` as the fallback if T32's measurements are
 * unacceptable. Everything else is WebCrypto, as v1 already is.
 *
 * Base64url, unpadded, is the encoding for EVERY binary field in the file. CC-01 names it for
 * `vaultId` and the id lists and does not name one for `iv`, `ciphertext` or `salt`; one encoding
 * for the whole file is what makes the appendix's "parse the JSON" step a sentence rather than a
 * table, so that is the reading taken here.
 */
import { argon2idAsync } from "@noble/hashes/argon2"
import { sha256 } from "@noble/hashes/sha256"
import { base64urlnopad } from "@scure/base"
import { canonicalBytes } from "./canonical-json"
import { VaultError } from "./errors"
import { ownSecret, secretBuffer, wipe } from "./hygiene"

// ── Encoding ──────────────────────────────────────────────────────────────────────────────────

export function b64u(bytes: Uint8Array): string {
  return base64urlnopad.encode(bytes)
}

/** Decodes a base64url field, refusing anything that is not one rather than returning garbage. */
export function unb64u(value: unknown, field: string): Uint8Array {
  if (typeof value !== "string") throw new VaultError("VAULT_UNREADABLE", `${field} is not a string.`)
  try {
    return base64urlnopad.decode(value)
  } catch {
    throw new VaultError("VAULT_UNREADABLE", `${field} is not base64url.`)
  }
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(secretBuffer(length))
}

/** Constant-time-ish equality. Used on public values (addresses, tags already checked by AEAD). */
export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}

// ── Argon2id (ED-3) ───────────────────────────────────────────────────────────────────────────

/** The defaults ED-3 fixes. RFC 9106 section 4's second recommended option, with `p = 1`. */
export const ARGON2_DEFAULTS = { version: 19, m: 65_536, t: 3, p: 1 } as const
export const ARGON2_SALT_BYTES = 16
export const KEK_BYTES = 32
export const DEK_BYTES = 32

/**
 * ED-3's accepted bounds ON READ. A file outside them is refused BEFORE any derivation runs, which
 * is the point: the floor is OWASP's minimum so a downgraded file cannot ask this CLI to derive
 * something cheap, and the ceiling stops a hostile file from asking for gigabytes of working
 * memory before anyone has typed a passphrase.
 */
export const ARGON2_BOUNDS = {
  m: { min: 19_456, max: 1_048_576 },
  t: { min: 2, max: 16 },
  p: { min: 1, max: 4 },
  version: 19,
  saltBytes: { min: 16, max: 64 },
  outputBytes: 32,
} as const

export interface Argon2Params {
  name: "argon2id"
  version: number
  m: number
  t: number
  p: number
  /** base64url, 16 to 64 bytes. */
  salt: string
}

/** Refuses a KDF record outside ED-3's bounds. Runs before any derivation, never after. */
export function assertKdfInBounds(kdf: Argon2Params): void {
  const fail = (detail: string): never => {
    throw new VaultError(
      "VAULT_KDF_OUT_OF_BOUNDS",
      `The vault's KDF parameters are outside the accepted range: ${detail}`,
      {
        suggestion: "This file was not written by this CLI. Nothing was derived and nothing was written.",
      },
    )
  }
  if (kdf.name !== "argon2id") fail(`kdf.name is ${JSON.stringify(kdf.name)}, expected "argon2id"`)
  if (kdf.version !== ARGON2_BOUNDS.version) fail(`version ${kdf.version}, expected ${ARGON2_BOUNDS.version}`)
  for (const [key, bounds] of [
    ["m", ARGON2_BOUNDS.m],
    ["t", ARGON2_BOUNDS.t],
    ["p", ARGON2_BOUNDS.p],
  ] as const) {
    const value = kdf[key]
    if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
      fail(`${key} is ${value}, accepted range ${bounds.min} to ${bounds.max}`)
    }
  }
  const salt = unb64u(kdf.salt, "kdf.salt")
  if (salt.length < ARGON2_BOUNDS.saltBytes.min || salt.length > ARGON2_BOUNDS.saltBytes.max) {
    fail(
      `salt is ${salt.length} bytes, accepted range ${ARGON2_BOUNDS.saltBytes.min} to ${ARGON2_BOUNDS.saltBytes.max}`,
    )
  }
}

export function freshArgon2Params(): Argon2Params {
  const salt = crypto.getRandomValues(new Uint8Array(ARGON2_SALT_BYTES))
  return { name: "argon2id", ...(testCostOverride ?? ARGON2_DEFAULTS), salt: b64u(salt) }
}

/**
 * A TEST-ONLY cost override for newly created vaults, and nothing else.
 *
 * ED-3's default costs about 1.6 seconds per derivation on a small VPS, which is the point of it.
 * A suite that creates and re-opens vaults dozens of times would spend minutes inside Argon2
 * proving something the vectors already prove, so the tests write vaults at the BOUNDS FLOOR
 * (`m = 19456`, `t = 2`, the OWASP minimum ED-3 accepts on read) and keep their assertions about
 * behaviour rather than about cost.
 *
 * Why a module-level seam rather than an environment variable or a flag: a variable or a flag is
 * reachable from a real invocation, and "weaken this vault's KDF" is the last thing that should be
 * reachable from one. The only writers of this are `*.test.ts` files and the test-support helper,
 * which `crypto.test.ts` asserts by grep, exactly as T39 asserts that nothing reads
 * `CANDLE_KEYSTORE_PASSPHRASE`'s value. It affects only what a NEW envelope records; reading an
 * existing vault always uses that vault's own recorded parameters.
 */
let testCostOverride: { version: number; m: number; t: number; p: number } | null = null

export function setTestKdfCost(cost: { version: number; m: number; t: number; p: number } | null): void {
  testCostOverride = cost
}

/**
 * A TEST-ONLY switch that lets `derivePassphraseKek` hand back a KEK it already derived from the
 * very same inputs, and nothing else (BE-383).
 *
 * A vault suite derives the same KEK over and over: `vault init` wraps and then re-opens, every
 * command unlocks, `new-key` re-opens through the factor to verify its write. Measured on
 * 2026-09-25, the CLI suite ran 3,845 derivations of which 711 had distinct inputs, and Argon2
 * was 91% of its time. With this on, each distinct (passphrase, salt, m, t, p, version) is still
 * derived by the real Argon2id exactly once; a repeat returns a fresh copy of that output.
 *
 * What it does not change: `assertKdfInBounds` still runs first on every call, the notice is still
 * written, and the recorded parameters are still the ones derived with, so a wrong passphrase, a
 * tampered salt or out-of-bounds parameters behave exactly as they do with it off. Each caller
 * still owns and zeroes the buffer it is given. Same discipline as `setTestKdfCost`: a module
 * seam, never a variable or a flag, and `crypto.test.ts` asserts by grep that only tests and the
 * test helper write it.
 */
let testKekReuse: Map<string, Uint8Array> | null = null

export function setTestKekReuse(on: boolean): boolean {
  const prev = testKekReuse !== null
  if (testKekReuse) for (const kek of testKekReuse.values()) wipe(kek)
  testKekReuse = on ? new Map() : null
  return prev
}

/**
 * A TEST-ONLY execution cost override for `derivePassphraseKek`, scoped strictly to vaults whose
 * recorded KDF parameters match `whenRecorded` (e.g. `CHEAP_KDF`).
 *
 * Even at the OWASP bounds floor (`m = 19456`, `t = 2`), pure-JS Argon2id takes hundreds of
 * milliseconds per unique `(passphrase, salt)`, so suites that create hundreds of fresh vaults
 * spend minutes inside Argon2id. With this seam active, `assertKdfInBounds` still enforces the
 * production bounds on the recorded header, the derivation notice still prints the recorded cost,
 * and vaults recorded with production defaults (`ARGON2_DEFAULTS`) ALWAYS run full production
 * Argon2id untouched. Only `*.test.ts` files and `vault/test-vault.ts` may reference this seam,
 * enforced by grep in `crypto.test.ts`.
 */
export interface TestKdfWorkOverride {
  whenRecorded: { version: number; m: number; t: number; p: number }
  runWith: { m: number; t: number; p: number }
}

let testKdfWorkOverride: TestKdfWorkOverride | null = null

export function setTestKdfWorkOverride(override: TestKdfWorkOverride | null): TestKdfWorkOverride | null {
  const prev = testKdfWorkOverride
  testKdfWorkOverride = override
  if (testKekReuse) {
    for (const kek of testKekReuse.values()) wipe(kek)
    testKekReuse.clear()
  }
  return prev
}

function effectiveArgon2Work(kdf: Argon2Params): { m: number; t: number; p: number } {
  const override = testKdfWorkOverride
  if (
    override &&
    kdf.version === override.whenRecorded.version &&
    kdf.m === override.whenRecorded.m &&
    kdf.t === override.whenRecorded.t &&
    kdf.p === override.whenRecorded.p
  ) {
    return override.runWith
  }
  return { m: kdf.m, t: kdf.t, p: kdf.p }
}

function kekReuseKey(passphrase: string, kdf: Argon2Params, work: { m: number; t: number; p: number }): string {
  const inputs = JSON.stringify([passphrase, kdf.salt, kdf.m, kdf.t, kdf.p, kdf.version, work.m, work.t, work.p])
  return b64u(sha256(new TextEncoder().encode(inputs)))
}

/**
 * The passphrase KEK. `notice` is written before the derivation starts because a silent second of
 * nothing reads as a hang (CC-02); it names the cost and never the passphrase or a derived byte.
 *
 * The returned buffer is the caller's to zero, and every caller does it through `withSecret`.
 */
export async function derivePassphraseKek(
  passphrase: string,
  kdf: Argon2Params,
  notice?: (line: string) => void,
  derivationLabel = "Deriving the vault key",
): Promise<Uint8Array> {
  assertKdfInBounds(kdf)
  notice?.(`${derivationLabel} (Argon2id, ${Math.round(kdf.m / 1024)} MiB)\n`)
  const work = effectiveArgon2Work(kdf)
  const reuseKey = testKekReuse ? kekReuseKey(passphrase, kdf, work) : null
  const reused = reuseKey ? testKekReuse?.get(reuseKey) : undefined
  if (reused) return ownSecret(Uint8Array.from(reused))
  const salt = unb64u(kdf.salt, "kdf.salt")
  // `argon2idAsync` yields to the event loop between passes, so the notice above actually reaches
  // the terminal before the CPU disappears for a second.
  const kek = await argon2idAsync(passphrase, salt, {
    t: work.t,
    m: work.m,
    p: work.p,
    version: kdf.version,
    dkLen: ARGON2_BOUNDS.outputBytes,
  })
  if (reuseKey) testKekReuse?.set(reuseKey, Uint8Array.from(kek))
  return ownSecret(kek)
}

// ── AES-256-GCM and HKDF (ED-4) ───────────────────────────────────────────────────────────────

export interface Blob {
  iv: string
  ciphertext: string
}

/** Imports 32 raw bytes as a non-extractable AES-GCM key. The bytes stay the caller's to zero. */
export async function importAesKey(raw: Uint8Array): Promise<CryptoKey> {
  if (raw.length !== 32) throw new VaultError("VAULT_UNREADABLE", `expected a 32-byte key, got ${raw.length}`)
  return crypto.subtle.importKey("raw", raw as BufferSource, { name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ])
}

/**
 * ED-4's payload key: one HKDF-SHA-256 expansion of the DEK, salted with the vault id and labelled
 * for this format version, that encrypts the index, the root blob and every key blob. Returned as
 * a non-extractable `CryptoKey`, so the derived bytes never exist as a buffer this code could
 * leak; the raw DEK the caller passed in is still the caller's to zero.
 */
export async function derivePayloadKey(dek: Uint8Array, vaultId: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", dek as BufferSource, "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: vaultId as BufferSource,
      info: new TextEncoder().encode("candle-vault/v2/payload"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

/** The `hmac-secret` output is 32 bytes for one salt; ED-11 sends exactly one. */
export const PRF_OUTPUT_BYTES = 32

/**
 * ED-4's security key KEK: HKDF-SHA-256 over the user-verified `hmac-secret` output, salted with
 * the vault id and labelled for this format version, the same derivation a platform passkey's PRF
 * output will get in PR G. Returned as a non-extractable `CryptoKey`, so the KEK bytes never exist
 * as a buffer this code could leak; `prfOutput` stays the caller's to zero, and every caller does
 * it the moment this returns.
 */
export async function derivePrfKek(prfOutput: Uint8Array, vaultId: Uint8Array): Promise<CryptoKey> {
  if (prfOutput.length !== PRF_OUTPUT_BYTES) {
    throw new VaultError(
      "VAULT_UNLOCK_FAILED",
      `The security key returned ${prfOutput.length} bytes of hmac-secret output; this factor needs ${PRF_OUTPUT_BYTES}.`,
    )
  }
  const material = await crypto.subtle.importKey("raw", prfOutput as BufferSource, "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: vaultId as BufferSource,
      info: new TextEncoder().encode("candle-vault/v2/prf"),
    },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  )
}

/**
 * Seals `plaintext` under `key` with `aad` as the associated data, always under a FRESH random IV.
 * Every write generates its own, so an IV is never reused under one key, which for GCM is not a
 * weakening but a break.
 */
export async function seal(key: CryptoKey, plaintext: Uint8Array, aad: Uint8Array): Promise<Blob> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: aad as BufferSource },
    key,
    plaintext as BufferSource,
  )
  return { iv: b64u(iv), ciphertext: b64u(new Uint8Array(sealed)) }
}

/**
 * Opens a blob, mapping the tag failure to `code`. The caller chooses the code because the same
 * primitive failure means different things in different places: a wrong passphrase and a tampered
 * envelope are indistinguishable by design (`VAULT_UNLOCK_FAILED`), while an index, root or key
 * blob that fails its tag is `VAULT_BLOB_TAMPERED`.
 */
export async function open(
  key: CryptoKey,
  blob: Blob,
  aad: Uint8Array,
  failure: { code: "VAULT_UNLOCK_FAILED" | "VAULT_BLOB_TAMPERED"; message: string; suggestion?: string },
): Promise<Uint8Array> {
  let plain: ArrayBuffer
  try {
    plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: unb64u(blob.iv, "iv") as BufferSource,
        additionalData: aad as BufferSource,
      },
      key,
      unb64u(blob.ciphertext, "ciphertext") as BufferSource,
    )
  } catch {
    throw new VaultError(failure.code, failure.message, { suggestion: failure.suggestion })
  }
  return ownSecret(new Uint8Array(plain))
}

/**
 * Seals a JSON document as `JSON.stringify` renders it: key order as constructed, not canonical
 * form. That is deliberate and is the sealed format, so it is not changed here. Canonical JSON is
 * for ASSOCIATED DATA, where two encoders that disagree by a space produce two different tags;
 * the plaintext inside a blob is parsed by this CLI alone, and the AEAD tag covers whatever bytes
 * were sealed. Used for the index plaintext, which has no secrets in it.
 */
export async function sealJson(key: CryptoKey, value: unknown, aad: Uint8Array): Promise<Blob> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  try {
    return await seal(key, bytes, aad)
  } finally {
    wipe(bytes)
  }
}

export { canonicalBytes }
