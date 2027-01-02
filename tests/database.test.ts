/** The extension's database: 0.1.0's schema, and a database a development build made before it. */
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import type {
  ExtensionSqliteDatabase,
  ExtensionSqliteParams,
  MemoryProviderDefinition,
} from '@openwaggle/extension-sdk'
import { createHash } from 'node:crypto'
import { activate } from '../main/activate.ts'
import { INDEX_VERSION, NewerIndexError, VaultIndex } from '../main/vault-index.ts'
import { Database } from 'bun:sqlite'
import { ensureProjectFolder, projectFolders } from '../main/projects.ts'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  NewerVaultDatabaseError,
  openVaultDatabase,
  VAULT_APPLICATION_ID,
  VAULT_DATABASE,
  VAULT_MIGRATIONS,
  isVersionGuardFailure,
  versionGuard,
} from '../shared/database.ts'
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

async function applicationId(db: ExtensionSqliteDatabase) {
  return (await db.get<{ application_id: number }>('PRAGMA application_id'))?.application_id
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
    // The mark of a database a release made, in the file's header.
    expect(await applicationId(db)).toBe(VAULT_APPLICATION_ID)
    expect(await db.query('SELECT key FROM meta')).toEqual([])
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
  it.each([
    // The second process applies version 1 after the first did; the guard fails it, and the
    // retry reads the file as set up.
    ['reads-before-lock', ['CHECK constraint failed: another_process_set_up_this_database_first']],
    // The Host reads the version again under the lock and skips version 1.
    ['reads-in-lock', []],
  ] as const)('opens in both on a Host that %s', async (host, expectedRetries) => {
    const folder = await mkdtemp(join(tmpdir(), 'vault-db-'))
    folders.push(folder)
    const first = createTestSqlite({ folder, host })
    const second = createTestSqlite({ folder, host })
    sqlites.push(first, second)
    const retried: string[] = []
    const heard = (error: unknown) => retried.push((error as Error).message)

    const [a, b] = await Promise.all([
      openVaultDatabase(first, undefined, heard),
      openVaultDatabase(second, undefined, heard),
    ])

    expect(await userVersion(a)).toBe(1)
    expect(await schemaOf(b)).toEqual(await freshSchema())
    expect(retried).toEqual([...expectedRetries])
  })

  it.each(['reads-before-lock', 'reads-in-lock'] as const)(
    'opens in both when they apply a later migration at once, on a Host that %s',
    async (host) => {
      const folder = await mkdtemp(join(tmpdir(), 'vault-db-'))
      folders.push(folder)
      const setUp = createTestSqlite({ folder, host })
      const first = createTestSqlite({ folder, host })
      const second = createTestSqlite({ folder, host })
      sqlites.push(setUp, first, second)
      await openVaultDatabase(setUp)
      const retried: string[] = []
      const heard = (error: unknown) => retried.push((error as Error).message)

      const [a, b] = await Promise.all([
        openVaultDatabase(first, NEXT_MIGRATIONS, heard),
        openVaultDatabase(second, NEXT_MIGRATIONS, heard),
      ])

      expect(await userVersion(a)).toBe(2)
      expect(await b.query('SELECT id FROM notes_pinned')).toEqual([])
      expect(retried).toEqual(
        host === 'reads-before-lock'
          ? ['CHECK constraint failed: another_process_migrated_this_database_to_2_first']
          : [],
      )
    },
  )

  it('refuses version 1 over a file that has a version, leaving it as it was', async () => {
    const db = await openVaultDatabase(sqlite())
    await db.run("INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')")
    const before = await dumpOf(db)
    const statements = [VAULT_MIGRATIONS[0]?.sql ?? []].flat()

    await expect(
      db.transaction([...statements, 'PRAGMA user_version = 1'].map((sql) => ({ sql }))),
    ).rejects.toThrow('CHECK constraint failed: another_process_set_up_this_database_first')

    expect(await dumpOf(db)).toEqual(before)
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
    expect(await applicationId(rebuilt)).toBe(VAULT_APPLICATION_ID)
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

/** A schema change a later release might make, after 0.1.0's version 1. */
const NEXT_MIGRATIONS = [
  ...VAULT_MIGRATIONS,
  {
    version: 2,
    name: 'a later release',
    sql: [
      ...versionGuard(1),
      'CREATE TABLE notes_pinned (id TEXT PRIMARY KEY)',
      'ALTER TABLE pages ADD COLUMN extra TEXT',
    ],
  },
]

async function dumpOf(db: ExtensionSqliteDatabase) {
  const tables = await db.query<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'passages_fts%' ORDER BY name",
  )
  const rows: Record<string, unknown> = {}
  for (const { name } of tables) rows[name] = await db.query(`SELECT * FROM "${name}"`)
  return {
    version: await userVersion(db),
    schema: await db.query('SELECT type, name, sql FROM sqlite_master ORDER BY type, name'),
    rows,
  }
}

describe('a database a later release migrated', () => {
  it('stays usable by the release before it, which opened it first and is still running', async () => {
    // Every Host skips a version it reads as reached without the write lock, so a running older
    // release keeps the file a newer one migrated; a later migration is additive for that reason.
    const created = sqlite()
    const older = await openVaultDatabase(created)
    await openVaultDatabase(created, NEXT_MIGRATIONS)

    await older.run("INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')")
    await older.run(
      `INSERT INTO pages (path, path_key, modified_at, created_at, size, kind, load, body)
        VALUES ('Plan.md', 'plan.md', 1, 1, 1, 'page', 'on-demand', '')`,
    )

    expect(await userVersion(older)).toBe(2)
    expect(await older.query('SELECT path, extra FROM pages')).toEqual([
      { path: 'Plan.md', extra: null },
    ])
  })

  it('takes its migrations the usual way, dropping nothing when opened again', async () => {
    const created = sqlite()
    const db = await openVaultDatabase(created, NEXT_MIGRATIONS)
    await db.run("INSERT INTO notes_pinned (id) VALUES ('n_1')")
    await db.run("INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')")
    await db.run(
      `INSERT INTO pages (path, path_key, modified_at, created_at, size, kind, load, body, extra)
        VALUES ('Plan.md', 'plan.md', 1, 1, 1, 'page', 'on-demand', '', 'kept')`,
    )
    const before = await dumpOf(db)

    const again = await openVaultDatabase(created, NEXT_MIGRATIONS)

    expect(await userVersion(again)).toBe(2)
    expect(await dumpOf(again)).toEqual(before)
    expect(await again.query('SELECT extra FROM pages')).toEqual([{ extra: 'kept' }])
  })

  it('is refused by an older version of the extension and left byte for byte as it was', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'vault-db-'))
    folders.push(folder)
    const newer = createTestSqlite({ folder })
    sqlites.push(newer)
    const db = await openVaultDatabase(newer, NEXT_MIGRATIONS)
    await db.run("INSERT INTO notes_pinned (id) VALUES ('n_1')")
    newer.closeAll()
    const before = await readFile(newer.fileOf(VAULT_DATABASE))

    const older = createTestSqlite({ folder })
    sqlites.push(older)
    const opening = openVaultDatabase(older)

    await expect(opening).rejects.toThrow(
      'This vault index was made by a newer version of Obsidian Vault Memory; update the extension.',
    )
    await expect(opening).rejects.toBeInstanceOf(NewerVaultDatabaseError)
    older.closeAll()
    expect(await readFile(newer.fileOf(VAULT_DATABASE))).toEqual(before)
  })
})

