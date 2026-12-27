/** Setup diagnostics for owner and bot machines. Stable ids are emitted with every JSON row. */

import { ApiKeyFileError, hasApiKeyFile } from "../../../mcp/src/api-key-file"
import { sortAgentKeyScopes } from "../agent-key-access"
import { isUsageError, parseArgs } from "../args"
import { type CheckRow, runLiveCheck } from "../checks"
import { apiRequest } from "../client"
import { ProfileCoreOwnedError } from "../core/ownership"
import type { CommandContext, Deps } from "../deps"
import { type ResolvedApiCredential, resolveApiCredential, resolveApiKey, resolveDeviceToken } from "../deps"
import { SecretStoreLockedError } from "../keychain"
import {
  accent,
  dim,
  fields,
  padDisplay,
  proseWidth,
  renderNotice,
  symbols,
  type TerminalStyle,
  terminalStyle,
  wrapText,
} from "../presentation"
import { apiKeyPrefix, credentialEnvOverrides, effectiveProfileFields, printIdentity } from "../profiles"
import {
  compareVersions,
  detectInstall,
  detectSystemPackageManager,
  fetchLatest,
  HOMEBREW_FORMULA,
  helperAssetName,
  releaseBaseUrl,
  systemPackageReinstallCommand,
  systemPackageUpgradeCommand,
  updateHomeFor,
} from "../release"
import { formatTime, renderError, writeLocalFailure, writeUsageFailure } from "../render"
import { parseTeeReadiness, TEE_CHAIN_ASSETS } from "../tee-readiness"
import { HELPER_ENV, HELPER_NAME, locateFido2Helper } from "../vault/fido2"
import { CONFIG_DIR_ENV, candleConfigDir, defaultVaultPath, fileExists } from "../vault/store"
import { CLI_VERSION } from "../version"
import { keySignerDoctorReport } from "./key-signer"

// Matches packages/mcp's own `engines.node` floor (">=18"); doctor needs an actual number to
// compare against, package.json's engines field alone isn't read at runtime by the built bundle
// (see version.ts's header comment for why the CLI hand-maintains constants like this).
const MIN_NODE_MAJOR = 18

// Human labels may evolve; row ids are the additive machine contract.
export const DOCTOR_ROW_IDS = {
  "Runtime version": "runtime",
  "Keychain backend": "keychain",
  "Config directory": "config_dir",
  Vault: "vault",
  "Credentials present": "credentials",
  "API reachable": "api_reachable",
  "Device token valid": "device_token",
  "API key valid": "api_key",
  Plan: "plan",
  "Launch wallet delegated": "embedded_wallet",
  "Embedded wallet": "embedded_wallet",
  Account: "account",
  Install: "install",
  "Security key helper": "security_key_helper",
  Update: "update",
  "Key signers": "key_signers",
  "Key signer": "key_signers",
  "Signer slot": "signer_slot",
  "Device token beside signer": "device_token",
  "Trade path": "trade_path",
  "TEE limits": "tee_limits",
  "Project .env": "project_env",
  "API URL": "api_url_provenance",
  "API key": "api_key_provenance",
  "Device token": "device_token_provenance",
  "Key rotation": "key_rotation",
} as const

const API_KEY_CHECK = "API key valid"

/** BE-2648: the WARN row for an API key in a rotation's grace window. `source` is where the key came from. */
export function keyRotationRow(until: string, source: string): CheckRow {
  const fix =
    source === "CANDLE_API_KEY_FILE"
      ? "replace the old secret in CANDLE_API_KEY_FILE and restart MCP; the CLI did not update the file"
      : source === "CANDLE_API_KEY"
        ? "update CANDLE_API_KEY where this key is deployed to the new secret"
        : "store the new secret with candle auth login, or rotate from this profile with candle keys rotate"
  return {
    check: "Key rotation",
    state: "WARN",
    detail: `this API key's secret was rotated; the old secret stops at ${formatTime(until)}. Fix: ${fix}.`,
  }
}

