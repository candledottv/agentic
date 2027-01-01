/**
 * Surface roles 2.3: every argument an agent-wallet tool accepts reaches the command line or is
 * refused by name, never dropped. The fields come from the tools' own schemas as `candle mcp` serves
 * them, so a field added to a tool later fails here until the runner sends or refuses it.
 */
import { afterAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { AGENT_WALLET_PERPS_TOOLS, AGENT_WALLET_TOOLS, type AgentWalletTool } from "../../../mcp/src/agent-wallets"
import type { CommandContext } from "../deps"
import { createCapture, createTestDeps } from "../test-support"
import { type AgentWalletExecute, agentWalletRunner } from "./mcp-agent-wallets"
import { candleMcpClient } from "./mcp-agent-wallets.test-support"

type Args = Record<string, unknown>
type Schema = {
  type?: string | string[]
  enum?: unknown[]
  properties?: Record<string, Schema>
  required?: string[]
  anyOf?: Schema[]
  items?: Schema
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number
  $ref?: string
}
/** One field: its path, and for a field inside an object, the object variant it belongs to. */
type Leaf = { path: string; key: string; schema: Schema; parent?: { key: string; variant: Schema } }

const MINT = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"
const OTHER_MINT = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"
const POOL = "GhaxKRBqxV1ZDKQQ4ZVgb9P2tKzHqmRrTV1Yb7d6Ug9Q"
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const SOL_MINT = "So11111111111111111111111111111111111111112"
const POSITION = "2smeu2LkAy7CjBPmohNreUWrB9J49Q5EyFrCgaktMMLj"
const OTHER_POSITION = "3ZpPZxEWgWT2xYchqC7yjJWh7Bfb9oT2hUkbEiQMKMn5"

const imageDir = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "agent-wallet-fields-"))
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
await writeFile(join(imageDir, "a.png"), Uint8Array.from([...PNG, 1]))
await writeFile(join(imageDir, "b.png"), Uint8Array.from([...PNG, 2]))
afterAll(() => rm(imageDir, { recursive: true, force: true }))

/** Two valid values for each named string field; anything else gets two plain numbers as text. */
const STRINGS: Record<string, [string, string]> = {
  mint: [MINT, OTHER_MINT],
  pool: [POOL, OTHER_MINT],
  token: [USDC_MINT, SOL_MINT],
  position: [POSITION, OTHER_POSITION],
  recipient: [POSITION, OTHER_POSITION],
  snipeExempt: [POSITION, OTHER_POSITION],
  allowlist: [POSITION, OTHER_POSITION],
  amount: ["0.5", "0.25"],
  amountRaw: ["1000000", "2500000"],
  buyAmount: ["1000000", "2000000"],
  virtualQuote: ["30000000000", "40000000000"],
  threshold: ["85000000000", "95000000000"],
  maxBuyPerWalletRaw: ["1000000", "2000000"],
  devBuyMaxRaw: ["1000000", "2000000"],
  imageUrl: ["https://example.test/a.png", "https://example.test/b.png"],
  bannerUrl: ["https://example.test/c.png", "https://example.test/d.png"],
  website: ["https://example.test/", "https://example.test/other"],
  twitter: ["https://x.com/candle", "https://x.com/other"],
  telegram: ["https://t.me/candle", "https://t.me/other"],
  discord: ["https://discord.gg/candle", "https://discord.gg/other"],
  name: ["Token", "Other"],
  symbol: ["TOK", "OTH"],
  description: ["One.", "Two."],
  quoteAsset: ["USDC", "CNDL"],
  quote: ["usdc", "cndl"],
  imagePath: [join(imageDir, "a.png"), join(imageDir, "b.png")],
  bannerPath: [join(imageDir, "a.png"), join(imageDir, "b.png")],
  wallet: ["tee", "tee-2"],
  toWallet: ["hood", "hood-2"],
  clientTradeId: ["id-a", "id-b"],
  coin: ["BTC", "ETH"],
  pair: ["HYPE/USDC", "@107"],
  price: ["90000", "91000"],
  takeProfit: ["100000", "110000"],
  stopLoss: ["80000", "70000"],
  clientId: [`0x${"a".repeat(32)}`, `0x${"b".repeat(32)}`],
  cloid: [`0x${"c".repeat(32)}`, `0x${"d".repeat(32)}`],
  targetTp: [`0x${"e".repeat(32)}`, `0x${"f".repeat(32)}`],
  targetSl: [`0x${"1".repeat(32)}`, `0x${"2".repeat(32)}`],
  clientSwapId: ["id-a", "id-b"],
  clientLaunchId: ["id-a", "id-b"],
}
const NUMBERS: Record<string, [number, number]> = {
  "poolFee.startBps": [300, 400],
  "poolFee.minutes": [5, 10],
}

