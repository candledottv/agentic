import { afterEach, describe, expect, test } from "bun:test"
import { generateKeyPairSync, verify } from "node:crypto"
import { readdirSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { base58 } from "@scure/base"
import { agentWalletSwapNext } from "../../../mcp/src/agent-wallets"
import { canonicalAuthorizationPayloadBytes } from "../../../sdk/src/authorization-signature"
import { humanText } from "../human-output.test-support"
import { runRetired as run } from "../retired-commands.test-support"
import { pemToStoredSigner } from "../secret-store"
import { type SolanaScenario, scenarioRpcResult, swapScenario, tokenApprove } from "../solana-verify.fixtures"
import { createCapture, createFakeConfigStore, createFakeStore, createTestDeps } from "../test-support"
import { authorizationSignature, BASES, rawAmount } from "../trading"
import { callThroughCandleMcp, candleMcpClient } from "./mcp-agent-wallets.test-support"
import { swapJsonResult } from "./swap"

type SwapBuild = Parameters<typeof swapScenario>[0]
/** A build's asset as the verifier names it: SOL, or a mint. */
const solanaAsset = (asset: string) => (asset === "SOL" ? "SOL" : (BASES[asset]?.mint ?? asset))

const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
const mint = "7ZL9FvkpCMgdvzfoMSYZSuCXLCYN25dfgtDXej1BBJaB"
/** The account's embedded (main) Solana wallet, distinct from the TEE wallet's address. */
const embedded = "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL"
const signed = Buffer.concat([Buffer.from([1]), Buffer.alloc(64, 5), Buffer.alloc(40)]).toString("base64")
const signature = base58.encode(Buffer.alloc(64, 5))
/** BE-1283: what POST /uploads/agent-image answers, and the smallest file that sniffs as a PNG. */
const hostedImage = "https://ipfs.candle.test/ipfs/bafyimage"
const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])
const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
async function fixture(
  opts: {
    active?: boolean
    allowLaunch?: boolean
    scopes?: string[]
    risks?: unknown[]
    prompt?: string
    failure?: string
    venue?: string
    quoteAsset?: string
    /** BE-249: drop the TEE wallet, so the account's only payer is its embedded one. */
    teeWallets?: number
    /** BE-249: no embedded wallet on the account at all. */
    noEmbedded?: boolean
    /** BE-249: an API that predates /execute -- the shape a stale deployment answers with. */
    noExecuteRoute?: boolean
    /** BE-249: what a deferred build hands back. Defaults to the deferred (built) shape. */
    mainBuildStatus?: string
    /** BE-355 (T10, T11): RPC methods that always answer HTTP 429. */
    rpcRateLimit?: string[]
    /** BE-355: run as acting profile `work` instead of pre-profile mode. */
    profile?: boolean
    /** BE-500: `teeReadiness` on GET /keys/self/limits. Absent by default, as an older API answers. */
    readiness?: unknown
    /** BE-505: the body POST /agent/swap/submit answers with. Defaults to one without `settlement`. */
    swapBuildError?: Record<string, unknown>
    swapBuildStatus?: number
    swapSubmitError?: Record<string, unknown>
    /** BE-1397: a Candle error the token trade's /execute (after the build) or /submit answers. */
    tradeExecuteError?: Record<string, unknown>
    tradeSubmitError?: Record<string, unknown>
    waitSentResponse?: boolean
    swapJob?: Record<string, unknown>
    swapSubmit?: unknown
    /** BE-503: `embeddedWalletPermission` on GET /wallets/embedded. Absent by default (an older API). */
    embeddedPermission?: "allowed" | "denied"
    /** BE-869: a Candle error POST /launch/self/build answers instead of a transaction. */
    launchBuildError?: Record<string, unknown>
    /** BE-1283: a Candle error POST /uploads/agent-image answers instead of a URL, until cleared. */
    uploadError?: { code: string; message: string } | null
    /** BE-3673: an API that predates `hide`: it accepts the body and never echoes `hide: true`. */
    noHideEcho?: boolean
    /** SEC-003: the transaction a Solana build returns and the chain it simulates against. Honest by default. */
    scenario?: (honest: SwapBuild) => SolanaScenario
  } = {},
) {
  let scenario: SolanaScenario | undefined
  const dir = await mkdtemp(join(tmpdir(), "candle-trade-"))
  folders.push(dir)
  /** `claims` is how many operation ids this machine had claimed when the request was made. */
  const calls: {
    path: string
    body: Record<string, unknown>
    headers: Headers
    claims: number
    search: string
    bytes?: Uint8Array
  }[] = []
  const claims = () => {
    try {
      return readdirSync(join(dir, "operations")).length
    } catch {
      return 0
    }
  }
  let built = false
  const builtIds = new Set<string>()
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    // An image upload's body is the file's bytes, not JSON.
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined
    calls.push({
      path,
      body,
      search: new URL(String(input)).search,
      bytes: init?.body instanceof Uint8Array ? init.body : undefined,
      headers: new Headers(init?.headers),
      claims: claims(),
    })
    const ok = (value: unknown) => Response.json(value)
    if (opts.failure === path) throw new Error("lost response")
    if (path === "/api/v1/uploads/agent-image")
      return opts.uploadError
        ? Response.json({ success: false, error: opts.uploadError }, { status: 429 })
        : ok({ success: true, imageUrl: hostedImage })
    if (path.includes("/jobs/"))
      return opts.swapJob
        ? path.includes("/agent/swap/jobs/")
          ? ok({ success: true, job: opts.swapJob })
          : Response.json({ error: { code: "JOB_NOT_FOUND", message: "not found" } }, { status: 404 })
        : built && (builtIds.size === 0 || builtIds.has(decodeURIComponent(path.split("/").pop() ?? "")))
          ? ok({ success: true, job: { status: "built" } })
          : Response.json({ error: { code: "JOB_NOT_FOUND", message: "not found" } }, { status: 404 })
    if (path === "/api/v1/agent/wallets/trading")
      return ok({
        scopes: opts.scopes ?? ["swap:write", "launch:write"],
        privyAppId: "app",
        page: Array.from({ length: opts.teeWallets ?? 1 }, (_unused, index) => ({
          id: index === 0 ? "wallet" : `wallet-${index}`,
          address: index === 0 ? mint : `${index}`.repeat(32),
          label: index === 0 ? "tee" : `tee-${index}`,
          chain: "solana",
          active: opts.active ?? true,
          allowLaunch: opts.allowLaunch ?? true,
          privyWalletId: "privy",
        })),
        isDone: true,
      })
    if (path === "/api/v1/agent/wallets/embedded")
      return ok({
        success: true,
        wallets: { solana: opts.noEmbedded ? null : { address: embedded }, evm: null },
        ...(opts.embeddedPermission !== undefined ? { embeddedWalletPermission: opts.embeddedPermission } : {}),
      })
    if (path === "/api/v1/agent/keys/self/limits")
      return ok({
        success: true,
        keyLimits: null,
        ...(opts.readiness !== undefined ? { teeReadiness: opts.readiness } : {}),
      })
    if (path === "/api/v1/trade/agent/execute") {
      if (opts.noExecuteRoute) return new Response("404 Not Found", { status: 404 })
      // The support probe: no row for this id yet, so the real route answers JOB_NOT_FOUND. A
      // second call, after a build, is the execution itself.
      if (built && opts.tradeExecuteError) return Response.json({ error: opts.tradeExecuteError }, { status: 500 })
      return built
        ? ok({ success: true, status: "executed", signature })
        : Response.json({ error: { code: "JOB_NOT_FOUND", message: "not found" } }, { status: 404 })
    }
    if (path.endsWith("/build")) {
      if (path === "/api/v1/agent/swap/build" && opts.swapBuildError)
        return Response.json({ error: opts.swapBuildError }, { status: opts.swapBuildStatus ?? 400 })
      if (path.includes("launch") && opts.launchBuildError)
        return Response.json({ success: false, error: opts.launchBuildError }, { status: 400 })
      built = true
      if (typeof body?.clientTradeId === "string") builtIds.add(body.clientTradeId)
      const echo = body?.hide === true && !opts.noHideEcho ? { hide: true } : {}
      if (path.includes("launch"))
        return ok({ success: true, transaction: "unsigned", maxDebitLamports: "30000000", expiresAt: 10000, ...echo })
      const quote = {
        status: "built",
        swapId: "server-swap",
        recipient: body?.payer?.type === "main" ? embedded : mint,
        minOutRaw: "123456",
        fee: { bps: 50, feeRaw: "5000" },
        expiresAt: 10000,
        venue: opts.venue ?? "jupiter",
        priceImpactPct: "0.1",
        tokenRisks: opts.risks ?? [],
        transactionsBase64: ["unsigned"],
      }
      const main = body?.payer?.type === "main"
      if (!main) {
        // SEC-003: a TEE build is a real transaction that pays `amountRaw` and receives the minimum.
        const quoteSide = solanaAsset(String(body.quoteAsset ?? "").toUpperCase())
        const [spend, receive] = path.includes("trade/agent")
          ? body.side === "buy"
            ? [quoteSide, String(body.mint)]
            : [String(body.mint), quoteSide]
          : [solanaAsset(String(body.from)), solanaAsset(String(body.to))]
        scenario = (opts.scenario ?? swapScenario)({
          wallet: mint,
          spend,
          spendRaw: BigInt(body.amountRaw),
          receive,
          receiveRaw: BigInt(quote.minOutRaw),
        })
        quote.transactionsBase64 = [scenario.transaction]
      }
      return path.includes("trade/agent")
        ? ok({
            ...quote,
            ...echo,
            ...(main && opts.mainBuildStatus ? { status: opts.mainBuildStatus } : {}),
            chain: "solana",
            walletAddress: main ? embedded : mint,
            artifacts: {
              ...quote,
              quoteAsset: opts.quoteAsset ?? body.quoteAsset,
              transactionBase64: quote.transactionsBase64[0],
            },
          })
        : ok({ success: true, payload: quote, ...echo })
    }
    if (path.endsWith("/sign")) return ok({ signedTransaction: signed, encoding: "base64" })
    if (path === "/api/v1/agent/swap/submit" && opts.swapSubmitError)
      return Response.json({ error: opts.swapSubmitError }, { status: 400 })
    if (path === "/api/v1/agent/swap/submit" && opts.swapSubmit !== undefined) return ok(opts.swapSubmit)
    if (path === "/api/v1/trade/agent/submit" && opts.tradeSubmitError)
      return Response.json({ error: opts.tradeSubmitError }, { status: 500 })
    if (path === "/api/v1/trade/agent/submit" && opts.waitSentResponse) {
      return Response.json({ success: true, status: "broadcast", chain: "solana", signature }, { status: 202 })
    }
    if (path.endsWith("/submit") || path.endsWith("/confirm"))
      return ok({ success: true, status: "executed", signature })
    if (path === "/rpc") {
      if (opts.rpcRateLimit?.includes(body.method)) return new Response("rate limited", { status: 429 })
      const read = scenario && scenarioRpcResult(scenario, body.method, body.params)
      if (read !== undefined) return ok({ jsonrpc: "2.0", id: 1, result: read })
      const result =
        body.method === "getTokenSupply"
          ? { value: { decimals: 6 } }
          : body.method === "getTokenAccountsByOwner"
            ? {
                value: [
                  {
                    pubkey: "ata",
                    account: {
                      owner: body.params[1].programId,
                      data: {
                        parsed: {
                          info: { mint, tokenAmount: { amount: "1000000", decimals: 6 }, state: "initialized" },
                        },
                      },
                    },
                  },
                ],
              }
            : body.method === "getBalance"
              ? { value: 2000000000 }
              : signature
      return ok({ jsonrpc: "2.0", id: 1, result })
    }
    throw new Error(`Unexpected ${path}`)
  }) as typeof fetch
  const stdout = createCapture(),
    stderr = createCapture()
  const deps = createTestDeps({
    fetch: fetcher,
    env: { CANDLE_CONFIG_DIR: dir, CANDLE_API_KEY: "bound-key", CANDLE_SOLANA_RPC_URL: "http://localhost/rpc" },
    store: createFakeStore({ wallet_signer_wallet: pemToStoredSigner(pem) }),
    stdout,
    stderr,
    promptLine: async () => opts.prompt ?? "y",
    ...(opts.profile ? createFakeConfigStore({ profiles: { work: {} }, activeProfile: "work" }) : {}),
  })
  return {
    deps,
    calls,
    stdout,
    stderr,
    setBuilt: () => {
      built = true
    },
    /** BE-1283: writes a file beside the config and returns its path. */
    file: async (name: string, bytes: Uint8Array) => {
      const path = join(dir, name)
      await writeFile(path, bytes)
      return path
    },
    opts,
  }
}
const swapArgs = [
  "swap",
  "SOL",
  "USDC",
  "--amount",
  "0.25",
  "--wallet",
  "tee",
  "--client-trade-id",
  "test-1",
  "--yes",
  "--json",
]
const launchArgs = [
  "launch",
  "--name",
  "Token",
  "--symbol",
  "TOK",
  "--image-url",
  "https://example.test/image.png",
  "--wallet",
  "tee",
  "--client-trade-id",
  "launch-1",
  "--yes",
  "--json",
]

