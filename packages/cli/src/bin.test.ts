/**
 * Bundle-level tests of the bin entry itself: build dist/index.js and execute it the ways a real
 * installation does. The symlink case is the load-bearing one. Package managers run a bin through
 * node_modules/.bin/candle, a SYMLINK to the bundle, and node keeps the symlink path in argv[1]
 * while import.meta.url resolves to the real file. The original isMainModule guard compared the
 * two unrealpath'd, so every bunx/npx invocation silently exited 0 having done nothing -- caught
 * live by the P4b-3 acceptance test after three review rounds of direct-path-only testing.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import pkg from "../package.json"
import { tempDirs } from "./temp-dirs.test-support"
import { fakeWalletsApi, pipeEnv, runPipeline, shellQuote } from "./test-support"

const tempDir = tempDirs()

const pkgDir = resolve(import.meta.dir, "..")
const bundle = join(pkgDir, "dist", "index.js")
// The first spawn of the ~MB bundle on a cold runner (empty page cache, busy host) can take well
// over the 4s this file used to allow, and a SIGKILLed child reports status null (BE-3588: a
// scheduled staging run failed `expected 0` at 4015ms). Budgets are generous, never tight; the
// spawn timeout stays below the per-test deadline so a stuck child is still reaped first.
const BUILD_TIMEOUT_MS = 120_000
const SPAWN_TIMEOUT_MS = 30_000
const TEST_TIMEOUT_MS = 45_000
let node: string
let nodeEnv: Record<string, string>

beforeAll(() => {
  const built = spawnSync("bun", ["run", "build"], { cwd: pkgDir, encoding: "utf8" })
  if (built.status !== 0) throw new Error(`build failed: ${built.stderr}`)

  const found = Bun.which("node")
  if (!found) throw new Error("the bin test needs node on PATH")
  node = found
  const home = tempDir("candle-bin-home-")
  // main() resolves both credential stores before dispatch, even for --version/--help.
  // Inheriting PATH lets host `which`/`secret-tool` and a Secret Service probe consume the
  // test's time budget. These entry/dispatch checks need no OS keychain or caller credentials.
  // Resolve node first, then give the child an empty tool directory and a fresh home/config.
  nodeEnv = { PATH: tempDir("candle-bin-path-"), HOME: home, CANDLE_CONFIG_DIR: home }
}, BUILD_TIMEOUT_MS)

function runNode(entry: string, args: string[]) {
  return spawnSync(node, [entry, ...args], {
    env: nodeEnv,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    // A stuck child must be reaped before the per-test deadline.
    timeout: SPAWN_TIMEOUT_MS,
    killSignal: "SIGKILL",
  })
}

describe("the built bin entry", () => {
  test(
    "runs when invoked by its direct path",
    () => {
      const res = runNode(bundle, ["--version"])
      expect(res.status).toBe(0)
      expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "runs when invoked through a symlink, the way bunx and npx execute a bin",
    () => {
      const dir = tempDir("candle-bin-")
      const link = join(dir, "candle")
      symlinkSync(bundle, link)
      const res = runNode(link, ["--version"])
      // The unfixed guard exits 0 with EMPTY output here, so assert on stdout, not just the code.
      expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/)
      expect(res.status).toBe(0)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "carries the Sigstore verifier inside the bundle, with no runtime dependency to install",
    () => {
      // The three @sigstore packages are devDependencies. `bun build` inlines them into
      // dist/index.js, so the published package still declares no runtime dependencies at all
      // (README.md's opening paragraph) and `engines: node >=18` stays true -- as runtime
      // dependencies they would be installed on their own terms, and @sigstore/verify's own engines
      // floor refuses Node 18 and 20.
      //
      // What makes that move safe is not the manifest but this: the bundle alone, run by plain node
      // with nothing installed beside it, verifies a real Sigstore bundle.
      expect((pkg as { dependencies?: Record<string, string> }).dependencies ?? {}).toEqual({})
      expect(readFileSync(bundle, "utf8")).toContain("sigstore")

      const fx = join(pkgDir, "test-fixtures", "sigstore")
      const res = runNode(bundle, [
        "verify",
        join(fx, "fixture.bin"),
        "--bundle",
        join(fx, "fixture.sigstore.json"),
        "--identity",
        readFileSync(join(fx, "identity.txt"), "utf8").trim(),
        "--issuer",
        readFileSync(join(fx, "issuer.txt"), "utf8").trim(),
      ])
      expect(res.stdout).toContain("Release signature verified")
      expect(res.status).toBe(0)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "through a symlink, a real command still dispatches (bunx passthrough token included)",
    () => {
      const dir = tempDir("candle-bin-")
      const link = join(dir, "candle")
      symlinkSync(bundle, link)
      // `candle` as the first token mirrors bunx passing the bin name through; the dispatcher
      // strips one leading `candle`. `--help` proves main() ran and dispatch executed.
      const res = runNode(link, ["candle", "--help"])
      expect(res.status).toBe(0)
      expect(res.stdout).toContain("Usage:")
    },
    TEST_TIMEOUT_MS,
  )
})

// Surface roles Phase 5: a removed command answers from the bundle's main() before it builds its
// deps, so it probes no keychain, sends no request and writes no file. `which`, `secret-tool` and
// `security` on PATH log every call; `--version`, which builds the deps, is the control.
describe("the built bin entry, for a removed command", () => {
  test(
    "answers naming the replacement and exits 1, with no keychain probe, no request and no file",
    async () => {
      const bin = tempDir("candle-bin-trap-")
      const log = join(bin, "calls.log")
      for (const [name, code] of [
        ["which", 0],
        ["secret-tool", 1],
        ["security", 1],
      ] as const) {
        writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\nexit ${code}\n`)
        chmodSync(join(bin, name), 0o755)
      }
      let requests = 0
      const api = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          requests++
          return Response.json({ success: false }, { status: 500 })
        },
      })
      const home = tempDir("candle-bin-trap-home-")
      const env = {
        PATH: bin,
        HOME: home,
        CANDLE_CONFIG_DIR: home,
        CANDLE_API_URL: `http://127.0.0.1:${api.port}`,
        CANDLE_DATA_URL: `http://127.0.0.1:${api.port}`,
      }
      const spawn = async (args: string[]) => {
        const child = Bun.spawn([node, bundle, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ])
        return { stdout, stderr, code }
      }
      try {
        const forms = [
          ["signals", "health"],
          ["slices", "list", "--json"],
          ["lab", "status"],
          ["groups", "list", "--json"],
          ["stream", "swaps"],
          ["monitor"],
          ["pit", "wallet", "w", "--json"],
          ["preflight", "solana", "m"],
          ["runners", "top", "--json"],
          ["flow", "top"],
          ["intel", "prices", "--json"],
          ["scan", "m"],
          ["swap", "SOL", "USDC", "--amount", "1", "--json"],
          ["launch", "--name", "Token"],
          ["lp", "add", "pool", "--json"],
          ["perps", "open", "BTC", "long", "0.01"],
          ["perps", "spot", "buy", "HYPE/USDC", "1", "--json"],
          ["quant", "ask", "hi"],
          ["token", "clusters", "m", "--json"],
          ["help", "intel"],
          ["signals", "--help"],
        ]
        const answers = await Promise.all(forms.map(spawn))
        const problems = answers.flatMap((answer, i) => {
          const args = forms[i] as string[]
          const text = args.includes("--json") ? JSON.parse(answer.stdout).message : answer.stderr
          const named = /has been removed\. Instead, (use|call) /.test(text)
          return answer.code === 1 && named ? [] : [{ args, ...answer }]
        })
        expect(problems).toEqual([])
        expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe("")
        expect(requests).toBe(0)
        expect(readdirSync(home)).toEqual([])
        expect((await spawn(["--version"])).code).toBe(0)
        expect(readFileSync(log, "utf8")).toContain("which ")
      } finally {
        api.stop(true)
      }
    },
    TEST_TIMEOUT_MS,
  )
})

// BE-299, T5: T1 and T2 of stdout-drain.compiled.test.ts, through the npm shape. An agent running
// `npx @candledottv/cli` gets this bundle under node, where the unfixed exit cut piped output at
// 65,536 bytes and, once the write outlived the command, an early reader surfaced an unhandled EPIPE.
// Spawned asynchronously (the fake API is served from this process), and through a pipe(2) that
// bash makes, never the spawner's own socket. `node` is resolved here, before `pipeEnv` replaces
// PATH with one that does not hold it, and invoked by that absolute path.
describe("the built bin entry, through a real pipe", () => {
  const ROWS = 1_200
  let api: { url: string; stop(): void }
  let node: string

  beforeAll(() => {
    const found = Bun.which("node")
    if (!found) throw new Error("the pipe test needs node on PATH, and Bun.which could not find it")
    node = found
    api = fakeWalletsApi(ROWS)
  })

  afterAll(() => api?.stop())

  function candle(args: string): string {
    return `${shellQuote(node)} ${shellQuote(bundle)} --api-url ${shellQuote(api.url)} --no-verify-account ${args}`
  }

  test("wallets --json arrives whole to a slow reader", async () => {
    const res = await runPipeline(`${candle("wallets --json")} | (sleep 0.5; cat)`, pipeEnv(tempDir))
    expect(res.err).toBe("")
    expect(res.status).toBe(0)
    expect(res.out.length).toBeGreaterThan(4 * 65_536)
    expect(res.out.at(-1)).toBe(0x0a)
    const doc = JSON.parse(res.out.toString("utf8"))
    expect(doc.walletCount).toBe(ROWS)
    expect(doc.linked.page.length).toBe(ROWS)
    expect(doc.truncated).toBe(false)
  }, 60_000)

  test("a reader that closes early (| head) ends the output quietly with status 0", async () => {
    const res = await runPipeline(
      `${candle("wallets --json")} 2>&1 | head -c 10; exit "\${PIPESTATUS[0]}"`,
      pipeEnv(tempDir),
    )
    expect(res.err).toBe("")
    expect(res.out.toString("utf8")).toBe('{"embedded')
    expect(res.status).toBe(0)
  }, 60_000)
})
