/**
 * The writes the provider refuses on purpose reach OpenWaggle as `MemoryProviderRefusedError`, with
 * a reason of one line, at most 300 characters, that never holds the vault's own path.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { MemoryProviderRefusedError } from '@openwaggle/extension-sdk'
import {
  NoteGoneError,
  pageName,
  REASON_MAX_CHARACTERS,
  type RefusedWrite,
  refusalReason,
  refusing,
} from '../main/refusals.ts'
import {
  LinkedFolderError,
  NotRegularFileError,
  PageExistsError,
  PageTooLargeError,
  VAULT_PAGE_MAX_BYTES,
  VaultUnavailableError,
  vaultFileSystem,
} from '../main/vault-files.ts'
import type { VaultNote } from '../main/vault-notes.ts'
import {
  OldPageKeptError,
  PageChangedError,
  PageNotPinnedError,
  ReadOnlyPageError,
  SharedIdError,
} from '../main/vault-store.ts'
import { PagePinError } from '../shared/page-file.ts'
import { PERSONAL, SIGNAL, type TestVault, testVault, writeNote } from './support/test-vault.ts'

const vaults: TestVault[] = []
const realRename = vaultFileSystem.rename
const realLstat = vaultFileSystem.lstat
const TEA = 'OpenWaggle/Prefers tea.md'

afterEach(async () => {
  vaultFileSystem.rename = realRename
  vaultFileSystem.lstat = realLstat
  for (const vault of vaults.splice(0)) await vault.cleanup()
})

async function vaultWith() {
  const vault = await testVault()
  vaults.push(vault)
  return vault
}

/**
 * Runs `change` right before the next look at `page` ahead of a write, as a person's change in
 * the moment between the walk and the write.
 */
function beforeNextLook(page: string, change: () => Promise<void>) {
  const name = `${path.sep}My Vault${path.sep}${path.join(...page.split('/'))}`
  vaultFileSystem.lstat = async (file) => {
    if (file.endsWith(name)) {
      vaultFileSystem.lstat = realLstat
      await change()
    }
    return realLstat(file)
  }
}

/** The refusal `write` rejects with, checked to carry an error of `kind` and no vault path. */
async function refusalOf(
  vault: TestVault,
  write: Promise<unknown>,
  kind: abstract new (...args: never[]) => Error,
) {
  const error = await write.then(
    () => {
      throw new Error('The write was not refused')
    },
    (caught: unknown) => caught,
  )
  expect(error).toBeInstanceOf(MemoryProviderRefusedError)
  const refused = error as MemoryProviderRefusedError
  expect(refused.cause).toBeInstanceOf(kind)
  expect(refused.reason).not.toContain(vault.folder)
  return refused.reason
}

function heldAt(pagePath: string) {
  return { page: { path: pagePath }, note: { id: pagePath, text: 'x' } } as unknown as VaultNote
}

const LONG = `Projects/${'Very long folder name '.repeat(6)}/${'And a long page name '.repeat(6)}.md`

/** Every refusal, with a page name of ordinary length and one far longer. */
const REFUSALS: readonly [string, (name: string) => Error, RefusedWrite][] = [
  ['a page written in Obsidian, saved', (name) => new ReadOnlyPageError([heldAt(name)]), 'save'],
  [
    'pages written in Obsidian, removed',
    (name) => new ReadOnlyPageError([heldAt(name), heldAt('B.md'), heldAt('C.md')]),
    'delete',
  ],
  ['a shared note ID', (name) => new SharedIdError('n_1', [name, `${name} 1`, 'C.md']), 'save'],
  ['a page changed', (name) => new PageChangedError(name, 'removing a note'), 'delete'],
  [
    'a page that cannot be pinned',
    (name) => new PageNotPinnedError(name, true, new PagePinError('Its text is not UTF-8.')),
    'pin',
  ],
  ['a page too large', (name) => new PageTooLargeError(name), 'save'],
  ['a page that became a link', (name) => new NotRegularFileError(name), 'unpin'],
  ['a linked agent folder', (name) => new LinkedFolderError(name), 'save'],
  ['a name another program keeps taking', (name) => new PageExistsError(name), 'save'],
  ['a note gone', (name) => new NoteGoneError(name), 'pin'],
  [
    'a save whose old page changed',
    (name) =>
      new OldPageKeptError(`New/${name}`, name, {
        cause: new PageChangedError(name, 'saving a note'),
      }),
    'save',
  ],
  [
    'a save whose old page could not be removed',
    (name) => new OldPageKeptError(`New/${name}`, name, { cause: new Error('EACCES') }),
    'save',
  ],
]

