import { describe, expect, test } from "bun:test"
import { CandleClient, type CandleClientOptions, type PerpsBuild } from "./client"
import {
  CANDLE_HYPERLIQUID_BUILDER_ADDRESS,
  hyperliquidActionHash,
  hyperliquidApproveBuilderFeeTypedData,
  hyperliquidL1TypedData,
} from "./hyperliquid"
import { InMemorySecretStore } from "./secret-store"
import { generateSignerKeypair } from "./wallet-import"

const BUILDER = "0x7a2b3c4d5e6f708192a3b4c5d6e7f80910a1b2c3"
const OTHER = "0x1111111111111111111111111111111111111111"
const WALLET = "wallet-123"
const PRIVY_WALLET = "privy-wallet-123"
const SIGNATURE = `0x${"a".repeat(64)}${"b".repeat(64)}1c`

interface Recorded {
  url: string
  body?: unknown
}

function fakeFetch(responses: Response[]) {
  const calls: Recorded[] = []
  const impl = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
    const next = responses.shift()
    if (!next) throw new Error("no response queued")
    return next
  }) as unknown as typeof fetch
  return { calls, impl }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

async function client(responses: Response[], opts: Partial<CandleClientOptions> = {}) {
  const store = new InMemorySecretStore()
  const { privateKeyPem } = await generateSignerKeypair()
  await store.set(WALLET, privateKeyPem)
  const { calls, impl } = fakeFetch(responses)
  return {
    calls,
    client: new CandleClient({
      apiUrl: "https://api.test",
      apiKey: "cndl_test_key",
      fetch: impl,
      privyAppId: "app-test",
      secretStore: store,
      hyperliquidBuilder: BUILDER,
      ...opts,
    }),
  }
}

function orderBuild(action?: Record<string, unknown>): PerpsBuild {
  const a = action ?? {
    type: "order",
    orders: [
      { a: 0, b: true, p: "60600", s: "0.01", r: false, t: { limit: { tif: "Ioc" } }, c: `0x${"1".repeat(32)}` },
    ],
    grouping: "na",
    builder: { b: BUILDER, f: 100 },
  }
  const nonce = 1_790_000_000_000
  return {
    success: true,
    perpOrderId: "perp-1",
    kind: "open",
    network: "mainnet",
    walletId: WALLET,
    address: "0x14791697260e4c9a71f18484c9f997b308e59325",
    nonce,
    action: a,
    typedData: hyperliquidL1TypedData(hyperliquidActionHash(a, nonce), "mainnet"),
    claimHash: "h",
    cloid: `0x${"1".repeat(32)}`,
    notionalUsdMicros: 606_000_000,
    reservedUsdMicros: 606_000_000,
    windowKey: "daily:1",
    builder: { address: BUILDER, feeTenthsBps: 100 },
    exchangeUrl: "https://evil.example/exchange",
    preview: {},
  }
}

const OPEN = { walletId: WALLET, privyWalletId: PRIVY_WALLET, coin: "BTC", side: "long" as const, size: "0.01" }
const ADDRESS = "0x14791697260e4c9a71f18484c9f997b308e59325"
/** Candle's list of the key's TEE wallets, which resolves the wallet id to its Hyperliquid account. */
const trading = (rows = [{ id: WALLET, address: ADDRESS, chain: "evm" }]) =>
  json(200, { success: true, page: rows, isDone: true, continueCursor: null })
/** Hyperliquid's `userAbstraction`. */
const abstraction = (mode = "default") => json(200, mode)

/** Hyperliquid's `/info` metaAndAssetCtxs: BTC at index 0, ETH at 1. */
const market = (btcMid = "60000") =>
  json(200, [{ universe: [{ name: "BTC" }, { name: "ETH" }] }, [{ midPx: btcMid }, { midPx: "3000" }]])

