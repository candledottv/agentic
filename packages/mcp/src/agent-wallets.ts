/**
 * Agent (TEE) wallets in the local server (surface roles 2.3). An agent wallet is signed on this
 * machine by the key signer the Candle CLI keeps in its keychain, so only a server the CLI started
 * (`candle mcp`, in the CLI's own process) can spend one. The CLI hands this server a runner, never
 * a key: the runner performs the call with the CLI's own build, check, sign, submit and recovery
 * code and answers with the command's JSON result. Standalone (`npx @candledottv/mcp`) there is no
 * runner, and a call that names an agent wallet is answered with how to start the CLI's server.
 */
import type { CallToolResult, ServerNotification } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { LAUNCH_DEFINITION } from "./launch-definition"

export const AGENT_WALLET_TOOLS = [
  "candle_trade",
  "candle_swap",
  "candle_launch_token",
  "candle_lp_add",
  "candle_lp_remove",
  "candle_lp_claim",
] as const
/**
 * Surface roles 3b: the perps writes `candle mcp` runs as the CLI's own `candle perps` commands when
 * `wallet` names a TEE wallet, signed with this machine's keychain. Omitted or `embedded`, and on a
 * server the CLI did not start, they keep their own path. Setup, deposits, withdrawals and transfers
 * are not among them: those stay the owner's, in a terminal.
 */
export const AGENT_WALLET_PERPS_TOOLS = [
  "candle_perps_open",
  "candle_perps_close",
  "candle_perps_cancel",
  "candle_perps_modify",
  "candle_perps_leverage",
  "candle_perps_margin",
  "candle_perps_tpsl",
  "candle_perps_schedule_cancel",
  "candle_perps_flatten",
  "candle_perps_spot_order",
  "candle_perps_spot_cancel",
  "candle_perps_trailing_stop",
] as const
export type AgentWalletPerpsTool = (typeof AGENT_WALLET_PERPS_TOOLS)[number]
export type AgentWalletTool = (typeof AGENT_WALLET_TOOLS)[number] | AgentWalletPerpsTool

export const isAgentWalletPerpsTool = (tool: string): tool is AgentWalletPerpsTool =>
  (AGENT_WALLET_PERPS_TOOLS as readonly string[]).includes(tool)

export interface AgentWalletCall {
  tool: AgentWalletTool
  /** The tool's arguments after this server's own checks, `wallet` included. */
  args: Record<string, unknown>
  /**
   * The MCP request's cancellation (surface roles 3b): the client's notifications/cancelled, or its
   * transport closing. A call still waiting never runs; a running one stops before its first
   * signature, and once one may exist it runs to its end and records.
   */
  signal: AbortSignal
  /** Aborted when the client's input ends: a call still waiting never runs; a running one runs on. */
  hungUp: AbortSignal
  /** Awaited once, as the call leaves its wait and before its command reads or builds anything. */
  started: () => Promise<void>
}

/** What one tool call hands `runAgentWallet` beside its arguments. */
export interface AgentWalletRequest {
  signal: AbortSignal
  hungUp: AbortSignal
  /** The client's `_meta.progressToken`, when it sent one. */
  progressToken?: string | number
  /** Sends on this server's own channel, which still carries a note after the request is cancelled. */
  notify: (notification: ServerNotification) => Promise<void>
}

/** What the CLI command printed under `--json`, and its exit code (0 done, 3 may have landed). */
export interface AgentWalletOutcome {
  exitCode: number
  output: string
}

export type AgentWalletRunner = (call: AgentWalletCall) => Promise<AgentWalletOutcome>

/**
 * Reads the build/submit swap job under an id with the CLI's own key, as `candle bridge status <id>
 * --json` reads it. An agent-wallet swap or bridge runs on that rail, so its record is
 * there and not in the one-shot `candle_swap`'s ledger. Reads only; nothing is sent.
 */
export type AgentWalletSwapJobReader = (clientSwapId: string) => Promise<AgentWalletOutcome>

/** Set on the local server only. `runner` is absent when the server was not started by the CLI. */
export interface AgentWalletOptions {
  runner?: AgentWalletRunner
  /** Set by `candle mcp` with `runner`. */
  readSwapJob?: AgentWalletSwapJobReader
}

const EMBEDDED_NAMES: readonly string[] = LAUNCH_DEFINITION.wallet.embeddedNames

export const AGENT_WALLET_FIELD =
  "An agent (TEE) wallet bound to this key, by label, id or address (candle_get_wallets lists them). " +
  'Omitted, or "embedded", spends the embedded wallet as before. An agent wallet is signed on this ' +
  "machine with the key signer in the Candle CLI's keychain, so it works only when the server was " +
  "started with `candle mcp`."

export const agentWalletSchema = z.string().min(1).max(128).optional().describe(AGENT_WALLET_FIELD)

export const bridgeDestinationSchema = z
  .string()
  .min(1)
  .max(128)
  .optional()
  .describe(
    "With an agent `wallet` and a pair spanning Solana and Hood, the same key's agent wallet on the " +
      "other chain that receives the bridge. Omitted, the key's only agent wallet there is used.",
  )

/** True when the call names an agent wallet rather than the embedded one. */
export function namesAgentWallet(wallet: unknown): wallet is string {
  return typeof wallet === "string" && wallet.length > 0 && !EMBEDDED_NAMES.includes(wallet)
}

/** The call's arguments without an embedded `wallet`, so the embedded path sees what it always did. */
export function withoutEmbeddedWallet<T extends Record<string, unknown>>(args: T): T {
  if (!("wallet" in args) || namesAgentWallet(args.wallet)) return args
  const { wallet: _wallet, ...rest } = args
  return rest as T
}

