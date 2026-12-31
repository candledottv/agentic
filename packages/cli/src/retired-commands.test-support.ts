/**
 * Surface roles Phase 5: `run` answers `candle swap`, `launch`, `lp add|remove|claim`, `perps
 * open|close|cancel|modify|leverage|margin|tpsl|schedule-cancel` and `perps spot buy|sell|cancel` as
 * removed, but `candle mcp`'s runner still calls their functions, and `candle bridge status|recover|
 * cancel` calls swap's. A test of one drives it here: the global flags read, the profile resolved and
 * the owner-confirm hooks installed the way `run` did, then the function itself. Every other command
 * goes to `run`.
 */
import { resolveApiUrl, setOwnerConfirmHooks } from "./client"
import { launch } from "./commands/launch"
import { lpAdd, lpClaim, lpRemove } from "./commands/lp"
import { perpsCancel, perpsClose, perpsLeverage, perpsOpen } from "./commands/perps"
import { perpsMargin, perpsModify, perpsScheduleCancel, perpsTpsl } from "./commands/perps-manage"
import { perpsSpot } from "./commands/perps-spot"
import { swap, swapCancel, swapRecover, swapStatus } from "./commands/swap"
import { beginCredentialInvocation, type CommandContext, type Deps } from "./deps"
import { run } from "./index"
import { cliOwnerConfirmHooks, EXIT_OWNER_CONFIRM_PENDING, type OwnerConfirmRunState } from "./owner-confirm"
import { assertOrdinaryProfile, resolveProfileName } from "./profiles"

type Handler = (args: string[], ctx: CommandContext) => Promise<number>

const BARE: Record<string, Handler> = { swap, launch }
const SUB: Record<string, Handler> = {
  "swap status": swapStatus,
  "swap recover": swapRecover,
  "swap cancel": swapCancel,
  "lp add": lpAdd,
  "lp remove": lpRemove,
  "lp claim": lpClaim,
  "perps open": perpsOpen,
  "perps close": perpsClose,
  "perps cancel": perpsCancel,
  "perps modify": perpsModify,
  "perps leverage": perpsLeverage,
  "perps margin": perpsMargin,
  "perps tpsl": perpsTpsl,
  "perps schedule-cancel": perpsScheduleCancel,
}
const SPOT = new Set(["buy", "sell", "cancel"])

interface Flags {
  json: boolean
  noVerifyAccount: boolean
  apiUrl?: string
  profile?: string
  open: boolean
  noWait: boolean
}

function globalFlags(argv: string[]): { flags: Flags; rest: string[] } {
  const flags: Flags = { json: false, noVerifyAccount: false, open: false, noWait: false }
  const rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === "--") {
      rest.push(...argv.slice(i))
      break
    }
    if (arg === "--json") flags.json = true
    else if (arg === "--no-verify-account") flags.noVerifyAccount = true
    else if (arg === "--open") flags.open = true
    else if (arg === "--no-wait") flags.noWait = true
    else if (arg === "--plain" || arg === "--no-color" || arg === "--full") continue
    else if (arg === "--api-url" || arg === "--profile") {
      const value = argv[++i]
      if (arg === "--api-url") flags.apiUrl = value
      else flags.profile = value
    } else if (arg.startsWith("--api-url=")) flags.apiUrl = arg.slice("--api-url=".length)
    else if (arg.startsWith("--profile=")) flags.profile = arg.slice("--profile=".length)
    else rest.push(arg)
  }
  return { flags, rest: rest[0] === "candle" ? rest.slice(1) : rest }
}

function retired(rest: string[]): { handler: Handler; args: string[] } | undefined {
  const [word, sub] = rest
  if (word === undefined) return undefined
  if (word === "perps" && sub === "spot" && SPOT.has(rest[2] ?? "")) return { handler: perpsSpot, args: rest.slice(2) }
  const handler = SUB[`${word} ${sub}`]
  if (handler) return { handler, args: rest.slice(2) }
  if (word === "swap" && sub !== "receipt") {
    return { handler: swap, args: rest.slice(1) }
  }
  const bare = BARE[word]
  return bare && word !== "swap" ? { handler: bare, args: rest.slice(1) } : undefined
}

/** `run`, but a form only `candle mcp` reaches now runs its command function instead of the removed answer. */
export async function runRetired(argv: string[], deps: Deps): Promise<number> {
  const { flags, rest } = globalFlags(argv)
  const found = retired(rest)
  if (!found || (rest[0] === "launch" && rest[1] === "status")) return run(argv, deps)
  deps = beginCredentialInvocation(deps)
  const state: OwnerConfirmRunState = { pendingWithoutWait: false }
  const previous = setOwnerConfirmHooks(
    cliOwnerConfirmHooks(deps, { json: flags.json, wait: !flags.noWait, open: flags.open }, state),
  )
  try {
    const config = await deps.readConfig()
    const resolution = resolveProfileName(config, { flag: flags.profile, env: deps.env })
    if (!resolution.ok) {
      deps.stderr.write(`${resolution.message}\n`)
      return 1
    }
    const profile = resolution.name
    assertOrdinaryProfile(config, profile)
    const profileApiUrl = profile ? config.profiles?.[profile]?.apiUrl?.trim() || config.apiUrl : config.apiUrl
    const ctx: CommandContext = {
      deps,
      json: flags.json,
      apiUrl: flags.apiUrl ?? resolveApiUrl(profileApiUrl, deps.env),
      apiUrlFlag: flags.apiUrl,
      profile,
      profileFlag: flags.profile,
      verifyAccount: !flags.noVerifyAccount,
    }
    const code = await found.handler(found.args, ctx)
    return state.pendingWithoutWait && code !== 0 ? EXIT_OWNER_CONFIRM_PENDING : code
  } finally {
    setOwnerConfirmHooks(previous)
  }
}