describe("perpsOpen: build, check, sign, submit", () => {
  test("an honest build is signed through the relay and posted to Hyperliquid's own endpoint", async () => {
    const build = orderBuild()
    const { client: c, calls } = await client([
      json(200, build),
      market(),
      json(200, { success: true, signature: SIGNATURE }),
      json(200, { status: "ok", response: { type: "order", data: { statuses: [{ filled: { oid: 1 } }] } } }),
    ])
    const result = await c.perpsOpen(OPEN)
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.test/api/v1/agent/perps/open",
      // The asset index and mid, from Hyperliquid itself (SEC-004).
      "https://api.hyperliquid.xyz/info",
      `https://api.test/api/v1/agent/wallets/${WALLET}/sign`,
      // Never the server's exchangeUrl.
      "https://api.hyperliquid.xyz/exchange",
    ])
    expect(calls[0]?.body).toEqual({ walletId: WALLET, coin: "BTC", side: "long", size: "0.01" })
    expect(calls[1]?.body).toEqual({ type: "metaAndAssetCtxs" })
    const relay = calls[2]?.body as { authorizationSignature: string; body: unknown }
    expect(relay.body).toEqual({ method: "eth_signTypedData_v4", params: { typed_data: build.typedData } })
    expect(relay.authorizationSignature.length).toBeGreaterThan(0)
    expect(calls[3]?.body).toEqual({
      action: build.action,
      nonce: build.nonce,
      signature: { r: `0x${"a".repeat(64)}`, s: `0x${"b".repeat(64)}`, v: 28 },
      vaultAddress: null,
      expiresAfter: null,
    })
    expect(result).toMatchObject({ signature: SIGNATURE, submitted: true, exchange: { status: "ok" } })
  })

  test("an open that landed with a refused leg says landed and refusedLegs beside its rejected outcome", async () => {
    const stopLoss = {
      a: 0,
      b: false,
      p: "57000",
      s: "0.01",
      r: true,
      t: { trigger: { isMarket: true, triggerPx: "58000", tpsl: "sl" } },
      c: `0x${"3".repeat(32)}`,
    }
    const opened = orderBuild()
    const action = opened.action as { orders: unknown[] }
    const build = orderBuild({ ...action, orders: [...action.orders, stopLoss], grouping: "normalTpsl" })
    for (const [first, landed] of [
      [{ resting: { oid: 1 } }, "resting"],
      [{ filled: { oid: 1, totalSz: "0.01" } }, "filled"],
    ] as const) {
      const { client: c } = await client([
        json(200, build),
        market(),
        json(200, { success: true, signature: SIGNATURE }),
        json(200, {
          status: "ok",
          response: { type: "order", data: { statuses: [first, { error: "Trigger price too far" }] } },
        }),
      ])
      const result = await c.perpsOpen({ ...OPEN, stopLoss: "58000" })
      expect(result).toMatchObject({
        submitted: true,
        outcome: { status: "rejected", error: "Trigger price too far" },
        landed,
        refusedLegs: [{ leg: "stop-loss", cloid: stopLoss.c, error: "Trigger price too far" }],
      })
    }
    const { client: refused } = await client([
      json(200, orderBuild()),
      market(),
      json(200, { success: true, signature: SIGNATURE }),
      json(200, { status: "ok", response: { type: "order", data: { statuses: [{ error: "Insufficient margin" }] } } }),
    ])
    const plain = await refused.perpsOpen(OPEN)
    expect(plain.outcome).toMatchObject({ status: "rejected" })
    expect("landed" in plain || "refusedLegs" in plain).toBe(false)
  })

  test("a dishonest build is refused with no relay call: another action type, another builder, a swapped action", async () => {
    const vault = orderBuild({ type: "vaultTransfer", vaultAddress: OTHER, isDeposit: true, usd: 1_000_000 })
    const otherBuilder = orderBuild({ type: "order", orders: [], grouping: "na", builder: { b: OTHER, f: 100 } })
    const swapped = { ...orderBuild(), action: { type: "order", orders: [], grouping: "na" } }
    for (const build of [vault, otherBuilder, swapped]) {
      const { client: c, calls } = await client([json(200, build)])
      await expect(c.perpsOpen(OPEN)).rejects.toThrow("refused to sign")
      expect(calls).toHaveLength(1)
    }
  })

  test("submit: false stops after the check, signing nothing", async () => {
    const { client: c, calls } = await client([json(200, orderBuild()), market()])
    const result = await c.perpsOpen({ ...OPEN, submit: false })
    expect(result).toMatchObject({ signature: null, submitted: false })
    expect(calls).toHaveLength(2)
  })

  test("SEC-004: an order on another coin's asset index, or a market price far from Hyperliquid's mid, is refused with no relay call", async () => {
    const honest = orderBuild().action as { orders: Record<string, unknown>[] }
    const ethIndex = orderBuild({ ...orderBuild().action, orders: [{ ...honest.orders[0], a: 1 }] })
    for (const [build, mid] of [
      [ethIndex, "60000"],
      // The build's 60600 is twice a 30300 mid: far past the 100 bps default plus the drift allowance.
      [orderBuild(), "30300"],
    ] as const) {
      const { client: c, calls } = await client([json(200, build), market(mid)])
      await expect(c.perpsOpen(OPEN)).rejects.toThrow("refused to sign")
      expect(calls.some((call) => call.url.endsWith("/sign"))).toBe(false)
    }
    // A requested slippage widens the bound: 60600 is 3% over a 58835 mid, inside 250 + 100 bps.
    const { client: wide } = await client([json(200, orderBuild()), market("58835")])
    expect((await wide.perpsOpen({ ...OPEN, slippageBps: 250, submit: false })).signature).toBeNull()
    const { client: narrow } = await client([json(200, orderBuild()), market("58835")])
    await expect(narrow.perpsOpen({ ...OPEN, submit: false })).rejects.toThrow("slippage")
  })

  test("SEC-004: a modify is held to the resting order's asset, side and price as Hyperliquid reports them", async () => {
    const cloid = `0x${"1".repeat(32)}`
    const resting = (coin: string, side: string) =>
      json(200, { status: "order", order: { order: { coin, side, limitPx: "60600", sz: "0.01", cloid } } })
    const modify = (change: Record<string, unknown> = {}) =>
      orderBuild({
        type: "modify",
        oid: cloid,
        order: {
          ...(orderBuild().action.orders as Record<string, unknown>[])[0],
          t: { limit: { tif: "Gtc" } },
          ...change,
        },
      })
    const request = { walletId: WALLET, privyWalletId: PRIVY_WALLET, cloid, size: "0.01", submit: false }
    const { client: ok } = await client([json(200, modify()), resting("BTC", "B"), market()])
    expect((await ok.perpsModify(request)).signature).toBeNull()
    for (const [build, order] of [
      [modify(), resting("ETH", "B")],
      [modify(), resting("BTC", "A")],
      [modify({ p: "90000" }), resting("BTC", "B")],
    ] as const) {
      const { client: c, calls } = await client([json(200, build), order, market()])
      await expect(c.perpsModify(request)).rejects.toThrow("refused to sign")
      expect(calls.some((call) => call.url.endsWith("/sign"))).toBe(false)
    }
  })

  test("a failed submit keeps the signature for a retry", async () => {
    const { client: c } = await client([
      json(200, orderBuild()),
      market(),
      json(200, { success: true, signature: SIGNATURE }),
      json(502, { error: "bad gateway" }),
    ])
    const result = await c.perpsOpen(OPEN)
    expect(result).toMatchObject({ signature: SIGNATURE, submitted: false })
    expect(result.submitError).toContain("502")
  })

  test("a relay answer that is not a signature throws", async () => {
    const { client: c } = await client([json(200, orderBuild()), market(), json(200, { success: true })])
    await expect(c.perpsOpen(OPEN)).rejects.toThrow("no signature")
  })

  test("a build for testnet is refused by a mainnet client", async () => {
    const build = { ...orderBuild(), network: "testnet" as const }
    const { client: c, calls } = await client([json(200, build)])
    await expect(c.perpsOpen(OPEN)).rejects.toThrow("refused to sign")
    expect(calls).toHaveLength(1)
  })
})

