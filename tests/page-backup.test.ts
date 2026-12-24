import { afterEach, describe, expect, it } from 'bun:test'
import { chmod, readFile, realpath, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { rewriteUserPage } from '../main/page-backup.ts'
import { PagePinError } from '../shared/page-file.ts'
import { VAULT_DATABASE, VAULT_MIGRATIONS } from '../shared/database.ts'
import { createTestSqlite } from './support/test-sqlite.ts'
import { PERSONAL, SIGNAL, type TestVault, testVault, writeNote } from './support/test-vault.ts'

const READ_ONLY = 0o444
const SECOND_MS = 1_000
const MINUTE_MS = 60_000
const YEAR_MS = 365 * 24 * 60 * MINUTE_MS
const PINNED = '---\nopenwaggle: always\n---\nWindow seat.\n'
const ORIGINAL = 'Window seat.\n'
const vaults: TestVault[] = []

/** A vault whose clock reads `now()`, a minute after the pages' real modification times. */
async function vaultWith(now: () => number = () => Date.now() + MINUTE_MS) {
  const vault = await testVault({ now })
  vaults.push(vault)
  return vault
}

afterEach(async () => {
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

const encoder = new TextEncoder()

async function leaveBackup(
  vault: TestVault,
  path: string,
  backup: {
    readonly writtenAt: number
    readonly original?: string
    readonly intended?: string | null
    readonly root?: string
  },
) {
  const intended = backup.intended === undefined ? PINNED : backup.intended
  await vault.db.run(
    `INSERT INTO page_backup (root, path, content, intended, written_at, kept)
      VALUES (?, ?, ?, ?, ?, 0)`,
    [
      backup.root ?? (await realpath(vault.vault)),
      path,
      encoder.encode(backup.original ?? ORIGINAL),
      intended === null ? null : encoder.encode(intended),
      backup.writtenAt,
    ],
  )
}

async function backups(vault: TestVault) {
  return vault.db.query<{ path: string; kept: number }>('SELECT path, kept FROM page_backup')
}

/** Writes a page and returns its modification time. */
async function pageAt(vault: TestVault, path: string, content: string) {
  await vault.write(path, content)
  return (await stat(vault.file(path))).mtimeMs
}

describe('a backup left by a pin that could not finish (decision 24)', () => {
  it('is put back over what the interrupted write left, and removed', async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', '---\nopenwaggle: al')
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified - 10 })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe(ORIGINAL)
    expect(await backups(vault)).toEqual([])
  })

  it('is put back over an emptied page, for a backup kept before the intended bytes were', async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', '')
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified, intended: null })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe(ORIGINAL)
  })

  it('is put back before a list or a search shows the page', async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', '---\nopenwaggle: al')
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified - 10 })

    const [note] = await vault.list()

    expect(note).toMatchObject({ id: 'Travel.md', details: 'Window seat.' })
    expect(await vault.read('Travel.md')).toBe(ORIGINAL)
    expect((await vault.search('window')).map((result) => result.note.id)).toEqual(['Travel.md'])
    expect(await backups(vault)).toEqual([])
  })

  it('is put back over what a failed put-back of itself left', async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', 'Window ')
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified - 10 })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe(ORIGINAL)
    expect(await backups(vault)).toEqual([])
  })

  it('is dropped when the page holds what the write meant to write', async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', PINNED)
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe(PINNED)
    expect(await backups(vault)).toEqual([])
  })

  it('is kept, and no longer stops writes, when the person changed the page later', async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', 'Aisle seat, edited later.')
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified - 2 * MINUTE_MS })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Prefers coffee' }))

    expect(await vault.read('Travel.md')).toBe('Aisle seat, edited later.')
    expect(await backups(vault)).toEqual([{ path: 'Travel.md', kept: 1 }])
  })

  it('is kept when the person changed the page seconds after the failed write', async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', 'Aisle seat, edited at once.')
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified - SECOND_MS })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe('Aisle seat, edited at once.')
    expect(await backups(vault)).toEqual([{ path: 'Travel.md', kept: 1 }])
  })

  it('is never put back on a page last modified before the backup was taken', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', '---\nopenwaggle: al')
    const yearAgo = new Date(Date.now() - YEAR_MS)
    await utimes(vault.file('Travel.md'), yearAgo, yearAgo)
    await leaveBackup(vault, 'Travel.md', { writtenAt: Date.now() - MINUTE_MS, intended: null })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe('---\nopenwaggle: al')
    expect(await backups(vault)).toEqual([{ path: 'Travel.md', kept: 1 }])
  })

  it("is never put back on another vault's page with the same path, and is dropped", async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', '---\nopenwaggle: al')
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified, root: '/another/vault' })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe('---\nopenwaggle: al')
    expect(await backups(vault)).toEqual([])
  })

  it('is left alone while it may belong to a write still running in another process', async () => {
    const vault = await vaultWith(() => Date.now())
    await pageAt(vault, 'Travel.md', '---\nopenwaggle: al')
    await leaveBackup(vault, 'Travel.md', { writtenAt: Date.now() - 5 * SECOND_MS })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe('---\nopenwaggle: al')
    expect(await backups(vault)).toEqual([{ path: 'Travel.md', kept: 0 }])
  })

  it('is dropped when its page already holds the same bytes, or is gone', async () => {
    const vault = await vaultWith()
    const modified = await pageAt(vault, 'Travel.md', ORIGINAL)
    await leaveBackup(vault, 'Travel.md', { writtenAt: modified })
    await leaveBackup(vault, 'Gone.md', { writtenAt: modified })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe(ORIGINAL)
    expect(await vault.exists('Gone.md')).toBe(false)
    expect(await backups(vault)).toEqual([])
  })
})