const BASES: Record<AgentWalletTool, Args[]> = {
  candle_trade: [
    { mint: MINT, side: "buy", amount: "0.5", wallet: "tee", clientTradeId: "id-a" },
    { mint: MINT, side: "sell", wallet: "tee", clientTradeId: "id-a" },
  ],
  candle_swap: [
    { from: "SOL", to: "USDC", amount: "0.5", wallet: "tee", clientSwapId: "id-a" },
    { from: "SOL", to: "USDC", amountRaw: "500000000", wallet: "tee", clientSwapId: "id-a" },
    { from: "SOL", to: "USDC", percent: 50, wallet: "tee", clientSwapId: "id-a" },
  ],
  candle_launch_token: [
    { name: "Token", symbol: "TOK", imageUrl: "https://example.test/a.png", clientLaunchId: "id-a", wallet: "tee" },
    {
      name: "Token",
      symbol: "TOK",
      imageUrl: "https://example.test/a.png",
      clientLaunchId: "id-a",
      wallet: "tee",
      chain: "hood",
    },
  ],
  candle_lp_add: [{ pool: POOL, token: USDC_MINT, amountRaw: "1000000", wallet: "tee", clientTradeId: "id-a" }],
  candle_lp_remove: [{ position: POSITION, wallet: "tee", clientTradeId: "id-a" }],
  candle_lp_claim: [{ position: POSITION, wallet: "tee", clientTradeId: "id-a" }],
  // submit is true by default and the CLI has no flag for it, so each base builds only (submit: false).
  candle_perps_open: [
    { coin: "BTC", side: "long", size: "0.001", clientId: `0x${"a".repeat(32)}`, wallet: "tee", submit: false },
  ],
  candle_perps_close: [{ coin: "BTC", clientId: `0x${"a".repeat(32)}`, wallet: "tee", submit: false }],
  candle_perps_cancel: [{ cloid: `0x${"c".repeat(32)}`, wallet: "tee", submit: false }],
  candle_perps_modify: [
    { cloid: `0x${"c".repeat(32)}`, price: "90000", wallet: "tee", submit: false },
    { cloid: `0x${"c".repeat(32)}`, size: "0.002", wallet: "tee", submit: false },
  ],
  candle_perps_leverage: [{ coin: "BTC", leverage: 3, wallet: "tee", submit: false }],
  candle_perps_margin: [
    { coin: "BTC", amount: "5", wallet: "tee", submit: false },
    { coin: "BTC", mode: "isolated", wallet: "tee", submit: false },
  ],
  candle_perps_tpsl: [{ coin: "BTC", wallet: "tee", submit: false }],
  candle_perps_schedule_cancel: [
    { seconds: 30, wallet: "tee", submit: false },
    { clear: true, wallet: "tee", submit: false },
  ],
  candle_perps_flatten: [{ wallet: "tee", submit: false }],
  candle_perps_spot_order: [
    { pair: "HYPE/USDC", side: "buy", size: "1", clientId: `0x${"a".repeat(32)}`, wallet: "tee", submit: false },
    { pair: "HYPE/USDC", side: "sell", size: "1", clientId: `0x${"a".repeat(32)}`, wallet: "tee", submit: false },
  ],
  candle_perps_spot_cancel: [{ cloid: `0x${"c".repeat(32)}`, wallet: "tee", submit: false }],
  candle_perps_trailing_stop: [
    { coin: "BTC", trailPct: "1.5", wallet: "tee", submit: false },
    { action: "cancel", coin: "BTC", oid: 77, wallet: "tee", submit: false },
    { coin: "BTC", wallet: "tee", submit: false },
  ],
}
/** With CANDLE_IMAGE_DIR set, a launch can name its image by path; the server uploads it first. */
const IMAGE_DIR_BASES: Args[] = [
  ...BASES.candle_launch_token,
  { name: "Token", symbol: "TOK", imagePath: join(imageDir, "a.png"), clientLaunchId: "id-a", wallet: "tee" },
]