async function teeLimitsRow(ctx: CommandContext, apiKey: string, wallets: { chain?: string }[]): Promise<CheckRow> {
  const result = await apiRequest("/api/v1/agent/keys/self/limits", {
    auth: "key",
    credentials: { apiKey },
    apiUrl: ctx.apiUrl,
    fetch: ctx.deps.fetch,
    env: ctx.deps.env,
  })
  if (!result.ok)
    return {
      check: "TEE limits",
      state: "SKIP",
      detail: `could not read this key's limits: ${renderError(result, { apiUrl: ctx.apiUrl, authType: "key" })}`,
    }
  const readiness = parseTeeReadiness((result.body as { teeReadiness?: unknown } | undefined)?.teeReadiness)
  if (!readiness) return { check: "TEE limits", state: "SKIP", detail: "this API does not report readiness yet" }
  const chains = new Set(wallets.map((wallet) => (wallet.chain === "evm" ? "hood" : "solana")))
  const assets = [...chains].flatMap((chain) => TEE_CHAIN_ASSETS[chain])
  const set = assets.filter((asset) => readiness.rawCaps[asset])
  const unset = assets.filter((asset) => !readiness.rawCaps[asset])
  // Information, never a warning: only limits the owner set apply, so an unset one is unlimited
  // and never the reason a TEE operation is refused.
  return {
    check: "TEE limits",
    state: "PASS",
    detail: [
      readiness.txLimit ? "USD limit set" : "no USD limit (unlimited)",
      set.length > 0 ? `per-transaction caps set for ${set.join(", ")}` : "",
      unset.length > 0 ? `no cap for ${unset.join(", ")} (unlimited)` : "",
    ]
      .filter(Boolean)
      .join("; "),
  }
}

const DEVICE_TOKEN_ROW = "Device token beside signer"

/** What the human report says in place of the row's long detail (the JSON row keeps the full
 * sentence): the same information, set apart under the list as a note, with the command on its own line. */
const DEVICE_TOKEN_NOTICE =
  "This machine holds a device token and a key signer, so it can approve its own signer request. On a trading machine you signed in to for a move, you can log out here and approve from the owner's machine:"
const DEVICE_TOKEN_FIX = "candle auth logout --profile <name>"

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/**
 * The human report: the role, one line per check (a state mark, the check, its detail wrapped
 * under the detail column), the device-token note set apart below, then the tally. The state
 * is the first column's mark (`✓ ! ✗ –`, `ok ! x -` in plain mode), so a FAIL still reads
 * without color. Exit codes and `--json` rows are decided before this runs.
 */
export function renderDoctorReport(rows: CheckRow[], role: string, style: TerminalStyle): string {
  const sym = symbols(style)
  const marks: Record<CheckRow["state"], string> = {
    PASS: accent(sym.ok, style, "positive"),
    WARN: accent(sym.warning, style, "warning"),
    FAIL: accent(sym.danger, style, "negative"),
    SKIP: dim(sym.missing, style),
  }
  const markWidth = Math.max(sym.ok.length, sym.warning.length, sym.danger.length, sym.missing.length)
  const labelWidth = Math.max(...rows.map((row) => row.check.length))
  const indent = 2
  const detailWidth = Math.max(1, proseWidth(style) - indent - markWidth - 1 - labelWidth - 2)
  const out: string[] = [...fields([["Role", role]], style), ""]
  for (const row of rows) {
    const text = row.check === DEVICE_TOKEN_ROW ? "" : row.detail
    const [first = "", ...rest] = text === "" ? [] : wrapText(text, detailWidth)
    const mark = `${marks[row.state]}${" ".repeat(markWidth - displayMarkWidth(row.state, sym))}`
    out.push(`${" ".repeat(indent)}${mark} ${padDisplay(row.check, labelWidth)}  ${first}`.trimEnd())
    for (const line of rest) out.push(`${" ".repeat(indent + markWidth + 1 + labelWidth + 2)}${line}`)
  }
  if (rows.some((row) => row.check === DEVICE_TOKEN_ROW)) {
    out.push("", ...renderNotice("note", DEVICE_TOKEN_NOTICE, style), `${" ".repeat(indent + 4)}${DEVICE_TOKEN_FIX}`)
  }
  const count = (state: CheckRow["state"]) => rows.filter((row) => row.state === state).length
  const tally = [
    plural(count("PASS"), "passed", "passed"),
    ...(count("WARN") > 0 ? [plural(count("WARN"), "warning", "warnings")] : []),
    ...(count("FAIL") > 0 ? [plural(count("FAIL"), "failed", "failed")] : []),
    ...(count("SKIP") > 0 ? [plural(count("SKIP"), "skipped", "skipped")] : []),
  ].join(` ${sym.note} `)
  out.push("", `${" ".repeat(indent)}${dim(tally, style)}`)
  return out.join("\n")
}

function displayMarkWidth(state: CheckRow["state"], sym: ReturnType<typeof symbols>): number {
  return { PASS: sym.ok, WARN: sym.warning, FAIL: sym.danger, SKIP: sym.missing }[state].length
}

