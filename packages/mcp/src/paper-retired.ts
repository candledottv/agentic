/**
 * Paper trading is retired. A caller that still asks for it must be refused, never ignored: a
 * `paper` field that is dropped turns a rehearsal into a live trade.
 *
 * One rule for the API (apps/api/src/lib/paper-retired.ts), the hosted MCP and this server: a
 * `paper` field holding anything but false, "false", 0 or "0" is refused.
 */

export const PAPER_RETIRED = "PAPER_RETIRED"

export const PAPER_RETIRED_MESSAGE =
  "Paper trading is retired. This call was refused: nothing was reserved, built, signed or sent. " +
  "Remove `paper` only if you mean a live action with real money. To rehearse, ask for a quote " +
  "(candle_quote, or POST /api/v1/trade/agent/quote), which spends nothing, or dry-run a launch (dryRun: true)."

/** Anything else refuses, null and the empty string included: only an explicit no means no. */
export function paperIsOff(value: unknown): boolean {
  return value === undefined || value === false || value === "false" || value === 0 || value === "0"
}

const isPaperKey = (key: string) => key.trim().toLowerCase() === "paper"

/** Fields whose contents are the caller's own words, so a `paper` key inside one asks for nothing. */
const FREE_FORM_FIELDS: ReadonlySet<string> = new Set(["socials", "metadata", "attributes", "links"])

const JSON_TOKEN = /"(?:[^"\\]|\\.)*"|[[\]{}:,]|[^\s"[\]{}:,]+/g

/**
 * Whether JSON text asks for paper. Reads the text, not the parsed value, because
 * `{"paper":true,"paper":false}` parses to false.
 *
 * By default only request fields count: the top level, and the items of a top-level array. `deep`
 * also looks inside nested objects and arrays, for a route whose whole body is the request.
 * Text that is not JSON answers false, and its handler refuses it.
 */
export function jsonAsksForPaper(text: string, deep = false): boolean {
  if (!/paper|\\u/i.test(text)) return false
  try {
    JSON.parse(text)
  } catch {
    return false
  }
  const open: { array: boolean; counts: boolean }[] = []
  const tokens = text.match(JSON_TOKEN) ?? []
  let key: string | undefined
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as string
    const parent = open[open.length - 1]
    if (token === "{" || token === "[") {
      const inField = deep && parent?.counts === true && !(key !== undefined && FREE_FORM_FIELDS.has(key))
      const inBatch = open.length === 1 && parent?.array === true
      open.push({ array: token === "[", counts: parent === undefined || inBatch || inField })
      key = undefined
    } else if (token === "}" || token === "]") {
      open.pop()
      key = undefined
    } else if (parent?.array === false && tokens[i + 1] === ":") {
      key = JSON.parse(token) as string
      const next = tokens[i + 2] as string
      if (parent.counts && isPaperKey(key)) {
        if (next === "{" || next === "[" || !paperIsOff(JSON.parse(next))) return true
      }
      i += 1
    }
  }
  return false
}

/** The same question for arguments that were already parsed. */
export function argumentsAskForPaper(args: unknown): boolean {
  return jsonAsksForPaper(JSON.stringify(args) ?? "", true)
}

/** The refusal's text, in the API's own error envelope. */
export function paperRetiredText(): { text: string; isError: true } {
  return {
    text: JSON.stringify({
      success: false,
      error: { code: PAPER_RETIRED, message: PAPER_RETIRED_MESSAGE, field: "paper", retryable: false },
    }),
    isError: true,
  }
}

/** The tool result for a refused call. */
export function paperRetiredResult(): { content: { type: "text"; text: string }[]; isError: true } {
  return { content: [{ type: "text", text: paperRetiredText().text }], isError: true }
}

/** A `tools/call` the server must answer with `paperRetiredResult` instead of running the tool. */
export function isPaperToolCall(text: string, exemptTools: ReadonlySet<string>): boolean {
  if (!/paper|\\u/i.test(text)) return false
  let message: { method?: unknown; params?: { name?: unknown } } | null
  try {
    message = JSON.parse(text)
  } catch {
    return false
  }
  if (message?.method !== "tools/call" || exemptTools.has(String(message.params?.name))) return false
  return jsonAsksForPaper(text, true)
}
