/**
 * The keychain DST's claim on real processes: 20 `candle data list` processes started at once, on
 * Linux's `secret-tool` path, all read the stored key and succeed.
 *
 * `secret-tool` here is a script with libsecret's exit protocol over one file per item, a random
 * latency on every call, and random transient failures (a message on stderr, exit 1), at most
 * `SECRET_TOOL_ATTEMPTS - 1` in a row per CLI process, so every failure is one the Secret Service
 * recovers from. hacc is a local HTTPS server that answers only the stored key. Nothing here
 * touches the machine's own keychain, config or network.
 */

import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { CREDENTIAL_SERVICE, PROBE_ACCOUNT_PREFIX, SECRET_TOOL_ATTEMPTS } from "./keychain"
import { tempDirs } from "./temp-dirs.test-support"

const PROCESSES = 20
const STORED_KEY = "cndl_live_parallel_fixture"
const tempDir = tempDirs()
const entry = resolve(import.meta.dir, "index.ts")

const FAKE_SECRET_TOOL = `#!/bin/bash
set -u
items="$FAKE_KEYRING/items"
faults="$FAKE_KEYRING/faults.$PPID"
sleep "0.0$((RANDOM % 6))$((RANDOM % 10))"
in_a_row=$(cat "$faults" 2>/dev/null || echo 0)
if [ "$in_a_row" -lt "$FAULTS_IN_A_ROW" ] && [ $((RANDOM % 100)) -lt 40 ]; then
  echo $((in_a_row + 1)) > "$faults"
  echo "secret-tool: Timeout was reached" >&2
  exit 1
fi
echo 0 > "$faults"
cmd="$1"; shift
[ "$cmd" = store ] && shift
service=""; account=""
while [ $# -ge 2 ]; do
  case "$1" in service) service="$2" ;; account) account="$2" ;; esac
  shift 2
done
item="$items/$service/$account"
case "$cmd" in
  lookup) [ -f "$item" ] && { cat "$item"; exit 0; }; exit 1 ;;
  store) mkdir -p "$items/$service"; tmp="$item.$$"; cat > "$tmp"; mv "$tmp" "$item"; exit 0 ;;
  clear) [ -f "$item" ] && { rm -f "$item"; exit 0; }; exit 1 ;;
esac
exit 1
`

let server: ReturnType<typeof Bun.serve> | undefined
let caFile = ""
let authorized = 0

beforeAll(() => {
  const tls = tempDir("candle-parallel-tls-")
  caFile = join(tls, "cert.pem")
  const made = spawnSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-keyout",
    join(tls, "key.pem"),
    "-out",
    caFile,
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
  ])
  if (made.status !== 0) throw new Error(`openssl failed: ${made.stderr}`)
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls: { cert: readFileSync(caFile, "utf8"), key: readFileSync(join(tls, "key.pem"), "utf8") },
    fetch(req) {
      if (req.headers.get("authorization") !== `Bearer ${STORED_KEY}`)
        return Response.json({ error: "no" }, { status: 401 })
      authorized++
      return Response.json({
        plan: "max",
        window_days: 90,
        today: "2026-12-08",
        oldest_day: "2026-09-09",
        newest_settled_day: "2026-12-06",
        issues_per_file_per_day: 3,
        export_pages_spent: 0,
        datasets: [],
      })
    },
  })
})

afterAll(() => {
  server?.stop(true)
})

test(`${PROCESSES} parallel data list calls on a flaky, slow secret-tool all read the stored key`, async () => {
  const bin = tempDir("candle-parallel-bin-")
  writeFileSync(join(bin, "secret-tool"), FAKE_SECRET_TOOL)
  chmodSync(join(bin, "secret-tool"), 0o755)
  const keyring = tempDir("candle-parallel-keyring-")
  mkdirSync(join(keyring, "items", CREDENTIAL_SERVICE), { recursive: true })
  writeFileSync(join(keyring, "items", CREDENTIAL_SERVICE, "api_key"), STORED_KEY)
  const home = tempDir("candle-parallel-home-")
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    CANDLE_CONFIG_DIR: home,
    CANDLE_HACC_URL: `https://127.0.0.1:${server?.port}`,
    CANDLE_NO_UPDATE_NOTIFIER: "1",
    NODE_EXTRA_CA_CERTS: caFile,
    FAKE_KEYRING: keyring,
    FAULTS_IN_A_ROW: String(SECRET_TOOL_ATTEMPTS - 1),
  }
  const runs = await Promise.all(
    Array.from({ length: PROCESSES }, async () => {
      const child = Bun.spawn([process.execPath, entry, "data", "list", "--json"], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      return { code, plan: code === 0 ? JSON.parse(stdout).plan : stderr.trim() }
    }),
  )
  expect(runs).toEqual(Array.from({ length: PROCESSES }, () => ({ code: 0, plan: "max" })))
  expect(authorized).toBe(PROCESSES)
  expect(readdirSync(join(keyring, "items", CREDENTIAL_SERVICE))).toEqual(["api_key"])
  expect(readdirSync(join(keyring, "items")).some((s) => s.startsWith(PROBE_ACCOUNT_PREFIX))).toBe(false)
}, 90_000)
