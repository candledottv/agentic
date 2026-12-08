/**
 * The prompt channel's one seam: `attachPromptChannel` takes the `Deps` a command would get on a
 * terminal and answers it with the same `Deps` whose prompts, output and device waits travel as
 * typed steps (`contract.ts`). Commands are not touched: every prompt already goes through
 * `promptSecret` or `promptLine`, every line through `stdout` or `stderr`, every device factor
 * through `spawnHelper`, and the terminal rules read `isTTY`. A command added later is carried the
 * same way with no work of its own.
 */
import type { Deps } from "../deps"
import { PROMPT_INTERRUPTED } from "../secret-store"
import { CLI_VERSION } from "../version"
import {
  type AnsweredStep,
  type FactorKind,
  type MenuChoice,
  PROMPT_CHANNEL_MAX_FRAME,
  PROMPT_CHANNEL_PROTOCOL,
  type PromptChannelEvent,
  type PromptChannelStep,
  type ShowStream,
} from "./contract"

/** Bytes in and out. `read` answers one frame's bytes without its newline, or null at end of input. */
export interface ChannelTransport {
  write(line: string): void
  read(): Promise<Uint8Array | null>
  drain(): Promise<void>
  close(): void
}

type Body<S> = S extends unknown ? Omit<S, "v" | "type" | "id"> : never
type StepBody = Body<PromptChannelStep>
type AnsweredBody = Body<AnsweredStep>

