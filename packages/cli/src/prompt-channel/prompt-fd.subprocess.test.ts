/**
 * The prompt channel in a real process, as a parent opens it: a socket pair, one end inherited as
 * descriptor 3, `--prompt-fd 3` on the command line. Answers and a cancel cross a real descriptor,
 * the process's own stdout and stderr stay empty, the process exits once the command ends, a
 * process the CLI starts never holds the channel, and a descriptor that is not a socket or a pipe
 * is refused before anything runs.
 */
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { type ChildProcess, spawn } from "node:child_process"
import { chmodSync, closeSync, openSync, symlinkSync, writeFileSync } from "node:fs"
import type { Socket } from "node:net"
import { join } from "node:path"
import { tempDirs } from "../temp-dirs.test-support"
import { CLI_VERSION } from "../version"
import type { PromptChannelEvent, PromptChannelReply, PromptChannelStep } from "./contract"

setDefaultTimeout(60_000)

const ENTRY = join(import.meta.dir, "..", "index.ts")
const tempDir = tempDirs()

/** A config dir and home of their own, and a PATH with no keychain tool on it. */
function isolatedEnv(extraPath?: string): Record<string, string> {
  const home = tempDir("candle-prompt-fd-home-")
  const tools = tempDir("candle-prompt-fd-path-")
  const sh = Bun.which("sh")
  if (!sh) throw new Error("this test needs sh on PATH")
  symlinkSync(sh, join(tools, "sh"))
  return {
    CANDLE_CONFIG_DIR: home,
    HOME: home,
    CANDLE_KEYRING_PASSPHRASE: "candle-prompt-fd-test-passphrase",
    PATH: extraPath ? `${extraPath}:${tools}` : tools,
  }
}

interface Finished {
  code: number | null
  stdout: string
  stderr: string
  frames: PromptChannelEvent[]
}

/** Runs `candle --prompt-fd 3 ...argv` as a view would, answering each step with `reply`. */
function runAsView(
  argv: string[],
  env: Record<string, string>,
  reply: (step: PromptChannelStep) => PromptChannelReply | undefined,
): Promise<Finished> {
  const child: ChildProcess = spawn(process.execPath, [ENTRY, "--prompt-fd", "3", ...argv], {
    env,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  })
  const channel = child.stdio[3] as Socket
  const frames: PromptChannelEvent[] = []
  let stdout = ""
  let stderr = ""
  let pending = ""
  child.stdout?.on("data", (chunk) => {
    stdout += chunk
  })
  child.stderr?.on("data", (chunk) => {
    stderr += chunk
  })
  channel.on("data", (chunk) => {
    pending += chunk.toString("utf8")
    for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
      const frame = JSON.parse(pending.slice(0, newline)) as PromptChannelEvent
      pending = pending.slice(newline + 1)
      frames.push(frame)
      if (frame.type !== "step") continue
      const answer = reply(frame)
      if (answer !== undefined) channel.write(`${JSON.stringify(answer)}\n`)
    }
  })
  channel.on("error", () => {})
  return new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr, frames }))
  })
}

describe("the prompt channel over a real inherited descriptor", () => {
  test("answers and a cancel cross the descriptor; the command ends as Ctrl-C ends it, and the process exits", async () => {
    const env = isolatedEnv()
    const asked: string[] = []
    const run = await runAsView(["vault", "init", "--keystore", join(env.HOME as string, "vault.enc")], env, (step) => {
      if (step.kind === "show" || step.kind === "clear" || step.kind === "factor") return undefined
      asked.push(step.text)
      return asked.length === 1
        ? { v: 1, type: "answer", id: step.id, text: "maybe" }
        : { v: 1, type: "cancel", id: step.id }
    })
    expect(run.frames[0]).toEqual({ v: 1, type: "hello", protocol: 1, cli: CLI_VERSION })
    expect(asked).toHaveLength(2)
    expect(asked[0]).toBe(asked[1])
    expect(asked[0]).toStartWith("Passphrase for this vault.")
    const end = run.frames.at(-1)
    expect(end).toEqual({ v: 1, type: "end", exitCode: 1 })
    expect(run.code).toBe(1)
    expect(run.stdout).toBe("")
    expect(run.stderr).toBe("")
    const shown = run.frames
      .filter((frame) => frame.type === "step" && frame.kind === "show")
      .map((frame) => (frame as { text: string }).text)
      .join("")
    expect(shown).toContain("Interrupted (Ctrl-C)")
  })

  test("a process the CLI starts never holds the channel", async () => {
    const plugins = tempDir("candle-prompt-fd-plugins-")
    const plugin = join(plugins, "candle-fdcheck")
    writeFileSync(plugin, '#!/bin/sh\nif (: >&3) 2>/dev/null; then echo "fd3 open"; else echo "fd3 closed"; fi\n')
    chmodSync(plugin, 0o755)
    const control = spawn(plugin, [], { stdio: ["ignore", "pipe", "ignore", "pipe"] })
    let controlOut = ""
    control.stdout?.on("data", (chunk) => {
      controlOut += chunk
    })
    await new Promise((resolve) => control.on("close", resolve))
    expect(controlOut).toBe("fd3 open\n")
    const run = await runAsView(["fdcheck"], isolatedEnv(plugins), () => undefined)
    expect(run.stdout).toBe("fd3 closed\n")
    expect(run.code).toBe(0)
    expect(run.frames.at(-1)).toEqual({ v: 1, type: "end", exitCode: 0 })
  })

  test("a descriptor that is a file, or not open, is refused before anything runs", async () => {
    const answers = join(tempDir("candle-prompt-fd-file-"), "answers")
    writeFileSync(answers, `${JSON.stringify({ v: 1, type: "answer", id: 1, text: "confirm" })}\n`)
    const fd = openSync(answers, "r")
    try {
      for (const stdio of [
        ["ignore", "pipe", "pipe", fd],
        ["ignore", "pipe", "pipe"],
      ] as const) {
        const child = spawn(process.execPath, [ENTRY, "--prompt-fd", "3", "vault", "init"], {
          env: isolatedEnv(),
          stdio: [...stdio],
        })
        let stdout = ""
        let stderr = ""
        child.stdout?.on("data", (chunk) => {
          stdout += chunk
        })
        child.stderr?.on("data", (chunk) => {
          stderr += chunk
        })
        const code = await new Promise((resolve) => child.on("close", resolve))
        expect(code).toBe(2)
        expect(stdout).toBe("")
        expect(stderr).toMatch(/^--prompt-fd 3 is not (a socket or a pipe|open in this process)/)
      }
    } finally {
      closeSync(fd)
    }
  })
})
