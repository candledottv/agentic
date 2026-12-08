/**
 * `selectTradingPayer`, the payer every `--wallet` rail shares (transfer, swap, perps deposit, close-empty).
 * Over a grid of accounts, keys and names, every name selects what the rules below say, and the word
 * `embedded` (any case) selects exactly what the embedded wallet's own address on the operation's
 * chain selects, refusals included, unless a TEE wallet's own id or label is that word.
 */
import { describe, expect, test } from "bun:test"
import type { CommandContext } from "./deps"
import { createTestDeps } from "./test-support"
import { selectTradingPayer, type TradeChain, TradingError, type TradingWalletRow } from "./trading"

const SOL_EMBEDDED = "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL"
const EVM_EMBEDDED = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01"

const tee = (id: string, address: string, chain: "solana" | "evm", label?: string): TradingWalletRow => ({
  id,
  address,
  chain,
  active: true,
  allowLaunch: false,
  privyWalletId: `privy-${id}`,
  ...(label !== undefined ? { label } : {}),
})
const SOL_TEE = tee("tee-sol", "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB", "solana", "agent-one")
const SOL_TEE_2 = tee("tee-sol-2", "4Nd1mYvM6HqS8VqLFPzWx5W2sTQeXKZbLqBTdrBGTsGa", "solana", "agent-two")
const HOOD_TEE = tee("tee-hood", "0x1111111111111111111111111111111111111111", "evm", "hood-one")
const SOL_LABELLED = tee("tee-sol-word", "8pM1nYvQ6HqS8VqLFPzWx5W2sTQeXKZbLqBTdrBGTsGb", "solana", "embedded")
const HOOD_LABELLED = tee("tee-hood-word", "0x3333333333333333333333333333333333333333", "evm", "embedded")
const SOL_BY_ID = tee("embedded", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", "solana", "by-id")

const ROW_SETS: TradingWalletRow[][] = [
  [],
  [SOL_TEE],
  [HOOD_TEE],
  [SOL_TEE, HOOD_TEE],
  [SOL_TEE, SOL_TEE_2],
  [SOL_LABELLED],
  [HOOD_LABELLED],
  [SOL_TEE, SOL_LABELLED],
  [SOL_LABELLED, HOOD_LABELLED],
  [SOL_BY_ID, HOOD_TEE],
]
const WORDS = ["embedded", "Embedded", "EMBEDDED"]

interface World {
  chain: TradeChain
  rows: TradingWalletRow[]
  solana: string | undefined
  evm: string | undefined
  permission: "allowed" | "denied" | undefined
}

function* worlds(): Generator<World> {
  for (const chain of ["solana", "hood"] as const)
    for (const rows of ROW_SETS)
      for (const solana of [SOL_EMBEDDED, undefined])
        for (const evm of [EVM_EMBEDDED, undefined])
          for (const permission of ["allowed", "denied", undefined] as const)
            yield { chain, rows, solana, evm, permission }
}

function namesFor(world: World): (string | undefined)[] {
  return [
    undefined,
    ...WORDS,
    ...world.rows.flatMap((row) => [row.id, row.address, row.label]),
    SOL_TEE.address,
    HOOD_TEE.address.toUpperCase().replace("0X", "0x"),
    SOL_EMBEDDED,
    EVM_EMBEDDED,
    EVM_EMBEDDED.toLowerCase(),
    "nobody",
  ].filter((name, index, all) => all.indexOf(name) === index)
}

type Outcome = { tee: string } | { embedded: string } | { code: string; message: string; suggestion?: string }

async function select(world: World, name: string | undefined): Promise<Outcome> {
  const deps = createTestDeps({
    fetch: (async (input: string | URL | Request) => {
      if (new URL(String(input)).pathname !== "/api/v1/agent/wallets/embedded") throw new Error(`Unexpected ${input}`)
      return Response.json({
        success: true,
        wallets: {
          solana: world.solana ? { address: world.solana } : null,
          evm: world.evm ? { address: world.evm } : null,
        },
        ...(world.permission !== undefined ? { embeddedWalletPermission: world.permission } : {}),
      })
    }) as typeof fetch,
  })
  const ctx = { deps, json: true, apiUrl: "http://localhost", profile: undefined } as unknown as CommandContext
  const listing = { rows: world.rows, appId: "app", scopes: ["transfer:write"], keyPrefix: "cndl_bound" }
  try {
    const selected = await selectTradingPayer(ctx, "key", name, listing, world.chain)
    return selected.kind === "tee" ? { tee: selected.row.id } : { embedded: selected.address }
  } catch (error) {
    if (!(error instanceof TradingError)) throw error
    return {
      code: error.code,
      message: error.message,
      ...(error.suggestion !== undefined ? { suggestion: error.suggestion } : {}),
    }
  }
}

const sameAddress = (a: string, b: string) => a === b || (a.startsWith("0x") && a.toLowerCase() === b.toLowerCase())
const rowChain = (row: TradingWalletRow): TradeChain => (row.chain === "evm" ? "hood" : "solana")

/** The rules every name was selected by in CLI 0.13.78, and the word's one addition. */
function expected(world: World, name: string | undefined): { tee: string } | { embedded: string } | { code: string } {
  const on = { solana: world.solana, hood: world.evm }
  const denied = world.permission === "denied"
  const embedded = denied ? undefined : on[world.chain]
  const deniedAddress = denied ? on[world.chain] : undefined
  const onChain = world.rows.filter((row) => rowChain(row) === world.chain)
  if (name === undefined) {
    if (onChain.length === 1 && !embedded) return { tee: (onChain[0] as TradingWalletRow).id }
    if (onChain.length === 0 && embedded) return { embedded }
    if (onChain.length === 0 && deniedAddress) return { code: "EMBEDDED_WALLET_NOT_PERMITTED" }
    return { code: "PAYER_REQUIRED" }
  }
  const matches = world.rows.filter((row) => row.id === name || sameAddress(row.address, name) || row.label === name)
  if (matches.length === 1) return { tee: (matches[0] as TradingWalletRow).id }
  if (matches.length > 1) return { code: "TEE_WALLET_REQUIRED" }
  const address = WORDS.includes(name) ? on[world.chain] : name
  if (address === undefined) return { code: "AGENT_WALLET_MISSING" }
  if (embedded && sameAddress(embedded, address)) return { embedded }
  if (deniedAddress && sameAddress(deniedAddress, address)) return { code: "EMBEDDED_WALLET_NOT_PERMITTED" }
  const other = world.chain === "solana" ? on.hood : on.solana
  if (other && sameAddress(other, address)) return { code: "CHAIN_MISMATCH" }
  return { code: "TEE_WALLET_REQUIRED" }
}

const brief = (outcome: Outcome) => ("code" in outcome ? { code: outcome.code } : outcome)

describe("selectTradingPayer: one name, both ways", () => {
  test("every name in the grid selects by the rules, and the word adds only the embedded wallet", async () => {
    let checked = 0
    for (const world of worlds()) {
      for (const name of namesFor(world)) {
        expect({ world, name, outcome: brief(await select(world, name)) }).toEqual({
          world,
          name,
          outcome: expected(world, name),
        })
        checked++
      }
    }
    expect(checked).toBeGreaterThan(2000)
  })

  test("the word selects or refuses exactly as the embedded wallet's own address does, in any case", async () => {
    let compared = 0
    for (const world of worlds()) {
      const address = world.chain === "solana" ? world.solana : world.evm
      if (address === undefined) continue
      if (world.rows.some((row) => row.id === "embedded" || row.label === "embedded")) continue
      const byAddress = await select(world, address)
      for (const word of WORDS) {
        expect({ world, word, outcome: await select(world, word) }).toEqual({ world, word, outcome: byAddress })
        compared++
      }
    }
    expect(compared).toBeGreaterThan(100)
  })

  test("a TEE wallet whose own label or id is `embedded` still wins that exact name, on its own chain or the other", async () => {
    for (const chain of ["solana", "hood"] as const) {
      const world: World = {
        chain,
        rows: [SOL_TEE, SOL_LABELLED],
        solana: SOL_EMBEDDED,
        evm: EVM_EMBEDDED,
        permission: undefined,
      }
      expect(await select(world, "embedded")).toEqual({ tee: SOL_LABELLED.id })
      expect(await select({ ...world, rows: [SOL_BY_ID] }, "embedded")).toEqual({ tee: "embedded" })
      expect(await select({ ...world, rows: [SOL_LABELLED, HOOD_LABELLED] }, "embedded")).toMatchObject({
        code: "TEE_WALLET_REQUIRED",
        message: expect.stringContaining('"embedded" matches 2 TEE wallets'),
      })
    }
    const world: World = {
      chain: "solana",
      rows: [SOL_LABELLED],
      solana: SOL_EMBEDDED,
      evm: undefined,
      permission: undefined,
    }
    expect(await select(world, "Embedded")).toEqual({ embedded: SOL_EMBEDDED })
  })

  test("no embedded wallet on the operation's chain: the refusal says so and names what can pay", async () => {
    const hood: World = {
      chain: "hood",
      rows: [SOL_TEE, HOOD_TEE],
      solana: SOL_EMBEDDED,
      evm: undefined,
      permission: undefined,
    }
    expect(await select(hood, "embedded")).toEqual({
      code: "AGENT_WALLET_MISSING",
      message: `This account has no embedded Hood wallet. On Hood it can pay from: TEE hood-one (tee-hood, ${HOOD_TEE.address}).`,
    })
    expect(await select({ ...hood, rows: [SOL_TEE], permission: "denied" }, "embedded")).toEqual({
      code: "AGENT_WALLET_MISSING",
      message:
        "This account has no embedded Hood wallet, and no Hood TEE wallet on this key: create an embedded wallet in the app, or enrol a Hood TEE wallet.",
    })
  })

  test("a key denied the embedded wallet gets the address's refusal for the word, word for word", async () => {
    const world: World = {
      chain: "solana",
      rows: [SOL_TEE],
      solana: SOL_EMBEDDED,
      evm: EVM_EMBEDDED,
      permission: "denied",
    }
    const refusal = await select(world, SOL_EMBEDDED)
    expect(refusal).toMatchObject({ code: "EMBEDDED_WALLET_NOT_PERMITTED" })
    expect(await select(world, "embedded")).toEqual(refusal)
  })

  test("the other chain's embedded address keeps its chain-mismatch refusal", async () => {
    const world: World = { chain: "solana", rows: [], solana: SOL_EMBEDDED, evm: EVM_EMBEDDED, permission: undefined }
    expect(await select(world, EVM_EMBEDDED)).toMatchObject({ code: "CHAIN_MISMATCH" })
    expect(await select(world, "embedded")).toEqual({ embedded: SOL_EMBEDDED })
  })
})
