/**
 * The extension's one database, kept by OpenWaggle in its own data folder through `sdk.sqlite`,
 * never in the vault. The trusted main module (the provider) and the settings section open it by
 * the same name, so the Host gives them the same file; each `open` returns its own handle.
 *
 * - `settings`: the vault folder, the agent's folder and the folders left out (`settings.ts`).
 * - `meta`: which vault the index below was built from, and the `INDEX_VERSION` that built it
 *   (`main/vault-index.ts`; a different one empties the index).
 * - `pages`, `passages`, `passages_fts`, `passage_vectors`: the search index, a cache of the vault
 *   rebuilt from it when the vault changes, independent of the schema version.
 * - `projects`: the folder each project's notes live in, under `<agent folder>/Projects/`.
 * - `project_roots`: every `<agent folder>/Projects/` used, so none becomes Personal notes when
 *   the agent's folder changes.
 * - `page_backup`: a page the user wrote, kept while a pin rewrites it in place, by vault root and
 *   path, with the bytes the pin meant to write (`main/page-backup.ts`).
 *
 * A database a release made carries `VAULT_APPLICATION_ID` as SQLite's `application_id`, in the
 * file's header, so no table change can remove it.
 */
import type { ExtensionSqliteDatabase, ExtensionSqliteMigration } from '@openwaggle/extension-sdk'
import { foldPath } from './layout.ts'

export const VAULT_DATABASE = 'vault'

/** The `id` of the Memory provider: the manifest's, and what the settings section notifies. */
export const VAULT_PROVIDER_ID = 'obsidian'

/** The settings section's contribution ID, the provider's `settingsSectionId`. */
export const VAULT_SETTINGS_SECTION_ID = 'obsidian.settings'

/**
 * SQLite's `application_id` of a database a release made, from 0.1.0's version 1 on: `OWVM` in
 * ASCII (0x4F57564D). It lives in the file header, is set in the same transaction as
 * `user_version`, and survives every table change; no later migration changes it. A database with
 * a `user_version` but another `application_id` is a development build's.
 */
export const VAULT_APPLICATION_ID = 0x4f_57_56_4d

/** The guard constraint of the migration to `version`; `isVersionGuardFailure` knows each one. */
export function versionGuardName(version: number) {
  return version === 1
    ? 'another_process_set_up_this_database_first'
    : `another_process_migrated_this_database_to_${String(version)}_first`
}

const VERSION_GUARD_FAILURE =
  /CHECK constraint failed: another_process_(?:set_up_this_database|migrated_this_database_to_\d+)_first/

/**
 * The first statements of the migration to `previous + 1`: it fails, in its own transaction,
 * unless the file is at `previous` (`CHECK (version = <previous>)`, under the constraint
 * `name`). A Host may read `user_version` before it takes the write lock, so another process may
 * commit in between: the same release setting up a new file or applying the same migration, or
 * a newer release migrating it. Without the guard, the migration would run over that file and
 * set its version back. The failure leaves the file as it was; `openVaultDatabase` then reads the
 * state again.
 */
export function versionGuard(previous: number, name = versionGuardName(previous + 1)) {
  const table = `version_${String(previous + 1)}_guard`
  const guard: readonly string[] = [
    `CREATE TEMP TABLE IF NOT EXISTS ${table} (
    version INTEGER NOT NULL,
    CONSTRAINT ${name} CHECK (version = ${String(previous)})
  )`,
    `INSERT INTO temp.${table} SELECT user_version FROM pragma_user_version`,
    `DROP TABLE temp.${table}`,
  ]
  return guard
}

/** Whether `error` is a migration's guard failing: another process migrated the file first. */
export function isVersionGuardFailure(error: unknown) {
  return error instanceof Error && VERSION_GUARD_FAILURE.test(error.message)
}

/**
 * Version 1's guard: the same text as the literal version 1 held before `versionGuard` built it,
 * which the sha256 pin checks.
 */
const VERSION_1_GUARD = versionGuard(0)

/**
 * The schema of 0.1.0, the first release. Its tables are made `IF NOT EXISTS`, so a file left
 * with tables but no version still takes it.
 */
