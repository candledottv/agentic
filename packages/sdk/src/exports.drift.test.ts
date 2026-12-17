/**
 * Every public type in client.ts is reachable from the package root.
 *
 * These are the SIGNATURE types of public methods: what `listWallets`, `submitAtomicLaunch`,
 * `linkedSwap` and friends take and return. A consumer who cannot name them cannot write a typed
 * wrapper, hold a result in a variable, or narrow one, and their only recourse is to deep-import
 * `@candledottv/agent-sdk/dist/client`, which is not a supported path and can move under them.
 *
 * Eighteen had drifted out of the root by 2026-08-30, found by an external audit. Nothing checked
 * it, because adding a method and its types to client.ts is a complete-looking change on its own:
 * it compiles, it is tested, and the omission is invisible until someone outside tries to use it.
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

describe("SDK public exports", () => {
  test("every type exported from client.ts is re-exported from the package root", () => {
    const dir = import.meta.dir
    const client = readFileSync(join(dir, "client.ts"), "utf8")
    const index = readFileSync(join(dir, "index.ts"), "utf8")
    const declared = [...client.matchAll(/^export (?:interface|type) (\w+)/gm)].map((m) => m[1] as string)
    const missing = declared.filter((name) => !new RegExp(`\\b${name}\\b`).test(index)).sort()
    expect(missing).toEqual([])
  })
})

// AC12: market method signature types come from the shared module, not client.ts.
test("market read types and reader are exported from the SDK root", () => {
  const index = readFileSync(join(import.meta.dir, "index.ts"), "utf8")
  expect(index).toContain('export * from "./hyperliquid-markets"')
})

// BE-2040: the hacc lab client is a public export, beside the CLI and MCP copies.
test("lab client is exported from the SDK root", () => {
  const index = readFileSync(join(import.meta.dir, "index.ts"), "utf8")
  const lab = readFileSync(join(import.meta.dir, "lab.ts"), "utf8")
  const declared = [...lab.matchAll(/^export (?:interface|type|const|function) (\w+)/gm)].map((m) => m[1] as string)
  expect(declared.length).toBeGreaterThan(0)
  const missing = declared.filter((name) => !new RegExp(`\\b${name}\\b`).test(index)).sort()
  expect(missing).toEqual([])
})

// Wave 2 PR 4: the full hacc client is a public export, beside the CLI and MCP copies.
test("hacc client is exported from the SDK root", () => {
  const index = readFileSync(join(import.meta.dir, "index.ts"), "utf8")
  const hacc = readFileSync(join(import.meta.dir, "hacc.ts"), "utf8")
  const declared = [...hacc.matchAll(/^export (?:async )?(?:interface|type|const|class|function\*?) (\w+)/gm)].map(
    (m) => m[1] as string,
  )
  expect(declared.length).toBeGreaterThan(0)
  const missing = declared.filter((name) => !new RegExp(`\\b${name}\\b`).test(index)).sort()
  expect(missing).toEqual([])
})

// Phase 2B & 3A: unified Candle Data client and shared leaf modules are public exports.
test("candle-data, signal-records, wallet-monitor, and token-inspect are exported from the SDK root", () => {
  const index = readFileSync(join(import.meta.dir, "index.ts"), "utf8")
  for (const file of [
    "api-key-file.ts",
    "auth.ts",
    "candle-data.ts",
    "firehose-stream.ts",
    "signal-records.ts",
    "wallet-monitor.ts",
    "token-inspect.ts",
  ]) {
    const source = readFileSync(join(import.meta.dir, file), "utf8")
    const declared = [...source.matchAll(/^export (?:async )?(?:interface|type|const|class|function\*?) (\w+)/gm)].map(
      (m) => m[1] as string,
    )
    expect(declared.length).toBeGreaterThan(0)
    const missing = declared.filter((name) => !new RegExp(`\\b${name}\\b`).test(index)).sort()
    expect(missing).toEqual([])
  }
})
