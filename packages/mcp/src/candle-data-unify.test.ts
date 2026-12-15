/**
 * Phase 2B verification for MCP:
 * - `keyedRedirectGuard` covers both `x-api-key` and `Authorization` (including `Request` objects
 *   and header overrides) while preserving Data's `redirect: "error"` and `redirect: "manual"`.
 * - `CANDLE_DATA_URL` -> `CANDLE_HACC_URL` -> `HACC_API_URL` precedence across Data, Lab, and Signal Records tools.
 * - `packages/mcp/dist/index.js` has zero workspace imports, zero unresolved relative source imports,
 *   and no added SDK, HPKE, or `undici` dependency.
 * - MCP tool names remain compatible with legacy Harness deny rules.
 */
import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { CrossOriginRedirectError, keyedRedirectGuard } from "./client"
import { executeHaccTool } from "./hacc-tools"
import { executeLabTool } from "./lab-tools"
import type { FetchLike } from "./orchestrate"
import { executeSignalRecordTool } from "./signal-record-tools"
import { TOOL_NAMES } from "./tools"

const LIVE_KEY = "cndl_live_mcp_unify_fixture"

describe("MCP keyedRedirectGuard: Authorization, x-api-key, Request objects, and Data redirect modes", () => {
  const redirectRes = (status: number, location: string) =>
    new Response(null, { status, headers: { location } }) as unknown as Awaited<ReturnType<FetchLike>>

  test("blocks cross-origin redirects for Authorization and x-api-key without leaking", async () => {
    const headerCases: Record<string, string>[] = [{ Authorization: `Bearer ${LIVE_KEY}` }, { "x-api-key": LIVE_KEY }]
    for (const headers of headerCases) {
      const seen: string[] = []
      const guarded = keyedRedirectGuard(async (url) => {
        seen.push(String(url))
        return redirectRes(302, "https://attacker.example/steal")
      })
      await expect(guarded("https://api.candle.tv/v1/me", { headers })).rejects.toBeInstanceOf(CrossOriginRedirectError)
      expect(seen).toEqual(["https://api.candle.tv/v1/me"])
    }
  })

  test("protects Request objects carrying credentials and respects init.headers overrides", async () => {
    const seen: string[] = []
    const guarded = keyedRedirectGuard(async (input) => {
      seen.push((input as unknown) instanceof Request ? (input as unknown as Request).url : String(input))
      return redirectRes(302, "https://attacker.example/steal")
    })
    await expect(
      (guarded as unknown as (req: Request, init?: RequestInit) => Promise<unknown>)(
        new Request("https://api.candle.tv/v1/me", { headers: { authorization: `Bearer ${LIVE_KEY}` } }),
      ),
    ).rejects.toBeInstanceOf(CrossOriginRedirectError)
    expect(seen).toEqual(["https://api.candle.tv/v1/me"])
  })

  test("preserves redirect: error and redirect: manual without following redirects", async () => {
    const errSeen: Array<{ url: string; redirect: string | undefined }> = []
    const errGuarded = keyedRedirectGuard(async (url, init) => {
      errSeen.push({ url: String(url), redirect: init?.redirect })
      return redirectRes(302, "https://storage.signed.example/file.parquet")
    })
    await expect(
      errGuarded("https://api.hacc.fun/v1/signals", {
        redirect: "error",
        headers: { authorization: `Bearer ${LIVE_KEY}` },
      }),
    ).rejects.toBeInstanceOf(CrossOriginRedirectError)
    expect(errSeen).toEqual([{ url: "https://api.hacc.fun/v1/signals", redirect: "error" }])

    const manualSeen: Array<{ url: string; redirect: string | undefined }> = []
    const manualGuarded = keyedRedirectGuard(async (url, init) => {
      manualSeen.push({ url: String(url), redirect: init?.redirect })
      return redirectRes(302, "https://storage.signed.example/file.parquet")
    })
    const res = await manualGuarded("https://api.hacc.fun/v1/datasets/file", {
      redirect: "manual",
      headers: { authorization: `Bearer ${LIVE_KEY}` },
    })
    expect(res.status).toBe(302)
    expect(manualSeen).toEqual([{ url: "https://api.hacc.fun/v1/datasets/file", redirect: "manual" }])
  })
})

