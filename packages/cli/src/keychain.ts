/**
 * keychain: OS-keychain-backed `SecretStore`s (macOS Keychain via `security`, the Secret Service
 * via `secret-tool` on Linux), plus `resolveSecretStore`, which picks the best available backend
 * for the current machine and falls back to `EncryptedFileSecretStore` (secret-store.ts) when
 * neither is usable.
 *
 * Both stores write secrets exclusively via a spawned process's STDIN, never argv, so a credential
 * never shows up in a `ps` listing. macOS's `security` only accepts secrets as a `-w` command-line
 * flag in its normal invocation, so writes instead go through `security -i` (its command-on-stdin
 * mode): the whole `add-generic-password ... -w "<secret>"` command line is written to stdin as
 * text and `security` executes it as if typed interactively. `secret-tool store` reads the secret
 * from stdin natively, no such trick needed.
 */

import { spawn, spawnSync } from "node:child_process"
import { EncryptedFileSecretStore, SECRET_REFS, type SecretStore } from "./secret-store"

/** The keychain service Candle's own credentials live under (the device token and API key). */
export const CREDENTIAL_SERVICE = "tv.candle.cli"
/**
 * Ember Phase 3 PR F (BE-226, R6): the SEPARATE service the user's own third-party API keys live
 * under (`candle secrets`). Not "beside the Candle credentials": a keychain grant, a `security`-
 * style helper, or a prompt the user approves for one service does not thereby reach the other.
 */
export const SECRETS_SERVICE = "tv.candle.cli.secrets"
const SERVICE = CREDENTIAL_SERVICE

// `KeychainSecretStore.set` interpolates the secret into a quoted `-w "<value>"` token on a command
// line handed to `security -i`'s own tokenizer (no shell involved, but `security` parses its own
// command lines). A `"` in the value would close that token early and inject further arguments; a
// `\` would escape the closing quote; a newline would start a whole new `security` command, since
// `-i` mode treats each line of stdin as one command -- including, for instance,
// `delete-generic-password` against an arbitrary account. Candle-issued device tokens and API keys
// are base64url and never contain any of these, so this should never trigger in practice; it exists
// to make that assumption true by construction rather than merely documented.
const UNSAFE_FOR_SECURITY_COMMAND_LINE = /["\\\n\r]/

/**
 * The same rule applied to the ACCOUNT half of the command line, `-a "<ref>"`.
 *
 * The guard above shipped on the value only, which left the ref as an injection path on both the
 * write and the delete line: a ref carrying a quote plus a newline ends the intended command and
 * starts a second one of the caller's choosing. Refs here are internal constants (`device_token`,
 * `api_key`) or server-issued wallet ids rather than typed input, so this should never fire; it
 * exists so the assumption is enforced rather than trusted. `packages/sdk/src/keychain-secret-store.ts`
 * carries the identical check for the same command line.
 */
function assertSafeRef(ref: string): void {
  if (UNSAFE_FOR_SECURITY_COMMAND_LINE.test(ref)) {
    throw new Error(
      "Refusing to use this keychain reference: it contains a quote, backslash, or newline, which " +
        "could break out of the quoted argument on security's command-on-stdin line",
    )
  }
}

interface RunResult {
  status: number
  stdout: string
  stderr: string
}

/**
 * Kills a spawned keychain tool if it hangs, rather than hanging the whole CLI forever. This repo
 * has a history of unbounded external calls wedging user-facing flows (see the RPC-hang and
 * stalled-mutation fixes elsewhere in the monorepo); a keychain/secret-tool call is exactly that
 * kind of external call.
 */
const RUN_TIMEOUT_MS = 10_000

/** Spawns `bin args`, optionally writing `stdin` to the child before closing its input, and
 * collects stdout/stderr/exit status. Never touches argv with `stdin`'s contents. */
function run(bin: string, args: string[], stdin?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // `env` is passed explicitly (rather than omitted, which would also default to inheriting
    // `process.env`) so a `PATH` mutated after this module was first loaded -- as every test here
    // does, prepending a stub directory -- is honored. Confirmed empirically: Bun's `spawn`/
    // `spawnSync` snapshot `process.env` at some point rather than re-reading it per call when the
    // `env` option is left out.
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env })
    let stdout = ""
    let stderr = ""
    let settled = false

    const timeout = setTimeout(() => {
      if (settled) return
      child.kill("SIGKILL")
    }, RUN_TIMEOUT_MS)

    // A child that exits (or is killed, e.g. by the timeout above) before draining stdin raises
    // EPIPE on the write end. Without a listener here, an unhandled "error" event on the stdin
    // stream crashes the whole CLI process instead of surfacing as the child's normal nonzero exit
    // via the "close" event below.
    child.stdin.on("error", () => {})

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8")
    })
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8")
    })
    child.on("error", (err) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(err)
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve({ status: code ?? -1, stdout, stderr })
    })
    if (stdin !== undefined) child.stdin.write(stdin)
    child.stdin.end()
  })
}

