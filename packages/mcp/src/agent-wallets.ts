/**
 * Agent (TEE) wallets in the local server (surface roles 2.3). An agent wallet is signed on this
 * machine by the key signer the Candle CLI keeps in its keychain, so only a server the CLI started
 * (`candle mcp`, in the CLI's own process) can spend one. The CLI hands this server a runner, never
 * a key: the runner performs the call with the CLI's own build, check, sign, submit and recovery
 * code and answers with the command's JSON result. Standalone (`npx @candledottv/mcp`) there is no
 * runner, and a call that names an agent wallet is answered with how to start the CLI's server.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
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
export type AgentWalletTool = (typeof AGENT_WALLET_TOOLS)[number]

export interface AgentWalletCall {
  tool: AgentWalletTool
  /** The tool's arguments after this server's own checks, `wallet` included. */
  args: Record<string, unknown>
}

/** What the CLI command printed under `--json`, and its exit code (0 done, 3 may have landed). */
export interface AgentWalletOutcome {
  exitCode: number
  output: string
}

export type AgentWalletRunner = (call: AgentWalletCall) => Promise<AgentWalletOutcome>

/** Set on the local server only. `runner` is absent when the server was not started by the CLI. */
export interface AgentWalletOptions {
  runner?: AgentWalletRunner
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

/**
 * Runs one call that names an agent wallet. The result is the CLI's own JSON verbatim. An exit of 3
 * means the operation may be on chain: retry with the SAME id, never a new one.
 */
export async function runAgentWallet(options: AgentWalletOptions, call: AgentWalletCall): Promise<CallToolResult> {
  if (!options.runner) return refusal("AGENT_WALLET_NEEDS_CLI", AGENT_WALLET_NEEDS_CLI)
  let outcome: AgentWalletOutcome
  try {
    outcome = await options.runner(call)
  } catch (error) {
    return refusal("AGENT_WALLET_FAILED", error instanceof Error ? error.message : String(error))
  }
  const parsed = lastJson(outcome.output)
  if (parsed === undefined)
    return refusal(
      "AGENT_WALLET_FAILED",
      `The Candle CLI answered with no result (exit ${outcome.exitCode}). Read the operation with the same id before trying again.`,
    )
  return {
    content: [{ type: "text", text: JSON.stringify(parsed) }],
    ...(outcome.exitCode === 0 ? {} : { isError: true }),
  }
}