describe("TEE CLI trading", () => {
  test("base pair uses swap build, bound-key relay and submit, with exact decimal amount and one JSON result", async () => {
    const f = await fixture()
    expect(await run(swapArgs, f.deps)).toBe(0)
    expect(f.calls.find((call) => call.path.endsWith("swap/build"))?.body).toMatchObject({
      amountRaw: "250000000",
      clientTradeId: "test-1",
      payer: { type: "linked", linkedWalletId: "wallet" },
    })
    expect(f.calls.find((call) => call.path.endsWith("swap/submit"))?.body).toMatchObject({
      clientTradeId: "test-1",
      swapId: "server-swap",
    })
    // Every Candle call carries the bound key; the Solana RPC (SEC-003's simulation) carries none.
    expect(
      f.calls.filter((call) => call.path !== "/rpc").every((call) => call.headers.get("x-api-key") === "bound-key"),
    ).toBe(true)
    expect(f.calls.filter((call) => call.path === "/rpc").some((call) => call.headers.has("x-api-key"))).toBe(false)
    expect(JSON.parse(f.stdout.text).quote).toMatchObject({ venue: "jupiter", minimumReceived: "0.123456 USDC" })
    expect(humanText(f.stderr.text)).toContain(humanText("Tier fee: 50 bps"))
    expect(humanText(f.stderr.text)).toContain(humanText("Price impact: 0.1%"))
  })
  for (const venue of ["curve", "jupiter", "dflow"])
    test(`token rail displays ${venue} and R5 warnings before sign`, async () => {
      const f = await fixture({
        venue,
        risks: [{ mint, kind: "permanent_delegate", message: "Issuer can move or burn tokens." }],
      })
      expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", "tee", "--yes", "--json"], f.deps)).toBe(0)
      const build = f.calls.find((call) => call.path.endsWith("trade/agent/build"))
      expect(build?.body).toMatchObject({ mint, side: "buy", quoteAsset: "sol" })
      expect(humanText(f.stderr.text)).toContain(humanText("Issuer can move or burn tokens."))
      expect(JSON.parse(f.stdout.text).quote.venue).toBe(venue)
    })
  test("percentage sell sums classic and Token-2022 holdings in raw units", async () => {
    const f = await fixture()
    expect(await run(["swap", mint, "SOL", "--percent", "12.5", "--wallet", "tee", "--yes"], f.deps)).toBe(0)
    expect(f.calls.find((call) => call.path.endsWith("trade/agent/build"))?.body).toMatchObject({
      side: "sell",
      amountRaw: "250000",
    })
    expect(f.calls.filter((call) => call.body?.method === "getTokenAccountsByOwner")).toHaveLength(2)
  })
  test("a server-selected settlement asset cannot silently replace the requested pair", async () => {
    const f = await fixture({ quoteAsset: "usdc" })
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", "tee", "--yes"], f.deps)).toBe(1)
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
  })
  test("curve sell minimum received is net of the appended tier fee", async () => {
    const f = await fixture({ venue: "curve" })
    expect(await run(["swap", mint, "SOL", "--amount", "1", "--wallet", "tee", "--yes", "--json"], f.deps)).toBe(0)
    expect(JSON.parse(f.stdout.text).quote.minimumReceivedRaw).toBe("118456")
  })
  describe("SEC-003: a TEE build is decoded and simulated before the relay signs it", () => {
    const stranger = "8pM1nYvQ6HqS8VqLFPzWx5W2sTQeXKZbLqBTdrBGTsGb"
    const tampered: [string, (honest: SwapBuild) => ReturnType<typeof swapScenario>, string][] = [
      [
        "spends more than confirmed",
        (honest) => swapScenario({ ...honest, spendRaw: honest.spendRaw * 2n }),
        "more than the 1000005000 confirmed",
      ],
      ["delivers a different mint", (honest) => swapScenario({ ...honest, receive: embedded }), "less than the 123456"],
      [
        "adds an Approve",
        (honest) => swapScenario({ ...honest, extra: [tokenApprove(embedded, stranger, honest.wallet, 10n ** 12n)] }),
        "approves a delegate",
      ],
    ]
    for (const [what, build, reason] of tampered)
      test(`a token buy whose build ${what} is refused, and nothing is signed`, async () => {
        const f = await fixture({ scenario: build })
        expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", "tee", "--yes", "--json"], f.deps)).toBe(1)
        const failure = JSON.parse(f.stdout.text)
        expect(failure.code).toBe("INVALID_RESPONSE")
        expect(failure.message).toContain(reason)
        expect(failure.message).toContain("nothing was signed.")
        expect(f.calls.some((call) => /\/(sign|submit)$/.test(call.path))).toBe(false)
      })
    test("a base swap whose build pays someone else's account is refused", async () => {
      const f = await fixture({ scenario: (honest) => swapScenario({ ...honest, receiveRaw: 0n }) })
      expect(await run(swapArgs, f.deps)).toBe(1)
      expect(humanText(JSON.parse(f.stdout.text).message)).toContain(humanText("receive 0 raw"))
      expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
    })
    test("a Jupiter sell that delivers less than the minimum shown is refused, even by less than the fee", async () => {
      // The quote shows 123456 and the platform fee (5000) is already inside the swap, so the wallet
      // must receive all of 123456; a floor lowered by the fee would let 118456 through.
      // USDC out: a SOL receive carries the network-fee allowance, which would hide a 1000 shortfall.
      const f = await fixture({ scenario: (honest) => swapScenario({ ...honest, receiveRaw: 123456n - 1000n }) })
      expect(await run(["swap", mint, "USDC", "--amount", "1", "--wallet", "tee", "--yes", "--json"], f.deps)).toBe(1)
      const failure = JSON.parse(f.stdout.text)
      expect(failure.code).toBe("INVALID_RESPONSE")
      expect(failure.message).toContain("less than the 123456 confirmed")
      expect(f.calls.some((call) => /\/(sign|submit)$/.test(call.path))).toBe(false)
    })
    test("a base swap that delivers less than the minimum shown is refused", async () => {
      const f = await fixture({ scenario: (honest) => swapScenario({ ...honest, receiveRaw: 123456n - 1000n }) })
      expect(await run(swapArgs, f.deps)).toBe(1)
      expect(humanText(JSON.parse(f.stdout.text).message)).toContain(humanText("less than the 123456 confirmed"))
      expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
    })
    test("the honest build is simulated over the wallet's RPC, then signed", async () => {
      const f = await fixture()
      expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", "tee", "--yes", "--json"], f.deps)).toBe(0)
      const methods = f.calls.filter((call) => call.path === "/rpc").map((call) => call.body?.method)
      expect(methods).toContain("simulateTransaction")
      const simulated = f.calls.findIndex((call) => call.body?.method === "simulateTransaction")
      expect(simulated).toBeLessThan(f.calls.findIndex((call) => call.path.endsWith("/sign")))
    })
  })
  describe("BE-3673: --hide", () => {
    const tokenArgs = ["swap", "SOL", mint, "--amount", "1", "--wallet", "tee", "--yes", "--json"]
    test("a hidden token trade sends hide: true on the build, says so before the confirm, and proceeds on the echo", async () => {
      const f = await fixture()
      expect(await run([...tokenArgs, "--hide"], f.deps)).toBe(0)
      expect(f.calls.find((call) => call.path.endsWith("trade/agent/build"))?.body).toMatchObject({ hide: true })
      expect(humanText(f.stderr.text)).toContain(
        humanText("Hidden: this order will not appear in the public activity stream"),
      )
      expect(f.calls.some((call) => call.path.endsWith("/submit"))).toBe(true)
    })
    test("no body mentions hide unless it was asked for", async () => {
      const f = await fixture()
      expect(await run(tokenArgs, f.deps)).toBe(0)
      const l = await fixture()
      expect(await run([...launchArgs], l.deps)).toBe(0)
      for (const call of [...f.calls, ...l.calls].filter((c) => c.path !== "/rpc"))
        expect(JSON.stringify(call.body ?? {})).not.toContain("hide")
    })
    test("a server that does not echo hide fails closed: exit 1, HIDE_NOT_CONFIRMED, nothing signed or submitted", async () => {
      const f = await fixture({ noHideEcho: true })
      expect(await run([...tokenArgs, "--hide"], f.deps)).toBe(1)
      expect(JSON.parse(f.stdout.text).code).toBe("HIDE_NOT_CONFIRMED")
      expect(f.calls.some((call) => /\/(sign|submit|execute)$/.test(call.path) && call.body !== undefined)).toBe(false)
      expect(f.stdout.text).not.toContain('"status":"executed"')
    })
    test("an embedded-wallet trade without the echo is never executed", async () => {
      const f = await fixture({ noHideEcho: true, teeWallets: 0 })
      expect(await run(["swap", "SOL", mint, "--amount", "1", "--yes", "--json", "--hide"], f.deps)).toBe(1)
      // the support probe is the only /execute call, and it carries only the id
      expect(f.calls.filter((call) => call.path === "/api/v1/trade/agent/execute")).toHaveLength(1)
    })
    test("a base-asset swap sends hide: true on its build only and proceeds on the echo", async () => {
      const f = await fixture()
      expect(await run([...swapArgs, "--hide"], f.deps)).toBe(0)
      expect(f.calls.find((call) => call.path === "/api/v1/agent/swap/build")?.body).toMatchObject({ hide: true })
      const submit = f.calls.find((call) => call.path === "/api/v1/agent/swap/submit")
      expect(submit).toBeDefined()
      expect(JSON.stringify(submit?.body ?? {})).not.toContain("hide")
    })
    test("a base-asset swap without the echo fails closed: nothing signed or submitted", async () => {
      const f = await fixture({ noHideEcho: true })
      expect(await run([...swapArgs, "--hide"], f.deps)).toBe(1)
      expect(JSON.parse(f.stdout.text).code).toBe("HIDE_NOT_CONFIRMED")
      expect(f.calls.some((call) => /\/(sign|submit)$/.test(call.path) && call.body !== undefined)).toBe(false)
    })
    test("a bridge refuses --hide before any request", async () => {
      const f = await fixture()
      expect(await run(["swap", "SOL", "ETH", "--amount", "1", "--hide", "--json"], f.deps)).toBe(2)
      expect(f.calls.filter((call) => call.path !== "/rpc")).toHaveLength(0)
    })
    test("--dry-run refuses --hide", async () => {
      const f = await fixture()
      expect(await run([...tokenArgs.filter((a) => a !== "--yes"), "--dry-run", "--hide"], f.deps)).toBe(1)
      expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
    })
    test("a hidden launch sends hide: true and proceeds on the echo", async () => {
      const f = await fixture()
      await run([...launchArgs, "--hide"], f.deps)
      expect(f.calls.find((call) => call.path.endsWith("launch/self/build"))?.body).toMatchObject({ hide: true })
    })
    test("a launch the server did not echo as hidden is never signed", async () => {
      const f = await fixture({ noHideEcho: true })
      expect(await run([...launchArgs, "--hide"], f.deps)).toBe(1)
      expect(JSON.parse(f.stdout.text).code).toBe("HIDE_NOT_CONFIRMED")
      expect(f.calls.some((call) => /\/(sign|confirm)$/.test(call.path))).toBe(false)
    })
  })
  test("declining confirmation makes no sign or submit request", async () => {
    const f = await fixture({ prompt: "n" })
    expect(
      await run(
        swapArgs.filter((arg) => arg !== "--yes"),
        f.deps,
      ),
    ).toBe(5)
    expect(f.calls.some((call) => /\/(sign|submit)$/.test(call.path))).toBe(false)
    expect(JSON.parse(f.stdout.text).status).toBe("cancelled")
  })
  test("--yes still displays every R5 warning", async () => {
    const messages = [
      "Permanent delegate",
      "Transfer hook unknown",
      "Transfer fee 50 bps cap 100",
      "Frozen by default",
      "Pause authority",
      "Non-transferable",
    ]
    const f = await fixture({ risks: messages.map((message) => ({ mint, message })) })
    expect(await run(swapArgs, f.deps)).toBe(0)
    for (const message of messages) expect(f.stderr.text).toContain(message)
  })
  // SOL to ETH or USDG is a bridge since Ember 4c (R1), covered in bridge.test.ts; a Hood token
  // or a malformed asset is still refused before any request.
  for (const to of ["0x1234567890123456789012345678901234567890", "ethereum:ETH"])
    test(`refuses ${to} before any request`, async () => {
      const f = await fixture()
      expect(
        await run(
          swapArgs.map((arg) => (arg === "USDC" ? to : arg)),
          f.deps,
        ),
      ).toBe(1)
      expect(f.calls).toHaveLength(0)
    })
  for (const amount of ["0", "1e3", "0.0000000001", "9007199254740992"])
    test(`refuses invalid or inexact amount ${amount}`, async () => {
      const f = await fixture()
      expect(
        await run(
          swapArgs.map((arg) => (arg === "0.25" ? amount : arg)),
          f.deps,
        ),
      ).toBe(1)
      expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
    })
  test("inactive or unbound wallet never builds", async () => {
    const f = await fixture({ active: false })
    expect(await run(swapArgs, f.deps)).toBe(1)
    expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
  })
  test("--slippage-bps above the API's 5000 ceiling is refused before any request", async () => {
    const f = await fixture({})
    expect(await run([...swapArgs, "--slippage-bps", "5001"], f.deps)).toBe(2)
    expect(f.stdout.text).toContain("maxSlippageBps must be an integer in bps, between 0 and 5000")
    expect(f.calls).toHaveLength(0)
  })
  test("lost submit response plus retry looks up the original id without another write", async () => {
    const f = await fixture({ failure: "/api/v1/agent/swap/submit" })
    expect(await run(swapArgs, f.deps)).toBe(1)
    const count = f.calls.filter((call) => call.body).length
    expect(await run(swapArgs, f.deps)).toBe(0)
    expect(f.calls.filter((call) => call.body)).toHaveLength(count)
  })
  test("status is read-only and supports a launch id without sniffing its prefix", async () => {
    const f = await fixture()
    f.setBuilt()
    expect(await run(["swap", "status", "arbitrary", "--kind", "launch", "--json"], f.deps)).toBe(0)
    expect(f.calls.map((call) => call.path)).toEqual(["/api/v1/launch/headless/jobs/arbitrary"])
  })
  test("launch builds no first buy, uses relay and confirms the saved signature", async () => {
    const f = await fixture({ scopes: ["launch:write"] })
    expect(await run(launchArgs, f.deps)).toBe(0)
    expect(f.calls.find((call) => call.path.endsWith("self/build"))?.body).toMatchObject({
      clientLaunchId: "launch-1",
      buyAmount: 0,
      chain: "solana",
      linkedWalletId: "wallet",
    })
    expect(f.calls.find((call) => call.path.endsWith("self/confirm"))?.body.signature).toBe(signature)
    expect(humanText(f.stderr.text)).toContain(humanText("Maximum launch debit: 30000000"))
  })
  // BE-1721: a Solana launch --buy is an atomic launch now, its buy its own leg; its tests,
  // the whole-unit amounts included, are in launch-atomic.test.ts.
  test("BE-869: launch --buy 0 launches with no buy", async () => {
    const f = await fixture({ scopes: ["launch:write"] })
    expect(await run([...launchArgs, "--buy", "0"], f.deps)).toBe(0)
    expect(f.calls.find((call) => call.path.endsWith("self/build"))?.body).toMatchObject({ buyAmount: 0 })
    expect(f.calls.some((call) => call.path.includes("atomic"))).toBe(false)
  })
  for (const amount of ["abc", "1e3"])
    test(`BE-869: launch --buy ${amount} is refused locally as a usage error`, async () => {
      const f = await fixture()
      expect(await run([...launchArgs, "--buy", amount], f.deps)).toBe(2)
      expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
    })
  test("BE-869: launch --buy 0.0000000001 is VALIDATION_FAILED on buyAmount before any build", async () => {
    const f = await fixture()
    expect(await run([...launchArgs, "--buy", "0.0000000001"], f.deps)).toBe(1)
    const failure = JSON.parse(f.stdout.text.trim().split("\n").at(-1) ?? "")
    expect(failure.code).toBe("VALIDATION_FAILED")
    expect(JSON.stringify(failure)).toContain("buyAmount")
    expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
  })
  for (const opts of [{ allowLaunch: false }, { scopes: ["swap:write"] }])
    test(`launch requires scope and operator capability ${JSON.stringify(opts)}`, async () => {
      const f = await fixture(opts)
      expect(await run(launchArgs, f.deps)).toBe(1)
      expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
    })
  test("launch retry after lost confirmation confirms only, never builds or broadcasts again", async () => {
    const f = await fixture({ failure: "/api/v1/launch/self/confirm" })
    expect(await run(launchArgs, f.deps)).toBe(1)
    expect(await run(launchArgs, f.deps)).toBe(1)
    expect(f.calls.filter((call) => call.path.endsWith("/build"))).toHaveLength(1)
    expect(f.calls.filter((call) => call.body?.method === "sendTransaction")).toHaveLength(1)
    expect(f.calls.filter((call) => call.path.endsWith("/confirm"))).toHaveLength(2)
  })
  describe("BE-1283: launch --image uploads the file, then launches with the URL that came back", () => {
    /** `launchArgs` with its image, the value after `--image-url`, replaced by `flag value`. */
    const imageArgs = (flag: string, value: string) =>
      launchArgs.map((arg, i) => (arg === "--image-url" ? flag : launchArgs[i - 1] === "--image-url" ? value : arg))
    const withImage = (path: string) => imageArgs("--image", path)
    const uploads = <T extends { path: string }>(calls: T[]) =>
      calls.filter((call) => call.path.endsWith("/uploads/agent-image"))
    const lastJson = (text: string) => JSON.parse(text.trimEnd().split("\n").at(-1) ?? "")

    test("--banner file uploads as a banner and the Solana self build receives its URL", async () => {
      const f = await fixture({ scopes: ["launch:write"] })
      const path = await f.file("banner.png", pngBytes)
      expect(await run([...launchArgs, "--banner", path], f.deps)).toBe(0)
      expect(uploads(f.calls)[0]?.search).toBe("?kind=banner")
      expect(uploads(f.calls)[0]?.bytes).toEqual(pngBytes)
      expect(f.calls.find((call) => call.path.endsWith("self/build"))?.body?.bannerUrl).toBe(hostedImage)
      expect(lastJson(f.stdout.text).bannerUrl).toBe(hostedImage)
      expect(humanText(f.stderr.text)).toContain(humanText("public and permanent"))
    })

    test("--banner https URL passes through without any upload", async () => {
      const f = await fixture()
      const bannerUrl = "https://example.test/banner.png"
      expect(await run([...launchArgs, "--banner", bannerUrl], f.deps)).toBe(0)
      expect(uploads(f.calls)).toEqual([])
      expect(f.calls.find((call) => call.path.endsWith("self/build"))?.body?.bannerUrl).toBe(bannerUrl)
    })

    test("a bad local banner refuses before publishing the token image or making requests", async () => {
      const f = await fixture()
      const image = await f.file("logo.png", pngBytes)
      const banner = await f.file("bad.png", new TextEncoder().encode("text"))
      expect(await run([...withImage(image), "--banner", banner], f.deps)).toBe(1)
      expect(f.calls).toEqual([])
    })

    test("banner upload refusal leaves the id unclaimed and retryable", async () => {
      const f = await fixture({ uploadError: { code: "BANNER_WRONG_SHAPE", message: "send the wide original" } })
      const path = await f.file("banner.png", pngBytes)
      expect(await run([...launchArgs, "--banner", path], f.deps)).toBe(1)
      expect(lastJson(f.stdout.text).code).toBe("BANNER_WRONG_SHAPE")
      expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
      f.opts.uploadError = null
      expect(await run([...launchArgs, "--banner", path], f.deps)).toBe(0)
    })

    test("one upload under the key, before the build and before the id is claimed; the build carries imageUrl and never a path", async () => {
      const f = await fixture({ scopes: ["launch:write"] })
      const path = await f.file("logo.png", pngBytes)
      expect(await run(withImage(path), f.deps)).toBe(0)
      const upload = uploads(f.calls)
      expect(upload).toHaveLength(1)
      expect(upload[0]?.headers.get("content-type")).toBe("image/png")
      expect(upload[0]?.headers.get("x-api-key")).toBe("bound-key")
      // Nothing was claimed when the file went up; the build is made under the claim.
      expect(upload[0]?.claims).toBe(0)
      const build = f.calls.find((call) => call.path.endsWith("self/build"))
      expect(build?.claims).toBe(1)
      expect(f.calls.indexOf(upload[0] as (typeof f.calls)[number])).toBeLessThan(f.calls.indexOf(build as never))
      expect(build?.body).toMatchObject({ clientLaunchId: "launch-1", chain: "solana", imageUrl: hostedImage })
      expect(JSON.stringify(build?.body)).not.toContain(path)
      expect(Object.keys(build?.body ?? {})).not.toContain("imagePath")
      // The publication is said before the confirm, and the result names the URL that was used.
      expect(humanText(f.stderr.text)).toContain(humanText("The file becomes public and permanent"))
      expect(f.stderr.text).toContain(`Image: ${hostedImage}`)
      expect(lastJson(f.stdout.text)).toMatchObject({ kind: "launch", imageUrl: hostedImage })
    })

    test("a resumed operation confirms the saved signature and uploads nothing", async () => {
      const f = await fixture({ failure: "/api/v1/launch/self/confirm" })
      const path = await f.file("logo.png", pngBytes)
      expect(await run(withImage(path), f.deps)).toBe(1)
      expect(await run(withImage(path), f.deps)).toBe(1)
      expect(uploads(f.calls)).toHaveLength(1)
      expect(f.calls.filter((call) => call.path.endsWith("/build"))).toHaveLength(1)
      expect(f.calls.filter((call) => call.path.endsWith("/confirm"))).toHaveLength(2)
    })

    test("a refused upload comes back unchanged, claims nothing, and leaves the launch id usable", async () => {
      const f = await fixture({
        uploadError: { code: "RATE_LIMITED", message: "Too many image uploads; retry shortly" },
      })
      const path = await f.file("logo.png", pngBytes)
      expect(await run(withImage(path), f.deps)).toBe(1)
      expect(lastJson(f.stdout.text)).toEqual({
        ok: false,
        code: "RATE_LIMITED",
        message: "Too many image uploads; retry shortly",
      })
      expect(humanText(f.stderr.text)).toContain(
        humanText("The launch was not started, and its id launch-1 is unused."),
      )
      expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
      expect(f.calls.at(-1)?.claims).toBe(0)
      // The same id launches once the route accepts the file: the failure did not consume it.
      f.opts.uploadError = null
      expect(await run(withImage(path), f.deps)).toBe(0)
      expect(f.calls.find((call) => call.path.endsWith("self/build"))?.body).toMatchObject({
        clientLaunchId: "launch-1",
        imageUrl: hostedImage,
      })
    })

    test("a file that is not an image, or is over 10MB, is refused with no request made", async () => {
      const f = await fixture()
      const text = await f.file("logo.png", new TextEncoder().encode("not an image"))
      expect(await run(withImage(text), f.deps)).toBe(1)
      expect(lastJson(f.stdout.text)).toMatchObject({ ok: false, code: "IMAGE_TYPE_UNSUPPORTED" })
      const big = new Uint8Array(11 * 1024 * 1024)
      big.set(pngBytes)
      expect(await run(withImage(await f.file("big.png", big)), f.deps)).toBe(1)
      const tooLarge = lastJson(f.stdout.text)
      expect(tooLarge).toMatchObject({ ok: false, code: "IMAGE_TOO_LARGE" })
      // No launch id is involved yet, so the failure sends nobody to `swap status`.
      expect(tooLarge.message).not.toContain("launch-1")
      expect(f.calls).toEqual([])
    })

    test("both image flags, or neither, is a usage refusal with no request made", async () => {
      const f = await fixture()
      const path = await f.file("logo.png", pngBytes)
      expect(await run([...launchArgs, "--image", path], f.deps)).toBe(2)
      expect(humanText(lastJson(f.stdout.text).message)).toContain(humanText("not both"))
      const neither = launchArgs.filter((arg, i) => arg !== "--image-url" && launchArgs[i - 1] !== "--image-url")
      expect(await run(neither, f.deps)).toBe(2)
      expect(lastJson(f.stdout.text)).toMatchObject({ ok: false, code: "USAGE" })
      expect(f.calls).toEqual([])
    })

    test("--image-url with anything but an https:// URL is refused here, naming --image", async () => {
      for (const value of ["./logo.png", "/Users/me/logo.png", "http://example.test/image.png", "logo.png"]) {
        const f = await fixture()
        expect(await run(imageArgs("--image-url", value), f.deps)).toBe(2)
        const failure = lastJson(f.stdout.text)
        expect(failure).toMatchObject({ ok: false, code: "USAGE" })
        expect(failure.message).toContain("--image <path>")
        expect(f.calls).toEqual([])
      }
    })

    test("with --image-url nothing is uploaded and the result is as before", async () => {
      const f = await fixture({ scopes: ["launch:write"] })
      expect(await run(launchArgs, f.deps)).toBe(0)
      expect(uploads(f.calls)).toEqual([])
      expect(lastJson(f.stdout.text)).not.toHaveProperty("imageUrl")
    })
  })
  test("relay signature cryptographically matches the SDK canonical payload", () => {
    const wallet = { signer: pem, id: "wallet", address: mint, appId: "app", privyWalletId: "privy" }
    const result = authorizationSignature(wallet, "unsigned")
    const bytes = canonicalAuthorizationPayloadBytes({ appId: "app", privyWalletId: "privy", body: result.body })
    expect(verify("sha256", bytes, pair.publicKey, Buffer.from(result.authorizationSignature, "base64"))).toBe(true)
    expect(JSON.stringify(result)).not.toContain(pem)
  })
  // BE-4461: the chain refused the built swap in simulation. The structured reason reaches a
  // --json caller beside the code, nothing is signed or submitted, and a 422 is not retried.
  test("a 422 PRESIGN_SIMULATION_REFUSED build keeps the structured refusal and signs nothing", async () => {
    const f = await fixture({
      swapBuildStatus: 422,
      swapBuildError: {
        code: "PRESIGN_SIMULATION_REFUSED",
        message:
          "The built transaction failed the pre-sign safety check (simulation_failed); nothing was signed or sent. Retry to build a fresh one.",
        retryable: true,
        stage: "not_broadcast",
        reason: "presign_refused",
        refusal: "simulation_failed",
        detail: '{"InstructionError":[3,{"Custom":1}]}; Transfer: insufficient lamports 19000, need 1000000',
        cause: "insufficient_lamports",
      },
    })
    expect(await run(swapArgs, f.deps)).toBe(1)
    const out = JSON.parse(f.stdout.text)
    expect(out).toMatchObject({
      ok: false,
      code: "PRESIGN_SIMULATION_REFUSED",
      details: {
        retryable: true,
        stage: "not_broadcast",
        reason: "presign_refused",
        refusal: "simulation_failed",
        detail: '{"InstructionError":[3,{"Custom":1}]}; Transfer: insufficient lamports 19000, need 1000000',
        cause: "insufficient_lamports",
      },
    })
    expect(out.message).toContain("simulation_failed")
    expect(f.calls.filter((call) => call.path === "/api/v1/agent/swap/build")).toHaveLength(1)
    expect(f.calls.some((call) => call.path.endsWith("/submit") || call.path.endsWith("/sign"))).toBe(false)
  })
  test("a frozen account's refusal keeps its simulation error, program logs and retryable false", async () => {
    const refusal = {
      code: "PRESIGN_SIMULATION_REFUSED",
      message:
        "The built transaction failed the pre-sign safety check (simulation_failed); nothing was signed or sent.",
      retryable: false,
      stage: "not_broadcast",
      reason: "presign_refused",
      refusal: "simulation_failed",
      cause: "account_frozen",
      detail: '{"InstructionError":[2,{"Custom":17}]}',
      simulationError: '{"InstructionError":[2,{"Custom":17}]}',
      programLogs: ["Program [redacted address] failed: custom program error: 0x11"],
    }
    const f = await fixture({ swapBuildStatus: 422, swapBuildError: refusal })
    expect(await run(swapArgs, f.deps)).toBe(1)
    const { code: _code, message: _message, ...evidence } = refusal
    expect(JSON.parse(f.stdout.text).details).toMatchObject(evidence)
  })
  test("a lost build response never triggers a second build under the same local id", async () => {
    const f = await fixture({ failure: "/api/v1/agent/swap/build" })
    expect(await run(swapArgs, f.deps)).toBe(1)
    expect(await run(swapArgs, f.deps)).toBe(1)
    expect(f.calls.filter((call) => call.path.endsWith("/build"))).toHaveLength(1)
  })
  test("concurrent invocations cannot both start the same local operation", async () => {
    const f = await fixture()
    await Promise.all([run(swapArgs, f.deps), run(swapArgs, f.deps)])
    expect(f.calls.filter((call) => call.path.endsWith("/build"))).toHaveLength(1)
    expect(f.calls.filter((call) => call.path.endsWith("/submit"))).toHaveLength(1)
  })
  test("a device credential alone cannot trade", async () => {
    const f = await fixture()
    delete f.deps.env.CANDLE_API_KEY
    f.deps.env.CANDLE_DEVICE_TOKEN = "device-only"
    expect(await run(swapArgs, f.deps)).toBe(1)
    expect(f.calls).toHaveLength(0)
  })
  test("unknown options fail before any request", async () => {
    const f = await fixture()
    expect(await run([...swapArgs, "--buy-amount", "1"], f.deps)).toBe(2)
    expect(f.calls).toHaveLength(0)
  })
  // ── BE-249: the embedded wallet as a payer ─────────────────────────────────────────────────
  test("a named embedded wallet builds deferred and executes only after the prompt", async () => {
    const f = await fixture()
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", embedded, "--yes", "--json"], f.deps)).toBe(0)
    const build = f.calls.find((call) => call.path.endsWith("trade/agent/build"))
    expect(build?.body).toMatchObject({ payer: { type: "main" }, deferExecution: true })
    // Nothing is relay-signed: Candle holds this wallet's delegation and signs server-side.
    expect(f.calls.some((call) => call.path.endsWith("/sign"))).toBe(false)
    expect(f.calls.some((call) => call.path.endsWith("trade/agent/submit"))).toBe(false)
    const executes = f.calls.filter((call) => call.path === "/api/v1/trade/agent/execute")
    // Two: the pre-build support probe, then the execution itself, after the quote was shown.
    expect(executes).toHaveLength(2)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ status: "executed", wallet: expect.any(String) })
  })
  test("--wallet embedded swaps exactly as the embedded wallet's own address does", async () => {
    const swapFrom = async (wallet: string, json: string[]) => {
      const f = await fixture()
      const code = await run(
        ["swap", "SOL", mint, "--amount", "1", "--wallet", wallet, "--client-trade-id", "t-1", "--yes", ...json],
        f.deps,
      )
      // The going notice is read from the words typed, so an address names candle mcp's agent-wallet form.
      const stderr = f.stderr.text.replace(/^Notice: candle swap is being retired\..*\n/m, "")
      return { code, calls: f.calls, stdout: f.stdout.text, stderr }
    }
    for (const json of [[], ["--json"]]) {
      const byAddress = await swapFrom(embedded, json)
      expect(byAddress.code).toBe(0)
      expect(byAddress.calls.find((call) => call.path.endsWith("trade/agent/build"))?.body).toMatchObject({
        payer: { type: "main" },
      })
      for (const word of ["embedded", "EMBEDDED"]) expect(await swapFrom(word, json)).toEqual(byAddress)
    }
  })
  // ── BE-3923: the CLI fast path ─────────────────────────────────────────────────────────────
  test("a passed execute probe is cached, so the next embedded trade does not repeat it", async () => {
    const f = await fixture()
    const args = (id: string) => [
      "swap",
      "SOL",
      mint,
      "--amount",
      "1",
      "--wallet",
      embedded,
      "--yes",
      "--json",
      "--client-trade-id",
      id,
    ]
    expect(await run(args("probe-cache-1"), f.deps)).toBe(0)
    expect(await run(args("probe-cache-2"), f.deps)).toBe(0)
    const bodies = f.calls.filter((call) => call.path === "/api/v1/trade/agent/execute").map((call) => call.body)
    // First trade: probe + execute. Second trade: execute only.
    expect(bodies).toHaveLength(3)
  })
  test("a deployment without the execute route is never cached as supported", async () => {
    const f = await fixture({ noExecuteRoute: true })
    const args = ["swap", "SOL", mint, "--amount", "1", "--wallet", embedded, "--yes", "--json"]
    expect(await run(args, f.deps)).toBe(1)
    expect(await run([...args, "--client-trade-id", "probe-cache-3"], f.deps)).toBe(1)
    expect(f.calls.filter((call) => call.path === "/api/v1/trade/agent/execute")).toHaveLength(2)
  })
  test("declining an embedded quote executes nothing", async () => {
    const f = await fixture({ prompt: "n" })
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", embedded, "--json"], f.deps)).toBe(5)
    // The probe is the only /execute call: it answers JOB_NOT_FOUND and writes nothing.
    expect(f.calls.filter((call) => call.path === "/api/v1/trade/agent/execute")).toHaveLength(1)
    expect(JSON.parse(f.stdout.text).status).toBe("cancelled")
  })
  test("an account whose only payer is embedded needs no --wallet", async () => {
    const f = await fixture({ teeWallets: 0 })
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--yes", "--json"], f.deps)).toBe(0)
    expect(f.calls.find((call) => call.path.endsWith("trade/agent/build"))?.body).toMatchObject({
      payer: { type: "main" },
      deferExecution: true,
    })
  })
  test("with both kinds of payer available, an unnamed wallet refuses and names them", async () => {
    const f = await fixture()
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--yes", "--json"], f.deps)).toBe(1)
    expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
    const failure = JSON.parse(f.stdout.text)
    expect(failure.code).toBe("PAYER_REQUIRED")
    expect(failure.message).toContain(embedded)
    expect(failure.message).toContain("tee")
  })
  test("a wallet name that matches nothing lists what the account can actually pay from", async () => {
    const f = await fixture()
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", "nope", "--yes", "--json"], f.deps)).toBe(1)
    const message = JSON.parse(f.stdout.text).message
    expect(message).toContain(embedded)
    expect(message).toContain("wallet")
    expect(message).not.toContain("Name exactly one TEE wallet")
  })
  test("embedded SOL to USDC builds, confirms and submits without a sign relay or deferred execute probe", async () => {
    const f = await fixture({
      swapSubmit: {
        success: true,
        payload: { hashes: [signature], settlement: { state: "settled", settledOutRaw: "300000" } },
      },
    })
    expect(
      await run(["swap", "SOL", "USDC", "--amount", "0.25", "--wallet", embedded, "--yes", "--json"], f.deps),
    ).toBe(0)
    expect(f.calls.find((call) => call.path === "/api/v1/agent/swap/build")?.body.payer).toEqual({ type: "main" })
    expect(f.calls.find((call) => call.path === "/api/v1/agent/swap/submit")?.body).toMatchObject({
      swapId: "server-swap",
    })
    expect(f.calls.some((call) => call.path.includes("trade/agent/execute") || call.path.endsWith("/sign"))).toBe(false)
    expect(f.stderr.text).toContain("settled")
  })
  test("old API payer refusal maps to EMBEDDED_PAYER_UNSUPPORTED, no submit", async () => {
    const f = await fixture({
      swapBuildError: { code: "VALIDATION_FAILED", field: "payer", message: "main unsupported" },
    })
    expect(await run(["swap", "SOL", "USDC", "--amount", "1", "--wallet", embedded, "--yes", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text).code).toBe("EMBEDDED_PAYER_UNSUPPORTED")
    expect(f.calls.some((call) => call.path.endsWith("/submit"))).toBe(false)
  })
  for (const terminal of [true, false])
    test(`not_broadcast terminal=${terminal} prints new-id instruction only for a terminal job`, async () => {
      const f = await fixture({
        swapSubmitError: { code: "SWAP_FAILED", message: "refused", stage: "not_broadcast", terminal },
      })
      expect(await run(["swap", "SOL", "USDC", "--amount", "1", "--wallet", embedded, "--yes", "--json"], f.deps)).toBe(
        1,
      )
      expect(f.stderr.text.includes("retry with a new id")).toBe(terminal)
    })
  for (const leg of ["approval", "trade", 1])
    test(`unconfirmed ${leg} displays evidence and never retries`, async () => {
      const f = await fixture({
        swapSubmitError: {
          code: "SWAP_FAILED",
          message: "unknown",
          stage: "unconfirmed",
          leg,
          hashes: ["known-hash"],
          legs: [{ leg, outcome: "unknown", hashUnknown: true }],
        },
      })
      expect(await run(["swap", "SOL", "USDC", "--amount", "1", "--wallet", embedded, "--yes", "--json"], f.deps)).toBe(
        3,
      )
      expect(f.stderr.text).toContain("known-hash")
      expect(f.stderr.text).toContain(`leg ${leg}`)
      expect(humanText(f.stderr.text)).toContain(humanText("Do not automatically retry"))
      expect(f.calls.filter((call) => call.path === "/api/v1/agent/swap/submit")).toHaveLength(1)
    })
  test("--wait-sent returns the trade's broadcast status and original signature", async () => {
    const f = await fixture({ waitSentResponse: true })
    expect(
      await run(
        [
          "swap",
          "SOL",
          mint,
          "--amount",
          "1",
          "--wallet",
          "tee",
          "--client-trade-id",
          "t-sent",
          "--yes",
          "--wait-sent",
          "--json",
        ],
        f.deps,
      ),
    ).toBe(0)
    const call = f.calls.find((entry) => entry.path === "/api/v1/trade/agent/submit")
    expect(call?.body).toMatchObject({ clientTradeId: "t-sent", wait: "sent" })
    expect(JSON.parse(f.stdout.text)).toMatchObject({ status: "broadcast", clientTradeId: "t-sent", signature })
  })

  // ── BE-1397 (BE-1123 item 12): a token trade that may have landed ──────────────────────────
  for (const [rail, wallet, option, path] of [
    ["embedded /execute", embedded, "tradeExecuteError", "/api/v1/trade/agent/execute"],
    ["TEE /submit", "tee", "tradeSubmitError", "/api/v1/trade/agent/submit"],
  ] as const) {
    for (const stage of ["unconfirmed", "executed"])
      test(`a token trade refused at ${rail} with stage ${stage} exits 3 and keeps stage and signature`, async () => {
        const f = await fixture({
          [option]: {
            code: "SWAP_FAILED",
            message: "outcome unknown",
            retryable: false,
            stage,
            signature: "trade-sig",
            priorSignatures: ["approval-sig"],
          },
        })
        const args = ["swap", "SOL", mint, "--amount", "1", "--wallet", wallet, "--client-trade-id", "t-1", "--yes"]
        expect(await run([...args, "--json"], f.deps)).toBe(3)
        const failure = JSON.parse(f.stdout.text)
        expect(failure).toMatchObject({
          ok: false,
          code: "SWAP_FAILED",
          details: { stage, signature: "trade-sig", priorSignatures: ["approval-sig"], retryable: false },
        })
        expect(failure.message).toContain("candle swap status t-1")
        expect(f.stderr.text).toContain("trade-sig")
        expect(humanText(f.stderr.text)).toContain(
          humanText(stage === "executed" ? "Do not retry" : "Do not automatically retry"),
        )
        // One call past the embedded rail's support probe: nothing is re-sent.
        expect(f.calls.filter((call) => call.path === path)).toHaveLength(rail.startsWith("embedded") ? 2 : 1)
      })
    for (const [stage, code] of [
      ["not_broadcast", "SWAP_FAILED"],
      ["reverted", "TRADE_REVERTED"],
    ])
      test(`a token trade refused at ${rail} with stage ${stage} is still exit 1, with its stage`, async () => {
        const f = await fixture({
          [option]: { code, message: "failed", stage, ...(stage === "reverted" ? { signature: "trade-sig" } : {}) },
        })
        expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", wallet, "--yes", "--json"], f.deps)).toBe(1)
        const failure = JSON.parse(f.stdout.text)
        expect(failure.code).toBe(code)
        expect(failure.details.stage).toBe(stage)
        expect(failure.details.signature).toBe(stage === "reverted" ? "trade-sig" : undefined)
      })
  }
  test("a refusal with no stage keeps exit 1 and adds no details", async () => {
    const f = await fixture({ tradeSubmitError: { code: "QUOTE_EXPIRED", message: "expired" } })
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", "tee", "--yes", "--json"], f.deps)).toBe(1)
    expect(JSON.parse(f.stdout.text)).not.toHaveProperty("details")
  })
  test("swap status reads an embedded job with durable leg evidence and no write", async () => {
    const f = await fixture({
      swapJob: {
        status: "submitted",
        stage: "unconfirmed",
        leg: "approval",
        hashes: ["approval-hash"],
        signature: null,
      },
    })
    expect(await run(["swap", "status", "embedded-id", "--json"], f.deps)).toBe(0)
    expect(JSON.parse(f.stdout.text).job.stage).toBe("unconfirmed")
    expect(f.stderr.text).toContain("approval-hash")
    expect(f.calls.some((call) => call.body)).toBe(false)
  })
  test("a deployment without /execute never builds an embedded trade", async () => {
    const f = await fixture({ noExecuteRoute: true })
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", embedded, "--yes", "--json"], f.deps)).toBe(1)
    expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
    expect(JSON.parse(f.stdout.text).code).toBe("EMBEDDED_PAYER_UNSUPPORTED")
  })
  test("an account with no embedded wallet keeps naming its TEE wallet", async () => {
    const f = await fixture({ noEmbedded: true })
    expect(await run(["swap", "SOL", mint, "--amount", "1", "--yes", "--json"], f.deps)).toBe(0)
    expect(f.calls.find((call) => call.path.endsWith("trade/agent/build"))?.body).toMatchObject({
      payer: { type: "linked", linkedWalletId: "wallet" },
    })
  })
  describe("a key denied the embedded wallet (BE-503, R5.10)", () => {
    test("with one TEE wallet beside it, the TEE wallet is the payer and no --wallet is needed", async () => {
      const f = await fixture({ embeddedPermission: "denied" })
      expect(await run(["swap", "SOL", mint, "--amount", "1", "--yes", "--json"], f.deps)).toBe(0)
      expect(f.calls.find((call) => call.path.endsWith("trade/agent/build"))?.body).toMatchObject({
        payer: { type: "linked", linkedWalletId: "wallet" },
      })
    })
    test("with only the embedded wallet, it refuses before any build, naming the refusal and the fix", async () => {
      const f = await fixture({ embeddedPermission: "denied", teeWallets: 0 })
      expect(await run(["swap", "SOL", mint, "--amount", "1", "--yes", "--json"], f.deps)).toBe(1)
      expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
      const failure = JSON.parse(f.stdout.text)
      expect(failure.code).toBe("EMBEDDED_WALLET_NOT_PERMITTED")
      expect(failure.message).toContain(embedded)
      expect(failure.suggestion).toContain("--embedded-wallet allow")
    })
    test("naming the embedded wallet refuses before any build and points at the TEE wallet instead", async () => {
      const f = await fixture({ embeddedPermission: "denied" })
      expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", embedded, "--yes", "--json"], f.deps)).toBe(1)
      expect(f.calls.some((call) => call.path.endsWith("/build"))).toBe(false)
      const failure = JSON.parse(f.stdout.text)
      expect(failure.code).toBe("EMBEDDED_WALLET_NOT_PERMITTED")
      expect(failure.message).toContain("tee (wallet,")
    })
    test("a miss lists only the payers this key may use", async () => {
      const f = await fixture({ embeddedPermission: "denied" })
      expect(await run(["swap", "SOL", mint, "--amount", "1", "--wallet", "nope", "--yes", "--json"], f.deps)).toBe(1)
      const message = JSON.parse(f.stdout.text).message
      expect(message).toContain("tee")
      expect(message).not.toContain(embedded)
    })
    test("allowed, or absent on an older API, keeps the embedded wallet a payer", async () => {
      for (const embeddedPermission of ["allowed", undefined] as const) {
        const f = await fixture({ embeddedPermission, teeWallets: 0 })
        expect(await run(["swap", "SOL", mint, "--amount", "1", "--yes", "--json"], f.deps)).toBe(0)
        expect(f.calls.find((call) => call.path.endsWith("trade/agent/build"))?.body).toMatchObject({
          payer: { type: "main" },
        })
      }
    })
  })
  test("raw sizing never passes through floating point", () => {
    expect(rawAmount("9007199254740993", 0)).toBe("9007199254740993")
    expect(rawAmount("0.000000001", 9)).toBe("1")
  })
})

