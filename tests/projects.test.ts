/** Each project's folder under `Projects/`, claimed once, even by two processes at once. */
import { afterEach, describe, expect, it } from 'bun:test'
import { ensureProjectFolder, projectFolders } from '../main/projects.ts'
import { openVaultDatabase, VAULT_DATABASE, VAULT_MIGRATIONS } from '../shared/database.ts'
import { createTestSqlite } from './support/test-sqlite.ts'

const sqlites: ReturnType<typeof createTestSqlite>[] = []

function sqlite() {
  const created = createTestSqlite()
  sqlites.push(created)
  return created
}

afterEach(() => {
  for (const created of sqlites.splice(0)) created.closeAll()
})

describe('project folders', () => {
  it('gives two projects claiming the same name at once two folders', async () => {
    const shared = sqlite()
    const [first, second] = await Promise.all([
      openVaultDatabase(shared),
      openVaultDatabase(shared),
    ])
    if (first === undefined || second === undefined) throw new Error('No database')

    await Promise.all([
      ensureProjectFolder(first, '/code/app'),
      ensureProjectFolder(second, '/work/app'),
    ])

    const folders = [...(await projectFolders(first)).values()].toSorted()
    expect(folders).toEqual(['app', 'app 2'])
  })

  it('refuses a second project in a folder whatever its letter case or Unicode form', async () => {
    const db = await openVaultDatabase(sqlite())
    await db.run('INSERT INTO projects (project_path, folder, folder_key) VALUES (?, ?, ?)', [
      '/code/R\u00e9union',
      'R\u00e9union',
      'r\u00e9union',
    ])

    await expect(
      db.run('INSERT INTO projects (project_path, folder, folder_key) VALUES (?, ?, ?)', [
        '/work/re\u0301union',
        'RE\u0301UNION',
        'r\u00e9union',
      ]),
    ).rejects.toThrow()
    expect(await ensureProjectFolder(db, '/work/R\u00e9union')).toEqual(
      new Map([
        ['/code/R\u00e9union', 'R\u00e9union'],
        ['/work/R\u00e9union', 'R\u00e9union 2'],
      ]),
    )
  })

  it('keeps the first of two projects that raced to one folder before (migration 5)', async () => {
    const db = await sqlite().open(VAULT_DATABASE)
    await db.migrate(VAULT_MIGRATIONS.filter((migration) => migration.version < 5))
    await db.run("INSERT INTO projects (project_path, folder) VALUES ('/code/app', 'app 2')")
    await db.run("INSERT INTO projects (project_path, folder) VALUES ('/work/app', 'App 2')")

    await db.migrate(VAULT_MIGRATIONS)

    expect(await projectFolders(db)).toEqual(new Map([['/code/app', 'app 2']]))
  })
})
