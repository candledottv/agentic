/**
 * The prompt channel on an inherited descriptor (`--prompt-fd <n>`). Plain `node:fs` reads and
 * writes, which behave the same under Node (the npm bundle) and Bun (the release binary). A read is
 * only ever in flight while a prompt waits for its answer, so a finished command never sits on a
 * blocked read and exits as it would on a terminal.
 */
import { closeSync, fstatSync, read, write } from "node:fs"
import type { ChannelTransport } from "./channel"
import { PROMPT_CHANNEL_MAX_FRAME } from "./contract"

const RETRY_MS = 10

/** Strips `--prompt-fd <n>` (or `=<n>`) before any `--`, and checks it names a descriptor number. */
export function takePromptFd(argv: string[]): { argv: string[]; fd?: number } | { error: string } {
  const rest: string[] = []
  let value: string | undefined
  let seen = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string
    if (arg === "--") {
      rest.push(...argv.slice(i))
      break
    }
    if (arg === "--prompt-fd" || arg.startsWith("--prompt-fd=")) {
      if (seen) return { error: "--prompt-fd was given twice" }
      seen = true
      value = arg === "--prompt-fd" ? argv[++i] : arg.slice("--prompt-fd=".length)
      continue
    }
    rest.push(arg)
  }
  if (!seen) return { argv: rest }
  if (value === undefined || !/^[1-9][0-9]{0,4}$/.test(value) || Number(value) < 3) {
    return { error: "--prompt-fd takes the number of an inherited descriptor, 3 or above" }
  }
  return { argv: rest, fd: Number(value) }
}

/** Only a socket or a pipe this process inherited: never a file, never a terminal. */
export function checkPromptFd(
  fd: number,
  stat: (fd: number) => { isSocket(): boolean; isFIFO(): boolean } = fstatSync,
): string | undefined {
  try {
    const kind = stat(fd)
    if (kind.isSocket() || kind.isFIFO()) return undefined
  } catch {
    return `--prompt-fd ${fd} is not open in this process`
  }
  return `--prompt-fd ${fd} is not a socket or a pipe; the prompt channel never reads a file or a terminal`
}

function isRetry(error: NodeJS.ErrnoException | null): boolean {
  return error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK" || error?.code === "EINTR"
}

function readOnce(fd: number, into: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = () =>
      read(fd, into, 0, into.length, null, (error, bytes) => {
        if (isRetry(error)) setTimeout(attempt, RETRY_MS)
        else if (error) reject(error)
        else resolve(bytes)
      })
    attempt()
  })
}

function writeAll(fd: number, bytes: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    const from = (offset: number) =>
      write(fd, bytes, offset, bytes.length - offset, null, (error, written) => {
        if (isRetry(error)) setTimeout(() => from(offset), RETRY_MS)
        else if (error) reject(error)
        else if (offset + written < bytes.length) from(offset + written)
        else resolve()
      })
    from(0)
  })
}

export function fdTransport(fd: number): ChannelTransport {
  let pending = Buffer.alloc(0)
  let writes: Promise<void> = Promise.resolve()
  let broken: unknown
  let closed = false
  return {
    write(line) {
      const bytes = Buffer.from(line, "utf8")
      writes = writes.then(() =>
        broken === undefined
          ? writeAll(fd, bytes).catch((error) => {
              broken = error
            })
          : undefined,
      )
    },
    async read() {
      await writes
      for (;;) {
        const newline = pending.indexOf(10)
        if (newline >= 0) {
          const frame = Buffer.from(pending.subarray(0, newline))
          const rest = Buffer.from(pending.subarray(newline + 1))
          pending.fill(0)
          pending = rest
          return frame
        }
        if (pending.length > PROMPT_CHANNEL_MAX_FRAME) {
          const overlong = pending
          pending = Buffer.alloc(0)
          return overlong
        }
        const chunk = Buffer.alloc(4096)
        let count: number
        try {
          count = await readOnce(fd, chunk)
        } catch {
          count = 0
        }
        if (count === 0) {
          chunk.fill(0)
          pending.fill(0)
          pending = Buffer.alloc(0)
          return null
        }
        const merged = Buffer.concat([pending, chunk.subarray(0, count)])
        chunk.fill(0)
        pending.fill(0)
        pending = merged
      }
    },
    async drain() {
      await writes
    },
    close() {
      if (closed) return
      closed = true
      pending.fill(0)
      try {
        closeSync(fd)
      } catch {}
    },
  }
}
