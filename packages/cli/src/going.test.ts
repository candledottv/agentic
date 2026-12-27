import { describe, expect, test } from "bun:test"
import { candleMcpClient } from "./commands/mcp-agent-wallets.test-support"
import type { Deps } from "./deps"
import {
  AGENT_WALLET_WRITES,
  GOING,
  GOING_WORDS,
  type Going,
  type GoingCall,
  goingFor,
  goingNotice,
  STAYS,
  STAYS_WITHOUT_EQUIVALENT,
  UNTIL_STOPPED,
} from "./going"
import { ROUTED_COMMANDS, ROUTED_SUBCOMMANDS, routedHandler, run } from "./index"
import { createCapture, createTestDeps } from "./test-support"

type Schema = { properties?: Record<string, { enum?: unknown[]; anyOf?: { enum?: unknown[] }[] }> }

const noRequest = (async () => {
  throw new Error("no request is expected")
}) as unknown as typeof fetch

function testDeps(): Deps & { stdout: { text: string }; stderr: { text: string } } {
  return createTestDeps({
    fetch: noRequest,
    env: { CANDLE_API_KEY: "cndl_live_going", CANDLE_SOLANA_RPC_URL: "http://localhost/rpc" },
    stdout: createCapture(),
    stderr: createCapture(),
  }) as Deps & { stdout: { text: string }; stderr: { text: string } }
}

async function mcpSchemas(): Promise<Map<string, Schema>> {
  const mcp = await candleMcpClient(testDeps())
  return new Map((await mcp.tools()).map((tool) => [tool.name, tool.inputSchema as Schema]))
}

/** The forms whose replacement its flags or words decide, and the calls each names. */
const FORMS: [string[], string[] | null][] = [
  [["swap", "SOL", "USDC", "--amount", "1"], ["candle_swap"]],
  [["swap", "SOL", "USDC", "--percent", "50", "--wallet", "cm-sol"], ["candle_swap"]],
  [
    ["swap", "SOL", "USDC", "--percent", "50"],
    ["candle_get_spendable_balances", "candle_swap"],
  ],
  [
    ["swap", "SOL", "USDC", "--percent", "50", "--wallet", "embedded"],
    ["candle_get_spendable_balances", "candle_swap"],
  ],
  [["swap", "ETH", "USDG", "--amount", "1"], ["candle_swap"]],
  [["swap", "SOL", "So11111111111111111111111111111111111111112", "--amount", "1"], ["candle_trade"]],
  [
    ["swap", "SOL", "0x1111111111111111111111111111111111111111", "--percent", "5"],
    ["candle_get_spendable_balances", "candle_trade"],
  ],
  [["swap", "So11111111111111111111111111111111111111112", "SOL", "--percent", "5"], ["candle_trade"]],
  [["swap", "SOL", "So11111111111111111111111111111111111111112", "--dry-run", "--amount", "1"], ["candle_quote"]],
  [["swap", "SOL", "USDC", "--dry-run", "--amount", "1"], null],
  [["swap", "SOL", "ETH", "--amount", "1"], ["candle bridge"]],
  [["swap", "usdg", "usdc", "--percent", "10", "--wallet", "cm-hood"], ["candle bridge"]],
  [["runners", "hours", "latest"], ["candle_market_intel"]],
  [["runners", "hours", "--weeks", "4"], ["candle_market_intel"]],
  [["intel", "regime", "--history"], ["candle_market_intel"]],
  [["perps", "spot", "markets"], ["candle_perps_spot_markets"]],
  [["perps", "spot", "balances"], ["candle_perps_spot_balances"]],
  [["perps", "spot", "buy"], ["candle_perps_spot_order"]],
  [["perps", "spot", "sell"], ["candle_perps_spot_order"]],
  [["perps", "spot", "cancel"], ["candle_perps_spot_cancel"]],
]

const PERPS_SPOT = ["markets", "balances", "buy", "sell", "cancel"]

