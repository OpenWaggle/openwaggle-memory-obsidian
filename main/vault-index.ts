/**
 * The provider's search index (OpenWaggle #622, decision 24), in the extension's database in
 * OpenWaggle's data folder, never in the vault. It keeps what each page held when last read: its
 * size and modification time (so an unchanged page is not read again), how it loads, the agent's
 * note when its header carries one, its text, and the page cut into passages for FTS5 word search
 * and, once embedded, meaning search. The index is a cache of one vault: choosing another vault
 * empties it.
 *
 * Nothing of it stays in memory between operations: OpenWaggle may run the provider in more than
 * one process (the app and its Session Host), and each reads what the other wrote.
 */
import type {
  ExtensionSqliteDatabase,
  ExtensionSqliteStatement,
  MemoryNoteLoadKind,
} from '@openwaggle/extension-sdk'
import type { AgentNote } from '../shared/agent-page.ts'
import { foldPath } from '../shared/layout.ts'

/** Pages written per transaction, so a first index of a large vault is not one huge call. */
const PAGES_PER_TRANSACTION = 100
const ROOT_KEY = 'root'
const INDEX_VERSION_KEY = 'index_version'

/**
 * The version of what the index holds for a page: its kind, load, agent note and passages. A page
 * whose size and modification time are unchanged is never read again, so a release that reads or
 * cuts pages differently raises this, and the index is built again from the vault.
 */
export const INDEX_VERSION = 1

/**
 * An index a newer build built (a higher `INDEX_VERSION`), which this one leaves as it is: emptying
 * it would have the two builds, the app's and the Session Host's, empty it in turn at each operation.
 */
export class NewerIndexError extends Error {
  readonly version: number

  constructor(version: number) {
    super(
      'This vault index was built by a newer version of Obsidian Vault Memory; update the extension.',
    )
    this.name = 'NewerIndexError'
    this.version = version
  }
}

/** The constraint a newer build's stamp fails inside `useRoot`'s transaction. */
const NEWER_INDEX_GUARD = 'a_newer_build_built_this_index'

/**
 * The statements that fail `useRoot`'s transaction, rolling it back before it empties anything,
 * when the stored `INDEX_VERSION` is above this build's. Inside the transaction, which the Host
 * runs `IMMEDIATE`, no other process can stamp a newer version between this check and the writes.
 */
const NEWER_INDEX_CHECK = [
  `CREATE TEMP TABLE IF NOT EXISTS index_version_guard (version INTEGER, CONSTRAINT ${NEWER_INDEX_GUARD} CHECK (version <= ${String(INDEX_VERSION)}))`,
  `INSERT INTO temp.index_version_guard SELECT CAST(value AS INTEGER) FROM meta WHERE key = '${INDEX_VERSION_KEY}'`,
  'DROP TABLE temp.index_version_guard',
] as const

/** The `INDEX_VERSION` a stored value names, when it is a whole number. */
function storedIndexVersion(value: string | undefined) {
  const version = value === undefined ? Number.NaN : Number(value)
  return Number.isSafeInteger(version) ? version : undefined
}
/**
 * How much of a user page's text a note carries as its details. OpenWaggle keeps the first 4,000
 * characters of a note's details and marks the note shortened, so a little more than that keeps
 * the mark right after heading markers are removed (`page-details.ts`).
 */
export const BODY_READ_CHARACTERS = 5_000

/** `page`, read; `never`, marked `openwaggle: never`; `skipped`, too large or not readable. */
export type IndexedPageKind = 'page' | 'never' | 'skipped'

/** What the index keeps of one page, without its text. */
export interface IndexedPage {
  readonly path: string
  readonly modifiedAt: number
  readonly createdAt: number
  readonly size: number
  readonly kind: IndexedPageKind
  readonly load: MemoryNoteLoadKind
  /** The agent's note when the header carries one; where the page is says if it is the agent's. */
  readonly agent: { readonly note: AgentNote; readonly retired: boolean } | null
}

/** A page's passages as the index searches them: its title, and each part of its text. */
export interface PagePassages {
  readonly title: string
  readonly passages: readonly string[]
}

