/**
 * Reads a body against a JSON schema copied from Candle Data's OpenAPI, for the reference drift tests:
 * what the body breaks, and which nullable paths it shows null or set.
 */

export interface Schema {
  type?: string
  enum?: string[]
  anyOf?: Schema[]
  properties?: Record<string, Schema>
  required?: string[]
  items?: Schema
  format?: string
  minimum?: number
}

export function check(schema: Schema, value: unknown, path: string, problems: string[], seen: Set<string>): void {
  if (schema.anyOf) {
    const rest = schema.anyOf.filter((s) => s.type !== "null")
    const nullable = rest.length < schema.anyOf.length
    if (nullable) seen.add(`${path} ${value === null ? "null" : "set"}`)
    if (nullable && value === null) return
    const [only] = rest
    if (rest.length !== 1 || !only) problems.push(`${path}: an anyOf this test cannot read`)
    else check(only, value, path, problems, seen)
    return
  }
  if (schema.enum && !schema.enum.includes(value as string)) problems.push(`${path}: ${value} is not in the enum`)
  if (schema.type === "object") {
    const keys = Object.keys(value as object)
    const known = Object.keys(schema.properties ?? {})
    for (const key of schema.required ?? []) if (!keys.includes(key)) problems.push(`${path}.${key}: missing`)
    for (const key of keys) if (!known.includes(key)) problems.push(`${path}.${key}: not in the schema`)
    for (const key of keys)
      if (known.includes(key))
        check(
          (schema.properties as Record<string, Schema>)[key] as Schema,
          (value as Record<string, unknown>)[key],
          `${path}.${key}`,
          problems,
          seen,
        )
    return
  }
  if (schema.type === "array") {
    if (!Array.isArray(value)) problems.push(`${path}: not an array`)
    else for (const item of value) check(schema.items as Schema, item, `${path}[]`, problems, seen)
    return
  }
  const type = schema.type === "integer" ? "number" : schema.type
  if (typeof value !== type) problems.push(`${path}: ${typeof value}, not ${schema.type}`)
  if (schema.type === "integer" && !Number.isInteger(value)) problems.push(`${path}: not an integer`)
  if (schema.minimum !== undefined && (value as number) < schema.minimum) problems.push(`${path}: under its minimum`)
  if (schema.format && Number.isNaN(Date.parse(value as string))) problems.push(`${path}: not a ${schema.format}`)
}

export function nullablePaths(schema: Schema, path: string): string[] {
  if (schema.anyOf) {
    const inner = schema.anyOf.filter((s) => s.type !== "null").flatMap((s) => nullablePaths(s, path))
    return schema.anyOf.some((s) => s.type === "null") ? [path, ...inner] : inner
  }
  if (schema.items) return nullablePaths(schema.items, `${path}[]`)
  return Object.entries(schema.properties ?? {}).flatMap(([key, s]) => nullablePaths(s, `${path}.${key}`))
}

/** The bodies' problems against `schema`, and the nullable paths none of them shows null or none shows set. */
export function unmet(
  schema: Schema,
  bodies: readonly unknown[],
  path: string,
): { problems: string[]; unseen: string[] } {
  const problems: string[] = []
  const seen = new Set<string>()
  for (const body of bodies) check(schema, body, path, problems, seen)
  const unseen = nullablePaths(schema, path)
    .flatMap((p) => [`${p} null`, `${p} set`])
    .filter((p) => !seen.has(p))
  return { problems, unseen }
}
