/** Writing pages on a file system without hard links (exFAT, FAT, some network and cloud mounts). */
import { afterEach, describe, expect, it } from 'bun:test'
import { realpath } from 'node:fs/promises'
import { PageExistsError, vaultFileSystem, writePageFile } from '../main/vault-files.ts'
import { type TestVault, testVault, writeNote } from './support/test-vault.ts'

const realLink = vaultFileSystem.link
const vaults: TestVault[] = []

async function vaultWithoutHardLinks(code: string) {
  vaultFileSystem.link = async () => {
    throw Object.assign(new Error(`${code}: operation not permitted, link`), { code })
  }
  const vault = await testVault()
  vaults.push(vault)
  return vault
}

afterEach(async () => {
  vaultFileSystem.link = realLink
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

describe('new pages on a file system without hard links', () => {
  it.each(['EPERM', 'ENOTSUP', 'EXDEV'])(
    'are created exclusively when link fails with %s, leaving no temporary file',
    async (code) => {
      const vault = await vaultWithoutHardLinks(code)

      await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Earl Grey.' }))
      await vault.save(writeNote({ id: 'n_2', text: 'Prefers tea' }))

      expect(await vault.pages()).toEqual([
        'OpenWaggle/Prefers tea 2.md',
        'OpenWaggle/Prefers tea.md',
      ])
      expect(await vault.read('OpenWaggle/Prefers tea.md')).toContain('Prefers tea\n\nEarl Grey.\n')
      expect((await vault.list()).map((note) => note.id).toSorted()).toEqual(['n_1', 'n_2'])
    },
  )

  it('never overwrite a page that took the name first', async () => {
    const vault = await vaultWithoutHardLinks('EPERM')
    await vault.write('OpenWaggle/Prefers tea.md', 'Written by the person.')

    await expect(
      writePageFile(await realpath(vault.vault), 'OpenWaggle/Prefers tea.md', 'New', 'create'),
    ).rejects.toBeInstanceOf(PageExistsError)

    expect(await vault.read('OpenWaggle/Prefers tea.md')).toBe('Written by the person.')
    expect(await vault.pages()).toEqual(['OpenWaggle/Prefers tea.md'])
  })

  it('still fail on any other link error', async () => {
    const vault = await vaultWithoutHardLinks('EIO')

    await expect(vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))).rejects.toThrow('EIO')
    expect(await vault.pages()).toEqual([])
  })
})
