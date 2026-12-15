/** What `candle data pull` shares between day files and hour files. */
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { HaccApiError, type HaccChain, type HaccDatasetEntry } from "../../../sdk/src/hacc"
import type { CommandContext } from "../deps"
import { terminalText, writeLocalFailure } from "../render"

export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export const count = (n: number) => n.toLocaleString("en-US")

/** The file's sha256, or null when it is not there. */
export async function fileSha256(path: string): Promise<string | null> {
  const hash = createHash("sha256")
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
    throw err
  }
  return hash.digest("hex")
}

export interface FileFailure {
  code: string
  message: string
  status?: number
  body?: unknown
}

export function failureOf(err: unknown): FileFailure {
  if (err instanceof HaccApiError)
    return {
      code: err.code,
      message: err.message,
      ...(err.status ? { status: err.status } : {}),
      ...(err.body !== undefined ? { body: err.body } : {}),
    }
  return { code: "HACC_ERROR", message: err instanceof Error ? err.message : String(err) }
}

/** hacc refused the account itself (a key or plan problem), so no other file can succeed either. */
export const refusesAccount = (err: unknown) =>
  err instanceof HaccApiError && (err.status === 401 || (err.status === 403 && err.code !== "dataset_window"))

type VersionedFile = { chain: HaccChain; schema_version: string; published_at: string }

/** One file per day or hour: the dataset's current version where it has one, else the latest published. */
export function filesFor<F extends VersionedFile>(
  entry: { schema_version: string; files: readonly F[] },
  chain: HaccChain,
  at: (file: F) => string,
  from: string,
  to: string,
): F[] {
  const byTime = new Map<string, F>()
  for (const f of entry.files) {
    if (f.chain !== chain || at(f) < from || at(f) > to) continue
    const held = byTime.get(at(f))
    const better =
      !held ||
      (f.schema_version === entry.schema_version && held.schema_version !== entry.schema_version) ||
      (held.schema_version !== entry.schema_version && f.published_at > held.published_at)
    if (better) byTime.set(at(f), f)
  }
  return [...byTime.values()].sort((a, b) => at(a).localeCompare(at(b)))
}

/** The dataset's columns beside its files, one `schema.json` per version the folder holds. */
export async function writeSchemas(
  root: string,
  entry: Omit<HaccDatasetEntry, "files"> & { files: unknown },
  note: string,
  versions: Iterable<string>,
): Promise<void> {
  for (const version of new Set(versions)) {
    const { files: _files, ...schema } = entry
    const target = join(root, entry.dataset, version, "schema.json")
    const text = `${JSON.stringify({ ...schema, schema_version: version, note }, null, 2)}\n`
    if ((await readFile(target, "utf8").catch(() => null)) === text) continue
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, text)
  }
}

/** The dataset's entry when hacc publishes it on `chain`; otherwise says what it publishes and answers null. */
export function publishedEntry<E extends { dataset: string; chains: HaccChain[] }>(
  ctx: CommandContext,
  datasets: readonly E[],
  dataset: string,
  chain: HaccChain,
): E | null {
  const entry = datasets.find((d) => d.dataset === dataset)
  if (entry?.chains.includes(chain)) return entry
  const named = datasets.map((d) => d.dataset)
  writeLocalFailure(
    ctx.deps,
    {
      code: "DATASET_NOT_PUBLISHED",
      message: terminalText(
        entry
          ? `Candle Data publishes ${dataset} for ${entry.chains.join(" and ")} only.`
          : `Candle Data publishes no dataset named ${dataset}${named.length ? `; it publishes ${named.join(", ")}` : ""}. candle data list shows them.`,
      ),
    },
    ctx.json,
  )
  return null
}
