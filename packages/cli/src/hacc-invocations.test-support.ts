/**
 * The arguments that take each hacc invocation to its first request, shared by the hacc drift and
 * DST suites. Every routed hacc subcommand has at least one; a mode flag that another mode refuses
 * (`data pull --hours`) is its own.
 */

export const MINT = "So11111111111111111111111111111111111111112"

export const BASE: Record<string, string[]> = {
  "data list": [],
  "data pull": ["--dataset", "ledger", "--chain", "solana", "--days", "1", "--out", "hacc-data"],
  "data pull --hours": ["--dataset", "flow_pools", "--chain", "solana", "--hours", "1", "--out", "hacc-data"],
}
