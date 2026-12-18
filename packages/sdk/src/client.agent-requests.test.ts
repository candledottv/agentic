import { describe, expect, test } from "bun:test"
import { AgentRequestError } from "./agent-requests"
import { CandleClient } from "./client"
import { CandleApiError } from "./errors"

const MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCaBNe2KwfDyz6sRvq6"

function fixture(answer: (path: string) => Response, apiKey: string | null = "cndl_live_key") {
  const calls: Array<{ method: string; path: string; key: string | null }> = []
  const client = new CandleClient({
    apiUrl: "https://api.test",
    ...(apiKey ? { apiKey } : {}),
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push({
        method: init?.method ?? "GET",
        path: `${url.pathname}${url.search}`,
        key: new Headers(init?.headers).get("x-api-key"),
      })
      return answer(url.pathname)
    }) as unknown as typeof fetch,
  })
  return { client, calls }
}

const refusal = (status: number, code: string, message: string) =>
  Response.json({ success: false, error: { code, message, retryable: false } }, { status })

describe("money moves need a key and pass the API's refusals through unchanged", () => {
  const writes: Array<[string, (client: CandleClient) => Promise<unknown>]> = [
    ["addLiquidity()", (c) => c.addLiquidity({ clientTradeId: "l-1", pool: MINT, token: MINT, amountRaw: "1" })],
    ["removeLiquidity()", (c) => c.removeLiquidity({ clientTradeId: "l-2", position: MINT })],
    ["claimLpFees()", (c) => c.claimLpFees({ clientTradeId: "l-3", position: MINT })],
    [
      "transfer()",
      (c) => c.transfer({ chain: "solana", asset: "SOL", amountRaw: "1", to: MINT, clientTransferId: "t" }),
    ],
  ]

  for (const [name, write] of writes)
    test(`${name} without a key sends nothing`, async () => {
      const { client, calls } = fixture(() => Response.json({}), null)
      await expect(write(client)).rejects.toThrow(`${name} requires an apiKey`)
      expect(calls).toEqual([])
    })

  test("a Write key's transfer is the API's SCOPE_MISSING, sent once and not retried", async () => {
    const { client, calls } = fixture(() => refusal(403, "SCOPE_MISSING", "This key needs transfer:write."))
    const error = await client
      .transfer({ chain: "solana", asset: "SOL", amountRaw: "1", to: MINT, clientTransferId: "t-1" })
      .catch((e) => e)
    expect(error).toBeInstanceOf(CandleApiError)
    expect(error.code).toBe("SCOPE_MISSING")
    expect(error.message).toContain("transfer:write")
    expect(calls).toHaveLength(1)
  })

  test("a destination the owner has not approved is the API's refusal, word for word", async () => {
    const message = "This address is not one of your wallets or an approved withdrawal address."
    const { client } = fixture(() => refusal(403, "TRANSFER_DESTINATION_NOT_APPROVED", message))
    const error = await client
      .transfer({ chain: "solana", mint: MINT, amountRaw: "max", to: MINT, clientTransferId: "t-2" })
      .catch((e) => e)
    expect(error.code).toBe("TRANSFER_DESTINATION_NOT_APPROVED")
    expect(error.message).toContain(message)
  })

  test("a transfer names exactly one of asset and mint, before anything is sent", async () => {
    const { client, calls } = fixture(() => Response.json({}))
    const error = await client
      .transfer({ chain: "solana", amountRaw: "1", to: MINT, clientTransferId: "t-3" } as never)
      .catch((e) => e)
    expect(error).toBeInstanceOf(AgentRequestError)
    expect(calls).toEqual([])
  })
})

describe("reads return the payload, not the envelope", () => {
  test("getTransfer, listWithdrawalAddresses and getLpOperation", async () => {
    const transfer = { clientTransferId: "t/1", state: "sent", signature: "sig" }
    const address = {
      id: "w1",
      address: MINT,
      chain: "solana",
      createdAt: 1,
      activationState: "pending",
      activeAfter: 86_400_001,
    }
    const { client, calls } = fixture((path) =>
      path.startsWith("/api/v1/agent/transfer/")
        ? Response.json({ success: true, transfer })
        : path === "/api/v1/agent/withdrawal-addresses"
          ? Response.json({ success: true, addresses: [address] })
          : Response.json({ success: true, clientTradeId: "l-1", state: "confirmed", signature: "sig" }),
    )
    expect(await client.getTransfer("t/1")).toEqual(transfer)
    expect(await client.listWithdrawalAddresses()).toEqual([address] as never)
    expect(await client.getLpOperation("l-1")).toEqual({
      clientTradeId: "l-1",
      state: "confirmed",
      signature: "sig",
    } as never)
    expect(calls.map((c) => c.path)).toEqual([
      "/api/v1/agent/transfer/t%2F1",
      "/api/v1/agent/withdrawal-addresses",
      "/api/v1/agent/lp/operations/l-1",
    ])
  })

  test("findTokens, getPriceHistory and getTokenForensics", async () => {
    const token = { mint: MINT, name: "Bonk", symbol: "BONK", image: "", chain: "solana" }
    const { client, calls } = fixture((path) =>
      path === "/api/v1/search"
        ? Response.json({ tokens: [token], users: [], agents: [] })
        : path.endsWith("/candles")
          ? Response.json({ success: true, chain: "solana", mint: MINT, interval: "1h", candles: [] })
          : Response.json({ success: true, forensics: { flags: [] } }),
    )
    expect(await client.findTokens("bonk", { limit: 3 })).toEqual([token] as never)
    expect(await client.getPriceHistory({ mint: MINT, interval: "1h" })).toEqual({
      chain: "solana",
      mint: MINT,
      interval: "1h",
      candles: [],
    } as never)
    expect(await client.getTokenForensics("solana", MINT)).toEqual({ flags: [] })
    expect(calls.map((c) => c.path)).toEqual([
      "/api/v1/search?q=bonk&limit=3",
      `/api/v1/markets/solana/${MINT}/candles?interval=1h`,
      `/api/v1/markets/solana/${MINT}/forensics`,
    ])
  })

  test("finding a token needs two characters, and nothing is sent for less", async () => {
    const { client, calls } = fixture(() => Response.json({ tokens: [] }))
    await expect(client.findTokens(" b ")).rejects.toBeInstanceOf(AgentRequestError)
    expect(calls).toEqual([])
  })

  test("keyless reads send no key header when none is configured", async () => {
    const { client, calls } = fixture(() => Response.json({ tokens: [] }), null)
    await client.findTokens("bonk")
    expect(calls[0]?.key).toBeNull()
  })
})
