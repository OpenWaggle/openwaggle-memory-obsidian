/**
 * The writes the provider refuses on purpose reach OpenWaggle as `MemoryProviderRefusedError`, with
 * a reason of one line, at most 300 characters, that never holds the vault's own path.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdir, symlink } from 'node:fs/promises'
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

afterEach(async () => {
  for (const vault of vaults.splice(0)) await vault.cleanup()
})

async function vaultWith() {
  const vault = await testVault()
  vaults.push(vault)
  return vault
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
  ['a save whose old page changed', (name) => new OldPageKeptError(`New/${name}`, name), 'save'],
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
        'Travel.md cannot be pinned. Its front matter is written in a form the pin cannot change without rewriting it, such as {…} or a list. Change openwaggle in Obsidian instead.',
      ),
    )
  })
})

describe('a write that fails', () => {
  it('stays a plain error when the vault is unavailable', async () => {
    const vault = await vaultWith()
    await vault.remove('')

    const error = await vault
      .save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(MemoryProviderRefusedError)
  })
})