/** Fields refused from an agent wallet every time they are set, by name. Each says why. */
const REFUSED: Partial<Record<AgentWalletTool, Record<string, string>>> = {
  candle_trade: {
    paper: "retired: the server answers PAPER_RETIRED before any tool runs",
    deferExecution: "a deferred build is the embedded wallet's; an agent wallet trade sends in one call",
    route: "skipping the DFlow race is the embedded wallet's; candle trade takes no route",
  },
  candle_launch_token: {
    check: "a check reads the embedded wallet; an agent wallet's is dryRun",
  },
  candle_lp_claim: { slippageBps: "a fee claim trades nothing, and candle lp claim takes no slippage" },
}

/** A field that takes a value or null is sampled by its value's type. */
const valueSchema = (schema: Schema): Schema => schema.anyOf?.find((variant) => variant.type !== "null") ?? schema

/** A field whose schema repeats an earlier one is listed as a reference to it, as `#/properties/<name>`. */
const resolved = (properties: Record<string, Schema>, schema: Schema): Schema => {
  const named = schema.$ref?.match(/^#\/properties\/([^/]+)$/)?.[1]
  return named && properties[named] ? { ...properties[named], ...schema, $ref: undefined } : schema
}

function leavesOf(properties: Record<string, Schema>): Leaf[] {
  return Object.entries(properties).flatMap(([key, field]): Leaf[] => {
    const schema = resolved(properties, field)
    const objects = (schema.anyOf ?? [schema]).filter((variant) => variant.properties)
    if (objects.length === 0) return [{ path: key, key, schema: valueSchema(schema) }]
    return objects.flatMap((variant) =>
      Object.entries(variant.properties ?? {}).map(([inner, innerSchema]) => ({
        path: `${key}.${inner}`,
        key: inner,
        schema: valueSchema(innerSchema),
        parent: { key, variant },
      })),
    )
  })
}

/** Two different valid values for a field. */
function samples(leaf: Leaf): [unknown, unknown] {
  const { schema } = leaf
  if (schema.enum && schema.enum.length > 1) return [schema.enum[0], schema.enum[1]]
  // A field with one valid value: the calls compared are without it and with it.
  if (schema.enum?.length === 1) return [schema.enum[0], schema.enum[0]]
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type
  if (type === "boolean" || type === undefined) return [false, true]
  if (type === "integer" || type === "number") {
    const named = NUMBERS[leaf.path]
    if (named) return named
    const low = schema.minimum ?? (schema.exclusiveMinimum ?? 0) + 1
    const high = schema.maximum ?? low + 1000
    const first = Math.min(high, low + 36)
    const second = Math.min(high, low + 40)
    return [first, second === first ? low : second]
  }
  const pair = STRINGS[leaf.key] ?? ["7", "8"]
  return type === "array" ? [[pair[0]], [pair[1]]] : pair
}

function objectDefaults(variant: Schema, parentKey: string): Args {
  return Object.fromEntries(
    (variant.required ?? []).map((key) => {
      const schema = valueSchema(variant.properties?.[key] ?? {})
      return [key, samples({ path: `${parentKey}.${key}`, key, schema })[0]]
    }),
  )
}

/** The call without the field, or with its first value, and the call with its other value. */
function variantsOf(base: Args, leaf: Leaf): [Args, Args] {
  const [first, second] = samples(leaf)
  if (!leaf.parent) {
    const present = base[leaf.path] !== undefined
    const other = present && base[leaf.path] === second ? first : second
    const { [leaf.path]: _dropped, ...without } = base
    return [present ? base : without, { ...base, [leaf.path]: other }]
  }
  const { key, variant } = leaf.parent
  const defaults = objectDefaults(variant, key)
  const required = (variant.required ?? []).includes(leaf.key)
  const context = Object.keys(defaults).length > 0 ? { ...base, [key]: defaults } : base
  return [context, { ...base, [key]: { ...defaults, [leaf.key]: required ? second : first } }]
}

/**
 * The runner as `candle mcp` builds it, its command replaced by one that prints the line it got,
 * with any file it was handed in memory (a launch's allowlist) as `path=text`.
 */
const recordArgv: AgentWalletExecute = async (_tool, argv, ctx) => {
  const files = [...(ctx.deps.memoryFiles ?? [])].map(([path, text]) => `${path}=${text}`)
  ctx.deps.stdout.write(`${JSON.stringify({ ok: true, argv: [...argv, ...files] })}\n`)
  return 0
}

/** The upload the server makes for an imagePath: a URL named for the file's bytes. */
async function withUploads<T>(work: () => Promise<T>): Promise<T> {
  const previous = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).pathname !== "/api/v1/uploads/agent-image")
      throw new Error(`unexpected ${String(input)}`)
    const digest = createHash("sha256")
      .update(init?.body as Uint8Array)
      .digest("hex")
    return Response.json({ success: true, imageUrl: `https://cdn.example.test/${digest.slice(0, 12)}.png` })
  }) as typeof fetch
  try {
    return await work()
  } finally {
    globalThis.fetch = previous
  }
}