/**
 * BE-2712 (D4): the config directory as it is on disk, not only the path it resolves to. Doctor
 * never creates it. A missing directory is a WARN, not a FAIL: the first credential or signer write
 * creates it, but on a box that should already hold a signer it is the wrong-user or
 * wrong-`CANDLE_CONFIG_DIR` mistake, and this row is where that shows before `Signer slot` fails.
 */
async function configDirRow(deps: Deps, configDir: string): Promise<CheckRow> {
  const shown = deps.env[CONFIG_DIR_ENV]?.trim()
    ? `${configDir} (from ${CONFIG_DIR_ENV})`
    : `${configDir} (the default)`
  const found = await deps.inspectConfigDir(configDir)
  if (found.state === "present") return { check: "Config directory", state: "PASS", detail: shown }
  if (found.state === "missing") {
    return {
      check: "Config directory",
      state: "WARN",
      detail: `${shown} does not exist yet. The first credential or signer write creates it (mode 0700). If this machine should already hold credentials or signers, check the user and ${CONFIG_DIR_ENV}.`,
    }
  }
  const parent = found.ancestor === undefined ? "" : `; nearest existing parent: ${found.ancestor}`
  return {
    check: "Config directory",
    state: "FAIL",
    detail: `${shown} cannot be written (${found.errno}${parent}). Fix: as the user that runs candle, run mkdir -m 700 ${configDir}, or set ${CONFIG_DIR_ENV} to a directory that user can write.`,
  }
}

