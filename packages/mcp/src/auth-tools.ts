/**
 * Standalone local stdio MCP session authentication tools (`candle_auth_start`, `candle_auth_complete`).
 *
 * Registered ONLY when the server is launched directly as standalone `npx @candledottv/mcp`
 * (`standalone: true`), has no API key yet (`!cfg.apiKey`), and no explicit `CANDLE_MCP_TOOLS`
 * allowlist excludes them. Never registered by `candle mcp` (including `candle mcp --read-only`).
 *
 * Security invariants:
 *   - `candle_auth_start` takes ZERO parameters (no LLM-controlled label or perps escalation).
 *   - At most ONE active pending device flow at a time; unexpired re-calls return the existing code.
 *   - `deviceCode` stays strictly in private closure memory and is never returned to the LLM.
 *   - On approval, mutates `cfg.apiKey` in place on the shared `RequestConfig` object (which
 *     `tools.ts` reads lazily via `getConfig()`), clears pending state, and removes BOTH auth
 *     tools via `.remove()` so post-auth prompt injection cannot switch accounts.
 *   - Zero plaintext secrets (`apiKey.key`, `deviceToken`, `deviceCode`) ever leave process memory.
 */

import { hostname } from "node:os"
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { buildDefaultDeviceClientName, pollDeviceAuth, startDeviceAuth } from "../../sdk/src/auth"
import { type RequestConfig, withClientSurface } from "./client"
import { SERVER_VERSION } from "./version"

export const STANDALONE_AUTH_TOOL_NAMES = ["candle_auth_start", "candle_auth_complete"] as const

const DEFAULT_COMPLETE_TIMEOUT_SECONDS = 10
const MIN_COMPLETE_TIMEOUT_SECONDS = 1
const MAX_COMPLETE_TIMEOUT_SECONDS = 30
const PERSISTENCE_NOTE =
  "Active for this MCP session. For persistent keychain auth across restarts, use `candle auth login` + `candle mcp` or hosted MCP at https://mcp.candle.tv/mcp/account."

interface PendingMcpAuth {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresAt: number
  interval: number
  lastPolledAt?: number
}

export interface RegisterStandaloneAuthToolsOptions {
  /** Injectable fetch for testing (defaults to global fetch). */
  fetch?: typeof fetch
  /** Injectable hostname for testing default clientName formatting. */
  hostname?: string
  /** Injectable clock for testing. */
  now?: () => number
  /** Injectable sleep for testing. */
  sleep?: (ms: number) => Promise<void>
}

function jsonText(payload: Record<string, unknown>, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  }
}

export function shouldRegisterStandaloneAuthTools(
  cfg: RequestConfig,
  env: Record<string, string | undefined>,
  standalone: boolean,
): boolean {
  if (!standalone) return false
  if (cfg.apiKey) return false
  if (env.CANDLE_MCP_TOOLS?.trim()) return false
  return true
}

/**
 * Registers `candle_auth_start` and `candle_auth_complete` on a keyless standalone stdio MCP server.
 * Returns `true` if registered, `false` if skipped.
 */