describe('the reason of a refusal', () => {
  it.each(REFUSALS)('for %s is one line of at most 300 characters', (_case, made, write) => {
    for (const name of ['OpenWaggle/Prefers tea.md', LONG, `Line\nbreak/${LONG}`]) {
      const reason = refusalReason(made(name), write)

      expect(reason).toBeString()
      expect(Array.from(reason ?? '').length).toBeLessThanOrEqual(REASON_MAX_CHARACTERS)
      expect(reason).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u)
      expect(reason).toMatch(/\.$/)
    }
  })

  it('names up to two pages by their path in the vault, and counts the rest', () => {
    const error = new SharedIdError('n_1', ['OpenWaggle/Tea.md', 'OpenWaggle/Tea 1.md', 'Tea 2.md'])

    expect(refusalReason(error, 'save')).toStartWith(
      'OpenWaggle/Tea.md, OpenWaggle/Tea 1.md and 1 more carry the same note ID',
    )
  })

  it('keeps the end of a long page name, and leaves the names out when they do not fit', () => {
    expect(pageName(LONG)).toStartWith('…')
    expect(Array.from(pageName(LONG)).length).toBe(80)
    expect(pageName(LONG)).toEndWith('And a long page name .md')
    const many = new SharedIdError('n_1', [`A/${LONG}`, `B/${LONG}`, `C/${LONG}`])
    expect(refusalReason(many, 'save')).toStartWith('Pages of the vault carry the same note ID')
  })

  it('of a page changed meanwhile is the one the README quotes', async () => {
    const readme = await readFile(path.join(import.meta.dirname, '..', 'README.md'), 'utf8')
    const quoted = refusalReason(new PageChangedError('`<page>`', '…'), 'save')

    expect(readme.replaceAll(/\s+/g, ' ')).toContain(`"${quoted}"`)
  })

  it('is undefined for a failure, which OpenWaggle shows as a general message', () => {
    expect(refusalReason(new Error('EACCES: permission denied'), 'save')).toBeUndefined()
    expect(refusalReason(new PagePinError('Its text is not UTF-8.'), 'pin')).toBeUndefined()
  })
})

describe('a write the provider refuses', () => {
  it('rejects with MemoryProviderRefusedError, the error it refused as its cause', async () => {
    const changed = new PageChangedError('OpenWaggle/Prefers tea.md', 'saving a note')

    const error = await refusing('save', Promise.reject(changed)).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MemoryProviderRefusedError)
    expect((error as MemoryProviderRefusedError).reason).toBe(
      'OpenWaggle/Prefers tea.md changed in the vault while OpenWaggle was saving a note, so it was left as it is. Try again.',
    )
    expect((error as MemoryProviderRefusedError).cause).toBe(changed)
  })

  it('refuses a save into an agent folder that is a symbolic link, without the vault path', async () => {
    const vault = await vaultWith()
    await mkdir(vault.file('Elsewhere'), { recursive: true })
    await symlink(vault.file('Elsewhere'), vault.file('OpenWaggle'))

    const error = await vault
      .save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MemoryProviderRefusedError)
    expect((error as MemoryProviderRefusedError).reason).toStartWith(
      'OpenWaggle is a symbolic link or lies under one',
    )
    expect((error as MemoryProviderRefusedError).reason).not.toContain(vault.folder)
    expect(await vault.pages('Elsewhere')).toEqual([])
  })

  it('refuses the pin of a page written in a form the pin cannot change', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', '---\n{title: Travel}\n---\nWindow seat.')

    await expect(
      vault.provider.setLoad({ scope: PERSONAL, id: 'Travel.md', load: 'always', signal: SIGNAL }),
    ).rejects.toThrow(
      new MemoryProviderRefusedError(
        'Travel.md cannot be pinned. Its front matter is written in a form the pin cannot change without rewriting it, such as {…} or a list. Change "openwaggle" in Obsidian instead.',
      ),
    )
  })
})