/**
 * BE-355 (T10, T11). A swap's reads all come before any signature: a rate limit that survives the
 * client's retry is `RPC_RATE_LIMITED`, exit 1, and nothing is signed, relayed or submitted. A
 * launch signs through the relay and then sends over the RPC: a rate limit on that send is D4's
 * uncertain outcome, exit 3 with the saved signature, and the same `--client-trade-id` confirms
 * the saved signature on the next run without building or sending again. `launch`'s tests live
 * here because this file owns them.
 */
describe("BE-355: rate limits (T10, T11)", () => {
  const percentArgs = [
    "swap",
    "SOL",
    "USDC",
    "--percent",
    "50",
    "--wallet",
    "tee",
    "--client-trade-id",
    "test-1",
    "--yes",
    "--json",
  ]
  const rpcMethods = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.calls.filter((c) => c.path === "/rpc").map((c) => c.body?.method)

  test("T10: swap with the balance read rate-limited twice: exit 1, RPC_RATE_LIMITED, nothing signed or sent; profile set named for profile work", async () => {
    const f = await fixture({ rpcRateLimit: ["getBalance"], profile: true })
    expect(await run(percentArgs, f.deps)).toBe(1)
    const out = JSON.parse(f.stdout.text.trim())
    expect(out.code).toBe("RPC_RATE_LIMITED")
    expect(out.message).toContain(
      "The Solana RPC at localhost is rate-limiting this CLI (HTTP 429, retried once). Nothing was signed or sent.",
    )
    expect(out.suggestion).toBe(
      "candle profile set work --rpc-url https://<your-rpc>\nor, for one command, --rpc-url https://<your-rpc> or CANDLE_SOLANA_RPC_URL",
    )
    expect(rpcMethods(f)).toEqual(["getBalance", "getBalance"])
    expect(f.calls.some((c) => /\/(sign|submit|execute)$/.test(c.path))).toBe(false)
    expect(humanText(f.stderr.text)).toContain(humanText("Solana RPC: localhost (CANDLE_SOLANA_RPC_URL)"))
  })

  test("T10: pre-profile: the suggestion is D3's pre-profile text byte for byte", async () => {
    const f = await fixture({ rpcRateLimit: ["getBalance"] })
    expect(await run(percentArgs, f.deps)).toBe(1)
    const out = JSON.parse(f.stdout.text.trim())
    expect(out.code).toBe("RPC_RATE_LIMITED")
    expect(out.suggestion).toBe(
      "--rpc-url https://<your-rpc> on this command, or CANDLE_SOLANA_RPC_URL for every command\nor sign in (candle auth login) to store one per profile",
    )
    expect(out.suggestion).not.toContain("profile set")
    expect(out.suggestion).not.toContain("<name>")
  })

  test("T11: launch with a rate-limited send: exit 3, the saved signature, one send; the re-run confirms and sends nothing", async () => {
    const f = await fixture({ rpcRateLimit: ["sendTransaction"] })
    expect(await run(launchArgs, f.deps)).toBe(3)
    const out = JSON.parse(f.stdout.text.trim())
    expect(out.ok).toBe(false)
    expect(out.code).toBe("RPC_RATE_LIMITED")
    expect(out.message).toContain(`It may still land: check ${signature} before anything else.`)
    expect(out.message).toContain("--client-trade-id launch-1")
    expect(rpcMethods(f)).toEqual(["sendTransaction"])
    expect(f.calls.some((c) => c.path === "/api/v1/launch/self/confirm")).toBe(false)

    const before = f.calls.length
    expect(await run(launchArgs, f.deps)).toBe(0)
    const again = f.calls.slice(before).map((c) => c.path)
    expect(again).not.toContain("/rpc")
    expect(again).not.toContain("/api/v1/launch/self/build")
    expect(again).toContain("/api/v1/launch/self/confirm")
    expect(f.calls.slice(before).find((c) => c.path === "/api/v1/launch/self/confirm")?.body).toEqual({
      clientLaunchId: "launch-1",
      signature,
    })
  })
})

