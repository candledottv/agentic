/**
 * The prompt channel's own rules, in process: what each prompt becomes (typed steps), how strictly
 * an answer is read, that a secret answer's bytes are cleared, that a device wait is reported and
 * never answered, that the channel opens only from a descriptor number, and that without one
 * nothing changes.
 */
import { describe, expect, test } from "bun:test"
import { closeSync, openSync } from "node:fs"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { INIT_PASSPHRASE_PROMPT } from "../commands/vault-init"
import { RESTORE_PASSPHRASE_PROMPT } from "../commands/vault-restore"
import { run } from "../index"
import { PROMPT_INTERRUPTED } from "../secret-store"
import { tempDirs } from "../temp-dirs.test-support"
import { createCapture, createTestDeps } from "../test-support"
import { SAVED_IT_PROMPT } from "../vault/passphrase"
import { confirmPrompt } from "../vault/promote-support"
import {
  attachPromptChannel,
  type ChannelTransport,
  classifyPrompt,
  factorWaitedOn,
  PromptChannel,
  PromptChannelProtocolError,
  runOverPromptChannel,
} from "./channel"
import type { PromptChannelEvent, PromptChannelStep, SecretStep } from "./contract"
import { checkPromptFd, takePromptFd } from "./fd-transport"
import { fakeView } from "./view.test-support"

const tempDir = tempDirs()

const noNetwork = (async () => {
  throw new Error("no network")
}) as unknown as typeof fetch

/** A transport that answers with exactly the replies given, as raw lines, then reports the end. */
function scripted(replies: Array<string | Uint8Array>) {
  const frames: PromptChannelEvent[] = []
  const handed: Uint8Array[] = []
  const transport: ChannelTransport = {
    write: (line) => frames.push(JSON.parse(line)),
    read: async () => {
      const next = replies.shift()
      if (next === undefined) return null
      const bytes = typeof next === "string" ? new TextEncoder().encode(next) : next
      handed.push(bytes)
      return bytes
    },
    drain: async () => {},
    close: () => {},
  }
  return { transport, frames, handed }
}

