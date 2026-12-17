import { writeFields, writeHeading, writeSuccess } from "../human-output"
import { notice } from "../presentation"
/**
 * `candle setup`: zero to armed in one command (CLI P1, from the 2026-08-23 Kraken/Stripe
 * onboarding comparison -- Kraken ships `kraken setup` as its wizard). Nothing here is new
 * machinery: the wizard SEQUENCES the pieces that already exist, in the order a new operator
 * actually needs them, and stops being clever there.
 *
 *   1. Authorize this device (skipped when both credentials are already stored and working --
 *      re-running setup is safe and idempotent).
 *   2. Show the agent wallets as funding destinations, plus the copyable agent brief.
 *   3. Show the skill / MCP install lines for coding agents.
 *   4. Run the full doctor health check; setup's exit code is doctor's, so scripting
 *      `candle setup && ...` means "everything verified".
 *   5. Point at the web console for keys, funding, withdrawal addresses, and limits.
 *
 * Deliberately human-only: `--json` is refused with guidance to use the composable commands
 * (`auth login`, `doctor`) that already speak the machine contract -- a wizard that half-speaks
 * JSON would violate the one-value-on-stdout rule mid-flow.
 */

import { parseArgs } from "../args"
import { isEvmChainSlug } from "../chain-registry"
import { apiRequest, resolveApiUrl } from "../client"
import type { CommandContext } from "../deps"
import { resolveApiKey, resolveDeviceToken } from "../deps"
import { brandHeader, terminalStyle } from "../presentation"
import { effectiveProfileFields, identityLine, identityStyle, printIdentity, resolveProfileName } from "../profiles"
import { portalDeviceUrl, writeUsageFailure } from "../render"
import { authLogin } from "./auth"
import { doctor } from "./doctor"
import { mcpClientConfig } from "./mcp"

/** Mirrors distribution/agentic's install table and the console's connect tab -- the same three
 * lines the CLI P0 work put everywhere else. Hardcoded (no cross-package import), the
 * ALL_AGENT_SCOPES convention. */
const SKILLS_CLAUDE_COMMAND = "/plugin marketplace add candledottv/agentic"
const CODING_AGENTS_DOCS = "https://docs.candle.tv/developers/coding-agents"

interface EmbeddedWalletsResponse {
  account?: string
  username?: string
  wallets?: {
    solana?: { address: string; delegated: boolean } | null
    evm?: { address: string; delegated: boolean } | null
  }
}

interface SelfWalletBalance {
  asset?: string
  mint: string
  amountRaw: string
  decimals?: number
}

interface SelfWalletRow {
  kind: "embedded" | "tee" | "linked"
  chain: string
  address: string
  balances?: SelfWalletBalance[]
}

interface SelfBalancesResponse {
  page?: SelfWalletRow[]
}

const DEFAULT_ASSET_DECIMALS: Record<string, number> = {
  SOL: 9,
  USDC: 6,
  CNDL: 6,
  ETH: 18,
  USDG: 6,
}

function formatRawAmount(amountRaw: string, decimals: number): string {
  if (!/^\d+$/.test(amountRaw)) return amountRaw
  if (decimals <= 0) return amountRaw
  const raw = BigInt(amountRaw)
  const factor = 10n ** BigInt(decimals)
  const whole = raw / factor
  const frac = raw % factor
  if (frac === 0n) return whole.toString()
  const fracStr = frac.toString().padStart(decimals, "0").replace(/0+$/, "")
  return `${whole.toString()}.${fracStr}`
}

function formatEmbeddedBalances(wallet: SelfWalletRow | undefined): string | undefined {
  if (!wallet?.balances || wallet.balances.length === 0) return undefined
  const parts: string[] = []
  for (const b of wallet.balances) {
    const label = b.asset?.toUpperCase() || b.mint
    const decimals = b.decimals ?? (b.asset ? DEFAULT_ASSET_DECIMALS[b.asset.toUpperCase()] : undefined) ?? 0
    parts.push(`${formatRawAmount(b.amountRaw, decimals)} ${label}`)
  }
  return parts.length > 0 ? parts.join(", ") : undefined
}

function section(deps: CommandContext["deps"], title: string): void {
  writeHeading(deps, "stdout", title)
}

