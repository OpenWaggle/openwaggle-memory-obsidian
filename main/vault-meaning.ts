/**
 * Meaning search over the index (OpenWaggle #622, decision 24), through `sdk.embeddings`, the
 * local model OpenWaggle already uses for Session search. Word search works from the first
 * operation; meaning search joins once the model is ready and the vault's passages are embedded.
 * After each operation the passages without a vector are embedded in the background, a batch at a
 * time, so a changed page catches up on its own. A query is embedded at search time and compared
 * with every vector of the searched folders. When the model is missing, downloading, offline or
 * failing, search is words only.
 */
import type { ExtensionEmbeddingsSdk, ExtensionSqliteDatabase } from '@openwaggle/extension-sdk'
import { inFolders, type PageHit, type SearchInput } from './vault-search.ts'
import type { VaultLogger } from './vault-refresh.ts'

/** Passages embedded per call to the model. */
const EMBED_BATCH = 32
/** A query whose embedding takes longer gets word results only (search's own limit is 5 s). */
const QUERY_TIMEOUT_MS = 2_500
/** Vectors read from the database per query. */
const VECTORS_PER_READ = 500
const FLOAT_BYTES = 4

export interface VaultMeaning {
  /** Starts embedding passages that have no vector yet, unless that already runs. */
  readonly catchUp: () => void
  /** Resolves once the background embedding started so far is done. */
  readonly settled: () => Promise<void>
  readonly stop: () => void
  /** Pages nearest the query in meaning, best first; none until the model and vectors are ready. */
  readonly search: (input: SearchInput, signal?: AbortSignal) => Promise<readonly PageHit[]>
}

interface PendingRow {
  readonly id: number
  readonly title: string
  readonly text: string
}

interface VectorRow {
  readonly id: number
  readonly path: string
  readonly vector: Uint8Array
}

interface IdRow {
  readonly id: number
}

interface TextRow {
  readonly id: number
  readonly text: string
}

function normalized(vector: readonly number[]) {
  let sum = 0
  for (const value of vector) sum += value * value
  const length = Math.sqrt(sum) || 1
  return Float32Array.from(vector, (value) => value / length)
}

function bytesOf(vector: Float32Array) {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength)
}

/** The vector stored as bytes; copied first, as a blob may not start on a 4-byte boundary. */
function vectorOf(bytes: Uint8Array) {
  return new Float32Array(new Uint8Array(bytes).buffer, 0, Math.floor(bytes.length / FLOAT_BYTES))
}

function dot(left: Float32Array, right: Float32Array) {
  let sum = 0
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) sum += (left[index] ?? 0) * (right[index] ?? 0)
  return sum
}

function withTimeout<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function placeholders(count: number) {
  return Array.from({ length: count }, () => '?').join(', ')
}

/** The model's ID when it is ready; null when meaning search must wait. */
async function readyModel(embeddings: ExtensionEmbeddingsSdk) {
  const info = await embeddings.info().catch(() => null)
  return info?.available === true ? info.modelId : null
}