describe('the provider over a database a later release migrated', () => {
  it('is unavailable, asking for an update', async () => {
    const created = sqlite()
    await openVaultDatabase(created, NEXT_MIGRATIONS)
    let registered: MemoryProviderDefinition | undefined
    const memory = {
      registerProvider: (definition: MemoryProviderDefinition) => {
        registered = definition
        return () => undefined
      },
      notifyChanged: () => undefined,
    }

    const stop = await activate({ sdk: { memory, sqlite: created } } as never)

    expect(await registered?.getStatus?.()).toEqual({
      state: 'unavailable',
      message:
        'This vault index was made by a newer version of Obsidian Vault Memory; update the extension.',
    })
    if (typeof stop === 'function') await stop()
  })
})

/** A database a development build made, at version 3, without the release mark. */
async function developmentDatabase(created: ReturnType<typeof createTestSqlite>) {
  const db = await created.open(VAULT_DATABASE)
  for (const sql of [
    'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    'CREATE TABLE projects (project_path TEXT PRIMARY KEY, folder TEXT NOT NULL)',
    "INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')",
    "INSERT INTO meta (key, value) VALUES ('root', '/Users/me/Vault')",
    "INSERT INTO projects (project_path, folder) VALUES ('/code/app', 'app')",
    'PRAGMA user_version = 3',
  ]) {
    await db.run(sql)
  }
  return db
}