export async function setup(args: string[], ctx: CommandContext): Promise<number> {
  const { deps, json } = ctx
  const parsed = parseArgs(args, { booleanFlags: ["--no-browser"] })
  if ("error" in parsed) {
    writeUsageFailure(deps, parsed.error, json)
    return 2
  }
  if (parsed.positionals.length > 0) {
    writeUsageFailure(deps, `Unexpected argument: ${parsed.positionals[0]}`, json)
    return 2
  }
  if (json) {
    writeUsageFailure(
      deps,
      "setup is an interactive wizard; for machine use, compose `auth login --json` and `doctor --json` directly",
      json,
    )
    return 2
  }

  const style = terminalStyle(deps, "stdout")
  if (deps.isTTY.stdin) deps.stdout.write(brandHeader(style).join("\n"))
  await printIdentity(ctx)

  notice(
    deps,
    "stdout",
    "note",
    `candle setup: this wizard authorizes the device, shows funding, and verifies everything.\n`.trim(),
  )

  // 1. Authorization -- idempotent: skip when both credentials are already stored.
  section(deps, "1/4 Authorize this device")
  const deviceToken = await resolveDeviceToken(deps, ctx.profile)
  const apiKey = await resolveApiKey(deps, ctx.profile)
  // The context the rest of the wizard reads from. On the fresh-install path (no profile
  // resolved at dispatch) the nested login below mints one, so this starts as `ctx` and is
  // replaced once that login succeeds -- every later resolver call and the nested `doctor` call
  // go through `nextCtx`, never the stale `ctx`.
  let nextCtx = ctx
  if (deviceToken && apiKey) {
    notice(
      deps,
      "stdout",
      "note",
      "Already authorized on this machine (device token + API key present). Skipping login.\n".trim(),
    )
  } else {
    const loginArgs = parsed.booleans.has("--no-browser") ? ["--no-browser"] : []
    const loginExit = await authLogin(loginArgs, ctx)
    if (loginExit !== 0) {
      notice(deps, "stderr", "warning", "Setup stopped: device authorization did not complete.\n".trim())
      return loginExit
    }
    // `finishLogin` (auth.ts) just filed the device token and key under a profile it derived
    // (or reused) and may have set `activeProfile` for the first time. Re-resolve so the rest of
    // this wizard reads that profile instead of the still-undefined `ctx.profile` -- otherwise
    // step 2 reads the legacy flat ref, finds nothing the nested login just wrote, and degrades
    // to "Could not read the agent wallets right now" on a perfectly healthy fresh install.
    const loginConfig = await deps.readConfig()
    const resolution = resolveProfileName(loginConfig, { flag: ctx.profileFlag, env: deps.env })
    if (!resolution.ok) {
      notice(deps, "stderr", "warning", `${resolution.message}\n`.trim())
      return 1
    }
    const resolvedProfile = resolution.name
    const profileApiUrl = resolvedProfile
      ? loginConfig.profiles?.[resolvedProfile]?.apiUrl?.trim() || loginConfig.apiUrl
      : loginConfig.apiUrl
    const resolvedApiUrl = ctx.apiUrlFlag ?? resolveApiUrl(profileApiUrl, deps.env)
    nextCtx = { ...ctx, profile: resolvedProfile, apiUrl: resolvedApiUrl }
  }

  // 2. Funding -- the agent wallets as deposit addresses, plus best-effort balances and the brief
  // the operator pastes into their agent (mirrors the console funding panel's own copy).
  const activeApiUrl = nextCtx.apiUrl
  section(deps, "2/4 Fund your agent's wallets")
  const key = await resolveApiKey(deps, nextCtx.profile)
  const walletsResult = key
    ? await apiRequest("/api/v1/agent/wallets/embedded", {
        auth: "key",
        credentials: { apiKey: key },
        apiUrl: activeApiUrl,
        fetch: deps.fetch,
        env: deps.env,
      })
    : null
  if (walletsResult?.ok) {
    const body = walletsResult.body as EmbeddedWalletsResponse
    const solana = body.wallets?.solana ?? null
    const evm = body.wallets?.evm ?? null
    let solanaBalances: string | undefined
    let evmBalances: string | undefined
    if (key) {
      try {
        const balancesResult = await apiRequest("/api/v1/agent/wallets/self/balances", {
          auth: "key",
          credentials: { apiKey: key },
          apiUrl: activeApiUrl,
          fetch: deps.fetch,
          env: deps.env,
        })
        if (balancesResult.ok) {
          const page = ((balancesResult.body as SelfBalancesResponse)?.page ?? []).filter((w) => w.kind === "embedded")
          const solRow = page.find((w) => (solana?.address && w.address === solana.address) || w.chain === "solana")
          const evmRow = page.find(
            (w) =>
              (evm?.address && w.address.toLowerCase() === evm.address.toLowerCase()) ||
              isEvmChainSlug(w.chain) ||
              w.chain === "evm",
          )
          solanaBalances = formatEmbeddedBalances(solRow)
          evmBalances = formatEmbeddedBalances(evmRow)
        }
      } catch {
        // Best-effort only: fall back cleanly to displaying funding addresses alone.
      }
    }
    if (body.account) {
      // The live account, then a blank line, before the funding addresses (audit 4.2).
      // The cached line at the top of the wizard already goes through printIdentity.
      deps.stdout.write(
        `${identityLine(nextCtx.profile, body.account, activeApiUrl, undefined, body.username, identityStyle(deps, "stdout"))}\n\n`,
      )
    }
    writeFields(deps, "stdout", [
      ["Solana (send SOL here)", solana?.address],
      ...(solanaBalances ? ([["Solana balance", solanaBalances]] as const) : []),
      ["Hood (send ETH here)", evm?.address],
      ...(evmBalances ? ([["Hood balance", evmBalances]] as const) : []),
    ])
    notice(
      deps,
      "stdout",
      "note",
      "Launches and trades are paid from these wallets. There is no minimum, and read-only requests work unfunded.\n".trim(),
    )
    writeHeading(deps, "stdout", "Tell your agent (paste into its context)")
    writeFields(deps, "stdout", [
      ["Install", "curl -fsSL https://candle.tv/install.sh | bash"],
      ["Role", "You operate a Candle agent account."],
      ["API", activeApiUrl],
      ["Authentication", "send your API key in the x-api-key header"],
      ["Solana wallet", solana?.address],
      ["Hood Chain (EVM) wallet", evm?.address],
    ])

    notice(
      deps,
      "stdout",
      "note",
      "  Check balances before trading, and ask me to fund whichever chain you need.\n".trim(),
    )
  } else {
    notice(
      deps,
      "stdout",
      "note",
      "Could not read the agent wallets right now; `candle wallets` shows them once the API is reachable.\n".trim(),
    )
  }

  // 3. Connect a coding agent.
  section(deps, "3/4 Connect your agent")
  writeFields(deps, "stdout", [["Claude Code skills", SKILLS_CLAUDE_COMMAND]])
  writeHeading(deps, "stdout", "MCP (any client), paste into the host config")
  deps.stdout.write(`${await mcpClientConfig([], deps)}\n`)
  // No runtime prerequisite to mention any more: the server is bundled into this binary, so
  // `candle mcp` starts it in-process. This line used to say MCP hosts needed Node 18+ on their
  // own PATH, which was true only while the server was fetched with npx at every launch.
  notice(
    deps,
    "stdout",
    "note",
    "The MCP server is built into this binary; the host needs nothing else installed.\n".trim(),
  )
  writeFields(deps, "stdout", [["Other platforms", CODING_AGENTS_DOCS]])

  // 4. Verify everything end to end. Setup's exit code IS doctor's: `candle setup && ...`
  // means the whole rail checked out.
  section(deps, "4/4 Health check")
  const doctorExit = await doctor([], nextCtx)

  // Read AFTER the login above, and from the profile in play: the portal origin the device flow
  // recorded is what points this at the right console on a non-default backend.
  const config = await deps.readConfig()
  const { portalOrigin } = effectiveProfileFields(config, nextCtx.profile)
  writeFields(deps, "stdout", [["Console", portalDeviceUrl(activeApiUrl, portalOrigin)]])
  if (doctorExit === 0) writeSuccess(deps, "stdout", "Setup complete.")
  notice(
    deps,
    "stdout",
    doctorExit === 0 ? "note" : "warning",
    doctorExit === 0
      ? "Your agent can launch, trade, and transfer the moment the wallets are funded."
      : "Setup finished with failed checks above; fix them and re-run `candle doctor`.",
  )
  return doctorExit
}
