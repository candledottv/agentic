import { describe, expect, test } from "bun:test"
import { AGENT_WALLET_PERPS_TOOLS, AGENT_WALLET_TOOLS } from "../../mcp/src/agent-wallets"
import { PROFILE_EDIT_TOOL_NAMES, TOOL_NAMES } from "../../mcp/src/tools"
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
  KEYLESS_ONLY,
  REMOVED,
  REMOVED_WORDS,
  removedFor,
  STAYS,
  STAYS_WITHOUT_EQUIVALENT,
} from "./going"
import { ROUTED_COMMANDS, ROUTED_SUBCOMMANDS, routedHandler, run } from "./index"
import { createCapture, createTestDeps } from "./test-support"

type Schema = { properties?: Record<string, { enum?: unknown[]; anyOf?: { enum?: unknown[] }[] }> }
type Captured = Deps & { stdout: { text: string }; stderr: { text: string } }

const noRequest = (async () => {
  throw new Error("no request is expected")
}) as unknown as typeof fetch

function testDeps(env: Record<string, string> = { CANDLE_API_KEY: "cndl_live_going" }): Captured {
  return createTestDeps({
    fetch: noRequest,
    env: { CANDLE_SOLANA_RPC_URL: "http://localhost/rpc", ...env },
    stdout: createCapture(),
    stderr: createCapture(),
  }) as Captured
}

/** Deps that record every field a command reads: a removed form may read only stdout and stderr. */
function recorded() {
  const deps = testDeps()
  const touched = new Set<string>()
  const proxy = new Proxy(deps, {
    get(target, key, receiver) {
      if (typeof key === "string") touched.add(key)
      return Reflect.get(target, key, receiver)
    },
  })
  return { deps: proxy, text: deps, touched }
}

const callName = (call: GoingCall) => ("mcp" in call ? call.mcp : "cli" in call ? call.cli : call.sdk)

const PERPS_SPOT = ["markets", "balances", "buy", "sell", "cancel"]

/** Every routed form a going word has: its bare form, when it has one, and each routed subcommand. */
function formsOf(word: string): string[] {
  const subs = (ROUTED_SUBCOMMANDS[word] ?? []).flatMap((sub) =>
    word === "perps" && sub === "spot" ? PERPS_SPOT.map((spot) => `spot ${spot}`) : [sub],
  )
  const bare = routedHandler([word]) !== undefined
  return [...(bare ? [word] : []), ...subs.map((sub) => `${word} ${sub}`)]
}

/** Each removed form as typed, with the path its answer names. */
const REMOVED_FORMS: [string[], string][] = [
  ...Object.keys(REMOVED)
    .filter((path) => !KEYLESS_ONLY.has(path))
    .map((path): [string[], string] => [path.split(" "), path]),
  ...[...REMOVED_WORDS].flatMap((word): [string[], string][] => [
    [[word], word],
    [[word, "not-a-subcommand", "--limit", "5"], word],
    [["help", word], word],
  ]),
  [["swap", "SOL", "USDC", "--amount", "1", "--wallet", "cm-sol"], "swap"],
  [["swap", "SOL", "So11111111111111111111111111111111111111112", "--dry-run", "--amount", "1"], "swap"],
  [["swap", "SOL", "ETH", "--amount", "1"], "swap"],
  [["swap", "SOL", "ETH", "--amount", "1", "--wallet", "embedded"], "swap"],
  [["swap", "ETH", "USDC", "--percent", "50", "--wallet", "cm-hood"], "swap"],
  [["launch", "--check"], "launch"],
  [["launch", "--dry-run", "--wallet", "cm-sol"], "launch"],
  [["perps", "open", "BTC", "long", "0.01", "--no-submit"], "perps open"],
  [["launch", "--name", "Token", "--symbol", "TOK"], "launch"],
  [["perps", "open", "BTC", "long", "0.01", "--wallet", "cm-hood"], "perps open"],
  [["perps", "spot", "buy", "HYPE/USDC", "1"], "perps spot buy"],
  [["runners", "hours", "2026-12-01T16"], "runners hours"],
  [["intel", "regime", "--history"], "intel regime"],
  [["lab", "replay", "get", "job-1"], "lab replay"],
  [["lab", "replay", "cancel", "job-1"], "lab replay"],
  [["signals", "scorecard", "--daily"], "signals scorecard"],
  [["signals", "scorecard", "--date", "2026-12-01"], "signals scorecard"],
  [["lp", "add", "pool", "--amount", "1"], "lp add"],
  [["quant", "ask", "what moved"], "quant ask"],
]

