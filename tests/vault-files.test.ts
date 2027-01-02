/** New pages: put in place whole, never over another page, and watched under their own name. */
import { afterEach, describe, expect, it } from 'bun:test'
import { closeSync, constants, openSync, readSync, watch } from 'node:fs'
import { mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  NotRegularFileError,
  PageExistsError,
  putPageBytes,
  removePageFile,
  rewritePageInPlace,
  vaultFileSystem,
  writePageFile,
} from '../main/vault-files.ts'
import { type TestVault, testVault, writeNote } from './support/test-vault.ts'

const TEA = 'OpenWaggle/Prefers tea.md'
const realRename = vaultFileSystem.rename
const realLstat = vaultFileSystem.lstat
const vaults: TestVault[] = []

async function newVault() {
  const vault = await testVault()
  vaults.push(vault)
  return vault
}

function heldOpen() {
  return Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
}

afterEach(async () => {
  vaultFileSystem.rename = realRename
  vaultFileSystem.lstat = realLstat
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

describe('a new page', () => {
  it('never overwrites a page that took the name first', async () => {
    const vault = await newVault()
    await vault.write(TEA, 'Written by the person.')

    await expect(
      writePageFile(await realpath(vault.vault), TEA, 'New', 'create'),
    ).rejects.toBeInstanceOf(PageExistsError)

    expect(await vault.read(TEA)).toBe('Written by the person.')
    expect(await vault.pages()).toEqual([TEA])
  })

  it('leaves neither an empty page nor a temporary file when it cannot be put in place', async () => {
    const vault = await newVault()
    vaultFileSystem.rename = async () => {
      throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
    }

    await expect(vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))).rejects.toThrow('EIO')

    expect(await vault.pages()).toEqual([])
  })

  it('keeps what somebody wrote to it before it was in place', async () => {
    const vault = await newVault()
    vaultFileSystem.rename = async (_from, to) => {
      vaultFileSystem.rename = realRename
      await writeFile(to, 'Typed by the person.')
      throw heldOpen()
    }

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.read(TEA)).toBe('Typed by the person.')
    expect(await vault.pages()).toEqual(['OpenWaggle/Prefers tea 2.md', TEA])
  })

  it('is put in place once another program lets go of it, as on Windows', async () => {
    const vault = await newVault()
    let refusals = 2
    vaultFileSystem.rename = async (from, to) => {
      refusals -= 1
      if (refusals >= 0) throw heldOpen()
      await realRename(from, to)
    }

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.pages()).toEqual([TEA])
    expect(await vault.read(TEA)).toContain('Prefers tea\n')
  })

  it('leaves nothing behind when the other program never lets go', async () => {
    const vault = await newVault()
    vaultFileSystem.rename = async () => {
      throw heldOpen()
    }

    await expect(vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))).rejects.toThrow('EPERM')

    expect(await vault.pages()).toEqual([])
  })

  // On macOS a page made through a hard link reports no change when it is removed, so Obsidian
  // kept showing pages OpenWaggle had deleted.
  it('reports its removal under its own name to a watcher', async () => {
    const vault = await newVault()
    const root = await realpath(vault.vault)
    await writePageFile(root, TEA, 'Tea', 'create')
    await sleep(500)
    const changed = new Set<string>()
    const watcher = watch(root, { recursive: true }, (_event, file) => {
      if (file !== null) changed.add(file.split(path.sep).join('/'))
    })
    try {
      await sleep(300)
      changed.clear()
      await removePageFile(root, TEA)
      for (let tries = 0; tries < 50 && !changed.has(TEA); tries += 1) await sleep(100)
      expect([...changed]).toContain(TEA)
    } finally {
      watcher.close()
      await rm(path.join(root, TEA), { force: true })
    }
  })
})

/** A link to a file outside the vault takes the page's place right after the look at it. */
async function linkedAfterTheLook(vault: TestVault) {
  const outside = path.join(vault.folder, 'outside.md')
  await writeFile(outside, 'Outside the vault.')
  await vault.write('Travel.md', 'Window seat.')
  vaultFileSystem.lstat = async (file) => {
    const info = await realLstat(file)
    if (file.endsWith(`${path.sep}Travel.md`)) {
      vaultFileSystem.lstat = realLstat
      await rm(file)
      await symlink(outside, file)
    }
    return info
  }
  return outside
}