export function createVaultMeaning(input: {
  readonly db: ExtensionSqliteDatabase
  readonly embeddings: ExtensionEmbeddingsSdk | undefined
  readonly logger: VaultLogger
}) {
  const { db, embeddings, logger } = input
  let running: Promise<void> | null = null
  let stopped = false
  /** Vectors read so far, by passage ID, for the model that made them. */
  let cachedModel: string | null = null
  const cache = new Map<number, { readonly path: string; readonly vector: Float32Array }>()

  async function embedPending(model: string): Promise<void> {
    if (stopped || embeddings === undefined) return
    const rows = await db.query<PendingRow>(
      `SELECT p.id AS id, p.title AS title, p.text AS text FROM passages p
        LEFT JOIN passage_vectors v ON v.passage_id = p.id
        WHERE v.passage_id IS NULL LIMIT ?`,
      [EMBED_BATCH],
    )
    if (rows.length === 0) return
    const embedded = await embeddings.embed({
      texts: rows.map((row) => `${row.title}\n\n${row.text}`.trim()),
      purpose: 'passage',
    })
    if (stopped || !embedded.available || embedded.modelId !== model) return
    await db.transaction(
      rows.flatMap((row, index) => {
        const vector = embedded.vectors[index]
        if (vector === undefined) return []
        return [
          {
            sql: `INSERT OR REPLACE INTO passage_vectors (passage_id, model, vector)
              SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM passages WHERE id = ?)`,
            params: [row.id, model, bytesOf(normalized(vector)), row.id],
          },
        ]
      }),
    )
    return embedPending(model)
  }

  async function catchUpNow() {
    if (embeddings === undefined) return
    const model = await readyModel(embeddings)
    if (model === null || stopped) return
    // Vectors another model made do not compare with this one's.
    await db.run('DELETE FROM passage_vectors WHERE model != ?', [model])
    await embedPending(model)
  }

  /** Brings the cached vectors in step with the database for `model`. */
  async function vectorsFor(model: string) {
    if (cachedModel !== model) {
      cache.clear()
      cachedModel = model
    }
    const ids = await db.query<IdRow>(
      'SELECT passage_id AS id FROM passage_vectors WHERE model = ?',
      [model],
    )
    const current = new Set(ids.map((row) => row.id))
    for (const id of cache.keys()) if (!current.has(id)) cache.delete(id)
    const missing = [...current].filter((id) => !cache.has(id))
    for (let start = 0; start < missing.length; start += VECTORS_PER_READ) {
      const batch = missing.slice(start, start + VECTORS_PER_READ)
      const rows = await db.query<VectorRow>(
        `SELECT v.passage_id AS id, p.path AS path, v.vector AS vector
          FROM passage_vectors v JOIN passages p ON p.id = v.passage_id
          WHERE v.passage_id IN (${placeholders(batch.length)})`,
        batch,
      )
      for (const row of rows) cache.set(row.id, { path: row.path, vector: vectorOf(row.vector) })
    }
    return cache
  }

  async function settled(): Promise<void> {
    const current = running
    if (current === null) return
    await current
    return settled()
  }

  const meaning: VaultMeaning = {
    catchUp: () => {
      if (running !== null || stopped || embeddings === undefined) return
      running = catchUpNow()
        .catch((error: unknown) => {
          logger.warn('Vault pages could not be indexed for meaning search', {
            error: error instanceof Error ? error.message : 'unknown',
          })
        })
        .finally(() => {
          running = null
        })
    },
    settled,
    stop: () => {
      stopped = true
    },
    search: async (search, signal) => {
      if (stopped || embeddings === undefined) return []
      const model = await readyModel(embeddings)
      if (model === null) return []
      const any = await db.get('SELECT 1 AS found FROM passage_vectors WHERE model = ? LIMIT 1', [
        model,
      ])
      if (any === undefined) return []
      const embedded = await withTimeout(
        embeddings.embed({ texts: [search.query], purpose: 'query' }),
        QUERY_TIMEOUT_MS,
      ).catch(() => null)
      signal?.throwIfAborted()
      const [query] =
        embedded?.available === true && embedded.modelId === model ? embedded.vectors : []
      if (query === undefined || stopped) return []
      const unit = normalized(query)
      const scored = [...(await vectorsFor(model))]
        .filter(([, entry]) => inFolders(search.folders, entry.path))
        .map(([id, entry]) => ({ id, path: entry.path, score: dot(unit, entry.vector) }))
        .toSorted((left, right) => right.score - left.score)
      const best = new Map<string, { readonly id: number; readonly score: number }>()
      for (const row of scored) {
        if (best.size >= search.limit) break
        if (!best.has(row.path) && search.accept(row.path)) best.set(row.path, row)
      }
      if (best.size === 0) return []
      const ids = [...best.values()].map((row) => row.id)
      const texts = await db.query<TextRow>(
        `SELECT id, text FROM passages WHERE id IN (${placeholders(ids.length)})`,
        ids,
      )
      const textById = new Map(texts.map((row) => [row.id, row.text]))
      return [...best].map(([pagePath, row]) => {
        const hit: PageHit = {
          path: pagePath,
          passageId: row.id,
          passage: textById.get(row.id) ?? '',
          score: row.score,
        }
        return hit
      })
    },
  }
  return meaning
}