function goingOf(argv: string[]): { path: string; going: Going } | undefined {
  const [word, sub, ...rest] = argv as [string, string | undefined, ...string[]]
  const routed = sub !== undefined && (ROUTED_SUBCOMMANDS[word] ?? []).includes(sub)
  return routed ? goingFor(word, sub, rest) : goingFor(word, undefined, argv.slice(1))
}

const callName = (call: GoingCall) => ("mcp" in call ? call.mcp : "cli" in call ? call.cli : call.sdk)

/** Every form a going word has: its bare form, when it has one, and each routed subcommand. */
function formsOf(word: string): string[] {
  const subs = (ROUTED_SUBCOMMANDS[word] ?? []).flatMap((sub) =>
    word === "perps" && sub === "spot" ? PERPS_SPOT.map((spot) => `spot ${spot}`) : [sub],
  )
  const bare = routedHandler([word]) !== undefined
  return [...(bare ? [word] : []), ...subs.map((sub) => `${word} ${sub}`)]
}

describe("surface roles Phase 4: every going command names an equivalent that exists", () => {
  test("each form of a going word is going, staying for its status and recovery, or staying with its reason", () => {
    const unplaced: string[] = []
    for (const word of GOING_WORDS) {
      expect(`${word}: ${ROUTED_COMMANDS.has(word)}`).toBe(`${word}: true`)
      for (const form of formsOf(word))
        if (![GOING, STAYS, STAYS_WITHOUT_EQUIVALENT].some((table) => Object.hasOwn(table, form))) unplaced.push(form)
    }
    expect(unplaced).toEqual([])
    const named = [...Object.keys(GOING), ...Object.keys(STAYS), ...Object.keys(STAYS_WITHOUT_EQUIVALENT)]
    const forms = new Set(GOING_WORDS.flatMap(formsOf))
    expect(named.filter((form) => !forms.has(form) && form !== "swap --dry-run")).toEqual([])
    expect(named.length).toBe(new Set(named).size)
  })

  test("the staying forms with no equivalent are exactly these, each with its reason", () => {
    expect(Object.keys(STAYS_WITHOUT_EQUIVALENT).sort()).toEqual([
      "data list",
      "data pull",
      "quant terms",
      "swap --dry-run",
    ])
    for (const reason of Object.values(STAYS_WITHOUT_EQUIVALENT)) expect(reason.length).toBeGreaterThan(10)
  })

  test("the forms decided by their words name these calls, and a form with none prints nothing", () => {
    for (const [argv, calls] of FORMS) {
      const found = goingOf(argv)
      expect(`${argv.join(" ")}: ${found ? found.going.use.map(callName).join(", ") : null}`).toBe(
        `${argv.join(" ")}: ${calls ? calls.join(", ") : null}`,
      )
    }
  })

  test("a form naming an agent wallet says candle mcp; the embedded form and a read do not", () => {
    const AGENT = "under candle mcp, with wallet set to the agent wallet"
    for (const [argv, agent] of [
      [["swap", "SOL", "USDC", "--amount", "1"], false],
      [["swap", "SOL", "USDC", "--amount", "1", "--wallet", "embedded"], false],
      [["swap", "SOL", "USDC", "--amount", "1", "--wallet", "main"], false],
      [["swap", "SOL", "USDC", "--amount", "1", "--wallet", "cm-sol"], true],
      [["swap", "SOL", "0x1111111111111111111111111111111111111111", "--percent", "5", "--wallet", "cm-hood"], true],
      [["swap", "SOL", "So11111111111111111111111111111111111111112", "--dry-run", "--wallet", "cm-sol"], false],
      [["launch", "--wallet", "cm-sol"], true],
      [["launch"], false],
      [["lp", "add", "pool", "--wallet", "cm-sol"], true],
      [["lp", "add", "pool", "--wallet", "embedded"], false],
      [["lp", "remove", "--wallet", "cm-sol"], true],
      [["lp", "claim", "--wallet", "cm-sol"], true],
      [["lp", "positions", "--wallet", "cm-sol"], false],
      [["perps", "close", "BTC"], true],
      [["perps", "open", "BTC", "long", "0.01"], true],
      [["perps", "open", "BTC", "long", "0.01", "--wallet", "cm-hood"], true],
      [["perps", "open", "BTC", "long", "0.01", "--wallet", "embedded"], false],
      [["perps", "modify", "--cloid", "0x1", "--price", "1", "--wallet", "main"], false],
      [["perps", "modify", "--cloid", "0x1", "--price", "1"], true],
      [["perps", "leverage", "BTC", "5", "--wallet", "cm-hood"], true],
      [["perps", "leverage", "BTC", "5", "--wallet", "embedded"], false],
      [["perps", "spot", "buy", "HYPE/USDC", "1"], true],
      [["perps", "spot", "sell", "HYPE/USDC", "1"], true],
      [["perps", "spot", "cancel", "0x1"], true],
      [["perps", "spot", "markets"], false],
      [["perps", "markets"], false],
    ] as [string[], boolean][]) {
      const found = goingOf(argv) as { path: string; going: Going }
      expect(`${argv.join(" ")}: ${goingNotice(found.path, found.going).includes(AGENT)}`).toBe(
        `${argv.join(" ")}: ${agent}`,
      )
    }
  })

  test("each MCP tool named is one candle mcp serves, with every argument named and its value allowed", async () => {
    const schemas = await mcpSchemas()
    const goings = [...Object.values(GOING), ...FORMS.flatMap(([argv]) => goingOf(argv)?.going ?? [])]
    const calls = goings.flatMap((going) => [...going.use, ...(going.code ? [going.code] : [])])
    const problems: string[] = []
    for (const call of calls) {
      if (!("mcp" in call)) continue
      const schema = schemas.get(call.mcp)
      if (!schema) {
        problems.push(`${call.mcp} is not served`)
        continue
      }
      for (const [name, value] of call.args ?? []) {
        const property = schema.properties?.[name]
        if (!property) problems.push(`${call.mcp} has no ${name}`)
        const allowed = property?.enum ?? property?.anyOf?.find((variant) => variant.enum)?.enum
        if (allowed && !value.startsWith("<") && !allowed.includes(value))
          problems.push(`${call.mcp} ${name} has no ${value}`)
      }
    }
    for (const name of AGENT_WALLET_WRITES)
      if (!schemas.get(name)?.properties?.wallet) problems.push(`${name} takes no wallet under candle mcp`)
    expect(problems).toEqual([])
  })

  test("each CLI command named stays (going.parity.test.ts checks each SDK method named)", () => {
    const calls = Object.values(GOING).flatMap((going) => [...going.use, ...(going.code ? [going.code] : [])])
    for (const call of calls) {
      if ("cli" in call) {
        const word = call.cli.replace(/^candle /, "")
        expect(`${word}: ${ROUTED_COMMANDS.has(word) && !(GOING_WORDS as readonly string[]).includes(word)}`).toBe(
          `${word}: true`,
        )
      }
    }
  })
})