async function startCandleMcp(env: Record<string, string>) {
  const deps = createTestDeps({
    fetch: (async () => {
      throw new Error("no request is expected while recording a command line")
    }) as unknown as typeof fetch,
    env: { CANDLE_API_KEY: "bound-key", CANDLE_SOLANA_RPC_URL: "http://localhost/rpc", ...env },
    stdout: createCapture(),
    stderr: createCapture(),
  })
  const mcp = await candleMcpClient(deps)
  if (!mcp.agentWallets) throw new Error("candle mcp handed the server no agent wallets")
  const ctx: CommandContext = { deps, json: true, apiUrl: "https://api.example.test", verifyAccount: false }
  mcp.agentWallets.runner = agentWalletRunner(ctx, recordArgv)
  return mcp
}

type Outcome = { argv: string[] } | { refusal: string }

for (const [label, env, launchBases] of [
  ["candle mcp", {}, BASES.candle_launch_token],
  ["candle mcp with CANDLE_IMAGE_DIR", { CANDLE_IMAGE_DIR: imageDir }, IMAGE_DIR_BASES],
] as const)
  describe(`2.3, under ${label}: every argument an agent-wallet tool accepts is sent or refused by name`, () => {
    for (const tool of [...AGENT_WALLET_TOOLS, ...AGENT_WALLET_PERPS_TOOLS]) {
      if (label !== "candle mcp" && tool !== "candle_launch_token") continue
      test(tool, async () => {
        const mcp = await startCandleMcp(env)
        const outcome = async (args: Args): Promise<Outcome> => {
          const answer = await withUploads(() => mcp.call(tool, args))
          const argv = answer.body.argv
          if (!answer.isError && Array.isArray(argv)) return { argv: argv as string[] }
          return { refusal: JSON.stringify(answer.body) }
        }
        try {
          const listed = (await mcp.tools()).find((entry) => entry.name === tool)
          const leaves = leavesOf((listed?.inputSchema.properties ?? {}) as Record<string, Schema>)
          const refused = REFUSED[tool] ?? {}
          const paths = new Set(leaves.map((leaf) => leaf.path))
          for (const path of Object.keys(refused)) expect(paths.has(path)).toBe(true)
          const bases = tool === "candle_launch_token" ? launchBases : BASES[tool]
          const mapped = new Set<string>()
          const refusedByName = new Map<string, number>()
          const answers = new Map<string, string[]>()
          const problems: unknown[] = []
          for (const base of bases) {
            const plain = await outcome(base)
            if (!("argv" in plain)) problems.push({ base, refused: plain.refusal })
            for (const leaf of leaves) {
              const [without, withField] = variantsOf(base, leaf)
              const [a, b] = [await outcome(without), await outcome(withField)]
              answers.set(leaf.path, [...(answers.get(leaf.path) ?? []), "argv" in b ? "sent" : b.refusal])
              if ("argv" in a && "argv" in b) {
                if (b.argv.join(" ") === a.argv.join(" ")) problems.push({ field: leaf.path, base, ignored: true })
                mapped.add(leaf.path)
              } else if ("refusal" in b && b.refusal.includes(leaf.key)) {
                refusedByName.set(leaf.path, (refusedByName.get(leaf.path) ?? 0) + 1)
              }
            }
          }
          for (const leaf of leaves) {
            const always = refused[leaf.path] !== undefined
            const everyTime = refusedByName.get(leaf.path) === bases.length
            if (mapped.has(leaf.path) === always || everyTime !== always)
              problems.push({ field: leaf.path, expected: always ? "refused" : "sent", got: answers.get(leaf.path) })
          }
          expect(problems).toEqual([])
        } finally {
          await mcp.close()
        }
      })
    }
  })