export async function doctor(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, apiUrl, json } = ctx
  const parsed = parseArgs(args, { valueFlags: ["--role"] })
  if ("error" in parsed) {
    writeUsageFailure(deps, parsed.error, json)
    return 2
  }
  if (parsed.positionals.length > 0) {
    writeUsageFailure(deps, `Unexpected argument: ${parsed.positionals[0]}`, json)
    return 2
  }

  const requestedRole = parsed.values["--role"] ?? "auto"
  if (!["auto", "owner", "bot"].includes(String(requestedRole))) {
    writeUsageFailure(deps, "--role must be owner, bot, or auto", json)
    return 2
  }
  // Validate the exclusive file source before even a device-token probe or a store read.
  if (hasApiKeyFile(deps.env)) {
    try {
      await resolveApiKey(deps, ctx.profile)
    } catch (error) {
      if (!(error instanceof ApiKeyFileError)) throw error
      writeLocalFailure(
        deps,
        {
          code: error.code,
          message: error.message,
          details: { rows: [{ check: "API key", state: "FAIL", code: error.code, detail: error.message }] },
        },
        json,
      )
      return 1
    }
  }
  const rows: CheckRow[] = []
  // The acting profile's own non-secret fields (or the legacy top-level ones pre-profile), read
  // once: two rows below want something out of them, and doctor never writes config.
  const config = await deps.readConfig()
  const fields = effectiveProfileFields(config, ctx.profile)

  // `deps.nodeVersion` (not `process.versions.node` read directly) so this branch is testable
  // without actually running the CLI under an old Node.
  const nodeMajor = Number(deps.nodeVersion.split(".")[0])
  rows.push(
    Number.isFinite(nodeMajor) && nodeMajor >= MIN_NODE_MAJOR
      ? { check: "Runtime version", state: "PASS", detail: `node ${deps.nodeVersion}` }
      : {
          check: "Runtime version",
          state: "FAIL",
          detail: `node ${deps.nodeVersion} is below the minimum (${MIN_NODE_MAJOR}). Fix: upgrade Node.js to ${MIN_NODE_MAJOR} or later.`,
        },
  )

  rows.push({ check: "Keychain backend", state: "PASS", detail: deps.backend })

  // D10 (BE-241): the two local-custody facts, before any network row. The operator in BE-235
  // item 4 could not see either one: they passed --keystore to `init` and not to `factor add`, got
  // "no vault" from one command and "already exists" from the next, and had nowhere to ask where
  // each had looked. The recommendation there was NOT to add remembered state, so these two rows
  // and D3's parentheticals are what make the flag-or-variable rule visible instead.
  //
  // Both are pure local reads. A `CANDLE_CONFIG_DIR` that still begins with a literal `~` is the
  // one refusal `candleConfigDir` can raise (D4), and doctor is where that is reported rather than
  // discovered on the next vault command.
  let hasVault = false
  let configDir: string | undefined
  try {
    configDir = candleConfigDir(deps.env, deps.homedir())
  } catch (error) {
    rows.push({
      check: "Config directory",
      state: "FAIL",
      detail: isUsageError(error) ? error.message : String(error),
    })
  }
  if (configDir === undefined) {
    rows.push({ check: "Vault", state: "SKIP", detail: `${CONFIG_DIR_ENV} is not usable, so no path to check` })
  } else {
    rows.push(await configDirRow(deps, configDir))
    const vaultPath = defaultVaultPath(deps.env, deps.homedir())
    hasVault = await fileExists(vaultPath)
    rows.push(
      hasVault
        ? { check: "Vault", state: "PASS", detail: vaultPath }
        : {
            check: "Vault",
            state: "SKIP",
            detail: `no vault at ${vaultPath}. Create one with candle vault init, or point at an existing one with -k <path> or ${CONFIG_DIR_ENV}.`,
          },
    )
  }

  let storeError: unknown
  const readCredential = async (read: () => Promise<string | undefined>) => {
    try {
      return await read()
    } catch (error) {
      if (!(storeError instanceof SecretStoreLockedError)) storeError = error
      return undefined
    }
  }
  // BE-1665 (K-11): a core-owned profile's device token is in the core-only slot. Not a store
  // failure, and not readable here: the token is reported absent and the row below says why.
  let coreOwned = false
  const deviceToken = await readCredential(() =>
    resolveDeviceToken(deps, ctx.profile).catch((error: unknown) => {
      if (!(error instanceof ProfileCoreOwnedError)) throw error
      coreOwned = true
      return undefined
    }),
  )
  let apiCredential: ResolvedApiCredential | undefined
  const apiKey = await readCredential(async () => {
    apiCredential = await resolveApiCredential(deps, ctx.profile)
    return apiCredential.key
  })
  const role = requestedRole === "auto" ? (apiKey && !deviceToken ? "bot" : "owner") : requestedRole
  rows.push(
    deviceToken || apiKey
      ? {
          check: "Credentials present",
          state: "PASS",
          detail: `${deviceToken && apiKey ? "device token and API key" : apiKey ? (coreOwned ? "Read key; the device token and Write key are held by the Candle core" : "API key only") : "device token only (no API key yet)"}; role: ${role}`,
        }
      : {
          check: "Credentials present",
          state: "FAIL",
          detail: "No credential found. Fix: run candle auth login, or export CANDLE_API_KEY.",
        },
  )

  const source = (value: string | undefined, envName: string) =>
    deps.env[envName]?.trim() ? envName : value ? (ctx.profile ? `profile ${ctx.profile}` : "legacy store") : "none"
  const provenance = {
    apiUrl: {
      value: apiUrl,
      source:
        ctx.apiUrlFlag !== undefined
          ? "--api-url"
          : deps.env.CANDLE_API_URL?.trim()
            ? "CANDLE_API_URL"
            : ctx.profile && config.profiles?.[ctx.profile]?.apiUrl?.trim()
              ? `profile ${ctx.profile}`
              : config.apiUrl?.trim()
                ? "config"
                : "default",
    },
    apiKey: {
      source: apiCredential?.source === "file" ? "CANDLE_API_KEY_FILE" : source(apiKey, "CANDLE_API_KEY"),
      prefix: apiKey ? (apiKeyPrefix(apiKey) ?? null) : null,
    },
    deviceToken: { source: source(deviceToken, "CANDLE_DEVICE_TOKEN") },
  }
  rows.push(
    { check: "API URL", state: "PASS", detail: `${apiUrl} (from ${provenance.apiUrl.source})` },
    {
      check: "API key",
      state: "PASS",
      detail: `from ${provenance.apiKey.source}${apiKey ? `; ${provenance.apiKey.prefix ?? "unrecognized format"}` : ""}`,
    },
    { check: "Device token", state: "PASS", detail: `from ${provenance.deviceToken.source}` },
  )
  // Read names only. Never load project values into the process environment.
  const projectEnv = await deps.readFile(".env").catch(() => "")
  const names = [
    ...new Set(
      projectEnv.split(/\r?\n/).flatMap((line) => {
        const match = line.match(/^\s*(?:export\s+)?(CANDLE_[A-Za-z0-9_]+)\s*=/)
        return match?.[1] ? [match[1]] : []
      }),
    ),
  ]
  if (names.length)
    rows.push({
      check: "Project .env",
      state: "WARN",
      detail: `${names.join(", ")}: the binary ignores them; export them, or store them in a profile.`,
    })

  const statusResult = await apiRequest("/api/v1/status", {
    auth: "none",
    credentials: {},
    apiUrl,
    fetch: deps.fetch,
    env: deps.env,
  })
  rows.push(
    statusResult.ok
      ? { check: "API reachable", state: "PASS", detail: apiUrl }
      : { check: "API reachable", state: "FAIL", detail: renderError(statusResult, { apiUrl, authType: "none" }) },
  )

  // Sequential, not concurrent (task-3-brief.md's design decisions): the live checks run one
  // after the other, same as auth status. Rows 5-6 share `runLiveCheck` with `auth status`'s own
  // two rows (fix round 1, item 11): same request-and-classify logic, same row shape.
  if (role === "bot" || !deviceToken) {
    rows.push({
      check: "Device token valid",
      state: "SKIP",
      detail: role === "bot" ? "not used on a bot box" : "no device token to check",
    })
  } else {
    rows.push(
      await runLiveCheck({
        deps,
        apiUrl,
        path: "/api/v1/agent/keys",
        auth: "device",
        credential: deviceToken,
        check: "Device token valid",
        passDetail: "valid",
      }),
    )
  }

  type TradingPage = {
    scopes?: string[]
    paused?: boolean
    page?: { id: string; active: boolean; chain?: string }[]
    isDone?: boolean
    continueCursor?: string | null
  }
  let trading: TradingPage | undefined
  let scopes = fields.scopes
  if (!apiKey) {
    rows.push({ check: API_KEY_CHECK, state: "SKIP", detail: "no API key to check" })
  } else {
    const result = await apiRequest("/api/v1/agent/wallets/trading", {
      auth: "key",
      credentials: { apiKey },
      apiUrl,
      fetch: deps.fetch,
      env: deps.env,
    })
    if (result.ok) trading = result.body as TradingPage
    // BE-2648: the API answered this key with the rotation header, so this is the secret a rotation
    // replaced. It works until the window ends; whatever holds it has to be updated before then.
    const rotatedUntil = result.headers?.["x-candle-key-rotated"]
    if (rotatedUntil) rows.push(keyRotationRow(rotatedUntil, provenance.apiKey.source))
    if (trading && Array.isArray(trading.scopes)) {
      scopes = trading.scopes
      rows.push({
        check: API_KEY_CHECK,
        state: "PASS",
        detail: `scopes: ${sortAgentKeyScopes(scopes).join(", ")}${trading.paused === true ? "; profile is paused" : ""}`,
      })
      // Reach must include every page, not just the first 50 wallets.
      const seen = new Set<string>()
      while (trading.isDone === false && trading.continueCursor && !seen.has(trading.continueCursor)) {
        seen.add(trading.continueCursor)
        const next = await apiRequest(
          `/api/v1/agent/wallets/trading?cursor=${encodeURIComponent(trading.continueCursor)}`,
          { auth: "key", credentials: { apiKey }, apiUrl, fetch: deps.fetch, env: deps.env },
        )
        if (!next.ok) break
        const page = next.body as TradingPage
        trading = {
          ...trading,
          page: [...(trading.page ?? []), ...(page.page ?? [])],
          isDone: page.isDone,
          continueCursor: page.continueCursor,
        }
      }
    } else if (result.ok || (!result.ok && result.status === 404)) {
      rows.push(
        await runLiveCheck({
          deps,
          apiUrl,
          path: "/api/v1/agent/tier",
          auth: "key",
          credential: apiKey,
          check: API_KEY_CHECK,
          passDetail: `${scopes ? `scopes (cached): ${sortAgentKeyScopes(scopes).join(", ")}` : "valid"}${trading?.paused === true ? "; profile is paused" : ""}`,
        }),
      )
    } else {
      rows.push({ check: API_KEY_CHECK, state: "FAIL", detail: renderError(result, { apiUrl, authType: "key" }) })
    }
  }
  const wallets = trading?.page ?? []
  const signerReport = await keySignerDoctorReport(ctx, {
    apiKey,
    deviceToken,
    role: role === "bot" ? "bot" : "owner",
    walletIds: wallets.filter((w) => w.active).map((w) => w.id),
  })
  const reachableRows = wallets.filter((w) => w.active && signerReport.reachableWalletIds.includes(w.id))
  const reachable = reachableRows.length
  const activeTee = wallets.some((w) => w.active)
  let embeddedUsable = false
  let embeddedEvmUsable = false

  // The plan row: the one place the CLI says what tier this account is on, and the ONLY place
  // it can say "your Max expired" -- a state doctor previously rendered as ten green rows,
  // because a lapsed subscription and an account that never subscribed produce identical
  // credentials. WARN, not FAIL: an expired plan is a fact about money, not a broken setup, and
  // doctor's exit code stays a setup verdict.
  if (!apiKey) {
    rows.push({ check: "Plan", state: "SKIP", detail: "no API key to check" })
  } else {
    const tierRes = await apiRequest("/api/v1/agent/tier", {
      auth: "key",
      credentials: { apiKey },
      apiUrl,
      fetch: deps.fetch,
      env: deps.env,
    })
    const tierBody = tierRes.ok
      ? (tierRes.body as { tier?: string; feeBps?: number; maxExpired?: boolean; maxExpiredNotice?: string })
      : undefined
    if (!tierBody || typeof tierBody.tier !== "string") {
      rows.push({ check: "Plan", state: "SKIP", detail: "tier not reported" })
    } else if (tierBody.maxExpired) {
      rows.push({
        check: "Plan",
        state: "WARN",
        detail: tierBody.maxExpiredNotice ?? `Max expired; this account is now on the ${tierBody.tier} plan`,
      })
    } else {
      const fee = typeof tierBody.feeBps === "number" ? ` (${tierBody.feeBps / 100}% trade fee)` : ""
      rows.push({ check: "Plan", state: "PASS", detail: `${tierBody.tier}${fee}` })
    }
  }

  const embeddedLabel = role === "bot" ? "Embedded wallet" : "Launch wallet delegated"
  let account: string | undefined
  if (!apiKey) {
    rows.push({ check: embeddedLabel, state: "SKIP", detail: "no API key to check" })
  } else {
    const result = await apiRequest("/api/v1/agent/wallets/embedded", {
      auth: "key",
      credentials: { apiKey },
      apiUrl,
      fetch: deps.fetch,
      env: deps.env,
    })
    if (!result.ok) {
      rows.push({
        check: embeddedLabel,
        state: role === "bot" ? (activeTee ? "SKIP" : "WARN") : "FAIL",
        detail: role === "bot" && activeTee ? "not used by this key" : renderError(result, { apiUrl, authType: "key" }),
      })
    } else {
      const body = result.body as {
        account?: string
        wallets: { solana: { delegated: boolean } | null; evm: { delegated: boolean } | null }
        embeddedWalletPermission?: "allowed" | "denied"
      }
      // Which account these credentials act as. Valid-but-wrong-account is the failure this
      // command exists to make visible: on 2026-08-19 both credential checks passed while an
      // import had landed on a different account entirely, and nothing here would have said so.
      account = body.account
      const delegated = Boolean(body.wallets?.solana?.delegated || body.wallets?.evm?.delegated)
      // R5.13: the key's own permission. An older API omits it, which means allowed.
      const denied = body.embeddedWalletPermission === "denied"
      embeddedUsable = delegated && !denied
      embeddedEvmUsable = Boolean(body.wallets?.evm?.delegated) && !denied
      const allowHint = `the owner can allow it: candle keys update ${apiKeyPrefix(apiKey) ?? "<prefix>"} --embedded-wallet allow`
      rows.push(
        delegated && denied
          ? {
              check: embeddedLabel,
              // Never a FAIL: a denied embedded wallet is the default for a new key, and the
              // recommended posture for a bot that trades its TEE wallets.
              state: role === "bot" && activeTee ? "SKIP" : "WARN",
              detail:
                role === "bot" && activeTee
                  ? "denied for this key; not used by this key"
                  : role === "bot"
                    ? `No usable payer: the embedded wallet is denied for this key and it has no active TEE wallet; ${allowHint}.`
                    : `delegated, but this key may not use it (denied); ${allowHint}.`,
            }
          : delegated
            ? { check: embeddedLabel, state: "PASS", detail: "delegated" }
            : {
                check: embeddedLabel,
                state: role === "bot" ? (activeTee ? "SKIP" : "WARN") : "FAIL",
                detail:
                  role === "bot"
                    ? activeTee
                      ? "not used by this key"
                      : "No usable payer: no delegated embedded wallet or active TEE wallet."
                    : "No launch wallet is delegated. Fix: candle wallets authorize (grants it in your browser).",
              },
      )
    }
  }

  // What the profile RECORDED, beside what the key answers. Doctor is where a mismatch is meant
  // to be seen, and the identity line above already prints the cached value: leaving the two to be
  // compared by eye, one at the top of the report and one at the bottom, is how a mismatch reads
  // as a typo. Reported as a note on the row rather than a FAIL: doctor's exit code is what
  // `setup` branches on, and this wave does not move it.
  //
  // Silent under a credential env override, the condition the guard itself skips on: the live
  // account then belongs to CANDLE_API_KEY's key rather than the profile's stored one, so the
  // disagreement is expected, and `profile use` would re-cache from the key that was not acting.
  // `cachedAccount` still goes into the --json body; only the note is gated.
  const cachedAccount = ctx.profile !== undefined ? fields.account : undefined
  const mismatch =
    account !== undefined &&
    cachedAccount !== undefined &&
    account !== cachedAccount &&
    credentialEnvOverrides(deps.env).length === 0
  rows.push(
    account === undefined
      ? { check: "Account", state: "SKIP", detail: "could not resolve which account these credentials act as" }
      : {
          check: "Account",
          state: "PASS",
          detail: mismatch
            ? `${account} (profile ${ctx.profile} recorded ${cachedAccount}. Fix: run candle profile use ${ctx.profile})`
            : account,
        },
  )

  // Install and Update: what this binary is and whether a newer signed release exists. doctor
  // already talks to the network, so the one manifest read belongs here; ordinary commands never
  // make it (see update.ts). An available update is not a failure, so the row is PASS with the
  // fix in its detail, and offline is SKIP.
  const realExec = await deps.realpath(deps.execPath).catch(() => deps.execPath)
  const method = detectInstall(deps.execPath, realExec)
  const packageManager = method === "package-manager" ? await detectSystemPackageManager(deps) : undefined
  const installDetail =
    method === "binary"
      ? `binary at ${deps.execPath}`
      : method === "homebrew"
        ? `Homebrew (${realExec})`
        : method === "package-manager"
          ? `system package manager${packageManager && packageManager !== "unknown" ? ` (${packageManager})` : ""} (${realExec})`
          : `script (${deps.execPath}); update with npm`
  rows.push({ check: "Install", state: "PASS", detail: installDetail })
  // The home `candle update` would read, so the row and the command agree on what is newer.
  const latest = await fetchLatest(deps, releaseBaseUrl(deps.env, updateHomeFor(CLI_VERSION)))

  // Security key helper (BE-275 D9): directly after Install, where the reader is already looking
  // at what this install is. One `locateFido2Helper` call and no new network: the manifest read
  // below is what says whether this platform ships a helper at all. PASS with the path; FAIL when a
  // release build should have one and does not. The fix is `--install-helper` (D8) only when
  // `installable` is true: a release binary with nothing beside it. A `CANDLE_FIDO2_HELPER` that
  // names a non-executable is `installable: false` (the flag returns without installing), so the
  // row names correcting or unsetting that variable instead. SKIP when there is nothing to install
  // (npm ships no helper, D10; the release declares none for this platform, D6) or nothing to
  // compare against (offline). It reports; it does not repair.
  const helper = await locateFido2Helper(deps)
  const declaredHelper = latest.ok && deps.platformKey ? latest.manifest.helpers?.[deps.platformKey] : undefined
  if (helper.state === "ready") {
    rows.push({
      check: "Security key helper",
      state: "PASS",
      detail: `${helper.path} (${helper.source === "env" ? `from ${HELPER_ENV}` : "beside the binary"})`,
    })
  } else if (method === "script") {
    rows.push({
      check: "Security key helper",
      state: "SKIP",
      detail: `${helper.reason}; the factor needs a release build`,
    })
  } else if (!latest.ok) {
    rows.push({
      check: "Security key helper",
      state: "SKIP",
      detail: `${helper.reason}; could not read the release manifest to tell whether this platform ships one`,
    })
  } else if (declaredHelper === undefined) {
    rows.push({
      check: "Security key helper",
      state: "SKIP",
      detail: `${helper.reason}; release ${latest.manifest.version} ships no ${deps.platformKey ? helperAssetName(deps.platformKey) : HELPER_NAME} for this platform`,
    })
  } else {
    // `installable` is false when `CANDLE_FIDO2_HELPER` names a non-executable: that path wins
    // over anything beside the binary, so `--install-helper` (and `brew reinstall`) would not be
    // what the next lookup finds. The operator has to correct the variable or unset it.
    const fix = helper.installable
      ? method === "homebrew"
        ? `brew reinstall ${HOMEBREW_FORMULA}`
        : method === "package-manager"
          ? systemPackageReinstallCommand(packageManager ?? "unknown")
          : "candle vault factor add security-key --install-helper"
      : `correct or unset ${HELPER_ENV}`
    rows.push({
      check: "Security key helper",
      state: hasVault ? "FAIL" : "SKIP",
      detail: `${helper.reason}. Fix: ${fix}`,
    })
  }

  const updateBody = latest.ok
    ? {
        current: CLI_VERSION,
        latest: latest.manifest.version,
        available: compareVersions(CLI_VERSION, latest.manifest.version) < 0,
      }
    : { current: CLI_VERSION, latest: null, available: null }
  rows.push(
    latest.ok
      ? {
          check: "Update",
          state: "PASS",
          detail: updateBody.available
            ? `${latest.manifest.version} available: ${
                method === "homebrew"
                  ? `brew upgrade ${HOMEBREW_FORMULA}`
                  : method === "package-manager"
                    ? (
                        systemPackageUpgradeCommand(packageManager ?? "unknown") ??
                          "upgrade with your system package manager"
                      )
                    : method === "script"
                      ? "npm i -g @candledottv/cli@latest"
                      : "candle update"
              }`
            : `up to date (${CLI_VERSION})`,
        }
      : { check: "Update", state: "SKIP", detail: `could not check: ${latest.message}` },
  )

  // Key signers (spec 2026-09-25-key-signers-design.md, 5.6): the slots this machine holds, and
  // a device token beside one. No row at all when there is nothing to say.
  rows.push(...signerReport.rows)
  if (storeError || signerReport.locked) {
    const row = rows.find((r) => r.check === "Keychain backend")
    if (row) {
      row.state = "FAIL"
      row.detail =
        signerReport.locked || storeError instanceof SecretStoreLockedError
          ? new SecretStoreLockedError().message
          : storeError instanceof Error
            ? storeError.message
            : "Secret store cannot be opened"
    }
  }
  if (role === "bot" || signerReport.hasSigners || trading?.paused === true) {
    // A Trade perps key (perps:write, no swap:write) trades Hyperliquid from an EVM wallet only.
    const swaps = scopes?.includes("swap:write") === true
    const perpsOnly = !swaps && scopes?.includes("perps:write") === true
    const payer = perpsOnly
      ? reachableRows.some((w) => w.chain === "evm") || embeddedEvmUsable
      : reachable > 0 || embeddedUsable
    const canTrade = (swaps || perpsOnly) && payer
    rows.push({
      check: "Trade path",
      state: trading?.paused === true ? "FAIL" : canTrade ? "PASS" : "WARN",
      detail:
        trading?.paused === true
          ? "The owner paused this profile; every trade is refused with PROFILE_PAUSED."
          : `${reachable} of ${wallets.length} wallets on this key trade from this machine${embeddedUsable ? "; embedded wallet delegated and permitted" : ""}${perpsOnly ? "; Hyperliquid perps only (perps:write, no swap:write)" : !swaps ? "; missing swap:write" : ""}${!payer ? (perpsOnly ? "; no reachable EVM payer" : "; no reachable payer") : ""}`,
    })
  }
  // TEE limits (BE-500, R4.5): which of the key's optional limits are set, for the chains this
  // key's wallets are on. Always informational (PASS): only limits the owner set apply. SKIP on an
  // API that does not report readiness, rather than guessing.
  if (apiKey && wallets.length > 0) rows.push(await teeLimitsRow(ctx, apiKey, wallets))
  const identifiedRows = rows.map((row) => ({ ...row, id: DOCTOR_ROW_IDS[row.check as keyof typeof DOCTOR_ROW_IDS] }))

  const exitCode = rows.some((row) => row.state === "FAIL") ? 1 : 0

  // The identity line is doctor's own first line of output, ahead of the table -- a header for
  // the whole report, distinct from the table's own live "Account" row below (which is what these
  // credentials actually resolve to, versus this line's cached record of the profile).
  await printIdentity(ctx)

  if (json) {
    deps.stdout.write(
      `${JSON.stringify({
        rows: identifiedRows,
        role,
        provenance,
        ...(account !== undefined ? { account } : {}),
        ...(cachedAccount !== undefined ? { cachedAccount } : {}),
        install: { method, path: method === "homebrew" || method === "package-manager" ? realExec : deps.execPath },
        update: updateBody,
      })}\n`,
    )
    return exitCode
  }

  deps.stdout.write(`${renderDoctorReport(rows, role, terminalStyle(deps, "stdout"))}\n`)
  return exitCode
}