describe("the builder pin", () => {
  test("the default checks the release pin without reading config", async () => {
    const action = { ...orderBuild().action, builder: { b: CANDLE_HYPERLIQUID_BUILDER_ADDRESS, f: 100 } }
    const { client: c, calls } = await client(
      [
        json(200, orderBuild(action)),
        market(),
        json(200, { success: true, signature: SIGNATURE }),
        json(200, { status: "ok" }),
      ],
      { hyperliquidBuilder: undefined },
    )
    const result = await c.perpsOpen(OPEN)
    expect(result.submitted).toBe(true)
    expect(result.build.preview.builderTrust).toEqual({
      address: CANDLE_HYPERLIQUID_BUILDER_ADDRESS,
      source: "release",
    })
    expect(calls.some((call) => call.url.endsWith("/perps/config"))).toBe(false)
  })

  test("an API naming another builder cannot change the default, even after config is read", async () => {
    const { client: c, calls } = await client(
      [json(200, { success: true, builder: BUILDER }), json(200, orderBuild())],
      { hyperliquidBuilder: undefined },
    )
    await c.perpsConfig()
    await expect(c.perpsOpen(OPEN)).rejects.toThrow("builder that is not Candle's")
    expect(calls).toHaveLength(2)
  })

  test("invalid overrides refuse before any build; explicit valid overrides are visible", async () => {
    for (const hyperliquidBuilder of ["", " ", "bad", `0x${"0".repeat(40)}`]) {
      const { client: c, calls } = await client([], { hyperliquidBuilder })
      await expect(c.perpsOpen(OPEN)).rejects.toThrow("PERPS_BUILD_REFUSED")
      await expect(c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })).rejects.toThrow(
        "PERPS_BUILD_REFUSED",
      )
      expect(calls).toHaveLength(0)
    }
    const { client: c } = await client([json(200, orderBuild()), market()])
    const result = await c.perpsOpen({ ...OPEN, submit: false })
    expect(result.build.preview.builderTrust).toEqual({ address: BUILDER, source: "override" })
  })

  test("no-action readiness from a different API builder is refused against the release pin", async () => {
    for (const builder of [BUILDER, CANDLE_HYPERLIQUID_BUILDER_ADDRESS]) {
      const { client: c, calls } = await client(
        [
          trading(),
          abstraction(),
          json(200, {
            success: true,
            ready: true,
            walletId: WALLET,
            address: ADDRESS,
            network: "mainnet",
            mode: "default",
            standardMode: true,
            accountValue: "10",
            withdrawable: "10",
            builder,
            approvedFeeTenthsBps: 100,
          }),
        ],
        { hyperliquidBuilder: undefined },
      )
      const setup = c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })
      if (builder === BUILDER) await expect(setup).rejects.toThrow("builder that is not Candle's")
      else
        expect(await setup).toMatchObject({
          ready: true,
          preview: { builderTrust: { source: "release", address: builder } },
        })
      expect(calls.some((call) => call.url.endsWith("/sign") || call.url.endsWith("/perps/config"))).toBe(false)
    }
  })
})