describe('a refusal the provider reaches on its own', () => {
  it('refuses a new note when another program keeps taking each name it tries', async () => {
    const vault = await vaultWith()
    // Each time the finished page is about to take its name, another program writes there first.
    vaultFileSystem.rename = async (_from, to) => {
      await writeFile(to, 'Theirs.\n')
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
    }

    const reason = await refusalOf(
      vault,
      vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' })),
      PageExistsError,
    )

    expect(reason).toBe(
      'Another program kept taking the page name this note needs, so it was not saved. Try again in a moment.',
    )
    expect(await vault.pages('OpenWaggle')).toHaveLength(5)
  })

  it('refuses to correct a note whose page became a link', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.write('Elsewhere.md', await vault.read(TEA))
    beforeNextLook(TEA, async () => {
      await rm(vault.file(TEA))
      await symlink(vault.file('Elsewhere.md'), vault.file(TEA))
    })

    const reason = await refusalOf(
      vault,
      vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Green.' })),
      NotRegularFileError,
    )

    expect(reason).toBe(
      `${TEA} is no longer a regular file (it became a link or a folder), so OpenWaggle left it as it is.`,
    )
    expect(await vault.read('Elsewhere.md')).not.toContain('Green.')
  })

  it('refuses to correct a note whose page grew past 2 MB', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    const grown = `${await vault.read(TEA)}${'x'.repeat(VAULT_PAGE_MAX_BYTES)}\n`
    beforeNextLook(TEA, () => writeFile(vault.file(TEA), grown))

    const reason = await refusalOf(
      vault,
      vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Green.' })),
      PageTooLargeError,
    )

    expect(reason).toBe(
      `${TEA} is larger than 2 MB, so OpenWaggle does not rewrite it. Shorten it in Obsidian, then try again.`,
    )
    expect(await vault.read(TEA)).toBe(grown)
  })

  it('refuses to pin a note no longer in the vault', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.remove(TEA)

    const reason = await refusalOf(
      vault,
      vault.provider.setLoad({ scope: PERSONAL, id: 'n_1', load: 'always', signal: SIGNAL }),
      NoteGoneError,
    )

    expect(reason).toBe(
      'That note is no longer in the vault: its page was removed, renamed or left out since it was read. List or search the notes again.',
    )
    expect(await vault.pages()).toEqual([])
  })
})

describe('a write to a vault that is not usable', () => {
  it('is refused with fixed text, naming no path, when the vault folder is gone', async () => {
    const vault = await vaultWith()
    await vault.remove('')

    const reason = await refusalOf(
      vault,
      vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' })),
      VaultUnavailableError,
    )

    expect(reason).toBe(
      "The vault folder is missing, not readable or not an Obsidian vault (no .obsidian folder). Choose the vault's top folder in Settings > Memory.",
    )
    expect(reason).not.toContain('My Vault')
  })

  it('is refused when the folder has no .obsidian folder', async () => {
    const vault = await vaultWith()
    await vault.remove('.obsidian')

    const reason = await refusalOf(
      vault,
      vault.provider.delete({ scope: PERSONAL, ids: ['n_1'], signal: SIGNAL }),
      VaultUnavailableError,
    )

    expect(reason).toStartWith('The vault folder is missing, not readable or not an Obsidian vault')
  })

  it('asks for the vault folder when none is chosen', async () => {
    const vault = await vaultWith()
    await vault.settings({ vaultPath: '' })

    const reason = await refusalOf(
      vault,
      vault.provider.setLoad({ scope: PERSONAL, id: 'n_1', load: 'always', signal: SIGNAL }),
      VaultUnavailableError,
    )

    expect(reason).toBe('Choose your Obsidian vault folder in Settings > Memory.')
  })
})

describe('a write that fails', () => {
  it('stays a plain error when a folder leads out of the vault', async () => {
    const vault = await vaultWith()
    await vault.write('Projects/Trip.md', 'A page.')
    await vault.write('../Outside/Trip.md', 'Not in the vault.')
    await vault.list()
    beforeNextLook('Projects/Trip.md', async () => {
      await rm(vault.file('Projects'), { recursive: true })
      await symlink(path.join(vault.folder, 'Outside'), vault.file('Projects'))
    })

    const error = await vault.provider
      .setLoad({ scope: PERSONAL, id: 'Projects/Trip.md', load: 'always', signal: SIGNAL })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('leads outside the vault')
    expect(error).not.toBeInstanceOf(MemoryProviderRefusedError)
    expect(await vault.read('../Outside/Trip.md')).toBe('Not in the vault.')
  })
})