/** A frame the view wrote that this protocol has no reading for. Nothing more is asked. */
export class PromptChannelProtocolError extends Error {}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the clear-screen escape is what a clear step stands for.
const CLEAR_SCREEN = /\u001b\[2J(?:\u001b\[H)?/

/** The device ops that wait on a person, by the request's leading `op` (the PIN that may follow is never parsed). */
const FACTOR_OPS: Record<string, FactorKind> = {
  assert: "security-key",
  register: "security-key",
  decrypt: "touch-id",
  "passkey-assert": "passkey",
  "passkey-register": "passkey",
}

export function factorWaitedOn(requestLine: string): FactorKind | undefined {
  const op = /^\{"op":"([a-z-]+)"/.exec(requestLine)?.[1]
  return op === undefined ? undefined : FACTOR_OPS[op]
}

/** What a visible prompt asks, read from its own words. Anything unrecognised is a plain line. */
export function classifyPrompt(text: string): AnsweredBody {
  if (/\[y\/N\]\s*$/.test(text)) return { kind: "confirm", text, secret: false, word: "y" }
  const prefix =
    /\bType the key prefix (\S+) to\b/.exec(text) ?? /^Rotate (\S+)\?.*\bType the prefix to confirm: $/s.exec(text)
  if (prefix?.[1]) return { kind: "confirm", text, secret: false, word: prefix[1] }
  const word = /\bType ([a-z]+) to\b/.exec(text)?.[1]
  if (word !== undefined && word !== "it") return { kind: "confirm", text, secret: false, word }
  if (/\bpress enter\b/i.test(text) && !/\btype\b/i.test(text))
    return { kind: "line", text, secret: false, enter: true, choices: [] }
  const choices = menuChoices(text)
  if (choices.length > 0) return { kind: "line", text, secret: false, enter: false, choices }
  if (/\bpath\b[^\n]*:\s*$/i.test(text)) return { kind: "path", text, secret: false }
  return { kind: "line", text, secret: false, enter: false, choices: [] }
}

function menuChoices(text: string): MenuChoice[] {
  if (!text.endsWith("> ")) return []
  const choices: MenuChoice[] = []
  for (const line of text.split("\n")) {
    const row = /^\s*([1-9][0-9]?)\s{2,}(\S.*?)\s*$/.exec(line)
    if (row?.[1] && row[2]) choices.push({ answer: row[1], label: row[2] })
  }
  return choices
}

function lastLineOf(text: string): string | undefined {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1)
}

export class PromptChannel {
  private nextId = 1
  private lastShown = ""
  private ended = false

  constructor(private readonly transport: ChannelTransport) {
    this.send({ v: 1, type: "hello", protocol: PROMPT_CHANNEL_PROTOCOL, cli: CLI_VERSION })
  }

  show(stream: ShowStream, chunk: string): void {
    const parts = chunk.split(CLEAR_SCREEN)
    parts.forEach((part, index) => {
      if (index > 0) this.step({ kind: "clear", text: "", secret: false })
      if (part === "") return
      this.step({ kind: "show", stream, text: part, secret: false })
      this.lastShown = lastLineOf(part) ?? this.lastShown
    })
  }

  async ask(hidden: boolean, text: string): Promise<string> {
    const id = this.step(hidden ? { kind: "secret", text, secret: true } : classifyPrompt(text))
    return this.answerTo(id)
  }

  async waitOnFactor<T>(factor: FactorKind, wait: () => Promise<T>): Promise<T> {
    const id = this.step({ kind: "factor", factor, text: this.lastShown, secret: false })
    try {
      return await wait()
    } finally {
      this.send({ v: 1, type: "done", id })
    }
  }

  async end(exitCode: number): Promise<void> {
    if (this.ended) return
    this.ended = true
    this.send({ v: 1, type: "end", exitCode })
    try {
      await this.transport.drain()
    } finally {
      this.transport.close()
    }
  }

  private step(body: StepBody): number {
    const id = this.nextId++
    this.send({ v: 1, type: "step", id, ...body } as PromptChannelEvent)
    return id
  }

  private send(event: PromptChannelEvent): void {
    this.transport.write(`${JSON.stringify(event)}\n`)
  }

  private async answerTo(id: number): Promise<string> {
    const bytes = await this.transport.read()
    if (bytes === null) throw new Error(PROMPT_INTERRUPTED)
    let frame: unknown
    try {
      if (bytes.length > PROMPT_CHANNEL_MAX_FRAME) throw new Error("too long")
      frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    } catch {
      throw protocolError(
        `step ${id} got a frame that is not one JSON object of at most ${PROMPT_CHANNEL_MAX_FRAME} bytes`,
      )
    } finally {
      bytes.fill(0)
    }
    const reply = frame as { v?: unknown; type?: unknown; id?: unknown; text?: unknown }
    if (reply === null || typeof reply !== "object" || reply.v !== 1 || reply.id !== id) {
      throw protocolError(`step ${id} got a frame for another step or protocol`)
    }
    if (reply.type === "cancel") throw new Error(PROMPT_INTERRUPTED)
    if (reply.type !== "answer" || typeof reply.text !== "string" || /[\r\n\0]/.test(reply.text)) {
      throw protocolError(`step ${id} takes one answer: one line of text`)
    }
    return reply.text
  }
}

function protocolError(detail: string): PromptChannelProtocolError {
  return new PromptChannelProtocolError(`The prompt channel broke protocol (${detail}); nothing more was asked.`)
}

/**
 * The terminal's `Deps`, carried over `channel`. The channel stands where the terminal stood, so
 * the terminal rules see one (`isTTY`), output is plain words for the view to draw (`plain`), and
 * the CLI keeps every check it makes on a terminal: the steps, their order and their words.
 */
export function attachPromptChannel(deps: Deps, channel: PromptChannel): Deps {
  return {
    ...deps,
    stdout: { write: (chunk) => channel.show("stdout", chunk) },
    stderr: { write: (chunk) => channel.show("stderr", chunk) },
    promptSecret: (text) => channel.ask(true, text),
    promptLine: (text) => channel.ask(false, text),
    isTTY: { stdin: true, stdout: true, stderr: true },
    presentation: { ...deps.presentation, plain: true },
    spawnHelper: (path, requestLine, opts) => {
      const factor = factorWaitedOn(requestLine)
      const spawn = () => deps.spawnHelper(path, requestLine, opts)
      return factor === undefined ? spawn() : channel.waitOnFactor(factor, spawn)
    },
  }
}

/**
 * One command over a channel: `hello`, the command's steps, then `end` with its exit code, whatever
 * happens in between. An error the command does not handle itself is shown the way the bin entry
 * prints it on a terminal and ends with 1.
 */
export async function runOverPromptChannel(
  argv: string[],
  deps: Deps,
  transport: ChannelTransport,
  run: (argv: string[], deps: Deps) => Promise<number>,
  describeError: (error: unknown) => string,
): Promise<number> {
  const channel = new PromptChannel(transport)
  let exitCode = 1
  try {
    exitCode = await run(argv, attachPromptChannel(deps, channel))
  } catch (error) {
    channel.show("stderr", `Unexpected error: ${describeError(error)}\n`)
  } finally {
    await channel.end(exitCode)
  }
  return exitCode
}