const VAULT_SCHEMA: readonly string[] = [
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  `CREATE TABLE IF NOT EXISTS pages (
    path TEXT PRIMARY KEY,
    path_key TEXT NOT NULL,
    modified_at REAL NOT NULL,
    created_at REAL NOT NULL,
    size INTEGER NOT NULL,
    kind TEXT NOT NULL,
    load TEXT NOT NULL,
    body TEXT NOT NULL,
    agent_json TEXT,
    agent_retired INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS passages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL,
    path_key TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    title TEXT NOT NULL,
    text TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS passages_path ON passages (path)',
  `CREATE VIRTUAL TABLE IF NOT EXISTS passages_fts USING fts5(
    title,
    text,
    content = 'passages',
    content_rowid = 'id',
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TABLE IF NOT EXISTS passage_vectors (
    passage_id INTEGER PRIMARY KEY,
    model TEXT NOT NULL,
    vector BLOB NOT NULL
  )`,
  `CREATE TRIGGER IF NOT EXISTS passages_added AFTER INSERT ON passages BEGIN
    INSERT INTO passages_fts (rowid, title, text) VALUES (new.id, new.title, new.text);
  END`,
  `CREATE TRIGGER IF NOT EXISTS passages_removed AFTER DELETE ON passages BEGIN
    INSERT INTO passages_fts (passages_fts, rowid, title, text)
      VALUES ('delete', old.id, old.title, old.text);
    DELETE FROM passage_vectors WHERE passage_id = old.id;
  END`,
  // `folder_key` is the folder's name as `foldPath` compares it, so two projects never share one.
  `CREATE TABLE IF NOT EXISTS projects (
    project_path TEXT PRIMARY KEY,
    folder TEXT NOT NULL,
    folder_key TEXT NOT NULL UNIQUE
  )`,
  'CREATE TABLE IF NOT EXISTS project_roots (folder TEXT PRIMARY KEY)',
  `CREATE TABLE IF NOT EXISTS page_backup (
    root TEXT NOT NULL,
    path TEXT NOT NULL,
    content BLOB NOT NULL,
    intended BLOB,
    written_at REAL NOT NULL,
    kept INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (root, path)
  )`,
  `PRAGMA application_id = ${String(VAULT_APPLICATION_ID)}`,
]

/**
 * The schema's migrations. Version 1 is 0.1.0's and is frozen from the `v0.1.0` tag on, since
 * installed databases then have it (its sha256 is pinned in `tests/database.test.ts`); a later
 * schema change is a new migration appended here, which the Host applies
 * to a database that has version 1 the usual way.
 */
export const VAULT_MIGRATIONS: readonly ExtensionSqliteMigration[] = [
  { version: 1, name: 'vault index', sql: [...VERSION_1_GUARD, ...VAULT_SCHEMA] },
]

/** Opening a database a newer version of the extension migrated, which this one leaves alone. */
export class NewerVaultDatabaseError extends Error {
  readonly version: number

  constructor(version: number) {
    super(
      'This vault index was made by a newer version of Obsidian Vault Memory; ' +
        'update the extension.',
    )
    this.name = 'NewerVaultDatabaseError'
    this.version = version
  }
}

/**
 * Every table a build before 0.1.0 made, so a development database is emptied whole. Dropping a
 * table drops its indexes and triggers, and `passages_fts` its own tables.
 */
const DEVELOPMENT_TABLES = [
  'passages_fts',
  'passage_vectors',
  'passages',
  'pages',
  'meta',
  'settings',
  'projects',
  'project_roots',
  'page_backup',
  'page_backup_by_root',
]

interface HeaderRow {
  readonly version: number | bigint | null
  readonly mark: number | bigint | null
}

interface NameRow {
  readonly name: string
}

interface FolderRow {
  readonly folder: string
}

type DatabaseState =
  | { readonly kind: 'new' | 'development' | 'release' }
  | { readonly kind: 'newer'; readonly version: number }

async function tablesOf(db: ExtensionSqliteDatabase) {
  const rows = await db.query<NameRow>("SELECT name FROM sqlite_master WHERE type = 'table'")
  return new Set(rows.map((row) => row.name))
}

async function columnsOf(db: ExtensionSqliteDatabase, table: string) {
  const rows = await db.query<NameRow>('SELECT name FROM pragma_table_info(?)', [table])
  return new Set(rows.map((row) => row.name))
}

/**
 * What made the database: nothing yet; a build from before 0.1.0 (a version without the release
 * mark); a release this build knows; or a newer release, with a version above `newest`. The
 * version and the mark are read in one statement, so another process's rebuild is seen whole.
 */
async function stateOf(db: ExtensionSqliteDatabase, newest: number): Promise<DatabaseState> {
  const header = await db.get<HeaderRow>(
    `SELECT (SELECT user_version FROM pragma_user_version) AS version,
      (SELECT application_id FROM pragma_application_id) AS mark`,
  )
  const version = Number(header?.version ?? 0)
  if (version === 0) return { kind: 'new' }
  if (Number(header?.mark ?? 0) !== VAULT_APPLICATION_ID) return { kind: 'development' }
  if (version > newest) return { kind: 'newer', version }
  return { kind: 'release' }
}

/** Statements that copy what a development database holds into `temp.keep_*` tables. */
async function snapshotStatements(db: ExtensionSqliteDatabase) {
  const tables = await tablesOf(db)
  const statements: { readonly sql: string; readonly params?: string[] }[] = [
    'CREATE TEMP TABLE keep_settings (key TEXT, value TEXT)',
    'CREATE TEMP TABLE keep_projects (position INTEGER, project_path TEXT, folder TEXT)',
    'CREATE TEMP TABLE keep_roots (folder TEXT)',
    `CREATE TEMP TABLE keep_backups (
      root TEXT, path TEXT, content BLOB, intended BLOB, written_at REAL, kept INTEGER
    )`,
    'CREATE TEMP TABLE folder_keys (folder TEXT PRIMARY KEY, folder_key TEXT NOT NULL)',
  ].map((sql) => ({ sql }))
  if (tables.has('settings')) {
    statements.push({ sql: 'INSERT INTO temp.keep_settings SELECT key, value FROM main.settings' })
  }
  if (tables.has('projects')) {
    statements.push({
      sql: `INSERT INTO temp.keep_projects SELECT rowid, project_path, folder FROM main.projects`,
    })
    // SQLite cannot compose Unicode, so the folder keys are worked out here and joined in.
    const folders = await db.query<FolderRow>('SELECT DISTINCT folder FROM projects')
    for (const { folder } of folders) {
      statements.push({
        sql: 'INSERT OR IGNORE INTO temp.folder_keys (folder, folder_key) VALUES (?, ?)',
        params: [folder, foldPath(folder)],
      })
    }
  }
  if (tables.has('project_roots')) {
    statements.push({ sql: 'INSERT INTO temp.keep_roots SELECT folder FROM main.project_roots' })
  }
  if (tables.has('page_backup')) {
    const columns = await columnsOf(db, 'page_backup')
    // The earliest backups kept no vault; they belong to the vault the index was built from.
    const root = columns.has('root') ? 'root' : "(SELECT value FROM main.meta WHERE key = 'root')"
    const intended = columns.has('intended') ? 'intended' : 'NULL'
    statements.push({
      sql: `INSERT INTO temp.keep_backups
        SELECT ${root}, path, content, ${intended}, written_at, kept FROM main.page_backup`,
    })
  }
  return statements
}

const RESTORE_STATEMENTS = [
  'INSERT INTO settings (key, value) SELECT key, value FROM temp.keep_settings',
  // The first of two projects that share a folder name keeps it.
  `INSERT OR IGNORE INTO projects (project_path, folder, folder_key)
    SELECT kept.project_path, kept.folder, coalesce(keys.folder_key, lower(kept.folder))
    FROM temp.keep_projects AS kept LEFT JOIN temp.folder_keys AS keys USING (folder)
    ORDER BY kept.position`,
  'INSERT OR IGNORE INTO project_roots (folder) SELECT folder FROM temp.keep_roots',
  `INSERT OR IGNORE INTO page_backup (root, path, content, intended, written_at, kept)
    SELECT root, path, content, intended, written_at, coalesce(kept, 0) FROM temp.keep_backups
    WHERE root IS NOT NULL AND root != '' AND path IS NOT NULL AND content IS NOT NULL
      AND written_at IS NOT NULL`,
  ...['keep_settings', 'keep_projects', 'keep_roots', 'keep_backups', 'folder_keys', 'guard'].map(
    (table) => `DROP TABLE temp.${table}`,
  ),
]

/**
 * Builds a development database again with 0.1.0's schema, keeping the settings, each project's
 * folder (the first of two that share a folder name), the `Projects/` folders used and the page
 * backups that name their vault. The search index is dropped and the next operation builds it
 * again from the vault.
 *
 * One transaction (the Host's takes the write lock first) checks that no other process put the
 * release mark in since this one looked, copies what is kept, drops every table and puts the
 * schema and the copies in. A failure, that check included, leaves the database as it was.
 */
async function rebuildDevelopmentDatabase(db: ExtensionSqliteDatabase) {
  const snapshot = await snapshotStatements(db)
  await db.transaction([
    { sql: 'CREATE TABLE IF NOT EXISTS main.meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)' },
    {
      sql: `CREATE TEMP TABLE guard (
        mark INTEGER NOT NULL CHECK (mark != ${String(VAULT_APPLICATION_ID)})
      )`,
    },
    { sql: 'INSERT INTO temp.guard SELECT application_id FROM pragma_application_id' },
    ...snapshot,
    ...DEVELOPMENT_TABLES.map((table) => ({ sql: `DROP TABLE IF EXISTS main.${table}` })),
    ...VAULT_SCHEMA.map((sql) => ({ sql })),
    ...RESTORE_STATEMENTS.map((sql) => ({ sql })),
    { sql: 'PRAGMA user_version = 1' },
  ])
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function prepareSchema(
  db: ExtensionSqliteDatabase,
  migrations: readonly ExtensionSqliteMigration[],
) {
  const newest = Math.max(0, ...migrations.map((migration) => migration.version))
  let state = await stateOf(db, newest)
  if (state.kind === 'development') {
    try {
      await rebuildDevelopmentDatabase(db)
    } catch (error) {
      // Another process built it again, or a newer release migrated it, first; otherwise the
      // rebuild failed.
      state = await stateOf(db, newest).catch((readError: unknown) => {
        throw new AggregateError([error, readError], messageOf(error))
      })
      if (state.kind === 'development') throw error
    }
  }
  if (state.kind === 'newer') throw new NewerVaultDatabaseError(state.version)
  const migrated = await db.migrate(migrations)
  // A newer release may have migrated the file since the state was read. A Host that reads the
  // version under its write lock then applies nothing, and reports the newer version here; an
  // older Host applies version 1, whose guard fails it, and the retry reads the state as newer.
  // Either way this open never sets a newer file back. It cannot stop what comes after: every
  // Host decides to skip a version it reads as reached without the write lock, so a newer release
  // may migrate the file right after this build opened it, and this build then works on the newer
  // file until it restarts. Later migrations are additive for that reason (docs/releasing.md).
  if (migrated.currentVersion > newest) throw new NewerVaultDatabaseError(migrated.currentVersion)
}

/**
 * Opens the extension's database and brings its schema up to date. A database a build from
 * before 0.1.0 made is built again first (`rebuildDevelopmentDatabase`). One a newer version of
 * the extension migrated is never changed: `NewerVaultDatabaseError`.
 *
 * A first failure is tried once more, as another process may have been setting up the same file
 * at that moment; `onRetry` hears of it. When the second try fails too, an `AggregateError` with
 * the second try's message holds both.
 */
export async function openVaultDatabase(
  sqlite: { readonly open: (name: string) => Promise<ExtensionSqliteDatabase> },
  migrations: readonly ExtensionSqliteMigration[] = VAULT_MIGRATIONS,
  onRetry?: (error: unknown) => void,
) {
  const db = await sqlite.open(VAULT_DATABASE)
  try {
    await prepareSchema(db, migrations).catch(async (first: unknown) => {
      if (first instanceof NewerVaultDatabaseError) throw first
      onRetry?.(first)
      await prepareSchema(db, migrations).catch((second: unknown) => {
        if (second instanceof NewerVaultDatabaseError) throw second
        throw new AggregateError([first, second], messageOf(second))
      })
    })
  } catch (error) {
    await db.close().catch(() => undefined)
    throw error
  }
  return db
}

interface CountRow {
  readonly count: number
}

/** How many pages the index holds that Memory reads, and how many it leaves out. */
export async function indexedPageCounts(db: ExtensionSqliteDatabase) {
  const read = await db.get<CountRow>("SELECT count(*) AS count FROM pages WHERE kind = 'page'")
  const never = await db.get<CountRow>("SELECT count(*) AS count FROM pages WHERE kind = 'never'")
  return { read: read?.count ?? 0, never: never?.count ?? 0 }
}