/** A page read now: what the index keeps of it, its text and its passages. */
export interface ReadPage {
  readonly page: IndexedPage
  /** The text after the header (an agent page's details); empty for a page Memory leaves out. */
  readonly body: string
  readonly passages: PagePassages | null
}

interface PageRow {
  readonly path: string
  readonly modified_at: number
  readonly created_at: number
  readonly size: number
  readonly kind: string
  readonly load: string
  readonly agent_json: string | null
  readonly agent_retired: number
}

interface StampRow {
  readonly path: string
  readonly modified_at: number
  readonly size: number
}

interface TextRow {
  readonly path: string
  readonly body: string
}

interface MetaRow {
  readonly key: string
  readonly value: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function optionalNumber(record: Record<string, unknown>, key: string) {
  const value = record[key]
  return typeof value === 'number' ? value : undefined
}

function optionalText(record: Record<string, unknown>, key: string) {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

/** The agent's note the index stored as JSON; null when it no longer reads as one. */
export function agentNoteOfJson(json: string) {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  const { id, text, load, createdAt, updatedAt, generatedBy } = value
  if (typeof id !== 'string' || typeof text !== 'string') return null
  if (typeof createdAt !== 'number' || typeof updatedAt !== 'number') return null
  const details = optionalText(value, 'details')
  const expiresAt = optionalNumber(value, 'expiresAt')
  const sourceSessionId = optionalText(value, 'sourceSessionId')
  const importedFrom = optionalText(value, 'importedFrom')
  const confirmedByUserAt = optionalNumber(value, 'confirmedByUserAt')
  const note: AgentNote = {
    id,
    text,
    ...(details === undefined ? {} : { details }),
    load: load === 'always' ? 'always' : 'on-demand',
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
    ...(importedFrom === undefined ? {} : { importedFrom }),
    createdAt,
    updatedAt,
    generatedBy: generatedBy === 'user' ? 'user' : 'agent',
    ...(confirmedByUserAt === undefined ? {} : { confirmedByUserAt }),
  }
  return note
}

function kindOf(kind: string): IndexedPageKind {
  return kind === 'page' || kind === 'never' ? kind : 'skipped'
}

function pageOfRow(row: PageRow) {
  const note = row.agent_json === null ? null : agentNoteOfJson(row.agent_json)
  const page: IndexedPage = {
    path: row.path,
    modifiedAt: row.modified_at,
    createdAt: row.created_at,
    size: row.size,
    kind: kindOf(row.kind),
    load: row.load === 'always' ? 'always' : 'on-demand',
    agent: note === null ? null : { note, retired: row.agent_retired === 1 },
  }
  return page
}

/** A path as the index compares it: composed (NFC) and without letter case (`foldPath`). */
export function pathKey(pagePath: string) {
  return foldPath(pagePath)
}

function writeStatements({ page, body, passages }: ReadPage) {
  const statements: ExtensionSqliteStatement[] = [
    {
      sql: `INSERT OR REPLACE INTO pages
        (path, path_key, modified_at, created_at, size, kind, load, body, agent_json, agent_retired)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        page.path,
        pathKey(page.path),
        page.modifiedAt,
        page.createdAt,
        page.size,
        page.kind,
        page.load,
        body,
        page.agent === null ? null : JSON.stringify(page.agent.note),
        page.agent?.retired === true ? 1 : 0,
      ],
    },
    { sql: 'DELETE FROM passages WHERE path = ?', params: [page.path] },
  ]
  if (passages === null) return statements
  passages.passages.forEach((text, ordinal) => {
    statements.push({
      sql: 'INSERT INTO passages (path, path_key, ordinal, title, text) VALUES (?, ?, ?, ?, ?)',
      params: [page.path, pathKey(page.path), ordinal, passages.title, text],
    })
  })
  return statements
}

function removeStatements(pagePath: string) {
  return [
    { sql: 'DELETE FROM passages WHERE path = ?', params: [pagePath] },
    { sql: 'DELETE FROM pages WHERE path = ?', params: [pagePath] },
  ] satisfies ExtensionSqliteStatement[]
}

function chunks<T>(items: readonly T[], size: number) {
  const result: T[][] = []
  for (let start = 0; start < items.length; start += size) {
    result.push(items.slice(start, start + size))
  }
  return result
}

/** One vault's index in the extension's database. */
export class VaultIndex {
  readonly db: ExtensionSqliteDatabase

  constructor(db: ExtensionSqliteDatabase) {
    this.db = db
  }

  /** `NewerIndexError` when a build with a higher `INDEX_VERSION` built the index. */
  async refuseNewer() {
    await this.meta()
  }

  private async meta() {
    const rows = await this.db.query<MetaRow>('SELECT key, value FROM meta WHERE key IN (?, ?)', [
      ROOT_KEY,
      INDEX_VERSION_KEY,
    ])
    const meta = new Map(rows.map((row) => [row.key, row.value]))
    const version = storedIndexVersion(meta.get(INDEX_VERSION_KEY))
    if (version !== undefined && version > INDEX_VERSION) throw new NewerIndexError(version)
    return meta
  }

  /**
   * Empties the index when it was built from another vault than `root`, or by an older build (a
   * lower `INDEX_VERSION`), and drops another vault's kept page backups. Its unsettled ones stay:
   * they may be the only copy of a page a crash cut short, and are settled only in their own vault,
   * since each is keyed by its vault. True when it emptied the index. An index a newer build built
   * is left as it is: `NewerIndexError`, checked again inside the transaction that empties it, so
   * a newer build that stamps the index after the first look is never emptied either.
   */
  async useRoot(root: string) {
    const meta = await this.meta()
    if (meta.get(ROOT_KEY) === root && meta.get(INDEX_VERSION_KEY) === String(INDEX_VERSION)) {
      return false
    }
    await this.emptyFor(root).catch(async (error: unknown) => {
      if (!String(error).includes(NEWER_INDEX_GUARD)) throw error
      // Rolled back: a newer build stamped the index meanwhile. Its version makes the error.
      await this.meta()
      throw error
    })
    return true
  }

  private async emptyFor(root: string) {
    await this.db.transaction([
      ...NEWER_INDEX_CHECK.map((sql) => ({ sql })),
      { sql: 'DELETE FROM passages' },
      { sql: 'DELETE FROM pages' },
      { sql: 'DELETE FROM passage_vectors' },
      { sql: 'DELETE FROM page_backup WHERE root != ? AND kept = 1', params: [root] },
      {
        sql: `INSERT INTO meta (key, value) VALUES (?, ?)
          ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        params: [ROOT_KEY, root],
      },
      {
        sql: `INSERT INTO meta (key, value) VALUES (?, ?)
          ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        params: [INDEX_VERSION_KEY, String(INDEX_VERSION)],
      },
    ])
  }

  /** Each indexed page's size and modification time, by path. */
  async stamps() {
    const rows = await this.db.query<StampRow>('SELECT path, modified_at, size FROM pages')
    return new Map(rows.map((row) => [row.path, { modifiedAt: row.modified_at, size: row.size }]))
  }

  /** Every page Memory reads (`kind = 'page'`), without its text. */
  async readablePages() {
    const rows = await this.db.query<PageRow>(
      `SELECT path, modified_at, created_at, size, kind, load, agent_json, agent_retired
        FROM pages WHERE kind = 'page'`,
    )
    return rows.map(pageOfRow)
  }

  /**
   * The start of the text of the pages at `paths` as last read, by path: at most
   * `BODY_READ_CHARACTERS`, read so by SQLite, so a list of many long pages stays small.
   */
  async bodiesOf(paths: readonly string[]) {
    const bodies = new Map<string, string>()
    for (const batch of chunks(paths, PAGES_PER_TRANSACTION)) {
      const rows = await this.db.query<TextRow>(
        `SELECT path, substr(body, 1, ?) AS body FROM pages
          WHERE path IN (${batch.map(() => '?').join(', ')})`,
        [BODY_READ_CHARACTERS, ...batch],
      )
      for (const row of rows) bodies.set(row.path, row.body)
    }
    return bodies
  }

  /** Records pages read again, with their passages, and forgets pages that are gone. */
  async apply(changed: readonly ReadPage[], removed: readonly string[]) {
    const statements = [...removed.map(removeStatements), ...changed.map(writeStatements)]
    for (const batch of chunks(statements, PAGES_PER_TRANSACTION)) {
      await this.db.transaction(batch.flat())
    }
  }
}
