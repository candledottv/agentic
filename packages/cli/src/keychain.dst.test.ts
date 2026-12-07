/**
 * Many CLI processes against one Secret Service, on a seeded clock.
 *
 * Each simulated process resolves the backend and reads the stored key exactly as `buildRealDeps`
 * and a command do, through the real `resolveSecretStore` and `SecretToolSecretStore`. Only
 * `secret-tool` itself is simulated: one shared keyring, libsecret's exit protocol (0 an answer, 1
 * with empty stderr "no such item", 1 with a message a failure), a seeded latency per call, and
 * seeded transient failures. A transient failure here is one the Secret Service recovers from
 * within the retry budget: no process sees more than `SECRET_TOOL_ATTEMPTS - 1` failures in a row.
 * Every seed's interleaving is fixed by the seed alone, so a failing seed replays exactly.
 *
 * The 12-04 bug this holds: every process wrote, read back and cleared one shared probe account,
 * so parallel processes read each other's probe (or nothing), concluded "no keychain", and fell to
 * the passphrase store; 29 of 32 parallel `candle lab status` calls failed.
 */

import { describe, expect, test } from "bun:test"
import {
  CREDENTIAL_SERVICE,
  PROBE_ACCOUNT_PREFIX,
  resolveSecretStore,
  SECRET_TOOL_ATTEMPTS,
  SecretStoreReadError,
  type SecretToolIo,
  SecretToolSecretStore,
} from "./keychain"
import { SECRET_REFS } from "./secret-store"

const STORED_KEY = "cndl_live_dst_fixture"
const PROCESSES = 20
const SEEDS = 200

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Fault = "none" | "transient" | "no-service" | "stuck"

interface Sim {
  io(pid: number): SecretToolIo
  runAll<T>(bodies: Array<() => Promise<T>>): Promise<T[]>
  keyring: Map<string, string>
  writes: Array<{ pid: number; op: "store" | "clear"; account: string }>
  calls: Map<number, number>
}

function simulate(seed: number, fault: Fault, seedKeyring: Record<string, string>): Sim {
  const rand = mulberry32(seed)
  const keyring = new Map(Object.entries(seedKeyring))
  const writes: Sim["writes"] = []
  const calls = new Map<number, number>()
  const failuresInARow = new Map<number, number>()
  const queue: Array<{ at: number; seq: number; fire: () => void }> = []
  let now = 0
  let seq = 0
  const at = (delay: number, fire: () => void) => queue.push({ at: now + delay, seq: seq++, fire })

  const failureFor = (pid: number): string | undefined => {
    if (fault === "no-service") return "secret-tool: Could not connect: No such file or directory"
    if (fault === "stuck") return "secret-tool: Timeout was reached"
    if (fault !== "transient") return undefined
    const inARow = failuresInARow.get(pid) ?? 0
    if (inARow < SECRET_TOOL_ATTEMPTS - 1 && rand() < 0.35) {
      failuresInARow.set(pid, inARow + 1)
      return rand() < 0.5 ? "secret-tool: Timeout was reached" : "secret-tool: Message recipient disconnected"
    }
    failuresInARow.set(pid, 0)
    return undefined
  }

  const apply = (pid: number, args: string[], stdin: string | undefined) => {
    const [op] = args
    const attrs = new Map<string, string>()
    const pairs = args.slice(op === "store" ? 2 : 1)
    for (let i = 0; i + 1 < pairs.length; i += 2) attrs.set(pairs[i] as string, pairs[i + 1] as string)
    const account = attrs.get("account") ?? ""
    const key = `${attrs.get("service")}|${account}`
    if (op === "lookup") {
      const value = keyring.get(key)
      return value === undefined ? { status: 1, stdout: "", stderr: "" } : { status: 0, stdout: value, stderr: "" }
    }
    if (op === "store") {
      writes.push({ pid, op, account })
      keyring.set(key, stdin ?? "")
      return { status: 0, stdout: "", stderr: "" }
    }
    writes.push({ pid, op: "clear", account })
    const had = keyring.delete(key)
    return { status: had ? 0 : 1, stdout: "", stderr: "" }
  }

  const io = (pid: number): SecretToolIo => ({
    resolvable: (bin) => bin === "secret-tool",
    random: rand,
    sleep: (ms) => new Promise((resolve) => at(ms, resolve)),
    run: (_bin, args, stdin) =>
      new Promise((resolve) => {
        calls.set(pid, (calls.get(pid) ?? 0) + 1)
        const latency = 1 + rand() * 40
        at(latency * rand(), () => {
          const failure = failureFor(pid)
          const result = failure ? { status: 1, stdout: "", stderr: `${failure}\n` } : apply(pid, args, stdin)
          at(latency, () => resolve(result))
        })
      }),
  })

  const runAll = async <T>(bodies: Array<() => Promise<T>>): Promise<T[]> => {
    let settled = 0
    const results = bodies.map((body) =>
      body().finally(() => {
        settled++
      }),
    )
    while (settled < bodies.length) {
      await new Promise((resolve) => setImmediate(resolve))
      queue.sort((a, b) => a.at - b.at || a.seq - b.seq)
      const next = queue.shift()
      if (!next) continue
      now = next.at
      next.fire()
    }
    return Promise.all(results)
  }

  return { io, runAll, keyring, writes, calls }
}

