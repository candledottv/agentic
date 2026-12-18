/**
 * Registry of the temp folders `tempDir()` in `test-vault.ts` makes, so they can be removed once
 * the whole test run is over.
 *
 * Why not a per-file `afterAll`, and why not `process.on("exit")`: bun runs every test file in one
 * process and evaluates a shared module once, so an `afterAll` registered here would belong to
 * whichever file imported it first and remove folders a later file still reads; and bun does not
 * fire `exit` or `beforeExit` handlers at the end of `bun test`, so a hook there never runs. A
 * preload is the one place with a run-wide `afterAll`: `packages/cli/bunfig.toml` loads
 * `test-temp-cleanup.preload.ts`, which calls `removeRegisteredTempDirs` after the last file.
 *
 * A file that wants its folders gone sooner uses `tempDirs()` from `../temp-dirs.test-support`.
 * A crash that skips the cleanup leaves folders to the `/tmp` age sweep.
 */
import { rmSync } from "node:fs"

const made = new Set<string>()

export function registerTempDir(dir: string): void {
  made.add(dir)
}

/** Removes every registered folder, best effort: cleanup must never be why a run fails. */
export function removeRegisteredTempDirs(): void {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Left for the /tmp age sweep.
    }
  }
  made.clear()
}
