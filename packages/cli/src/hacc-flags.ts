/**
 * What every numeric hacc flag accepts, one entry per command and flag. The commands validate with
 * these entries and help.ts prints them, so the help cannot say one range while the command
 * enforces another. help.drift.test.ts runs every entry's boundaries through the real command and
 * fails on a numeric flag a command accepts with no entry here.
 *
 * A key is the invocation that reaches the flag: command word, subcommand, any mode flag the range
 * depends on, then the flag.
 */

import {
  HACC_ALPHA_EXPORT_LIMIT_MAX,
  HACC_CLUSTER_MIN_SIZE_MAX,
  HACC_DATASET_MAX_DAYS,
  HACC_DATASET_MAX_HOURS,
  HACC_EXPORT_MAX_DAYS,
  HACC_FIRST_BUYERS_LIMIT_MAX,
  HACC_FLOW_LIMIT_MAX,
  HACC_GROUPS_LIMIT_MAX,
  HACC_HOOD_HOURS_MAX,
  HACC_HOOD_VENUE_HOURS_MAX,
  HACC_INTEL_LIMIT_MAX,
  HACC_INTEL_SHORT_LIMIT_MAX,
  HACC_LAUNCH_MARK_OFFSETS,
  HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX,
  HACC_LEADERBOARD_WINDOWS,
  HACC_LEDGER_EXPORT_LIMIT_MAX,
  HACC_LEDGER_EXPORT_MAX_X_MAX,
  HACC_META_CLUSTER_SIZE_MAX,
  HACC_META_CLUSTER_SIZE_MIN,
  HACC_REGIME_HISTORY_LIMIT_MAX,
  HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX,
  HACC_RUNNER_HOURS_WEEKS_MAX,
  HACC_RUNNER_TOP_LIMIT_MAX,
  HACC_SCORECARD_LIMIT_MAX,
  HACC_SIGNALS_LIMIT_MAX,
} from "../../sdk/src/hacc"
import { RECORDS_LIMIT_MAX } from "../../sdk/src/signal-records"

export type HaccFlagRule =
  | { kind: "int"; min: number; max: number }
  | { kind: "real"; min: number; max: number; above?: true }
  | { kind: "choice"; values: readonly number[] }

const int = (min: number, max: number): HaccFlagRule => ({ kind: "int", min, max })
const real = (min: number, max: number): HaccFlagRule => ({ kind: "real", min, max })
const above = (min: number, max: number): HaccFlagRule => ({ kind: "real", min, max, above: true })
const choice = (values: readonly number[]): HaccFlagRule => ({ kind: "choice", values })

const ANY = Number.MAX_SAFE_INTEGER
/** Fee and slippage per side, in basis points, on a replay or a slice backtest. */
export const HACC_COST_BPS_MAX = 1_000
/** Asset ids one lab replay may name. */
export const HACC_REPLAY_ASSET_IDS_MAX = 50