describe("typed steps: each prompt says what it is, in the CLI's own words", () => {
  test("the CLI's prompts, by kind", () => {
    const table: Array<[string, Partial<PromptChannelStep>]> = [
      ["Type confirm to send 0.1 SOL to 9WzD: ", { kind: "confirm", word: "confirm" }],
      [confirmPrompt(1), { kind: "confirm", word: "confirm" }],
      ["Type understood to continue, or anything else to stop: ", { kind: "confirm", word: "understood" }],
      ["Show the recovery phrase now? Type yes to see it, anything else to skip: ", { kind: "confirm", word: "yes" }],
      ["Type accept to accept Quant's terms v3: ", { kind: "confirm", word: "accept" }],
      ["Type the key prefix cand_ab12 to widen it: ", { kind: "confirm", word: "cand_ab12" }],
      [
        "Rotate cand_ab12? The old secret stops working at once. Type the prefix to confirm: ",
        { kind: "confirm", word: "cand_ab12" },
      ],
      ["Proceed? [y/N] ", { kind: "confirm", word: "y" }],
      [SAVED_IT_PROMPT, { kind: "line", enter: true, choices: [] }],
      [
        "Press Enter when you have saved the 24 words offline; the screen will clear for the check: ",
        { kind: "line", enter: true },
      ],
      [INIT_PASSPHRASE_PROMPT, { kind: "line", enter: false }],
      [RESTORE_PASSPHRASE_PROMPT, { kind: "line", enter: false }],
      ["Type word 7: ", { kind: "line", enter: false, choices: [] }],
      ["Type the full fingerprint the trading machine printed, all three groups: ", { kind: "line" }],
      ["API host for this profile (for example https://api.alpha.candle.tv): ", { kind: "line" }],
      ["Where should the backup go? Path: ", { kind: "path" }],
      [
        "Unlock with:\n  1  desk key  (security key)  id k1\n  2  Passphrase\n> ",
        {
          kind: "line",
          choices: [
            { answer: "1", label: "desk key  (security key)  id k1" },
            { answer: "2", label: "Passphrase" },
          ],
        },
      ],
    ]
    for (const [text, expected] of table) {
      const step = classifyPrompt(text)
      expect(step).toMatchObject({ ...expected, text, secret: false })
    }
  })

  test("a hidden prompt is a secret step, whatever its words", async () => {
    const { transport, frames } = scripted([JSON.stringify({ v: 1, type: "answer", id: 1, text: "pw" })])
    const channel = new PromptChannel(transport)
    expect(await channel.ask(true, "Type confirm to send: ")).toBe("pw")
    expect(frames[1]).toEqual({
      v: 1,
      type: "step",
      id: 1,
      kind: "secret",
      text: "Type confirm to send: ",
      secret: true,
    })
  })

  test("only the secret kind can carry secret: true (compile time)", () => {
    const kind: Extract<PromptChannelStep, { secret: true }>["kind"] = "secret"
    // @ts-expect-error a line step's answer is never secret
    const line: Extract<PromptChannelStep, { secret: true }>["kind"] = "line"
    // @ts-expect-error a secret step is never marked otherwise
    const unmarked: SecretStep = { v: 1, type: "step", id: 1, kind: "secret", text: "", secret: false }
    expect([kind, line, unmarked.kind] as string[]).toEqual(["secret", "line", "secret"])
  })

  test("a screen clear is its own step, and output around it stays in order", () => {
    const { transport, frames } = scripted([])
    new PromptChannel(transport).show("stdout", "words\n\u001b[2J\u001b[Hgone\n")
    expect(frames.slice(1)).toEqual([
      { v: 1, type: "step", id: 1, kind: "show", stream: "stdout", text: "words\n", secret: false },
      { v: 1, type: "step", id: 2, kind: "clear", text: "", secret: false },
      { v: 1, type: "step", id: 3, kind: "show", stream: "stdout", text: "gone\n", secret: false },
    ])
  })
})

describe("answers: one line for the step asked, read strictly, cleared once read", () => {
  const ask = async (reply: string | Uint8Array | undefined) => {
    const { transport, handed } = scripted(reply === undefined ? [] : [reply])
    const channel = new PromptChannel(transport)
    return { answer: channel.ask(true, "Vault passphrase (input hidden): "), handed }
  }

  test("the answer's bytes are zeroed as soon as they are read", async () => {
    const { answer, handed } = await ask(JSON.stringify({ v: 1, type: "answer", id: 1, text: "correct horse" }))
    expect(await answer).toBe("correct horse")
    expect(handed).toHaveLength(1)
    expect([...(handed[0] as Uint8Array)].every((byte) => byte === 0)).toBe(true)
  })

  test("a cancel, or the channel closing, ends the prompt as Ctrl-C does", async () => {
    await expect((await ask(JSON.stringify({ v: 1, type: "cancel", id: 1 }))).answer).rejects.toThrow(
      PROMPT_INTERRUPTED,
    )
    await expect((await ask(undefined)).answer).rejects.toThrow(PROMPT_INTERRUPTED)
  })

  test("anything else is a protocol error and nothing more is asked", async () => {
    const wrong = [
      "not json",
      JSON.stringify({ v: 2, type: "answer", id: 1, text: "x" }),
      JSON.stringify({ v: 1, type: "answer", id: 2, text: "x" }),
      JSON.stringify({ v: 1, type: "answer", id: 1 }),
      JSON.stringify({ v: 1, type: "answer", id: 1, text: "two\nlines" }),
      JSON.stringify({ v: 1, type: "answer", id: 1, text: "nul\u0000" }),
      JSON.stringify({ v: 1, type: "hello", id: 1 }),
      new Uint8Array([0xff, 0xfe]),
      new TextEncoder().encode(JSON.stringify({ v: 1, type: "answer", id: 1, text: "x".repeat(70_000) })),
    ]
    for (const reply of wrong) {
      const { answer, handed } = await ask(reply)
      await expect(answer).rejects.toBeInstanceOf(PromptChannelProtocolError)
      expect([...(handed[0] as Uint8Array)].every((byte) => byte === 0)).toBe(true)
    }
  })

  test("a broken frame ends a vault command with exit 1, with nothing more asked and nothing written", async () => {
    const home = tempDir("candle-prompt-channel-protocol-")
    const { transport, frames } = scripted(["not json"])
    const deps = createTestDeps({ fetch: noNetwork, env: { CANDLE_CONFIG_DIR: home, HOME: home } })
    const code = await runOverPromptChannel(["vault", "init"], deps, transport, run, String)
    expect(code).toBe(1)
    expect(frames.filter((frame) => frame.type === "step" && frame.kind !== "show")).toHaveLength(1)
    expect(frames.at(-1)).toEqual({ v: 1, type: "end", exitCode: 1 })
    expect(await readdir(home)).not.toContain("vault.enc")
  })
})