// BE-500 (R4.6): a TEE payer's missing key limits, refused locally before any RPC or write, when
// the API reports readiness. Never assumed when the field is absent.
describe("TEE limits: only the server decides", () => {
  const NONE = { txLimit: false, rawCaps: { SOL: false, USDC: false, CNDL: false, ETH: false, USDG: false } }

  test("a TEE key with no limits set swaps: the CLI never refuses locally and never reads its limits", async () => {
    const f = await fixture({ readiness: NONE })
    expect(await run(swapArgs, f.deps)).toBe(0)
    expect(f.calls.some((call) => call.path === "/api/v1/agent/keys/self/limits")).toBe(false)
    expect(f.calls.some((call) => call.path.endsWith("swap/build"))).toBe(true)
  })

  test("a sell with no SOL cap goes to the server too", async () => {
    const f = await fixture({ readiness: NONE })
    expect(await run(["swap", mint, "SOL", "--amount", "1", "--wallet", "tee", "--yes", "--json"], f.deps)).toBe(0)
  })
})

describe("BE-505 (R8.4): the settled receipt of a base-pair swap", () => {
  const settlement = (fields: Record<string, unknown>) => ({
    legs: [{ chain: "solana", hash: signature, status: "confirmed" }],
    in: { asset: "SOL", raw: "250000000" },
    expectedOutRaw: "123500",
    ...fields,
  })
  const submitted = (value: unknown) => ({
    success: true,
    payload: { hashes: [signature], expectedOutRaw: "123500", ...(value === undefined ? {} : { settlement: value }) },
  })

  test("settled: prints the measured amount in the out asset and passes settlement through in --json", async () => {
    const measured = settlement({
      state: "settled",
      settledOutRaw: "123789",
      settledOutSource: "tx_balance_delta",
      measuredAt: { slot: 451209566 },
    })
    const f = await fixture({ swapSubmit: submitted(measured) })
    expect(await run(swapArgs, f.deps)).toBe(0)
    expect(humanText(f.stderr.text)).toContain(humanText("settled 0.123789 USDC\n"))
    expect(f.stderr.text).not.toContain("Re-check")
    const out = JSON.parse(f.stdout.text)
    expect(out.settlement).toEqual(measured)
    expect(out.payload.settlement).toEqual(measured)
  })

  for (const state of ["pending", "uncertain", "failed"]) {
    test(`${state}: prints the state and names the job read, never the receipt route`, async () => {
      const f = await fixture({ swapSubmit: submitted(settlement({ state })) })
      expect(await run(swapArgs, f.deps)).toBe(0)
      expect(humanText(f.stderr.text)).toContain(
        humanText(
          `Settlement: ${state}. Re-check with GET /api/v1/agent/swap/jobs/test-1 (candle swap status test-1).`,
        ),
      )
      expect(f.stderr.text).not.toContain("receipts")
      expect(f.stderr.text).not.toMatch(/^settled /m)
      expect(JSON.parse(f.stdout.text).settlement.state).toBe(state)
    })
  }

  test("settled without a measured amount prints no number", async () => {
    const f = await fixture({ swapSubmit: submitted(settlement({ state: "settled" })) })
    expect(await run(swapArgs, f.deps)).toBe(0)
    expect(humanText(f.stderr.text)).toContain(
      humanText("Settlement: settled, amount not measured. Re-check with GET /api/v1/agent/swap/jobs/test-1"),
    )
    expect(f.stderr.text).not.toMatch(/^settled /m)
  })

  test("an older API with no settlement is not measured: no amount, no zero, no settlement key invented", async () => {
    const f = await fixture({ swapSubmit: submitted(undefined) })
    expect(await run(swapArgs, f.deps)).toBe(0)
    expect(humanText(f.stderr.text)).toContain(
      humanText("Settlement: not measured. Re-check with GET /api/v1/agent/swap/jobs/test-1"),
    )
    expect(f.stderr.text).not.toMatch(/settled 0/)
    const out = JSON.parse(f.stdout.text)
    expect("settlement" in out).toBe(false)
    expect(out.payload.expectedOutRaw).toBe("123500")
  })

  test("an unreadable settlement is not measured and is still passed through as sent", async () => {
    const odd = { state: "reconciling", settledOutRaw: "12" }
    const f = await fixture({ swapSubmit: submitted(odd) })
    expect(await run(swapArgs, f.deps)).toBe(0)
    expect(humanText(f.stderr.text)).toContain(humanText("Settlement: not measured."))
    expect(JSON.parse(f.stdout.text).settlement).toEqual(odd)
  })

  test("a token trade reports no settlement line: that rail has no settlement", async () => {
    const f = await fixture()
    expect(await run(["swap", "SOL", mint, "--amount", "0.25", "--wallet", "tee", "--yes", "--json"], f.deps)).toBe(0)
    expect(f.stderr.text).not.toContain("Settlement")
    expect(f.stderr.text).not.toMatch(/^settled /m)
  })
})

