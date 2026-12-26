import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { AgentWalletOptions, AgentWalletOutcome } from "../../../mcp/src/agent-wallets"
import { createCandleMcpServer } from "../../../mcp/src/server"
import type { Deps } from "../deps"
import { run } from "../index"

export type ToolAnswer = { isError: boolean; body: Record<string, unknown> }

/**
 * `candle mcp` started on `deps` as the CLI starts it, and the local MCP server it would run reached
 * by a client: the server gets the environment and the agent-wallet runner `candle mcp` hands it.
 */
export async function candleMcpClient(deps: Deps) {
  let launched: { env: Record<string, string | undefined>; agentWallets?: AgentWalletOptions } | undefined
  const previous = deps.runMcpServer
  deps.runMcpServer = async (env, agentWallets) => {
    launched = { env, ...(agentWallets ? { agentWallets } : {}) }
  }
  const code = await run(["--no-verify-account", "mcp"], deps)
  deps.runMcpServer = previous
  if (code !== 0 || !launched) throw new Error(`candle mcp did not start a server (exit ${code})`)
  const server = createCandleMcpServer(launched.env, undefined, launched.agentWallets)
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: "agent-wallet-test", version: "1.0.0" })
  // The CLI pins its own copy of the MCP SDK; the server's transport type is packages/mcp's copy.
  await server.connect(serverSide as unknown as Parameters<typeof server.connect>[0])
  await client.connect(clientSide)
  return {
    agentWallets: launched.agentWallets,
    tools: async () => (await client.listTools()).tools,
    /** With `signal`, aborting it cancels the call as an MCP client does: notifications/cancelled. */
    call: async (name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolAnswer> => {
      const result = await client.callTool({ name, arguments: args }, undefined, signal ? { signal } : undefined)
      const text = (result.content as { type: string; text: string }[])[0]?.text ?? ""
      let body: Record<string, unknown>
      try {
        body = JSON.parse(text)
      } catch {
        // The SDK's own argument check answers in prose, not JSON.
        body = { text }
      }
      return { isError: result.isError === true, body }
    },
    /** Every outcome the runner returns from here on, cancelled calls included, whose answers the client never reads. */
    outcomes: () => {
      const seen: Promise<AgentWalletOutcome>[] = []
      const wallets = launched?.agentWallets
      const runner = wallets?.runner
      if (wallets && runner)
        wallets.runner = (call) => {
          const outcome = runner(call)
          seen.push(outcome)
          return outcome
        }
      return seen
    },
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

/** One tool call through a freshly started `candle mcp`, as a restarted client would make it. */
export async function callThroughCandleMcp(
  deps: Deps,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolAnswer> {
  const mcp = await candleMcpClient(deps)
  try {
    return await mcp.call(name, args)
  } finally {
    await mcp.close()
  }
}