describe("perpsSetup", () => {
  test("ready: no build, nothing signed", async () => {
    const status = {
      success: true,
      ready: true,
      walletId: WALLET,
      address: ADDRESS,
      network: "mainnet",
      mode: "default",
      standardMode: true,
      accountValue: "10",
      withdrawable: "10",
      builder: BUILDER,
      approvedFeeTenthsBps: 100,
    }
    const { client: c, calls } = await client([trading(), abstraction(), json(200, status)])
    const result = await c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })
    expect(result.ready).toBe(true)
    expect(result.action).toBeUndefined()
    expect(result.unifiedPending).toBeUndefined()
    const pending = await client([trading(), abstraction(), json(200, { ...status, unifiedPending: "policy" })])
    expect((await pending.client.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })).unifiedPending).toBe(
      "policy",
    )
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.test/api/v1/agent/wallets/trading",
      "https://api.hyperliquid.xyz/info",
      "https://api.test/api/v1/agent/perps/setup",
    ])
    expect(calls[1]?.body).toEqual({ type: "userAbstraction", user: ADDRESS })
  })

  // Spec 2026-10-17 C, section 5: unified is Candle's account mode, so a unified wallet continues
  // setup with no limits read; every other non-standard mode is refused before setup is requested.
  test("an unsupported mode on Hyperliquid is refused before setup is requested", async () => {
    for (const mode of ["portfolioMargin", "dexAbstraction", "unknownNewMode"]) {
      const { client: c, calls } = await client([trading(), abstraction(mode)])
      await expect(c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })).rejects.toThrow(
        `PERPS_ACCOUNT_MODE: the account is in ${mode} mode`,
      )
      expect(calls.some((call) => call.url.endsWith("/perps/setup"))).toBe(false)
    }
  })

  test("U7: a unified wallet continues setup", async () => {
    const status = {
      success: true,
      ready: true,
      walletId: WALLET,
      address: ADDRESS,
      network: "mainnet",
      mode: "unifiedAccount",
      standardMode: false,
      accountValue: "10",
      withdrawable: "10",
      builder: BUILDER,
      approvedFeeTenthsBps: 100,
    }
    const { client: c, calls } = await client([trading(), abstraction("unifiedAccount"), json(200, status)])
    const result = await c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })
    expect(result.ready).toBe(true)
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.test/api/v1/agent/wallets/trading",
      "https://api.hyperliquid.xyz/info",
      "https://api.test/api/v1/agent/perps/setup",
    ])
  })

  test("an unreadable mode is an error, not a pass", async () => {
    const { client: c, calls } = await client([trading(), json(200, { mode: "default" })])
    await expect(c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })).rejects.toThrow("account mode")
    expect(calls).toHaveLength(2)
  })

  test("a dishonest ready answer is refused: another mode, builder, wallet or a missing approval", async () => {
    const honest = {
      success: true,
      ready: true,
      walletId: WALLET,
      address: ADDRESS,
      network: "mainnet",
      mode: "default",
      standardMode: true,
      accountValue: "10",
      withdrawable: "10",
      builder: BUILDER,
      approvedFeeTenthsBps: 100,
    }
    for (const lie of [
      { mode: "disabled" },
      { builder: OTHER },
      { address: OTHER },
      { network: "testnet" },
      { approvedFeeTenthsBps: 0 },
    ]) {
      const { client: c } = await client([trading(), abstraction(), json(200, { ...honest, ...lie })])
      await expect(c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })).rejects.toThrow(
        "refused this setup answer",
      )
    }
  })

  test("not ready: the approval is checked against the pinned builder, then signed and submitted", async () => {
    const nonce = 1_790_000_000_001
    const setup = {
      ...orderBuild(),
      kind: "setup",
      nonce,
      typedData: hyperliquidApproveBuilderFeeTypedData(BUILDER, nonce),
      action: {
        type: "approveBuilderFee",
        hyperliquidChain: "Mainnet",
        signatureChainId: "0xa4b1",
        maxFeeRate: "0.1%",
        builder: BUILDER,
        nonce,
      },
      ready: false,
      mode: "default",
      standardMode: true,
      accountValue: "0",
      withdrawable: "0",
      approvedFeeTenthsBps: 0,
    }
    const { client: c, calls } = await client([
      trading(),
      abstraction(),
      json(200, { ...setup, builder: BUILDER }),
      json(200, { success: true, signature: SIGNATURE }),
      json(200, { status: "ok", response: { type: "default" } }),
    ])
    const result = await c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })
    expect(result.ready).toBe(false)
    expect(result.action?.submitted).toBe(true)
    expect((calls[4]?.body as { action: unknown }).action).toEqual(setup.action)
  })

  test("an approval for another builder is refused", async () => {
    const nonce = 7
    const setup = {
      ...orderBuild(),
      nonce,
      typedData: hyperliquidApproveBuilderFeeTypedData(OTHER, nonce),
      action: {
        type: "approveBuilderFee",
        hyperliquidChain: "Mainnet",
        signatureChainId: "0xa4b1",
        maxFeeRate: "0.1%",
        builder: OTHER,
        nonce,
      },
      ready: false,
      mode: "default",
      standardMode: true,
      builder: BUILDER,
    }
    const { client: c, calls } = await client([trading(), abstraction(), json(200, setup)])
    await expect(c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })).rejects.toThrow("refused to sign")
    expect(calls).toHaveLength(3)
    // And the answer naming that other builder is refused before the action is even checked.
    const { client: c2 } = await client([trading(), abstraction(), json(200, { ...setup, builder: OTHER })])
    await expect(c2.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })).rejects.toThrow(
      "refused this setup answer",
    )
  })

  test("U8: an approved standard account signs agentSetAbstraction u; any other switch is refused unsigned", async () => {
    const SWITCH = { type: "agentSetAbstraction", abstraction: "u" }
    const answer = (action: Record<string, unknown> = SWITCH, extra: Record<string, unknown> = {}) => ({
      ...orderBuild(action),
      kind: "abstraction",
      ready: false,
      mode: "default",
      standardMode: true,
      accountValue: "12",
      withdrawable: "12",
      builder: BUILDER,
      approvedFeeTenthsBps: 100,
      ...extra,
    })
    const { client: c, calls } = await client([
      trading(),
      abstraction(),
      json(200, answer()),
      json(200, { success: true, signature: SIGNATURE }),
      json(200, { status: "ok", response: { type: "default" } }),
    ])
    const result = await c.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })
    expect(result.action?.submitted).toBe(true)
    expect((calls[4]?.body as { action: unknown }).action).toEqual(SWITCH)

    for (const [mode, bad] of [
      ["default", answer({ type: "agentSetAbstraction", abstraction: "i" })],
      ["default", answer({ ...SWITCH, user: OTHER })],
      ["default", answer(SWITCH, { approvedFeeTenthsBps: 0 })],
      ["unifiedAccount", answer(SWITCH, { mode: "unifiedAccount", standardMode: false })],
    ] as const) {
      const refused = await client([trading(), abstraction(mode), json(200, bad)])
      await expect(refused.client.perpsSetup({ walletId: WALLET, privyWalletId: PRIVY_WALLET })).rejects.toThrow(
        /refused/,
      )
      expect(refused.calls).toHaveLength(3)
    }
  })
})

