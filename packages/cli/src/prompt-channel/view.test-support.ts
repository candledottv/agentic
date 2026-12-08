/**
 * Both sides of the prompt channel's differential: a command on a terminal, and the same command
 * over the channel to an in-memory view, each answered by the same person from what they saw.
 */
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Deps } from "../deps"
import { run } from "../index"
import { PROMPT_INTERRUPTED } from "../secret-store"
import { createCapture, createTestDeps } from "../test-support"
import { type ChannelTransport, runOverPromptChannel } from "./channel"
import type { PromptChannelEvent, PromptChannelReply, PromptChannelStep, ShowStream } from "./contract"

/** One run as the person met it: what was shown, what was asked, how it ended. */
export type Event = ["show", ShowStream, string] | ["clear"] | ["ask", "hidden" | "visible", string] | ["end", number]

export const CANCEL = Symbol("cancel")

/** The person: answers a prompt from its words and everything shown so far. */
export type Person = (prompt: string, screen: string) => string | typeof CANCEL

export interface Ceremony {
  argv: string[]
  /** Fresh per run, so a fake chain or API starts each run in the same state. */
  deps: () => Partial<Deps> & { fetch: typeof fetch }
  person: Person
  /** Every directory the command reads or writes, put back between the two runs. */
  dirs: string[]
}

export interface Run {
  events: Event[]
  exitCode: number
  screen: string
  frames: PromptChannelEvent[]
  /** Each secret answer the view sent, with how many frames the CLI had written by then. */
  secrets: Array<{ text: string; afterFrame: number }>
}

const CLEAR = "\u001b[2J\u001b[H"

/** Shows split at a screen clear and merged per stream, so chunking never decides equality. */
export function canonical(events: Event[]): Event[] {
  const out: Event[] = []
  for (const event of events) {
    if (event[0] !== "show") {
      out.push(event)
      continue
    }
    event[2].split(CLEAR).forEach((part, index) => {
      if (index > 0) out.push(["clear"])
      if (part === "") return
      const last = out.at(-1)
      if (last?.[0] === "show" && last[1] === event[1]) out[out.length - 1] = ["show", event[1], last[2] + part]
      else out.push(["show", event[1], part])
    })
  }
  return out
}

export async function onTerminal(c: Ceremony): Promise<Run> {
  const events: Event[] = []
  let screen = ""
  const writer = (stream: ShowStream) => ({
    write(chunk: string) {
      events.push(["show", stream, chunk])
      screen += chunk
    },
  })
  const ask = (hidden: boolean) => async (text: string) => {
    events.push(["ask", hidden ? "hidden" : "visible", text])
    const answer = c.person(text, screen)
    if (answer === CANCEL) throw new Error(PROMPT_INTERRUPTED)
    return answer
  }
  const deps = createTestDeps({
    ...c.deps(),
    stdout: writer("stdout"),
    stderr: writer("stderr"),
    promptSecret: ask(true),
    promptLine: ask(false),
    presentation: { plain: true },
  })
  const exitCode = await run(c.argv, deps)
  events.push(["end", exitCode])
  return { events: canonical(events), exitCode, screen, frames: [], secrets: [] }
}

export interface FakeView {
  transport: ChannelTransport
  frames: PromptChannelEvent[]
  events: Event[]
  secrets: Run["secrets"]
  readonly screen: string
  readonly closed: boolean
}

