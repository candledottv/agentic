/** Test preload (see `packages/cli/bunfig.toml`): removes the folders `tempDir()` made, once. */
import { afterAll } from "bun:test"
import { removeRegisteredTempDirs } from "./test-temp-registry"

afterAll(removeRegisteredTempDirs)