for (const key of ["cndl_live_Abcd1234" + "x".repeat(35), "unrecognized-key"]) {
  test(`swap status unknown id names acting key and per-rail rule: ${key.slice(0, 20)}`, async () => {
    const f = await fixture()
    f.deps.env.CANDLE_API_KEY = key
    expect(await run(["swap", "status", "unknown-op", "--json"], f.deps)).toBe(1)
    const report = JSON.parse(f.stdout.text)
    expect(report.code).toBe("JOB_NOT_FOUND")
    expect(report.message).toContain(key.startsWith("cndl_live_") ? "key Abcd1234" : "key this key")
    expect(report.message).toContain("Nothing was resent")
    expect(report.suggestion).toContain("swap jobs only by the key that placed them")
  })
}

describe("BE-2569 (W2): one --json result shape for swap and trade", () => {
  const tokenArgs = [
    "swap",
    "SOL",
    mint,
    "--amount",
    "0.25",
    "--wallet",
    "tee",
    "--client-trade-id",
    "test-1",
    "--yes",
    "--json",
  ]
  const embeddedArgs = [
    "swap",
    "SOL",
    mint,
    "--amount",
    "1",
    "--wallet",
    embedded,
    "--client-trade-id",
    "test-1",
    "--yes",
    "--json",
  ]

  /** stdout is one JSON value (a single line), and none of the human lines are on it. */
  const only = (f: { stdout: { text: string } }) => {
    expect(f.stdout.text.trimEnd().split("\n")).toHaveLength(1)
    return JSON.parse(f.stdout.text)
  }

  test("base swap: signature and signatures come from payload.hashes, the response sits under raw", async () => {
    const f = await fixture({ swapSubmit: { success: true, payload: { hashes: [signature, "second"] } } })
    expect(await run(swapArgs, f.deps)).toBe(0)
    const out = only(f)
    expect(out).toMatchObject({ kind: "swap", clientTradeId: "test-1", signature, signatures: [signature, "second"] })
    expect(out).toHaveProperty("status")
    expect(out.raw.payload.hashes).toEqual([signature, "second"])
    expect(out.raw.quote.venue).toBe("jupiter")
    expect(f.stdout.text).not.toContain("Operation")
    expect(f.stderr.text).toContain("Operation")
  })

  test("token trade: the top-level signature is the primary one", async () => {
    const f = await fixture()
    expect(await run(tokenArgs, f.deps)).toBe(0)
    const out = only(f)
    expect(out).toMatchObject({
      kind: "trade",
      status: "executed",
      clientTradeId: "test-1",
      signature,
      signatures: [signature],
    })
    expect(out.raw.signature).toBe(signature)
    expect(f.stderr.text).toContain("Operation")
  })

  test("inline embedded execution has the same shape", async () => {
    const f = await fixture()
    expect(await run(embeddedArgs, f.deps)).toBe(0)
    const out = only(f)
    expect(out).toMatchObject({
      kind: "trade",
      status: "executed",
      clientTradeId: "test-1",
      signature,
      signatures: [signature],
    })
    expect(out.raw.wallet).toEqual(expect.any(String))
    expect(f.stderr.text).toContain("Operation")
  })

  test("replaying a stored job reports its hashes in the same shape", async () => {
    const f = await fixture({ swapJob: { status: "submitted", hashes: [signature] } })
    expect(await run(swapArgs, f.deps)).toBe(0)
    const out = only(f)
    expect(out).toMatchObject({
      kind: "swap",
      status: expect.any(String),
      clientTradeId: "test-1",
      signature,
      signatures: [signature],
    })
    expect(out.raw.job.hashes).toEqual([signature])
  })

  for (const action of ["replay", "status"]) {
    for (const primaryKind of ["trade", "bridgeDeposit"]) {
      test(`${action}: Hood operation metadata selects ${primaryKind} before approval hashes`, async () => {
        // GET /agent/swap/jobs returns operation.legs, not the submit's landedLegs.
        const job = {
          status: "confirmed",
          hashes: ["approval", "primary", "fee"],
          operation: {
            operationId: "op-1",
            status: "completed",
            legs: [
              { kind: "approval", status: "confirmed", hash: "approval" },
              { kind: primaryKind, status: "confirmed", hash: "primary" },
              { kind: "feeTransfer", status: "confirmed", hash: "fee" },
            ],
          },
        }
        const f = await fixture({ swapJob: job })
        expect(await run(action === "replay" ? swapArgs : ["swap", "status", "test-1", "--json"], f.deps)).toBe(0)
        const out = only(f)
        expect(out.signature).toBe("primary")
        expect(out.signatures).toEqual(["primary", "approval", "fee"])
        expect(out.raw.job).toEqual(job)
        expect(f.calls.every((call) => !call.path.endsWith("/build") && !call.path.endsWith("/submit"))).toBe(true)
      })
    }

    test(`${action}: a job's explicit primary and companion fee signatures survive`, async () => {
      const job = { status: "confirmed", signature: "trade", feeSignature: "fee", hashes: ["approval", "trade"] }
      const f = await fixture({ swapJob: job })
      expect(await run(action === "replay" ? swapArgs : ["swap", "status", "test-1", "--json"], f.deps)).toBe(0)
      const out = only(f)
      expect(out.signature).toBe("trade")
      expect(out.signatures).toEqual(["trade", "approval", "fee"])
      expect(out.raw.job).toEqual(job)
    })
  }

  for (const location of ["result", "payload", "job"]) {
    test(`${location}: explicit signature wins over chronological hashes and leg metadata, with fee deduplicated`, () => {
      const source = {
        signature: "explicit",
        feeSignature: "fee",
        signatures: ["approval", "fee", "explicit"],
        hashes: ["approval", "trade"],
        landedLegs: [{ kind: "trade", hash: "trade" }],
      }
      const input = { kind: "swap", ...(location === "result" ? source : { [location]: source }) }
      const out = swapJsonResult(input)
      expect(out.signature).toBe("explicit")
      expect(out.signatures).toEqual(["explicit", "approval", "fee", "trade"])
      expect(out.raw).toBe(input)
    })

    test(`${location}: chronological submit hashes yield to the trade leg`, () => {
      const source = {
        hashes: ["approval", "trade"],
        landedLegs: [
          { kind: "approval", hash: "approval" },
          { kind: "trade", hash: "trade" },
        ],
      }
      const out = swapJsonResult({ kind: "swap", ...(location === "result" ? source : { [location]: source }) })
      expect(out.signature).toBe("trade")
      expect(out.signatures).toEqual(["trade", "approval"])
    })
  }

  test("swap status uses the shape, and a job with no hash reports signature null and an empty list", async () => {
    const f = await fixture({ swapJob: { status: "built" } })
    expect(await run(["swap", "status", "test-1", "--json"], f.deps)).toBe(0)
    expect(only(f)).toMatchObject({ kind: "swap", clientTradeId: "test-1", signature: null, signatures: [] })
  })

  test("a declined quote still prints the shape", async () => {
    const f = await fixture({ prompt: "n" })
    expect(
      await run(
        swapArgs.filter((arg) => arg !== "--yes"),
        f.deps,
      ),
    ).toBe(5)
    expect(only(f)).toMatchObject({ kind: "swap", status: "cancelled", signature: null, signatures: [] })
  })
})

