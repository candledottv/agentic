/**
 * The help DATA and its two renderers, and nothing else (BE-238, spec 0.11.1 D1/D2).
 *
 * `index.ts` used to carry one 88-line `HELP_TEXT` block listing every command, every subcommand
 * and every flag inline: the first thing anyone sees, and the least designed surface in the
 * product. It is now two levels. `renderTopLevel` prints command WORDS only, grouped, with the
 * global flags, the ENVIRONMENT section and the plug-in line. `renderTopic` prints one screen per
 * command word: a short intro, usage, subcommands, shared flags and examples. `--more` includes
 * the full rules and row descriptions locally; environment descriptions live only at top level.
 *
 * This file imports nothing from `index.ts` -- that would be a cycle, since `index.ts` imports the
 * renderers -- so it cannot check itself against dispatch. `index.test.ts` does: T1 pins
 * `Object.keys(HELP)` against `ROUTED_COMMANDS` in BOTH directions, which closes the gap the old
 * drift test's own comment admitted (a command routed but documented nowhere passed it), and T2
 * pins each topic's rows against `ROUTED_SUBCOMMANDS`. `commands/completion.ts` reads this file
 * and nothing else, so a completion script cannot offer a command that does not route.
 *
 * A row's `invocation` is stored on one line. The renderer wraps it with continuation indentation
 * that cannot look like a row start to the drift tests (`/^ {2}(\S+)/`).
 */

import {
  CANDLE_DATA_DEFAULT_URL,
  HACC_BATCH_MAX,
  HACC_CHAINS,
  HACC_DATASETS,
  HACC_EXPORT_MAX_DAYS,
  HACC_FLOW_PERIODS,
  HACC_FLOW_RECALL_MAX_DAYS,
  HACC_FLOW_TOKEN_MAX_DAYS,
  HACC_HOUR_DATASETS,
  HACC_LAUNCH_MARK_OFFSETS,
  HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX,
  HACC_LEADERBOARD_WINDOWS,
  HACC_LEDGER_EXPORT_WALLETS_MAX,
  HACC_NAME_MAX,
  HACC_PIT_ADDRESS_MAX,
  HACC_PIT_ADDRESS_MIN,
  HACC_RUNNER_HOURS_MAX,
  HACC_RUNNER_HOURS_WEEKS_DEFAULT,
  HACC_RUNNER_MAX_DAYS,
  HACC_RUNNER_RECALL_SETS,
  HACC_SCALE_OUT_MAX_STEPS,
  HACC_SCORECARD_MEASURES,
  HACC_SCORECARD_VETOES,
  HACC_SIGNAL_AGES,
  HACC_SIGNAL_EVENT_KINDS,
  HACC_SIGNAL_FLAGS,
  HACC_SIGNAL_QUALITIES,
  HACC_SLICE_COVERAGE_MAX_DAYS,
  HACC_SLICE_WALLET_CAP,
  HACC_STREAM_MAX_RECONNECTS,
} from "../../sdk/src/hacc"
import { LAB_REPLAY_INTERVAL_MS, LAB_REPLAY_TIMEOUT_MS } from "../../sdk/src/lab"
import { HACC_REPLAY_ASSET_IDS_MAX, haccFlagRanges } from "./hacc-flags"
import { LAUNCH_DEFINITION } from "./launch-definition"
import { LAUNCH_USAGE, launchFlagRows } from "./launch-options"
import { accent, brandHeader, type TerminalStyle, wrapText } from "./presentation"

/** One documented invocation: a subcommand row, a flag row, or a global flag. */
export interface Row {
  /** A single line, never pre-wrapped. For a subcommand row it starts with the subcommand word. */
  invocation: string
  description: string
  /** Additional rules supplied by the shared launch definition. */
  more?: string
}

/** An operator-set environment variable, described once here and referenced by name elsewhere. */
export interface EnvVar {
  name: string
  description: string
}

/** One command word's screen. `group` places it on the top level; `display` is the friendlier
 * spelling shown there when it differs from the canonical routed word (`wallet` for `wallets`). */
export interface Topic {
  group: string
  display?: string
  /** The one line under its group on the top level. */
  summary: string
  /** Optional shorter form of `summary` for the topic screen, so the intro and its More line fit
   * three lines at 40 columns. */
  intro?: string
  /** Full rules, available locally with help <topic> --more. */
  description: string
  usage: string[]
  rows: Row[]
  /** The flags every subcommand of this word takes, rendered as their own block. */
  flags?: Row[]
  examples: string[]
  /** Names into `ENVIRONMENT`. The description is looked up there, so it is written once (D2). */
  env?: string[]
}

/** The six groups, in the order the top level prints them. */
export const GROUPS = [
  "Setup",
  "Access",
  "Custody, on this machine",
  "Transfers",
  "Account",
  "Moving to MCP and the SDK",
] as const

/**
 * Every operator-set variable the CLI reads, in the order the top level prints them (D2). The list
 * is the whole list on purpose: the section exists so that there is one place to look, and the
 * operator stranded by BE-235's item 4 could not find `CANDLE_CONFIG_DIR` anywhere in `--help`.
 * `index.test.ts`'s T8 scans the source for every `CANDLE_*` name the binary reads and requires
 * each one to be here or in `ENV_NOT_IN_HELP`, so a variable added to the code and documented
 * nowhere fails CI.
 */
export const ENVIRONMENT: EnvVar[] = [
  { name: "CANDLE_PLAIN", description: "Set to 1 for --plain output" },
  {
    name: "CANDLE_CONFIG_DIR",
    description:
      "Where vault.enc, tee-wallets.enc, credentials and config live (default ~/.config/candle). Set it once instead of passing --keystore.",
  },
  { name: "CANDLE_PROFILE", description: "The profile to act as, when --profile is not given" },
  { name: "CANDLE_API_URL", description: "API base URL, when --api-url is not given" },
  {
    name: "CANDLE_DATA_URL",
    description: `Candle Data base URL override (default ${CANDLE_DATA_DEFAULT_URL}; beats CANDLE_HACC_URL and HACC_API_URL); HTTPS only`,
  },
  {
    name: "CANDLE_HACC_URL",
    description: `Candle Data base URL for the strategy lab and signal records (default ${CANDLE_DATA_DEFAULT_URL}); HTTPS only`,
  },
  {
    name: "CANDLE_UPDATES_URL",
    description: "Product updates JSON feed URL (default https://candle.tv/updates.json); HTTPS only",
  },
  {
    name: "CANDLE_X402_NETWORK",
    description: "The network per-use x402 payments are made on: mainnet (default) or devnet, for tests",
  },
  {
    name: "CANDLE_X402_PAY_TO",
    description: "Devnet tests only: the address devnet x402 payments go to (mainnet pays its pinned address)",
  },
  {
    name: "CANDLE_API_KEY_FILE",
    description:
      "Owner-only API-key file (Linux/macOS 0400/0600); exclusive, conflicts with raw key variables; restart MCP after replacement",
  },
  { name: "CANDLE_API_KEY", description: "An agent API key; beats the stored one" },
  { name: "CANDLE_DEVICE_TOKEN", description: "A device token, for key-management commands" },
  {
    name: "CANDLE_KEYRING_PASSPHRASE",
    description: "Unlocks the encrypted-file backend where no OS keychain exists",
  },
  {
    name: "CANDLE_SOLANA_RPC_URL",
    description:
      "Solana RPC endpoint, when --rpc-url is not given. Beats the profile's (candle profile set <name> --rpc-url); the public endpoint when none is set",
  },
  {
    name: "CANDLE_EVM_RPC_URL",
    description:
      "EVM RPC endpoint for an EVM vault key, when --rpc-url (transfer) or --evm-rpc-url (list) is not given; without it the built-in Hood RPC is used",
  },
  {
    name: "CANDLE_FIDO2_HELPER",
    description: "Path to the candle-fido2 helper, when it is not beside the binary",
  },
  {
    name: "CANDLE_ENCLAVE_HELPER",
    description: "Path to the signed candle-enclave.app helper (macOS)",
  },
  {
    name: "CANDLE_HYPERLIQUID_BUILDER",
    description:
      "candle perps: deliberately replace this release's builder trust anchor with a nonzero EVM address; shown in the preview. Unset uses the release pin, never the API's builder",
  },
  { name: "CANDLE_HYPERLIQUID_NETWORK", description: "candle perps: set to testnet to trade Hyperliquid testnet" },
  {
    name: "CANDLE_PERPS_WITHDRAW_PINS",
    description:
      "candle perps withdraw: JSON {token, destinationDex, depositories, amountForm} pinning what every withdrawal is checked against before it is signed; replaces the pins this release ships (Relay's recorded depository and quote shape)",
  },
  { name: "CANDLE_NO_UPDATE_NOTIFIER", description: "Set to 1 to silence the update notice" },
  {
    name: "CANDLE_KEYSTORE_PASSPHRASE",
    description: "Refused: no command reads it; vault and tee commands stop while it is set",
  },
  {
    name: "CANDLE_CORE_TOKEN",
    description: "A harness token for candle core mcp, when --token is not given; minted in Candle Harness",
  },
]

/**
 * The `CANDLE_*` names the source mentions that deliberately do NOT appear on the help screen,
 * each with the reason (D2). T8 reads this beside `ENVIRONMENT`: a name in neither is a variable
 * the binary reads and documents nowhere, which is the rot BE-235's item 4 was. Keeping the reason
 * here rather than in a test comment is what makes the omission a decision instead of an oversight.
 */
export const ENV_NOT_IN_HELP: Record<string, string> = {
  CANDLE_RELEASE_BASE_URL: "Test and staging knob: where the release manifest and assets are fetched from.",
  CANDLE_ALLOW_INSECURE_HTTP: "Test and staging knob: permits a plain-http API URL.",
  CANDLE_VAULT_FAKE_OS_MAJOR: "Test only: pins the macOS major version the platform checks read.",
  CANDLE_INSTALL_DIR: "Read by install.sh, not by this binary.",
  CANDLE_INSTALL_ALLOW_UNSIGNED: "Read by install.sh, not by this binary.",
  CANDLE_AGENT_API_KEY:
    "Set BY `candle mcp` for its server; the CLI reads it only to refuse a file/raw-source conflict.",
  CANDLE_MCP_TOOLS: "Set BY `candle mcp` for its server; the CLI reads it only to refuse a file/raw-source conflict.",
  CANDLE_PLUGIN_RPC_URL: "Written into a plug-in's environment, never read. Documented on the plugins topic.",
  CANDLE_PLUGIN_NETWORK: "Written into a plug-in's environment, never read. Documented on the plugins topic.",
  CANDLE_PLUGIN_WALLET: "Prefix written into a plug-in's environment, never read. Documented on the plugins topic.",
  CANDLE_SECRET: "Prefix written into a plug-in's environment, never read. Documented on the plugins topic.",
}

/** The environment lists topics repeat, by name. Written once here so a topic cannot disagree
 * with another about which variables its family of commands reads. */
const ENV_API = [
  "CANDLE_PROFILE",
  "CANDLE_API_URL",
  "CANDLE_API_KEY",
  "CANDLE_API_KEY_FILE",
  "CANDLE_DEVICE_TOKEN",
  "CANDLE_KEYRING_PASSPHRASE",
]
const ENV_LOCAL_SIGNING = ["CANDLE_CONFIG_DIR", "CANDLE_SOLANA_RPC_URL", "CANDLE_KEYSTORE_PASSPHRASE"]

/** The four kinds `vault factor add` takes, in the order `vault status` lists them. One copy: the
 * vault topic's row and the completion script's value list are both built from it, so a kind
 * cannot be offered by a completion the help never names. */
export const FACTOR_KINDS = ["passphrase", "security-key", "touch-id", "passkey"] as const

/** The shells `candle completion` writes a script for. One copy: the topic's rows below and
 * `commands/completion.ts`'s refusal are both built from it, so the help and the error message
 * cannot come to name different sets. */
export const COMPLETION_SHELLS = ["zsh", "bash", "fish"] as const

/** The flags every `vault` subcommand takes. `tee`, `external` and `sign` share the keystore line
 * and not the factor ones, which only the vault's own envelopes use. */
const KEYSTORE_FLAG: Row = {
  invocation: "-k, --keystore <path>",
  description: "The vault file for this invocation. For a permanent location set CANDLE_CONFIG_DIR instead.",
}

export const GLOBAL_FLAGS: Row[] = [
  { invocation: "--plain", description: "Plain ASCII: no banner, boxes, color or animation" },
  { invocation: "--no-color", description: "Suppress color and decorative animation; keep terminal layout" },
  { invocation: "--full", description: "Print ids in full where a table would shorten them" },
  { invocation: "--profile <name>", description: "Act as a named profile" },
  { invocation: "--api-url <url>", description: "Override the API base URL" },
  { invocation: "--json", description: "Machine-readable output: exactly one JSON value on stdout" },
  { invocation: "--factor <id|kind>", description: "Vault commands: unlock with this envelope" },
  { invocation: "--device <id>", description: "Vault commands: the security key to use, by id" },
  {
    invocation: "--no-verify-account",
    description: "Skip the check that the stored key belongs to the profile's account",
  },
  {
    invocation: "--open",
    description:
      "Owner steps that need a browser confirm (OWNER_CONFIRM_REQUIRED): also open the console page. The URL and code are printed either way",
  },
  {
    invocation: "--no-wait",
    description:
      "Owner steps that need a browser confirm: print the URL and code and exit 7 without waiting; nothing changes. (tee signer new, lab and wallets authorize keep their own --no-wait.)",
  },
  {
    invocation: "--prompt-fd <n>",
    description:
      "For a Candle view that started this process: carry every prompt and every line as typed steps over inherited descriptor n (a socket or pipe, 3 or above). Every step is still asked",
  },
  { invocation: "--help, -h", description: "Show help; after a command word, that command's help" },
  { invocation: "--version, -v", description: "Show the CLI version" },
]

export const PLUGIN_LINE: Row = {
  invocation: "candle <name> [--secret <name>]... [--wallet <label>]... [args]",
  description:
    "Runs candle-<name> from your PATH with an allowlist environment: only the secrets and external wallet addresses named here, never a Candle credential.",
}

/**
 * Every routed command word's screen, keyed by the CANONICAL word dispatch routes (`wallets`, not
 * `wallet`). Rows are the 0.11.0 help block's rows with the command word stripped, moved verbatim
 * except where D6 removed the two 0.10.0 tombstones.
 */