export function registerStandaloneAuthTools(
  server: McpServer,
  cfg: RequestConfig,
  env: Record<string, string | undefined>,
  options: RegisterStandaloneAuthToolsOptions = {},
): boolean {
  if (!shouldRegisterStandaloneAuthTools(cfg, env, true)) return false

  const baseFetch = options.fetch ?? ((input: string | URL | Request, init?: RequestInit) => fetch(input, init))
  const doFetch = withClientSurface(
    (url: string, init?: RequestInit) => baseFetch(url, init),
    () => cfg.apiUrl,
  ) as unknown as typeof fetch
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep
  const allowInsecureHttp = Boolean(env.CANDLE_ALLOW_INSECURE_HTTP?.trim())

  let pending: PendingMcpAuth | null = null
  let startTool: RegisteredTool | undefined
  let completeTool: RegisteredTool | undefined

  const removeAuthTools = () => {
    startTool?.remove()
    completeTool?.remove()
    startTool = undefined
    completeTool = undefined
  }

  const registerTool = server.registerTool.bind(server) as (
    name: string,
    config: {
      title: string
      description: string
      inputSchema: z.ZodTypeAny
      annotations: Record<string, boolean>
    },
    handler: (args: Record<string, unknown>) => Promise<CallToolResult>,
  ) => RegisteredTool

  startTool = registerTool(
    "candle_auth_start",
    {
      title: "Start Candle Sign-In",
      description:
        "Starts a single-consent browser sign-in flow for this MCP session (zero parameters). Returns a short user code and approval URL to show the user. After the user approves in the browser, call candle_auth_complete.",
      inputSchema: z.object({}).strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      if (cfg.apiKey) {
        removeAuthTools()
        return jsonText({ status: "already_connected", message: "This MCP session is already authenticated." })
      }
      const currentMs = now()
      if (pending !== null && currentMs < pending.expiresAt) {
        const remainingSeconds = Math.max(1, Math.ceil((pending.expiresAt - currentMs) / 1000))
        return jsonText({
          status: "pending",
          userCode: pending.userCode,
          verificationUri: pending.verificationUri,
          verificationUriComplete: pending.verificationUriComplete,
          expiresIn: remainingSeconds,
          expiresAt: pending.expiresAt,
          instructions: `Ask the user to open ${pending.verificationUriComplete} and approve code ${pending.userCode} once, then call candle_auth_complete.`,
        })
      }

      const host = options.hostname ?? hostname()
      const clientName = buildDefaultDeviceClientName("agent-mcp", SERVER_VERSION, host)
      try {
        const started = await startDeviceAuth({
          apiUrl: cfg.apiUrl,
          allowInsecureHttp,
          clientName,
          singleConsent: true,
          fetch: doFetch,
          now,
        })
        pending = {
          deviceCode: started.deviceCode,
          userCode: started.userCode,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete,
          expiresAt: started.expiresAt,
          interval: started.interval,
        }
        return jsonText({
          status: "pending",
          userCode: started.userCode,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete,
          expiresIn: started.expiresIn,
          expiresAt: started.expiresAt,
          instructions: `Ask the user to open ${started.verificationUriComplete} and approve code ${started.userCode} once, then call candle_auth_complete.`,
        })
      } catch (error) {
        return jsonText(
          {
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          },
          true,
        )
      }
    },
  )

  completeTool = registerTool(
    "candle_auth_complete",
    {
      title: "Complete Candle Sign-In",
      description:
        "Checks or waits (1 to 30 seconds, default 10) for the user to finish approving the active candle_auth_start code in their browser. Once approved, activates the key in memory for this MCP session and removes both auth tools.",
      inputSchema: z
        .object({
          timeoutSeconds: z
            .number()
            .finite()
            .optional()
            .describe("Seconds to wait for approval (clamped to 1..30, default 10)."),
        })
        .strict(),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      if (cfg.apiKey) {
        pending = null
        removeAuthTools()
        return jsonText({ status: "already_connected", message: "This MCP session is already authenticated." })
      }
      if (pending === null) {
        return jsonText(
          { status: "no_pending_auth", message: "No active sign-in flow. Call candle_auth_start first." },
          true,
        )
      }
      const rawTimeout =
        typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : DEFAULT_COMPLETE_TIMEOUT_SECONDS
      const timeoutSeconds = Math.min(
        MAX_COMPLETE_TIMEOUT_SECONDS,
        Math.max(MIN_COMPLETE_TIMEOUT_SECONDS, Math.floor(rawTimeout)),
      )

      try {
        const result = await pollDeviceAuth({
          apiUrl: cfg.apiUrl,
          allowInsecureHttp,
          deviceCode: pending.deviceCode,
          interval: pending.interval,
          lastPolledAt: pending.lastPolledAt,
          expiresAt: pending.expiresAt,
          timeoutMs: timeoutSeconds * 1000,
          fetch: doFetch,
          now,
          ...(sleep ? { sleep } : {}),
        })

        if (result.status === "pending") {
          pending = {
            ...pending,
            interval: result.interval,
            lastPolledAt: result.lastPolledAt,
          }
          return jsonText({
            status: "pending",
            userCode: pending.userCode,
            verificationUri: pending.verificationUri,
            verificationUriComplete: pending.verificationUriComplete,
            expiresAt: pending.expiresAt,
          })
        }

        if (result.status === "denied") {
          pending = null
          return jsonText({ status: "denied", message: "Authorization was denied in the browser." }, true)
        }
        if (result.status === "expired") {
          pending = null
          return jsonText(
            { status: "expired", message: "The device code expired before approval. Call candle_auth_start again." },
            true,
          )
        }
        if (result.status === "invalid_grant") {
          pending = null
          return jsonText(
            { status: "invalid_grant", message: "This device code is invalid or was already used." },
            true,
          )
        }

        pending = null
        if (!result.apiKey?.key) {
          return jsonText(
            {
              status: "error",
              message: result.apiKeyError ?? "Device authorization succeeded but no API key was issued.",
            },
            true,
          )
        }

        // Mutate in place on the shared cfg object; tools.ts reads getConfig() lazily.
        cfg.apiKey = result.apiKey.key
        // Remove both auth tools immediately to prevent post-auth prompt-injection account switching.
        removeAuthTools()

        return jsonText({
          status: "connected",
          keyPrefix: result.apiKey.keyPrefix,
          scopes: result.apiKey.scopes,
          ...(result.apiKey.embeddedWallet !== undefined ? { embeddedWallet: result.apiKey.embeddedWallet } : {}),
          persistenceNote: PERSISTENCE_NOTE,
        })
      } catch (error) {
        return jsonText(
          {
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          },
          true,
        )
      }
    },
  )

  return true
}