function binaryResolvable(bin: string): boolean {
  // See the comment in `run()`: `env` must be passed explicitly for a test-mutated `PATH` to be seen.
  // `status` is `null` (not `0`) in the rarer case where `which` itself cannot be found on `PATH`
  // (e.g. a minimal container image), as distinct from `which` resolving fine and reporting `bin`
  // as not found (a nonzero, non-null status). Both degrade safely here: `status === 0` is false
  // either way, so this correctly falls through to the encrypted-file store rather than throwing.
  return spawnSync("which", [bin], { env: process.env }).status === 0
}

/**
 * A `SecretStore` backed by the macOS Keychain via the `security` CLI. `binary` defaults to
 * `"security"`, resolved through `PATH`; the override exists for callers that want to pin an exact
 * path, but tests exercise the real `PATH`-resolution code path by prepending a stub directory to
 * `PATH` instead of using it.
 */
export class SecretStoreLockedError extends Error {
  constructor() {
    super(
      "The macOS login Keychain is locked in this session. Run: security unlock-keychain ~/Library/Keychains/login.keychain-db",
    )
    this.name = "SecretStoreLockedError"
  }
}

export class SecretStoreReadError extends Error {
  constructor(
    status: number,
    stderr: string,
    ref: string,
    source: { store: string; tool: string } = { store: "macOS Keychain", tool: "security" },
  ) {
    const firstLine = stderr.split(/\r?\n/, 1)[0] ?? ""
    // Tool diagnostics may include the requested account. Never include that ref.
    const safeLine = firstLine.split(ref).join("[redacted]")
    super(`Cannot read the ${source.store} (${source.tool} exited ${status})${safeLine ? `: ${safeLine}` : ""}`)
    this.name = "SecretStoreReadError"
  }
}

export class KeychainSecretStore implements SecretStore {
  constructor(
    private readonly binary: string = "security",
    private readonly service: string = SERVICE,
  ) {}

  async get(ref: string): Promise<string | null> {
    const result = await run(this.binary, ["find-generic-password", "-s", this.service, "-a", ref, "-w"])
    if (result.status === 44) return null
    if (result.status === 128 || /interaction is not allowed/i.test(result.stderr)) throw new SecretStoreLockedError()
    if (result.status !== 0) throw new SecretStoreReadError(result.status, result.stderr, ref)
    return result.stdout.replace(/\n$/, "")
  }

  async set(ref: string, value: string): Promise<void> {
    assertSafeRef(ref)
    if (UNSAFE_FOR_SECURITY_COMMAND_LINE.test(value)) {
      throw new Error(
        "Refusing to store this secret in the macOS Keychain: it contains a quote, backslash, or " +
          "newline, which could break out of the quoted argument on security's command-on-stdin line",
      )
    }
    // The secret is base64url (SDK-issued device tokens and API keys never contain spaces or
    // quotes), so embedding it in a quoted `-w` argument is safe -- the guard above makes that
    // invariant true by construction rather than merely documented.
    const command = `add-generic-password -U -s "${this.service}" -a "${ref}" -w "${value}"\n`
    const result = await run(this.binary, ["-i"], command)
    if (result.status !== 0) {
      throw new Error(`Failed to store credential in the macOS Keychain (security exited ${result.status})`)
    }
  }

