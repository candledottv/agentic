---
name: candle-setup
description: "[SETUP] Connect a coding agent to Candle: start with Hosted MCP on your computer, or install the CLI for servers/SSH, agent wallets (TEE), transfers, and the full local toolset (candle mcp), plus optional 24-word self-custody vault and TEE wallets. Use when the user asks to install, log in, authenticate, configure credentials, set up a wallet for an agent, or connect their Candle account."
---

## What this does

Connects a user's Candle account to their agent in **one browser approval** with zero API key
copy-paste and zero vault setup required for a first trade. Pick the route that matches where the
agent runs:

| Where the agent runs | Route |
| --- | --- |
| Coding agents on your computer (Claude Code, Cursor, Codex, OpenCode, Windsurf) and chat apps | **Hosted MCP first** (`https://mcp.candle.tv/mcp/account`). One browser approval on `/agents/connect`, nothing to install. Trade delegates the embedded wallet in-page and covers swaps, launches, and LP, plus an optional unchecked-by-default **Trade Hyperliquid perps** checkbox (embedded deposits included, withdrawals excluded). |
| Servers and SSH (no browser on the same machine) | **CLI sign-in, then `candle mcp`**. Run `candle auth login --start --no-browser --json`, have the user approve on their laptop or phone, run `candle auth login --complete --json`, and trade through `candle mcp`. |
| Agent wallets (TEE), transfers, or the full local toolset (lab replays, Candle Data signals/preflight, wallet tracking) | **Install the CLI** for setup, sign-in, and custody, and **trade through `candle mcp`** (never CLI trading commands). |

Every other skill that writes (`candle-launch`, `candle-trade`, `candle-webhooks`) works once
connected. Embedded-wallet trading, launching, LP, and Hyperliquid perps all work with zero vault
or TEE setup.

