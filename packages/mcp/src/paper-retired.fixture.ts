/**
 * Seeded JSON for the paper rule's property tests (the API guard, the hosted MCP and this server):
 * `paper` in every type, spelling and place, duplicated keys included, with the expected answer
 * worked out on a tree rather than by the tokenizer under test.
 */
import { paperIsOff } from "./paper-retired"

type Node = { obj: [string, Node][] } | { arr: Node[] } | { lit: string }

export interface PaperCase {
  text: string
  /** The answer for a route whose whole body is the request (nested fields count). */
  deep: boolean
  /** The answer for any other route (the top level and the items of a top-level batch). */
  shallow: boolean
  /** True when parsing the text keeps a different answer at the top level than the text holds. */
  duplicate: boolean
}

/** mulberry32: small, fast and the same on every runtime. */
export function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const PAPER_KEYS = [`"paper"`, `"Paper"`, `"PAPER"`, `" paper "`, String.raw`"p\u0061per"`, String.raw`"\u0070aper"`]
const OTHER_KEYS = [
  `"papers"`,
  `"paperDiscoveryOk"`,
  `"paper_mode"`,
  `"mint"`,
  `"side"`,
  `"note"`,
  String.raw`"pa\"per"`,
  `"discovery"`,
  `"legs"`,
]
const FREE_FORM_KEYS = [`"socials"`, `"metadata"`, `"attributes"`, `"links"`]
export const PAPER_ON = [
  "true",
  `"true"`,
  `"TRUE"`,
  "1",
  `"1"`,
  "2",
  "-1",
  "0.5",
  `"yes"`,
  `"False"`,
  `""`,
  "null",
  "{}",
  "[]",
  `{"on":false}`,
  `["x"]`,
]
export const PAPER_OFF = ["false", `"false"`, "0", `"0"`, "-0", "0.0", "0e0"]
const PLAIN = [
  `"buy"`,
  "42",
  "false",
  "null",
  `"paper"`,
  String.raw`"{\"paper\":true}"`,
  `"paper: true"`,
  `"discovery=paper"`,
]
const FREE_FORM = new Set(FREE_FORM_KEYS.map((key) => JSON.parse(key) as string))
const isPaperKey = (key: string) => (JSON.parse(key) as string).trim().toLowerCase() === "paper"

function gen(rand: () => number, depth: number): Node {
  const pick = <T>(list: readonly T[]) => list[Math.floor(rand() * list.length)] as T
  if (rand() < 0.75) {
    const entries: [string, Node][] = []
    const count = Math.floor(rand() * 5)
    for (let i = 0; i < count; i++) {
      const roll = rand()
      const key = roll < 0.3 ? pick(PAPER_KEYS) : roll < 0.45 ? pick(FREE_FORM_KEYS) : pick(OTHER_KEYS)
      if (isPaperKey(key)) entries.push([key, { lit: rand() < 0.55 ? pick(PAPER_ON) : pick(PAPER_OFF) }])
      else entries.push([key, depth < 3 && rand() < 0.45 ? gen(rand, depth + 1) : { lit: pick(PLAIN) }])
    }
    if (depth === 0 && rand() < 0.3) {
      const pair: [string, Node][] = [
        [`"paper"`, { lit: pick(PAPER_ON) }],
        [`"paper"`, { lit: pick(PAPER_OFF) }],
      ]
      if (rand() < 0.5) pair.reverse()
      entries.splice(Math.floor(rand() * (entries.length + 1)), 0, ...pair)
    }
    return { obj: entries }
  }
  const items: Node[] = []
  const count = Math.floor(rand() * 4)
  for (let i = 0; i < count; i++) items.push(depth < 3 && rand() < 0.7 ? gen(rand, depth + 1) : { lit: pick(PLAIN) })
  return { arr: items }
}

function asks(node: Node, counts: boolean, deep: boolean, top: boolean): boolean {
  if ("lit" in node) return false
  if ("arr" in node) return node.arr.some((item) => asks(item, top || (deep && counts), deep, false))
  return node.obj.some(([key, value]) => {
    if (counts && isPaperKey(key)) {
      if (!("lit" in value) || /^[[{]/.test(value.lit) || !paperIsOff(JSON.parse(value.lit))) return true
    }
    return asks(value, deep && counts && !FREE_FORM.has(JSON.parse(key) as string), deep, false)
  })
}

function write(node: Node, rand: () => number, lineSafe: boolean): string {
  const gaps = lineSafe ? ["", " ", "\t", "  "] : ["", " ", "\n", "\t", "\r\n", "  "]
  const gap = () => (rand() < 0.6 ? "" : (gaps[Math.floor(rand() * gaps.length)] as string))
  if ("lit" in node) return node.lit
  if ("arr" in node)
    return `[${gap()}${node.arr.map((item) => write(item, rand, lineSafe)).join(`${gap()},${gap()}`)}${gap()}]`
  const entries = node.obj.map(([key, value]) => `${key}${gap()}:${gap()}${write(value, rand, lineSafe)}`)
  return `{${gap()}${entries.join(`${gap()},${gap()}`)}${gap()}}`
}

/** `count` cases from `seed`. `lineSafe` keeps every case on one line, for a stdio transport. */
export function paperCases(seed: number, count: number, lineSafe = false): PaperCase[] {
  const rand = seeded(seed)
  const cases: PaperCase[] = []
  for (let i = 0; i < count; i++) {
    const node = gen(rand, 0)
    const text = write(node, rand, lineSafe)
    const parsed = JSON.parse(text) as unknown
    const top =
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? Object.entries(parsed).some(([key, value]) => key.trim().toLowerCase() === "paper" && !paperIsOff(value))
        : false
    const shallow = asks(node, true, false, true)
    cases.push({
      text,
      deep: asks(node, true, true, true),
      shallow,
      duplicate: shallow !== top && !Array.isArray(parsed),
    })
  }
  return cases
}