describe("MCP Candle Data URL resolver precedence across Data, Lab, and Signal Records tools", () => {
  test("CANDLE_DATA_URL beats CANDLE_HACC_URL and HACC_API_URL in all three tool groups", async () => {
    const seen: string[] = []
    const doFetch: FetchLike = async (url) => {
      seen.push(url)
      return new Response(
        JSON.stringify({
          signals: [],
          plan: "pro",
          allowed: true,
          replays: { cap: 5, used: 0, resets_at: "2026-12-16T00:00:00Z" },
          active_job_id: null,
          date: "2026-12-15",
          measure: "Measured record, not a forecast.",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ) as unknown as Awaited<ReturnType<FetchLike>>
    }
    const cfg = { apiUrl: "https://api.alpha.candle.tv", apiKey: LIVE_KEY }
    const env = {
      CANDLE_DATA_URL: "https://data-override.example",
      CANDLE_HACC_URL: "https://hacc-override.example",
      HACC_API_URL: "https://legacy-override.example",
    }

    const r1 = await executeHaccTool("candle_signals", { mode: "list" }, cfg, env, doFetch)
    const r2 = await executeLabTool("candle_lab_status", {}, cfg, env, doFetch)
    const r3 = await executeSignalRecordTool("candle_signal_scorecard", {}, cfg, env, doFetch)

    expect(r1.isError).toBe(false)
    expect(r2.isError).toBe(false)
    expect(r3.isError).toBe(false)
    expect(seen.map((u) => new URL(u).origin)).toEqual([
      "https://data-override.example",
      "https://data-override.example",
      "https://data-override.example",
    ])
  })
})

describe("MCP packaging hygiene and legacy Harness deny-rule compatibility", () => {
  test("packages/mcp/package.json adds no SDK, HPKE, or undici dependency", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")) as {
      dependencies?: Record<string, string>
    }
    const deps = Object.keys(pkg.dependencies ?? {})
    for (const forbidden of [
      "@candledottv/agent-sdk",
      "@hpke/core",
      "@hpke/chacha20poly1305",
      "undici",
      "@scure/base",
      "canonicalize",
    ]) {
      expect(deps).not.toContain(forbidden)
    }
  })

  test("built packages/mcp/dist/index.js has zero workspace imports, zero unresolved relative source refs, and no SDK/HPKE/undici imports", () => {
    const bundlePath = join(import.meta.dir, "../dist/index.js")
    if (!existsSync(bundlePath)) return
    const bundle = readFileSync(bundlePath, "utf8")
    const importSpecifiers = [
      ...bundle.matchAll(/(?:^|\n)\s*import\b[^;\n]*?\bfrom\s*["']([^"']+)["']/g),
      ...bundle.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
    ].map((m) => m[1] as string)

    expect(importSpecifiers.length).toBeGreaterThan(0)
    for (const spec of importSpecifiers) {
      expect(spec.startsWith(".")).toBe(false)
      expect(spec.startsWith("@candledottv/")).toBe(false)
      expect(spec.startsWith("@candle/")).toBe(false)
      expect(spec.startsWith("@hpke/")).toBe(false)
      expect(spec).not.toBe("undici")
      expect(spec).not.toBe("canonicalize")
      expect(spec).not.toBe("@scure/base")
    }
  })

  test("preserves MCP tool IDs matched by legacy Harness deny rules", () => {
    // Matches Harness src/engine/tools.ts glob semantics (`*` -> `.*`).
    const fits = (pattern: string, name: string) =>
      new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`).test(name)
    const allowed = (deny: readonly string[], name: string) => !deny.some((p) => fits(p, name))

    const expectedDataTools = [
      "candle_signals",
      "candle_signal_catalog",
      "candle_preflight",
      "candle_market_intel",
      "candle_lab_export",
      "candle_slices",
      "candle_lab_status",
      "candle_lab_replay",
      "candle_lab_replay_result",
      "candle_lab_runners",
      "candle_lab_edges",
      "candle_signal_scorecard",
      "candle_signal_records",
      "candle_signal_record",
      "candle_wallet_monitor",
    ]
    for (const name of expectedDataTools) {
      expect(TOOL_NAMES as readonly string[]).toContain(name)
    }
    // Phase 3A removal guard: duplicated leaf copies in MCP are deleted in favor of packages/sdk/src/*.
    expect(existsSync(join(import.meta.dir, "plans.ts"))).toBe(false)
    expect(existsSync(join(import.meta.dir, "token-clusters.ts"))).toBe(false)
    // Legacy Harness deny patterns keep matching the expected tool names.
    const legacyDeny = ["hacc_*", "candle_lab_*", "candle_signals"]
    expect(allowed(legacyDeny, "hacc_signals")).toBe(false)
    expect(allowed(legacyDeny, "candle_lab_replay")).toBe(false)
    expect(allowed(legacyDeny, "candle_signals")).toBe(false)
    expect(allowed(legacyDeny, "candle_preflight")).toBe(true)
  })
})