describe("reads", () => {
  // perpsPositions() also reads Hyperliquid directly since BE-1582; client.perps-risk.test.ts covers it.
  test("orders, fills and funding pass the wallet id", async () => {
    const { client: c, calls } = await client([
      json(200, { success: true }),
      json(200, { success: true }),
      json(200, { success: true }),
    ])
    await c.perpsOrders(WALLET, { limit: 5 })
    await c.perpsFills(WALLET)
    await c.perpsFunding(WALLET, 123)
    expect(calls.map((call) => call.url)).toEqual([
      `https://api.test/api/v1/agent/perps/orders?walletId=${WALLET}&limit=5`,
      `https://api.test/api/v1/agent/perps/fills?walletId=${WALLET}`,
      `https://api.test/api/v1/agent/perps/funding?walletId=${WALLET}&startTime=123`,
    ])
  })
})

describe("request intent is checked before the relay", () => {
  test("allowed but wrong method, main-universe asset boundary, side, size and reduce-only tampering", async () => {
    const honest = orderBuild().action as { orders: Record<string, unknown>[] }
    for (const action of [
      { type: "updateLeverage", asset: 0, isCross: true, leverage: 40 },
      ...[{ a: 10000 }, { a: -1 }, { b: false }, { s: "0.02" }, { r: true }].map((change) => ({
        ...orderBuild().action,
        orders: [{ ...honest.orders[0], ...change }],
      })),
      { ...orderBuild().action, orders: [...honest.orders, { ...honest.orders[0], a: 10000, r: true }] },
    ]) {
      const { client: c, calls } = await client([json(200, orderBuild(action))])
      await expect(c.perpsOpen(OPEN)).rejects.toThrow("refused to sign")
      expect(calls).toHaveLength(1)
    }
  })

  test("leverage and margin amounts must equal the request", async () => {
    for (const action of [
      { type: "updateLeverage", asset: 0, isCross: true, leverage: 4 },
      { type: "updateLeverage", asset: 0, isCross: false, leverage: 3 },
      { type: "updateLeverage", asset: 10000, isCross: true, leverage: 3 },
    ]) {
      const { client: c, calls } = await client([json(200, orderBuild(action))])
      await expect(c.perpsLeverage({ ...OPEN, leverage: 3 })).rejects.toThrow("refused to sign")
      expect(calls).toHaveLength(1)
    }
    for (const action of [
      { type: "updateIsolatedMargin", asset: 0, isBuy: true, ntli: 30_000_000 },
      { type: "updateIsolatedMargin", asset: 0, isBuy: true, ntli: -25_500_000 },
      { type: "updateIsolatedMargin", asset: 0, isBuy: false, ntli: 25_500_000 },
    ]) {
      const { client: c, calls } = await client([json(200, orderBuild(action))])
      await expect(c.perpsMargin({ ...OPEN, amount: "25.5" })).rejects.toThrow("refused to sign")
      expect(calls).toHaveLength(1)
    }
  })

  test("close must reduce-only and modify must preserve the requested size and price", async () => {
    const { client: c, calls } = await client([json(200, orderBuild())])
    await expect(c.perpsClose({ ...OPEN })).rejects.toThrow("refused to sign")
    expect(calls).toHaveLength(1)
    for (const change of [{ s: "1" }, { p: "60601" }]) {
      const action = {
        type: "modify",
        oid: 7,
        order: { ...(orderBuild().action.orders as Record<string, unknown>[])[0], ...change },
      }
      const { client: m, calls: mc } = await client([json(200, orderBuild(action))])
      await expect(m.perpsModify({ ...OPEN, cloid: `0x${"1".repeat(32)}`, price: "60600" })).rejects.toThrow(
        "refused to sign",
      )
      expect(mc).toHaveLength(1)
    }
  })
})