export const HACC_FLAGS = {
  "lab replay --fee-bps": int(0, HACC_COST_BPS_MAX),
  "lab replay --slippage-bps": int(0, HACC_COST_BPS_MAX),
  "lab runners --hours": int(1, 48),
  "lab runners --min-wallets": int(1, 50),
  "lab edges --days": int(1, 30),
  "lab edges --min-n": int(1, 1_000),
  "lab export --ledger --days": int(1, HACC_EXPORT_MAX_DAYS),
  "lab export --alpha --days": int(1, HACC_EXPORT_MAX_DAYS),
  "lab export --ledger --min-score": real(0, 1),
  "lab export --alpha --min-score": real(0, 1),
  "lab export --ledger --limit": int(1, HACC_LEDGER_EXPORT_LIMIT_MAX),
  "lab export --ledger --slice": int(1, ANY),
  "lab export --ledger --min-max-x": above(0, HACC_LEDGER_EXPORT_MAX_X_MAX),
  "lab export --alpha --limit": int(1, HACC_ALPHA_EXPORT_LIMIT_MAX),
  "lab export --launch-marks --limit": int(1, HACC_LAUNCH_MARKS_EXPORT_LIMIT_MAX),
  "signals scorecard --limit": int(1, HACC_SCORECARD_LIMIT_MAX),
  "signals scorecard --offset": int(0, ANY),
  "signals scorecard --rule": int(1, ANY),
  "signals records --limit": int(1, RECORDS_LIMIT_MAX),
  "signals records --before": int(1, ANY),
  "signals list --min-score": real(0, 1),
  "signals list --limit": int(1, HACC_SIGNALS_LIMIT_MAX),
  "signals list --offset": int(0, ANY),
  "signals list --min-mcap": above(0, 1e12),
  "signals list --max-mcap": above(0, 1e12),
  "signals list --min-age": real(0, ANY),
  "signals list --max-age": real(0, ANY),
  "signals list --slice": int(1, ANY),
  "signals risk --limit": int(1, HACC_SIGNALS_LIMIT_MAX),
  "signals scores --min-score": real(0, 1),
  "signals scores --signal-id": int(1, ANY),
  "signals scores --limit": int(1, HACC_SIGNALS_LIMIT_MAX),
  "signals trade-calls --limit": int(1, HACC_SIGNALS_LIMIT_MAX),
  "signals stream --min-score": real(0, 1),
  "signals stream --max-events": int(1, ANY),
  "signals stream --max-reconnects": int(0, 1_000),
  "signals stream --min-mcap": above(0, 1e12),
  "signals stream --max-mcap": above(0, 1e12),
  "signals stream --min-age": real(0, ANY),
  "signals stream --max-age": real(0, ANY),
  "runners top --limit": int(1, HACC_RUNNER_TOP_LIMIT_MAX),
  "runners hours --weeks": int(1, HACC_RUNNER_HOURS_WEEKS_MAX),
  "runners hours --limit": int(1, HACC_RUNNER_HOUR_TOKENS_LIMIT_MAX),
  "runners hours --offset": int(0, ANY),
  "intel wallet-clusters --min-size": int(1, ANY),
  "intel wallet-clusters --limit": int(1, HACC_INTEL_LIMIT_MAX),
  "intel wallet-clusters --offset": int(0, ANY),
  "slices backtest --take-profit-pct": above(0, 1_000_000),
  "slices backtest --stop-loss-pct": above(0, 100),
  "slices backtest --max-hold-hours": above(0, 24 * 365),
  "slices backtest --fee-bps": int(0, HACC_COST_BPS_MAX),
  "slices backtest --slippage-bps": int(0, HACC_COST_BPS_MAX),
  "slices backtest --max-concurrent": int(1, ANY),
  "slices backtest --usd-per-trade": above(0, 1e12),
  "slices stream --min-score": real(0, 1),
  "slices stream --max-events": int(1, ANY),
  "groups list --limit": int(1, HACC_GROUPS_LIMIT_MAX),
  "groups list --offset": int(0, ANY),
  "preflight --usd": above(0, 1e12),
  "intel dev-trades --limit": int(1, HACC_INTEL_LIMIT_MAX),
  "intel clusters --min-size": int(1, HACC_CLUSTER_MIN_SIZE_MAX),
  "intel clusters --limit": int(1, HACC_INTEL_LIMIT_MAX),
  "intel leaderboard --days": choice(HACC_LEADERBOARD_WINDOWS),
  "intel leaderboard --limit": int(1, HACC_INTEL_LIMIT_MAX),
  "intel regime --history --limit": int(1, HACC_REGIME_HISTORY_LIMIT_MAX),
  "intel meta-clusters --min-size": int(HACC_META_CLUSTER_SIZE_MIN, HACC_META_CLUSTER_SIZE_MAX),
  "intel meta-clusters --limit": int(1, HACC_INTEL_SHORT_LIMIT_MAX),
  "intel hood-equities --hours": int(1, HACC_HOOD_HOURS_MAX),
  "intel hood-equities --limit": int(1, HACC_INTEL_SHORT_LIMIT_MAX),
  "intel hood-flows --hours": int(1, HACC_HOOD_HOURS_MAX),
  "intel hood-flows --limit": int(1, HACC_INTEL_LIMIT_MAX),
  "intel hood-venues --hours": int(1, HACC_HOOD_VENUE_HOURS_MAX),
  "intel hood-venues --limit": int(1, HACC_INTEL_LIMIT_MAX),
  "intel hood-payer-bursts --days": int(1, HACC_EXPORT_MAX_DAYS),
  "intel hood-payer-bursts --limit": int(1, HACC_INTEL_LIMIT_MAX),
  "intel launch-marks --offset-s": choice(HACC_LAUNCH_MARK_OFFSETS),
  "intel launch-marks --limit": int(1, HACC_INTEL_LIMIT_MAX),
  "pit first-buyers --limit": int(1, HACC_FIRST_BUYERS_LIMIT_MAX),
  "data pull --days": int(1, HACC_DATASET_MAX_DAYS),
  "data pull --hours": int(1, HACC_DATASET_MAX_HOURS),
  "flow top --limit": int(1, HACC_FLOW_LIMIT_MAX),
} as const satisfies Record<string, HaccFlagRule>

export type HaccFlagKey = keyof typeof HACC_FLAGS

/**
 * The flag's value under its rule: `undefined` when the flag was not given, `null` when it was
 * given and the rule refuses it. An integer is digits only; a real is any finite number.
 */
export function haccFlag(key: HaccFlagKey, value: string | undefined): number | undefined | null {
  if (value === undefined) return undefined
  const rule: HaccFlagRule = HACC_FLAGS[key]
  if (rule.kind === "real") {
    const n = value.trim() === "" ? Number.NaN : Number(value)
    if (!Number.isFinite(n) || n > rule.max) return null
    return (rule.above ? n > rule.min : n >= rule.min) ? n : null
  }
  if (!/^\d+$/.test(value)) return null
  const n = Number(value)
  if (!Number.isSafeInteger(n)) return null
  if (rule.kind === "choice") return rule.values.includes(n) ? n : null
  return n >= rule.min && n <= rule.max ? n : null
}

const number = (n: number) => n.toLocaleString("en-US")

/** The rule as help prints it. */
export function haccRuleText(rule: HaccFlagRule): string {
  if (rule.kind === "choice") return rule.values.join("|")
  if (rule.kind === "real" && rule.above) return `above ${number(rule.min)}, up to ${number(rule.max)}`
  if (rule.max === ANY) return `${number(rule.min)} or more`
  return `${number(rule.min)} to ${number(rule.max)}`
}

/**
 * One help line's range text for `flag` under command `word`: the range, or, when its subcommands
 * differ, each distinct range followed by the subcommands it applies to.
 */
export function haccFlagRanges(word: string, flag: string): string {
  const groups = new Map<string, string[]>()
  for (const [key, rule] of Object.entries(HACC_FLAGS) as Array<[string, HaccFlagRule]>) {
    const parts = key.split(" ")
    if (parts[0] !== word || parts[parts.length - 1] !== flag) continue
    const text = haccRuleText(rule)
    groups.set(text, [...(groups.get(text) ?? []), parts.slice(1, -1).join(" ")])
  }
  if (groups.size === 0) throw new Error(`No hacc flag range for ${word} ${flag}`)
  if (groups.size === 1) return [...groups.keys()][0] as string
  return [...groups.entries()].map(([text, subs]) => `${text} for ${subs.join(", ")}`).join("; ")
}