/** The ways one form is typed: each must give the same answer. */
const SPELLINGS: ((argv: string[]) => string[])[] = [
  (argv) => argv,
  (argv) => [...argv, "--help"],
  (argv) => [...argv, "-h"],
  (argv) => ["candle", ...argv],
  (argv) => ["--profile", "canary-max", ...argv],
  (argv) => ["--api-url", "http://127.0.0.1:9", "--no-verify-account", ...argv],
]

/** The removed form `argv` names and its replacement, read the way `run` reads it. */
function removedOf(argv: string[]): { path: string; going: Going } | undefined {
  if (argv[0] === "help") return removedFor(argv[1] as string, undefined, [])
  const [word, sub, ...rest] = argv as [string, string | undefined, ...string[]]
  if (word === "swap" || word === "launch") return removedFor(word, undefined, argv.slice(1))
  return removedFor(word, sub, rest) ?? removedFor(word, undefined, argv.slice(1))
}

async function answer(argv: string[]) {
  const { deps, text, touched } = recorded()
  const code = await run(argv, deps)
  return { code, stdout: text.stdout.text, stderr: text.stderr.text, touched: [...touched] }
}

describe("surface roles Phase 5: every routed form of a going word is placed", () => {
  test("a removed word is not routed, and each routed form of a going word stays, runs with its notice, or runs only without a key", () => {
    const unplaced: string[] = []
    for (const word of GOING_WORDS) {
      expect(`${word}: ${ROUTED_COMMANDS.has(word)}`).toBe(`${word}: ${!REMOVED_WORDS.has(word)}`)
      for (const form of formsOf(word))
        if (
          !KEYLESS_ONLY.has(form) &&
          !Object.hasOwn(REMOVED, form) &&
          ![GOING, STAYS, STAYS_WITHOUT_EQUIVALENT].some((table) => Object.hasOwn(table, form))
        )
          unplaced.push(form)
    }
    expect(unplaced).toEqual([])
  })

  test("a removed form is no route of its own: only swap's bare form and perps spot route on, for what stays", () => {
    const routed = new Set(GOING_WORDS.flatMap(formsOf))
    const stillRouted = Object.keys(REMOVED).filter((path) => routed.has(path) && !KEYLESS_ONLY.has(path))
    expect(stillRouted.sort()).toEqual(["perps spot buy", "perps spot markets", "perps spot sell", "swap"])
    for (const word of REMOVED_WORDS) expect(GOING_WORDS as readonly string[]).toContain(word)
    for (const path of Object.keys(REMOVED))
      expect(GOING_WORDS as readonly string[]).toContain(path.split(" ")[0] as string)
  })

  test("each form is named once, and every form that runs is one a going word routes", () => {
    const running = [...Object.keys(GOING), ...Object.keys(STAYS), ...Object.keys(STAYS_WITHOUT_EQUIVALENT)]
    const named = [...Object.keys(REMOVED), ...running]
    expect(named.length).toBe(new Set(named).size)
    const forms = new Set(GOING_WORDS.flatMap(formsOf))
    expect(running.filter((form) => !forms.has(form) && form !== "swap --dry-run")).toEqual([])
    for (const path of KEYLESS_ONLY)
      expect(`${path}: ${forms.has(path) && Object.hasOwn(REMOVED, path)}`).toBe(`${path}: true`)
  })

  test("the forms that still run with the notice finish or shrink what is open", () => {
    expect(Object.keys(GOING).sort()).toEqual(["lp claim", "lp remove", "perps close", "perps spot cancel"])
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
})

describe("surface roles Phase 5: a removed form answers from argv alone", () => {
  test("every removed form, however typed, exits 1 naming its replacement, reading nothing but stdout and stderr", async () => {
    const problems: unknown[] = []
    for (const [argv, path] of REMOVED_FORMS) {
      const json = await answer(["--json", ...argv])
      const failure = JSON.parse(json.stdout) as { ok: boolean; code: string; message: string; replacement: string }
      const found = removedOf(argv)
      const names = found?.going.use.map(callName) ?? []
      if (found?.path !== path || names.length === 0) problems.push({ argv, found })
      if (
        json.code !== 1 ||
        json.stderr !== "" ||
        json.touched.some((key) => key !== "stdout") ||
        failure.ok !== false ||
        failure.code !== "COMMAND_REMOVED" ||
        !failure.message.startsWith(`candle ${path} has been removed. Instead, `) ||
        !failure.message.includes(failure.replacement) ||
        names.some((name) => !failure.replacement.includes(name)) ||
        Object.keys(failure).sort().join() !== "code,message,ok,replacement"
      )
        problems.push({ argv, json })
      const helpScreen = argv.length === 1 && ROUTED_COMMANDS.has(argv[0] as string)
      for (const spell of SPELLINGS) {
        const typed = spell(argv)
        if (helpScreen && typed.some((arg) => arg === "--help" || arg === "-h")) continue
        const human = await answer(typed)
        if (human.code !== 1 || human.stdout !== "" || human.stderr !== `${failure.message}\n`)
          problems.push({ typed, human })
        if (human.touched.some((key) => key !== "stderr")) problems.push({ typed, touched: human.touched })
        const jsonTyped = await answer(["--json", ...typed])
        if (jsonTyped.code !== 1 || jsonTyped.stdout !== json.stdout) problems.push({ typed, jsonTyped })
      }
    }
    expect(problems).toEqual([])
  })

  test("swap and launch typed alone with --help are their help screen, which shows what still runs", async () => {
    for (const word of ["swap", "launch"]) {
      const typed = testDeps()
      const asked = testDeps()
      expect(await run([word, "--help"], typed)).toBe(0)
      expect(await run(["help", word], asked)).toBe(0)
      expect(typed.stdout.text).toBe(asked.stdout.text)
      expect(typed.stdout.text).toContain(`candle ${word} status`)
    }
  })

  test("these answers, word for word", async () => {
    for (const [argv, line] of [
      [
        ["swap", "SOL", "USDC", "--amount", "1"],
        "candle swap has been removed. Instead, use the MCP tool candle_swap; from a TEE wallet, the same under candle mcp, with wallet set to it. candle help swap shows what still runs.",
      ],
      [
        ["swap", "SOL", "USDC", "--amount", "1", "--wallet", "embedded"],
        "candle swap has been removed. Instead, use the MCP tool candle_swap. candle help swap shows what still runs.",
      ],
      [
        ["swap", "SOL", "USDC", "--amount", "1", "--wallet", "cm-sol"],
        "candle swap has been removed. Instead, use the MCP tool candle_swap under candle mcp, with wallet set to the agent wallet. candle help swap shows what still runs.",
      ],
      [
        ["swap", "SOL", "ETH", "--amount", "1"],
        "candle swap has been removed. Instead, use the MCP tool candle_swap; from a TEE wallet, use candle bridge. candle help swap shows what still runs.",
      ],
      [
        ["swap", "SOL", "ETH", "--amount", "1", "--wallet", "embedded"],
        "candle swap has been removed. Instead, use the MCP tool candle_swap. candle help swap shows what still runs.",
      ],
      [
        ["swap", "USDG", "USDC", "--amount", "1", "--wallet", "main"],
        "candle swap has been removed. Instead, use the MCP tool candle_swap. candle help swap shows what still runs.",
      ],
      [
        ["swap", "SOL", "ETH", "--amount", "1", "--wallet", "cm-sol"],
        "candle swap has been removed. Instead, use candle bridge. candle help swap shows what still runs.",
      ],
      [
        ["swap", "SOL", "ETH", "--percent", "50"],
        "candle swap has been removed. Instead, call the MCP tool candle_get_spendable_balances, then candle_swap with an amount worked out from that balance; from a TEE wallet, use candle bridge. candle help swap shows what still runs.",
      ],
      [
        ["swap", "SOL", "ETH", "--percent", "50", "--wallet", "Embedded"],
        "candle swap has been removed. Instead, call the MCP tool candle_get_spendable_balances, then candle_swap with an amount worked out from that balance. candle help swap shows what still runs.",
      ],
      [
        ["launch", "--name", "Token", "--symbol", "TOK", "--wallet", "embedded", "--check"],
        "candle launch has been removed. Instead, use the MCP tool candle_launch_token with check true. candle help launch shows what still runs.",
      ],
      [
        ["launch", "--name", "Token", "--symbol", "TOK", "--wallet", "cm-sol", "--dry-run"],
        "candle launch has been removed. Instead, use the MCP tool candle_launch_token with dryRun true under candle mcp, with wallet set to the agent wallet. candle help launch shows what still runs.",
      ],
      [
        ["launch"],
        "candle launch has been removed. Instead, use the MCP tool candle_launch_token. candle help launch shows what still runs.",
      ],
      [
        ["launch", "--name", "Token", "--symbol", "TOK", "--wallet", "cm-sol", "--banner", "/tmp/banner.png"],
        "candle launch has been removed. Instead, use the MCP tool candle_launch_token under candle mcp, with wallet set to the agent wallet; a local image or banner file is imagePath or bannerPath, inside the directory CANDLE_IMAGE_DIR names in candle mcp's environment. candle help launch shows what still runs.",
      ],
      [
        ["launch", "--name", "Token", "--symbol", "TOK", "--image", "/tmp/logo.png", "--dry-run"],
        "candle launch has been removed. Instead, use the MCP tool candle_launch_token with dryRun true; a local image or banner file is imagePath or bannerPath, inside the directory CANDLE_IMAGE_DIR names in candle mcp's environment. candle help launch shows what still runs.",
      ],
      [
        ["launch", "--name", "Token", "--symbol", "TOK", "--banner", "https://example.test/banner.png"],
        "candle launch has been removed. Instead, use the MCP tool candle_launch_token. candle help launch shows what still runs.",
      ],
      [
        ["launch", "--wallet", "cm-sol", "--image", "/tmp/logo.png", "--dry-run"],
        "candle launch has been removed. Instead, use the MCP tool candle_launch_token with dryRun true under candle mcp, with wallet set to the agent wallet. candle help launch shows what still runs.",
      ],
      [
        ["perps", "open", "BTC", "long", "0.01"],
        "candle perps open has been removed. Instead, use the MCP tool candle_perps_open under candle mcp, with wallet set to the agent wallet; from the embedded wallet, the same with wallet left out.",
      ],
      [
        ["perps", "open", "BTC", "long", "0.01", "--wallet", "cm-hood"],
        "candle perps open has been removed. Instead, use the MCP tool candle_perps_open under candle mcp, with wallet set to the agent wallet.",
      ],
      [
        ["perps", "leverage", "BTC", "5", "--wallet", "embedded", "--no-submit"],
        "candle perps leverage has been removed. Instead, use the MCP tool candle_perps_leverage with submit false.",
      ],
      [
        ["perps", "open", "BTC", "long", "0.01", "--wallet", "embedded"],
        "candle perps open has been removed. Instead, use the MCP tool candle_perps_open.",
      ],
      [
        ["signals", "health"],
        "candle signals health has been removed. Instead, use the MCP tool candle_signals with mode health.",
      ],
      [
        ["signals"],
        "candle signals has been removed. Instead, use the MCP tools candle_signals, candle_signal_records, candle_signal_record and candle_signal_catalog, or in code the SDK's createHaccClient().",
      ],
      [
        ["stream", "swaps"],
        "candle stream swaps has been removed. Instead, use the MCP tool candle_recent_swaps, or in code the SDK's createCandleDataClient().swaps.stream().",
      ],
      [
        ["help", "monitor"],
        "candle monitor has been removed. Instead, use the MCP tool candle_wallet_monitor with action list.",
      ],
      [
        ["quant", "ask", "hi"],
        "candle quant ask has been removed. Instead, use the SDK's createQuantKeyClient().sendTurn(), then events().",
      ],
      [
        ["token", "clusters", "mint"],
        "candle token clusters has been removed. Instead, use the MCP tool candle_token_clusters.",
      ],
      [
        ["lab", "replay", "cancel", "job-1"],
        "candle lab replay has been removed. Instead, use the MCP tool candle_lab_replay_cancel.",
      ],
      [
        ["lab", "replay", "get", "job-1"],
        "candle lab replay has been removed. Instead, use the MCP tool candle_lab_replay_result.",
      ],
      [
        ["signals", "scorecard", "--daily"],
        "candle signals scorecard has been removed. Instead, use the MCP tool candle_signal_scorecard.",
      ],
    ] as [string[], string][]) {
      const { code, stderr } = await answer(argv)
      expect(`${code} ${stderr}`).toBe(`1 ${line}\n`)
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
      [["perps", "open", "BTC", "long", "0.01"], true],
      [["perps", "open", "BTC", "long", "0.01", "--wallet", "cm-hood"], true],
      [["perps", "open", "BTC", "long", "0.01", "--wallet", "embedded"], false],
      [["perps", "modify", "--cloid", "0x1", "--price", "1", "--wallet", "main"], false],
      [["perps", "modify", "--cloid", "0x1", "--price", "1"], true],
      [["perps", "leverage", "BTC", "5", "--wallet", "cm-hood"], true],
      [["perps", "leverage", "BTC", "5", "--wallet", "embedded"], false],
      [["perps", "spot", "buy", "HYPE/USDC", "1"], true],
      [["perps", "spot", "sell", "HYPE/USDC", "1"], true],
      [["perps", "spot", "markets"], false],
      [["perps", "markets"], false],
    ] as [string[], boolean][]) {
      const found = removedOf(argv) as { path: string; going: Going }
      expect(`${argv.join(" ")}: ${goingNotice(found.path, found.going).includes(AGENT)}`).toBe(
        `${argv.join(" ")}: ${agent}`,
      )
    }
    for (const [argv, agent] of [
      [["lp", "remove", "--wallet", "cm-sol"], true],
      [["lp", "claim", "--wallet", "embedded"], false],
      [["perps", "close", "BTC"], true],
      [["perps", "close", "BTC", "--wallet", "embedded"], false],
      [["perps", "spot", "cancel", "0x1"], true],
    ] as [string[], boolean][]) {
      const [word, sub, ...rest] = argv as [string, string, ...string[]]
      const found = goingFor(word, sub, rest) as { path: string; going: Going }
      expect(`${argv.join(" ")}: ${goingNotice(found.path, found.going).includes(AGENT)}`).toBe(
        `${argv.join(" ")}: ${agent}`,
      )
    }
  })

  test("with a Candle key, the paid lookups are removed before any request; the answer says a keyless call still runs", async () => {
    for (const [argv, path] of [
      [["token", "forensics", "So11111111111111111111111111111111111111112"], "token forensics"],
      [["token", "vamp-candidates", "--limit", "5"], "token vamp-candidates"],
    ] as [string[], string][]) {
      for (const json of [false, true]) {
        const deps = testDeps()
        let requests = 0
        deps.fetch = (async () => {
          requests++
          throw new Error("no request is expected")
        }) as unknown as typeof fetch
        const code = await run([...(json ? ["--json"] : []), ...argv], deps)
        const line = `candle ${path} no longer runs with a Candle key. Instead, use the MCP tool ${(REMOVED[path]?.use[0] as { mcp: string }).mcp}, which needs a Candle key. Without a key it still runs, paid per use.`
        expect([code, requests]).toEqual([1, 0])
        if (json)
          expect(JSON.parse(deps.stdout.text)).toMatchObject({ ok: false, code: "COMMAND_REMOVED", message: line })
        else expect(deps.stderr.text).toBe(`${line}\n`)
      }
    }
  })
})

describe("surface roles Phase 5: candle mcp keeps every tool and every agent-wallet write", () => {
  test("candle mcp serves every tool the MCP package registers (tools.test.ts pins that list)", async () => {
    const mcp = await candleMcpClient(testDeps())
    try {
      const served = (await mcp.tools()).map((tool) => tool.name).sort()
      const upFront = TOOL_NAMES.filter((name) => !(PROFILE_EDIT_TOOL_NAMES as readonly string[]).includes(name))
      expect(served).toEqual([...upFront].sort())
      expect(served.length).toBe(131)
    } finally {
      await mcp.close()
    }
  })

  test("the agent-wallet tools candle mcp runs with this CLI's commands are these sixteen", () => {
    expect([...AGENT_WALLET_TOOLS, ...AGENT_WALLET_PERPS_TOOLS].sort()).toEqual([
      "candle_launch_token",
      "candle_lp_add",
      "candle_lp_claim",
      "candle_lp_remove",
      "candle_perps_cancel",
      "candle_perps_close",
      "candle_perps_flatten",
      "candle_perps_leverage",
      "candle_perps_modify",
      "candle_perps_open",
      "candle_perps_schedule_cancel",
      "candle_perps_spot_cancel",
      "candle_perps_spot_order",
      "candle_perps_tpsl",
      "candle_swap",
      "candle_trade",
    ])
    for (const name of AGENT_WALLET_WRITES)
      expect((AGENT_WALLET_TOOLS as readonly string[]).concat(AGENT_WALLET_PERPS_TOOLS)).toContain(name)
  })
})

describe("surface roles Phase 5: every replacement named exists", () => {
  /** Every replacement any answer or notice can name. */
  function allGoings(): Going[] {
    const forms = REMOVED_FORMS.flatMap(([argv]) => removedOf(argv)?.going ?? [])
    return [...Object.values(REMOVED), ...Object.values(GOING), ...forms]
  }

  test("each MCP tool named is one candle mcp serves, with every argument named and its value allowed", async () => {
    const mcp = await candleMcpClient(testDeps())
    const schemas = new Map((await mcp.tools()).map((tool) => [tool.name, tool.inputSchema as Schema]))
    await mcp.close()
    const calls = allGoings().flatMap((going) => [...going.use, ...(going.code ? [going.code] : [])])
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
    const calls = allGoings().flatMap((going) => [
      ...going.use,
      ...(going.code ? [going.code] : []),
      ...(typeof going.otherWallet === "object" ? [going.otherWallet] : []),
    ])
    const cli = calls.flatMap((call) => ("cli" in call ? [call.cli.replace(/^candle /, "")] : []))
    expect(cli.length).toBeGreaterThan(0)
    for (const word of cli)
      expect(`${word}: ${ROUTED_COMMANDS.has(word) && !(GOING_WORDS as readonly string[]).includes(word)}`).toBe(
        `${word}: true`,
      )
  })
})

describe("surface roles Phase 5: what stays runs as before", () => {
  /** The same command run through `run`, and through its handler alone, which prints no notice. */
  async function both(argv: string[], json: boolean, env?: Record<string, string>) {
    const typed = testDeps(env)
    const typedCode = await run(["--no-verify-account", ...(json ? ["--json"] : []), ...argv], typed)
    const direct = testDeps(env)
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

  const STAYING: [string[], Record<string, string>?][] = [
    [["swap", "status", "not an id"]],
    [["swap", "recover"]],
    [["swap", "cancel"]],
    [["swap", "receipt"]],
    [["swap", "SOL", "USDC", "--dry-run"]],
    [["launch", "status"]],
    [["lp", "status"]],
    [["lp", "positions", "extra"]],
    [["perps", "spot", "balances", "extra"]],
    [["perps", "spot", "balances", "--wallet", "embedded"]],
    [["data", "list", "--bogus"]],
    [["data", "pull"]],
    [["quant", "terms", "--bogus"]],
    [["bridge", "SOL", "ETH"]],
    [["perps", "deposit"]],
    [["perps", "withdraw"]],
    [["perps", "cancel"]],
    [["perps", "tpsl"]],
    [["perps", "schedule-cancel", "--bogus"]],
    [["perps", "flatten", "--bogus"]],
    [["perps", "margin"]],
    [["perps", "reduce-only", "--bogus"]],
    [["token", "about"]],
    [["token", "exit"]],
    [["token", "forensics"], {}],
    [["token", "vamp-candidates", "--limit", "0"], {}],
  ]
  for (const [argv, env] of STAYING)
    for (const json of [true, false])
      test(`candle ${argv.join(" ")}${json ? " --json" : ""}${env ? " with no key" : ""} runs as its handler does, with no notice`, async () => {
        const { typed, typedCode, direct, directCode } = await both(argv, json, env)
        expect(typedCode).toBe(directCode)
        expect(typed.stdout.text).toBe(direct.stdout.text)
        expect(typed.stderr.text).toBe(direct.stderr.text)
        expect(`${typed.stdout.text}${typed.stderr.text}`).not.toContain("has been removed")
      })

  test("a failed command that still runs with the notice prints no notice", async () => {
    for (const argv of [
      ["perps", "close", "BTC", "--bogus"],
      ["perps", "spot", "cancel", "--bogus"],
      ["lp", "remove"],
      ["lp", "claim"],
    ]) {
      for (const json of [true, false]) {
        const { typed, typedCode, direct, directCode } = await both(argv, json)
        expect(`${argv.join(" ")}: ${typedCode}`).toBe(`${argv.join(" ")}: ${directCode}`)
        expect(typedCode).not.toBe(0)
        expect(typed.stdout.text).toBe(direct.stdout.text)
        expect(typed.stderr.text).toBe(direct.stderr.text)
      }
    }
  })

  test("a notice names no date", () => {
    for (const [path, going] of Object.entries(GOING)) expect(goingNotice(path, going)).not.toMatch(/\d{4}|until|by /)
  })
})

describe("surface roles Phase 5: a form with no --wallet names what each kind of wallet calls", () => {
  test("the notices of the forms that still run say the same", () => {
    for (const [argv, line] of [
      [
        ["lp", "remove", "pos", "--percent", "100"],
        "Notice: candle lp remove is being retired. Instead, use the MCP tool candle_lp_remove; from a TEE wallet, the same under candle mcp, with wallet set to it. This command still works for now.",
      ],
      [
        ["lp", "claim", "pos", "--wallet", "embedded"],
        "Notice: candle lp claim is being retired. Instead, use the MCP tool candle_lp_claim. This command still works for now.",
      ],
      [
        ["perps", "close", "BTC"],
        "Notice: candle perps close is being retired. Instead, use the MCP tool candle_perps_close under candle mcp, with wallet set to the agent wallet; from the embedded wallet, the same with wallet left out. This command still works for now.",
      ],
      [
        ["perps", "spot", "cancel", "0x1"],
        "Notice: candle perps spot cancel is being retired. Instead, use the MCP tool candle_perps_spot_cancel under candle mcp, with wallet set to the agent wallet. This command still works for now.",
      ],
    ] as [string[], string][]) {
      const [word, sub, ...rest] = argv as [string, string, ...string[]]
      const found = goingFor(word, sub, rest) as { path: string; going: Going }
      expect(goingNotice(found.path, found.going)).toBe(line)
    }
  })
})