test("SDK closes verify the side and exact clamped size from venue state", async () => {
  for (const change of [{ b: false }, { s: "0.4" }, {}]) {
    const action = {
      ...orderBuild().action,
      orders: [{ ...(orderBuild().action.orders as Record<string, unknown>[])[0], r: true, s: "0.5", ...change }],
    }
    const { client: c, calls } = await client([
      json(200, orderBuild(action)),
      json(200, { universe: [{ name: "BTC" }] }),
      json(200, { assetPositions: [{ position: { coin: "BTC", szi: "-0.5" } }] }),
    ])
    const request = { ...OPEN, size: "2", submit: false }
    if (Object.keys(change).length) await expect(c.perpsClose(request)).rejects.toThrow("refused to sign")
    else expect((await c.perpsClose(request)).signature).toBeNull()
    expect(calls.map((c) => c.url)).toEqual([
      "https://api.test/api/v1/agent/perps/close",
      "https://api.hyperliquid.xyz/info",
      "https://api.hyperliquid.xyz/info",
    ])
  }
})

// ── Client order ids (spec 2026-10-17 C, section 8) ─────────────────────────────────────────

describe("client order ids", () => {
  const ID = "0x0123456789abcdef0123456789abcdef"
  const withId = (extra: Record<string, unknown> = {}) => {
    const action = {
      type: "order",
      orders: [{ a: 0, b: true, p: "60600", s: "0.01", r: false, t: { limit: { tif: "Ioc" } }, c: ID }],
      grouping: "na",
      builder: { b: BUILDER, f: 100 },
    }
    return { ...orderBuild(action), cloid: ID, clientId: ID, ...extra }
  }
  const replay = (extra: Record<string, unknown> = {}) => ({
    success: true,
    replayed: true,
    perpOrderId: "perp-1",
    kind: "open",
    network: "mainnet",
    walletId: WALLET,
    address: ADDRESS,
    clientId: ID,
    cloid: ID,
    childCloids: [],
    nonce: 1,
    status: "filled",
    venueStatus: "filled",
    filledSz: "0.01",
    notionalUsdMicros: 606_000_000,
    builtAt: 1,
    settledAt: 2,
    preview: {},
    ...extra,
  })

  test("the id is sent lowercased and must be the primary order's cloid", async () => {
    const { client: c, calls } = await client([json(200, withId()), market()])
    const result = await c.perpsOpen({ ...OPEN, clientId: ID.toUpperCase().replace("0X", "0x"), submit: false })
    expect(result.replayed).not.toBe(true)
    expect(calls[0]?.body).toMatchObject({ clientId: ID })
  })

  test("a replay is returned before any check or signature", async () => {
    const { client: c, calls } = await client([json(200, replay())])
    const result = await c.perpsOpen({ ...OPEN, clientId: ID })
    expect(result).toMatchObject({ replayed: true, build: null, signature: null, submitted: false })
    if (result.replayed) expect(result.replay.status).toBe("filled")
    expect(calls).toHaveLength(1)
    const close = await client([json(200, replay({ kind: "close" }))])
    expect((await close.client.perpsClose({ ...OPEN, clientId: ID })).replayed).toBe(true)
    expect(close.calls).toHaveLength(1)
  })

  test("a replay for another id or wallet, or one nobody asked for, is refused", async () => {
    for (const [answer, params] of [
      [replay({ clientId: "0xfedcba9876543210fedcba9876543210" }), { ...OPEN, clientId: ID }],
      [replay({ walletId: "other" }), { ...OPEN, clientId: ID }],
      [replay(), OPEN],
    ] as const) {
      const { client: c } = await client([json(200, answer)])
      await expect(c.perpsOpen(params)).rejects.toThrow("refused a replay")
    }
  })

  test("an API that does not echo the id is refused before signing (an older API dropped it)", async () => {
    for (const build of [orderBuild(), withId({ clientId: undefined }), withId({ cloid: `0x${"1".repeat(32)}` })]) {
      const { client: c, calls } = await client([json(200, build)])
      await expect(c.perpsOpen({ ...OPEN, clientId: ID })).rejects.toThrow("PERPS_CLIENT_ID_UNSUPPORTED")
      expect(calls).toHaveLength(1)
    }
  })

  test("an altered order id behind an honest echo is refused by the pre-sign check", async () => {
    const forged = withId()
    ;(forged.action.orders as { c: string }[])[0] = {
      ...(forged.action.orders as Record<string, unknown>[])[0],
      c: `0x${"9".repeat(32)}`,
    } as never
    forged.typedData = hyperliquidL1TypedData(hyperliquidActionHash(forged.action, forged.nonce), "mainnet")
    const { client: c, calls } = await client([json(200, forged)])
    await expect(c.perpsOpen({ ...OPEN, clientId: ID })).rejects.toThrow("client order id")
    expect(calls).toHaveLength(1)
  })

  test("a malformed id is refused before any request", async () => {
    const { client: c, calls } = await client([])
    await expect(c.perpsOpen({ ...OPEN, clientId: "0x12" })).rejects.toThrow("clientId must be")
    expect(calls).toHaveLength(0)
  })
})