// BE-3140 (R97): `candle swap receipt`, spec section 9 T12 to T14.
describe("candle swap receipt", () => {
  const ROW = "/api/v1/agent/swap/by-client-id/"
  const RECEIPT = "/api/v1/agent/swap/receipts/"
  const settled = {
    state: "settled",
    legs: [],
    in: { asset: "SOL", raw: "1" },
    expectedOutRaw: "1",
    settledOutRaw: "876375",
    settledOutSource: "bridge_fill",
  }
  const refunded = {
    state: "failed",
    legs: [],
    in: { asset: "SOL", raw: "1" },
    expectedOutRaw: "1",
    bridgeStatus: "refund",
  }
  const missing = { success: false, error: { code: "RECEIPT_NOT_FOUND", message: "No receipt for this hash" } }

  /** Every request made, and a fake API answering by path. */
  function receiptFixture(routes: { row?: [number, unknown]; receipt?: [number, unknown] }) {
    const seen: { method: string; path: string }[] = []
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname
      seen.push({ method: init?.method ?? "GET", path })
      const route = path.startsWith(ROW) ? routes.row : path.startsWith(RECEIPT) ? routes.receipt : undefined
      if (!route) throw new Error(`Unexpected ${path}`)
      return Response.json(route[1], { status: route[0] })
    }) as typeof fetch
    const stdout = createCapture()
    const stderr = createCapture()
    const deps = createTestDeps({ fetch: fetcher, env: { CANDLE_API_KEY: "bound-key" }, stdout, stderr })
    return { deps, seen, stdout, stderr }
  }
  /** T14 (I1): every request any case below made. */
  const allSeen: { method: string; path: string }[] = []
  async function receipt(args: string[], routes: Parameters<typeof receiptFixture>[0] = {}) {
    const f = receiptFixture(routes)
    const code = await run(["swap", "receipt", ...args], f.deps)
    allSeen.push(...f.seen)
    return { ...f, code }
  }

  test("T12: both, neither, an extra positional, a bad id or a long hash is USAGE, exit 2, and nothing is read", async () => {
    for (const args of [
      [],
      ["0xabc", "--client-swap-id", "s-1"],
      ["0xabc", "0xdef"],
      ["--client-swap-id", "bad id!"],
      ["x".repeat(129)],
    ]) {
      const f = await receipt([...args, "--json"])
      expect(f.code).toBe(2)
      expect(JSON.parse(f.stdout.text)).toMatchObject({ ok: false, code: "USAGE" })
      expect(f.seen).toEqual([])
    }
  })

  test("T12/T13: the hash form prints the API's body on --json and the raw amount, never a guessed decimal", async () => {
    const body = { success: true, settlement: settled }
    const f = await receipt(["0xab/c", "--json"], { receipt: [200, body] })
    expect(f.code).toBe(0)
    expect(JSON.parse(f.stdout.text)).toEqual(body)
    expect(f.stderr.text).toContain("settled 876375 (raw units)")
    expect(f.seen).toEqual([{ method: "GET", path: `${RECEIPT}0xab%2Fc` }])
  })

  test("T13: the clientSwapId form prints 4.1's object, and settled <amount> <asset> from the row", async () => {
    const job = { clientSwapId: "s-1", outcome: "confirmed", to: "USDG", hashes: ["Leg1"] }
    const f = await receipt(["--client-swap-id", "s-1", "--json"], {
      row: [200, { success: true, job }],
      receipt: [200, { success: true, settlement: settled }],
    })
    expect(f.code).toBe(0)
    expect(JSON.parse(f.stdout.text)).toEqual({
      success: true,
      clientSwapId: "s-1",
      outcome: "confirmed",
      hashes: ["Leg1"],
      receipt: "read",
      settlement: settled,
    })
    expect(f.stderr.text).toContain("settled 0.876375 USDG")
    expect(f.seen.map((r) => r.path)).toEqual([`${ROW}s-1`, `${RECEIPT}Leg1`])
  })

  test("T13: a refunded bridge says so in its Settlement line", async () => {
    const f = await receipt(["0xabc"], { receipt: [200, { success: true, settlement: refunded }] })
    expect(f.code).toBe(0)
    expect(f.stderr.text).toContain("Settlement: failed (refunded)")
    const fallback = await receipt(["0xabc"], {
      receipt: [200, { success: true, settlement: { ...refunded, bridgeStatus: "fallback" } }],
    })
    expect(fallback.stderr.text).toContain("Settlement: failed (refunded, Relay fallback)")
  })

  test("T13: a confirmed row whose receipt 404s is not_found, exit 0, and prints M2", async () => {
    const f = await receipt(["--client-swap-id", "s-1"], {
      row: [200, { success: true, job: { outcome: "confirmed", hashes: ["Leg1"] } }],
      receipt: [404, missing],
    })
    expect(f.code).toBe(0)
    expect(JSON.parse(f.stdout.text)).toMatchObject({ receipt: "not_found", success: true })
    expect(f.stderr.text).toContain("The swap is confirmed, but this key cannot read its receipt")
  })

  test("T13: a partial row is not_written with one read; an in-flight row is no_hash", async () => {
    const partial = await receipt(["--client-swap-id", "s-1", "--json"], {
      row: [200, { success: true, job: { outcome: "partial", hashes: ["Leg1"], error: { code: "LEG2_FAILED" } } }],
    })
    expect(partial.code).toBe(0)
    expect(JSON.parse(partial.stdout.text)).toMatchObject({ receipt: "not_written", error: { code: "LEG2_FAILED" } })
    expect(partial.seen).toHaveLength(1)
    const inFlight = await receipt(["--client-swap-id", "s-1"], {
      row: [200, { success: true, job: { outcome: "in_flight", hashes: [] } }],
    })
    expect(inFlight.code).toBe(0)
    expect(inFlight.stderr.text).toContain("Read again later.")
  })

  test("T13: a hash 404 exits 1 with RECEIPT_NOT_FOUND and M1 as the suggestion", async () => {
    const f = await receipt(["0xnotours", "--json"], { receipt: [404, missing] })
    expect(f.code).toBe(1)
    const out = JSON.parse(f.stdout.text)
    expect(out).toMatchObject({ ok: false, code: "RECEIPT_NOT_FOUND" })
    expect(out.suggestion).toContain("Only the key that made a one-shot swap can read its receipt")
  })

  test("an unknown clientSwapId exits 1 with JOB_NOT_FOUND and the swap's not-found guidance", async () => {
    const f = await receipt(["--client-swap-id", "s-1", "--json"], {
      row: [404, { success: false, error: { code: "JOB_NOT_FOUND", message: "No swap with this clientSwapId" } }],
    })
    expect(f.code).toBe(1)
    const out = JSON.parse(f.stdout.text)
    expect(out).toMatchObject({ ok: false, code: "JOB_NOT_FOUND", details: { outcome: "unknown" } })
    expect(out.suggestion).toContain('No swap record under id "s-1"')
    expect(f.seen).toHaveLength(1)
  })

  test("T14 (I1): every request the command made was a GET to the receipt or by-client-id route", () => {
    expect(allSeen.length).toBeGreaterThan(5)
    for (const request of allSeen) {
      expect(request.method).toBe("GET")
      expect(/^\/api\/v1\/agent\/swap\/(?:receipts|by-client-id)\/[^/]+$/.test(request.path)).toBe(true)
    }
  })
})