describe("device factors stay with the device: the channel reports the wait and answers nothing", () => {
  test("the ops that wait on a person, and nothing else", () => {
    expect(factorWaitedOn('{"op":"assert","vaultId":"v","pin":"1234"}')).toBe("security-key")
    expect(factorWaitedOn('{"op":"register","vaultId":"v"}')).toBe("security-key")
    expect(factorWaitedOn('{"op":"decrypt","vaultId":"v","reason":"send 2 SOL to x"}')).toBe("touch-id")
    expect(factorWaitedOn('{"op":"passkey-assert","vaultId":"v"}')).toBe("passkey")
    expect(factorWaitedOn('{"op":"passkey-register","vaultId":"v"}')).toBe("passkey")
    for (const line of ['{"op":"info"}', '{"op":"probe"}', '{"op":"create"}', '{"op":"delete"}', "", "garbage"]) {
      expect(factorWaitedOn(line)).toBeUndefined()
    }
  })

  test("a Touch ID wait is one factor step naming the operation, then done; the helper's answer is the CLI's", async () => {
    const { transport, frames } = scripted([])
    const channel = new PromptChannel(transport)
    const spawned: string[] = []
    const deps = attachPromptChannel(
      createTestDeps({
        fetch: noNetwork,
        spawnHelper: async (_path, line) => {
          spawned.push(line)
          return { stdout: '{"ok":true}\n', stderr: "", exitCode: 0, signal: null }
        },
      }),
      channel,
    )
    deps.stderr.write("Confirm with Touch ID to send 2 SOL to 9WzD XwBb.\n")
    const request = '{"op":"decrypt","vaultId":"v","reason":"send 2 SOL to 9WzD XwBb"}'
    const result = await deps.spawnHelper("/helper", request, { timeoutMs: 1 })
    expect(result.stdout).toBe('{"ok":true}\n')
    expect(spawned).toEqual([request])
    expect(frames.slice(2)).toEqual([
      {
        v: 1,
        type: "step",
        id: 2,
        kind: "factor",
        factor: "touch-id",
        text: "Confirm with Touch ID to send 2 SOL to 9WzD XwBb.",
        secret: false,
      },
      { v: 1, type: "done", id: 2 },
    ])
    expect(JSON.stringify(frames)).not.toContain('"op"')
  })
})