For users who later want dedicated agent wallets (TEE), transfers, or self-custody on this machine,
the optional [Self-Custody Upgrade (Optional)](#self-custody-upgrade-optional) section below covers
the two custody tiers: the local 24-word vault (Tier 1) and TEE wallets (Tier 2) promoted out of
it. Custody tiers are not the account plans (Free, Pro, Max).

## Setup

This is the setup skill; there is no prerequisite. The `candle-market` skill's read tools never
need any of this: they work with no key at all. Never force 24-word vault setup or TEE wallet
promotion before a user's first trade.

## Default Path on Your Computer: Hosted MCP (Zero Install)

When the user is on their own computer in a coding agent or chat app and does not need TEE wallets,
transfers, lab replays, or wallet tracking, start with Hosted MCP:

1. Add `https://mcp.candle.tv/mcp/account` as a remote MCP server in the client.
2. In the browser page (`/agents/connect`), the user chooses **Read** (no wallet delegation needed)
   or **Trade** (delegates the embedded wallet automatically in-page on **Approve**; includes swaps,
   launches, and LP). If they also want embedded-wallet Hyperliquid perps writes and deposits, they
   tick the separate **Trade Hyperliquid perps** checkbox under Trade (unchecked by default;
   withdrawals are never available hosted).
3. Verify with `candle_execution_status` (spends nothing). Stop here unless the user needs servers/SSH,
   TEE wallets, transfers, or the full local toolset.

## CLI + Local MCP Path (Servers/SSH, Agent Wallets, Transfers, or Full Local Toolset)

Use this path on servers and SSH (hosted OAuth needs a local browser) or when the user needs TEE
wallets, transfers, or the full local toolset (lab replays, Candle Data signals/preflight, wallet
tracking). Install the CLI for setup, sign-in, and custody, and trade through `candle mcp`.

1. **Install the Candle CLI** (macOS 13 or later, or Linux):
   `curl -fsSL https://candle.tv/install.sh | bash`, or with Homebrew:
   `brew install candledottv/tap/candle`. On macOS 12 or earlier use the npm package, which runs on
   Node 18+: `npm i -g @candledottv/cli`. With no npm and no `install.sh`:
   `bunx github:candledottv/agentic candle auth login --start --json`.
   Interactive terminal users can also run `candle setup`, which runs single-consent login, prints
   embedded wallet addresses and balances, shows the skill and MCP install lines, and finishes with
   `candle doctor`.
2. **Start non-blocking sign-in (coding agents):**
   Run:
   ```bash
   candle auth login --start --json
   ```
   (On a server or over SSH without a local browser, pass `--no-browser` so the user approves from
   their laptop or phone: `candle auth login --start --no-browser --json`. On a fresh install with no
   profiles, the CLI defaults to `https://api.alpha.candle.tv`; pass `--api-url` only for another
   deployment. Pass `--perps` to also request `perps:write` for embedded-wallet or TEE perps,
   `--read-only` for read-only access with embedded wallet denied, or `--embedded-wallet deny` to
   opt out of single-consent.)
   `--start` exits `0` immediately and prints `{ stage: "pending", profile, apiUrl, userCode, verificationUri, expiresAt }` on stdout without blocking or printing `deviceCode`.
3. **Ask the user to approve once in their browser:**
   Show the user the 8-character `userCode` and `https://alpha.candle.tv/dev/agent/device` (or the
   full approval URL). On that single page the user reviews the client name and scopes (`swap:write`
   included, zero withdrawal scopes) and clicks Approve. Single-consent delegates their embedded
   wallet automatically right on that page with zero Agents tab detour and zero key copy-paste.
4. **Complete sign-in and save credentials:**
   Once the user says they approved (or while polling briefly with `--timeout <seconds>`, 1 to 600,
   default 15), run:
   ```bash
   candle auth login --complete --json
   ```
   - Exit code `3` means approval is still pending; wait for the user and run `--complete --json`
     again.
   - Exit code `0` means approval succeeded. Both credentials are stored automatically in macOS
     Keychain or Linux Secret Service (or AES-256-GCM `~/.config/candle/credentials.enc` when no
     keyring exists; on a headless box set `CANDLE_KEYRING_PASSPHRASE` before `--start` so the
     encrypted-file store works without a TTY) and are never printed in plaintext.
5. **Check balances and connect `candle mcp`:**
   Run `candle doctor --json` and `candle wallets --json` (or `candle_execution_status` and
   `candle_get_spendable_balances` once MCP is wired) to verify credentials, embedded wallet
   delegation, and balances. Wire the full local toolset without putting any key in a config file:
   ```bash
   candle mcp --print-config
   ```
   Trade, launch, manage LP, and run Hyperliquid perps through `candle mcp` (continue with
   `candle-trade` or `candle-launch`). Standalone `npx --yes @candledottv/mcp` is strictly for
   keyless public reads or an explicit key (`CANDLE_AGENT_API_KEY` / `CANDLE_API_KEY_FILE`).

## Self-Custody Upgrade (Optional)

Skip this section unless the user explicitly asks for self-custody keys on this machine, dedicated
per-strategy TEE wallets, or transfers out of a TEE wallet. (The account's embedded wallet already
works for swaps, launches, LP, and Hyperliquid perps without a TEE wallet.) Never run a vault
unlock, `promote`, or `confirm` prompt on the user's behalf: the owner types those in their own
terminal.

1. **Create the local vault (Tier 1):**
   `candle vault init` creates `~/.config/candle/vault.enc` with one passphrase factor (eight
   generated words, shown once; `--own-passphrase` to type your own) and a 24-word recovery phrase,
   and no key yet. `candle vault phrase show` displays the 24 words on the terminal for paper
   backup, and `candle vault new-key --chain solana --label treasury` derives a cold key (use
   `--chain evm` for Hood and Hyperliquid perps). Add a FIDO2 security key with
   `candle vault factor add security-key` (or Touch ID on supported Macs with
   `candle vault factor add touch-id`), then verify a copy with `candle vault backup --to <path>`.
   The vault is the user's to open; an agent never gets its passphrase or security key.
2. **Give the agent a TEE wallet (Tier 2) by promoting a vault key:**
   `candle vault promote --from <cold label>` derives a fresh TEE wallet pinned to that cold key;
   `candle vault promote --in-place <label> --sweep-to <cold label> --rpc-url <url>` promotes an
   existing key at its own address; `candle vault promote-batch --pairs-from <file> --rpc-url <url>`
   does many at once. An EVM vault key (`candle vault new-key --chain evm`) promotes the same way
   into a Hood TEE wallet, with `--sweep-to` naming a cold EVM vault key. Each promote shows what is
   being handed over and asks the user to type `confirm`. `--to-key <prefix|label>` binds the wallet
   to another of the user's keys. The pinned vault key is where `candle tee sweep` and
   `candle vault demote` send funds home. Trade the wallet from the machine that promoted it (or a
   machine holding its approved key signer). Every Solana command uses `--rpc-url`, else
   `CANDLE_SOLANA_RPC_URL`, else the profile's RPC (`candle profile set <name> --rpc-url`), else the
   public endpoint (which refuses a promote's token-authority scans, so pass your own); only
   `vault restore`'s gap scan needs `--rpc-url` itself.
3. **Mint additional keys at specific access levels:**
   Run `candle keys create --access read|write|withdraw` (`read-write` and `read-write-transfer`
   remain aliases for `write` and `withdraw`): Read changes nothing, Write trades and launches and
   cannot move funds, and only Withdraw can move funds between the account's own wallets, to
   approved addresses, and out of a TEE wallet with `candle transfer`. A perps-only key uses
   `--access trade-perps` (`account:read` plus `perps:write`). The levels and the active key limit
   are in https://docs.candle.tv/developers/agent-access#access-levels, and what a trusted wallet
   allows is in https://docs.candle.tv/developers/agent-wallets#trusted-wallets.
   `candle keys list` and `candle keys revoke <prefix>` manage keys, and `candle keys wallets
   <prefix>` shows which wallets a key's profile may use. `candle keys access <prefix|label|self>
   --access ...` changes an existing key's level in place (widening needs the device token and is
   confirmed at a terminal; `self` can only narrow), and `--history` lists its changes. Unlike
   single-consent `candle auth login`, a key created with `candle keys create` still denies the
   account's embedded wallet by default unless created with `--embedded-wallet allow` or later
   allowed with `candle keys update <prefix|label> --embedded-wallet allow`.
4. **Import existing wallets or run headless:**
   `candle wallets` shows the account's embedded and linked wallets, with Signer and Trusted
   columns. `candle wallets import --chain solana` (or `evm`) links a wallet the user already owns:
   the private key is read from `--key-file` or a hidden prompt, never a command argument, and is
   sealed before it leaves the machine. `candle wallets revoke <wallet-id>` unlinks one.
   For CI or headless automation, skip the keyring entirely: set `CANDLE_API_KEY` (and
   `CANDLE_DEVICE_TOKEN` only where owner commands run) in the environment.

The full custody guide is https://docs.candle.tv/developers/cli-custody, and every command and flag
is in https://docs.candle.tv/developers/cli.

## Which command do I need?

Match the task, not the noun: "make this key use these wallets" is a rebind, not `keys wallets set`.

| I want to | Run |
| --- | --- |
| Start or finish non-blocking single-consent login | `candle auth login --start --json`, then `candle auth login --complete --json` |
| Check credentials, delegation and health | `candle doctor` |
| Wire local MCP tools without a key in config | `candle mcp --print-config` |
| Give a key TEE wallets, or move them to another key | `candle tee rebind <wallets...> --to-key <key>` (or `--label-prefix <p>` for many) |
| Let a key use a linked wallet you imported | The agent console's Agents tab, signed in (`keys wallets set` from a key can only narrow) |
| Turn a vault key into a TEE wallet | `candle vault promote --in-place <label> --sweep-to <cold key>`, or `--from <cold key>` for a fresh one |
| Send funds out of a TEE wallet as the agent | `candle transfer --to vault --asset <A> --amount <n\|max> --wallet <tee>` (or `--to` a linked or trusted wallet) with a Withdraw key |
| Send funds anywhere yourself | `candle vault transfer <address> --amount <n\|max> --asset <A> --from <label>` |
| Change a key's access level | `candle keys access <prefix> --access read\|write\|withdraw` |
| Mark wallets as yours so agents can send to them | `candle wallets trust <selectors...>` |
| Stop an agent | `candle tee disable <address>`, then `candle keys revoke <prefix>` |
| Bring everything home | `candle tee disable <address>`, then `candle tee sweep <address>` or `candle vault demote <address>` (`--emergency`: see below) |

## Safety rails

Neither credential is ever written to a config file, logged, or printed, except `candle keys create`
showing a new key's plaintext exactly once, at the moment it is issued. Keys are labeled with the
device that minted them, and revoking a device offers to revoke every key it minted in the same
atomic action, so containing a suspected compromise is one step; audit `candle keys list` afterward
to confirm. Device revocation itself happens on the Authorized devices screen of the agents
console (`/agents`), not from the CLI: a device token is deliberately unable to revoke its own
device, so a stolen token cannot erase its own trail.

Never run a promote, a `confirm` prompt, or a vault unlock on the user's behalf: those are the
owner's decisions, typed by the owner. If an agent's key or wallet may be compromised, the path is
stop, sweep, new wallet: `candle tee disable <address>`, then `candle tee sweep <address> --rpc-url
<url>` (add `--emergency` when the API is down or the key is revoked; if the API answers, an
enabled wallet is still refused, so disable first), and revoke the key. The full procedure is
https://docs.candle.tv/developers/cli-custody#in-an-emergency.

## Example

"Set up Candle so my agent can trade."
1. On the user's own computer (when they do not need TEE wallets, transfers, lab replays, or wallet
   tracking): have them connect Hosted MCP at `https://mcp.candle.tv/mcp/account`, choose Trade
   (plus the optional Hyperliquid perps checkbox if wanted), click Approve once, and verify with
   `candle_execution_status`.
2. On a server/SSH or when they need agent wallets (TEE), transfers, or the full local toolset:
   install the Candle CLI, run `candle auth login --start --no-browser --json` (or `--start --json`
   locally), show the 8-character code and `https://alpha.candle.tv/dev/agent/device`, wait for
   browser approval, run `candle auth login --complete --json` (exit `3` while pending, `0` once
   approved), wire `candle mcp --print-config`, verify with `candle doctor --json` /
   `candle_execution_status`, and trade through `candle mcp`.
3. Continue directly with `candle-trade` or `candle-launch` (skipping vault and TEE setup unless the
   user asks for self-custody).