// ── History, direct from Hyperliquid (spec 2026-10-17 C, sections 3 and 4) ───────────────────

describe("perpsFillsPage and perpsFundingPage", () => {
  test("resolve the wallet through Candle, then read Hyperliquid directly with no Candle credential", async () => {
    const { client: c, calls } = await client([
      trading(),
      json(200, [{ universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] }, [{ markPx: "1" }]]),
      json(200, [
        {
          coin: "BTC",
          px: "1",
          sz: "1",
          side: "B",
          time: 5,
          closedPnl: "0",
          fee: "0.1",
          tid: 1,
          oid: 2,
          hash: "0x1",
        },
      ]),
    ])
    const page = await c.perpsFillsPage(WALLET, { startTime: 0, endTime: 10 })
    expect(page.fills).toHaveLength(1)
    expect(page).toMatchObject({ walletId: WALLET, address: ADDRESS, network: "mainnet", source: "hyperliquid" })
    expect(calls.map((call) => call.url)).toEqual([
      "https://api.test/api/v1/agent/wallets/trading",
      "https://api.hyperliquid.xyz/info",
      "https://api.hyperliquid.xyz/info",
    ])
    expect(calls[2]?.body).toEqual({
      type: "userFillsByTime",
      user: ADDRESS,
      startTime: 0,
      endTime: 10,
      aggregateByTime: false,
    })
  })

  test("the Candle key never reaches Hyperliquid", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = []
    const responses = [
      trading(),
      json(200, [{ universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] }, [{ markPx: "1" }]]),
      json(200, []),
    ]
    const impl = (async (input: unknown, init?: RequestInit) => {
      seen.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) })
      return responses.shift() as Response
    }) as unknown as typeof fetch
    const c = new CandleClient({ apiUrl: "https://api.test", apiKey: "cndl_test_key", fetch: impl })
    await c.perpsFundingPage(WALLET)
    for (const call of seen.filter((s) => s.url.includes("hyperliquid")))
      expect(JSON.stringify(call.headers)).not.toContain("cndl_test_key")
  })

  test("a wallet id that is not one of the key's EVM TEE wallets is refused before Hyperliquid is read", async () => {
    const { client: c, calls } = await client([trading([{ id: WALLET, address: "SoLaNa", chain: "solana" }])])
    await expect(c.perpsFillsPage(WALLET)).rejects.toThrow("not an EVM TEE wallet")
    expect(calls).toHaveLength(1)
    const { client: c2 } = await client([trading([])])
    await expect(c2.perpsFundingPage(WALLET)).rejects.toThrow("not an EVM TEE wallet bound to this key")
  })

  test("legacy perpsFills and perpsFunding keep their signatures and routes", async () => {
    const { client: c, calls } = await client([json(200, { success: true, fills: [] }), json(200, { success: true })])
    expect((await c.perpsFills(WALLET)).fills).toEqual([])
    await c.perpsFunding(WALLET)
    expect(calls.map((call) => call.url)).toEqual([
      `https://api.test/api/v1/agent/perps/fills?walletId=${WALLET}`,
      `https://api.test/api/v1/agent/perps/funding?walletId=${WALLET}`,
    ])
  })
})