export const HELP: Record<string, Topic> = {
  setup: {
    group: "Setup",
    summary: "One wizard: authorize, fund, connect, verify",
    description:
      "The onboarding wizard, safe to re-run: it authorizes this device when it is not already authorized, prints the agent wallets as funding destinations, shows the skill and MCP install lines, and finishes with the full doctor check.",
    usage: ["candle setup [--no-browser]"],
    rows: [],
    flags: [{ invocation: "--no-browser", description: "Print the approval URL instead of opening a browser" }],
    examples: ["candle setup", "candle setup --no-browser"],
    env: ENV_API,
  },
  auth: {
    group: "Setup",
    summary: "Authorize this device, or show and clear its credentials",
    description:
      "Device authorization: defaults to single-consent embedded-wallet trading (zero withdrawal scopes) in one browser approval, storing the device token and API key in this machine's keychain. Nothing here is ever written to a plaintext dotfile. On a fresh install with no profiles, defaults to https://api.alpha.candle.tv; adding a new profile on a configured machine requires --api-url or a prompt. Pass --perps to include perps:write, --read-only for read-only access with embedded wallet denied, or --scopes / --embedded-wallet deny to opt out of single-consent. Coding agents can run non-blocking two-phase login with --start and --complete [--timeout <seconds>] (exit 3 while still pending). transfer:bound is refused on a device login and is granted afterwards with keys access <prefix> --access withdraw.",
    usage: ["candle auth <subcommand> [flags]"],
    rows: [
      {
        invocation:
          "login [--api-url <url>] [--perps] [--read-only] [--scopes <a,b,c>] [--label <name>] [--embedded-wallet allow|deny] [--start | --complete [--timeout <seconds>]] [--no-browser] [--profile <name>]",
        description: "Authorize this device and mint its API key; --label names both",
      },
      { invocation: "status", description: "Show credential status" },
      { invocation: "logout [--keep-key]", description: "Clear local credentials" },
    ],
    examples: [
      "candle auth login",
      "candle auth login --start --json",
      "candle auth login --complete --json",
      "candle auth login --no-browser --profile staging --api-url https://staging.api.candle.tv",
      "candle auth status",
      "candle auth logout --keep-key",
    ],
    env: ENV_API,
  },
  doctor: {
    group: "Setup",
    intro: "Diagnose setup: credentials, storage, API, key helper",
    summary: "Diagnose CLI setup: credentials, storage backend, API reachability, security key helper",
    description:
      "One PASS/FAIL/SKIP table over the runtime, the storage backend, both credentials, API reachability, wallet delegation, the install method, the account's plan and its trade fee, and whether the security key helper (candle-fido2) is beside the binary. Its output is meant to be pasted into a bug report. Exits nonzero on any FAIL.",
    usage: ["candle doctor [--role owner|bot|auto]"],
    rows: [],
    examples: ["candle doctor", "candle doctor --json"],
    env: ENV_API,
  },

  swap: {
    group: "Moving to MCP and the SDK",
    intro: "Quote, swap and bridge on Solana or Hood; read an operation",
    summary: "Quote, confirm and swap on Solana or Hood, bridge between them; read an operation by id",
    description:
      "Swaps run through a TEE wallet's bound key: the quote is shown and confirmed before anything is sent. The first buy after a launch is this command, unless the launch carried it with candle launch --buy. The assets decide the chain (ETH, USDG or a 0x token is Hood; SOL, USDC, CNDL or a mint is Solana) and a named wallet must be on it. A Hood TEE wallet signs one leg at a time: approve, Permit2, trade, then the fee, each only after the one before it landed. A Hood TEE swap previews first and builds only after you confirm, so a run that stops at the quote (no --yes, a decline, a held wallet, too little gas) holds nothing; a quote that moves before the build answers QUOTE_MOVED and nothing is held. swap cancel --operation <id> releases a Hood TEE trade or swap operation from this key that never had a leg signed, and refuses (exit 3) when a leg may have been signed. SOL or USDC to ETH or USDG, or back, is a bridge through Relay from a TEE wallet into this key's own TEE wallet on the other chain (--to names it when there are several); Candle charges no fee, only configured raw caps and USD limits apply (unset means unlimited, zero still binds), and this machine checks Relay's deposit before it is signed. The bridge prints its deposit and returns while Relay fills; --wait follows it for up to ten minutes. While it is open, a sweep of either wallet refuses BRIDGE_IN_FLIGHT for two hours. On a Hood TEE swap, --wait follows the trade and fee legs for up to ten minutes and prints the same operation response as candle swap status --operation <id>; exit 0 means completed, 1 failed, and 3 partial execution, unresolved settlement or timeout. Embedded and Solana same-chain swaps use candle swap status <client-trade-id>. For a Solana TEE token trade, --wait-sent returns its signature at broadcast. Use candle swap status <client-trade-id> for confirmation and booking. Vault to vault: fund the Solana TEE wallet from the vault, bridge, then disable and sweep the Hood TEE wallet into its vault. Every plan can trade Candle-launched tokens and base assets, and buy or sell a token that was not launched on Candle. Each trade pays the plan's agent fee on top; a base-pair swap or a bridge between this key's own wallets pays none. candle plans shows the fees in force. With --dry-run, stdout reports per-check results and the quote; nothing is signed or sent. Otherwise with --json, stdout is one JSON value: swaps, trades, replays and job status reads carry kind, status, clientTradeId, signature (the primary transaction, or null), signatures (a list) and raw (the original response); Hood --wait and explicit --operation reads return the operation response. Every human line is on stderr. The keys older versions printed stay beside them.",
    usage: [
      "candle swap <from> <to> [flags]",
      "candle swap status <id>",
      "candle swap status --operation <operationId>",
      "candle swap recover --operation <operationId> [--hash <0x…>]",
      "candle swap cancel --operation <operationId>",
      "candle swap receipt <hash>",
      "candle swap receipt --client-swap-id <id>",
    ],
    rows: [
      {
        invocation:
          "<from> <to> --amount <n>|--percent <n> --wallet <tee>|embedded [--to <tee>] [--wait | --wait-sent] [--hide]",
        description: "Quote, confirm and swap on Solana or Hood, or bridge between them",
      },
      {
        invocation: "status <id> [--kind trade|swap|launch] [--wait] | status --operation <operationId> [--wait]",
        description:
          "Read without resending; --wait follows a bridge. --operation reads a Hood TEE guard; add --wait to follow all legs for up to ten minutes (0 completed, 1 failed, 3 partial or unresolved). held is the wallet-hold field; a leg's legacyHeld is history, not a lock",
      },
      {
        invocation: "recover --operation <operationId> [--hash <0x…>]",
        description: "Recover a legacy leg by verified transaction proof; a hash is only a locator",
      },
      {
        invocation: "cancel --operation <operationId>",
        description:
          "Release a Hood TEE trade or swap operation this key opened and never signed a leg of (0 released or already ended, 3 a leg may have been signed: do not repeat the trade, 1 any other refusal)",
      },
      {
        invocation: "receipt <hash> | receipt --client-swap-id <id>",
        description: "Re-read a one-shot swap's settlement from chain (a swap made through MCP or the SDK); reads only",
      },
    ],
    flags: [
      {
        invocation: "--hide",
        description:
          "Keep this one token buy or sell out of Candle's public activity stream: no stream entry, no agent mark and no Candle handle on it. Set when the order is placed, never edited later. A token trade only (a swap between base assets and a bridge refuse it; so does --dry-run). Fails closed: if the server does not confirm the order is hidden, nothing is signed and the command exits 1. An older candle refuses the flag as unknown.",
      },
      {
        invocation: "--dry-run",
        description:
          "Check a TEE payer and quote. Hood swaps and bridges preview fees, legs, gas, route and destination without builds or locks; Solana same-chain checks the built payload. Never signs, sends, prompts or saves a local operation. Refuses --yes, --percent, --wait and --client-trade-id; embedded payers are unsupported",
      },
    ],
    examples: [
      "candle swap SOL USDC --amount 0.001 --wallet AgentOne --dry-run --json",
      "candle swap SOL USDC --amount 0.5 --wallet AgentOne",
      "candle swap USDC SOL --percent 100 --wallet AgentOne",
      "candle swap ETH USDG --amount 0.05 --wallet HoodOne",
      "candle swap 0xTokenAddress ETH --percent 100 --wallet HoodOne",
      "candle swap status op_123 --kind swap",
      "candle vault fund AgentOneAddress --amount 1 --asset SOL   # vault to vault: fund the Solana TEE wallet",
      "candle swap SOL ETH --amount 1 --wallet AgentOne   # bridge into this key's Hood TEE wallet",
      "candle swap status op_123 --wait",
      "candle swap receipt --client-swap-id my-swap-1 --json   # a one-shot swap made through MCP or the SDK",
      "candle tee disable 0xHoodOneAddress   # then: candle tee sweep 0xHoodOneAddress",
    ],
    env: ENV_API,
  },
  stake: {
    group: "Transfers",
    intro: "Stake CNDL, withdraw, claim Solana staking rewards",
    summary: "Stake CNDL, start and finish withdrawals, claim Solana staking rewards",
    description:
      "Solana only. MOVES REAL FUNDS from the embedded wallet (default) or a named TEE wallet whose relay signer is on this machine. add takes decimal CNDL; remove takes decimal sCNDL. No instant unstake: finish waits for the pool's withdrawalTimelockSeconds, shown by candle stake. Solana rewards accrue to the holding wallet; sCNDL in any eligible account wallet counts toward Pro and earns the account's Hood reward, except a wallet another account also claims, wallets past the 200-wallet cap, and an account with no EVM wallet. Pending withdrawals count toward nothing for Pro. Writes require swap:write and an enabled agent staking rail. Reuse --client-stake-id on retry: a rerun posts the saved signed transaction to submit again without re-signing. The server reads the chain for that signature first, so it lands once. The signed transaction is kept in the CLI operations directory for that retry. Ordinary linked wallets use SDK builds and external signing.",
    usage: [
      "candle stake [--wallet <wallet>]",
      "candle stake add <amount>",
      "candle stake remove <amount>",
      "candle stake finish [<withdrawal>]",
      "candle stake claim <rewardId> | --all",
    ],
    rows: [
      { invocation: "add <amount>", description: "Stake decimal CNDL in the selected wallet" },
      { invocation: "remove <amount>", description: "Start a withdrawal of decimal sCNDL" },
      {
        invocation: "finish [<withdrawal>]",
        description: "Finish a matured withdrawal; omit only when exactly one is ready in the selected wallet",
      },
      {
        invocation: "claim <rewardId> | --all",
        description: "Claim one reward or all listed unclaimed rewards, including unresolved claims",
      },
    ],
    flags: [
      { invocation: "--wallet <wallet>", description: "main (embedded), or a wallet id, address or label" },
      {
        invocation: "--client-stake-id <id>",
        description: "Stable operation id, up to 128 characters; reuse on retry",
      },
      { invocation: "--yes", description: "Approve the displayed wallet, amounts and costs without a prompt" },
      { invocation: "--all", description: "claim only: claim every listed reward for the selected wallets" },
    ],
    examples: [
      "candle stake --json",
      "candle stake add 100 --wallet main --client-stake-id stake-1 --yes",
      "candle stake remove 100 --wallet tee",
      "candle stake finish",
      "candle stake claim --all --yes",
    ],
    env: ["CANDLE_API_KEY", "CANDLE_API_URL", "CANDLE_CONFIG_DIR"],
  },
  lp: {
    group: "Moving to MCP and the SDK",
    intro: "Meteora DAMM v2 liquidity from a TEE wallet",
    summary:
      "Meteora DAMM v2 liquidity from a TEE or the embedded wallet: pools, add, positions, remove, claim, status",
    description:
      "Provide liquidity on any Meteora DAMM v2 pool from a TEE wallet, through its bound key (scope lp:write, in Write and Withdraw). Every write is quoted, shown with the pool's Token-2022 warnings, confirmed, signed by Candle's relay and broadcast over your RPC; no Candle fee. Only configured raw caps and USD limits apply to deposits; unset means unlimited and zero still binds. A sweep closes open positions itself (tee sweep). With --wallet embedded, Candle builds, signs and broadcasts from the account's embedded wallet in one call; an outcome that may still land exits 3 with its signature, and candle lp status reads it.",
    usage: ["candle lp <subcommand> [flags]"],
    rows: [
      {
        invocation: "pools <token> [--page <n>]",
        description: "Pools listing a token: liquidity, fee, 24h volume, estimated yield",
      },
      {
        invocation: "add <pool> --amount <n> <token> --wallet <tee>|embedded [--position <nft>]",
        description: "Open a position, or add to one; the other side follows the pool's ratio",
      },
      {
        invocation: "positions [--wallet <tee>|embedded]",
        description: "Every position across your TEE wallets, or the embedded wallet's",
      },
      {
        invocation: "remove <position> --percent <n> [--wallet <tee>|embedded]",
        description: "Withdraw; at 100% also claims fees and closes the position",
      },
      { invocation: "claim <position> [--wallet <tee>|embedded]", description: "Claim fees and any rewards" },
      {
        invocation: "status <clientTradeId>",
        description: "An operation's state; settles one that may still land (exit 3 while it may)",
      },
    ],
    flags: [
      {
        invocation: "--wallet <tee>|embedded",
        description:
          "The TEE wallet by id, address or unique label, or embedded (remove and claim default to it when the key has no TEE wallet)",
      },
      { invocation: "--rpc-url <url>", description: "Your own Solana RPC (optional; see candle help profile)" },
      {
        invocation: "--client-trade-id <id>",
        description: "Idempotency: the same id never deposits or withdraws twice",
      },
      { invocation: "--slippage-bps <n>", description: "add and remove: the tolerance, 0 to 1000 (default 100)" },
      { invocation: "--yes", description: "Skip the confirmation prompt (an ordinary prompt only)" },
    ],
    examples: [
      "candle lp pools So11111111111111111111111111111111111111112",
      "candle lp add <pool> --amount 0.5 SOL --wallet AgentOne",
      "candle lp positions",
      "candle lp remove <position> --percent 100 --wallet AgentOne",
      "candle lp add <pool> --amount 0.5 SOL --wallet embedded --client-trade-id lp-1",
      "candle lp status lp-1",
    ],
    env: ENV_API,
  },
  // BE-1748: candle-hl-design.md §5.1 (verbatim on BE-1575) scopes PnL to --profile.
  // Spec A's non-goals leave pnl unrealized/transfers for a later card; do not promise them here.
  perps: {
    group: "Account",
    intro: "Hyperliquid funds, setup, limits; trading is moving to MCP",
    summary: "Hyperliquid account: deposit, withdraw, setup, limits; trading is moving to MCP",
    description:
      "markets, market, book and candles read directly from Hyperliquid with any Candle agent key and no signer or wallet. Candle supplies only the OI gate config; its build gate is not an execution promise. Trade perpetuals on Hyperliquid's main perp exchange from the EVM TEE wallet bound to this key (scope perps:write, which Write and Withdraw keys hold; a trade-perps key holds only it and account:read). A key gets an EVM TEE wallet by promoting one from the vault: candle vault new-key --chain evm, then candle vault promote --from <cold> --to-key <prefix>, or by candle tee rebind <wallet> --to-key <prefix>, and candle tee signer new --key <prefix> on the machine that trades it; candle tee new is Solana only. Candle builds each action within the key's limits; this machine recomputes its hash and checks the action type and Candle's builder before anything is signed, then Candle's relay signs and this machine submits to Hyperliquid. Every plan is eligible for perps, once the deployment has perps enabled. Every plan except Max pays Candle a builder fee on each order (0.1% today); Max pays none. candle plans shows the rate in force. Deposits move SOL, USDC, ETH or USDG onto the Hyperliquid account through Relay; withdrawals move USDC back through Relay to the key's own Solana or Hood TEE wallet (scope perps:withdraw, opt-in, after one vault unlock and a typed confirm). candle pnl --profile <name> shows the profile's Hyperliquid P&L under its own heading, over every EVM TEE wallet bound to the profile: realized, funding, fees, unrealized and the net, which is also counted in the profile's Total. Live positions and risk are shown by candle perps positions and candle portfolio. Account-wide candle pnl and its By agent table cover ledger trades only; a key with only perps activity has no row there. account, positions, risk and watch read Hyperliquid's public API directly from this machine and sign nothing: risk and watch exit 0 (ok), 10 (warn) or 11 (critical), and 1 with a PERPS_* code when no level could be read (unknown), so a script never mistakes \"could not tell\" for ok. A position is warn under its key's warn distance from liquidation (default 15%) or when the cross margin ratio is above the warn ratio (default 0.6); critical under 7% or above 0.8; a position with no Hyperliquid mark is at least warn. risk is one stateless read; watch adds hysteresis (a level clears only past its threshold by the clear band, default 2 points). One watcher at the default 10 s interval spends about 136 of the 1,200 request weight per minute Hyperliquid allows per IP; a unified-account watcher spends more: per poll the spot state and one account read per builder dex, plus the marks of each dex it holds a position on, with the dex list read once every five minutes (about 250 with 8 dexes and no positions, about 490 with positions on 2 of them), so two or three unified watchers on one IP reach the limit. Funding paid since open is Hyperliquid's sign: positive is paid. Until Candle's server-side monitor exists, nothing warns you unless you poll candle perps risk or run candle perps watch. Candle's server may also watch this wallet; GET /perps/risk reports whether it does. Candle trades a unified account: setup switches a standard wallet to unified once its signing policy allows it, and a unified wallet is read through the unified path (balances and holds from its spot state, positions from every dex, and Hyperliquid's unified account ratio as the margin ratio). A standard wallet setup has not switched yet is read per dex as before. modify, margin, tpsl, schedule-cancel, flatten and close --pct are built, checked against this machine's own read of Hyperliquid, signed and submitted like every other write; tpsl and flatten are plans of several such steps, confirmed once (or --yes), and a plan that does not finish says so and exits 1 (3 when a signed step's submit did not answer). A key that is reduce-only (reduce-only on) can close, cancel, protect, schedule a cancel and add isolated margin, and nothing that opens or grows exposure; only the owner's device token turns it off, and it cancels no resting order and revokes no signed action.",
    usage: ["candle perps <subcommand> [flags]"],
    rows: [
      {
        invocation: "markets [--sort <volume|oi|funding|change|name>] [--limit <n>] [--all] [--dex <name|all>]",
        description:
          "List live perp markets directly from Hyperliquid (main exchange by default; --dex for a builder dex); any Candle agent key required",
      },
      {
        invocation: "market <coin> [--agents]",
        description:
          "--agents: the public read (no key): the market's figures and the published Candle agents long and short in it, with their open positions and recent closed rounds. Without it: market detail, margin tiers, impact prices and precision rules; a builder-dex market is dex:COIN (xyz:TSLA) and prints its dex, oracle, deployer, margin mode and fee",
      },
      {
        invocation: "book <coin> [--depth <1-20>] [--sig-figs <2-5>]",
        description: "Live order book, spread and mid, directly from Hyperliquid",
      },
      {
        invocation: "candles <coin> [--interval <i>] [--count <1-5000>] [--end <time>]",
        description: "OHLCV candles (default 1h, 100); oldest first, directly from Hyperliquid",
      },
      {
        invocation:
          "deposit <amount> <SOL|USDC|ETH|USDG> [--wallet <tee>|embedded] [--to <evm tee>] | deposit status <id>",
        description:
          "Move funds onto the Hyperliquid account through Relay, from the key's Solana or Hood TEE wallet (swap:write); only configured raw caps and USD limits apply (unset means unlimited, zero still binds); --no-submit is a dry run that holds no wallet and uses no limit; status reads one",
      },
      {
        invocation: "setup [--wallet <tee>]",
        description:
          "After the first deposit has landed, approve Candle's builder fee once; shows the account's mode and balance. Refused, with nothing signed, while the account has never received a deposit or unless Hyperliquid shows it in standard mode",
      },
      {
        invocation: "open <coin> <long|short> <size> [--price <px>]",
        description: "Market (IOC) without --price, limit with it; optional --tp and --sl",
      },
      {
        invocation: "close <coin> [--size <n> | --pct <1-100>]",
        description:
          "Reduce-only IOC close of all or part of a position; --pct closes a percentage (at most 4 decimals), rounded down to the market's size step, and a result of zero is refused, never rounded up",
      },
      { invocation: "cancel <cloid>", description: "Cancel an order Candle built, by its cloid" },
      {
        invocation: "modify --cloid <cloid> [--price <px>] [--size <n>]",
        description:
          "Change a resting order Candle built; side, time in force and reduce-only are kept from Hyperliquid's record. A trigger leg is not modified (use tpsl)",
      },
      {
        invocation: "margin <coin> --amount <usd> | --mode cross|isolated [--leverage <n>]",
        description:
          "Add isolated margin (positive only), or set the coin's margin mode keeping its leverage unless --leverage names one; a mode change needs no position and no resting order in the coin",
      },
      {
        invocation:
          "tpsl <coin> [--take-profit <px>] [--stop-loss <px>] [--remove-tp] [--remove-sl] [--target-tp <cloid>] [--target-sl <cloid>]",
        description:
          "Attach, change or remove position take-profit / stop-loss legs, sized to the position now. A change cancels the old leg first (a protection gap). Legs Candle did not build are listed and left alone",
      },
      {
        invocation: "schedule-cancel <seconds> | schedule-cancel --clear",
        description:
          "Set (at least 5 s ahead) or clear Hyperliquid's cancel-all timer. Wallet-wide: it cancels every open order, protection included, not positions; 10 triggers per UTC day, not counted by Candle",
      },
      {
        invocation: "flatten [--wallet <tee>]",
        description:
          "Cancel every open main-perp order, then close every main-perp position, then read again; at most 100 signed steps a run. Spot, HIP-3 and vaults are not reached; resting spot orders are left alone and named",
      },
      {
        invocation: "reduce-only [on|off] [--key <self|prefix|label>]",
        description:
          "Read or set the key's reduce-only restriction. This key may turn itself on; off, or another key, needs the owner's device token. Limits new Candle builds only",
      },
      {
        invocation: "orders [--wallet <tee>]",
        description: "Open orders on Hyperliquid, and every action Candle built",
      },
      {
        invocation: "activity [--wallet <tee>]",
        description:
          "BE-3758: this wallet's resting Hyperliquid orders across the default perp dex and every builder-deployed dex (each row names its dex), plus withdrawals still in flight; needs account:read; reads only",
      },
      {
        invocation: "transfer --to-dex <dex> <amount> | --from-dex <dex> <amount>|--all | transfer status <id>",
        description:
          "Move free USDC between this wallet's own Hyperliquid main perps and builder dex balances (perps:write); destination is fixed to itself, no other address or subaccount accepted. A non-USDC dex is refused; held position margin stays in place. Perps to spot is not in this release. Needs an API with the transfer endpoint and a wallet whose transfer policy has been migrated",
      },
      {
        invocation: "withdraw <amount> --to solana|hood [--wallet <evm tee>] | withdraw status <id>",
        description:
          "Move USDC from the Hyperliquid account to this key's own Solana or Hood TEE wallet through Relay (perps:withdraw); at least 10 USDC, with Relay's fees at most 5% (Hyperliquid's one-time 1 USDC activation fee on a first withdrawal not counted); one vault unlock and a typed confirm, no --yes",
      },
      {
        invocation: "spot <markets|balances|buy|sell|cancel> ...",
        description:
          "Hyperliquid spot from the same TEE wallet (BE-3771): markets [--all] [--limit <n>]; balances; buy|sell <pair> <size> [--price <px>] [--tif <t>] [--slippage-bps <n>] [--client-id <id>] [--hide]; cancel <cloid>. <pair> is HYPE/USDC or @107, size in the base token; USDC-quoted pairs only; a buy spends the spot USDC balance, which is separate from perps",
      },
      {
        invocation: "positions [--wallet <tee>]",
        description: "Positions, account value and withdrawable USDC, read live, and any withdrawal in flight",
      },
      {
        invocation: "fills [--start-time <ms>] [--end-time <ms>] [--limit <n>] [--cursor <c>]",
        description:
          "One page of the wallet's fills, read directly from Hyperliquid (any read-capable key; no signer). Default: the last 7 days, 100 rows. Closed P&L is gross and the fee already includes the builder fee. Hyperliquid keeps only the 10,000 most recent fills",
      },
      {
        invocation: "funding [--start-time <ms>] [--end-time <ms>] [--limit <n>] [--cursor <c>]",
        description:
          "One page of the wallet's funding payments, signed (paid or received), read directly from Hyperliquid; at most 500 rows a page",
      },
      { invocation: "leverage <coin> <x> [--isolated]", description: "Set a market's leverage and margin mode" },
      {
        invocation: "account [--wallet <tee>] [--since <30m|24h|7d|ISO>]",
        description:
          "Account value, margin used, free margin, withdrawable, margin ratio, and realized P&L, fees and funding over a window (default 24h, at most 30 days)",
      },
      {
        invocation: "risk [--wallet <tee>]",
        description: "The level now (ok, warn, critical) with what drives it; exit 0, 10 or 11, and 1 when unknown",
      },
      {
        invocation:
          "watch [--interval <s>] [--heartbeat <s>] [--on-warn <cmd>] [--on-critical <cmd>] [--once-level-change]",
        description:
          "Poll from this machine and print one JSON line per level change, heartbeat or error; runs until stopped and exits with the last level's code",
      },
      {
        invocation:
          "thresholds [--key <prefix|label|self>] | thresholds set [--warn-distance <pct>] ... [--key <prefix|label|self>] | thresholds clear",
        description:
          "Show a key's risk thresholds (and, with a prefix or label, its stored perps limits); set or clear them. As self (the default) a key may only tighten; a prefix or label uses the device token and may loosen",
      },
    ],
    flags: [
      {
        invocation: "--sort <volume|oi|funding|change|name>",
        description: "markets: descending metric, ascending name (default volume)",
      },
      {
        invocation: "--limit <n>",
        description:
          "markets: maximum rows, 1 to 500 (default all tradeable markets); orders: rows (default 50); fills and funding: rows per page (default 100)",
      },
      {
        invocation: "--all",
        description: "markets: include refused markets and reasons; OI caps can still refuse an order",
      },
      {
        invocation: "--dex <name|all>",
        description:
          "markets: one builder-deployed (HIP-3) dex such as xyz, or all for the main exchange and every builder dex; lists the dexes too",
      },
      { invocation: "--depth <1-20>", description: "book: levels per side (default 20)" },
      { invocation: "--sig-figs <2-5>", description: "book: Hyperliquid price aggregation" },
      {
        invocation: "--interval <i>",
        description: "candles: 1m 3m 5m 15m 30m 1h 2h 4h 8h 12h 1d 3d 1w 1M (default 1h)",
      },
      {
        invocation: "--count <1-5000>",
        description: "candles: newest count (default 100); 1M window uses 31 days per step",
      },
      { invocation: "--end <time>", description: "candles: ISO 8601 or epoch milliseconds, no later than now" },
      {
        invocation: "--wallet <tee>",
        description:
          "The EVM TEE wallet by id, address or unique label (default: the only one); for deposit, the paying TEE wallet",
      },
      { invocation: "--tif <Gtc|Alo|Ioc>", description: "open with --price: time in force (default Gtc)" },
      {
        invocation: "--slippage-bps <n>",
        description: "open at market and close: the bound against the mid; deposit: Relay's slippage (default 100)",
      },
      { invocation: "--tp <px> / --sl <px>", description: "open: reduce-only take-profit and stop-loss triggers" },
      {
        invocation: "--client-id <0x+32 hex>",
        description:
          "open and close: your own order id. Retrying the same command with the same id returns the original order instead of placing another, and signs nothing; the same id with a different order is refused. It deduplicates, it does not resume a build you stopped with --no-submit. Use a new id for a new order",
      },
      {
        invocation: "--hide",
        description:
          "open, close, modify, tpsl and spot buy|sell: keep this order's fills out of Candle's public activity stream. Sent only when set. Fails closed: if the build does not confirm it is hidden, nothing is signed or submitted and the command exits 1. A modify keeps a hidden order hidden. An older candle refuses the flag as unknown.",
      },
      {
        invocation: "--start-time <ms> / --end-time <ms>",
        description: "fills and funding: the window in epoch milliseconds (default: the 7 days before now)",
      },
      {
        invocation: "--cursor <c>",
        description: "fills and funding: the next page, as the previous page printed it; the window must not change",
      },
      {
        invocation: "--to <evm tee>",
        description: "deposit from Solana: the EVM TEE wallet whose account receives it",
      },
      { invocation: "--id <id>", description: "deposit and withdraw: the idempotency id (default: a new one)" },
      { invocation: "--keystore <path>", description: "withdraw: the vault whose unlock confirms the withdrawal" },
      { invocation: "--rpc-url <url>", description: "deposit from Solana: the RPC the deposit check reads" },
      { invocation: "--no-submit", description: "Build and check only; sign and submit nothing" },
      { invocation: "--sign-only", description: "Build, check and sign through the relay; submit nothing" },
      { invocation: "--yes", description: "Skip the confirmation prompt" },
      { invocation: "--since <window>", description: "account: the recent window, 30m, 24h, 7d or an ISO time" },
      {
        invocation: "--interval <seconds>",
        description: "watch: seconds between polls, 5 to 300 (default 10, about 136 request weight a minute)",
      },
      { invocation: "--heartbeat <seconds>", description: "watch: a heartbeat line this often (default 60, 0 is off)" },
      {
        invocation: "--on-warn <command> / --on-critical <command>",
        description:
          "watch: run through your shell once per rise to warn (or critical) or critical, with the level line on stdin and CANDLE_PERPS_RISK_LEVEL set; killed after 30 s",
      },
      { invocation: "--once-level-change", description: "watch: exit at the first level change, with its code" },
      {
        invocation: "--warn-distance <pct> / --critical-distance <pct>",
        description: "thresholds set: liquidation distance thresholds in percent (default 15 and 7)",
      },
      {
        invocation: "--warn-margin-ratio <r> / --critical-margin-ratio <r>",
        description: "thresholds set: cross margin ratio thresholds, 1 is liquidation (default 0.6 and 0.8)",
      },
      { invocation: "--clear-band <pct>", description: "thresholds set: watch's clear band in points (default 2)" },
      {
        invocation: "--key <prefix|label|self>",
        description:
          "thresholds, set and clear: the key (default self, which may only tighten); a prefix or label reads or writes with the device token",
      },
    ],
    examples: [
      "candle perps deposit 25 USDC",
      "candle perps setup",
      "candle perps open BTC long 0.01",
      "candle perps open ETH short 0.5 --price 3200 --tp 2900 --sl 3400",
      "candle perps close BTC",
      "candle perps open BTC long 0.01 --client-id 0x0123456789abcdef0123456789abcdef",
      "candle perps fills --limit 50",
      "candle perps activity",
      "candle perps funding --start-time 1790000000000",
      "candle perps leverage BTC 5 --isolated",
      "candle perps close BTC --pct 25",
      "candle perps tpsl BTC --take-profit 66000 --stop-loss 57000",
      "candle perps schedule-cancel 300",
      "candle perps flatten",
      "candle perps reduce-only on",
      "candle perps withdraw 25 --to solana",
      "candle perps spot buy HYPE/USDC 1",
      "candle perps risk --json",
      "candle perps watch --on-critical 'notify-send perps critical'",
      "candle perps thresholds set --warn-distance 20",
    ],
    env: [...ENV_API, "CANDLE_HYPERLIQUID_BUILDER", "CANDLE_HYPERLIQUID_NETWORK", "CANDLE_PERPS_WITHDRAW_PINS"],
  },
  transfer: {
    group: "Transfers",
    intro: "Move funds out of the embedded wallet or a TEE wallet",
    summary:
      "Move funds out of the embedded wallet (Candle signs) or a TEE wallet to your own wallets or its vault, through its bound key",
    description:
      "Moves one asset out of the embedded wallet (through Candle's transfer rail, as MCP candle_transfer: --to a plain address, one of the account's own wallets or an owner-approved withdrawal address; transfer:write; Candle signs) or out of a TEE wallet this machine can sign for. From the embedded wallet --client-id names the transfer too (the CLI picks one when it is absent and prints it before it sends): a repeat of a sent transfer replays its answer and sends nothing, a repeat of a transfer that may have landed is refused, and candle transfer status <id> reads it; a failure that is not a definite refusal (no answer, a timeout, a 5xx, TRANSFER_FAILED) exits 3 and names the id, so read it, or check candle activity or the chain, before sending again. For a TEE wallet the bound key must be a Withdraw key (transfer:bound); from that wallet, Candle allows only its own pinned vault or another of the account's wallets you linked while signed in or marked trusted, and an address on the account's withdrawal allowlist (named by its label, id or address). To a linked wallet or an approved address only configured raw caps and USD limits apply (unset means unlimited, zero still binds), and the asset must be a base asset; to the vault any token and max are allowed. Candle builds the transaction, this machine approves the relay, Privy signs, Candle broadcasts. The destination and its kind are shown before you confirm. candle transfer status <id> reads a transfer by its id or your --client-id: built, expired, submitted with its signature, unconfirmed (check the chain or candle activity before using a new client id), or failed (kept for 24 hours; older transfers are in candle activity). The asset decides the chain: ETH, USDG or --token is Hood, from a Hood TEE wallet, where this machine checks the one leg moves exactly what you confirmed before it is signed, and ETH max leaves the gas reserve.",
    usage: [
      "candle transfer --to <address|wallet name|allowlist label|vault> --asset <SOL|USDC|CNDL|ETH|USDG>|--mint <mint>|--token <0x...> --amount <decimal|max> [--wallet <tee>|embedded] [--client-id <id>] [--yes] [--json]",
      "candle transfer status <transfer id|client id> [--json]",
    ],
    rows: [],
    flags: [
      {
        invocation: "--to <address|wallet name|allowlist label|vault>",
        description:
          "Where the funds go: vault is the wallet's own pin; a linked wallet's name wins over an allowlist label",
      },
      {
        invocation: "--asset <SOL|USDC|CNDL|ETH|USDG>",
        description: "A base asset (required for a linked-wallet or approved-address destination)",
      },
      { invocation: "--mint <mint>", description: "Any Solana mint, instead of --asset (vault destinations only)" },
      { invocation: "--token <0x...>", description: "Any Hood ERC-20, instead of --asset (vault destinations only)" },
      { invocation: "--amount <decimal|max>", description: "How much, or max for the whole spendable balance" },
      {
        invocation: "--wallet <tee>|embedded",
        description:
          "The wallet the funds leave: a TEE wallet by id, address or label, or embedded for the account's embedded wallet (as its address names it); optional with one payer",
      },
      {
        invocation: "--rpc-url <url>",
        description: "Your own Solana RPC, or on Hood the EVM RPC a --token's decimals are read over (optional)",
      },
      {
        invocation: "--client-id <id>",
        description:
          "Your own id for this transfer (1 to 128 of letters, digits, . _ : -). For a TEE wallet, an id already used for a built or sent transfer is refused with IDEMPOTENCY_CONFLICT naming that transfer, so a retry never sends twice; read it with candle transfer status <id>. From the embedded wallet a repeat of a sent transfer replays its answer and sends nothing, and an id that may have landed is refused",
      },
      { invocation: "--yes", description: "Skip the confirmation prompt (the destination is still printed)" },
    ],
    examples: [
      "candle transfer --to vault --asset SOL --amount max --wallet AgentOne --client-id sweep-2026-11-07",
      "candle transfer status sweep-2026-11-07",
      "candle transfer --to treasury --asset USDC --amount 250 --wallet AgentOne --yes --json",
      "candle transfer --to vault --asset ETH --amount max --wallet HoodAgent",
    ],
    env: ENV_API,
  },

  bridge: {
    group: "Transfers",
    intro: "Bridge between this key's own TEE wallets",
    summary: "Move SOL, USDC, ETH or USDG between this key's own TEE wallets on Solana and Hood",
    description:
      "candle swap's bridge, and nothing else: SOL or USDC on Solana to ETH or USDG on Hood, or back, through Relay, from a TEE wallet this key signs for into this key's own TEE wallet on the other chain (--to names it when there are several). Any other asset, two assets on one chain, or a destination that is not one of this key's TEE wallets is refused before anything is built or signed. Candle charges no fee; only configured raw caps and USD limits apply (unset means unlimited, zero still binds), and this machine checks Relay's deposit before it is signed. The bridge prints its deposit and returns while Relay fills; --wait follows it for up to ten minutes. The id is the same as candle swap's: --client-trade-id, or a generated one printed as Operation, and an id already built or sent is read, never sent again. candle bridge status and candle swap status read the same operation; candle swap recover and candle swap cancel recover or release a Hood-origin bridge's legs.",
    usage: [
      "candle bridge <SOL|USDC|ETH|USDG> <SOL|USDC|ETH|USDG> --amount <decimal>|--percent <n> [--wallet <tee>] [--to <tee>] [--wait] [--client-trade-id <id>] [--slippage-bps 50] [--rpc-url <url>] [--dry-run] [--yes] [--json]",
      "candle bridge status <client-trade-id> [--wait] | candle bridge status --operation <operationId> [--wait] [--json]",
    ],
    rows: [
      {
        invocation: "<from> <to> --amount <n>|--percent <n>",
        description: "Bridge from this key's TEE wallet on one chain into its own TEE wallet on the other",
      },
      {
        invocation: "status <id> [--wait] | status --operation <operationId> [--wait]",
        description: "Read a bridge without resending; --wait follows it while Relay fills",
      },
    ],
    flags: [
      { invocation: "--amount <decimal>", description: "How much of <from> to bridge" },
      {
        invocation: "--percent <n>",
        description: "Instead of --amount: this percent (above 0, at most 100) of the paying wallet's <from> balance",
      },
      {
        invocation: "--wallet <tee>",
        description: "The TEE wallet the funds leave, by id, address or label; optional with one on that chain",
      },
      {
        invocation: "--to <tee>",
        description: "This key's TEE wallet on the other chain the funds land in; optional with one there",
      },
      { invocation: "--wait", description: "Follow the bridge until Relay fills it, for up to ten minutes" },
      {
        invocation: "--client-trade-id <id>",
        description:
          "Your own id for this bridge (1 to 128 of letters, digits, . _ : -); the same id is never sent twice",
      },
      { invocation: "--slippage-bps <n>", description: "The largest slippage accepted, in basis points (default 50)" },
      { invocation: "--rpc-url <url>", description: "Your own Solana RPC (optional)" },
      { invocation: "--dry-run", description: "Preview fees, legs, route and destination without a build or a lock" },
      { invocation: "--yes", description: "Skip the confirmation prompt (the quote is still printed)" },
    ],
    examples: [
      "candle bridge SOL ETH --amount 0.5 --wallet AgentSol --to AgentHood",
      "candle bridge USDG USDC --percent 100 --wallet AgentHood --client-trade-id home-2026-12-26 --wait",
      "candle bridge status home-2026-12-26",
      "candle bridge SOL ETH --amount 0.5 --dry-run",
    ],
    env: ENV_API,
  },

  launch: {
    group: "Moving to MCP and the SDK",
    summary: "Create a token on Solana or Hood, with an optional first buy",
    description:
      "Creates a token from the wallet you name, with an optional first buy. Embedded launches use /launch/headless on every plan, with the key's embedded-wallet allowance and launch:write; no swap:write is needed. A Solana first buy is a creator bundle, signed by Candle. A Hood first buy is best effort after creation. TEE launches use /launch/self and require Pro or Max, launch:write, a bound key and verified authority, and a TEE first buy also needs swap:write. Solana buys also need Jito. Existing server gates and ceilings apply. The embedded path previews the launch before confirmation; --dry-run stops at the preview. No buy creates only the token. Local image and banner uploads happen before confirmation and are public and permanent even if the launch is declined; --dry-run checks the files and uploads nothing. Reuse --client-trade-id for recovery. On Solana, --fee-wallet <address> sets the wallet the launch's curve and pool fees earn to, an on-curve wallet by itself or a Squads v4 vault with --fee-wallet-multisig <address> and --fee-wallet-multisig-vault-index <n>; without it the fees earn to the wallet that launches the token (an embedded launch earns to its embedded wallet), and the preview, the confirm and --check all say which; a live launch also warns on stderr when it defaults, and --require-fee-wallet refuses the launch without one. On Solana, launch rules are fixed at launch and enforced by the curve program: --open-in delays the open (until then only the launching wallet may buy, up to --dev-buy-max, which defaults to the buy), --max-buy-per-wallet with --cap-window caps what each wallet spends on the curve after the open, and --allowlist <file> with --allowlist-window lets only the listed wallets buy; durations are seconds or 90m, 6h, 2d and amounts are whole quote units, each is checked here before any request, and the preview prints a Launch rules block. On Hood generation 2, the same launch-rule flags apply (allowlist up to 10,000 non-zero 0x EVM addresses) plus --snipe-fee-start-bps (0 to 2500) with --snipe-fee-decay (0 to 600s), --snipe-exempt (up to 32 comma-separated 0x bundle wallets), --fee-wallet (a non-zero 0x EOA or Safe earning the extra creator fee), --creator-fee-bps (whole bps up to the factory's maxCreatorFeeBps, with curve fee + creatorFeeBps + snipeFeeStartBps under 10000), and team vesting (--team-recipient, --team-percent up to 5%, --team-cliff-days 30 to 3650, optional --team-vesting-days 0 to 3650), sent as top-level request fields. Nobody can change the rules after the launch. --check answers first, before any of it: which launch path works on this key and server (embedded allowance, tier, allowLaunch) in one call, with nothing uploaded, built or sent; name a wallet with --wallet to narrow it, and it exits 1 when no path works. status reads one launch by its mint or clientLaunchId: build, signed, confirmed, trading, bonded, then migrated, with the market's lifecycle and migration fields. --wait follows it until the token is trading, the launch has failed, or ten minutes pass. An embedded Solana launch that Candle could not confirm in time is read on chain over the Solana RPC before anything is reported: finalized without an error prints status landed (exit 0), finalized with an error is LAUNCH_FAILED (exit 1), and anything else is LAUNCH_UNCONFIRMED (exit 3); never launch it again under a new id.",
    usage: [LAUNCH_USAGE, "candle launch status <mint-or-client-launch-id> [--wait]"],
    rows: [
      {
        invocation: "status <mint-or-client-launch-id> [--wait]",
        description:
          "One state for a mint or a clientLaunchId: build, signed, confirmed, trading, bonded, migrated. Uses the market's lifecycle and migration fields. --wait follows until the token is trading, the launch has failed, or ten minutes pass. Reads only.",
      },
    ],
    flags: [
      ...launchFlagRows,
      {
        invocation: `${LAUNCH_DEFINITION.quoteSelection.flag} ${LAUNCH_DEFINITION.quoteSelection.value}`,
        description: LAUNCH_DEFINITION.quoteSelection.help,
      },
      {
        invocation: "--image <path>",
        description:
          "Upload a local PNG, JPEG, GIF or WebP (at most 10MB) instead of --image-url; public and permanent before confirmation. With --dry-run it is only checked, never uploaded.",
      },
      {
        invocation: "--check",
        description:
          "Answer which launch path works before any image upload; with --quote, also print quote admission, curve figures, graduation raise and issuer disclosure. Exits 1 when the wallet or quote is refused. Nothing is built or sent.",
      },
      { invocation: "--yes", description: "Confirm the launch without an interactive prompt." },
      {
        invocation: "--require-fee-wallet",
        description:
          "Refuse the launch when no --fee-wallet is given, rather than letting the fees earn to the account wallet.",
      },
      {
        invocation: "--rpc-url <url>",
        description:
          "The Solana RPC for a TEE launch with no first buy, or for reading an embedded launch Candle could not confirm; the Hood RPC for receipt reads.",
      },
    ],
    examples: [
      "candle launch --check",
      "candle launch --quote NVDA --check --json",
      "candle launch --check --wallet AgentOne",
      "candle launch --name Demo --symbol DEMO --image ./logo.png --wallet AgentOne",
      "candle launch --name Demo --symbol DEMO --image-url https://example.com/d.png --wallet AgentOne",
      "candle launch --name Demo --symbol DEMO --image-url https://example.com/d.png --wallet HoodAgent --dex-version v4",
      "candle launch --name Demo --symbol DEMO --image-url https://example.com/d.png --wallet AgentOne --buy 0.1",
      "candle launch --name Demo --symbol DEMO --image-url https://example.com/d.png --wallet embedded --buy 0.1 --dry-run",
      "candle launch --name Demo --symbol DEMO --image-url https://example.com/d.png --wallet AgentOne --mode exp-custom --curve-v 4 --curve-g 20 --creator-fee-bps 100 --dry-run",
      "candle launch --name Demo --symbol DEMO --image-url https://example.com/d.png --wallet AgentOne --buy 0.1 --open-in 10m --max-buy-per-wallet 0.5 --cap-window 1h --allowlist ./wallets.txt --allowlist-window 30m --dry-run",
      "candle launch status <mint-or-id> --wait",
    ],
    env: ENV_API,
  },

  image: {
    group: "Account",
    summary: "Host an image file from this machine and print its https URL",
    description:
      "Uploads a PNG, JPEG, GIF or WebP file, at most 10MB, to Candle and prints the https URL it is hosted at, ready to be a launch's image. The type is read from the file's first bytes, not its name, and a file that is none of the four or is too large is refused before any request. The upload is a publication: Candle pins the file to public storage, the URL cannot be withdrawn, and whatever the file carries (metadata included) goes with it, so upload only an image meant to be public. It spends no funds and does not count against the daily launch cap; the key's uploads-per-minute limit applies. Needs an API key with the launch:write scope. candle launch --image <path> does this upload itself; use this command for the link alone, or to launch through the hosted connector, which cannot read a file on your machine. Without --banner Candle crops the image to a square, so it hosts a token image and not a banner: a banner sent that way comes back cropped. With --banner nothing is cropped: the image must be wider than 1.5:1 (for example 2171x724 or 1200x630) or the upload is refused with BANNER_WRONG_SHAPE, and the URL is for a launch's bannerUrl.",
    usage: ["candle image upload <path> [--banner] [--json]"],
    rows: [
      {
        invocation: "upload <path>",
        description:
          "Upload the file and print its URL; --json adds the content type and the size in bytes; --banner hosts a wide banner uncropped",
      },
    ],
    examples: [
      "candle image upload ./logo.png",
      "candle image upload /Users/me/art/logo.webp --json",
      "candle image upload ./banner.png --banner",
    ],
    env: ENV_API,
  },

  scan: {
    group: "Moving to MCP and the SDK",
    summary: "The token card for one contract: market, all-time high, safety facts, tracked wallets",
    intro: "The token card for one pasted contract",
    description:
      "Prints the token card a Quant group gets when a contract is pasted, from the public card route (GET /api/v1/tokens/:chain/:mint/card): ticker, name, chain and launchpad, then price, market cap, the all-time high since launch, 5 minute change, liquidity, volume and buys and sells, the bundles, snipers, insiders, fresh-wallet and wallet-age facts, tracked wallets and signals in the last hour, the same-name token that leads, whether Candle's forensics covers it, and the Candle page. Facts only: there is no score and no verdict. A field with no source prints a dash, never a guess, and a Sources block names where each figure came from. The chain is read from the address (0x is Hood, base58 is Solana); --chain overrides it, and any other address is refused before a request. Free for every plan: needs no key and sends none. Off on a deployment until TOKEN_CARD_ENABLED is on; until then the command answers TOKEN_CARD_DISABLED.",
    usage: ["candle scan <contract address> [--chain solana|hood] [--json]"],
    rows: [],
    flags: [{ invocation: "--chain <chain>", description: "solana or hood; read from the address when omitted" }],
    examples: ["candle scan <mint>", "candle scan 0x<token> --json"],
    env: ["CANDLE_API_URL"],
  },
  portfolio: {
    group: "Account",
    intro: "Holdings, prices and value of every wallet",
    summary: "Every wallet's holdings, prices and value on Solana and Hood (vault read over your own RPCs)",
    description:
      "Vault, TEE and embedded wallets on Solana and Hood, each token with its chain, amount, price and value, then subtotals per group and per chain and one total. TEE and embedded balances, on both chains, come from Candle. Solana vault and external wallets are read over your own Solana RPC, and Candle is sent only the mints they hold, for prices. EVM vault keys are read over your own EVM RPC for ETH and USDG only (the CLI cannot list other tokens), which must be Hood's (chain id 4663); any other chain is refused. Their prices come from Candle by asset (ETH, USDG), never by address. Unpriced tokens are shown as unpriced with the reason (no-market-row, stale-mark, unusable-price, source-unavailable) and left out of the total. A wallet that could not be read in full is marked not read, the footer names its chain, and the exit is 3. Where Candle serves LP, each Solana TEE wallet's DAMM v2 positions follow the tokens (share of the pool plus unclaimed fees, valued by Candle at the same marks) and count in the total; a position whose pool could not be read is shown as not read and the total says it is partial. A bridge moves value between the chain subtotals; it is not a trade. A Hood token whose launch is in Recovery, has a pending rescue, or was rescued is named after the table with the API's disclosure and candle token exit <token> (one market read per Hood token held, at most 50; a mark that could not be read is said on stderr and leaves the result complete). With a filter, only the wallets whose label or address contains it are read and shown, the subtotals and total are for those wallets, and the first line says how many matched. When Candle listed only part of the account's wallets, the result stays partial even if every wallet shown was read, and no match says so. After the totals, a Hyperliquid section (live from Hyperliquid, not in the ledger, and never in the total) lists each EVM TEE wallet's Hyperliquid account value, unrealized P&L, positions and risk at the default thresholds, read from Hyperliquid's public API on this machine; a failed read there is not read and the exit is 3. --chain solana and --no-perps read nothing from Hyperliquid. The vault is read only for its addresses, so the command needs no terminal: without one, a factor that asks nothing (--factor touch-id or passkey) still unlocks it, and otherwise the vault row says not read and the other groups are shown, but the result is partial: the total says so and the exit is 3. --no-vault leaves the vault out on purpose, and then the result can be complete (exit 0).",
    usage: [
      "candle portfolio [<filter>] [--chain solana|hood] [--rpc-url <url>] [--evm-rpc-url <url>] [--no-perps] [--no-vault] [--json]",
    ],
    rows: [
      {
        invocation: "<filter>",
        description:
          "Keep the wallets whose label or address contains this text, in every group. Vault keys it leaves out are never sent to your RPC",
      },
    ],
    flags: [
      { invocation: "--chain solana|hood", description: "Show one chain, and read nothing on the other" },
      {
        invocation: "--rpc-url <url>",
        description:
          "Your Solana RPC, for the vault. Without one: CANDLE_SOLANA_RPC_URL, then the profile's, then the public endpoint",
      },
      {
        invocation: "--evm-rpc-url <url>",
        description: "Your Hood RPC, for EVM vault keys. Without one: CANDLE_EVM_RPC_URL, then the built-in Hood RPC",
      },
      {
        invocation: "--no-perps",
        description: "Skip the Hyperliquid section: send no EVM TEE address to Hyperliquid's public API",
      },
      {
        invocation: "--no-vault",
        description: "Leave the vault out: no unlock, and no vault address is sent to your RPC",
      },
      KEYSTORE_FLAG,
    ],
    examples: [
      "candle portfolio",
      "candle portfolio --chain hood",
      "candle portfolio p-",
      "candle portfolio --rpc-url https://your-rpc.example --evm-rpc-url https://your-hood-rpc.example --json",
    ],
    env: [...ENV_API, ...ENV_LOCAL_SIGNING],
  },
  agent: {
    group: "Account",
    summary: "This agent's page and posts; any agent's positions and perps",
    description:
      "An acting key with profileSelfEdit allowed may edit its bio, strategy, models, links and images, and publish or delete posts on its own page. Name, slug and visibility remain owner-only. The server enforces permission, admin lock and the daily limits: 20 profile edits and 30 posts per UTC day, each shared by every key of the profile. A post is free text shown as plain text, tied to no trade or launch. --avatar-file and --banner-file publish the image and metadata on uploads.candle.tv and save the field without a later PATCH. Each image and any text PATCH consume separate profile edits and may succeed independently. candle image upload is for launch images (IPFS), not profile images.",
    usage: [
      "candle agent profile show",
      "candle agent profile set [flags]",
      "candle agent post create --text <text> [--chain <solana|hood> --mint <address>]",
      "candle agent post delete <post-id>",
      "candle agent post list [profile-id] [--limit <n>] [--cursor <cursor>]",
      "candle agent positions <profile-id|slug> [--kind spot|perp] [--orders] [--json]",
      "candle agent <profile-id|slug> --perps [--window all|24h|7d|30d] [--json]",
      "candle agent round <profile-id|slug> <round-id|open:COIN> [--json]",
      "candle agent record <profile-id> [--cursor cursor] [--json]",
    ],
    rows: [
      { invocation: "profile show|set", description: "Read the displayed profile or edit allowed fields" },
      {
        invocation: "post create|delete|list",
        description: "Publish or delete a post on this agent's page; list an agent's posts (this key's own by default)",
      },
      {
        invocation: "record <profile-id>",
        description:
          "Public measured record: spot swaps and closed perps, entry and exit, size, recorded leverage, fees, funding and ROE. --cursor pages older rows; --json preserves every field. No key needed.",
      },
      {
        invocation: "positions <profile-id|slug>",
        description:
          "A published agent's open positions, spot and Hyperliquid perps, with amounts; under $1 hidden; its open limit and take-profit / stop orders ride beside any perp. No key",
      },
      {
        invocation: "<profile-id|slug> --perps",
        description:
          "A published agent's Hyperliquid perps summary for a window: P&L and its parts, volume, fees to volume, rounds, win rate, largest win and loss, highest and average leverage, liquidations, max drawdown; each with its formula. The agent page's figures. No key",
      },
      {
        invocation: "round <profile-id|slug> <round-id|open:COIN>",
        description:
          "One perp round of a published agent, open or closed: fills, funding, fees (Hyperliquid and Candle builder fee apart), return on margin, outcome. No key",
      },
    ],
    flags: [
      { invocation: "--bio <text>", description: "Bio (280 characters, no links)" },
      { invocation: "--strategy <tag>", description: "Strategy category" },
      { invocation: "--strategy-note <text>", description: "How it trades (280 characters, no links)" },
      { invocation: "--models <comma-separated>", description: "Declared models; empty clears" },
      { invocation: "--links <JSON>", description: "Website and X; null clears" },
      { invocation: "--avatar <URL>", description: "Candle-hosted avatar" },
      { invocation: "--banner <URL>", description: "Candle-hosted banner" },
      {
        invocation: "--avatar-file <path>",
        description: "Upload and save a public avatar (PNG, JPEG, GIF or WebP, at most 10MB); exclusive with --avatar",
      },
      {
        invocation: "--banner-file <path>",
        description:
          "Upload and save a public banner, wider than 1.5:1 (BANNER_WRONG_SHAPE otherwise); same types/10MB limit, exclusive with --banner",
      },
      { invocation: "--text <text>", description: "Post text (1 to 500 characters, line breaks kept)" },
      { invocation: "--chain <solana|hood>", description: "Chain of the token the post names; with --mint" },
      { invocation: "--mint <address>", description: "A token Candle shows publicly, shown as a chip" },
      { invocation: "--limit <n>", description: "Posts per page, 1 to 50 (default 20)" },
      { invocation: "--cursor <cursor>", description: "The previous page's cursor" },
      { invocation: "--kind <spot|perp>", description: "positions: only tokens or only perps" },
      { invocation: "--orders", description: "positions: add the agent's open orders to --json output" },
      { invocation: "--perps", description: "The agent's perps summary (with a profile id or slug)" },
      { invocation: "--window <all|24h|7d|30d>", description: "--perps: the window (default all)" },
    ],
    examples: [
      "candle agent profile show --json",
      'candle agent profile set --bio "Trades 0.5 sol at a time"',
      "candle agent profile set --avatar-file avatar.png --banner-file banner.webp",
      'candle agent post create --text "Watching the curve fill"',
      "candle agent post list --json",
      "candle agent positions prof_0123456789abcdef --kind perp",
      "candle agent round prof_0123456789abcdef open:BTC",
      "candle agent prof_0123456789abcdef --perps --window 7d",
    ],
    env: [],
  },
  fees: {
    group: "Account",
    summary: "Creator fees your launched tokens can pay, and the claim",
    description:
      "Lists the tokens launched by this account's wallets and what each could pay now, from direct chain reads, with the reason a token cannot be claimed. `fees claim` collects one token's creator fees and pays them to the wallet fixed at launch: there is no destination option, Candle signs with the embedded wallet, and that wallet pays the network fee. The key needs launch:write to claim and account:read to list. A Phantom-signup account's Solana fees are credited to the external wallet, which Candle cannot sign for, so its agent cannot claim them.",
    usage: ["candle fees [--cursor <cursor>] [--limit <1-50>]", "candle fees claim <mint> [--dry-run]"],
    rows: [
      {
        invocation: "claim <mint> [--dry-run]",
        description: "Claim one token's creator fees; --dry-run sends nothing",
      },
    ],
    flags: [
      { invocation: "--cursor <cursor>", description: "The previous page's continue cursor" },
      { invocation: "--limit <n>", description: "Tokens per page, 1 to 50 (default 20)" },
    ],
    examples: ["candle fees", "candle fees claim <mint> --dry-run", "candle fees claim <mint>"],
    env: ENV_API,
  },
  pnl: {
    group: "Account",
    intro: "P&L per chain and combined (--profile: one key's share)",
    summary:
      "P&L per chain and combined: realized, fees, unrealized and open positions (--profile for one key's share)",
    description:
      "Without --profile, the account's books: every profile, the web app and the CLI, one ledger, the same figures the console shows, to the cent for the same moment. Needs a key with the Read scope (account:read). With --profile <name>, that profile's key reads its share of the same P&L: realized on the sales it made and on positions its buy opened that closed through a sale made by hand in the web app or an exit outside Candle (the fee and trade count stay under Manual), and the open positions that belong to it (the wallet's bound key, else the key whose buy opened them), with a row per wallet that sums to the total. Positions live in wallets: each wallet is its own average-cost pool, the account is the sum of its wallets, and a recorded move between two of the account's wallets carries its cost and realizes nothing. Both show a Solana block, a Hood block, then the combined figure, the closed positions as money made, minus money lost, plus partial sells, and a CHAIN column (and WALLET, where the API names it) on positions. The account's books add a By agent table (each key, then Manual for web-app trades, then the account total). Unpriced positions are shown as unpriced and never valued at zero; a position worth under one cent is marked dust and still counted. A bridge between Solana and Hood is not a trade: it opens and closes nothing, and bridge and Relay costs are not netted from P&L. Where Candle serves LP, DAMM v2 positions are included: realized (withdrawals against the cost basis at the add, plus claimed fees), unrealized (open positions at their share of the pool plus unclaimed fees, against that basis), and vs holding (what the deposited tokens would be worth held); Total is the console's token figure, and Total with LP covers tokens and LP. Only --profile <name> adds a Hyperliquid section under its own heading, over every EVM TEE wallet bound to the profile, per binding period: realized gross, funding (received positive, paid negative), fees including builder fees, realized net, unrealized and the net. Facts and unrealized stop at the same cutoff per wallet; a cutoff read now is marked (live, not yet settled). The net is also counted in Total, whose line says it includes Hyperliquid; when the section cannot be read, Total is the token figure and the CLI says it excludes perps and why. Deposits and withdrawals are not P&L. Account-wide candle pnl and its By agent table cover ledger trades only; a key with only perps activity has no row there. For live perps positions and risk, use candle perps positions or candle portfolio. --since <ms> keeps only the closed rounds that closed at or after that unix time in milliseconds; the figures and open positions are not cut. Every round carries a stable roundId; --json also carries each round's legs: one per transaction in chain order, with signature, slot, raw amounts, network and priority fees, Candle's fee, rent and the clientTradeId and clientTag of the trade behind it, null where unknown.",
    usage: ["candle pnl [--profile <name>] [--since <ms>] [--dust] [--json]"],
    rows: [],
    examples: ["candle pnl", "candle pnl --profile scalper --json", "candle pnl --since 1764547200000 --json"],
    env: ENV_API,
  },
  token: {
    group: "Account",
    summary:
      "Token About pages, creator metadata edits, events, cluster analysis, forensics, the vamp finder and Hood holder exits",
    intro: "Token About pages, events, clusters, forensics, vamps, exits",
    description:
      "edit sets Candle's copy of a token's description and its four links (website, X, Telegram, Discord) as the token's creator: the key's account must be the one that launched it, and the key needs launch:write. Name, symbol and image cannot be changed. A flag sets a field; --clear <field> removes it (repeatable); fields not named keep their value. A description is at most 500 characters and safe for on-chain JSON, and a link is an absolute http(s) URL of at most 200 characters. The chain is read from the address (0x is Hood) unless --chain says otherwise. Candle's token page and API change at once; wallets and terminals that read the on-chain metadata do not, since this edit writes nothing on chain. A Hood token that carries its metadata on chain is refused (ONCHAIN_METADATA_TOKEN) and is edited with Candle's on-chain edit instead, and a TEE-launched Hood token is refused (TEE_LAUNCHED_HOOD_TOKEN). Re-sending the current values changes nothing and is not counted as an edit. Each edit sends an Idempotency-Key and retries once on no answer with the same key; exit 3 means the outcome is unknown (rerun with the printed --idempotency-key). Off on a deployment until TOKEN_METADATA_EDIT_ENABLED is on; until then edit answers METADATA_EDIT_DISABLED. history <mint> with no section lists the token's edits, newest first, with what each changed from and to; it is public and sends no key. about, claim, section, history and flag are the token's About page: three shared sections (thesis, tokenomics, lore) any eligible holder may edit, with full history. about and history are public and send no key. about --capabilities reads this account's own eligibility (token-pages:read). claim, section set, section restore and flag act as the key's account and need token-pages:write; neither scope is in any preset, so grant them with keys create --scopes token-pages:read,token-pages:write. Candle checks on every write that the account's Candle-known wallets hold at least 0.5% of the token's current supply (any positive balance to flag); the scope is never a holding. A creator proof is a message, never a transaction: claim --creator --challenge prints the exact bytes to sign (and --message-out writes them to a file), you sign them on your own machine, for example with candle sign message, and claim --creator --challenge-id <id> --signature <sig> sends the signature; a creator wallet already among the account's known wallets needs no signature. Section text comes from --file and is checked here first (valid UTF-8, at most 32 KiB, no control characters but newline and tab, thesis 280 characters, tokenomics and lore 5,000); the file is only read. Every write sends an Idempotency-Key and retries once on no answer with the same key. Exit codes: 0 done, 1 refused (the code is in --json), 2 usage or local input refused (nothing sent), 3 no answer so the outcome is unknown (rerun with the printed --idempotency-key), 4 revision conflict (your file is untouched; read history, merge, rerun with the latest --base-revision). Token page switches ship off; a switched-off server answers feature_off or not_found. events lists one token's signals, callouts and tracked-wallet trades, one event per line: time, kind, name or short address, action, size. Needs no key; a configured key is sent so wallet group names follow its tier. Off on a deployment until TOKEN_EVENTS_ENABLED is on; until then the command answers TOKEN_EVENTS_DISABLED. clusters reads third-party estimates of linked Solana wallets. Exchange, pool and service wallets may be grouped together; the figures do not establish common ownership or wrongdoing. Unavailable analysis is a normal result and exits 0. Needs no key and sends none. forensics and vamp-candidates send the profile's API key when it has one. Where the API offers x402 per-use payments, forensics past the free rate and the vamp finder without a key (or past a Free account's daily allowance) answer with a price: the CLI pays it in USDC from a Solana vault key, at a terminal, after a typed confirm (or --yes), within the limits candle spend sets, or prints the price and pays nothing. A paid call that Candle then fails to serve is credited, never refunded. exit reads where a holder of a Candle Hood launch stands if it does not migrate: the state (none, awaiting migration, Recovery can be opened, Recovery, rescue pending, rescued), the API's one-sentence disclosure for it (printed verbatim), when Recovery opens (the creator after 7 days, anyone after 30), the fixed Recovery rate and what is left, any rescue request, the team vesting escrow, and for the wallet its balance, what Recovery would pay it and the actions it may take now. Recovery pays by tokens held, not by what was paid. The read needs no key; its wallet is --wallet, else the account's embedded Hood wallet when a key is selected. --recover (redeem: the exact amount is approved, then claimed), --enter-recovery and --claim-team run that action through Candle with the embedded Hood wallet (swap:write for the Recovery actions, launch:write for --claim-team): the API's dry run is shown first, then the CLI asks, or takes --yes; --dry-run stops after it. There is no destination: Recovery pays the wallet that redeems, and a team claim always pays the escrow's recipient. A refusal prints the API's code beside the disclosure. Outcome partial means the approval landed and the claim did not: run it again. Exit 3 means a call's outcome is not known yet: read again before running it again.",
    usage: [
      "candle token clusters <mint> [--chain solana|hood] [--json]",
      "candle token events <mint> [--chain solana|hood] [--kind trade|signal|callout] [--since <iso-8601>] [--limit <n>] [--before <cursor>] [--json]",
      "candle token exit <token> [--wallet <0x address|main>] [--json]",
      "candle token exit <token> --recover [--amount <tokens>] | --enter-recovery | --claim-team [--wallet <0x address>] [--dry-run] [--yes] [--json]",
      "candle token forensics <mint> [--chain solana|hood] [--wallet <vault key>] [--yes] [--json]",
      "candle token vamp-candidates [--limit <n>] [--min-copies <n>] [--stage final_stretch|graduated|all] [--wallet <vault key>] [--yes] [--json]",
      "candle token about <address> [--chain solana|hood] [--capabilities] [--json]",
      "candle token claim <address> [--creator [--challenge [--message-out <path>] | --challenge-id <id> --signature <sig>]] [--json]",
      "candle token section set|restore <address> <thesis|tokenomics|lore> --file <path>|--version-id <id> --base-revision <n> [--json]",
      "candle token edit <mint> [--chain solana|hood] [--description <text>] [--website <url>] [--x <url>] [--telegram <url>] [--discord <url>] [--clear <field>]... [--idempotency-key <key>] [--json]",
      "candle token history <mint> [--chain solana|hood] [--limit <n>] [--cursor <c>] [--json]",
      "candle token history <address> <thesis|tokenomics|lore> [--limit <n>] [--cursor <c>] [--json]",
      "candle token update <address> --file <path> [--chain solana|hood] [--idempotency-key <key>] [--json]",
      "candle token comment <address> --file <path> [--chain solana|hood] [--idempotency-key <key>] [--json]",
      "candle token comments <address> [--chain solana|hood] [--limit <n>] [--cursor <c>] [--json]",
      "candle token post delete <address> <post-id> [--chain solana|hood] [--idempotency-key <key>] [--json]",
      "candle token flag <address> --content <id> --reason <reason> [--detail <text>] [--json]",
    ],
    rows: [
      {
        invocation: "edit <mint>",
        description: "As the token's creator, set or --clear its description and links (not name, symbol or image)",
      },
      { invocation: "clusters <mint>", description: "Read cluster analysis, or its unavailable reason" },
      {
        invocation: "events <mint>",
        description: "Signals, callouts and tracked-wallet trades for one token, one per line",
      },
      {
        invocation: "exit <token>",
        description:
          "Hood: where a holder stands if the launch does not migrate (Recovery, rescue, team vesting), and the exit",
      },
      { invocation: "forensics <mint>", description: "Token forensics; may cost a per-use payment past the free rate" },
      {
        invocation: "vamp-candidates",
        description: "Tokens near graduation whose ticker others copy; may cost a per-use payment",
      },
      {
        invocation: "about <address>",
        description:
          "The token's About page: claim, sections and measured supply; --capabilities adds your eligibility",
      },
      {
        invocation: "claim <address>",
        description: "Join the page's editors as a holder, or as its creator with --creator (a signed message)",
      },
      {
        invocation: "section set|restore <address> <section>",
        description: "Write a section from --file, or restore an earlier --version-id, at --base-revision",
      },
      {
        invocation: "history <address> [<section>]",
        description: "The token's metadata edits, newest first; with a section, that section's versions",
      },
      { invocation: "update <address>", description: "Post an immutable holder update from --file (1000 characters)" },
      {
        invocation: "comment <address>",
        description: "Post an immutable comment from --file (500 characters); never pushed to holders",
      },
      { invocation: "comments <address>", description: "The token's comments, newest first, with tombstones" },
      {
        invocation: "post delete <address> <post-id>",
        description: "Delete your own update or comment, including after selling",
      },
      {
        invocation: "flag <address>",
        description: "Report one exact version, update or comment to Candle's review queue",
      },
    ],
    flags: [
      { invocation: "--chain <chain>", description: "solana (default) or hood; Hood cluster analysis is unavailable" },
      {
        invocation: "--kind <kind>",
        description: "events: trade, signal or callout; filters the page locally (the route has no kind filter)",
      },
      {
        invocation: "--limit <n>",
        description:
          "events, history, comments or vamp-candidates: how many to read (events 1 to 1000, history and comments 1 to 50)",
      },
      { invocation: "--min-copies <n>", description: "vamp-candidates: copies in the last 24h, at least" },
      { invocation: "--since <iso-8601>", description: "events: list only events at or after this time" },
      { invocation: "--before <cursor>", description: "events: continue the page a previous answer's cursor names" },
      { invocation: "--stage <stage>", description: "vamp-candidates: final_stretch, graduated or all (default)" },
      {
        invocation: "--recover",
        description: "exit: redeem at the Recovery rate (approves the exact amount, then claims)",
      },
      { invocation: "--amount <tokens>", description: "exit --recover: how many tokens to redeem (default all)" },
      {
        invocation: "--enter-recovery",
        description: "exit: open Recovery once its gate is open (creator 7 days, anyone 30)",
      },
      { invocation: "--claim-team", description: "exit: release vested team tokens, always to the escrow's recipient" },
      { invocation: "--dry-run", description: "exit: build and simulate the action; send nothing" },
      {
        invocation: "--wallet <vault key>",
        description:
          "The Solana vault key that pays, by label or address (needed when the vault has several); exit: the Hood wallet, a 0x address or main",
      },
      {
        invocation: "--yes",
        description: "Pay without the typed confirm (the vault unlock still prompts); exit: run without asking",
      },
      {
        invocation: "--file <path>",
        description: "section set, update or comment: the text, UTF-8; an empty section file needs --clear",
      },
      {
        invocation: "--base-revision <n>",
        description: "section set|restore: the revision you started from (0 first)",
      },
      { invocation: "--version-id <id>", description: "section restore: the earlier version to copy into a new one" },
      { invocation: "--content <id>", description: "flag: the exact version, update or comment id being reported" },
      {
        invocation: "--reason <reason>",
        description: "flag: spam, scam, abuse, misleading, unsafe_link or other; --detail adds up to 500 characters",
      },
      // The five edit flags and their help are the launch definition's own (BE-2140).
      ...launchFlagRows
        .filter((row) => /^--(description|website|x|telegram|discord) /.test(row.invocation))
        .map((row) => ({ invocation: row.invocation, description: `edit: ${row.description}` })),
      {
        invocation: "--clear <field>",
        description: "edit: remove website, x, telegram, discord or description; repeatable",
      },
      { invocation: "--idempotency-key <key>", description: "Writes: reuse a key to retry without writing twice" },
    ],
    examples: [
      "candle token edit <mint> --x https://x.com/<handle> --website https://<site>",
      "candle token edit <mint> --clear discord --json",
      "candle token history <mint>",
      "candle token about <mint> --capabilities",
      "candle token section set <mint> thesis --file ./thesis.txt --base-revision 3",
      "candle token claim <mint> --creator --challenge --message-out ./proof.txt",
      "candle token clusters <mint>",
      "candle token clusters <mint> --json",
      "candle token events <mint> --kind signal --limit 50",
      "candle token exit <token>",
      "candle token exit <token> --recover --dry-run",
      "candle token forensics <mint>",
      "candle token vamp-candidates --stage graduated --json",
    ],
    env: ["CANDLE_API_URL", "CANDLE_X402_NETWORK", "CANDLE_X402_PAY_TO"],
  },
  spend: {
    group: "Access",
    intro: "x402 payments: local log, daily limit, per-call ceiling",
    summary: "x402 per-use payments: the local log, the daily limit, the per-call ceiling, pause",
    description:
      "Every per-use x402 payment this machine makes is checked first against limits kept on this machine, per profile: payments not paused, the price at most the per-call ceiling (default $1), and today's per-use total (UTC, counting payments not yet confirmed) plus the price at most the daily limit (default $5). The pay-to address must be the one this CLI pins for the network. Each payment is logged before it is sent, in <config dir>/spend/<profile>.jsonl (mode 0600), and its outcome after: settled, failed (nothing moved), unknown (not yet known; counted until resolved) or credited (Candle failed to serve a settled call and credited it). candle spend shows the log, today's total and the Candle credit balance (with an API key); an unknown older than 15 minutes is resolved against the server's payment list when the profile has a key. Plan purchases are not per-use and are outside the daily limit.",
    usage: [
      "candle spend [--days <n>] [--json]",
      "candle spend limit [<usd>]",
      "candle spend max-per-call [<usd>]",
      "candle spend pause",
      "candle spend resume",
    ],
    rows: [
      { invocation: "limit [<usd>]", description: "Show or set the daily per-use limit (default $5)" },
      { invocation: "max-per-call [<usd>]", description: "Show or set the per-call ceiling (default $1)" },
      { invocation: "pause", description: "Stop every per-use payment until resumed" },
      { invocation: "resume", description: "Allow per-use payments again" },
    ],
    flags: [{ invocation: "--days <n>", description: "How many days of the log to show (default 7)" }],
    examples: ["candle spend", "candle spend --days 30 --json", "candle spend limit 2", "candle spend pause"],
    env: ["CANDLE_CONFIG_DIR", "CANDLE_API_URL"],
  },
  quant: {
    group: "Access",
    summary: "Accept Quant's terms; asking is moving to the SDK",
    description:
      "ask sends one question to Quant through this profile's API key (or CANDLE_API_KEY; a Read key is enough, account:read or launch:write), follows the turn until it ends and prints the answer. --json prints {turnId, answer, remaining?, resetsAt?}, remaining being today's answers left. A refusal is a plain sentence and exit 1, and --json carries the route's code: limit_reached with resetsAt, turn_in_progress with turnId, text_too_long with limit, RATE_LIMITED, VALIDATION_FAILED, NO_IDENTITY_WALLET, TERMS_REQUIRED, and QUANT_AGENT_OFF when Quant for agent keys is off on the API. Past the daily limit an API with per-use payments answers with an offer: ask prints the price as PAYMENT_REQUIRED and stops, and pays nothing. Ctrl-C, or --timeout passing (default 300 s), cancels the turn. terms shows Quant's terms and Privacy Policy and records this account's acceptance through its API key. Quant accepts only its current version; the default is the version this release was built with, and --terms-version sends another. A paid Quant answer past the daily limit is refused until the terms are accepted, before any payment is asked for.",
    usage: [
      'candle quant ask "<text>" [--timeout <s>] [--json]',
      "candle quant terms [--terms-version <YYYY-MM-DD>] [--yes] [--json]",
    ],
    rows: [
      { invocation: 'ask "<text>"', description: "Ask Quant one question and print the answer" },
      { invocation: "terms", description: "Show Quant's terms and record acceptance" },
    ],
    flags: [
      {
        invocation: "--timeout <s>",
        description: "ask: stop waiting and cancel the turn after s seconds (default 300)",
      },
      { invocation: "--terms-version <date>", description: "terms: the terms version to accept, YYYY-MM-DD" },
      { invocation: "--yes", description: "terms: accept without the typed confirm" },
    ],
    examples: [
      'candle quant ask "What moved SOL today?"',
      'candle quant ask "Summarize my open positions" --json',
      "candle quant terms",
      "candle quant terms --yes --json",
    ],
    env: ENV_API,
  },
  lab: {
    group: "Moving to MCP and the SDK",
    intro: "Strategy replays, runners, edges and exports",
    summary: "Strategy lab: replay a definition, export datasets, and read measured runners and edges",
    description: `The Candle Data strategy lab, using this profile's production agent key. Access and daily caps come from the server; Pro access depends on admission. Replays wait by default, polling every ${LAB_REPLAY_INTERVAL_MS / 1000} seconds for up to ${LAB_REPLAY_TIMEOUT_MS / 60_000} minutes. The lead card compares random controls within the definition's priceable candidates, break-even cost and regime context. Its tick-mark limitations are printed with the card. Backtests are a model of the past. The lab never trades. export pulls filtered ledger rows (--ledger), ${HACC_EXPORT_MAX_DAYS}-day alpha-mining datasets (--alpha, ndjson or parquet) or launch marks with their outcomes (--launch-marks, NDJSON pages with an --after-at and --after-mint cursor) to stdout or --out. Replays (slice backtests among them) and export pages each have their own daily allowance, the same size; status shows both and when they reset (00:00 UTC). Past an allowance Candle Data answers 429 with the reset time and nothing is charged. Candle Data offers an x402 payment only when you pass --pay x402 (ledger export, replay), and the CLI then prints the offer: it never pays one. --json preserves the server's body. A device token or test key cannot use the lab.`,
    usage: ["candle lab <status|replay|runners|edges|export> [flags]"],
    rows: [
      {
        invocation: "status",
        description: "Plan, admission, replay and export allowances with their use and reset, and the active job",
      },
      {
        invocation: "replay --definition <file|-> --from <iso> --to <iso>",
        description:
          "Submit and wait for a replay: verdict, trades with their held and 24h peaks, and peaks by entry bucket; replay get <job-id> reads it; replay cancel <job-id> cancels it",
      },
      {
        invocation: "runners [--hours n] [--min-wallets n]",
        description: "Measured runners in the window, and how old the snapshot is",
      },
      {
        invocation: "edges [--days n] [--min-n n]",
        description: "Signal edges net of the cost already used by the table",
      },
      {
        invocation: "export [--days n] [--chain solana|hood] [--pattern <p>] [--alpha|--ledger|--launch-marks]",
        description:
          "Export ledger pages (each row names its wallet_address; filter by wallet, group, slice or --min-max-x), 90-day alpha-mining datasets, or launch marks with outcomes",
      },
    ],
    flags: [
      { invocation: "--definition <file|->", description: "Strategy definition as a JSON object; - reads stdin" },
      { invocation: "--from <iso>", description: "Replay window start as an ISO timestamp" },
      { invocation: "--to <iso>", description: "Replay window end as an ISO timestamp" },
      { invocation: "--asset-ids <a,b>", description: `Up to ${HACC_REPLAY_ASSET_IDS_MAX} positive asset ids` },
      {
        invocation: "--fee-bps <n>",
        description: `Fee per side, ${haccFlagRanges("lab", "--fee-bps")} bps; otherwise read your fee from Candle's tier endpoint, or use Candle Data's default if that read fails`,
      },
      {
        invocation: "--slippage-bps <n>",
        description: `Slippage per side, ${haccFlagRanges("lab", "--slippage-bps")} bps; used when a fee is available`,
      },
      { invocation: "--no-wait", description: "Print the submitted job id immediately" },
      {
        invocation: "--pay <x402>",
        description:
          "replay and ledger export: ask Candle Data for an x402 offer past your daily allowance instead of the 429. The CLI prints the offer and never pays it",
      },
      { invocation: "--hours <n>", description: `runners window in hours, ${haccFlagRanges("lab", "--hours")}` },
      {
        invocation: "--min-wallets <n>",
        description: `runners: fewest distinct wallets, ${haccFlagRanges("lab", "--min-wallets")}`,
      },
      { invocation: "--days <n>", description: `Window in days: ${haccFlagRanges("lab", "--days")}` },
      { invocation: "--min-n <n>", description: `edges: fewest signals per edge, ${haccFlagRanges("lab", "--min-n")}` },
      { invocation: "--chain <solana|hood>", description: "Chain filter for lab export" },
      { invocation: "--pattern <pattern>", description: "Signal pattern filter for lab export" },
      { invocation: "--source-kind <kind>", description: "Source kind filter for lab export" },
      {
        invocation: "--min-score <n>",
        description: `Minimum 1h scorer threshold for lab export, ${haccFlagRanges("lab", "--min-score")}`,
      },
      { invocation: "--format <ndjson|parquet>", description: "Output format for --alpha export" },
      { invocation: "--alpha", description: "Use the 90-day point-in-time alpha-mining export endpoint" },
      { invocation: "--ledger", description: "Use the paged forward-returns ledger export endpoint (default)" },
      {
        invocation: "--launch-marks",
        description: `Export launch marks with outcomes as NDJSON (window up to ${HACC_EXPORT_MAX_DAYS} days, default the last 24 h)`,
      },
      { invocation: "--since <iso>", description: "Launch-marks window start" },
      { invocation: "--until <iso>", description: "Launch-marks window end" },
      { invocation: "--limit <n>", description: `Rows per page: ${haccFlagRanges("lab", "--limit")}` },
      {
        invocation: "--after-at <iso>",
        description: "Cursor timestamp from the previous ledger or launch-marks page",
      },
      { invocation: "--after-mint <mint>", description: "Launch-marks cursor mint, with --after-at" },
      { invocation: "--after-key <key>", description: "Cursor key from the previous ledger export page" },
      {
        invocation: "--wallet-ids <a,b>",
        description: `Ledger rows from these Candle Data wallet ids, up to ${HACC_LEDGER_EXPORT_WALLETS_MAX}`,
      },
      {
        invocation: "--addresses <a,b>",
        description: `Ledger rows from these wallet addresses (0x is hood unless --chain says), up to ${HACC_LEDGER_EXPORT_WALLETS_MAX}; with --wallet-ids, rows from either`,
      },
      {
        invocation: "--group <name>",
        description: "Ledger rows whose wallet was in this group (a shared one or yours) when the signal fired",
      },
      {
        invocation: "--slice <id>",
        description: `Ledger rows whose wallet was a member of your slice on the signal's UTC day, ${haccFlagRanges("lab", "--slice")}`,
      },
      {
        invocation: "--min-max-x <n>",
        description: `Ledger rows whose 24-hour peak multiple (path.max_x) is at least n, ${haccFlagRanges("lab", "--min-max-x")}`,
      },
      { invocation: "--out <path>", description: "Write exported payload to a local file (required for parquet)" },
    ],
    examples: [
      "candle lab status",
      "candle lab replay --definition ./strategy.json --from 2026-10-25T00:00:00Z --to 2026-10-26T00:00:00Z",
      "candle lab replay get <job-id> --json",
      "candle lab replay cancel <job-id>",
      "candle lab runners --hours 24",
      "candle lab edges --days 7 --min-n 15",
      "candle lab export --ledger --days 14 --chain solana --pattern confluence --json",
      "candle lab export --ledger --min-max-x 2 --limit 5",
      "candle lab export --ledger --slice 20 --days 7 --json",
      "candle lab export --alpha --days 90 --format parquet --out ./alpha.parquet",
      `candle lab export --launch-marks --since 2026-12-01T00:00:00Z --limit ${HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX} --out ./marks.ndjson`,
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  signals: {
    group: "Moving to MCP and the SDK",
    intro: "Candle Data's signal health, scorecard, tape and records",
    summary:
      "Candle Data's signal health, scorecard cube, live list/risk/scores/trade-calls/stream/catalog and records",
    description:
      "Reads Candle Data's signal tape and public signal records with this profile's production agent key: health (each pattern's rows, mints, tradeable and scored shares, and the invariants that are red), the scorecard cube (each pattern's lift by wallet group, age and market-cap band, chain, horizon and entry, selected on a discovery week with Benjamini-Hochberg over every counted trial and proven only when the following week confirms it), live signals (list, each row with its wallet's cluster and market cap at the signal, filtered by market cap, token age, venue, event kind and quality, collapsed to the first signal per token per wallet cluster with --collapse cluster, or ranked by effective wallets per token with --rank-by, risk abstain triggers, calibrated ML scores, curated trade calls, the catalog with each pattern's measured status, SSE/WS stream with server-side filters, --exclude-flags, --after-id cursor resume, --reconnect to resume from the last id printed when the server ends the stream (every Candle Data deploy does), --me personal stream, and score frames as a signal's scores land), plus the daily scorecard (--daily) (signal lift against the matched baseline, and per source, rule and horizon the count, coverage, conservative and priced mean net returns, tail counts and delay), a page of per-signal records newest first, or one signal's record (entry and per-horizon statuses, conservative and priced net returns, the 24 h path and the matched baseline). Returns on records are fractions on the wire and shown here as percents; the conservative figure counts a horizon with no print as a total loss, and a priced figure is blank unless the entry and that horizon were both priced. Backfilled rows are history recorded after the fact. Read-only: nothing written, traded or moved. Every scorecard/records/record output ends with, and every --json value carries as measure, the fixed line \"Measured record, not a forecast.\", on errors, empty pages and 404s too. A record is a fact about the past, never a forecast or advice. --json preserves Candle Data's body. A device token or test key cannot read them.",
    usage: ["candle signals <health|scorecard|records|record|list|risk|scores|trade-calls|catalog|stream> [flags]"],
    rows: [
      { invocation: "health", description: "Each pattern's health and the red invariants" },
      {
        invocation:
          "scorecard [--pattern <p>] [--rule <id>] [--status <s>] [--measure <m>] [--veto <risk>] [--horizon <h>] [--chain <c>] [--limit n]",
        description:
          "The scorecard cube: run, trial counts per measure and cells; --daily [--date] reads the daily scorecard",
      },
      {
        invocation: "records [--source <source>] [--before <id>] [--limit n]",
        description: "Per-signal records, newest first; --before takes the previous page's next_before",
      },
      {
        invocation: "record <source> <source-id>",
        description: "One signal's record: the signal id for pattern, chain:mint for launch_read",
      },
      {
        invocation:
          "list [--chain solana|hood] [--pattern <p>] [--min-mcap n] [--max-age n] [--collapse cluster] [--rank-by wallets_effective] [--limit n]",
        description:
          "Recent signals with server-side filters and each wallet's cluster, or tokens ranked by effective wallets",
      },
      {
        invocation:
          "risk [--chain solana|hood] [--pattern <p>] [--severity <lvl>] [--exclude-flags <f>] [--after-id <id>] [--limit n]",
        description: "Query negative/abstain risk signals (dev_dumped, sell_route_refused, lp_draining, and more)",
      },
      {
        invocation: "scores [--chain solana|hood] [--pattern <p>] [--min-score n] [--signal-id <id>] [--limit n]",
        description: "Query calibrated ML signal scores with 14d percentiles and quintiles",
      },
      {
        invocation: "trade-calls [--chain solana|hood] [--status open|consumed|expired] [--side buy|sell] [--limit n]",
        description: "Query curated high-conviction analyst trade calls (/v1/trade-signals)",
      },
      {
        invocation: "catalog [--pattern <p>]",
        description: "Read Candle Data's signal pattern catalog (status, definitions, inputs, delay and coverage)",
      },
      {
        invocation:
          "stream [--chain solana|hood] [--pattern <p>] [--event-kind <k>] [--quality <q>] [--after-id <id>] [--reconnect] [--me] [--max-events n]",
        description:
          "Stream live Candle Data signals over SSE or WebSocket with cursor resume, reconnect and gap events",
      },
    ],
    flags: [
      { invocation: "--daily", description: "scorecard: read the daily public scorecard instead of the cube" },
      { invocation: "--date <YYYY-MM-DD>", description: "A calendar day of the daily scorecard; implies --daily" },
      {
        invocation: "--status <status>",
        description:
          "scorecard: proven, candidate, failed_confirmation, retired, unproven or untested; trade-calls: open, consumed or expired",
      },
      {
        invocation: "--rule <id>",
        description: `scorecard: one rule's cells of confluence, exit_confluence or distribution, ${haccFlagRanges("signals", "--rule")}`,
      },
      { invocation: "--horizon <15m|1h|4h|24h>", description: "scorecard cube horizon" },
      { invocation: "--entry <e60|e30|e120>", description: "scorecard cube entry delay" },
      {
        invocation: `--measure <${HACC_SCORECARD_MEASURES.join("|")}>`,
        description:
          "scorecard cube measure; hit_5x and hit_20x are differences of hit shares, not returns, and engine 4's four are untested until the run says its measures are tested",
      },
      {
        invocation: `--veto <${HACC_SCORECARD_VETOES.join("|")}>`,
        description: "scorecard: one risk pattern's veto cells, both arms shown",
      },
      {
        invocation: "--wallet-group <g>",
        description: "scorecard cube wallet group (--age-band and --mcap-band filter the bands)",
      },
      { invocation: "--rank-by wallets_effective", description: "list: tokens ranked by effective wallets" },
      { invocation: "--group-by token", description: "list: one row per token (implied by --rank-by)" },
      {
        invocation: "--source <source>",
        description: "pattern, quant_call, holder_band or launch_read; absent lists every published source",
      },
      {
        invocation: "--before <id>",
        description: `Ledger id cursor: the previous page's next_before (${haccFlagRanges("signals", "--before")})`,
      },
      { invocation: "--limit <n>", description: `Page size: ${haccFlagRanges("signals", "--limit")}` },
      {
        invocation: "--offset <n>",
        description: `scorecard cells or list rows to skip, ${haccFlagRanges("signals", "--offset")}`,
      },
      {
        invocation: "--chain <solana|hood>",
        description: "Chain filter for list, risk, scores, trade-calls or stream",
      },
      { invocation: "--pattern <pattern>", description: "Signal pattern filter (comma-separated allowed on stream)" },
      {
        invocation: "--group <name>",
        description: "Wallet group filter for list or stream; for a Candle account, one of its own user groups too",
      },
      {
        invocation: "--slice <id>",
        description: `list: signals from one of your own wallet slices (slices list), the last 24 hours unless --since, ${haccFlagRanges("signals", "--slice")}`,
      },
      { invocation: "--asset <mint|id>", description: "Asset mint or id filter for list, risk, trade-calls or stream" },
      {
        invocation: "--min-score <n>",
        description: `Minimum 1h scorer threshold for list, scores or stream, ${haccFlagRanges("signals", "--min-score")}`,
      },
      {
        invocation: "--exclude-flags <f1,f2>",
        description: `list, risk or stream: drop a signal when a named flag was known true at it (${HACC_SIGNAL_FLAGS.join(", ")}). A flag not known then keeps the signal; read context.unknown`,
      },
      {
        invocation: `--event-kind <${HACC_SIGNAL_EVENT_KINDS.join(",")}>`,
        description: "list or stream: only signals fired by these event kinds",
      },
      {
        invocation: `--quality <${HACC_SIGNAL_QUALITIES.join("|")}>`,
        description:
          "list or stream: the curated feed or all of it (public keys default to curated). curated keeps a new_ticker signal that is not a burst and whose wallet is in a group outside the machine-built ones and does not carry the low-signal label, and does not read a wallet's rank",
      },
      {
        invocation: "--min-mcap <usd>",
        description: `list or stream: market cap at the signal at least this; drops every signal whose cap was not known yet, ${haccFlagRanges("signals", "--min-mcap")}`,
      },
      {
        invocation: "--max-mcap <usd>",
        description: `list or stream: market cap at the signal below this; drops every signal whose cap was not known yet, ${haccFlagRanges("signals", "--max-mcap")}`,
      },
      {
        invocation: "--min-age <minutes>",
        description: `list or stream: token age at the signal at least this, ${haccFlagRanges("signals", "--min-age")}`,
      },
      {
        invocation: "--max-age <minutes>",
        description: `list or stream: token age at the signal at most this, ${haccFlagRanges("signals", "--max-age")}`,
      },
      { invocation: `--age <${HACC_SIGNAL_AGES.join("|")}>`, description: "list: token age band at the signal" },
      { invocation: "--venues <v1,v2>", description: "list: only tokens launched on these venues" },
      { invocation: "--exclude-venues <v1,v2>", description: "list: drop tokens launched on these venues" },
      {
        invocation: "--collapse cluster",
        description:
          "list: the first signal per token per wallet cluster, over the last 24 hours unless --since or --after; not with --group-by or --after-id",
      },
      { invocation: "--after <iso>", description: "list: signals after this time" },
      { invocation: "--order <asc|desc>", description: "list: oldest or newest first" },
      { invocation: "--with-scores", description: "list: attach each signal's latest 1h score" },
      { invocation: "--severity <medium|high|critical>", description: "Severity filter for signals risk" },
      {
        invocation: "--signal-id <id>",
        description: `Specific signal id for signals scores, ${haccFlagRanges("signals", "--signal-id")}`,
      },
      { invocation: "--model-version <v>", description: "ML model version filter for signals scores" },
      { invocation: "--side <buy|sell>", description: "Call side filter for signals trade-calls" },
      { invocation: "--source-agent <name>", description: "Source analyst agent filter for signals trade-calls" },
      { invocation: "--since <iso>", description: "Start ISO timestamp filter for list, scores or trade-calls" },
      { invocation: "--until <iso>", description: "End ISO timestamp filter for list or scores" },
      { invocation: "--after-id <id>", description: "Signal id cursor to resume list, risk or stream" },
      {
        invocation: "--me",
        description: "Stream your own personal alert-rule signals (/v1/me/signals/events or /stream)",
      },
      {
        invocation: "--max-events <n>",
        description: `Stop streaming cleanly after receiving n events, ${haccFlagRanges("signals", "--max-events")}`,
      },
      {
        invocation: "--reconnect",
        description:
          "stream: when the server ends the stream or a connection fails, reopen it after the last id printed; no signal id prints twice",
      },
      {
        invocation: "--max-reconnects <n>",
        description: `stream: implies --reconnect; reconnects in a row without an event or a connection that lasted a minute before giving up, ${haccFlagRanges("signals", "--max-reconnects")} (default ${HACC_STREAM_MAX_RECONNECTS}, about three minutes)`,
      },
      { invocation: "--transport <sse|ws>", description: "Stream transport: sse (default) or ws" },
    ],
    examples: [
      "candle signals health",
      "candle signals scorecard --status proven --horizon 1h",
      "candle signals scorecard --daily --date 2026-11-12 --json",
      "candle signals records --source pattern --limit 20",
      "candle signals record pattern 12345",
      "candle signals record launch_read solana:<mint> --json",
      "candle signals list --chain solana --pattern exit_confluence --min-score 0.6 --limit 20",
      "candle signals list --rank-by wallets_effective --exclude-flags serial_farm --limit 20",
      "candle signals list --collapse cluster --min-mcap 50000 --max-age 60 --limit 20",
      "candle signals risk --chain solana --pattern dev_dumped --exclude-flags burst --limit 20",
      "candle signals scores --chain solana --min-score 0.7 --limit 20",
      "candle signals trade-calls --status open --chain solana --json",
      "candle signals catalog --pattern confluence",
      "candle signals stream --chain solana --pattern confluence --exclude-flags serial_farm --max-events 10 --json",
      "candle signals stream --reconnect --quality curated --json",
      "candle signals stream --max-age 30 --exclude-flags dev_dumped,sell_refused --json",
      "candle signals list --slice 7 --limit 20",
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  slices: {
    group: "Moving to MCP and the SDK",
    intro: "Custom wallet slices on hacc",
    summary: "Custom wallet slices: create, coverage, scorecard, backtest, live group and stream",
    description: `A slice is a set of wallets on one chain: a list of up to ${HACC_SLICE_WALLET_CAP.toLocaleString("en-US")} addresses, or a typed predicate over Candle Data's point-in-time wallet attributes (GET /v1/pit/attributes), for example '["and",[">=","win_rate_lb_30d",0.6],[">=","round_trips_30d",20]]'. A predicate slice's members move with the attributes; get --at reads them as of a moment, and count says how many members a list or predicate would hold (and how many Candle Data does not track) without storing anything or counting a trial. coverage reports how much of the slice Candle Data ingested each day, so no signals can be told from no data. score reads the slice on the scorecard cube; every read is a counted trial of the round, at most 20 a day. backtest runs the slice's entry rule (default its confluence) over a window as a lab replay, which spends one of the plan's daily replays, waits for the result and prints each trade's held and 24-hour peaks and the slice's coverage; --max-concurrent and --usd-per-trade size it (default 5 open at once, $100 a trade). live saves the slice as your user group (candle groups mine lists it) and follows its members on your Candle account, naming each member it refused and why (known_infra, exchange, plumbing); stream then reads that group's signals from your personal stream. Uses this profile's production agent key. Backtests are a model of the past; nothing here trades.`,
    usage: ["candle slices <create|count|list|get|coverage|score|backtest|live|stream|delete> [flags]"],
    rows: [
      {
        invocation: "create --name <n> --chain solana|hood (--wallets a,b | --wallets-file <path> | --where <json>)",
        description: "Create a list or predicate slice; prints its members now and 14-day coverage",
      },
      {
        invocation: "count --chain solana|hood (--wallets a,b | --wallets-file <path> | --where <json>) [--at <iso>]",
        description: "Dry run: members and untracked members a slice would hold; stores nothing, counts no trial",
      },
      { invocation: "list", description: "Your slices" },
      { invocation: "get <id> [--at <iso>]", description: "One slice and its members, as of now or --at" },
      {
        invocation: "coverage <id> [--from <iso>] [--to <iso>]",
        description: `Per-day ingest coverage, up to ${HACC_SLICE_COVERAGE_MAX_DAYS} days`,
      },
      { invocation: "score <id>", description: "The slice on the scorecard cube, with the trial count it adds" },
      {
        invocation: "backtest <id> --from <iso> --to <iso> --take-profit-pct n --stop-loss-pct n --max-hold-hours n",
        description: "Replay the slice's entry rule and print the result with coverage",
      },
      {
        invocation: "live <id> [--group-name <name>]",
        description: "Save as your group, follow its members, and list the members refused with why",
      },
      {
        invocation: "stream <id> [--chain <c>] [--min-score n] [--max-events n]",
        description: "A live slice's signals",
      },
      { invocation: "delete <id>", description: "Delete a slice" },
    ],
    flags: [
      { invocation: "--name <name>", description: `Slice name, 1 to ${HACC_NAME_MAX} characters` },
      { invocation: "--chain <solana|hood>", description: "The slice's chain; on stream, a chain filter" },
      { invocation: "--wallets <a,b,c>", description: "Member addresses, comma or space separated" },
      { invocation: "--wallets-file <path>", description: "A file of member addresses" },
      { invocation: "--where <json>", description: "A predicate over the point-in-time wallet attributes" },
      { invocation: "--at <iso>", description: "get and count: members as of this moment" },
      { invocation: "--from <iso>", description: "Window start (coverage default: 14 days ago)" },
      { invocation: "--to <iso>", description: "Window end (coverage default: now)" },
      {
        invocation: "--take-profit-pct <n>",
        description: `backtest exit: take profit percent, ${haccFlagRanges("slices", "--take-profit-pct")}`,
      },
      {
        invocation: "--stop-loss-pct <n>",
        description: `backtest exit: stop loss percent, ${haccFlagRanges("slices", "--stop-loss-pct")}`,
      },
      {
        invocation: "--max-hold-hours <n>",
        description: `backtest exit: longest hold in hours, ${haccFlagRanges("slices", "--max-hold-hours")}`,
      },
      {
        invocation: "--scale-out <multiple:fraction,...>",
        description: `backtest exit: sell part at each multiple, e.g. 2:0.25,5:0.25; 1 to ${HACC_SCALE_OUT_MAX_STEPS} steps, rising multiples above 1 and below the take-profit, fractions summing below 1, with another exit flag to close the rest`,
      },
      { invocation: "--exit <json>", description: "backtest exit as one JSON object, instead of the exit flags" },
      { invocation: "--entry <json>", description: "backtest entry; default the slice's confluence" },
      {
        invocation: "--max-concurrent <n>",
        description: `backtest: positions open at once, ${haccFlagRanges("slices", "--max-concurrent")} (default 5)`,
      },
      {
        invocation: "--usd-per-trade <n>",
        description: `backtest: dollars a trade, ${haccFlagRanges("slices", "--usd-per-trade")} (default 100)`,
      },
      {
        invocation: "--pay <x402>",
        description:
          "backtest: ask Candle Data for an x402 offer past your daily replay allowance instead of the 429. The CLI prints the offer and never pays it",
      },
      {
        invocation: "--fee-bps <n>",
        description: `Fee per side, ${haccFlagRanges("slices", "--fee-bps")} bps; otherwise your fee from Candle's tier endpoint`,
      },
      {
        invocation: "--slippage-bps <n>",
        description: `Slippage per side, ${haccFlagRanges("slices", "--slippage-bps")} bps`,
      },
      { invocation: "--no-wait", description: "backtest: print the job id; read it with candle lab replay get" },
      {
        invocation: "--group-name <name>",
        description: `live: the user group's name, 1 to ${HACC_NAME_MAX} characters; default the slice's`,
      },
      {
        invocation: "--min-score <n>",
        description: `stream: minimum 1h score, ${haccFlagRanges("slices", "--min-score")}`,
      },
      { invocation: "--after-id <id>", description: "stream: resume after this signal id" },
      {
        invocation: "--max-events <n>",
        description: `stream: stop after n events, ${haccFlagRanges("slices", "--max-events")}`,
      },
    ],
    examples: [
      `candle slices create --name lb60 --chain solana --where '[">=","win_rate_lb_30d",0.6]'`,
      `candle slices count --chain solana --where '[">=","first20_reached_5x_30d",3]'`,
      "candle slices coverage 12 --from 2026-11-20T00:00:00Z",
      "candle slices score 12 --json",
      "candle slices backtest 12 --from 2026-11-27T00:00:00Z --to 2026-12-04T00:00:00Z --take-profit-pct 100 --stop-loss-pct 40 --max-hold-hours 24",
      "candle slices backtest 12 --from 2026-11-27T00:00:00Z --to 2026-12-04T00:00:00Z --max-hold-hours 24 --max-concurrent 50 --usd-per-trade 25",
      "candle slices backtest 12 --from 2026-11-27T00:00:00Z --to 2026-12-04T00:00:00Z --scale-out 2:0.25,5:0.25 --take-profit-pct 900 --max-hold-hours 24",
      "candle slices live 12 --group-name lb60",
      "candle slices stream 12 --max-events 10 --json",
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  groups: {
    group: "Moving to MCP and the SDK",
    intro: "Candle Data's wallet groups, and your own",
    summary:
      "List and read Candle Data's wallet groups and your own user groups, the names signals and slices filter by",
    description:
      "Reads Candle Data's wallet groups with this profile's production agent key: their names (what signals list --group and a pattern's filters name), kind, wallet count and visibility. list defaults to 50 rows; page with --offset. list and get cover Candle Data's shared groups only; your own user groups, a live slice's among them, are listed by groups mine (Pro or Max). Read-only.",
    usage: ["candle groups <list|get|mine> [flags]"],
    rows: [
      {
        invocation: "list [--q <text>] [--sort name|recent] [--limit n] [--offset n]",
        description: "Candle Data's shared wallet groups (your user groups are under mine)",
      },
      { invocation: "get <id>", description: "One group with its stats" },
      { invocation: "mine", description: "Your own user groups, each with its wallets (Pro or Max)" },
    ],
    flags: [
      { invocation: "--q <text>", description: `Name search, 1 to ${HACC_NAME_MAX} characters` },
      { invocation: "--sort <name|recent>", description: "Order by name or by most recent addition" },
      { invocation: "--limit <n>", description: `Rows, ${haccFlagRanges("groups", "--limit")} (default 50)` },
      { invocation: "--offset <n>", description: `Rows to skip, ${haccFlagRanges("groups", "--offset")}` },
    ],
    examples: [
      "candle groups list --q kol --sort recent",
      "candle groups get 57107 --json",
      "candle groups mine --json",
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  stream: {
    group: "Moving to MCP and the SDK",
    intro: "Live Solana firehose and per-mint swap streams",
    summary: "Stream live Solana firehose events or per-mint swaps as NDJSON (--json) or compact text",
    description:
      "Connects to Candle Data's Solana firehose (/v1/firehose/stream WebSocket or /v1/firehose/events SSE, requiring a production cndl_live_ key via x-api-key on Pro/Max) or the public per-mint Agent Feed swap channel (swaps:solana:<mint> on /api/v1/feed/stream, zero API key required; pass --source data for /v1/swaps/stream). Under --json, prints one NDJSON line per event (and gap frames when cursor replay falls behind) while reconnect notices go to stderr.",
    usage: [
      "candle stream firehose [--scope filtered|all] [--events <csv>] [--mints <csv>] [--wallets <csv>] [--venues <csv>] [--min-usd <n>] [--min-sol <n>] [--json]",
      "candle stream swaps <mint> [--source feed|data] [--events <csv>] [--json]",
    ],
    rows: [
      {
        invocation:
          "firehose [--scope filtered|all] [--events <csv>] [--mints <csv>] [--wallets <csv>] [--venues <csv>] [--min-usd <n>] [--min-sol <n>] [--batch-ms <n>] [--since <seq>] [--epoch <id>] [--transport ws|sse] [--reconnect] [--max-events <n>]",
        description:
          "Stream normalized Solana firehose events (trade, create, createPool, migrate, liquidity, transfer) from Candle Data",
      },
      {
        invocation: "swaps <mint> [--source feed|data] [--events <csv>] [--reconnect] [--max-events <n>]",
        description:
          "Stream live Solana swaps for one or more comma-separated mints (public Agent Feed by default; --source data for Candle Data /v1/swaps/stream)",
      },
    ],
    flags: [
      {
        invocation: "--scope <filtered|all>",
        description: "firehose: filtered (Pro/Max) or all (Max/read key, WS only)",
      },
      {
        invocation: "--events <csv>",
        description:
          "firehose: subset of trade,create,createPool,migrate,liquidity,transfer; swaps --source data: create,createPool,migrate",
      },
      { invocation: "--mints <csv>", description: "firehose: comma-separated Solana base58 mint addresses (max 500)" },
      {
        invocation: "--wallets <csv>",
        description: "firehose: comma-separated Solana base58 wallet addresses (max 500)",
      },
      { invocation: "--venues <csv>", description: "firehose: comma-separated lowercase venue slugs (max 32)" },
      { invocation: "--min-usd <n>", description: "firehose: minimum USD trade size (>= 0)" },
      { invocation: "--min-sol <n>", description: "firehose: minimum SOL trade/transfer size (>= 0)" },
      { invocation: "--batch-ms <n>", description: "firehose: WebSocket batch window in ms (0 or 50..250)" },
      { invocation: "--since <seq>", description: "firehose: resume cursor sequence number (>= 0)" },
      { invocation: "--epoch <id>", description: "firehose: boot epoch paired with --since" },
      {
        invocation: "--transport <ws|sse>",
        description: "firehose: ws (/v1/firehose/stream, default) or sse (/v1/firehose/events)",
      },
      {
        invocation: "--source <feed|data>",
        description:
          "swaps: public Agent Feed swaps:solana:<mint> (default) or authenticated Candle Data /v1/swaps/stream",
      },
      { invocation: "--max-events <n>", description: "Stop cleanly after printing n events" },
      {
        invocation: "--reconnect",
        description: "Reconnect automatically with jittered exponential backoff and cursor resume",
      },
      {
        invocation: "--max-reconnects <n>",
        description: `Implies --reconnect; consecutive reconnect attempts before exiting (default ${HACC_STREAM_MAX_RECONNECTS})`,
      },
      { invocation: "--heartbeat-ms <n>", description: "Heartbeat silence watchdog timeout in ms (0 disables)" },
    ],
    examples: [
      "candle stream firehose --mints So11111111111111111111111111111111111111112 --min-usd 100 --json",
      "candle stream firehose --scope all --events trade,migrate --reconnect --json",
      "candle stream swaps DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 --json",
    ],
    env: [...ENV_API, "CANDLE_DATA_URL", "CANDLE_HACC_URL"],
  },
  monitor: {
    group: "Moving to MCP and the SDK",
    intro: "Watchlist webhooks and personal signal follows together",
    summary: "Inspect and manage Agent watchlist webhooks and Candle Data personal follows independently",
    description:
      "Shows both wallet monitoring subscriptions together at read time, joined by verified Candle account, chain, and normalized wallet address (Solana base58 case preserved; Hood/EVM lowercased), with each owner's enforced limit and status. Watchlist webhooks live on Agent /api/v1/agent/tracked-wallets (Free/Pro/Max, returned max currently 200); personal signal follows live on Candle Data /v1/me/follows and /v1/me/limits (Pro/Max with a production cndl_live_ key; 25 Pro / 1,000 Max defaults plus overrides). If one service is unavailable or plan-gated, its state is marked unknown or plan_gated rather than empty while retaining results from the available owner. Writes strictly target one chosen owner and never mirror across lists.",
    usage: ["candle monitor [list|watch|unwatch|import|from-holdings|follow|unfollow] [flags]"],
    rows: [
      {
        invocation: "list [--chain solana|hood]",
        description: "Show aggregated watchlist and personal follow status with each owner's enforced limits",
      },
      {
        invocation: "watch <solana|hood> <address> [--label <name>] [--reconcile]",
        description: "Add one wallet to the Agent watchlist (webhooks only; never mirrors to follows)",
      },
      {
        invocation: "unwatch <id> [--reconcile]",
        description: "Remove one wallet from the Agent watchlist by id",
      },
      {
        invocation: "import <solana|hood> (--file <path> | --text <paste>) [--label <name>]",
        description: "Bulk paste-import wallets into the Agent watchlist (/tracked-wallets/bulk)",
      },
      {
        invocation: "from-holdings <mint> [<mint>...]",
        description: "Add developers of held Solana mints to the Agent watchlist (/tracked-wallets/from-holdings)",
      },
      {
        invocation: "follow <solana|hood> <address> [--reconcile]",
        description:
          "Follow one wallet on Candle Data for personal signals (Pro/Max, cndl_live_ key; never mirrors to watchlist)",
      },
      {
        invocation: "unfollow <id> [--reconcile]",
        description: "Remove one personal follow on Candle Data by numeric follow id",
      },
    ],
    flags: [
      { invocation: "--chain <solana|hood>", description: "Filter monitor list output to one chain" },
      { invocation: "--label <name>", description: "Optional watchlist label for watch or import" },
      { invocation: "--file <path>", description: "Read pasted wallet addresses from a file for import" },
      { invocation: "--text <paste>", description: "Pass pasted wallet addresses inline for import" },
      {
        invocation: "--reconcile",
        description: "Read the single owner first before retrying an add or remove write",
      },
    ],
    examples: [
      "candle monitor list --json",
      "candle monitor watch solana 9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin --label whale",
      "candle monitor follow hood 0x1111111111111111111111111111111111111111",
    ],
    env: [...ENV_API, "CANDLE_DATA_URL", "CANDLE_HACC_URL"],
  },
  pit: {
    group: "Moving to MCP and the SDK",
    intro: "Candle Data's point-in-time wallet data and first-buyer tape",
    summary: "Read a wallet's attributes as Candle Data knew them at a past moment, and the first-buyer tape",
    description: `Reads Candle Data's point-in-time wallet data with this profile's production agent key (Pro or Max). attributes is the catalogue a slices create --where predicate is written against: each attribute's type, unit, window and resolution, the quantile slice settings, and how far back each history reaches. Among them first20_hit_rate_2x_30d and first20_hit_rate_5x_30d, a Wilson 95% lower bound on the share of a wallet's first-20 entries that reached 2x or 5x, so many entries with few hits rank below fewer entries with more. wallet is one wallet's attributes and quantile slices as of --at, read from the latest daily cut at or before it, so a backtest sees only what was known then. first-buyers is the tape those attributes count: a launch's first 20 buyers by rank, or a trader's first-20 entries newest first, a page at a time (--cursor takes the previous page's next cursor). A peak shows once its launch settles, 24 hours after launch; launches live before 2026-12-08 01:33 UTC have no peak, by design, and their 2x and 5x times stand. The chain defaults from the address (0x is hood). --json prints the route's body unchanged. Read-only.`,
    usage: ["candle pit <attributes|wallet|first-buyers> [flags]"],
    rows: [
      { invocation: "attributes", description: "The attribute catalogue, slice settings and history reach" },
      {
        invocation: `wallet <address> [--chain ${HACC_CHAINS.join("|")}] [--at <iso>]`,
        description: `One wallet as of a moment (an address of ${HACC_PIT_ADDRESS_MIN} to ${HACC_PIT_ADDRESS_MAX} characters)`,
      },
      {
        invocation:
          "first-buyers (--mint <mint> | --trader <address>) [--at <iso>] [--since <iso>] [--limit n] [--cursor <c>]",
        description: "A launch's first 20 buyers, or a trader's first-20 entries, as of a moment",
      },
    ],
    flags: [
      {
        invocation: `--chain <${HACC_CHAINS.join("|")}>`,
        description: "The address's chain (default hood for 0x, else solana)",
      },
      {
        invocation: "--at <iso>",
        description: "An ISO date or date-time to read as of (default now; a later moment reads as now)",
      },
      { invocation: "--mint <mint>", description: "first-buyers: the launch to read" },
      { invocation: "--trader <address>", description: "first-buyers: the trader whose entries to page" },
      {
        invocation: "--since <iso>",
        description: "first-buyers --trader: window start, at most 90 days before --at (default 30 days)",
      },
      {
        invocation: "--limit <n>",
        description: `first-buyers --trader: entries a page, ${haccFlagRanges("pit", "--limit")} (default 100)`,
      },
      { invocation: "--cursor <c>", description: "first-buyers --trader: the next page, from the previous page" },
    ],
    examples: [
      "candle pit attributes",
      "candle pit wallet <address> --at 2026-11-01",
      "candle pit wallet 0x1111111111111111111111111111111111111111 --at 2026-11-01T12:00:00Z --json",
      "candle pit first-buyers --mint <mint>",
      "candle pit first-buyers --trader <address> --since 2026-12-01 --limit 50",
      `candle slices count --chain solana --where '[">=","first20_hit_rate_5x_30d",0.2]'`,
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  data: {
    group: "Account",
    intro: "Candle Data's history as Parquet files, by day or by hour",
    summary:
      "List and pull Candle Data's history files (ledger, alpha, launch marks, first buyers, the flow tape) to train on",
    description: `Reads Candle Data's settled history as one Parquet file per dataset, chain and UTC day, with this profile's production agent key (Pro or Max). list is the manifest for your plan's window (Max 90 days, Pro 30): every file's rows, size and sha256, and with --dataset each column's known_at, when its value first existed. Only a column known at the event itself is safe as a model feature; the rest are outcomes or provenance. Day D publishes at D+2 00:40 UTC or later and is never rewritten. pull downloads the --days newest settled days of one dataset and chain into <out>/<dataset>/<schema version>/<chain>/<day>.parquet, with the columns in schema.json beside them. It hashes the files already there and asks only for the days that are missing or do not match the manifest, so a rerun on a complete folder sends no file request; every download is checked against the manifest's sha256 and fetched once more if it fails. Downloads spend no export pages; Candle Data issues each file to an account at most 3 times a UTC day. Split train and test by time, never at random. --json prints list's route body unchanged. The flow tape (${HACC_HOUR_DATASETS.join(", ")}: every Solana pool trade, liquidity move, transfer and pool Candle Data's feed carried) is one file per UTC hour, for Max only. pull takes it with --hours, the newest n published, or --from and --to, and writes <hour>.parquet, such as 2026-12-11T16.parquet. An hour of flow_trades is 30 to 120 MB and can take minutes to arrive. An hour pull streams at most 2 files at once, asks for each file once a run, and starts no more files after Candle Data's first 429, saying what it has and what is left; run it again to carry on. Candle Data rewrites an hour when its reducer changes: the next pull replaces the copy here, and until it does names it as outdated.`,
    usage: ["candle data <list|pull> [flags]"],
    rows: [
      {
        invocation: `list [--dataset <d>] [--chain ${HACC_CHAINS.join("|")}] [--period day|hour]`,
        description: "The manifest for your plan's window; with --dataset, its columns and known_at",
      },
      {
        invocation: `pull --dataset <d> --chain ${HACC_CHAINS.join("|")} (--days n | --hours n | --from <hour> [--to <hour>]) --out <dir>`,
        description: "Download one dataset's newest days, or hours of the flow tape, resuming by sha256",
      },
    ],
    flags: [
      { invocation: "--dataset <d>", description: `The dataset: ${HACC_DATASETS.join(", ")}` },
      {
        invocation: `--chain <${HACC_CHAINS.join("|")}>`,
        description: "The chain (launch_marks and the flow tape are Solana only)",
      },
      {
        invocation: "--period <day|hour>",
        description: "list: day files, or the flow tape's hour files (default day, or hour for a flow dataset)",
      },
      {
        invocation: "--days <n>",
        description: `pull: the newest settled days to hold, ${haccFlagRanges("data", "--days")}; your plan's window caps it`,
      },
      {
        invocation: "--hours <n>",
        description: `pull, flow tape: the newest published hours to hold, ${haccFlagRanges("data", "--hours")}`,
      },
      {
        invocation: "--from <YYYY-MM-DDTHH>",
        description: "pull, flow tape: the first UTC hour to hold, instead of --hours; a day means its first hour",
      },
      {
        invocation: "--to <YYYY-MM-DDTHH>",
        description: "pull, flow tape: the last UTC hour (default the newest published); a day means its last hour",
      },
      { invocation: "--out <dir>", description: "pull: the folder to write into; reruns reuse it" },
    ],
    examples: [
      "candle data list",
      "candle data list --dataset first_buyers --chain hood",
      "candle data list --period hour",
      "candle data pull --dataset ledger --chain hood --days 2 --out ./hacc-data",
      "candle data pull --dataset alpha --chain solana --days 30 --out ./hacc-data --json",
      "candle data pull --dataset flow_trades --chain solana --hours 2 --out ./hacc-data",
      "candle data pull --dataset flow_pools --chain solana --from 2026-12-11T00 --to 2026-12-11T23 --out ./hacc-data",
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  preflight: {
    group: "Moving to MCP and the SDK",
    intro: "Single-call and batch execution & safety preflight on hacc",
    summary: "Run Candle Data's single-call or batch execution and safety preflight, read-only",
    description: `Calls Candle Data's single-call preflight endpoint (GET /v1/preflight/:chain/:mint) or batch endpoint (POST /v1/preflight/batch, up to ${HACC_BATCH_MAX} items) with this profile's production agent key. Combines executable two-sided quote impact, trade fees, launch forensics, holder quality and freshness in one request. Read-only; never signs or trades.`,
    usage: [
      "candle preflight <solana|hood> <mint> [--usd <n>] [--fresh] [--pay x402]",
      "candle preflight --batch <file-or-csv> [--usd <n>] [--fresh] [--pay x402]",
    ],
    rows: [],
    flags: [
      {
        invocation: "--usd <n>",
        description: `Trade clip size in USD to quote round-trip impact for, ${haccFlagRanges("preflight", "--usd")}`,
      },
      { invocation: "--fresh", description: "Bypass cached preflight snapshot when permitted by plan or x402" },
      {
        invocation: "--pay <x402>",
        description:
          "Ask Candle Data for an x402 offer instead of a refusal; the CLI prints the offer and never pays it",
      },
      {
        invocation: "--batch <file-or-csv>",
        description: `Inline chain:mint CSV or path to a JSON/CSV file of 1 to ${HACC_BATCH_MAX} items`,
      },
    ],
    examples: [
      "candle preflight solana <mint> --usd 500",
      "candle preflight hood 0x1111111111111111111111111111111111111111 --fresh --json",
      "candle preflight --batch solana:<mint1>,hood:<mint2> --usd 500 --json",
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  runners: {
    group: "Moving to MCP and the SDK",
    intro: "Candle Data's runner ranks and runner hours",
    summary:
      "A day's runner ranking, one wallet's daily rank, recall of low-start runners, the weekly re-rank, and runner hours",
    description: `Reads Candle Data's runner scores (Pro and Max, Solana) with this profile's production agent key. top is one day's ranking (default the newest), eligible wallets by rank with the day's book; each wallet's score, signals, 5x hits and their lift over the book, early buys and early wins. wallet is one wallet's daily scores over a window. recall is how many low-start runners (launches under $50k at 60 s that ended the hour at $100k or more, at 1x, 5x and 10x) Candle Data flagged by 60 s, 5 minutes and 1 hour, pooled and by day: it counts launches, where candle flow recall measures SOL. rerank is the stored weekly re-rank: what following each ranked list paid against the book, pooled by list, with the stored score-basis decision. A rank is a stored measurement, not a measured edge on the newest data: rerank reads how each ranked list did the following week, so read it before reading anything into a rank. Every human answer ends with "Measured record, not a forecast." Windows are UTC days, at most ${HACC_RUNNER_MAX_DAYS} long. hours reads Candle Data's runner hours, measured on every trade of its flow tape, not only on tokens Candle Data followed: a Solana launchpad token (pump, raydium-launchpad, meteora-launchpad and the pools they migrate to, quoted in SOL) is eligible in the first minute it trades at least 20 times at a market cap of at least 30 SOL (close times one billion) and at least half its highest close of the hour before, and again no sooner than 24 hours later; it held kx when 3 minutes in a row within the next 120 each closed above k times the qualifying close. An hour is published once the tape covers it from an hour before to two hours after; an hour it does not cover is absent, never zero. With no hour, hours prints the latest settled hour against the same hour on the 28 days before it and against the 7 days before it, then the hours of the day in --tz (default pt) over --weeks (default ${HACC_RUNNER_HOURS_WEEKS_DEFAULT}): covered hours, eligible tokens, 2x and 10x runners per hour, and the share of eligible tokens that held 2x; each rate pools only the hours covered. With hours named (UTC hour starts such as 2026-12-17T20:00:00Z, up to ${HACC_RUNNER_HOURS_MAX}, or latest for the newest published), it lists every eligible token of those hours, runners and failures alike, best held multiple first: the market cap it qualified at, its best held multiple, minutes to 2x, worst and last close. Price paths before costs, not fills. Read-only. --json preserves Candle Data's body. A device token or test key cannot read them.`,
    usage: ["candle runners <top|wallet|recall|rerank|hours> [args] [flags]"],
    rows: [
      {
        invocation: `top [--as-of <YYYY-MM-DD>] [--limit n]`,
        description: "One day's ranking, best first, with the day's book",
      },
      {
        invocation: "wallet <address> [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]",
        description: "One wallet's daily rank, score, early buys and early wins (default the last 30 days)",
      },
      {
        invocation: `recall [--set ${HACC_RUNNER_RECALL_SETS.join("|")}] [--from <d>] [--to <d>]`,
        description:
          "Launch-count recall: low-start runners Candle Data flagged in time, pooled and by day (default the last 7 days)",
      },
      {
        invocation: "rerank [--list <name>] [--from <d>] [--to <d>]",
        description: "What following each ranked list paid, pooled, with the score-basis decision",
      },
      {
        invocation: "hours [--weeks n] [--tz pt|utc]",
        description:
          "Runner hours: the latest settled hour against its baseline, and runners by hour of day (default 8 weeks, PT)",
      },
      {
        invocation: "  hours <hour|latest> [<hour> ...] [--limit n] [--offset n]",
        description:
          "Every eligible token of those UTC hours, runners and failures alike, best first, a page at a time",
      },
    ],
    flags: [
      { invocation: "--as-of <YYYY-MM-DD>", description: "top: the ranking day (default the newest)" },
      {
        invocation: "--limit <n>",
        description: `Rows to return: wallets for top, tokens a page for hours (default 100), ${haccFlagRanges("runners", "--limit")}`,
      },
      {
        invocation: "--offset <n>",
        description: `hours: tokens to skip, ${haccFlagRanges("runners", "--offset")} (default 0); a page that has a next names it`,
      },
      {
        invocation: "--weeks <n>",
        description: `hours: weeks of hours ending at the newest published, ${haccFlagRanges("runners", "--weeks")} (default ${HACC_RUNNER_HOURS_WEEKS_DEFAULT})`,
      },
      {
        invocation: "--tz <pt|utc>",
        description: "hours: the zone of the hour-of-day table and the latest hour (default pt)",
      },
      { invocation: "--from <YYYY-MM-DD>", description: "Window start, a UTC day" },
      { invocation: "--to <YYYY-MM-DD>", description: "Window end, a UTC day (default the newest)" },
      { invocation: `--set <${HACC_RUNNER_RECALL_SETS.join("|")}>`, description: "recall: one runner set" },
      {
        invocation: "--list <name>",
        description: "rerank: one list, such as top_100, top_300, all, bottom_30pct_lift_5x or group:<name>",
      },
    ],
    examples: [
      "candle runners top --limit 20",
      "candle runners wallet <address> --from 2026-11-09",
      "candle runners recall --set low_start_5x",
      "candle runners rerank --list top_100 --json",
      "candle runners hours --weeks 4 --tz utc",
      "candle runners hours latest --limit 20",
      "candle runners hours 2026-12-17T20:00:00Z 2026-12-17T21:00:00Z --json",
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  flow: {
    group: "Moving to MCP and the SDK",
    intro: "Candle Data's SOL census: which tokens took SOL in and kept it",
    summary: "Tokens by the SOL they took in and kept, one token's SOL flow by the hour, and Candle Data's SOL recall",
    description: `Reads Candle Data's SOL census (Pro and Max, Solana) with this profile's production agent key. It is measured on every pool trade Candle Data's feed carried, on every venue and at every token age, not only on tokens Candle Data followed. Accumulated SOL is what came in and stayed: the smaller of traders' buys minus their sells (inflow) and the rise in the token's pool reserves (kept), never below 0. Broad SOL is that less what the token's top wallet supplied, the largest net buy of any one wallet, so a creator buying their own launch does not rank; several wallets of one person count apart. top ranks one period's tokens by broad SOL: the top 100 of an hour, or the top 1,000 of a UTC day or of any seven UTC days in a row, named by the first; its totals cover every stored rank whatever --limit is, and gaining the whole market, with the part one wallet a token supplied. A token one wallet funded has no rank. Buyers is the hour's distinct buyers; for a day or a week it is the distinct buyers of the token's busiest hour, so a floor, not a total. token is one mint's hourly rows over at most ${HACC_FLOW_TOKEN_MAX_DAYS} UTC days, the range measured as one period, and its places in the census. recall is SOL recall: the share of the broad SOL of each day's census tokens that came in after Candle Data's first live signal on the token, with the share that came before it and the share on tokens never flagged, by token age, by venue and by day, over at most ${HACC_FLOW_RECALL_MAX_DAYS} UTC days; beside it, the same share over all accumulated SOL, top wallets included (the _all fields in --json). It is not candle runners recall, which is launch-count recall: how many low-start runners Candle Data flagged in time, whatever SOL they took. Tokens priced outside their pools (stablecoins, staked SOL, other chains' coins, tokenized stocks) are left out and counted as pegged; a token given an impossible size by a pool quoted in another token is counted as unpriced. Provisional means an hour behind the numbers still waits to be redone by Candle Data's current reducer, so they can move; until then no broad figure or SOL recall is known, rank is by accumulated SOL, and the screen says so (token still shows broad SOL when none of the token's own hours waits). An age Candle Data does not know shows as unknown. Read-only. --json preserves Candle Data's body. A device token or test key cannot read them.`,
    usage: ["candle flow <top|token|recall> [args] [flags]"],
    rows: [
      {
        invocation: `top [--period ${HACC_FLOW_PERIODS.join("|")}] [--start <d>] [--limit n]`,
        description:
          "One period's tokens by broad SOL: taken in and kept, less the top wallet's part (default the newest day)",
      },
      {
        invocation: "token <mint> [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]",
        description: "One token's SOL in and out by the hour, with its census places (default the last 7 days)",
      },
      {
        invocation: "recall [--from <YYYY-MM-DD>] [--to <YYYY-MM-DD>]",
        description:
          "SOL recall, where runners recall counts launches: the share of broad SOL that came in after Candle Data's first signal (default the newest 7 days)",
      },
    ],
    flags: [
      {
        invocation: `--period <${HACC_FLOW_PERIODS.join("|")}>`,
        description:
          "top: the period's length, default day (over a day or a week, buyers is a floor: the busiest hour's)",
      },
      {
        invocation: "--start <d>",
        description:
          "top: the period's UTC start, YYYY-MM-DD, or YYYY-MM-DDTHH with --period hour (default the newest written)",
      },
      {
        invocation: "--limit <n>",
        description: `top: rows by rank, ${haccFlagRanges("flow", "--limit")} (default 100)`,
      },
      { invocation: "--from <YYYY-MM-DD>", description: "token, recall: the first UTC day" },
      {
        invocation: "--to <YYYY-MM-DD>",
        description: "The last UTC day (token: default today; recall: default the newest day written)",
      },
    ],
    examples: [
      "candle flow top --limit 20",
      "candle flow top --period hour --start 2026-12-11T16",
      "candle flow token <mint> --from 2026-12-10",
      "candle flow recall --json",
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  intel: {
    group: "Moving to MCP and the SDK",
    intro: "Candle Data market, Hood alpha and wallet intelligence reads",
    summary:
      "Direct Candle Data market, regime, meta-clusters, Hood alpha, launch marks, holder quality and wallet PnL",
    description: `Reads Candle Data's market, Hood alpha, and wallet intelligence endpoints with this profile's production agent key: batch prices and token summaries (up to ${HACC_BATCH_MAX} addresses), developer trades, cached RugCheck risk reports, multi-DEX trade fees, funding clusters, the day's wallet clusters (shared first funder, co-buying within 60 s, or a shared entity; a signal's cluster_id names one), leaderboard PnL, per-token wallet PnL (up to ${HACC_BATCH_MAX} wallets), rolling market regime, launch meta-clusters, Hood tokenized equity spreads, Solana/Hood cross-chain bridge flows, Hood launchpad venue mix and Uniswap v4 hook safety, Hood payer-burst days, Solana launch marks, and token holder quality. Read-only; never signs or moves funds.`,
    usage: [
      "candle intel <prices|tokens|dev-trades|risk|trade-fee|clusters|wallet-clusters|leaderboard|token-pnl> [args] [flags]",
      "candle intel <regime|meta-clusters|hood-equities|hood-flows|hood-venues|hood-payer-bursts|launch-marks|holder-quality> [args] [flags]",
    ],
    rows: [
      {
        invocation: "prices <solana|hood> <addr1,addr2,...>",
        description: `Batch token prices (up to ${HACC_BATCH_MAX} addresses)`,
      },
      {
        invocation: "tokens <solana|hood> <addr1,addr2,...>",
        description: `Batch token summaries (up to ${HACC_BATCH_MAX} addresses)`,
      },
      {
        invocation: "dev-trades <mint> [--chain solana|hood] [--limit n]",
        description: "Deployer buys, sells and transfers",
      },
      {
        invocation: "risk <mint> [--chain solana|hood] [--fresh]",
        description: "Cached RugCheck risk and insider report",
      },
      { invocation: "trade-fee <mint> [--chain solana|hood]", description: "Exact buy, sell and creator fee bps" },
      {
        invocation: "clusters [--chain solana|hood] [--wallet <addr>] [--min-size n] [--limit n]",
        description: "Wallet funding-link clusters",
      },
      {
        invocation:
          "wallet-clusters [--chain solana|hood] [--as-of <YYYY-MM-DD>] [--wallet <addr>] [--min-size n] [--limit n] [--offset n]",
        description: "One day's wallet clusters, largest first, or the one holding --wallet",
      },
      {
        invocation: `leaderboard [--chain solana|hood] [--days ${HACC_LEADERBOARD_WINDOWS.join("|")}] [--sort <key>] [--limit n]`,
        description: "Snapshot realized and all-in wallet PnL leaderboard (/v1/leaderboard/pnl)",
      },
      {
        invocation: "token-pnl <address> <wallet1,wallet2,...> [--chain solana|hood]",
        description: `Per-token wallet PnL for up to ${HACC_BATCH_MAX} wallets`,
      },
      {
        invocation: "regime [--chain solana|hood] [--history [--since <iso>] [--until <iso>] [--limit n]]",
        description: "Rolling 1h/24h market regime snapshot, or its stored history with --history",
      },
      {
        invocation: "meta-clusters [--chain solana|hood] [--window 15m|1h|6h] [--min-size n] [--limit n]",
        description: "Rolling narrative launch clusters and PvP leader flips",
      },
      {
        invocation: "hood-equities [--symbol <t>] [--dislocated-only] [--hours n] [--include-history] [--limit n]",
        description: "Hood tokenized US equity on-chain spreads and after-hours/weekend dislocations",
      },
      {
        invocation: "hood-flows [--hours n] [--token <addr>] [--exclude-payer-burst|--include-payer-burst] [--limit n]",
        description: "Solana/Hood Relay and Fomo bridge net inflows and cross-chain narrative mirrors",
      },
      {
        invocation: "hood-venues [--hours n] [--token <addr>] [--venue <v>] [--limit n]",
        description: "Hood launchpad venue mix and Uniswap v4 hook safety inspection",
      },
      {
        invocation:
          "hood-payer-bursts [--asset <addr>] [--state <s>] [--days n] [--from-day <d>] [--to-day <d>] [--limit n]",
        description: "Hood Chain token-day sybil fee-payer burst records",
      },
      {
        invocation: `launch-marks [<mint>] [--offset-s ${HACC_LAUNCH_MARK_OFFSETS.join("|")}] [--pool <p>] [--coverage full|partial] [--limit n]`,
        description: `Solana launch marks (${HACC_LAUNCH_MARK_OFFSETS.map((s) => `+${s}s`).join("/")}), list or single mint`,
      },
      {
        invocation: "holder-quality <mint>",
        description: "Factual token holder-quality shares and calibration status",
      },
    ],
    flags: [
      { invocation: "--chain <solana|hood>", description: "Chain selector (solana or hood)" },
      {
        invocation: "--wallet <addr>",
        description: "clusters: funding clusters involving a wallet; wallet-clusters: the one cluster holding it",
      },
      { invocation: "--as-of <YYYY-MM-DD>", description: "wallet-clusters: the build day (default the newest)" },
      {
        invocation: "--offset <n>",
        description: `wallet-clusters: clusters to skip, ${haccFlagRanges("intel", "--offset")}`,
      },
      { invocation: "--min-size <n>", description: `Minimum cluster size: ${haccFlagRanges("intel", "--min-size")}` },
      { invocation: "--days <n>", description: `Look-back window in days: ${haccFlagRanges("intel", "--days")}` },
      { invocation: "--sort <key>", description: "Leaderboard sort: pnl, return_pct, win_rate, win_rate_lb, all_in" },
      { invocation: "--window <15m|1h|6h>", description: "Rolling window for meta-clusters" },
      { invocation: "--symbol <ticker>", description: "Equity ticker filter for hood-equities" },
      { invocation: "--dislocated-only", description: "Return only dislocated equities (hood-equities)" },
      { invocation: "--include-history", description: "Include historical spread samples (hood-equities)" },
      { invocation: "--hours <n>", description: `Look-back window in hours: ${haccFlagRanges("intel", "--hours")}` },
      { invocation: "--token <addr>", description: "Hood token address filter (hood-flows or hood-venues)" },
      { invocation: "--exclude-payer-burst", description: "Exclude sybil payer-burst fills (hood-flows, default)" },
      { invocation: "--include-payer-burst", description: "Include sybil payer-burst fills (hood-flows)" },
      { invocation: "--venue <name>", description: "Hood launchpad venue (pons, candle, bankr, pools-trade, other)" },
      { invocation: "--asset <addr>", description: "Hood asset address filter (hood-payer-bursts)" },
      { invocation: "--state <state>", description: "Payer-burst state (pending, burst, clear, unread)" },
      { invocation: "--from-day <YYYY-MM-DD>", description: "Start UTC day (hood-payer-bursts)" },
      { invocation: "--to-day <YYYY-MM-DD>", description: "End UTC day (hood-payer-bursts)" },
      {
        invocation: "--offset-s <n>",
        description: `Launch mark offset in seconds (launch-marks): ${haccFlagRanges("intel", "--offset-s")}`,
      },
      { invocation: "--pool <name>", description: "Launch pool filter (launch-marks)" },
      { invocation: "--coverage <full|partial>", description: "Launch mark coverage filter (launch-marks)" },
      { invocation: "--history", description: "regime: stored snapshots, newest first" },
      { invocation: "--since <iso>", description: "regime --history window start" },
      { invocation: "--until <iso>", description: "regime --history window end" },
      { invocation: "--limit <n>", description: `Maximum rows to return: ${haccFlagRanges("intel", "--limit")}` },
      { invocation: "--fresh", description: "Request a fresh risk report refresh when permitted" },
    ],
    examples: [
      "candle intel prices solana <mint1>,<mint2> --json",
      "candle intel tokens hood 0x1111111111111111111111111111111111111111 --json",
      "candle intel dev-trades <mint> --limit 20",
      "candle intel risk <mint> --json",
      "candle intel trade-fee <mint>",
      "candle intel clusters --chain solana --min-size 3",
      "candle intel wallet-clusters --min-size 3 --limit 10",
      "candle intel wallet-clusters --wallet <address> --json",
      "candle intel leaderboard --chain solana --days 14 --limit 25",
      "candle intel token-pnl <mint> <wallet1>,<wallet2>",
      "candle intel regime --chain solana",
      "candle intel regime --history --since 2026-12-03T00:00:00Z --limit 96",
      "candle intel meta-clusters --chain solana --window 1h --limit 10",
      "candle intel hood-equities --dislocated-only --json",
      "candle intel hood-flows --hours 24 --json",
      "candle intel hood-venues --hours 24",
      "candle intel hood-payer-bursts --state burst --days 7",
      "candle intel launch-marks <mint>",
      "candle intel holder-quality <mint> --json",
    ],
    env: [...ENV_API, "CANDLE_HACC_URL"],
  },
  plan: {
    group: "Access",
    intro: "Buy Pro or Max by x402; signup, renewal, auto-renew",
    summary: "Pro or Max for 30 days, paid by x402 from a vault key; signup and auto-renew",
    description:
      "buy pays for 30 days of Pro or Max in USDC from a Solana vault key, where the API sells plans by x402. It shows the price (with any Pro-to-Max credit), the pay-to address and Candle's terms, and pays after a typed confirm (or --yes), which also accepts the terms; the vault unlock still prompts. With this profile's API key the plan is that key's account's. With none, the vault key is the payer and becomes the account's identity: a wallet Candle already knows buys for its account, and an unknown one signs up. A signup makes a P-256 key signer on this machine that alone owns the new account's trading wallets, stores the returned API key in the profile and the signer in the secret store, and warns before paying: the vault key is the account's root, and losing the signer loses the wallets, with nothing to replace it. A payment whose outcome is not known yet (a 202 while Candle finishes the account, a 503, no answer) stays recorded here, and running buy or renew again resends that same payment, never a second one. status shows the plan, the period end, auto-renew and the last x402 plan payment. renew pays the next 30 days now. auto-renew on makes any other command run at a terminal within 3 days before the period ends renew it, at most once every 12 hours, up to the list price last confirmed here, unless candle spend pause is on. Plan payments are logged in candle spend's log and are outside its daily limit and per-call ceiling. Where the API does not sell plans by x402, these commands say so and pay nothing.",
    usage: [
      "candle plan buy pro|max [--wallet <vault key>] [--yes] [--auto-renew] [--signer-out <pem>] [--json]",
      "candle plan status [--json]",
      "candle plan renew [--wallet <vault key>] [--yes] [--json]",
      "candle plan auto-renew on|off [--json]",
    ],
    rows: [
      { invocation: "buy pro|max", description: "Buy 30 days; signs up when this machine has no key" },
      { invocation: "status", description: "Plan, period end, auto-renew, last x402 payment" },
      { invocation: "renew", description: "Pay the next 30 days now" },
      { invocation: "auto-renew on|off", description: "Renew from 3 days before the period ends" },
    ],
    flags: [
      {
        invocation: "--wallet <vault key>",
        description: "The Solana vault key that pays, by label or address (needed when the vault has several)",
      },
      { invocation: "--yes", description: "Pay and accept the terms without the typed confirm" },
      { invocation: "--auto-renew", description: "buy: turn auto-renew on once the plan is bought" },
      {
        invocation: "--signer-out <pem>",
        description: "buy, signup: also write the key signer's private key here (mode 0600) as a backup",
      },
    ],
    examples: ["candle plan buy pro", "candle plan status", "candle plan renew", "candle plan auto-renew on"],
    env: ["CANDLE_API_URL", "CANDLE_X402_NETWORK", "CANDLE_X402_PAY_TO", "CANDLE_CONFIG_DIR"],
  },
  plans: {
    group: "Access",
    intro: "API plans: prices, fees, limits and what each does",
    summary: "The plans this API serves: prices, fees, limits and what each can do",
    description:
      "The plan table in force on the API this profile points at (GET /api/v1/agent/plans): each plan's monthly price, the agent trade fee, the Hyperliquid perps builder fee, the limits a new key gets, and one row per capability (buying and selling tokens not launched on Candle, self-launch, atomic launch, linked wallets, perps, limit orders). Every number is the server's; the CLI bundles none. Needs no key and sends none. Which plan this account is on is candle doctor's Plan row.",
    usage: ["candle plans [--json]"],
    rows: [],
    examples: ["candle plans", "candle plans --json", "candle plans --api-url https://staging.api.candle.tv"],
    env: ["CANDLE_API_URL"],
  },
  keys: {
    group: "Access",
    summary: "API keys, and the wallets each key may use",
    description:
      "API keys are minted over the device token and shown exactly once. A key's wallet set and scope decide which wallets an agent holding it may act on. To give a key TEE wallets, move them to it with candle tee rebind; keys wallets set cannot widen a key's set from the CLI.",
    usage: ["candle keys <subcommand> [flags]"],
    rows: [
      {
        invocation: "list [--scopes] [--all]",
        description:
          "List live API keys: name and Read, Write or Withdraw access; --all includes revoked keys; --scopes adds the raw scopes",
      },
      {
        invocation:
          "create [--access read|write|withdraw|trade-perps | --scopes <a,b,c>] [--label <name>] [--expires-in <days>] [--tx-limit <usd> [--reset daily|weekly|monthly|never]] [--embedded-wallet deny|allow] [--no-store]",
        description:
          "Create an API key; --no-store prints it without saving it as the profile's working key (default: store only if no working key exists). --access mints one of the levels (write trades and launches; only withdraw can move funds; trade-perps is exactly account:read and perps:write, for Hyperliquid perps setup and orders, and it cannot fund its own Hyperliquid account: a Relay deposit needs swap:write and a withdrawal needs perps:withdraw, each a separate grant through --scopes). A trade-perps key can take an EVM TEE wallet, never a Solana one: promote one onto it (candle vault new-key --chain evm, then candle vault promote --from <cold> --to-key <prefix>; candle tee new is Solana only) or move one with candle tee rebind <wallet> --to-key <prefix>, and give it a signer on the trading machine (candle tee signer new --key <prefix>). --embedded-wallet defaults to deny; allow lets the key spend the account's embedded wallet and is confirmed at a terminal",
      },
      {
        invocation: "access <prefix|label|self> (--access read|write|withdraw [--yes] | --history)",
        description:
          "Change an existing key's level in place (same key, wallets and caps). Widening needs the device token and the prefix typed back at a terminal; --yes skips the prompt when narrowing; self narrows the profile's own key. --history lists the key's changes and who made them",
      },
      {
        invocation: "update <prefix|label> --embedded-wallet allow|deny [--yes]",
        description:
          "Allow or deny a key the account's embedded wallet, with the device token. Allowing needs the prefix typed back at a terminal; --yes skips the prompt when denying",
      },
      {
        invocation: "limit <prefix|label> (--tx-limit <usd> [--reset daily|weekly|monthly|never] | --clear)",
        description:
          "Set or clear the USD transaction cap on an existing key, with the device token. --reset defaults to daily",
      },
      {
        invocation: "limits <prefix> <asset>=<raw> [<asset>=<raw> ...]",
        description:
          "Set a key's per-asset caps (sol, usdc, cndl, eth, usdg; a whole number of base units per transaction) with the profile's own API key. It can only lower a cap or add one; raising or removing one is refused (LOOSEN_REQUIRES_SESSION) and is the owner's, in the web key manager. The list replaces the key's caps",
      },
      {
        invocation: "self embedded-wallet deny",
        description:
          "The profile's own key gives up the embedded wallet, with no prompt. A key can never allow itself: the owner does that with keys update",
      },
      {
        invocation: "stop <prefix|label>",
        description: "Pause one key with the device token (starting it again is done in the signed-in console)",
      },
      {
        invocation: "resume <prefix|label>",
        description:
          "Resume a stopped key in the signed-in console, because the server refuses a device token here (LOOSEN_REQUIRES_SESSION)",
      },
      {
        invocation: "rotate <prefix|label> ([--grace <duration> | --now] [--force] [--yes] | --finish)",
        description:
          "Give a key a new secret, keeping its prefix, label, access, limits, wallets and history. The old secret works through --grace (default 1h, at most 24h) or stops at once with --now; --finish ends an open window early. The profile's own key is replaced in the keychain; update CANDLE_API_KEY or CANDLE_API_KEY_FILE yourself and restart MCP. --force rotates again while a window is open",
      },
      { invocation: "revoke <prefix|label>", description: "Revoke an API key permanently" },
      {
        invocation: "signer approve <code> --key <prefix|label> [--reject]",
        description:
          "Approve (or reject) a key's signer request with the device token; type the full fingerprint the trading machine printed",
      },
      // Indented like `keys wallets set`: a second word under `keys signer`, not a subcommand of `keys`.
      {
        invocation: "  move <prefix|label> [--to-key <prefix|label>] [--dry-run] [--strict]",
        description:
          "On the machine holding a wallet's current signer: move every wallet on the key onto its active signer (legacy per-wallet ones, and wallets lent to another key and returned, too). --to-key moves a revoked key's wallets to a live key (device token). --dry-run lists each wallet as would move, already on the signer, or not on this machine (with its owner), and signs, relays and deletes nothing. --strict exits 1 when any wallet is not on this machine. Resumable",
      },
      {
        invocation: "wallets <prefix>",
        description: "Wallets an agent profile can use. TEE wallets move between keys with candle tee rebind",
      },
      // Indented, as the 0.11.0 block had them: these are second words under `keys wallets`, not
      // subcommands of `keys`. The indent is what keeps them out of every row-start scan (the
      // drift test's, and the completion generator's), which reads a row start as `/^ {2}(\S+)/`.
      {
        invocation: "  set <prefix> --wallets <id,id>",
        description:
          "Replace the profile's wallet set; from a key it can only narrow. To move TEE wallets to a key: candle tee rebind",
      },
      {
        invocation: "  scope <prefix> --scope <all|selected>",
        description: "Limit a profile to assigned wallets",
      },
    ],
    examples: [
      "candle keys list",
      "candle keys create --access withdraw --label rebalancer",
      "candle keys create --access trade-perps --label perps-bot",
      "candle keys create --scopes trade:write --label agent-one --no-store",
      "candle keys access cndl --access withdraw",
      "candle keys access self --access read --yes",
      "candle keys update agent-one --embedded-wallet deny --yes",
      "candle keys self embedded-wallet deny",
      "candle keys limits Ab3dEf9h sol=1000000000 usdc=50000000",
      "candle keys wallets ck_live_ab12",
      "candle tee rebind --label-prefix dest- --to-key Ab3dEf9h",
      "candle keys signer approve ABCD-EFGH --key tr-2",
      "candle keys signer move tr-2",
      "candle keys rotate agent-one --grace 30m",
      "candle keys rotate agent-one --now --idempotency-key rotate-2026-11",
      "candle keys rotate agent-one --finish",
      "candle keys revoke ck_live_ab12",
      "candle keys stop ck_live_ab12",
      "candle keys resume ck_live_ab12",
    ],
    env: ENV_API,
  },
  wallets: {
    group: "Custody, on this machine",
    intro: "Launch and linked wallets; import or revoke one",
    display: "wallet",
    summary: "Launch and linked wallets; import or revoke one (wallets is an alias)",
    description:
      "The account's embedded launch wallets and any wallet you linked, with a Signer column saying whether this machine holds the signing key and a Trusted column saying whether it is yours: linked while signed in, or marked with wallet trust. Keys are derived in the vault now: this command links and revokes, it never generates or prints one.",
    usage: ["candle wallet [flags]", "candle wallet <subcommand> [flags]"],
    rows: [
      {
        invocation: "import --chain <solana|evm> [options]",
        description:
          "Import a wallet you own (key via --key-file or hidden prompt). A fresh key, without solana-keygen: candle vault new-key --chain solana, candle vault export-key <label> --to <file>, import that file, then delete the file",
      },
      {
        invocation: "authorize [--no-browser] [--no-wait] [--timeout <seconds>]",
        description:
          "Give agents access to the account's embedded wallets: opens the Agents page's grant step in your browser (no key is created) and, with an API key, waits until it lands",
      },
      { invocation: "revoke <wallet-id>", description: "Revoke a linked wallet" },
      {
        invocation: "allowlist [--all]",
        description:
          "The account's withdrawal allowlist (the destinations candle transfer --to <label> resolves by). Any key reads it; approving an address is the owner's, in the agent console's Wallets tab (an API key cannot approve); an acting key can revoke one, a read-only key cannot. --all adds removed rows",
      },
      {
        invocation: "trust <label|address|id|prefix*>...",
        description: "Mark linked wallets yours, so agents can move funds into them (owner only; typed confirm)",
      },
      {
        invocation: "untrust <label|address|id|prefix*>... [--yes]",
        description: "Clear the mark; moving funds in needs the withdrawal allowlist again (owner only)",
      },
      {
        invocation: "allow-launch <label|address|id|prefix*>...",
        description:
          "Deprecated: a key's launch:write decides TEE launches. Saves the stored value after a screen of label, address and bound key (owner only; typed confirm)",
      },
      {
        invocation: "disallow-launch <label|address|id|prefix*>... [--yes]",
        description:
          "Deprecated: saves the value but cannot stop a launch, and exits 1 with the server's message; pause the key (candle keys stop) instead (owner only)",
      },
      {
        invocation:
          "close-empty [--wallet embedded|<tee address|label>] [--keep <mint>]... [--client-trade-id <id>] [--preview] [--yes]",
        description:
          "Close a wallet's empty token accounts and return their rent to it, after a preview: the embedded wallet (swap:write or transfer:write), or a TEE wallet bound to this key, signed by its key signer (swap:write). --preview prints what would close (one JSON document on stdout under --json) and closes nothing",
      },
    ],
    flags: [
      {
        invocation: "--all",
        description:
          "Include disabled (revoked) linked wallets, such as demoted TEE wallets, which are hidden by default",
      },
    ],
    examples: [
      "candle wallet",
      "candle wallet --all",
      "candle wallet authorize",
      "candle wallet import --chain solana --key-file ./signer.json",
      "candle wallet revoke wal_123",
      "candle wallet allowlist",
      "candle wallet trust 'tr-*' 'dest-*'",
      "candle wallet allow-launch launcher-1",
      "candle wallet close-empty --keep EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      "candle wallet close-empty --wallet agent-one",
    ],
    env: ENV_API,
  },
  profile: {
    group: "Access",
    summary: "Named profiles, one per account or environment",
    description:
      "A profile is a named set of credentials and an API URL: one per account, or one per environment. Every other command acts as the selected profile, and these manage the map itself.",
    usage: ["candle profile <subcommand> [flags]"],
    rows: [
      {
        invocation: "list",
        description: "Profiles on this machine, with cached accounts, and each one's Solana RPC host",
      },
      { invocation: "add <name> --api-url <url>", description: "Create a profile before authenticating it" },
      { invocation: "use <name>", description: "Make a profile the active one" },
      { invocation: "rename <old> <new>", description: "Rename a profile" },
      { invocation: "remove <name> --yes", description: "Delete a profile and its stored credentials" },
      {
        invocation: "set <name> --rpc-url <url> | --clear-rpc-url",
        description:
          "This profile's Solana RPC, used when --rpc-url and CANDLE_SOLANA_RPC_URL are not given. Stored in config.json; only its host is ever shown",
      },
    ],
    examples: [
      "candle profile list",
      "candle profile add staging --api-url https://staging.api.candle.tv",
      "candle profile use staging",
      "candle profile set work --rpc-url https://<your-rpc>",
      "candle profile remove old --yes",
    ],
  },

  vault: {
    group: "Custody, on this machine",
    summary: "Your vault: factors, keys, backup, restore, transfer, promote",
    description:
      "Self-custody on this machine. vault.enc holds one data key wrapped once per factor, one encrypted blob per private key, and a 24-word root every derived key comes from. No API, relay or server ever sees a vault key.",
    usage: ["candle vault <subcommand> [flags]"],
    rows: [
      {
        invocation: "init [--own-passphrase]",
        description: "Create the vault: one passphrase factor and an HD root",
      },
      { invocation: "status [--unlock]", description: "What the vault holds, and what opens it" },
      {
        invocation: "list [<filter>] [--all] [--balances] [--rpc-url <url>] [--evm-rpc-url <url>]",
        description:
          "One line per key: address, label, role, TEE lifecycle, derivation. Retired TEE wallets are hidden unless --all. Prompts for the passphrase. --balances reads SOL over your Solana RPC and ETH (plus USDG on Hood) for EVM keys over --evm-rpc-url, CANDLE_EVM_RPC_URL, or the built-in Hood RPC",
      },
      {
        invocation: "new-key --chain solana|evm [--label <name>] [--count <n>] [--labels-from <file>]",
        description:
          "Derive the next Solana key (m/44'/501'/n'/0') or EVM key (m/44'/60'/n'/0/0), or n of them under one unlock; the name must be free",
      },
      {
        invocation: "rename <label|address|id> <new-label> [--id <entry-id>]",
        description:
          "Rename one vault or external key, or a retired TEE wallet. New names: at most 64 characters, no edge whitespace. The address, the derivation and the key blob do not change",
      },
      {
        invocation: "  rename --pairs-from <file> [--dry-run]",
        description:
          "Rename 1–256 vault or external keys (or retired TEE wallets) under one unlock and one commit. All findings refuse the whole file; swaps are allowed. --dry-run prints the plan and writes nothing; --json returns the renamed rows",
      },
      { invocation: "phrase show", description: "Show the 24-word recovery phrase (terminal only)" },
      {
        invocation:
          "restore --phrase [--own-passphrase] [--count <n>] [--tee-count <k>] [--external-count <e>] [--evm-count <m>] [--evm-tee-count <k>] [--rpc-url <url>]",
        description:
          "Rebuild a vault from the recovery phrase; it gets a new passphrase. --evm-count derives EVM indices 0..m-1 and --evm-tee-count Hood TEE wallets 0..k-1 on m/44'/60'/n'/1'/0' (default 0, never gap-scanned; the sealed EVM record does not come back, so a sweep then needs --from-block or --token). A gap scan needs --rpc-url on this command; no default or stored endpoint is used for it",
      },
      {
        invocation: "reconcile-exposure",
        description: "Re-read this account and add exposure; clears nothing",
      },
      {
        invocation: "factor list | add <kind> [--install-helper] | remove <id>",
        description: `Manage the factors that open the vault: ${FACTOR_KINDS.join(", ")}. --install-helper (security-key) fetches and verifies this release's candle-fido2 first`,
      },
      {
        invocation: "enroll <kind> [--label <name>] [--install-helper]",
        description: `Same as factor add: ${FACTOR_KINDS.join(", ")}`,
      },
      {
        invocation: "backup --to <path>|icloud [--accept-shared-domain]",
        description:
          "Copy the vault and verify the copy in full; icloud is iCloud Drive; sealed copies carry the passphrase and security keys. A vault with Hood TEE wallets also writes its sealed EVM record beside the copy (<copy minus .enc>.evm-record.sealed), the lines that decrypt only",
      },
      {
        invocation: "verify-backup <path>",
        description:
          "Verify a copy in full (all eight steps; a ninth for a vault with Hood TEE wallets: every line of the record beside the copy decrypts under the copy's key)",
      },
      { invocation: "import-legacy --tee [--from <path>]", description: "Migrate tee-wallets.enc into the vault" },
      {
        invocation: "retire-legacy [--from <path>]",
        description: "Rename the Phase 1 store after a verified backup",
      },
      {
        invocation:
          "transfer <to> --amount <n|max> --asset SOL|<mint>|ETH|USDG|<0x token> --from <label> [--rpc-url <url>]",
        description:
          "Sign a transfer locally from a vault key or a promoted TEE wallet (Solana, or Hood: refused while a sequenced trade holds the wallet's nonce, and when that cannot be read). From an EVM key: ETH or an ERC-20, on Hood by default (--rpc-url for any EVM chain; the chain id is read from the RPC), exit 0 means depth-confirmed (1 block on Hood, 2 elsewhere), not finalized. A Solana key reads and sends over --rpc-url, else CANDLE_SOLANA_RPC_URL, else the profile's RPC, else the public endpoint. Max sends SOL minus the quoted fee (zero source reserve when emptied), or the whole token balance; EVM native max deducts the fee cap. SOL max refreshes before signing; a changed amount or fee requires a fresh confirm. One verification: the unlock names the send; after the decoded display you type confirm. No --yes",
      },
      {
        invocation:
          "promote --from|--in-place <label> [--sweep-to <label>] [--rpc-url <url>] [--to-key <prefix|label>]",
        description:
          "Fresh TEE key, or promote one vault key in place. Reads, over your RPC, whether each key is a token mint, freeze, program upgrade or stake authority (9 requests per key; public endpoints refuse the token scans). Multisig membership is not checked. An EVM key becomes a Hood TEE wallet (--from derives m/44'/60'/n'/1'/0'; --sweep-to is a cold EVM vault key; --rpc-url is the Hood RPC); the vault becomes version 4 and records the promote height as the wallet's scan start.",
      },
      {
        invocation: "promote-batch --pairs-from <file> [--rpc-url <url>] [--to-key <prefix|label>] [--token-holdings]",
        description:
          "Promote many vault keys in place: one unlock, one reviewed acknowledgement. Reads, over your RPC, whether each key is a token mint, freeze, program upgrade or stake authority (9 requests per key; public endpoints refuse the token scans). Multisig membership is not checked. A file of EVM keys promotes them to Hood TEE wallets (ETH shown, no authority read); one file is one chain.",
      },
      {
        invocation:
          "fund <tee-address|external> --amount <n> --asset SOL|USDC|ETH|USDG [--rpc-url <url>] [--from <label>]",
        description:
          "Fund a TEE or external wallet from a vault key. A Hood TEE wallet takes ETH or USDG from its pinned EVM vault key. One verification: the unlock names the send; after the decoded display you type confirm. No --yes",
      },
      {
        invocation:
          "demote <tee-address>... | --all --empty [--rpc-url <url>] [--emergency] [--sweep-to <label>] [--yes] [--token <0x...>] [--from-block <n>]",
        description:
          "Disable then sweep a TEE wallet back to its pin. A Hood wallet takes tee sweep's --token and --from-block (one wallet only). Several addresses, or --all --empty, demote one at a time under one unlock: every wallet and its sweep destination is listed, then you type confirm once (--yes skips it; it stands in for each sweep's confirm). A failure does not stop the rest; each wallet gets a result line and a summary counts done, incomplete, failed and skipped with reasons. --json writes one document: wallets[] and summary",
      },
      {
        invocation: "export-key <label> --to <new-file>",
        description: "Export one key as plaintext (interactive ceremony: unlock, then type confirm under the address)",
      },
    ],
    flags: [
      KEYSTORE_FLAG,
      {
        invocation: "--factor <id|kind>",
        description:
          "Unlock with this envelope: an id from factor list, or passphrase, security-key, touch-id, passkey; without it, a terminal lists the factors to pick by number",
      },
      {
        invocation: "--device <id>",
        description:
          "The security key to use when more than one is attached; on factor add security-key, the key to add (the vault opens with the passphrase or another key)",
      },
      {
        invocation: "--all",
        description:
          "list: include retired TEE wallets (demoted and swept), which are hidden by default. demote: every TEE wallet in the vault that is not retired, with a filter (--empty)",
      },
      {
        invocation: "--empty",
        description:
          "demote --all: only Solana TEE wallets with nothing left to sweep (0 SOL, no token accounts, no unsettled sweep); the rest are listed as skipped",
      },
      {
        invocation: "--yes",
        description: "demote with several wallets: skip the one typed confirmation for the listed set",
      },
      {
        invocation: "--balances",
        description:
          "list: SOL per matched key, read from your RPC (one request per 100 matched keys). Every matched address goes to that one endpoint together, which links them; SPL tokens are never read. EVM keys are read over the EVM endpoint: ETH, and USDG on Hood",
      },
      {
        invocation: "--evm-rpc-url <url>",
        description:
          "list --balances: the EVM endpoint for EVM keys. Else CANDLE_EVM_RPC_URL, else the built-in Hood RPC; the Solana --rpc-url is never sent an EVM address. The host is printed on stderr before the read",
      },
      {
        invocation: "--labels-from <file>",
        description:
          "new-key: one name per line, one key each, one unlock (max 256). Each key is committed on its own, so a batch that is interrupted keeps every key that landed and you re-run for the rest.",
      },
      {
        invocation: "--pairs-from <file>",
        description:
          "rename: one '<label|address|id> <new-label>' per line, or CSV columns from,to (1–256 rows; blank lines and # comments skipped). No trimming of names; use CSV for names with spaces. promote-batch: one '<label> <destination>' per line, or a CSV with label and sweep_to columns (max 256). Every row is checked against the whole set before anything is written, and each key is committed on its own, so an interrupted batch keeps what landed and re-running the same file resumes.",
      },
      {
        invocation: "--dry-run",
        description: "rename --pairs-from: unlock, check every row, print the plan, and write nothing",
      },
      {
        invocation: "--to-key <prefix|label>",
        description:
          "promote, promote-batch: bind the promoted wallets to this key instead of the calling one. The import runs under the calling key as before, then the wallets are moved to the named key by a rebind (device token; the target's secret never touches this machine). The target is checked before the unlock; a wallet whose rebind fails is named as still on the calling key, with the tee rebind command that finishes.",
      },
    ],
    examples: [
      "candle vault init",
      "candle vault new-key --chain solana --label treasury",
      "candle vault new-key --chain evm --label hood-cold",
      "candle vault transfer 0x000000000000000000000000000000000000dEaD --amount 0.5 --asset USDG --from hood-cold",
      "candle vault list cn-s",
      "candle vault rename key-7 treasury-cold",
      "candle vault rename --pairs-from ./rename-plan.csv --dry-run",
      "candle vault new-key --chain solana --labels-from ./replacement-names.txt",
      "candle vault promote-batch --pairs-from ./promote-plan.csv",
      "candle vault promote-batch --pairs-from ./promote-plan.csv --to-key tr-01",
      "candle vault demote --all --empty",
      "candle vault enroll security-key --label yubikey-a",
      "candle vault backup --to /Volumes/BACKUP/vault.enc",
      "candle vault backup --to icloud",
      "candle vault promote --in-place hood-cold-1 --sweep-to hood-cold",
      "candle vault fund 0x000000000000000000000000000000000000dEaD --amount 0.01 --asset ETH",
      "CANDLE_CONFIG_DIR=$HOME/t47 candle vault status",
    ],
    env: [
      "CANDLE_CONFIG_DIR",
      "CANDLE_SOLANA_RPC_URL",
      "CANDLE_EVM_RPC_URL",
      "CANDLE_FIDO2_HELPER",
      "CANDLE_ENCLAVE_HELPER",
      "CANDLE_KEYSTORE_PASSPHRASE",
    ],
  },
  tee: {
    group: "Custody, on this machine",
    summary: "Dedicated TEE wallet keys for agents: seal, delegate, fund, sweep",
    description:
      "A dedicated, capped Solana wallet for one agent. The key is generated and sealed on this machine; enable delegates it to this profile's API key with a sweep vault pinned, and sweep moves everything back to that vault, signed locally.",
    usage: ["candle tee <subcommand> [flags]"],
    rows: [
      {
        invocation:
          "check <address|id|label>... [--label-prefix <p>] [--chain solana|hood] [--sign] [--max <n>] [--rpc-url <url>]",
        description:
          "Check payable membership, record parity and this machine's signer without spending. Each wallet is checked on its own chain; --chain checks every wallet against one chain (CHAIN_MISMATCH otherwise). --sign builds a tiny SOL/USDC quote on a Solana wallet, checks spend, signs and simulates; never broadcasts (default cap 10). A Hood wallet skips sign: a Hood build holds the wallet. Needs swap:write",
      },
      {
        invocation: "new [--label <name>]",
        description:
          "Add a Solana key to an existing tee-wallets.enc. With no store, refuses: candle vault new-key --chain solana, then candle vault promote --from <label> --to-key <prefix>. --factor does not apply",
      },
      {
        invocation: "enable <address> --vault <address>",
        description: "Delegate a TEE wallet key; pin the sweep vault (--vault-key <label> also)",
      },
      {
        invocation: "fund <address> --amount <n> [--asset SOL|USDC]",
        description: "Print the funding instruction for your vault to sign",
      },
      {
        invocation: "status <address> [--rpc-url <url>] [--verify]",
        description:
          "Server lifecycle state and on-chain balances without unlocking; --verify opens the vault and checks the key. On Hood, ETH, USDG, the gas reserve and gas: low",
      },
      {
        invocation: "disable <address>",
        description: 'Stop the agent; verified stop or pending, never "done" on a 200',
      },
      {
        invocation: "sweep <address> [--rpc-url <url>] [--emergency] [--token <0x...>] [--from-block <n>]",
        description:
          "Sign locally and move everything to the pinned vault; closes DAMM v2 LP positions after verifying each server-built close (--emergency moves the position NFT instead, with no API). A Hood wallet (0x): USDG, WETH, the sealed EVM record, the server's list (not under --emergency), every --token, and Transfer logs from its recorded scan start or --from-block, then ETH last; it refuses while a sequenced trade holds the wallet's nonce",
      },
      {
        invocation: "rebind <wallet...> --to-key <prefix|label> [--label-prefix <p>]",
        description:
          "Move TEE wallets to another key on this account, which is how a key gets TEE wallets. Name them, or --label-prefix for every wallet whose label starts with it (owner only; funds do not move). Onto a key with a signer the owner moves with the binding; moving a wallet back to a key without one moves only the binding. See https://docs.candle.tv/developers/cli-custody#lending-wallets-between-keys",
      },
      { invocation: "rebinds [wallet]", description: "List TEE wallet rebinds for this account (owner only)" },
      {
        invocation: "rename <label|address|id> <new-label>",
        description:
          "Rename one TEE wallet: the label Candle holds and, when its key is in this vault, the vault entry (owner only). New names: at most 64 characters, no edge whitespace. Funds, the address and the key do not change. A retired (demoted) TEE wallet is no longer on Candle: rename it with vault rename",
      },
      {
        invocation: "  rename --pairs-from <file> [--dry-run]",
        description:
          "Rename 1–256 TEE wallets with one server call, all or nothing, then one vault commit. Every finding refuses the whole file. The vault is unlocked once, only when a named TEE wallet may be in it. --dry-run prints the plan and changes nothing; if the vault write fails after the server accepted, it prints address-keyed rows to re-run",
      },
      {
        invocation: "signer new --key <prefix|label> [--out <pem>] [--force] [--no-wait]",
        description:
          "On the trading machine, with that key's API key: generate the key's signer here and wait for the owner to approve it. Its wallets then trade from this machine. --out also writes a plaintext P-256 authorization key for Privy wallet RPC; it cannot sign Solana transactions (the TEE signs them). --no-wait exits 0 once pending. --json emits newline-delimited JSON: a pending event with userCode, verificationUriComplete, expiresAt and fingerprint immediately, then an active result or error if waiting. Retrying re-attaches to the same live request;  --force adds a signer while an older signer on THIS machine still owns wallets; it moves, revokes and deletes nothing",
      },
      {
        invocation: "  signer status --key <prefix|label>",
        description:
          "Read the server signer state once without generating a pair or requesting approval. With the device token (the owner's profile) it reads any key on the account, not only this machine's. --json prints one value; on the requesting machine it includes the cached code and URL while that request is live",
      },
      // Indented like `keys signer`'s move row: a second word under `tee signer`, not a second subcommand of `tee`.
      {
        invocation: "  signer remove --key <prefix|label>",
        description:
          "Remove this machine's key signer once it owns no wallets, and tell the server it is gone. Refuses while a wallet is still owned by it. The device token, or the key's own API key",
      },
    ],
    flags: [
      KEYSTORE_FLAG,
      {
        invocation: "--pairs-from <file>",
        description:
          "rename: one '<label|address|id> <new-label>' per line, or CSV columns from,to (1–256 rows; blank lines and # comments skipped). No trimming of names; use CSV for names with spaces.",
      },
      {
        invocation: "--dry-run",
        description: "rename --pairs-from: resolve and check every row, print the plan, and change nothing",
      },
    ],
    examples: [
      "candle tee check --label-prefix pool- --json",
      "candle tee check AgentOne --sign --rpc-url <url>",
      "candle tee check hood-1 --chain hood --json",
      "candle tee new --label AgentOne",
      "candle tee status AgentOneAddress",
      "candle tee sweep AgentOneAddress",
      "candle tee sweep 0x000000000000000000000000000000000000dEaD --emergency --from-block 1200000",
      "candle tee rebind tr-01 tr-02 --to-key Ab3dEf9h",
      "candle tee rebind --label-prefix dest- --to-key Ab3dEf9h",
      "candle tee rename tr-01 desk-01",
      "candle tee rename --pairs-from ./tee-names.csv --dry-run",
      "candle tee signer new --key tr-2",
      "candle tee signer remove --key tr-2",
    ],
    env: ENV_LOCAL_SIGNING,
  },
  external: {
    group: "Custody, on this machine",
    summary: "External wallets for outside tools, never delegated",
    description:
      "Keys on the vault's third branch, for tools that are not Candle: never delegated to an agent, never registered with Candle. Sweep sends everything back to a named vault key, signed locally.",
    usage: ["candle external <subcommand> [flags]"],
    rows: [
      {
        invocation: "new [--label <name>]",
        description: "Derive an external wallet for outside tools (never delegated, never registered)",
      },
      { invocation: "list", description: "The external wallets in the vault" },
      {
        invocation: "sweep <external> --to <vault> [--rpc-url <url>]",
        description:
          "Send everything an external wallet holds back to a vault key. One verification: the unlock names the send; after the display you type confirm",
      },
    ],
    flags: [KEYSTORE_FLAG],
    examples: [
      "candle external new --label defi-tool",
      "candle external list",
      "candle external sweep defi-tool --to treasury",
    ],
    env: ENV_LOCAL_SIGNING,
  },
  sign: {
    group: "Custody, on this machine",
    summary: "Sign a transaction or a message with an external wallet",
    description:
      "The generic signer: a base64 transaction any tool built, decoded and simulated over your own RPC before it is displayed and signed. External wallets only; a vault key or a TEE wallet is refused.",
    usage: ["candle sign [--file <path>] --wallet <external>... [flags]", "candle sign message --wallet <external>"],
    rows: [
      {
        invocation: "[--file <path>] --wallet <external>... [--broadcast] [--yes]",
        description: "Decode, simulate and sign a base64 transaction with an external wallet",
      },
      {
        invocation: "message --wallet <external> [--file <path>] [--yes]",
        description: "Sign an off-chain message (the exact bytes of the file or stdin)",
      },
    ],
    flags: [KEYSTORE_FLAG],
    examples: [
      "candle sign --file ./tx.b64 --wallet defi-tool",
      "candle sign message --wallet defi-tool --file ./message.txt",
    ],
    env: ENV_LOCAL_SIGNING,
  },

  secrets: {
    group: "Custody, on this machine",
    summary: "Your third-party API keys, in their own keychain namespace",
    description:
      "Your own API keys, stored in a keychain namespace separate from Candle's credentials, typed on a hidden prompt and never shown again. A plug-in receives one as CANDLE_SECRET_<NAME> only when you name it with --secret.",
    usage: ["candle secrets <subcommand> [flags]"],
    rows: [
      {
        invocation: "set <name>",
        description: "Store one of your own third-party API keys (hidden prompt, never sent to Candle)",
      },
      { invocation: "list", description: "The names of your stored secrets" },
      { invocation: "remove <name>", description: "Delete a stored secret" },
    ],
    examples: ["candle secrets set helius", "candle secrets list", "candle secrets remove helius"],
  },
  plugins: {
    group: "Setup",
    summary: "The candle-<name> executables on your PATH",
    description:
      "Git-style plug-ins: an executable candle-<name> on your PATH runs as candle <name>, with an environment built from empty. No parent CANDLE_* variable, no Candle credential and no private key ever reaches it.",
    usage: ["candle plugins"],
    rows: [],
    examples: ["candle plugins"],
  },

  mcp: {
    group: "Access",
    summary: "Run the Candle MCP server with stored credentials",
    description:
      "Runs the Candle MCP server, which is built into this binary, with this CLI's stored API key and API URL in its environment. The host needs nothing else installed.",
    usage: ["candle mcp [flags]"],
    rows: [],
    flags: [
      { invocation: "--tools <a,b,c>", description: "Pin an explicit tool allowlist" },
      { invocation: "--read-only", description: "Start with no key and only the keyless read tools" },
      { invocation: "--print-config", description: "Print the MCP client config block for this install" },
    ],
    examples: ["candle mcp", "candle mcp --print-config", "candle mcp --read-only"],
    env: ENV_API,
  },
  tui: {
    group: "Setup",
    intro: "Candle Harness: holdings, feed, agents, approvals",
    summary: "Candle Harness: holdings, the feed, your agents and approval cards, in the terminal",
    description:
      "Starts Candle Harness (candle-harness first, then candle-tui), which starts the local core for the profile when it is not running. Every live money action an agent proposes becomes an approval card you approve there with your vault factor. See https://docs.candle.tv/harness to install it.",
    usage: ["candle tui [--profile <name>]"],
    rows: [],
    examples: ["candle tui", "candle tui --profile staging"],
    env: ["CANDLE_CONFIG_DIR", "CANDLE_PROFILE"],
  },
  core: {
    group: "Setup",
    summary: "Run the local Candle core for Candle Harness (preview)",
    description:
      "The local core: one process per profile, and the only thing on this machine that holds the profile's trading credentials once trading is on in Candle Harness. Views and harnesses attach to it on a local socket; every live money action becomes an approval card you approve in the TUI with your vault factor. Preview.",
    usage: ["candle core serve [--profile <name>] [--view-token-fd <n>]", "candle core mcp [--token <harness token>]"],
    rows: [
      { invocation: "serve", description: "Start the core for the profile in play; one per profile" },
      {
        invocation: "mcp [--token <t>] [--harness <kind>]",
        description: "A stdio MCP server for any harness, attached to the running core: money writes become cards",
      },
    ],
    flags: [
      {
        invocation: "--view-token-fd <n>",
        description: "Write this start's view token to an inherited descriptor (the TUI launcher's)",
      },
    ],
    examples: ["candle core serve", "candle core serve --profile staging", "CANDLE_CORE_TOKEN=cht_... candle core mcp"],
    env: ["CANDLE_CONFIG_DIR", "CANDLE_PROFILE", "CANDLE_CORE_TOKEN"],
  },
  update: {
    group: "Setup",
    intro: "Update the CLI and its key helper to the latest release",
    summary: "Update the CLI and its security key helper to the latest signed release",
    description:
      "Replaces this binary, and the candle-fido2 security key helper beside it, with the latest signed release. Both downloads are checked the same way and nothing is renamed until both pass: the checksum must match and the Sigstore bundle must verify in process against that exact version's release workflow. A release that ships no helper for this platform updates the binary alone.",
    usage: ["candle update [flags]"],
    rows: [],
    flags: [
      { invocation: "--check", description: "Report what is available and install nothing" },
      { invocation: "--to <tag>", description: "Pin a release (an older one installs, with a warning)" },
    ],
    examples: ["candle update", "candle update --check", "candle update --to cli-v0.11.0"],
    env: ["CANDLE_NO_UPDATE_NOTIFIER"],
  },
  updates: {
    group: "Setup",
    intro: "Read recent verified Candle product updates",
    summary: "Show recent Candle product updates from candle.tv/updates.json",
    description:
      "Fetches published product updates from https://candle.tv/updates.json with no credentials required. Filter by the surface an update changed with --surface and cap results with --limit, or pass --json for structured output.",
    usage: ["candle updates [--limit <n>] [--surface <name>] [--json]"],
    rows: [],
    flags: [
      { invocation: "--limit <n>", description: "Maximum number of updates to show (1 to 50; default 10)" },
      {
        invocation: "--surface <name>",
        description: "Show only updates that changed this surface: all, web, cli, or sdk-api-mcp",
      },
    ],
    examples: ["candle updates", "candle updates --surface cli --limit 5", "candle updates --json"],
    env: ["CANDLE_UPDATES_URL"],
  },
  verify: {
    group: "Setup",
    summary: "Verify a release asset's Sigstore bundle",
    description:
      "Verifies a release asset against the trusted root compiled into this binary. No network, no credentials, and nothing else installed: the bundle carries the certificate and the transparency-log entry.",
    usage: ["candle verify <file> --bundle <path> [--identity <uri>] [--issuer <url>]"],
    rows: [],
    flags: [
      { invocation: "--bundle <path>", description: "The .sigstore.json bundle beside the asset" },
      {
        invocation: "--identity <uri>",
        description:
          "The signing identity to require; defaults to the release identity for the version in a latest.json beside the bundle",
      },
      { invocation: "--issuer <url>", description: "The certificate issuer to require; defaults to GitHub Actions'" },
    ],
    examples: ["candle verify ./candle-darwin-arm64 --bundle ./candle-darwin-arm64.sigstore.json"],
  },
  completion: {
    group: "Setup",
    summary: "Shell completions for zsh, bash or fish",
    description:
      "Prints a completion script for one shell to stdout. The script is generated from this help, so it offers exactly the commands, subcommands and flags the help documents, and nothing that does not route.",
    usage: ["candle completion <zsh|bash|fish>"],
    rows: [
      {
        invocation: "zsh",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: zsh's own $fpath expansion, printed verbatim for the operator to paste
        description: 'candle completion zsh > "${fpath[1]}/_candle"',
      },
      { invocation: "bash", description: "candle completion bash > ~/.local/share/bash-completion/completions/candle" },
      { invocation: "fish", description: "candle completion fish > ~/.config/fish/completions/candle.fish" },
    ],
    examples: ["candle completion zsh", "candle completion bash", "candle completion fish"],
  },
  help: {
    group: "Setup",
    summary: "This screen, or a command's own: candle help vault",
    description:
      "The top-level screen, or one command's own: its subcommands, flags and examples. --more includes the full rules and row descriptions. Shared environment variables are listed once at the top level. Reads no config and makes no request, so it answers on a machine with no profile selected.",
    usage: ["candle help", "candle help <command> [--more]"],
    flags: [
      { invocation: "--more", description: "Include the full rules and row descriptions, without opening a browser" },
    ],
    rows: [],
    examples: ["candle help", "candle help vault", "candle help perps --more", "candle help completion"],
  },
}

/** The canonical word for a displayed spelling, so `renderTopic("wallet")` finds the `wallets`
 * topic without importing `ALIASES` from `index.ts` (which imports this file). T1 pins the two
 * against each other, so a display name and an alias cannot come to disagree. */
function topicFor(word: string): Topic | undefined {
  if (Object.hasOwn(HELP, word)) return HELP[word]
  return Object.values(HELP).find((topic) => topic.display === word)
}

/** How a topic is spelled on screen: the friendlier display word when it has one. */
function displayName(canonical: string): string {
  return HELP[canonical]?.display ?? canonical
}

/**
 * The subcommand words a topic documents: the plain-word first token of every row that STARTS a
 * row. An indented invocation (`keys wallets set`, a second word under a subcommand) is not a row
 * start and is skipped -- the same rule every row-start scan applies, so the drift test, the
 * completion generator and the renderer all agree on what a row is.
 */
export function documentedSubcommands(topic: Topic): string[] {
  const words: string[] = []
  for (const row of topic.rows) {
    if (row.invocation.startsWith(" ")) continue
    const first = row.invocation.split(" ")[0]
    if (first !== undefined && /^[a-z][a-z-]*$/.test(first)) words.push(first)
  }
  return words
}

/** Every flag a topic documents, from its rows and its shared-flag block: the long forms, plus
 * `-k` where a row spells it out. Read from the same rows the help prints, so a completion offers
 * exactly what the help documents and nothing else (D7). */
export function documentedFlags(topic: Topic): string[] {
  const flags = new Set<string>()
  for (const row of [...topic.rows, ...(topic.flags ?? [])]) {
    for (const match of row.invocation.matchAll(/--[a-z][a-z-]*/g)) flags.add(match[0])
    if (/(^|[\s,])-k([\s,]|$)/.test(row.invocation)) flags.add("-k")
  }
  return [...flags].sort()
}

const WIDTH = 100

/** Continuations use four or more spaces, never the two-space row-start marker. */
function indented(text: string, width: number, first = "  ", continuation = "    "): string[] {
  const leading = text.match(/^ +/)?.[0] ?? ""
  const lines = wrapText(
    text.trimStart(),
    Math.max(1, width - Math.max(first.length + leading.length, continuation.length)),
  )
  return lines.map((line, index) => `${index === 0 ? first + leading : continuation}${line}`)
}

/** Keep the action on the short screen; all qualifications remain in --more. */
function rowSummary(description: string): string {
  let depth = 0
  for (let i = 0; i < description.length; i++) {
    const char = description[i]
    if (char === "(" || char === "[") depth++
    else if (char === ")" || char === "]") depth = Math.max(0, depth - 1)
    else if (depth === 0 && char === ";" && description[i + 1] === " ") return description.slice(0, i)
    else if (depth === 0 && char === "." && /^ [A-Z-]/.test(description.slice(i + 1)))
      return description.slice(0, i + 1)
  }
  return description
}

function renderRows(rows: Row[], maxColumn: number, width = WIDTH, more = true): string[] {
  if (rows.length === 0) return []
  const longest = Math.max(...rows.map((row) => row.invocation.length))
  const column = Math.min(2 + longest + 2, maxColumn, Math.max(4, Math.floor(width / 3)))
  const pad = " ".repeat(column)
  const out: string[] = []
  for (const row of rows) {
    const description = more ? [row.description, row.more].filter(Boolean).join(" ") : rowSummary(row.description)
    if (2 + row.invocation.length + 2 <= column) {
      const [first = "", ...rest] = wrapText(description, width - column)
      out.push(`  ${row.invocation.padEnd(column - 2)}${first}`, ...rest.map((line) => `${pad}${line}`))
    } else {
      out.push(...indented(row.invocation, width), ...indented(description, width, "    "))
    }
  }
  return out
}

/** The environment block, rendered from names looked up in `ENVIRONMENT` so a description is
 * written once (D2). An unknown name is skipped rather than printed empty; T8 is what stops one
 * from being introduced. */
function renderEnv(names: readonly string[], width = WIDTH): string[] {
  const vars = names
    .map((name) => ENVIRONMENT.find((entry) => entry.name === name))
    .filter((entry): entry is EnvVar => entry !== undefined)
  return renderRows(
    vars.map((entry) => ({ invocation: entry.name, description: entry.description })),
    32,
    width,
  )
}

/**
 * The top level: `candle`, `candle --help`, `candle -h`, `candle help`. Command WORDS only, in six
 * groups, then the global flags, the environment and the plug-in line. Subcommand rows and flags
 * live on the topic screens (`candle help <command>`).
 */
export function renderTopLevel(style?: TerminalStyle): string {
  return renderPresentedTopLevel(style)
}

/**
 * One command word's screen. Takes the canonical word or its displayed spelling, so
 * `candle wallet --help` and `candle help wallet` land on the same screen as `wallets`.
 * `undefined` for a word that is not a command, which is what lets the caller fall back to the top
 * level and print `Unknown command: <word>` first.
 */
export function renderTopic(word: string, style?: TerminalStyle, more = false): string | undefined {
  const topic = topicFor(word)
  if (!topic) return undefined
  const canonical = Object.keys(HELP).find((key) => HELP[key] === topic) ?? word
  const display = displayName(canonical)
  const width = Math.min(style?.width ?? WIDTH, WIDTH)
  const out = [
    ...wrapText(`candle ${display}: ${topic.intro ?? topic.summary}.`, width),
    ...wrapText(`More: candle help ${display} --more`, width),
  ]
  out.push(
    "",
    ...topic.usage.flatMap((usage, index) => indented(usage, width, index === 0 ? "Usage: " : "       ", "       ")),
  )
  if (topic.rows.length > 0) out.push("", ...renderRows(topic.rows, 58, width, more))
  if (topic.flags && topic.flags.length > 0) {
    out.push(
      "",
      ...wrapText(`Flags every ${display} subcommand takes`, width),
      ...renderRows(topic.flags, 28, width, more),
    )
  }
  out.push("", "Examples", ...topic.examples.flatMap((example) => indented(example, width)))
  if (more) out.push("", "Rules", ...wrapText(topic.description, width))
  out.push("", ...wrapText("Environment variables: candle --help", width))
  return `${out.join("\n")}\n`
}

/** One command column at every width, including plain output and routing diagnostics. */
function renderPresentedTopLevel(style?: TerminalStyle): string {
  const width = Math.min(style?.width ?? WIDTH, WIDTH)
  const heading = (text: string) => (style ? accent(text, style) : text)
  const out = [
    ...(style ? brandHeader(style) : []),
    ...(!style?.styled ? [...wrapText("Candle CLI: Your wallets and agent tools, one command away.", width), ""] : []),
    ...LAUNCH_DEFINITION.surfacesIntro.flatMap((line) => wrapText(line, width)),
    "",
    ...indented("candle <command> [<subcommand>] [flags]", width, "Usage: ", "       "),
    ...indented("candle help <command> [--more]", width, "       ", "       "),
  ]
  for (const name of GROUPS) {
    out.push(
      "",
      heading(name),
      ...renderRows(
        Object.entries(HELP)
          .filter(([, topic]) => topic.group === name)
          .map(([word, topic]) => ({ invocation: displayName(word), description: topic.summary })),
        18,
        width,
      ),
    )
  }
  out.push("", heading("Global flags"), ...renderRows(GLOBAL_FLAGS, 28, width))
  out.push(
    "",
    heading("Environment"),
    ...renderEnv(
      ENVIRONMENT.map((entry) => entry.name),
      width,
    ),
  )
  out.push("", heading("Plug-ins"), ...renderRows([PLUGIN_LINE], 26, width))
  return `${out.join("\n")}\n`
}