  async delete(ref: string): Promise<void> {
    // Throws rather than degrading to best-effort: an unsafe ref injects a second command here
    // exactly as it would on the write path, which is not something to swallow.
    assertSafeRef(ref)
    const command = `delete-generic-password -s "${this.service}" -a "${ref}"\n`
    // Best-effort: deleting an entry that was never stored is a no-op, matching SecretStore's
    // contract, so a nonzero exit here (e.g. "could not be found") is not treated as failure.
    await run(this.binary, ["-i"], command)
  }
}

/**
 * How the Linux store reaches `secret-tool`, and how it waits between attempts. Real by default;
 * keychain.dst.test.ts replaces all four to run many CLI processes against one simulated Secret
 * Service on a seeded clock.
 */
export interface SecretToolIo {
  run(bin: string, args: string[], stdin?: string): Promise<RunResult>
  sleep(ms: number): Promise<void>
  random(): number
  resolvable(bin: string): boolean
}

const REAL_IO: SecretToolIo = {
  run,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
  resolvable: binaryResolvable,
}

/**
 * One `secret-tool` answer, read by libsecret's own exit protocol: 0 is an answer, and 1 with
 * nothing on stderr is "no such item" (lookup) or "nothing to clear" (clear). A message on stderr,
 * another code or a kill means the Secret Service did not answer. That is `gone` when there is no
 * Secret Service on this machine at all (no session bus, nothing that provides the name), and
 * `failed` otherwise: a busy or restarting daemon, a D-Bus timeout, which can pass.
 */
export type SecretToolAnswer =
  | { kind: "value"; value: string }
  | { kind: "absent" }
  | { kind: "gone"; status: number; stderr: string }
  | { kind: "failed"; status: number; stderr: string }

const NO_SECRET_SERVICE = /could not connect|cannot autolaunch|not provided by any \.service files|ServiceUnknown/i

function answerOf(result: RunResult, absentAllowed: boolean): SecretToolAnswer {
  if (result.status === 0) return { kind: "value", value: result.stdout.replace(/\n$/, "") }
  if (absentAllowed && result.status === 1 && result.stderr.trim() === "") return { kind: "absent" }
  const failure = { status: result.status, stderr: result.stderr }
  return NO_SECRET_SERVICE.test(result.stderr) ? { kind: "gone", ...failure } : { kind: "failed", ...failure }
}

/**
 * Attempts per `secret-tool` call, and the first pause between them (doubled each time, with
 * jitter). A Secret Service that answers again within about a second is read, never taken for
 * "no keychain" or "no key stored".
 */
export const SECRET_TOOL_ATTEMPTS = 5
const SECRET_TOOL_FIRST_PAUSE_MS = 50

const SECRET_SERVICE_TOOL = { store: "Secret Service", tool: "secret-tool" } as const

/**
 * A `SecretStore` backed by the Linux Secret Service via the `secret-tool` CLI (libsecret).
 * `binary` defaults to `"secret-tool"`, resolved through `PATH`; see `KeychainSecretStore` for why
 * tests prefer the `PATH` seam over this override.
 *
 * Any number of CLI processes share one Secret Service, so a call that gets no answer is retried
 * before it means anything, and a read that still gets none throws rather than reading as "no
 * key stored".
 */
export class SecretToolSecretStore implements SecretStore {
  constructor(
    private readonly binary: string = "secret-tool",
    private readonly service: string = SERVICE,
    private readonly io: SecretToolIo = REAL_IO,
  ) {}

  async lookup(ref: string): Promise<SecretToolAnswer> {
    return this.call(["lookup", "service", this.service, "account", ref], undefined, true)
  }

  async get(ref: string): Promise<string | null> {
    const answer = await this.lookup(ref)
    if (answer.kind === "absent") return null
    if (answer.kind === "value") return answer.value.length > 0 ? answer.value : null
    throw new SecretStoreReadError(answer.status, answer.stderr, ref, SECRET_SERVICE_TOOL)
  }

  async set(ref: string, value: string): Promise<void> {
    const answer = await this.call(
      ["store", "--label=Candle CLI", "service", this.service, "account", ref],
      value,
      false,
    )
    if (answer.kind === "gone" || answer.kind === "failed") {
      throw new Error(`Failed to store credential via secret-tool (exited ${answer.status})`)
    }
  }

  async delete(ref: string): Promise<void> {
    // Best-effort, same rationale as KeychainSecretStore.delete.
    await this.call(["clear", "service", this.service, "account", ref], undefined, true)
  }