describe('a backup that cannot be settled', () => {
  it('is kept, and never blocks writes, when its page became a link', async () => {
    const vault = await vaultWith()
    await writeFile(join(vault.folder, 'Outside.md'), 'Outside the vault')
    await symlink(join(vault.folder, 'Outside.md'), vault.file('Link.md'))
    await leaveBackup(vault, 'Link.md', { writtenAt: Date.now() - MINUTE_MS })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Prefers coffee' }))

    expect((await vault.list()).map((note) => note.id).toSorted()).toEqual(['n_1', 'n_2'])
    expect(await backups(vault)).toEqual([{ path: 'Link.md', kept: 1 }])
    expect(await readFile(join(vault.folder, 'Outside.md'), 'utf8')).toBe('Outside the vault')
  })
})

describe('a vault switch', () => {
  it("drops the old vault's backups", async () => {
    const vault = await vaultWith()
    const other = await vaultWith()
    await vault.list()
    await leaveBackup(vault, 'Travel.md', { writtenAt: Date.now() })
    await vault.settings({ vaultPath: other.vault })

    await vault.list()

    expect(await backups(vault)).toEqual([])
  })
})

describe('a pin while another write to the page may be running', () => {
  it('is refused, and the unsettled backup keeps the original', async () => {
    const vault = await vaultWith(() => Date.now())
    await pageAt(vault, 'Travel.md', '---\nopenwaggle: al')
    await leaveBackup(vault, 'Travel.md', { writtenAt: Date.now() - 5 * SECOND_MS })

    await expect(
      vault.provider.setLoad({ scope: PERSONAL, id: 'Travel.md', load: 'always', signal: SIGNAL }),
    ).rejects.toThrow('Travel.md cannot be pinned. Another write to this page is in progress.')

    expect(await vault.read('Travel.md')).toBe('---\nopenwaggle: al')
    const [row] = await vault.db.query<{ content: Uint8Array; kept: number }>(
      'SELECT content, kept FROM page_backup',
    )
    expect(new TextDecoder().decode(row?.content)).toBe(ORIGINAL)
    expect(row?.kept).toBe(0)
  })
})

describe('a page that changes while the pin is prepared', () => {
  it('is left with the change, the pin refused and no backup kept', async () => {
    const vault = await vaultWith()
    await pageAt(vault, 'Travel.md', ORIGINAL)
    const root = await realpath(vault.vault)

    await expect(
      rewriteUserPage({
        db: vault.db,
        root,
        path: 'Travel.md',
        now: Date.now(),
        edit: (content) => {
          // Obsidian saves the page between the read and the write.
          writeFileSync(vault.file('Travel.md'), 'Window seat, and an aisle on trains.\n')
          return `---\nopenwaggle: always\n---\n${content}`
        },
      }),
    ).rejects.toThrow(PagePinError)

    expect(await vault.read('Travel.md')).toBe('Window seat, and an aisle on trains.\n')
    expect(await backups(vault)).toEqual([])
  })
})

describe('a page the pin cannot write', () => {
  it('reports the failure, leaves the page as it was and keeps no backup', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', 'Window seat.\n')
    await chmod(vault.file('Travel.md'), READ_ONLY)

    await expect(
      vault.provider.setLoad({ scope: PERSONAL, id: 'Travel.md', load: 'always', signal: SIGNAL }),
    ).rejects.toThrow()

    expect(await vault.read('Travel.md')).toBe('Window seat.\n')
    expect(await backups(vault)).toEqual([])
  })
})

describe('a backup kept before backups had a vault (migration 2)', () => {
  it('belongs to the vault the index was built from', async () => {
    const sqlite = createTestSqlite()
    const db = await sqlite.open(VAULT_DATABASE)
    await db.migrate(VAULT_MIGRATIONS.filter((migration) => migration.version === 1))
    await db.run("INSERT INTO meta (key, value) VALUES ('root', '/Users/me/Vault')")
    await db.run('INSERT INTO page_backup (path, content, written_at, kept) VALUES (?, ?, ?, 0)', [
      'Travel.md',
      encoder.encode(ORIGINAL),
      1,
    ])

    await db.migrate(VAULT_MIGRATIONS)

    expect(
      await db.query('SELECT root, path, intended, written_at, kept FROM page_backup'),
    ).toEqual([
      { root: '/Users/me/Vault', path: 'Travel.md', intended: null, written_at: 1, kept: 0 },
    ])
    sqlite.closeAll()
  })
})

describe('the index built before paths were compared in composed form (migration 4)', () => {
  it('is emptied, so the next operation builds it again, and the backups stay', async () => {
    const sqlite = createTestSqlite()
    const db = await sqlite.open(VAULT_DATABASE)
    await db.migrate(VAULT_MIGRATIONS.filter((migration) => migration.version < 4))
    await db.run("INSERT INTO meta (key, value) VALUES ('root', '/Users/me/Vault')")
    await db.run(
      `INSERT INTO pages (path, path_key, modified_at, created_at, size, kind, load, body)
        VALUES ('Re\u0301unions/Plan.md', 're\u0301unions/plan.md', 1, 1, 1, 'page', 'on-demand', '')`,
    )
    await db.run(
      'INSERT INTO page_backup (root, path, content, written_at, kept) VALUES (?, ?, ?, ?, 1)',
      ['/Users/me/Vault', 'Travel.md', encoder.encode(ORIGINAL), 1],
    )

    await db.migrate(VAULT_MIGRATIONS)

    expect(await db.query('SELECT path FROM pages')).toEqual([])
    expect(await db.query("SELECT value FROM meta WHERE key = 'root'")).toEqual([])
    expect(await db.query('SELECT path FROM page_backup')).toEqual([{ path: 'Travel.md' }])
    sqlite.closeAll()
  })
})