describe('building a development database again', () => {
  it('leaves the database as it was when it fails', async () => {
    const created = sqlite()
    const before = await dumpOf(await developmentDatabase(created))
    const failing = {
      open: async (name: string) => {
        const db = await created.open(name)
        const handle: ExtensionSqliteDatabase = {
          ...db,
          // The rebuild fails at its last statement, after every table was dropped and made again.
          transaction: (statements) =>
            db.transaction([...statements, { sql: 'SELECT no_such_function()' }]),
        }
        return handle
      },
    }

    await expect(openVaultDatabase(failing)).rejects.toThrow('no_such_function')

    expect(await dumpOf(await created.open(VAULT_DATABASE))).toEqual(before)
  })

  it("keeps the rebuild's failure when reading the state after it fails too", async () => {
    const created = sqlite()
    await developmentDatabase(created)
    let rebuildFailed = false
    let readFailed = false
    const failing = {
      open: async (name: string) => {
        const db = await created.open(name)
        const handle: ExtensionSqliteDatabase = {
          ...db,
          transaction: async (statements) => {
            rebuildFailed = true
            return db.transaction([...statements, { sql: 'SELECT no_such_function()' }])
          },
          get: async <Row>(sql: string, params?: ExtensionSqliteParams) => {
            // The first read of the state after the rebuild failed fails too.
            if (rebuildFailed && !readFailed) {
              readFailed = true
              throw new Error('disk I/O error')
            }
            return db.get<Row>(sql, params)
          },
        }
        return handle
      },
    }

    const error = (await openVaultDatabase(failing).catch(
      (caught: unknown) => caught,
    )) as AggregateError

    // The first try's failure holds both the rebuild's and the read's.
    const [first] = error.errors as [AggregateError]
    expect(first).toBeInstanceOf(AggregateError)
    expect(first.message).toContain('no_such_function')
    expect(first.errors.map((each: Error) => each.message)).toEqual([
      expect.stringContaining('no_such_function'),
      'disk I/O error',
    ])
  })

  it('leaves alone a database another process built again since this one looked', async () => {
    const created = sqlite()
    await developmentDatabase(created)
    let raced = false
    const racing = {
      open: async (name: string) => {
        const db = await created.open(name)
        const handle: ExtensionSqliteDatabase = {
          ...db,
          transaction: async (statements) => {
            if (!raced) {
              raced = true
              // Another process builds it again first, then indexes a page.
              const other = await openVaultDatabase(created)
              await other.run(
                `INSERT INTO pages (path, path_key, modified_at, created_at, size, kind, load, body)
                  VALUES ('Plan.md', 'plan.md', 1, 1, 1, 'page', 'on-demand', '')`,
              )
            }
            return db.transaction(statements)
          },
        }
        return handle
      },
    }

    const db = await openVaultDatabase(racing)

    expect(raced).toBe(true)
    expect(await db.query('SELECT path FROM pages')).toEqual([{ path: 'Plan.md' }])
    expect(await projectFolders(db)).toEqual(new Map([['/code/app', 'app']]))
    expect(await db.query('SELECT value FROM settings')).toEqual([{ value: '/Users/me/Vault' }])
  })
})

