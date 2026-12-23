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
 * - `page_backup`: a page the user wrote, kept while a pin rewrites it in place.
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
