/** The extension's database: 0.1.0's schema, and a database a development build made before it. */
import { afterEach, describe, expect, it } from 'bun:test'
import type { ExtensionSqliteDatabase } from '@openwaggle/extension-sdk'
import { ensureProjectFolder, projectFolders } from '../main/projects.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openVaultDatabase, VAULT_DATABASE, VAULT_MIGRATIONS } from '../shared/database.ts'
import { createTestSqlite } from './support/test-sqlite.ts'

const sqlites: ReturnType<typeof createTestSqlite>[] = []
const encoder = new TextEncoder()

function sqlite() {
  const created = createTestSqlite()
  sqlites.push(created)
  return created
}

const folders: string[] = []

afterEach(async () => {
  for (const created of sqlites.splice(0)) created.closeAll()
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

async function schemaOf(db: ExtensionSqliteDatabase) {
  return db.query<{ type: string; name: string }>(
    `SELECT type, name FROM sqlite_master
      WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE 'passages_fts_%' ORDER BY type, name`,
  )
}

async function userVersion(db: ExtensionSqliteDatabase) {
  return (await db.get<{ user_version: number }>('PRAGMA user_version'))?.user_version
}

async function freshSchema() {
  const db = await openVaultDatabase(sqlite())
  return schemaOf(db)
}

describe('a new database', () => {
  it("gets 0.1.0's schema as version 1", async () => {
    const created = sqlite()
    const db = await openVaultDatabase(created)

    expect(await userVersion(db)).toBe(1)
    expect(await schemaOf(db)).toEqual([
      { type: 'index', name: 'passages_path' },
      { type: 'table', name: 'meta' },
      { type: 'table', name: 'page_backup' },
      { type: 'table', name: 'pages' },
      { type: 'table', name: 'passage_vectors' },
      { type: 'table', name: 'passages' },
      { type: 'table', name: 'passages_fts' },
      { type: 'table', name: 'project_roots' },
      { type: 'table', name: 'projects' },
      { type: 'table', name: 'settings' },
      { type: 'trigger', name: 'passages_added' },
      { type: 'trigger', name: 'passages_removed' },
    ])
    expect(
      (await db.query<{ name: string }>("SELECT name FROM pragma_table_info('page_backup')")).map(
        (column) => column.name,
      ),
    ).toEqual(['root', 'path', 'content', 'intended', 'written_at', 'kept'])
    // One project per folder name, compared in composed form and without letter case.
    await ensureProjectFolder(db, '/code/R\u00e9union')
    await expect(
      db.run("INSERT INTO projects (project_path, folder, folder_key) VALUES ('/x', 'x', ?)", [
        're\u0301union'.normalize('NFC'),
      ]),
    ).rejects.toThrow()
  })

  it('is left as it is when opened again, by the provider or the settings section', async () => {
    const created = sqlite()
    const db = await openVaultDatabase(created)
    await db.run("INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')")
    await db.run(
      `INSERT INTO pages (path, path_key, modified_at, created_at, size, kind, load, body)
        VALUES ('Plan.md', 'plan.md', 1, 1, 1, 'page', 'on-demand', '')`,
    )

    const again = await openVaultDatabase(created)

    expect(await again.query('SELECT value FROM settings')).toEqual([{ value: '/Users/me/Vault' }])
    expect(await again.query('SELECT path FROM pages')).toEqual([{ path: 'Plan.md' }])
  })
})

describe('a new file two processes open at once', () => {
  it('opens in both, each applying version 1 over the other', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'vault-db-'))
    folders.push(folder)
    const first = createTestSqlite({ folder })
    const second = createTestSqlite({ folder })
    sqlites.push(first, second)

    const [a, b] = await Promise.all([openVaultDatabase(first), openVaultDatabase(second)])

    expect(await userVersion(a)).toBe(1)
    expect(await schemaOf(b)).toEqual(await freshSchema())
  })

  it('may apply version 1 again over itself', async () => {
    const db = await openVaultDatabase(sqlite())
    const statements = VAULT_MIGRATIONS[0]?.sql ?? []

    await db.transaction([statements].flat().map((sql) => ({ sql })))

    expect(await schemaOf(db)).toEqual(await freshSchema())
  })
})