describe('the mark of a database a release made', () => {
  it('survives every row of meta being removed, so a later release is still refused', async () => {
    const created = sqlite()
    const db = await openVaultDatabase(created, NEXT_MIGRATIONS)
    await db.run('DELETE FROM meta')
    await db.run("INSERT INTO notes_pinned (id) VALUES ('n_1')")
    const before = await dumpOf(db)

    await expect(openVaultDatabase(created)).rejects.toBeInstanceOf(NewerVaultDatabaseError)

    expect(await dumpOf(await created.open(VAULT_DATABASE))).toEqual(before)
  })

  it('makes a database at a version above this build a newer release only when it is there', async () => {
    const created = sqlite()
    const db = await created.open(VAULT_DATABASE)
    await db.run('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    await db.run("INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')")
    await db.run('PRAGMA user_version = 7')

    // No mark: a development build's, built again.
    const rebuilt = await openVaultDatabase(created)
    expect(await userVersion(rebuilt)).toBe(1)
    expect(await rebuilt.query('SELECT value FROM settings')).toEqual([
      { value: '/Users/me/Vault' },
    ])

    // With the mark: a newer release's, refused.
    await rebuilt.run('PRAGMA user_version = 7')
    await expect(openVaultDatabase(created)).rejects.toBeInstanceOf(NewerVaultDatabaseError)
    expect(await userVersion(rebuilt)).toBe(7)
  })

  it('is missing from a database a build before it marked in meta, which is built again', async () => {
    const created = sqlite()
    const db = await created.open(VAULT_DATABASE)
    await db.transaction(
      [VAULT_MIGRATIONS[0]?.sql ?? []].flat().map((sql) => ({
        sql: sql.startsWith('PRAGMA application_id') ? 'SELECT 1' : sql,
      })),
    )
    await db.run("INSERT INTO meta (key, value) VALUES ('schema', 'vault-1')")
    await db.run("INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')")
    await db.run('PRAGMA user_version = 1')

    const rebuilt = await openVaultDatabase(created)

    expect(await applicationId(rebuilt)).toBe(VAULT_APPLICATION_ID)
    expect(await rebuilt.query('SELECT key FROM meta')).toEqual([])
    expect(await rebuilt.query('SELECT value FROM settings')).toEqual([
      { value: '/Users/me/Vault' },
    ])
  })
})

describe('a development database another process builds again while this one reads it', () => {
  it('is opened, never taken for a newer release', async () => {
    const created = sqlite()
    await developmentDatabase(created)
    let raced = false
    const racing = {
      open: async (name: string) => {
        const db = await created.open(name)
        const handle: ExtensionSqliteDatabase = {
          ...db,
          get: async <Row>(sql: string, params?: ExtensionSqliteParams) => {
            const row = await db.get<Row>(sql, params)
            if (!raced) {
              raced = true
              // Right after this process's first read, another one builds the database again.
              await openVaultDatabase(created)
            }
            return row
          },
        }
        return handle
      },
    }

    const db = await openVaultDatabase(racing)

    expect(raced).toBe(true)
    expect(await userVersion(db)).toBe(1)
    expect(await projectFolders(db)).toEqual(new Map([['/code/app', 'app']]))
  })
})

describe("0.1.0's version 1", () => {
  it('is frozen from the v0.1.0 tag on, since installed databases then have it', () => {
    // From the v0.1.0 tag on, changing version 1 breaks every database 0.1.0 made: append a
    // migration instead (docs/releasing.md). Before the tag, version 1 may still change, and this
    // hash is updated on purpose with it.
    const hash = createHash('sha256').update(JSON.stringify(VAULT_MIGRATIONS[0])).digest('hex')

    expect(VAULT_MIGRATIONS[0]?.version).toBe(1)
    expect(hash).toBe('d7622ffa0df952f26020a88d5a93c4b375f7cd1cf95c44451ae53cdc3b4c04c7')
  })

  it('is reopened as a release database while meta is empty, and after the index moves vault', async () => {
    const created = sqlite()
    const db = await openVaultDatabase(created)
    await db.run("INSERT INTO settings (key, value) VALUES ('vault', '/Users/me/Vault')")
    const index = new VaultIndex(db)
    expect(await index.useRoot('/Users/me/Vault')).toBe(true)
    const header = { version: await userVersion(db), mark: await applicationId(db) }

    await db.run(
      `INSERT INTO pages (path, path_key, modified_at, created_at, size, kind, load, body)
        VALUES ('Plan.md', 'plan.md', 1, 1, 1, 'page', 'on-demand', '')`,
    )
    expect(header).toEqual({ version: 1, mark: VAULT_APPLICATION_ID })

    // What a later change to the index might do: empty meta. The file is reopened so.
    await db.run('DELETE FROM meta')
    const again = await openVaultDatabase(created)

    // Opened as a release's database, not built again: the index and the settings stay.
    expect({ version: await userVersion(again), mark: await applicationId(again) }).toEqual(header)
    expect(await again.query('SELECT key FROM meta')).toEqual([])
    expect(await again.query('SELECT path FROM pages')).toEqual([{ path: 'Plan.md' }])
    expect(await again.query('SELECT value FROM settings')).toEqual([{ value: '/Users/me/Vault' }])

    // useRoot fills meta again for another vault, and leaves the header as it was.
    expect(await new VaultIndex(again).useRoot('/Users/me/Other vault')).toBe(true)
    expect({ version: await userVersion(again), mark: await applicationId(again) }).toEqual(header)
  })
})

