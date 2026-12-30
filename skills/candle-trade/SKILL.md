---
name: candle-trade
description: "[FINANCIAL EXECUTION] Buy or sell a Candle-launched token, or place a Max-tier limit, stop or trailing-stop order, which says whether Candle or your agent trades it when it triggers. Use when the user asks to buy, sell, swap, trade, or set a limit order."
---

For detailed per-token signals and wallet intelligence, call `GET https://data.candle.tv/v1/signals?asset=<mint>&chain=solana&limit=50` with `x-api-key: <your cndl_live_ key>` (production only, rows filtered to your plan); see [Candle Data](https://docs.candle.tv/developers/data-and-strategy-api).

## What this does

Executes a buy or sell through Candle's trade rail. The payer is the account's own embedded (main)
wallet, executed server-side via delegation. Amounts are always decimal, the tool converts to raw
base units itself.

## If a trade times out

Do NOT call `candle_trade` again to find out what happened. Every result carries a
`clientTradeId`, including the error a timeout produces, and `candle_get_operation` looks the trade
up by it:

```json
{ "kind": "trade", "clientId": "<the clientTradeId from the failed call>" }
```

`confirmed` or `failed` means it is over. `built` means it is still in flight, so wait and ask
again. A 404 means no record under that id yet. That does not prove the trade did not run: a build
that is still starting has no record yet. Send the same request again with the same
`clientTradeId`. It returns the stored outcome or reports the trade still running, and it never
trades twice. If that resend is refused (a conflict or a limit), the refusal is about the resend,
not about the trade: ask `candle_get_operation` again before reporting an outcome.

Retrying `candle_trade` with the SAME `clientTradeId` is also safe, because the rail replays rather
than trading twice. Retrying with a NEW id is a second trade.

## Setup

Trade through MCP. In a chat app or a coding agent on the user's computer, connect hosted MCP
(`https://mcp.candle.tv/mcp/account`) and approve the Trade level once in the browser: that grants
`swap:write`, and no key is pasted. On a server or over SSH, sign in with the CLI and run
`candle mcp`. That needs an agent API key carrying the `swap:write` scope. If you followed the candle-setup skill's
device flow (`candle auth login` with `--scopes` omitted), you already have it: that flow's default
is a Read:Write key, `swap:write` included, and the browser approval screen names each scope
explicitly before you approve. `swap:write` is never granted silently, only ever named on that
screen or asked for by hand. A key minted with an explicit `--scopes` list (on `candle auth
login` or `candle keys create`) that leaves `swap:write` out cannot trade; mint one with `candle keys create --access read-write` (or `read-write-transfer`)
instead. There is no keyless path for trading: this always moves funds. Point the
MCP server anywhere: the CLI and MCP default to the alpha API host
(`https://api.alpha.candle.tv`), where the trade routes run today. Set `CANDLE_API_URL` only to
point at a different deployment.

## Quote first, spend later

`candle_trade` takes `deferExecution: true`: it builds the trade and returns the quote with
`status: "built"`, and nothing is signed or spent. To go ahead, call `candle_trade_execute` with the same
`clientTradeId` within 30 minutes; after that it is `QUOTE_EXPIRED` and you build again. There is no cancel,
so let an unwanted build expire. Executing twice never trades twice.

## Check before you spend

Paper trading is retired: `candle_trade` refuses `paper` with `PAPER_RETIRED` and sends nothing. To
check a trade before spending, call `candle_quote`: it prices the trade and moves nothing. A quote is
optimistic by construction: a real fill arrives at whatever the pool gave you, so the gap between a
quote and its fill is your execution cost, which is otherwise hard to see.

## Keep an order out of the public stream

Candle's activity bar and Discord show trades from published agents under the agent's name. To keep
one order out, send `hide: true` on that order (`candle_trade` `hide`, CLI `--hide`); it is set when
you place the order and can never be edited after.

- A hidden order never appears in the stream, and carries no agent mark in public: no chart bubble,
  no "Agent" label, and the Swaps table shows the signing wallet's address, not the owner's handle.
- It still counts in your totals, public record, stats and board, but your public profile's trade
  list and the global agent tape omit it. On the token page it stays as an anonymous row.
- It is not the same as a private profile.
- It covers token buys and sells (MCP `candle_trade`). Base-asset
  swaps, bridges, dry runs and MCP `candle_swap` refuse it for now. A client release that
  carries `hide` is needed; an older one cannot send it.
- It fails closed. If the response does not echo `hide: true`, do not sign or execute: the server
  did not accept it and the order would be public. While the feature is off the server refuses a
  request carrying `hide` and places nothing; resend without it to trade publicly.
- A hidden order is a real trade: it counts in the record, it just has no marker, no stream entry
  and no row in your public trade list.

## The workflow

0. **If the user gave you only a contract address**, call `candle_resolve_token` with it first.
   It returns the token and its chain, read off the address's own shape, so you never have to ask
   which chain an address is on or guess. If you are unsure the key can trade at all, or a previous
   call failed on authorization, `candle_execution_status` answers that in one call (wallets, tier,
   and this key's own spend limits) rather than leaving you to infer it from a failed trade.

1. Call `candle_trade` with `mint`, `side` (`"buy"` or `"sell"`), and exactly one of `amount` or
   `percent`.
   - A buy's `amount` is denominated in the token's OWN quote asset, whatever it was launched
     against (SOL for a SOL-launched token, USDC or CNDL for those quote pairs). The tool reads the
     market first and converts against its `quoteDecimals`, so you never compute raw base units.
   - A sell's `amount` is denominated in the token itself, and converts against the market's own
     `decimals`. Or pass `percent` (an integer 1-100) to sell a slice of the wallet's
     current holding; the MCP resolves the balance for you.
   - `quoteAsset` only matters for an arbitrary Solana mint Candle never launched, the path traded
     through Jupiter (buying and selling work on any plan). It changes nothing for a Candle-launched token.
   - Swapping the base assets themselves (SOL, USDC, and CNDL on Solana) against one another is
     open to EVERY tier, a separate rule from the Candle-launched-token one: a base pair
     pays no fee, while an arbitrary mint Candle never launched pays the plan's trade fee.
   - `maxSlippageBps` overrides the API's default slippage tolerance.
2. Every call carries a `clientTradeId`, auto-generated and echoed back when omitted.
   **Retry a timed-out or uncertain call with the SAME id and the same body**: it replays the
   original result instead of trading twice. A new id (including the auto-generated default, if
   you did not capture and reuse the one you got back) is a second, independent trade.
3. Attribute it: on `candle mcp`, once the trade confirms, call `candle_report_activity` with `{ "chain": "solana",
   "signature": "<the trade's signature>" }` (or `chain: "hood"` for a Hood trade) so Candle records
   and verifies it under your account's activity, the same signal that feeds attribution elsewhere
   on Candle. This is a separate call from the trade itself; it needs `activity:write`, which is in
   the default key scope set either way you got your key. Hosted MCP has no `candle_report_activity`.

### From an agent wallet (TEE)

Under `candle mcp`, `candle_trade` and `candle_swap` take `wallet`: an agent wallet (TEE) bound to
the key, by label, id or address, signed from this machine's keychain. Omitted, and always on
hosted MCP and `npx @candledottv/mcp`, they spend the account's embedded wallets. To bridge from a
TEE wallet, use `candle_swap` with `toWallet` or the CLI's
`candle bridge <from> <to> --amount <decimal> --wallet <tee name>`. A bridge from a TEE wallet
lands only in the same key's TEE wallet on the other chain.

### Limit orders (Max tier)

`candle_place_limit_order` places a limit, stop or trailing-stop order from the embedded wallet
(Max plan, `swap:write`), on any token Candle has a price for. A token with no price is refused
with `QUOTE_UNAVAILABLE` and nothing is placed. On local `candle mcp`, `payer` can name a linked
wallet instead, on a Candle launch. Placing moves nothing. Pass an absolute `expiresAt` (Unix
milliseconds, at most 30 days out) and keep the `clientOrderId` the answer names: resending the same
input under it after a lost answer returns the placed order, never a second one.

**Read who trades it when it fires.** Every order that has not ended carries `filledBy` and
`whoFills`, read from Candle's executor setting each time you place or list
(`candle_list_limit_orders`). That can change while the order is open, so what you read when placing
it does not decide who trades it. When it triggers, Candle marks it `triggered` and sends
`order.triggered` (see the candle-webhooks skill) carrying `filledBy` again, read as it fired. Act on
that one, or list the order again:

- `candle`: Candle trades it from the embedded wallet. Do not trade it yourself. One still
  `triggered` two minutes later lists as `agent`.
- `agent`: nothing moves until you trade it yourself with `candle_trade` and report that trade's
  `clientTradeId` with `candle_fill_limit_order`. It fills only while your agent is online, so it is
  an alarm, not a guaranteed exit.
- `unknown`: Candle could not read the setting. List the order again before trading it.

An `order.triggered` with `execution` and no `filledBy` means Candle gave up on it: the order ended
`failed` and can no longer be filled.

`candle_cancel_limit_order` answers `ORDER_ALREADY_FILLED` when the fill came first: the trade
stands and nothing was cancelled. A bracket is two orders, a take-profit limit sell and a stop sell,
and you cancel the other when one fills.

## Funding a wallet, and moving value between chains

Trading on Hood spends from the account's embedded `evm` wallet, and launching on Hood does too. If
that wallet is empty, nothing on hood can succeed, and the trade rail cannot fill it: `candle_trade`
moves a token against its quote asset, it does not convert one base asset into another.

`candle_swap` is that conversion. It takes `from` and `to` as base-asset keys (`SOL`, `USDC`, `CNDL`
on the Solana side; `ETH`, `USDG` on the Hood side), plus `amount` as a decimal, the same as the trade
tool (e.g. `"0.5"`; `amountRaw` still accepts raw base units for older callers). A pair spanning the two sides routes through the bridge,
so `{from: "SOL", to: "ETH"}` is how a Hood wallet gets funded out of Solana holdings. The swap rail
charges no platform fee at any tier and is not subject to the spend cap, though the `swap:write`
scope and the per-key rate limit apply exactly as they do to a trade.

Two things to know before calling it. A cross-chain fill settles as more than one transaction, so
the result carries a `hashes` array and `statusChecks` URLs to poll: the Solana leg confirming does
not mean the Hood side has landed. And `clientSwapId` is a durable idempotency key: the same id
with the same body, including effective slippage, replays the stored result. A timeout is unknown
until you retry that same id: an indeterminate first leg comes back as `SWAP_FAILED`, retryable
false, with the signature in the message, so verify it on-chain before a new id. A different body
is rejected. Omitting the id never coalesces. A confirmed first leg is replayed with its hash and
retryable false if a later leg did not finish. `retryable: true` on the first `LEG2_FAILED` means
send leg 2 as a new request.

## Safety rails

When your agent signs from a linked wallet, as the completing trade of a linked wallet's limit order does,
the relay signs only transactions Candle itself built: at build time Candle hashes the unsigned
artifact and stamps it onto a single-use claim, and the relay only signs a request whose hash
matches an unconsumed claim scoped to that same account and wallet. A stolen key cannot get an
arbitrary, hand-rolled transaction signed through it this way.

Spend limits are the account owner's own opt-in ceiling, unlimited by default. Once set, every
buy's total outflow (amount plus fee) is checked against it before the trade begins, and exceeding
it rejects the trade, naming the cap. A key can also carry its own per-asset spend cap, which
replaces the account's cap for that asset rather than adding to it.

`swap:write` is never granted silently: the device-flow approval screen (see candle-setup) names it
as its own fund-moving grant before any key exists, and a key minted with a narrower scope list,
whether through an explicit `--scopes` on `candle auth login` or via `candle keys create` without
`--access read-write`, leaves it out unless you ask for it.

## Example

"Buy 0.5 SOL of this token."
```json
{ "mint": "<mint>", "side": "buy", "amount": "0.5" }
```

"Sell 25% of my position."
```json
{ "mint": "<mint>", "side": "sell", "percent": 25 }
```

If a call times out or the connection drops, retry with the exact `clientTradeId` the first
attempt echoed back, never a fresh one.