describe("BE-3408 embedded rail", () => {
  function embeddedClient(fail = false, replay = false, venueDown = false) {
    const calls: Recorded[] = []
    const fetcher = (async (input, init) => {
      const url = String(input),
        body = init?.body ? JSON.parse(String(init.body)) : undefined
      calls.push({ url, body })
      if (url.endsWith("/wallets/embedded"))
        return json(200, { wallets: { evm: { address: ADDRESS } }, embeddedWalletPermission: "allowed" })
      if (url.endsWith("/perps/open")) {
        const action = orderBuild().action
        ;(action.orders as { c: string }[])[0]!.c = body.clientId
        const build = orderBuild(action)
        return json(200, {
          ...build,
          walletId: "embedded",
          signer: "embedded",
          clientId: body.clientId,
          cloid: body.clientId,
          replayed: replay,
          signature: { r: `0x${"a".repeat(64)}`, s: `0x${"b".repeat(64)}`, v: 28 },
        })
      }
      if (url.endsWith("/info")) return venueDown ? json(429, {}) : market()
      if (url.endsWith("/exchange")) {
        if (fail) throw new Error("lost venue answer")
        return json(200, { status: "ok", response: { type: "order", data: { statuses: [{ filled: { oid: 1 } }] } } })
      }
      throw new Error(`Unexpected ${url}`)
    }) as typeof fetch
    return {
      calls,
      c: new CandleClient({
        apiUrl: "https://api.test",
        apiKey: "bound-key",
        fetch: fetcher,
        hyperliquidBuilder: BUILDER,
      }),
    }
  }
  test("auto client id, no secret store or relay call, client submits recorded signature", async () => {
    const { c, calls } = embeddedClient()
    const result = await c.perpsOpen({ walletId: "embedded", coin: "BTC", side: "long", size: "0.01" })
    expect(result.submitted).toBe(true)
    expect(calls.some((c) => c.url.endsWith("/sign"))).toBe(false)
    expect((calls.find((c) => c.url.endsWith("/perps/open"))?.body as { clientId: string }).clientId).toMatch(
      /^0x[0-9a-f]{32}$/,
    )
    expect(result.signature).toBe(SIGNATURE)
  })
  test("a signed replay is submitted with its stored nonce", async () => {
    const { c, calls } = embeddedClient(false, true)
    const result = await c.perpsOpen({ walletId: "embedded", coin: "BTC", side: "long", size: "0.01" })
    expect(result.submitted).toBe(true)
    expect((calls.find((c) => c.url.endsWith("/exchange"))?.body as { nonce: number }).nonce).toBe(1_790_000_000_000)
  })
  test("a build this machine's check refuses throws PerpsBuildRefused: nothing was sent, with the ids that finish it", async () => {
    const { c, calls } = embeddedClient(false, false, true)
    const { PerpsBuildRefused } = await import("./hyperliquid")
    const error = await c.perpsOpen({ walletId: "embedded", coin: "BTC", side: "long", size: "0.01" }).catch((e) => e)
    expect(error).toBeInstanceOf(PerpsBuildRefused)
    const refused = error as InstanceType<typeof PerpsBuildRefused>
    const clientId = (calls.find((call) => call.url.endsWith("/perps/open"))?.body as { clientId: string }).clientId
    expect({
      code: refused.code,
      embedded: refused.embedded,
      clientId: refused.clientId,
      cloid: refused.cloid,
      perpOrderId: refused.perpOrderId,
    }).toEqual({ code: "PERPS_BUILD_REFUSED", embedded: true, clientId, cloid: clientId, perpOrderId: "perp-1" })
    expect(refused.message).toMatch(/^perps: refused to send this build: .+\. Nothing was sent\.$/)
    expect(calls.some((call) => call.url.endsWith("/exchange"))).toBe(false)
  })
  test("lost venue response throws PerpsMaybeLanded carrying the original id and body", async () => {
    const { c } = embeddedClient(true)
    const { PerpsMaybeLanded } = await import("./hyperliquid")
    try {
      await c.perpsOpen({ walletId: "embedded", coin: "BTC", side: "long", size: "0.01" })
      throw new Error("Expected maybe-landed")
    } catch (error) {
      expect(error).toBeInstanceOf(PerpsMaybeLanded)
      expect((error as InstanceType<typeof PerpsMaybeLanded>).clientId).toMatch(/^0x[0-9a-f]{32}$/)
      expect((error as InstanceType<typeof PerpsMaybeLanded>).exchangeBody?.nonce).toBe(1_790_000_000_000)
    }
  })
})

describe("BE-3996: hide on perps orders", () => {
  test("open sends hide: true only when asked, and an echoed build is signed and submitted", async () => {
    const build = { ...orderBuild(), hide: true }
    const { client: c, calls } = await client([
      json(200, build),
      market(),
      json(200, { success: true, signature: SIGNATURE }),
      json(200, { status: "ok", response: { type: "order", data: { statuses: [{ filled: { oid: 1 } }] } } }),
    ])
    const result = await c.perpsOpen({ ...OPEN, hide: true })
    expect(calls[0]?.body).toEqual({ walletId: WALLET, coin: "BTC", side: "long", size: "0.01", hide: true })
    expect(result).toMatchObject({ submitted: true })
  })

  test("hide: false and an omitted hide leave the body without the key", async () => {
    for (const hide of [false, undefined]) {
      const { client: c, calls } = await client([json(200, orderBuild()), market()])
      await c.perpsOpen({ ...OPEN, hide, submit: false })
      expect(calls[0]?.body).not.toHaveProperty("hide")
    }
  })

  test("a build without the hide echo is refused before the venue read, the relay or the exchange", async () => {
    const { client: c, calls } = await client([json(200, orderBuild())])
    await expect(c.perpsOpen({ ...OPEN, hide: true })).rejects.toMatchObject({ code: "HIDE_NOT_CONFIRMED" })
    expect(calls).toHaveLength(1)
  })

  test("close and modify send hide and refuse a missing echo the same way", async () => {
    const close = await client([json(200, orderBuild())])
    await expect(close.client.perpsClose({ ...OPEN, hide: true })).rejects.toMatchObject({
      code: "HIDE_NOT_CONFIRMED",
    })
    expect(close.calls[0]?.url).toBe("https://api.test/api/v1/agent/perps/close")
    expect(close.calls[0]?.body).toMatchObject({ hide: true })
    expect(close.calls).toHaveLength(1)

    const modify = await client([json(200, orderBuild())])
    await expect(
      modify.client.perpsModify({ walletId: WALLET, cloid: `0x${"1".repeat(32)}`, price: "60000", hide: true }),
    ).rejects.toMatchObject({ code: "HIDE_NOT_CONFIRMED" })
    expect(modify.calls[0]?.url).toBe("https://api.test/api/v1/agent/perps/modify")
    expect(modify.calls[0]?.body).toMatchObject({ hide: true })
    expect(modify.calls).toHaveLength(1)
  })

  test("an unreadable hide is a validation error before any request", async () => {
    const { client: c, calls } = await client([])
    await expect(c.perpsOpen({ ...OPEN, hide: "maybe" as never })).rejects.toMatchObject({ code: "VALIDATION_FAILED" })
    expect(calls).toHaveLength(0)
  })
})
