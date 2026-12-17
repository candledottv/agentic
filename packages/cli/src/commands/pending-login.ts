/**
 * Per-profile atomic pending-login state for two-phase `candle auth login --start` / `--complete`.
 *
 * Stored at `<configDir>/pending-login/<profile>.json` (mode 0600, parent dirs 0700). Every read,
 * write, list, and delete refuses symlinked directories and targets (`lstat` + `O_NOFOLLOW`), so a
 * local symlink swap cannot redirect writes or leak another file.
 *
 * `deviceCode` lives ONLY inside this 0600 file and is never printed to stdout or stderr.
 */

import { constants } from "node:fs"
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import type { Deps } from "../deps"
import { isValidProfileName } from "../profiles"
import type { EmbeddedWalletPermission } from "./keys-embedded-wallet"

export const PENDING_LOGIN_DIR = "pending-login"

export type PendingEmbeddedWallet = EmbeddedWalletPermission | "page-decides"

export interface PendingLoginState {
  version: 1
  profile: string
  profileExisted: boolean
  apiUrl: string
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresAt: number
  interval: number
  lastPolledAt?: number
  singleConsent: boolean
  embeddedWallet: PendingEmbeddedWallet
  scopes?: string[]
  label?: string
  createdAt: number
}

export function pendingLoginConfigDir(deps: Pick<Deps, "env" | "homedir">): string {
  return deps.env.CANDLE_CONFIG_DIR?.trim() || join(deps.homedir(), ".config", "candle")
}

export function pendingLoginDir(deps: Pick<Deps, "env" | "homedir">): string {
  return join(pendingLoginConfigDir(deps), PENDING_LOGIN_DIR)
}

export function pendingLoginPath(deps: Pick<Deps, "env" | "homedir">, profile: string): string {
  if (!isValidProfileName(profile)) {
    throw new Error(`Invalid profile name for pending login: ${profile}`)
  }
  return join(pendingLoginDir(deps), `${profile}.json`)
}

async function assertNotSymlinkDir(dirPath: string): Promise<"exists" | "missing"> {
  try {
    const info = await lstat(dirPath)
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked directory: ${dirPath}`)
    }
    if (!info.isDirectory()) {
      throw new Error(`Expected directory at ${dirPath}`)
    }
    return "exists"
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"
    throw error
  }
}

async function ensureSafeDir(dirPath: string): Promise<void> {
  const state = await assertNotSymlinkDir(dirPath)
  if (state === "missing") {
    await mkdir(dirPath, { recursive: true, mode: 0o700 })
  }
  await assertNotSymlinkDir(dirPath)
  await chmod(dirPath, 0o700)
}

/** Validates a parsed JSON object against the strict PendingLoginState schema. */
export function parsePendingLoginState(raw: unknown): PendingLoginState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (obj.version !== 1) return null
  if (typeof obj.profile !== "string" || !isValidProfileName(obj.profile)) return null
  if (typeof obj.profileExisted !== "boolean") return null
  if (typeof obj.apiUrl !== "string" || obj.apiUrl.trim().length === 0) return null
  if (typeof obj.deviceCode !== "string" || obj.deviceCode.length === 0) return null
  if (typeof obj.userCode !== "string" || obj.userCode.length === 0) return null
  if (typeof obj.verificationUri !== "string" || obj.verificationUri.length === 0) return null
  if (typeof obj.verificationUriComplete !== "string" || obj.verificationUriComplete.length === 0) return null
  if (typeof obj.expiresAt !== "number" || !Number.isFinite(obj.expiresAt) || obj.expiresAt <= 0) return null
  if (typeof obj.interval !== "number" || !Number.isFinite(obj.interval) || obj.interval < 1) return null
  if (
    obj.lastPolledAt !== undefined &&
    (typeof obj.lastPolledAt !== "number" || !Number.isFinite(obj.lastPolledAt) || obj.lastPolledAt < 0)
  ) {
    return null
  }
  if (typeof obj.singleConsent !== "boolean") return null
  if (obj.embeddedWallet !== "allowed" && obj.embeddedWallet !== "denied" && obj.embeddedWallet !== "page-decides") {
    return null
  }
  if (obj.scopes !== undefined) {
    if (
      !Array.isArray(obj.scopes) ||
      obj.scopes.length === 0 ||
      obj.scopes.some((s) => typeof s !== "string" || s.trim().length === 0)
    ) {
      return null
    }
  }
  if (obj.label !== undefined && (typeof obj.label !== "string" || obj.label.length === 0 || obj.label.length > 64)) {
    return null
  }
  if (typeof obj.createdAt !== "number" || !Number.isFinite(obj.createdAt) || obj.createdAt < 0) return null

  return {
    version: 1,
    profile: obj.profile,
    profileExisted: obj.profileExisted,
    apiUrl: obj.apiUrl,
    deviceCode: obj.deviceCode,
    userCode: obj.userCode,
    verificationUri: obj.verificationUri,
    verificationUriComplete: obj.verificationUriComplete,
    expiresAt: obj.expiresAt,
    interval: obj.interval,
    ...(obj.lastPolledAt !== undefined ? { lastPolledAt: obj.lastPolledAt } : {}),
    singleConsent: obj.singleConsent,
    embeddedWallet: obj.embeddedWallet,
    ...(obj.scopes !== undefined ? { scopes: obj.scopes as string[] } : {}),
    ...(obj.label !== undefined ? { label: obj.label } : {}),
    createdAt: obj.createdAt,
  }
}

/**
 * Atomically writes `<configDir>/pending-login/<profile>.json` with mode 0600, refusing symlinked
 * parent directories or targets.
 */
export async function writePendingLogin(deps: Pick<Deps, "env" | "homedir">, state: PendingLoginState): Promise<void> {
  const cfgDir = pendingLoginConfigDir(deps)
  const dir = pendingLoginDir(deps)
  const target = pendingLoginPath(deps, state.profile)

  await ensureSafeDir(cfgDir)
  await ensureSafeDir(dir)

  try {
    const existing = await lstat(target)
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite non-regular pending login target: ${target}`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }

  const tmpPath = join(dir, `.${state.profile}.${crypto.randomUUID()}.tmp`)
  const noFollow = constants.O_NOFOLLOW ?? 0
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow
  const handle = await open(tmpPath, flags, 0o600)
  try {
    await handle.writeFile(JSON.stringify(state, null, 2), "utf8")
    await handle.chmod(0o600)
  } catch (error) {
    await handle.close().catch(() => {})
    await unlink(tmpPath).catch(() => {})
    throw error
  }
  await handle.close()

  try {
    await rename(tmpPath, target)
  } catch (error) {
    await unlink(tmpPath).catch(() => {})
    throw error
  }
}