  private async call(args: string[], stdin: string | undefined, absentAllowed: boolean): Promise<SecretToolAnswer> {
    let answer: SecretToolAnswer = { kind: "failed", status: -1, stderr: "" }
    for (let attempt = 0; attempt < SECRET_TOOL_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await this.io.sleep(SECRET_TOOL_FIRST_PAUSE_MS * 2 ** (attempt - 1) * (0.5 + this.io.random()))
      }
      try {
        answer = answerOf(await this.io.run(this.binary, args, stdin), absentAllowed)
      } catch (error) {
        answer = { kind: "gone", status: -1, stderr: error instanceof Error ? error.message : String(error) }
      }
      if (answer.kind !== "failed") return answer
    }
    return answer
  }
}

/** Each probe's own account. A probe never reads, writes or clears another process's entry. */
export const PROBE_ACCOUNT_PREFIX = "tv.candle.cli.probe."

/**
 * Whether `secret-tool` works here. `secret-tool` can be installed but still fail (no Secret
 * Service running, common on headless boxes), so binary presence is not enough.
 *
 * A credential already stored is read first: reading it back is the proof, and nothing is written.
 * Only a machine with no stored credential writes a probe, under an account no other process
 * uses, reads it back and clears it.
 */
async function secretToolWorks(store: SecretToolSecretStore): Promise<boolean> {
  for (const ref of [SECRET_REFS.apiKey, SECRET_REFS.deviceToken]) {
    const answer = await store.lookup(ref)
    if (answer.kind === "value" && answer.value.length > 0) return true
    if (answer.kind === "gone" || answer.kind === "failed") return false
  }
  const account = `${PROBE_ACCOUNT_PREFIX}${crypto.randomUUID()}`
  const probeValue = crypto.randomUUID()
  try {
    await store.set(account, probeValue)
    return (await store.get(account)) === probeValue
  } catch {
    return false
  } finally {
    await store.delete(account).catch(() => {})
  }
}

export type SecretBackend = "keychain" | "secret-tool" | "encrypted-file"

/**
 * Picks the best available backend for this machine: the OS keychain if usable, otherwise the
 * encrypted file store. `platform` defaults to `process.platform` but is injectable so tests can
 * exercise every branch (darwin / linux / anything else) on a single host.
 */
export async function resolveSecretBackend(
  platform: NodeJS.Platform = process.platform,
  io: SecretToolIo = REAL_IO,
): Promise<SecretBackend> {
  if (platform === "darwin" && io.resolvable("security")) return "keychain"
  if (
    platform === "linux" &&
    io.resolvable("secret-tool") &&
    (await secretToolWorks(new SecretToolSecretStore("secret-tool", CREDENTIAL_SERVICE, io)))
  ) {
    return "secret-tool"
  }
  return "encrypted-file"
}

/**
 * The store for one namespace (R6) on a backend already resolved: Candle's credentials by default,
 * or the user's own secrets under `SECRETS_SERVICE` and, on the encrypted-file fallback, a
 * separate `secrets.enc` file.
 */
export function secretStoreFor(
  backend: SecretBackend,
  namespace: { service: string; filePath?: string } = { service: CREDENTIAL_SERVICE },
  io: SecretToolIo = REAL_IO,
): SecretStore {
  if (backend === "keychain") return new KeychainSecretStore("security", namespace.service)
  if (backend === "secret-tool") return new SecretToolSecretStore("secret-tool", namespace.service, io)
  return new EncryptedFileSecretStore(namespace.filePath ? { path: namespace.filePath } : {})
}

/**
 * The backend and one namespace's store on it. Falling back to `encrypted-file` is silent here by
 * design: printing a notice about it is a UX concern for the command that calls this, not this
 * resolution logic, and keeping this function silent keeps it safe to call from tests without
 * stray console output.
 */
export async function resolveSecretStore(
  platform: NodeJS.Platform = process.platform,
  namespace: { service: string; filePath?: string } = { service: CREDENTIAL_SERVICE },
  io: SecretToolIo = REAL_IO,
): Promise<{ store: SecretStore; backend: SecretBackend }> {
  const backend = await resolveSecretBackend(platform, io)
  return { store: secretStoreFor(backend, namespace, io), backend }
}
