import { afterEach, describe, expect, it } from 'bun:test'
import { chmod, stat } from 'node:fs/promises'
import { PERSONAL, SIGNAL, type TestVault, testVault, writeNote } from './support/test-vault.ts'

const READ_ONLY = 0o444
const MINUTES_MS = 60_000
const vaults: TestVault[] = []

async function vaultWith() {
  const vault = await testVault()
  vaults.push(vault)
  return vault
}

afterEach(async () => {
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

async function leaveBackup(vault: TestVault, path: string, original: string, writtenAt: number) {
  await vault.db.run(
    'INSERT INTO page_backup (path, content, written_at, kept) VALUES (?, ?, ?, 0)',
    [path, new TextEncoder().encode(original), writtenAt],
  )
}

async function backups(vault: TestVault) {
  return vault.db.query<{ path: string; kept: number }>('SELECT path, kept FROM page_backup')
}

describe('a backup left by a pin that could not finish (decision 24)', () => {
  it('is put back on its page by the next write, and removed', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', '---\nopenwaggle: al')
    const { mtimeMs } = await stat(vault.file('Travel.md'))
    await leaveBackup(vault, 'Travel.md', 'Window seat.\n', mtimeMs)

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe('Window seat.\n')
    expect(await backups(vault)).toEqual([])
  })

  it('is kept, and no longer stops writes, when the person changed the page since', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', 'Aisle seat, edited later.')
    const { mtimeMs } = await stat(vault.file('Travel.md'))
    await leaveBackup(vault, 'Travel.md', 'Window seat.\n', mtimeMs - 2 * MINUTES_MS)

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Prefers coffee' }))

    expect(await vault.read('Travel.md')).toBe('Aisle seat, edited later.')
    expect(await backups(vault)).toEqual([{ path: 'Travel.md', kept: 1 }])
  })

  it('is dropped when its page already holds the same bytes, or is gone', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', 'Window seat.\n')
    await leaveBackup(vault, 'Travel.md', 'Window seat.\n', Date.now())
    await leaveBackup(vault, 'Gone.md', 'Was here.\n', Date.now())

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read('Travel.md')).toBe('Window seat.\n')
    expect(await vault.exists('Gone.md')).toBe(false)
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
