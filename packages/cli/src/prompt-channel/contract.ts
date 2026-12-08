/**
 * The prompt channel, protocol 1: the contract a Candle view (the harness TUI, Candle Desktop)
 * depends on to draw a CLI command's steps itself while the CLI stays the only signer.
 *
 * This file imports nothing, so a consumer can vendor it as is and pin `PROMPT_CHANNEL_PROTOCOL`.
 *
 * Opening it. The parent creates a connected pair of stream sockets, hands one end to `candle` as
 * an inherited descriptor and names its number: `candle --prompt-fd 3 vault transfer ...`. The
 * number is the only thing on the command line; nothing secret is ever in an argument or the
 * environment, and no environment variable, path or port opens a channel. The CLI refuses a
 * descriptor that is not an inherited socket or pipe, and the processes it starts (the security
 * key and Secure Enclave helpers, plug-ins) never inherit it.
 *
 * Framing. UTF-8 JSON, one object per `\n`-terminated line, at most `PROMPT_CHANNEL_MAX_FRAME`
 * bytes a line, every object carrying `v: 1`. The CLI writes `hello` first, then every `step` in
 * the order a terminal would show it, then `end`, and closes its end. With a channel, everything
 * the command would have written to stdout or stderr is a `show` step instead (the `show` steps on
 * `stdout`, joined, are exactly what a terminal's stdout would have held, `--json` included), and
 * the process's own stdout and stderr stay empty. Two things keep the process's own stdio: a
 * plug-in, and the encrypted-file credential store's passphrase prompt.
 *
 * Answering. Only `line`, `secret`, `confirm` and `path` steps take an answer, one at a time: the
 * view writes exactly one `answer` or `cancel` for the step the CLI is waiting on, and only what
 * the person typed or chose. A `cancel` ends the prompt the way Ctrl-C does on a terminal. A
 * `factor` step is asked by the operating system or the security key itself; the channel only
 * says the CLI is waiting, and `done` says the wait is over.
 *
 * Holding it. `show` text is a terminal's screen: draw it, never store, log or forward it (the
 * recovery phrase and a generated passphrase are shown this way), and on `clear` drop everything
 * shown so far. A `secret` answer is never echoed back by the CLI.
 */

export const PROMPT_CHANNEL_PROTOCOL = 1

/** The longest line either side may write, in bytes, newline excluded. */
export const PROMPT_CHANNEL_MAX_FRAME = 65_536

export type ShowStream = "stdout" | "stderr"

/** A device factor the CLI is waiting on. Its own prompt is the operating system's or the key's. */
export type FactorKind = "security-key" | "touch-id" | "passkey"

/** One row of a numbered menu: `answer` is what to send for it. */
export interface MenuChoice {
  answer: string
  label: string
}

interface StepFrame<Kind extends string> {
  v: 1
  type: "step"
  /** Counts up from 1 within one run, over every step. */
  id: number
  kind: Kind
  /** The CLI's own words, exactly as a terminal would show them. */
  text: string
}

/** Something to show. No answer. */
export interface ShowStep extends StepFrame<"show"> {
  stream: ShowStream
  secret: false
}

/** The terminal would clear its screen here. No answer; `text` is empty. */
export interface ClearStep extends StepFrame<"clear"> {
  secret: false
}

/**
 * A visible line to type. `enter`: the CLI only waits for Enter (any answer goes on). `choices`:
 * the rows of a numbered menu the text draws, empty when there is none.
 */
export interface LineStep extends StepFrame<"line"> {
  secret: false
  enter: boolean
  choices: MenuChoice[]
}

/** A hidden secret: a passphrase, a PIN, a recovery phrase. Draw a field that never echoes. */
export interface SecretStep extends StepFrame<"secret"> {
  secret: true
}

/**
 * A typed confirm: the CLI goes on only when the answer is `word` (it trims the answer, and most
 * confirms compare without case); anything else stops with nothing done. The view sends what the
 * person typed or pressed, never `word` on their behalf.
 */
export interface ConfirmStep extends StepFrame<"confirm"> {
  secret: false
  word: string
}

/** A file or folder path to type. */
export interface PathStep extends StepFrame<"path"> {
  secret: false
}

/**
 * The CLI is waiting on a device factor. `text` is the line the terminal shows for the wait, which
 * names the operation (for a send: its amount, asset and destination). No answer: `done` follows.
 */
export interface FactorStep extends StepFrame<"factor"> {
  secret: false
  factor: FactorKind
}

export type PromptChannelStep = ShowStep | ClearStep | LineStep | SecretStep | ConfirmStep | PathStep | FactorStep

export type StepKind = PromptChannelStep["kind"]

/** The steps that take an `answer` (or a `cancel`). */
export type AnsweredStep = LineStep | SecretStep | ConfirmStep | PathStep

export interface HelloFrame {
  v: 1
  type: "hello"
  protocol: typeof PROMPT_CHANNEL_PROTOCOL
  /** The CLI's version, `candle --version`. */
  cli: string
}

/** The factor step `id` is over, whichever way it went. */
export interface DoneFrame {
  v: 1
  type: "done"
  id: number
}

/** The command finished with this exit code. The last frame of a run. */
export interface EndFrame {
  v: 1
  type: "end"
  exitCode: number
}

/** Everything the CLI writes. */
export type PromptChannelEvent = HelloFrame | PromptChannelStep | DoneFrame | EndFrame

/** The answer to step `id`: one line, without its newline. */
export interface AnswerFrame {
  v: 1
  type: "answer"
  id: number
  text: string
}

/** The person stopped at step `id`. */
export interface CancelFrame {
  v: 1
  type: "cancel"
  id: number
}

/** Everything a view writes. */
export type PromptChannelReply = AnswerFrame | CancelFrame