const storedKeyring = { [`${CREDENTIAL_SERVICE}|${SECRET_REFS.apiKey}`]: STORED_KEY }

async function parallelReads(sim: Sim) {
  return sim.runAll(
    Array.from({ length: PROCESSES }, (_, pid) => async () => {
      const { store, backend } = await resolveSecretStore("linux", { service: CREDENTIAL_SERVICE }, sim.io(pid))
      return { backend, key: backend === "secret-tool" ? await store.get(SECRET_REFS.apiKey) : undefined }
    }),
  )
}

describe("keychain DST: parallel CLI processes on one Secret Service", () => {
  test(`a stored key: ${PROCESSES} processes x ${SEEDS} seeds with transient failures all read it, and nothing is written`, async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const sim = simulate(seed, "transient", storedKeyring)
      const results = await parallelReads(sim)
      expect({ seed, results }).toEqual({
        seed,
        results: Array.from({ length: PROCESSES }, () => ({ backend: "secret-tool", key: STORED_KEY })),
      })
      expect({ seed, writes: sim.writes }).toEqual({ seed, writes: [] })
      expect([...sim.keyring.entries()]).toEqual(Object.entries(storedKeyring))
    }
  })

  test(`no key yet: every process probes its own account, never another's, and leaves none behind`, async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const sim = simulate(seed, "transient", {})
      const results = await parallelReads(sim)
      expect({ seed, results }).toEqual({
        seed,
        results: Array.from({ length: PROCESSES }, () => ({ backend: "secret-tool", key: null })),
      })
      const owner = new Map<string, number>()
      for (const write of sim.writes) {
        expect(write.account.startsWith(PROBE_ACCOUNT_PREFIX)).toBe(true)
        if (write.op === "store" && !owner.has(write.account)) owner.set(write.account, write.pid)
        expect({ seed, account: write.account, by: owner.get(write.account) }).toEqual({
          seed,
          account: write.account,
          by: write.pid,
        })
      }
      expect(new Set(owner.values()).size).toBe(PROCESSES)
      expect({ seed, left: [...sim.keyring.keys()] }).toEqual({ seed, left: [] })
    }
  })

  test("no Secret Service at all: every process falls back to the file store on its first call", async () => {
    const sim = simulate(7, "no-service", storedKeyring)
    const results = await parallelReads(sim)
    expect(results.every((r) => r.backend === "encrypted-file")).toBe(true)
    expect([...sim.calls.values()].every((n) => n === 1)).toBe(true)
  })

  test("a Secret Service that never answers: the backend falls back after the retry budget, and a read throws, never null", async () => {
    const sim = simulate(11, "stuck", storedKeyring)
    const results = await parallelReads(sim)
    expect(results.every((r) => r.backend === "encrypted-file")).toBe(true)
    expect([...sim.calls.values()].every((n) => n === SECRET_TOOL_ATTEMPTS)).toBe(true)

    const read = simulate(12, "stuck", storedKeyring)
    const [error] = await read.runAll([
      () =>
        new SecretToolSecretStore("secret-tool", CREDENTIAL_SERVICE, read.io(0))
          .get(SECRET_REFS.apiKey)
          .catch((e) => e),
    ])
    expect(error).toBeInstanceOf(SecretStoreReadError)
    expect((error as Error).message).toBe(
      "Cannot read the Secret Service (secret-tool exited 1): secret-tool: Timeout was reached",
    )
  })
})
