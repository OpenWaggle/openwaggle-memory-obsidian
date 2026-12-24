/**
 * The extension's one database, kept by OpenWaggle in its own data folder through `sdk.sqlite`,
 * never in the vault. The trusted main module (the provider) and the settings section open it by
 * the same name, so the Host gives them the same file; each `open` returns its own handle.
 *
 * - `settings`: the vault folder, the agent's folder and the folders left out (`settings.ts`).
 * - `meta`: which vault the index below was built from.
 * - `pages`, `passages`, `passages_fts`, `passage_vectors`: the search index, a cache of the vault
 *   rebuilt from it when the vault changes (`main/vault-index.ts`).
 * - `projects`: the folder each project's notes live in, under `<agent folder>/Projects/`.
 * - `project_roots`: every `<agent folder>/Projects/` used, so none becomes Personal notes when
 *   the agent's folder changes.
 * - `page_backup`: a page the user wrote, kept while a pin rewrites it in place, by vault root and
 *   path, with the bytes the pin meant to write (`main/page-backup.ts`).
 */
import type { ExtensionSqliteDatabase, ExtensionSqliteMigration } from '@openwaggle/extension-sdk'
import { foldPath } from './layout.ts'

export const VAULT_DATABASE = 'vault'

/** The `id` of the Memory provider: the manifest's, and what the settings section notifies. */
export const VAULT_PROVIDER_ID = 'obsidian'

/** The settings section's contribution ID, the provider's `settingsSectionId`. */
export const VAULT_SETTINGS_SECTION_ID = 'obsidian.settings'

/**
 * The schema of 0.1.0, the first release, as one migration. Every statement may run again: the
 * Host reads the version before it takes the write lock, so two processes opening a new file at
 * once may both apply it.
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
]

/** The schema's version, SQLite's `user_version` once it is in place. */
export const VAULT_SCHEMA_VERSION = 1

export const VAULT_MIGRATIONS: readonly ExtensionSqliteMigration[] = [
  { version: VAULT_SCHEMA_VERSION, name: 'vault index', sql: VAULT_SCHEMA },
]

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

interface VersionRow {
  readonly user_version: number | bigint
}

interface NameRow {
  readonly name: string
}

interface SettingRow {
  readonly key: string
  readonly value: string
}

interface ProjectRow {
  readonly project_path: string
  readonly folder: string
}

interface BackupRow {
  readonly root: string | null
  readonly path: string
  readonly content: Uint8Array
  readonly intended: Uint8Array | null
  readonly written_at: number
  readonly kept: number
}

async function columnsOf(db: ExtensionSqliteDatabase, table: string) {
  const rows = await db.query<NameRow>('SELECT name FROM pragma_table_info(?)', [table])
  return new Set(rows.map((row) => row.name))
}

/**
 * Whether the database was made by a build from before 0.1.0: a schema version above this one,
 * or version 1 without the tables and columns 0.1.0's version 1 has.
 */
async function isDevelopmentDatabase(db: ExtensionSqliteDatabase) {
  const version = Number((await db.get<VersionRow>('PRAGMA user_version'))?.user_version ?? 0)
  if (version === 0) return false
  if (version !== VAULT_SCHEMA_VERSION) return true
  const [projects, roots, backups] = await Promise.all([
    columnsOf(db, 'projects'),
    columnsOf(db, 'project_roots'),
    columnsOf(db, 'page_backup'),
  ])
  return !projects.has('folder_key') || roots.size === 0 || !backups.has('intended')
}

/** What a development database holds that the index cannot build again from the vault. */
async function keptFromDevelopment(db: ExtensionSqliteDatabase) {
  const tables = new Set(
    (await db.query<NameRow>("SELECT name FROM sqlite_master WHERE type = 'table'")).map(
      (row) => row.name,
    ),
  )
  const settings = tables.has('settings')
    ? await db.query<SettingRow>('SELECT key, value FROM settings')
    : []
  const projects = tables.has('projects')
    ? await db.query<ProjectRow>('SELECT project_path, folder FROM projects ORDER BY rowid')
    : []
  const roots = tables.has('project_roots')
    ? await db.query<NameRow>('SELECT folder AS name FROM project_roots')
    : []
  let backups: readonly BackupRow[] = []
  if (tables.has('page_backup')) {
    const columns = await columnsOf(db, 'page_backup')
    // The earliest backups kept no vault; they belong to the vault the index was built from.
    const root = columns.has('root')
      ? 'root'
      : tables.has('meta')
        ? "(SELECT value FROM meta WHERE key = 'root')"
        : 'NULL'
    const intended = columns.has('intended') ? 'intended' : 'NULL'
    backups = await db.query<BackupRow>(
      `SELECT ${root} AS root, path, content, ${intended} AS intended, written_at, kept
        FROM page_backup`,
    )
  }
  return { settings, projects, roots, backups }
}

/**
 * Builds a development database again with 0.1.0's schema, keeping the settings, each project's
 * folder (the first of two that share a folder name), the `Projects/` folders used and the page
 * backups that name their vault. The search index is dropped and the next operation builds it
 * again from the vault. All in one transaction, so a failure leaves the database as it was.
 */
async function rebuildDevelopmentDatabase(db: ExtensionSqliteDatabase) {
  const kept = await keptFromDevelopment(db)
  const folderKeys = new Set<string>()
  const projects = kept.projects.filter((project) => {
    const key = foldPath(project.folder)
    if (folderKeys.has(key)) return false
    folderKeys.add(key)
    return true
  })
  await db.transaction([
    ...DEVELOPMENT_TABLES.map((table) => ({ sql: `DROP TABLE IF EXISTS ${table}` })),
    ...VAULT_SCHEMA.map((sql) => ({ sql })),
    ...kept.settings.map((setting) => ({
      sql: 'INSERT INTO settings (key, value) VALUES (?, ?)',
      params: [setting.key, setting.value],
    })),
    ...projects.map((project) => ({
      sql: 'INSERT INTO projects (project_path, folder, folder_key) VALUES (?, ?, ?)',
      params: [project.project_path, project.folder, foldPath(project.folder)],
    })),
    ...kept.roots.map((root) => ({
      sql: 'INSERT INTO project_roots (folder) VALUES (?)',
      params: [root.name],
    })),
    ...kept.backups.flatMap((backup) =>
      backup.root === null || backup.root === ''
        ? []
        : [
            {
              sql: `INSERT INTO page_backup (root, path, content, intended, written_at, kept)
                VALUES (?, ?, ?, ?, ?, ?)`,
              params: [
                backup.root,
                backup.path,
                backup.content,
                backup.intended,
                backup.written_at,
                backup.kept,
              ],
            },
          ],
    ),
    { sql: `PRAGMA user_version = ${String(VAULT_SCHEMA_VERSION)}` },
  ])
}

/**
 * Opens the extension's database and brings its schema up to date. A database a build from
 * before 0.1.0 made is built again first (`rebuildDevelopmentDatabase`).
 */
export async function openVaultDatabase(sqlite: {
  readonly open: (name: string) => Promise<ExtensionSqliteDatabase>
}) {
  const db = await sqlite.open(VAULT_DATABASE)
  try {
    await prepareSchema(db).catch(async () => {
      // Another process may have been setting up the same file at that moment: once more.
      await prepareSchema(db)
    })
  } catch (error) {
    await db.close().catch(() => undefined)
    throw error
  }
  return db
}

async function prepareSchema(db: ExtensionSqliteDatabase) {
  if (await isDevelopmentDatabase(db)) await rebuildDevelopmentDatabase(db)
  await db.migrate(VAULT_MIGRATIONS)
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