/** A Host whose `migrate` fails the first `failures` times. */
function failingMigrate(created: ReturnType<typeof createTestSqlite>, failures: number) {
  let failed = 0
  return {
    open: async (name: string) => {
      const db = await created.open(name)
      const handle: ExtensionSqliteDatabase = {
        ...db,
        migrate: async (migrations) => {
          if (failed < failures) {
            failed += 1
            throw new Error(`database is locked (${String(failed)})`)
          }
          return db.migrate(migrations)
        },
      }
      return handle
    },
  }
}

describe('an open that fails once', () => {
  it('is tried again, and the first failure is reported', async () => {
    const heard: unknown[] = []

    const db = await openVaultDatabase(failingMigrate(sqlite(), 1), undefined, (error) =>
      heard.push(error),
    )

    expect(await userVersion(db)).toBe(1)
    expect(heard.map((error) => (error as Error).message)).toEqual(['database is locked (1)'])
  })

  it('keeps both failures when the second try fails too', async () => {
    const opening = openVaultDatabase(failingMigrate(sqlite(), 2))

    await expect(opening).rejects.toBeInstanceOf(AggregateError)
    const error = (await opening.catch((caught: unknown) => caught)) as AggregateError
    expect(error.message).toBe('database is locked (2)')
    expect(error.errors.map((each: Error) => each.message)).toEqual([
      'database is locked (1)',
      'database is locked (2)',
    ])
  })
})

describe('a newer release that migrates the file while this build opens it', () => {
  it('is refused when it migrated before a development rebuild ran', async () => {
    const created = sqlite()
    await developmentDatabase(created)
    let raced = false
    const racing = {
      open: async (name: string) => {
        const db = await created.open(name)
        const handle: ExtensionSqliteDatabase = {
          ...db,
          transaction: async (statements) => {
            if (!raced) {
              raced = true
              // A newer release opens the file first: it builds it again and migrates to 2.
              await openVaultDatabase(created, NEXT_MIGRATIONS)
            }
            return db.transaction(statements)
          },
        }
        return handle
      },
    }

    const retried: unknown[] = []

    await expect(
      openVaultDatabase(racing, undefined, (error) => retried.push(error)),
    ).rejects.toBeInstanceOf(NewerVaultDatabaseError)

    // The failed rebuild reads the state again and refuses at once, without trying again.
    expect(retried).toEqual([])
    expect(raced).toBe(true)
    const db = await created.open(VAULT_DATABASE)
    expect(await userVersion(db)).toBe(2)
    expect(await db.query('SELECT id FROM notes_pinned')).toEqual([])
  })

  it('is refused when it migrated after the state was read', async () => {
    const created = sqlite()
    let raced = false
    const racing = {
      open: async (name: string) => {
        const db = await created.open(name)
        const handle: ExtensionSqliteDatabase = {
          ...db,
          migrate: async (migrations) => {
            if (!raced) {
              raced = true
              await openVaultDatabase(created, NEXT_MIGRATIONS)
            }
            return db.migrate(migrations)
          },
        }
        return handle
      },
    }

    await expect(openVaultDatabase(racing)).rejects.toThrow(
      'This vault index was made by a newer version of Obsidian Vault Memory; update the extension.',
    )
    expect(raced).toBe(true)
  })
})