describe("surface roles Phase 4: a going command runs as before, and names its replacement only after exit 0", () => {
  const HEALTH = { ok: true, computed_at: "2026-12-26T20:00:00Z", stale: false, invariants: [], failures: [] }
  /** Candle Data answers the health read with `status`, and refuses everything else. */
  const dataFetch = (status: number) =>
    (async (input: string | URL | Request) => {
      if (!new URL(String(input)).pathname.endsWith("/v1/signals/health")) throw new Error("no request is expected")
      return status === 200
        ? Response.json(HEALTH)
        : Response.json({ error: { code: "UPSTREAM", message: "Candle Data is down." } }, { status })
    }) as unknown as typeof fetch

  /** The same command run through `run`, and through its handler alone, which prints no notice. */
  async function both(argv: string[], json: boolean, doFetch: typeof fetch = noRequest) {
    const make = () => {
      const deps = testDeps()
      deps.fetch = doFetch
      return deps
    }
    const typed = make()
    const typedCode = await run(["--no-verify-account", ...(json ? ["--json"] : []), ...argv], typed)
    const direct = make()
    const routed = routedHandler(argv)
    if (!routed) throw new Error(`${argv.join(" ")} is not routed`)
    const directCode = await routed.handler(routed.args, {
      deps: direct,
      json,
      apiUrl: "https://api.candle.tv",
      verifyAccount: false,
    })
    return { typed, typedCode, direct, directCode }
  }

  for (const json of [true, false]) {
    const mode = json ? "with --json" : "without --json"
    test(`${mode}: exit 0 prints the command's own output, then the notice as the last line of stderr`, async () => {
      const { typed, typedCode, direct, directCode } = await both(["signals", "health"], json, dataFetch(200))
      expect([typedCode, directCode]).toEqual([0, 0])
      expect(typed.stdout.text).toBe(direct.stdout.text)
      expect(typed.stdout.text.length).toBeGreaterThan(0)
      const found = goingOf(["signals", "health"]) as { path: string; going: Going }
      expect(typed.stderr.text).toBe(`${direct.stderr.text}${goingNotice(found.path, found.going)}\n`)
    })

    test(`${mode}: a failed going command prints no notice, so its stderr and stdout are its own`, async () => {
      for (const [argv, doFetch] of [
        [["signals", "health"], dataFetch(503)],
        [["scan", "not-a-mint"], noRequest],
        [["swap"], noRequest],
        [["swap", "SOL", "USDC"], noRequest],
        [["intel", "regime", "--chain", "nowhere"], noRequest],
        [["lp", "add"], noRequest],
        [["launch"], noRequest],
        [["token", "forensics"], noRequest],
        [["quant", "ask"], noRequest],
        [["perps", "close", "BTC", "--bogus"], noRequest],
        [["perps", "spot", "markets", "--bogus"], noRequest],
      ] as [string[], typeof fetch][]) {
        const { typed, typedCode, direct, directCode } = await both(argv, json, doFetch)
        expect(`${argv.join(" ")}: ${typedCode}`).toBe(`${argv.join(" ")}: ${directCode}`)
        expect(typedCode).not.toBe(0)
        expect(typed.stdout.text).toBe(direct.stdout.text)
        expect(typed.stderr.text).toBe(direct.stderr.text)
        expect(typed.stderr.text).not.toContain("is being retired")
      }
    })
  }

  test("a command that runs until stopped prints the notice as it starts, before its own output", async () => {
    for (const argv of [
      ["signals", "stream", "--max-events", "1"],
      ["slices", "stream", "12", "--max-events", "1"],
    ]) {
      const { typed, typedCode, direct, directCode } = await both(argv, true)
      expect(typedCode).toBe(directCode)
      expect(typed.stdout.text).toBe(direct.stdout.text)
      const found = goingOf(argv) as { path: string; going: Going }
      expect(typed.stderr.text).toBe(`${goingNotice(found.path, found.going)}\n${direct.stderr.text}`)
    }
  })

  test("the commands that run until stopped are the four streams, each a going form", () => {
    expect([...UNTIL_STOPPED].sort()).toEqual(["signals stream", "slices stream", "stream firehose", "stream swaps"])
    for (const path of UNTIL_STOPPED) expect(Object.hasOwn(GOING, path)).toBe(true)
  })

  const stayingForms = [
    ["swap", "status", "not an id"],
    ["swap", "recover"],
    ["launch", "status"],
    ["lp", "status"],
    ["data", "pull"],
    ["quant", "terms", "--bogus"],
    ["perps", "deposit"],
    ["swap", "SOL", "USDC", "--dry-run"],
    ["bridge", "SOL", "ETH"],
  ]
  for (const argv of stayingForms)
    test(`candle ${argv.join(" ")} prints no notice`, async () => {
      const { typed, typedCode, direct, directCode } = await both(argv, true)
      expect(typed.stdout.text).toBe(direct.stdout.text)
      expect(typedCode).toBe(directCode)
      expect(typed.stderr.text).toBe(direct.stderr.text)
    })

  test("a notice names no date", () => {
    for (const [path, going] of Object.entries(GOING)) expect(goingNotice(path, going)).not.toMatch(/\d{4}|until|by /)
  })
})
