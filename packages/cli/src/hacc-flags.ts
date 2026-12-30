/**
 * What every numeric hacc flag accepts, one entry per command and flag. The commands validate with
 * these entries and help.ts prints them, so the help cannot say one range while the command
 * enforces another. help.drift.test.ts runs every entry's boundaries through the real command and
 * fails on a numeric flag a command accepts with no entry here.
 *
 * A key is the invocation that reaches the flag: command word, subcommand, any mode flag the range
 * depends on, then the flag.
 */

import { HACC_DATASET_MAX_DAYS, HACC_DATASET_MAX_HOURS } from "../../sdk/src/hacc"

export type HaccFlagRule =
  | { kind: "int"; min: number; max: number }
  | { kind: "real"; min: number; max: number; above?: true }
  | { kind: "choice"; values: readonly number[] }

const int = (min: number, max: number): HaccFlagRule => ({ kind: "int", min, max })
const ANY = Number.MAX_SAFE_INTEGER

export const HACC_FLAGS = {
  "data pull --days": int(1, HACC_DATASET_MAX_DAYS),
  "data pull --hours": int(1, HACC_DATASET_MAX_HOURS),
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