describe('the provider whose database open fails once', () => {
  it('logs the first failure and opens', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    let registered: MemoryProviderDefinition | undefined
    const memory = {
      registerProvider: (definition: MemoryProviderDefinition) => {
        registered = definition
        return () => undefined
      },
      notifyChanged: () => undefined,
    }
    try {
      const stop = await activate({
        sdk: { memory, sqlite: failingMigrate(sqlite(), 1) },
      } as never)

      expect(warn).toHaveBeenCalledWith(
        '[memory-obsidian] Opening the vault index failed once; trying again',
        { error: 'database is locked (1)' },
      )
      expect(await registered?.getStatus?.()).toMatchObject({ state: 'needs-setup' })
      if (typeof stop === 'function') await stop()
    } finally {
      warn.mockRestore()
    }
  })
})

describe('the provider whose database another process set up first', () => {
  it('logs the guard failure at debug, not warn, and opens', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'vault-db-'))
    folders.push(folder)
    const app = createTestSqlite({ folder, host: 'reads-before-lock' })
    let raced = false
    // The Session Host's open reads version 0; the app sets the file up before it writes.
    const sessionHost = createTestSqlite({
      folder,
      host: 'reads-before-lock',
      beforeMigrationWrite: async () => {
        if (raced) return
        raced = true
        await openVaultDatabase(app)
      },
    })
    sqlites.push(app, sessionHost)
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    const debug = spyOn(console, 'debug').mockImplementation(() => undefined)
    const memory = { registerProvider: () => () => undefined, notifyChanged: () => undefined }
    try {
      const stop = await activate({ sdk: { memory, sqlite: sessionHost } } as never)

      expect(raced).toBe(true)
      expect(debug).toHaveBeenCalledWith(
        '[memory-obsidian] Another process set up or migrated the vault index first; opening it again',
        { error: 'CHECK constraint failed: another_process_set_up_this_database_first' },
      )
      expect(warn).not.toHaveBeenCalled()
      if (typeof stop === 'function') await stop()
    } finally {
      warn.mockRestore()
      debug.mockRestore()
    }
  })
})

describe("a newer release that commits in the Host's gap before version 1 is written", () => {
  it.each([
    // This Host applies version 1 anyway: its guard fails it, and the retry reads the file as newer.
    ['reads-before-lock', ['CHECK constraint failed: another_process_set_up_this_database_first']],
    // This Host reads version 2 under the lock and applies nothing; the version it reports is newer.
    ['reads-in-lock', []],
  ] as const)(
    'is refused on a Host that %s, and the file stays at its version with its tables',
    async (host, expectedRetries) => {
      const folder = await mkdtemp(join(tmpdir(), 'vault-db-'))
      folders.push(folder)
      const newer = createTestSqlite({ folder, host })
      let raced = false
      // This build reads version 0, then the newer release migrates the file to 2 before this
      // build's migration takes the write lock.
      const older = createTestSqlite({
        folder,
        host,
        beforeMigrationWrite: async () => {
          if (raced) return
          raced = true
          const db = await openVaultDatabase(newer, NEXT_MIGRATIONS)
          await db.run("INSERT INTO notes_pinned (id) VALUES ('n_1')")
        },
      })
      sqlites.push(newer, older)
      const retried: string[] = []

      const opening = openVaultDatabase(older, undefined, (error) =>
        retried.push((error as Error).message),
      )

      await expect(opening).rejects.toBeInstanceOf(NewerVaultDatabaseError)
      expect(raced).toBe(true)
      expect(retried).toEqual([...expectedRetries])
      const db = await newer.open(VAULT_DATABASE)
      expect(await userVersion(db)).toBe(2)
      expect(await db.query('SELECT id FROM notes_pinned')).toEqual([{ id: 'n_1' }])
      // The newer release opens it again as its own.
      expect(await userVersion(await openVaultDatabase(newer, NEXT_MIGRATIONS))).toBe(2)
    },
  )
})

/** Runs the guard of the migration after `previous` on its own. */
async function guarded(db: ExtensionSqliteDatabase, previous: number) {
  return db.transaction(versionGuard(previous).map((sql) => ({ sql })))
}