describe.skipIf(process.platform === 'win32')('a page rewritten in place', () => {
  it.each([
    [
      'rewritePageInPlace',
      (root: string) => rewritePageInPlace(root, 'Travel.md', 'Pinned.', false),
    ],
    [
      'putPageBytes',
      (root: string) => putPageBytes(root, 'Travel.md', new TextEncoder().encode('Put back.')),
    ],
  ])('by %s never writes through a link that took its place', async (_name, write) => {
    const vault = await newVault()
    const root = await realpath(vault.vault)
    const outside = await linkedAfterTheLook(vault)

    await expect(write(root)).rejects.toBeInstanceOf(NotRegularFileError)
    expect(await readFile(outside, 'utf8')).toBe('Outside the vault.')
  })

  it('is false, and creates nothing, when the page went after the look', async () => {
    const vault = await newVault()
    const root = await realpath(vault.vault)
    await vault.write('Travel.md', 'Window seat.')
    vaultFileSystem.lstat = async (file) => {
      const info = await realLstat(file)
      vaultFileSystem.lstat = realLstat
      await rm(file)
      return info
    }

    expect(await rewritePageInPlace(root, 'Travel.md', 'Pinned.', false)).toBe(false)
    expect(await vault.exists('Travel.md')).toBe(false)
  })

  it('keeps the same file, writing the new text over the old', async () => {
    const vault = await newVault()
    const root = await realpath(vault.vault)
    await vault.write('Travel.md', 'A much longer text than what replaces it.')

    expect(await rewritePageInPlace(root, 'Travel.md', 'Short.', true)).toBe(true)
    expect(await vault.read('Travel.md')).toBe('\uFEFFShort.')
  })
})

/** `plant` puts something else at the page's path right after the look at it. */
function afterTheLook(plant: (file: string) => Promise<void>) {
  vaultFileSystem.lstat = async (file) => {
    const info = await realLstat(file)
    if (file.endsWith(`${path.sep}Travel.md`)) {
      vaultFileSystem.lstat = realLstat
      await rm(file)
      await plant(file)
    }
    return info
  }
}

function makeFifo(file: string) {
  const made = Bun.spawnSync(['mkfifo', file])
  if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr.toString()}`)
}

describe.skipIf(process.platform === 'win32')(
  'a page rewritten in place that is no file now',
  () => {
    it('is refused when a folder took its place', async () => {
      const vault = await newVault()
      await vault.write('Travel.md', 'Window seat.')
      afterTheLook((file) => mkdir(file))

      await expect(
        rewritePageInPlace(await realpath(vault.vault), 'Travel.md', 'Pinned.', false),
      ).rejects.toBeInstanceOf(NotRegularFileError)
    })

    it('is refused, without waiting, when a pipe no one reads took its place', async () => {
      const vault = await newVault()
      await vault.write('Travel.md', 'Window seat.')
      afterTheLook(async (file) => makeFifo(file))

      await expect(
        putPageBytes(await realpath(vault.vault), 'Travel.md', new TextEncoder().encode('Back.')),
      ).rejects.toBeInstanceOf(NotRegularFileError)
    })

    it('is refused when a pipe another program reads took its place, writing nothing to it', async () => {
      const vault = await newVault()
      await vault.write('Travel.md', 'Window seat.')
      let reader: number | undefined
      afterTheLook(async (file) => {
        makeFifo(file)
        reader = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
      })

      try {
        await expect(
          rewritePageInPlace(await realpath(vault.vault), 'Travel.md', 'Pinned.', false),
        ).rejects.toBeInstanceOf(NotRegularFileError)
        if (reader === undefined) throw new Error('No reader')
        expect(readSync(reader, Buffer.alloc(16))).toBe(0)
      } finally {
        if (reader !== undefined) closeSync(reader)
      }
    })
  },
)
