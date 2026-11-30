/**
 * Drift guard for the MCP server's vendored copy of the SDK's hacc client (Wave 2 PR 4).
 *
 * `src/hacc.ts` is a byte-identical copy of `packages/sdk/src/hacc.ts`. Copy any change verbatim:
 * `cp packages/sdk/src/hacc.ts packages/mcp/src/hacc.ts`.
 */
import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

test("src/hacc.ts is byte-identical to the SDK original", () => {
  const sdkFile = join(import.meta.dir, "../../sdk/src/hacc.ts")
  if (!existsSync(sdkFile)) return
  expect(readFileSync(join(import.meta.dir, "hacc.ts"), "utf8")).toBe(readFileSync(sdkFile, "utf8"))
})