describe('a database a development build made before 0.1.0', () => {
  it('is built again with the settings, projects and backups kept, and the index dropped', async () => {
    const created = sqlite()
    const db = await created.open(VAULT_DATABASE)
    for (const sql of [
      'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      `CREATE TABLE pages (path TEXT PRIMARY KEY, path_key TEXT NOT NULL, body TEXT NOT NULL)`,
      'CREATE TABLE projects (project_path TEXT PRIMARY KEY, folder TEXT NOT NULL, folder_key TEXT)',
      'CREATE TABLE project_roots (folder TEXT PRIMARY KEY)',
      `CREATE TABLE page_backup (root TEXT NOT NULL, path TEXT NOT NULL, content BLOB NOT NULL,
        intended BLOB, written_at REAL NOT NULL, kept INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (root, path))`,
      "INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')",
      "INSERT INTO meta (key, value) VALUES ('root', '/Users/me/Vault')",
      "INSERT INTO pages (path, path_key, body) VALUES ('Plan.md', 'plan.md', '')",
      "INSERT INTO projects (project_path, folder, folder_key) VALUES ('/code/app', 'R\u00e9union', 'r\u00e9union')",
      // Two projects that raced to one folder name: the first keeps it.
      "INSERT INTO projects (project_path, folder, folder_key) VALUES ('/work/app', 'RE\u0301UNION', 're\u0301union')",
      "INSERT INTO project_roots (folder) VALUES ('OpenWaggle/Projects')",
      'PRAGMA user_version = 5',
    ]) {
      await db.run(sql)
    }
    await db.run(
      'INSERT INTO page_backup (root, path, content, intended, written_at, kept) VALUES (?, ?, ?, ?, ?, 0)',
      ['/Users/me/Vault', 'Travel.md', encoder.encode('Window seat.'), null, 1],
    )

    const rebuilt = await openVaultDatabase(created)

    expect(await userVersion(rebuilt)).toBe(1)
    expect(await schemaOf(rebuilt)).toEqual(await freshSchema())
    expect(await rebuilt.query('SELECT key, value FROM settings')).toEqual([
      { key: 'vault', value: '/Users/me/Vault' },
    ])
    expect(await projectFolders(rebuilt)).toEqual(new Map([['/code/app', 'R\u00e9union']]))
    expect(await rebuilt.query('SELECT folder FROM project_roots')).toEqual([
      { folder: 'OpenWaggle/Projects' },
    ])
    expect(await rebuilt.query('SELECT root, path, kept FROM page_backup')).toEqual([
      { root: '/Users/me/Vault', path: 'Travel.md', kept: 0 },
    ])
    expect(await rebuilt.query('SELECT path FROM pages')).toEqual([])
    expect(await rebuilt.query('SELECT key FROM meta')).toEqual([])
  })

  it('is built again at version 1 too, giving its backups the vault the index was built from', async () => {
    const created = sqlite()
    const db = await created.open(VAULT_DATABASE)
    for (const sql of [
      'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
      'CREATE TABLE projects (project_path TEXT PRIMARY KEY, folder TEXT NOT NULL)',
      `CREATE TABLE page_backup (path TEXT PRIMARY KEY, content BLOB NOT NULL,
        written_at REAL NOT NULL, kept INTEGER NOT NULL DEFAULT 0)`,
      "INSERT INTO meta (key, value) VALUES ('root', '/Users/me/Vault')",
      "INSERT INTO projects (project_path, folder) VALUES ('/code/app', 'app')",
      'PRAGMA user_version = 1',
    ]) {
      await db.run(sql)
    }
    await db.run('INSERT INTO page_backup (path, content, written_at) VALUES (?, ?, ?)', [
      'Travel.md',
      encoder.encode('Window seat.'),
      1,
    ])

    const rebuilt = await openVaultDatabase(created)

    expect(await schemaOf(rebuilt)).toEqual(await freshSchema())
    expect(await projectFolders(rebuilt)).toEqual(new Map([['/code/app', 'app']]))
    expect(await rebuilt.query('SELECT root, path, intended FROM page_backup')).toEqual([
      { root: '/Users/me/Vault', path: 'Travel.md', intended: null },
    ])
  })
})
