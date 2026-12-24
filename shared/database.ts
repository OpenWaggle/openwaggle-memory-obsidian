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

export const VAULT_DATABASE = 'vault'

/** The `id` of the Memory provider: the manifest's, and what the settings section notifies. */
export const VAULT_PROVIDER_ID = 'obsidian'

/** The settings section's contribution ID, the provider's `settingsSectionId`. */
export const VAULT_SETTINGS_SECTION_ID = 'obsidian.settings'

export const VAULT_MIGRATIONS: readonly ExtensionSqliteMigration[] = [
  {
    version: 1,
    name: 'vault index',
    sql: [
      'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      `CREATE TABLE pages (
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
      `CREATE TABLE passages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL,
        path_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        title TEXT NOT NULL,
        text TEXT NOT NULL
      )`,
      'CREATE INDEX passages_path ON passages (path)',
      `CREATE VIRTUAL TABLE passages_fts USING fts5(
        title,
        text,
        content = 'passages',
        content_rowid = 'id',
        tokenize = 'unicode61 remove_diacritics 2'
      )`,
      `CREATE TABLE passage_vectors (
        passage_id INTEGER PRIMARY KEY,
        model TEXT NOT NULL,
        vector BLOB NOT NULL
      )`,
      `CREATE TRIGGER passages_added AFTER INSERT ON passages BEGIN
        INSERT INTO passages_fts (rowid, title, text) VALUES (new.id, new.title, new.text);
      END`,
      `CREATE TRIGGER passages_removed AFTER DELETE ON passages BEGIN
        INSERT INTO passages_fts (passages_fts, rowid, title, text)
          VALUES ('delete', old.id, old.title, old.text);
        DELETE FROM passage_vectors WHERE passage_id = old.id;
      END`,
      'CREATE TABLE projects (project_path TEXT PRIMARY KEY, folder TEXT NOT NULL)',
      `CREATE TABLE page_backup (
        path TEXT PRIMARY KEY,
        content BLOB NOT NULL,
        written_at REAL NOT NULL,
        kept INTEGER NOT NULL DEFAULT 0
      )`,
    ],
  },
  {
    version: 2,
    name: 'page backups by vault',
    sql: [
      `CREATE TABLE page_backup_by_root (
        root TEXT NOT NULL,
        path TEXT NOT NULL,
        content BLOB NOT NULL,
        intended BLOB,
        written_at REAL NOT NULL,
        kept INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (root, path)
      )`,
      // A backup from before kept no vault: it belongs to the vault the index was built from.
      `INSERT INTO page_backup_by_root (root, path, content, intended, written_at, kept)
        SELECT coalesce((SELECT value FROM meta WHERE key = 'root'), ''), path, content, NULL,
          written_at, kept
        FROM page_backup`,
      'DROP TABLE page_backup',
      'ALTER TABLE page_backup_by_root RENAME TO page_backup',
    ],
  },
  {
    version: 3,
    name: 'every projects folder used',
    sql: ['CREATE TABLE project_roots (folder TEXT PRIMARY KEY)'],
  },
  {
    version: 4,
    name: 'paths compared in composed form',
    // The index's path keys were folded without Unicode normalization; the next operation builds
    // the index again with `foldPath`. Backups and settings stay.
    sql: [
      'DELETE FROM passages',
      'DELETE FROM pages',
      'DELETE FROM passage_vectors',
      "DELETE FROM meta WHERE key = 'root'",
    ],
  },
  {
    version: 5,
    name: 'one project per folder',
    // `folder_key` is the folder's name as `foldPath` compares it, written by the provider; rows
    // from before get SQLite's `lower`. Two processes that raced to the same name keep the first.
    sql: [
      'ALTER TABLE projects ADD COLUMN folder_key TEXT',
      'UPDATE projects SET folder_key = lower(folder)',
      `DELETE FROM projects WHERE rowid NOT IN (
        SELECT min(rowid) FROM projects GROUP BY folder_key
      )`,
      'CREATE UNIQUE INDEX projects_folder_key ON projects (folder_key)',
    ],
  },
]

/** Opens the extension's database and brings its schema up to date. */
export async function openVaultDatabase(sqlite: {
  readonly open: (name: string) => Promise<ExtensionSqliteDatabase>
}) {
  const db = await sqlite.open(VAULT_DATABASE)
  await db.migrate(VAULT_MIGRATIONS)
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