describe("no new way in: the channel opens only from an inherited descriptor's number", () => {
  test("--prompt-fd takes a descriptor number, 3 or above, once; anything else is refused", () => {
    expect(takePromptFd(["vault", "transfer", "--prompt-fd", "3", "x"])).toEqual({
      argv: ["vault", "transfer", "x"],
      fd: 3,
    })
    expect(takePromptFd(["--prompt-fd=12", "vault", "init"])).toEqual({ argv: ["vault", "init"], fd: 12 })
    expect(takePromptFd(["sign", "--", "--prompt-fd", "3"])).toEqual({ argv: ["sign", "--", "--prompt-fd", "3"] })
    for (const argv of [
      ["--prompt-fd"],
      ["--prompt-fd", "0"],
      ["--prompt-fd", "2"],
      ["--prompt-fd", "-3"],
      ["--prompt-fd", "03"],
      ["--prompt-fd", "3.0"],
      ["--prompt-fd", "/tmp/answers"],
      ["--prompt-fd", "correct horse battery staple"],
      ["--prompt-fd=", "vault"],
      ["--prompt-fd", "3", "--prompt-fd", "4"],
    ]) {
      expect(takePromptFd(argv)).toHaveProperty("error")
    }
  })

  test("a descriptor that is a file, or not open, is refused: answers never come from disk", () => {
    const path = join(tempDir("candle-prompt-fd-file-"), "answers")
    const fd = openSync(path, "w")
    try {
      expect(checkPromptFd(fd)).toContain("is not a socket or a pipe")
    } finally {
      closeSync(fd)
    }
    expect(checkPromptFd(fd)).toContain("is not open")
  })

  test("the channel's code reads no environment and logs nothing, and only the bin entry opens it", async () => {
    const dir = new URL(".", import.meta.url).pathname
    for (const file of await readdir(dir)) {
      if (file.includes(".test")) continue
      const source = await readFile(join(dir, file), "utf8")
      expect(source).not.toMatch(/\benv\b|process\.env|console\./)
    }
    const src = new URL("..", import.meta.url).pathname
    const openers: string[] = []
    for (const entry of await readdir(src, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.includes(".test")) continue
      const path = join(entry.parentPath, entry.name)
      if (path.includes("/prompt-channel/")) continue
      const source = await readFile(path, "utf8")
      if (/\b(runOverPromptChannel|attachPromptChannel|fdTransport|PromptChannel)\b/.test(source)) openers.push(path)
    }
    expect(openers).toEqual([join(src, "index.ts")])
  })
})

describe("nothing changes without it", () => {
  test("without --prompt-fd the command line reaches the CLI exactly as given", () => {
    for (const argv of [
      [],
      ["vault", "transfer", "x", "--amount", "1", "--json"],
      ["--json", "keys", "list"],
      ["sign", "--", "--prompt-fd"],
      ["--prompt-fdx", "3"],
    ]) {
      expect(takePromptFd(argv)).toEqual({ argv })
    }
  })

  test("with no terminal and no channel, a vault command still refuses before it asks anything", async () => {
    const stdout = createCapture()
    const stderr = createCapture()
    const asked: string[] = []
    const deps = createTestDeps({
      fetch: noNetwork,
      stdout,
      stderr,
      isTTY: { stdin: false, stdout: false, stderr: false },
      promptSecret: async (text) => {
        asked.push(text)
        return ""
      },
      promptLine: async (text) => {
        asked.push(text)
        return ""
      },
      env: { CANDLE_CONFIG_DIR: tempDir("candle-prompt-no-tty-"), HOME: tempDir("candle-prompt-no-tty-home-") },
    })
    const code = await run(["vault", "phrase", "show"], deps)
    expect(code).toBe(1)
    expect(asked).toEqual([])
    expect(stderr.text).toContain("PHRASE_REQUIRES_TTY")
  })

  test("the terminal-only TUI launcher stays terminal-only over the channel", async () => {
    const view = fakeView(() => {
      throw new Error("nothing is asked")
    })
    const code = await runOverPromptChannel(["tui"], createTestDeps({ fetch: noNetwork }), view.transport, run, String)
    expect(code).toBe(1)
    expect(view.screen).toContain("Candle Harness needs an interactive terminal.")
    expect(view.frames.at(-1)).toEqual({ v: 1, type: "end", exitCode: 1 })
  })
})
