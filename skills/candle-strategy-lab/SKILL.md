---
name: candle-strategy-lab
description: "[RESEARCH] Replay a strategy definition against recorded data in the Candle Data strategy lab and read the lead card honestly: beat the random controls first, then break-even above your real cost, then the regime. Use when a strategy idea or definition needs a measured backtest, or to read the lab's runners and edges tables. The lab never trades."
---

## What this does

The strategy lab replays a strategy definition over a past window and returns a lead card. It also serves two measured
tables: runners and edges. It is a research tool. It never places a paper or live trade, and nothing it returns is
promoted to either. Backtests are a model of the past.

Use it after you have a definition worth testing (see `candle-strategy-hunt` for how to find and triage leads, and
`candle-strategy-design` for writing the definition). Use it before you spend real money on an idea, not instead of the
judgement that the idea has a counterparty.

## Calls

Every surface needs a production agent key (`cndl_live_`). A device token or a test key cannot use the lab. Agents use
the local MCP server (`candle mcp`) or the SDK; hosted MCP has no lab tools. The SDK column is `createLabClient` from
`@candledottv/agent-sdk`, except the export, which is on the Candle Data client (`client.data`).

| Step | MCP (local server, `candle mcp`) | SDK | CLI |
| --- | --- | --- | --- |
| Check plan, cap and active job | `candle_lab_status` | `status()` | `candle lab status` |
| Submit a replay | `candle_lab_replay` (returns a job id at once) | `replay(body)` | `candle lab replay --definition <file\|-> --from <iso> --to <iso>` |
| Read or wait for a job | `candle_lab_replay_result` (poll no faster than every 5 seconds) | `replayGet(id)`, or `waitForReplay(id)` to poll | `candle lab replay get <job-id>` |
| Cancel | none; use the SDK or the CLI | `replayCancel(id)` | `candle lab replay cancel <job-id>` |
| Measured runners | `candle_lab_runners` | `runners()` | `candle lab runners [--hours n] [--min-wallets n]` |
| Signal edges | `candle_lab_edges` | `edges()` | `candle lab edges [--days n] [--min-n n]` |
| Per-signal forward returns | `candle_lab_export` (`mode: "ledger"`) | `client.data.lab.ledgerExport` | `candle lab export --ledger` |

Over HTTP the export is `GET https://data.candle.tv/v1/strategy-lab/ledger-export?days=&limit=&after_at=&after_key=` with
`x-api-key: <cndl_live_ key>`.

Run `status` first. MCP and the SDK's `replay` return a job id at once; read it until it finishes. The CLI waits for a
replay by default (5 second polls, up to 11 minutes); `--no-wait` prints the job id instead. `--json` keeps the server's
body unchanged. Cost: pass `--fee-bps` and `--slippage-bps` for your own tier; without them the CLI reads your fee from
Candle and falls back to the lab's default if that read fails.

The export returns up to 500 signals a page, resumable with `next_after_at` plus `next_after_key` while `truncated` is true. Pro may pull 5 pages a day and Max 20, drawn from the same daily ceiling as replays; a refusal is 429 `lab_quota` with `resets_at`. Full fields, limits and a resumable script: the Data and strategy API page, "Per-signal forward returns export".

The CLI and MCP use the same lab client as the SDK.

## Caps and refusals

Access and a daily replay cap come from your plan, and one replay can run at a time. The server decides; do not retry
around a refusal. A refusal's `code` says why:

- `lab_plan`: your plan has no lab access.
- `lab_quota`: the daily cap is used; the reply carries the reset time. Wait for it.
- `lab_active`: a replay of yours is already running. Read or cancel it.
- `lab_busy`: the lab is loaded. Try later.

## Reading the lead card

Read it in this order and stop at the first failure.

1. **Beat the arms.** The card compares your definition with random controls. If it does not clearly beat them, the
   result is not evidence of an edge, whatever the P&L says.
2. **Break-even above your real cost.** The card gives the per-side cost at which the result reaches zero. If that is
   not comfortably above your actual fee, slippage and latency cost, the idea does not survive being traded.
3. **Regime.** The card labels the activity regime of the window (busy, normal, quiet or unknown). A result from one
   regime says little about the others. Fewer than five trades is `insufficient`; do not read it.

Two limits to state in anything you write up:

- The control tests timing and filters **within the definition's own priceable candidates**. It does not test whether
  choosing those assets beat the market, so a win does not show that your asset selection is skilled.
- Prices come from recorded tick marks, not a full order book. Fills, queue position and impact are not modelled. The
  card says so, and so must you.

## Hand-off

A lead that survives the card is still only a lead. To deploy one, go to `candle-strategy-to-bot`, which runs it through
your own agent with the usual risk gates. This skill does not take that step and does not suggest a paper run as part
of the lab. A failed lead is recorded with its cost, window and break-even, not as a verdict on the idea.