/**
 * Surface roles 2.3: an agent wallet spent through `candle mcp`. The server is the real local MCP
 * server, reached by a client, with the runner `candle mcp` hands it. Each seed runs one call as
 * the CLI command and once as the MCP tool on twin fixtures, and the traces must match.
 */
describe("2.3: agent wallets through candle mcp", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const viaMcp = (f: Fixture, name: string, args: Record<string, unknown>) => callThroughCandleMcp(f.deps, name, args)

  /** Every request as sent, the relay signature checked against the signer and then set aside. */
  function trace(f: Fixture) {
    return f.calls.map((call) => {
      if (!call.path.endsWith("/sign")) return { path: call.path, body: call.body, key: call.headers.get("x-api-key") }
      const { authorizationSignature: signatureB64, body } = call.body as {
        authorizationSignature: string
        body: Record<string, unknown>
      }
      const bytes = canonicalAuthorizationPayloadBytes({ appId: "app", privyWalletId: "privy", body })
      expect(verify("sha256", bytes, pair.publicKey, Buffer.from(signatureB64, "base64"))).toBe(true)
      return { path: call.path, body, key: call.headers.get("x-api-key") }
    })
  }

  const sent = (f: Fixture) =>
    f.calls.filter(
      (call) =>
        call.path.endsWith("/submit") ||
        call.path.endsWith("/sign") ||
        call.path === "/api/v1/trade/agent/execute" ||
        call.body?.method === "sendTransaction",
    )
  const builds = (f: Fixture) => f.calls.filter((call) => call.path.endsWith("/build"))

  function random(seed: number) {
    let state = seed >>> 0
    return (below: number) => {
      state = (state + 0x6d2b79f5) >>> 0
      let t = state
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return (((t ^ (t >>> 14)) >>> 0) % below) as number
    }
  }

  /** One call as the CLI takes it and as the MCP tool takes it, drawn from a seed. */
  function parityCase(seed: number): { cli: string[]; tool: string; args: Record<string, unknown> } {
    const next = random(seed)
    const id = `seed-${seed}`
    const slip = next(5_001)
    const decimal = `${1 + next(40)}.${String(next(10_000)).padStart(4, "0")}`
    const shared = ["--wallet", "tee", "--client-trade-id", id, "--slippage-bps", String(slip), "--yes", "--json"]
    switch (seed % 5) {
      case 0:
        return {
          cli: ["swap", "SOL", "USDC", "--amount", decimal, ...shared],
          tool: "candle_swap",
          args: { from: "SOL", to: "USDC", amount: decimal, wallet: "tee", clientSwapId: id, maxSlippageBps: slip },
        }
      case 1: {
        const raw = String(1 + next(9_000_000))
        return {
          cli: ["swap", "USDC", "SOL", "--amount", decimalAmountOf(raw, 6), ...shared],
          tool: "candle_swap",
          args: { from: "USDC", to: "SOL", amountRaw: raw, wallet: "tee", clientSwapId: id, maxSlippageBps: slip },
        }
      }
      case 2:
        return {
          cli: ["swap", "SOL", mint, "--amount", decimal, ...shared],
          tool: "candle_trade",
          args: { mint, side: "buy", amount: decimal, wallet: "tee", clientTradeId: id, maxSlippageBps: slip },
        }
      case 3: {
        const percent = 1 + next(100)
        return {
          cli: ["swap", mint, "SOL", "--percent", String(percent), ...shared],
          tool: "candle_trade",
          args: { mint, side: "sell", percent, wallet: "tee", clientTradeId: id, maxSlippageBps: slip },
        }
      }
      default: {
        const symbol = `T${next(100_000)}`
        return {
          cli: [
            ...launchArgs.slice(0, 2),
            `Token ${seed}`,
            "--symbol",
            symbol,
            ...launchArgs.slice(5, 10),
            id,
            "--yes",
            "--json",
          ],
          tool: "candle_launch_token",
          args: {
            name: `Token ${seed}`,
            symbol,
            imageUrl: "https://example.test/image.png",
            wallet: "tee",
            clientLaunchId: id,
          },
        }
      }
    }
  }

  const decimalAmountOf = (raw: string, decimals: number) =>
    `${raw.padStart(decimals + 1, "0").slice(0, -decimals)}.${raw.padStart(decimals + 1, "0").slice(-decimals)}`

  for (let seed = 1; seed <= 15; seed += 1)
    test(`seed ${seed}: the MCP call sends the CLI's build request and signs the same payload`, async () => {
      const { cli, tool, args } = parityCase(seed)
      const scopes = ["swap:write", "launch:write"]
      const byCli = await fixture({ scopes })
      const byMcp = await fixture({ scopes })
      expect(await run(cli, byCli.deps)).toBe(0)
      const answer = await viaMcp(byMcp, tool, args)
      expect(answer.isError).toBe(false)
      const idField = { candle_swap: "clientSwapId", candle_trade: "clientTradeId" }[tool] ?? "clientLaunchId"
      const next = tool === "candle_swap" ? { next: agentWalletSwapNext(`seed-${seed}`) } : {}
      expect(answer.body).toEqual({ ...lastJsonOf(byCli.stdout.text), [idField]: `seed-${seed}`, ...next })
      // 3b: a launch named by label, with no chain, first reads the key's wallets to learn whether
      // it waits behind other calls on that Hood wallet. Every other request is the CLI's own.
      const sent = trace(byMcp)
      if (tool === "candle_launch_token")
        expect(sent.shift()).toEqual({
          path: "/api/v1/agent/wallets/trading",
          body: undefined as never,
          key: "bound-key",
        })
      expect(sent).toEqual(trace(byCli))
      expect(builds(byMcp)).toHaveLength(1)
    })

  const lastJsonOf = (text: string) => JSON.parse(text.trimEnd().split("\n").at(-1) ?? "")

  test("3b: candle_swap with percent sends what candle swap --percent sends", async () => {
    const shared = ["--wallet", "tee", "--client-trade-id", "pct-1", "--slippage-bps", "50", "--yes", "--json"]
    const byCli = await fixture()
    const byMcp = await fixture()
    expect(await run(["swap", "SOL", "USDC", "--percent", "12.5", ...shared], byCli.deps)).toBe(0)
    const args = { from: "SOL", to: "USDC", percent: 12.5, wallet: "tee", clientSwapId: "pct-1", maxSlippageBps: 50 }
    const answer = await viaMcp(byMcp, "candle_swap", args)
    expect(answer.isError).toBe(false)
    expect(answer.body).toEqual({
      ...lastJsonOf(byCli.stdout.text),
      clientSwapId: "pct-1",
      next: agentWalletSwapNext("pct-1"),
    })
    expect(trace(byMcp)).toEqual(trace(byCli))
    // 12.5% of the wallet's 2 SOL.
    expect(builds(byMcp)[0]?.body).toMatchObject({ amountRaw: "250000000" })
  })

  test("an omitted slippage is the 100 bps the MCP tools document, sent explicitly", async () => {
    const f = await fixture()
    const answer = await viaMcp(f, "candle_swap", { from: "SOL", to: "USDC", amount: "0.25", wallet: "tee" })
    expect(answer.isError).toBe(false)
    expect(builds(f)[0]?.body).toMatchObject({ amountRaw: "250000000", maxSlippageBps: 100 })
    expect(String(builds(f)[0]?.body.clientTradeId)).toMatch(/^swap-/)
  })

  for (const [kind, step] of [
    ["swap", "/api/v1/agent/swap/build"],
    ["swap", "/api/v1/agent/wallets/wallet/sign"],
    ["swap", "/api/v1/agent/swap/submit"],
    ["launch", "/api/v1/launch/self/build"],
    ["launch", "/api/v1/agent/wallets/wallet/sign"],
    ["launch", "/api/v1/launch/self/confirm"],
  ] as const)
    test(`a ${kind} lost at ${step} is sent once across a restart, an MCP retry and a CLI retry`, async () => {
      const f = await fixture({ failure: step })
      const tool = kind === "swap" ? "candle_swap" : "candle_launch_token"
      const args =
        kind === "swap"
          ? { from: "SOL", to: "USDC", amount: "0.25", wallet: "tee", clientSwapId: "test-1", maxSlippageBps: 50 }
          : {
              name: "Token",
              symbol: "TOK",
              imageUrl: "https://example.test/image.png",
              wallet: "tee",
              clientLaunchId: "launch-1",
            }
      const first = await viaMcp(f, tool, args)
      expect(first.isError).toBe(true)
      const sentAfterCrash = sent(f).length
      const retried = await viaMcp(f, tool, args)
      expect(await run(kind === "swap" ? swapArgs : launchArgs, f.deps)).toBeGreaterThanOrEqual(0)
      expect(builds(f)).toHaveLength(1)
      const broadcasts = f.calls.filter(
        (call) => call.path.endsWith("/submit") || call.body?.method === "sendTransaction",
      )
      expect(broadcasts.length).toBeLessThanOrEqual(1)
      if (step.endsWith("/submit") || step.endsWith("/confirm")) expect(sent(f)).toHaveLength(sentAfterCrash)
      expect(JSON.stringify(retried.body)).toContain(kind === "swap" ? "test-1" : "launch-1")
    })

  const unconfirmed = { code: "SWAP_FAILED", message: "unknown", stage: "unconfirmed", hashes: ["known-hash"] }
  for (const [tool, args, cli, submit] of [
    [
      "candle_swap",
      { from: "SOL", to: "USDC", amount: "0.25", wallet: "tee" },
      ["swap", "SOL", "USDC", "--amount", "0.25"],
      "/api/v1/agent/swap/submit",
    ],
    [
      "candle_trade",
      { mint, side: "buy", amount: "0.25", wallet: "tee" },
      ["swap", "SOL", mint, "--amount", "0.25"],
      "/api/v1/trade/agent/submit",
    ],
  ] as const)
    for (const [loss, options, exit] of [
      ["unconfirmed", tool === "candle_swap" ? { swapSubmitError: unconfirmed } : { tradeSubmitError: unconfirmed }, 3],
      ["unanswered", { failure: submit }, 1],
    ] as const)
      test(`${tool}: a send ${loss} with no id given answers with the generated id, which never sends twice`, async () => {
        const f = await fixture(options)
        const field = tool === "candle_swap" ? "clientSwapId" : "clientTradeId"
        const mcp = await candleMcpClient(f.deps)
        const runner = mcp.agentWallets?.runner
        const exits: number[] = []
        if (mcp.agentWallets && runner)
          mcp.agentWallets.runner = async (call) => {
            const outcome = await runner(call)
            exits.push(outcome.exitCode)
            return outcome
          }
        const lost = await mcp.call(tool, args).finally(() => mcp.close())
        expect(exits).toEqual([exit])
        expect(lost.isError).toBe(true)
        const id = String(lost.body[field])
        expect(id).toMatch(new RegExp(`^${tool === "candle_swap" ? "swap" : "trade"}-[0-9a-f-]{36}$`))
        expect(builds(f)[0]?.body.clientTradeId).toBe(id)
        const sentAtLoss = sent(f).length
        const retried = await viaMcp(f, tool, { ...args, [field]: id })
        expect(retried.body[field]).toBe(id)
        await run(
          [...cli, "--wallet", "tee", "--client-trade-id", id, "--slippage-bps", "100", "--yes", "--json"],
          f.deps,
        )
        expect(builds(f)).toHaveLength(1)
        expect(sent(f)).toHaveLength(sentAtLoss)
      })

  test("a wallet this key does not hold is refused before any build", async () => {
    const f = await fixture()
    const answer = await viaMcp(f, "candle_swap", {
      from: "SOL",
      to: "USDC",
      amount: "0.25",
      wallet: "other-keys-wallet",
    })
    expect(answer.isError).toBe(true)
    expect(builds(f)).toHaveLength(0)
    expect(sent(f)).toHaveLength(0)
  })

  for (const code of ["KEY_PAUSED", "STOP_ALL_ACTIVE", "KEY_LIMIT_EXCEEDED"])
    test(`the key's ${code} refusal reaches the agent and nothing is signed`, async () => {
      const f = await fixture({ swapBuildError: { code, message: `refused: ${code}` }, swapBuildStatus: 403 })
      const answer = await viaMcp(f, "candle_swap", { from: "SOL", to: "USDC", amount: "0.25", wallet: "tee" })
      expect(answer.isError).toBe(true)
      expect(answer.body.code).toBe(code)
      expect(sent(f)).toHaveLength(0)
    })

  test("a signer this machine does not hold fails with a next step and sends nothing", async () => {
    const f = await fixture()
    f.deps.store = createFakeStore({})
    const answer = await viaMcp(f, "candle_trade", { mint, side: "buy", amount: "1", wallet: "tee" })
    expect(answer.isError).toBe(true)
    expect(answer.body.code).toBe("SIGNER_UNAVAILABLE")
    expect(String(answer.body.message)).toContain("machine")
    expect(builds(f)).toHaveLength(0)
    expect(sent(f)).toHaveLength(0)
  })

  test("a locked keychain fails with its own next step and sends nothing", async () => {
    const f = await fixture()
    const locked =
      "No keychain available and no CANDLE_KEYRING_PASSPHRASE set; set it to use the encrypted file store on this machine"
    f.deps.store = {
      ...createFakeStore({}),
      get: async () => {
        throw new Error(locked)
      },
    }
    const answer = await viaMcp(f, "candle_swap", { from: "SOL", to: "USDC", amount: "0.25", wallet: "tee" })
    expect(answer.isError).toBe(true)
    expect(String(answer.body.message)).toContain("CANDLE_KEYRING_PASSPHRASE")
    expect(builds(f)).toHaveLength(0)
    expect(sent(f)).toHaveLength(0)
  })

  test("the embedded wallet stays the default: no wallet, or embedded, never reaches the CLI", async () => {
    const f = await fixture()
    const mcp = await candleMcpClient(f.deps)
    const runner = mcp.agentWallets?.runner
    let ran = 0
    if (mcp.agentWallets && runner)
      mcp.agentWallets.runner = async (call) => {
        ran += 1
        return runner(call)
      }
    try {
      for (const wallet of [undefined, "embedded", "main"])
        await mcp.call("candle_swap", { from: "SOL", to: "USDC", amount: "0.25", ...(wallet ? { wallet } : {}) })
    } finally {
      await mcp.close()
    }
    expect(runner).toBeDefined()
    expect(ran).toBe(0)
    expect(f.calls.some((call) => call.path.startsWith("/api/v1/agent/wallets/trading"))).toBe(false)
  })

  test("--read-only hands the server no runner", async () => {
    const f = await fixture()
    let agentWallets: unknown = "unset"
    f.deps.runMcpServer = async (_env, options) => {
      agentWallets = options
    }
    expect(await run(["mcp", "--read-only"], f.deps)).toBe(0)
    expect(agentWallets).toEqual({})
  })
})