export function fakeView(person: Person): FakeView {
  const frames: PromptChannelEvent[] = []
  const events: Event[] = []
  const replies: Uint8Array[] = []
  const secrets: Run["secrets"] = []
  let screen = ""
  let closed = false
  const answer = (step: PromptChannelStep) => {
    events.push(["ask", step.secret ? "hidden" : "visible", step.text])
    const typed = person(step.text, screen)
    const reply: PromptChannelReply =
      typed === CANCEL ? { v: 1, type: "cancel", id: step.id } : { v: 1, type: "answer", id: step.id, text: typed }
    if (step.secret && typed !== CANCEL) secrets.push({ text: typed, afterFrame: frames.length })
    replies.push(new TextEncoder().encode(JSON.stringify(reply)))
  }
  return {
    frames,
    events,
    secrets,
    get screen() {
      return screen
    },
    get closed() {
      return closed
    },
    transport: {
      write(line) {
        if (closed) throw new Error("the CLI wrote after closing the channel")
        if (!line.endsWith("\n") || line.slice(0, -1).includes("\n")) throw new Error(`not one line: ${line}`)
        const frame = JSON.parse(line) as PromptChannelEvent
        frames.push(frame)
        if (frame.type === "end") events.push(["end", frame.exitCode])
        if (frame.type !== "step") return
        if (frame.kind === "show") {
          events.push(["show", frame.stream, frame.text])
          screen += frame.text
        } else if (frame.kind === "clear") events.push(["clear"])
        else if (frame.kind !== "factor") answer(frame)
      },
      async read() {
        return replies.shift() ?? null
      },
      async drain() {},
      close() {
        closed = true
      },
    },
  }
}

export async function overChannel(c: Ceremony): Promise<Run & { stdout: string; stderr: string; closed: boolean }> {
  const view = fakeView(c.person)
  const stdout = createCapture()
  const stderr = createCapture()
  const deps = createTestDeps({ ...c.deps(), stdout, stderr })
  const exitCode = await runOverPromptChannel(c.argv, deps, view.transport, run, String)
  return {
    events: canonical(view.events),
    exitCode,
    screen: view.screen,
    frames: view.frames,
    secrets: view.secrets,
    stdout: stdout.text,
    stderr: stderr.text,
    closed: view.closed,
  }
}

/**
 * The same random stream for both runs, so a generated passphrase, a vault id or the phrase's
 * read-back positions are the same draw on the terminal and over the channel.
 */
export async function withSeed<T>(seed: number, body: () => Promise<T>): Promise<T> {
  const original = crypto.getRandomValues
  let state = seed >>> 0 || 1
  crypto.getRandomValues = (<A extends ArrayBufferView | null>(array: A): A => {
    if (array === null) return array
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
    for (let i = 0; i < bytes.length; i++) {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      state >>>= 0
      bytes[i] = state & 0xff
    }
    return array
  }) as typeof crypto.getRandomValues
  try {
    return await body()
  } finally {
    crypto.getRandomValues = original
  }
}

/** Copies `dirs` aside; the returned function puts them back exactly, once, and removes the copy. */
export async function snapshot(dirs: string[]): Promise<() => Promise<void>> {
  const aside = await mkdtemp(join(tmpdir(), "candle-channel-snap-"))
  await Promise.all(dirs.map((dir, i) => cp(dir, join(aside, String(i)), { recursive: true })))
  return async () => {
    try {
      for (const [i, dir] of dirs.entries()) {
        await rm(dir, { recursive: true, force: true })
        await cp(join(aside, String(i)), dir, { recursive: true })
      }
    } finally {
      await rm(aside, { recursive: true, force: true })
    }
  }
}

/** The command on a terminal, then from the same files and random stream over the channel. */
export async function bothWays(c: Ceremony, seed = 7) {
  const restore = await snapshot(c.dirs)
  let terminal: Run
  try {
    terminal = await withSeed(seed, () => onTerminal(c))
  } finally {
    await restore()
  }
  const channel = await withSeed(seed, () => overChannel(c))
  return { terminal, channel }
}

/** Every file under `dirs`, as text. */
export async function filesUnder(dirs: string[]): Promise<string[]> {
  const out: string[] = []
  for (const dir of dirs) {
    for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) out.push(await readFile(join(entry.parentPath, entry.name), "latin1"))
    }
  }
  return out
}

/** The steps the CLI asked an answer to, in order. */
export function answered(frames: PromptChannelEvent[]): PromptChannelStep[] {
  return frames.filter(
    (frame): frame is PromptChannelStep =>
      frame.type === "step" && frame.kind !== "show" && frame.kind !== "clear" && frame.kind !== "factor",
  )
}