/**
 * Reads and strictly validates `<configDir>/pending-login/<profile>.json`, refusing symlinked
 * directories or targets. Returns `null` when the file does not exist.
 */
export async function readPendingLogin(
  deps: Pick<Deps, "env" | "homedir">,
  profile: string,
): Promise<{ status: "ok"; state: PendingLoginState } | { status: "missing" } | { status: "invalid"; reason: string }> {
  const cfgDir = pendingLoginConfigDir(deps)
  const dir = pendingLoginDir(deps)
  const target = pendingLoginPath(deps, profile)

  if ((await assertNotSymlinkDir(cfgDir)) === "missing") return { status: "missing" }
  if ((await assertNotSymlinkDir(dir)) === "missing") return { status: "missing" }

  const noFollow = constants.O_NOFOLLOW ?? 0
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(target, constants.O_RDONLY | noFollow)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return { status: "missing" }
    if (code === "ELOOP") return { status: "invalid", reason: `Pending login file must not be a symlink: ${target}` }
    throw error
  }

  let rawText: string
  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      return { status: "invalid", reason: `Pending login target is not a regular file: ${target}` }
    }
    rawText = await handle.readFile({ encoding: "utf8" })
  } finally {
    await handle.close()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { status: "invalid", reason: `Pending login file for "${profile}" is not valid JSON.` }
  }
  const state = parsePendingLoginState(parsed)
  if (!state) {
    return { status: "invalid", reason: `Pending login file for "${profile}" failed schema validation.` }
  }
  return { status: "ok", state }
}

/** Lists profile names that currently have pending login files under `<configDir>/pending-login/`. */
export async function listPendingLoginProfiles(deps: Pick<Deps, "env" | "homedir">): Promise<string[]> {
  const cfgDir = pendingLoginConfigDir(deps)
  const dir = pendingLoginDir(deps)
  if ((await assertNotSymlinkDir(cfgDir)) === "missing") return []
  if ((await assertNotSymlinkDir(dir)) === "missing") return []

  const entries = await readdir(dir)
  const profiles: string[] = []
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue
    const name = entry.slice(0, -".json".length)
    if (isValidProfileName(name)) profiles.push(name)
  }
  return profiles.sort()
}

/** Removes `<configDir>/pending-login/<profile>.json` if present (refusing symlinks). */
export async function deletePendingLogin(deps: Pick<Deps, "env" | "homedir">, profile: string): Promise<void> {
  const cfgDir = pendingLoginConfigDir(deps)
  const dir = pendingLoginDir(deps)
  const target = pendingLoginPath(deps, profile)
  if ((await assertNotSymlinkDir(cfgDir)) === "missing") return
  if ((await assertNotSymlinkDir(dir)) === "missing") return
  try {
    const info = await lstat(target)
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to remove symlinked pending login target: ${target}`)
    }
    await unlink(target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
}