/**
 * Surface roles 3b, invariants 2 and 3: a Solana agent-wallet trade through `candle mcp` that its
 * client cancels before the relay is asked to sign sends nothing; one cancelled after that
 * finishes. Whatever the order of cancel, retry and concurrency, one id sends at most once.
 */
describe("3b: cancel, retry and concurrency through candle mcp on a Solana agent wallet", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>
  const buy = { wallet: "tee", mint, side: "buy", amount: "0.25", clientTradeId: "sol-cancel" }
  const signs = (f: Fixture) => f.calls.filter((call) => call.path.endsWith("/sign"))
  const submits = (f: Fixture) => f.calls.filter((call) => call.path === "/api/v1/trade/agent/submit")
  const last = (output = "") => JSON.parse(output.trim().split("\n").at(-1) ?? "{}")
  function cancelAt(f: Fixture, path: (path: string) => boolean, cancel: AbortController) {
    const inner = f.deps.fetch
    f.deps.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await inner(input, init)
      if (!cancel.signal.aborted && path(new URL(String(input)).pathname)) {
        cancel.abort()
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return response
    }) as typeof fetch
  }

  test("cancelled after the build: the relay is never asked to sign and nothing is sent", async () => {
    const f = await fixture()
    const cancel = new AbortController()
    cancelAt(f, (path) => path === "/api/v1/trade/agent/build", cancel)
    const mcp = await candleMcpClient(f.deps)
    const outcomes = mcp.outcomes()
    try {
      await expect(mcp.call("candle_trade", buy, cancel.signal)).rejects.toThrow()
      const outcome = await outcomes[0]
      expect(outcome?.exitCode).toBe(5)
      expect(last(outcome?.output)).toMatchObject({ ok: false, code: "CANCELLED", clientTradeId: "sol-cancel" })
      expect(signs(f)).toEqual([])
      expect(submits(f)).toEqual([])
      // The id is spent here, so a retry with it sends nothing either.
      await mcp.call("candle_trade", buy)
    } finally {
      await mcp.close()
    }
    expect(signs(f)).toEqual([])
    expect(submits(f)).toEqual([])
  })

  test("cancelled while the relay signs: the trade is submitted, and a retry sends it no second time", async () => {
    const f = await fixture()
    const cancel = new AbortController()
    cancelAt(f, (path) => path.endsWith("/sign"), cancel)
    const mcp = await candleMcpClient(f.deps)
    const outcomes = mcp.outcomes()
    try {
      await expect(mcp.call("candle_trade", buy, cancel.signal)).rejects.toThrow()
      expect((await outcomes[0])?.exitCode).toBe(0)
      expect(submits(f)).toHaveLength(1)
      const retried = await mcp.call("candle_trade", buy)
      expect(retried.body.clientTradeId).toBe("sol-cancel")
    } finally {
      await mcp.close()
    }
    expect(signs(f)).toHaveLength(1)
    expect(submits(f)).toHaveLength(1)
  })

  test("two calls with one id at the same time send once", async () => {
    const f = await fixture()
    const mcp = await candleMcpClient(f.deps)
    try {
      const answers = await Promise.all([mcp.call("candle_trade", buy), mcp.call("candle_trade", buy)])
      expect(answers.map((answer) => answer.body.clientTradeId)).toEqual(["sol-cancel", "sol-cancel"])
    } finally {
      await mcp.close()
    }
    expect(f.calls.filter((call) => call.path === "/api/v1/trade/agent/build")).toHaveLength(1)
    expect(signs(f)).toHaveLength(1)
    expect(submits(f)).toHaveLength(1)
  })
})