describe('the guard a migration begins with', () => {
  it("for version 1 is the guard slice version 1's migration begins with", () => {
    // This compares versionGuard(0) with the first three statements of version 1; the sha256 pin
    // of version 1 ("0.1.0's version 1") is what freezes their text.
    const [createTable, insert, drop] = versionGuard(0)

    expect(createTable).toContain(
      'CONSTRAINT another_process_set_up_this_database_first CHECK (version = 0)',
    )
    expect([insert, drop]).toEqual([
      'INSERT INTO temp.version_1_guard SELECT user_version FROM pragma_user_version',
      'DROP TABLE temp.version_1_guard',
    ])
    expect([VAULT_MIGRATIONS[0]?.sql].flat().slice(0, 3)).toEqual([...versionGuard(0)])
  })

  it('lets a later migration run only on the version before it, under its own name', async () => {
    const created = sqlite()
    const db = await openVaultDatabase(created)

    // At version 1, version 2's guard passes, and version 1's (copied by mistake) would not.
    await guarded(db, 1)
    await expect(guarded(db, 0)).rejects.toThrow('another_process_set_up_this_database_first')

    await openVaultDatabase(created, NEXT_MIGRATIONS)
    const failure = await guarded(db, 1).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe(
      'CHECK constraint failed: another_process_migrated_this_database_to_2_first',
    )
    expect(isVersionGuardFailure(failure)).toBe(true)
    expect(isVersionGuardFailure(new Error('CHECK constraint failed: something_else'))).toBe(false)
    expect(await userVersion(db)).toBe(2)
  })
})

describe('an index a newer build stamps while this build empties it', () => {
  it('is left as the newer build made it, with its stamp', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'vault-db-'))
    folders.push(folder)
    const created = createTestSqlite({ folder })
    sqlites.push(created)
    const db = await openVaultDatabase(created)
    const newer = await openVaultDatabase(created)
    const newerVersion = String(INDEX_VERSION + 1)
    let stamped = false
    // Between useRoot's first look at meta and its transaction, the newer build, in the other
    // process, builds the index for the vault and stamps its INDEX_VERSION.
    const racing: ExtensionSqliteDatabase = {
      ...db,
      query: async <Row>(sql: string, params?: ExtensionSqliteParams) => {
        const rows = await db.query<Row>(sql, params)
        if (!stamped && sql.includes('FROM meta')) {
          stamped = true
          await newer.transaction([
            {
              sql: `INSERT INTO pages (path, path_key, modified_at, created_at, size, kind, load, body)
                VALUES ('Plan.md', 'plan.md', 1, 1, 1, 'page', 'on-demand', '')`,
            },
            { sql: "INSERT INTO meta (key, value) VALUES ('root', '/Users/me/Vault')" },
            {
              sql: "INSERT INTO meta (key, value) VALUES ('index_version', ?)",
              params: [newerVersion],
            },
          ])
        }
        return rows
      },
    }

    await expect(new VaultIndex(racing).useRoot('/Users/me/Vault')).rejects.toThrow(
      new NewerIndexError(INDEX_VERSION + 1),
    )

    expect(stamped).toBe(true)
    expect(await db.query('SELECT path FROM pages')).toEqual([{ path: 'Plan.md' }])
    expect(await db.query('SELECT key, value FROM meta ORDER BY key')).toEqual([
      { key: 'index_version', value: newerVersion },
      { key: 'root', value: '/Users/me/Vault' },
    ])
  })
})

describe("the test SQLite's transaction", () => {
  it("takes the write lock before its first statement, as the Host's IMMEDIATE one does", async () => {
    const folder = await mkdtemp(join(tmpdir(), 'vault-db-'))
    folders.push(folder)
    const created = createTestSqlite({ folder })
    sqlites.push(created)
    const db = await openVaultDatabase(created)
    // Another process holds the write lock.
    const other = new Database(created.fileOf(VAULT_DATABASE))
    other.run('BEGIN IMMEDIATE')
    try {
      // A deferred transaction of reads alone would run; an IMMEDIATE one cannot start.
      await expect(db.transaction([{ sql: 'SELECT 1' }])).rejects.toThrow(/locked|busy/i)
    } finally {
      other.run('ROLLBACK')
      other.close()
    }
  })
})