export const AGENT_WALLET_TOOL_NOTE =
  "\n\nAgent wallets: `wallet` may name an agent (TEE) wallet bound to this key instead of the embedded " +
  "wallet. Under `candle mcp` the Candle CLI in this process then builds, checks, signs with the key " +
  "signer in its keychain, submits and recovers the call exactly as its own command does, under the " +
  "same id: a retry here or from the CLI with that id never sends twice. The result is that command's " +
  "JSON, naming the id, generated or given. An argument it cannot send is refused by name. The key's " +
  "limits, pause and stop-all apply as always."

export const AGENT_WALLET_NEEDS_CLI =
  "This server cannot sign for an agent wallet: its key signer lives in the Candle CLI's keychain on " +
  "this machine, and this server was not started by the CLI. Point the MCP client at `candle mcp` " +
  "instead (run `candle auth login` once, then `candle mcp --print-config` prints the client block). " +
  "Omit `wallet` to spend the embedded wallet from here."

const refusal = (code: string, message: string): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ ok: false, code, message }) }],
  isError: true,
})

/** The last JSON value the command printed; a command under `--json` prints exactly one. */
function lastJson(output: string): unknown {
  const lines = output.trim().split("\n")
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(lines[index] as string)
    } catch {}
  }
  return undefined
}

/** What the build/submit ledger answered for an id: the job, no job, or no answer to rely on. */
export type AgentWalletSwapJob =
  | { state: "found"; body: Record<string, unknown> }
  | { state: "not_found" }
  | { state: "unread"; error: { code: string; message: string } }

export async function readAgentWalletSwapJob(
  read: AgentWalletSwapJobReader,
  clientSwapId: string,
): Promise<AgentWalletSwapJob> {
  let outcome: AgentWalletOutcome
  try {
    outcome = await read(clientSwapId)
  } catch (error) {
    return { state: "unread", error: { code: "AGENT_WALLET_FAILED", message: messageOf(error) } }
  }
  const parsed = lastJson(outcome.output)
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const body = parsed as Record<string, unknown>
    if (body.job !== null && typeof body.job === "object") return { state: "found", body }
    if (body.ok === false && body.code === "JOB_NOT_FOUND") return { state: "not_found" }
    if (body.ok === false && typeof body.code === "string")
      return {
        state: "unread",
        error: { code: body.code, message: typeof body.message === "string" ? body.message : "" },
      }
  }
  return {
    state: "unread",
    error: { code: "AGENT_WALLET_FAILED", message: `The Candle CLI answered with no job (exit ${outcome.exitCode}).` },
  }
}

/** Under agent wallets, the follow-up read `candle_swap`'s description names beside the receipt. */
export const AGENT_WALLET_SWAP_REREAD =
  " A swap or bridge from an agent wallet runs on the build/submit rail, which writes no receipt: under " +
  '`candle mcp`, read how it ended with candle_get_operation (its clientSwapId as clientId, kind "swap"), ' +
  "which reads that rail too; do not resend it to learn it."

/** The `next` on an agent-wallet `candle_swap` answer. */
export function agentWalletSwapNext(clientSwapId: string): string {
  return (
    `Read how this swap ends with candle_get_operation (clientId "${clientSwapId}", kind "swap"): it reads ` +
    "this swap's build/submit job, a bridge's fill included. Do not resend it to find out."
  )
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Runs one call that names an agent wallet. The result is the CLI's own JSON verbatim, except that a
 * `candle_swap` answer the CLI did not refuse as usage gains a `next` naming its follow-up read. An
 * exit of 3 means the operation may be on chain: retry with the SAME id, never a new one.
 */
export async function runAgentWallet(
  options: AgentWalletOptions,
  call: Pick<AgentWalletCall, "tool" | "args">,
  request: AgentWalletRequest,
): Promise<CallToolResult> {
  if (!options.runner) return refusal("AGENT_WALLET_NEEDS_CLI", AGENT_WALLET_NEEDS_CLI)
  // 3b: with a progress token, "started" as the call leaves its wait and "ended" once its command
  // has returned, before the answer. A call that never left its wait sends neither. A note never
  // fails the call, and says nothing about its amounts, wallets or keys.
  const progress = async (step: 1 | 2, message: "started" | "ended") => {
    if (request.progressToken === undefined) return
    try {
      await request.notify({
        method: "notifications/progress",
        params: { progressToken: request.progressToken, progress: step, message },
      })
    } catch {}
  }
  let started = false
  let outcome: AgentWalletOutcome
  try {
    outcome = await options.runner({
      ...call,
      signal: request.signal,
      hungUp: request.hungUp,
      started: async () => {
        if (started) return
        started = true
        await progress(1, "started")
      },
    })
  } catch (error) {
    return refusal("AGENT_WALLET_FAILED", messageOf(error))
  } finally {
    if (started) await progress(2, "ended")
  }
  const parsed = lastJson(outcome.output)
  if (parsed === undefined)
    return refusal(
      "AGENT_WALLET_FAILED",
      `The Candle CLI answered with no result (exit ${outcome.exitCode}). Read the operation with the same id before trying again.`,
    )
  const answer = call.tool === "candle_swap" && outcome.exitCode !== 2 ? withSwapNext(parsed) : parsed
  return {
    content: [{ type: "text", text: JSON.stringify(answer) }],
    ...(outcome.exitCode === 0 ? {} : { isError: true }),
  }
}

function withSwapNext(answer: unknown): unknown {
  if (answer === null || typeof answer !== "object" || Array.isArray(answer)) return answer
  const body = answer as Record<string, unknown>
  if (body.next !== undefined || typeof body.clientSwapId !== "string") return answer
  return { ...body, next: agentWalletSwapNext(body.clientSwapId) }
}
