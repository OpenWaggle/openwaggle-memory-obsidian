/**
 * Writes and reads against pages that changed since the vault was last walked or indexed: the
 * person's edit in Obsidian, a sync tool's, or a copy Obsidian made (review round 2). A watcher
 * that never reports stands for one that missed a change on a synced folder.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { readFile, realpath, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { MemoryProviderRefusedError, type MemoryProviderScope } from '@openwaggle/extension-sdk'
import { readPageFile, vaultFileSystem } from '../main/vault-files.ts'
import { refusalReason } from '../main/refusals.ts'
import { VaultIndex } from '../main/vault-index.ts'
import { sharedNoteIds, vaultNotes } from '../main/vault-notes.ts'
import {
  deleteAgentNotes,
  OldPageKeptError,
  PageChangedError,
  saveAgentNote,
  setNoteLoad,
  type StoreContext,
} from '../main/vault-store.ts'
import type { VaultLogger } from '../main/vault-refresh.ts'
import type { WatchVault } from '../main/vault-watch.ts'
import { vaultLayout } from '../shared/layout.ts'
import { DEFAULT_SETTINGS } from '../shared/settings.ts'
import { PERSONAL, SIGNAL, type TestVault, testVault, writeNote } from './support/test-vault.ts'

const QUIET_WATCH: WatchVault = () => ({ close: () => {} })
const PROJECT: MemoryProviderScope = { kind: 'project', projectPath: '/code/app' }
const TEA = 'OpenWaggle/Prefers tea.md'
/** The name Obsidian's Make a copy gives. */
const COPY = 'OpenWaggle/Prefers tea 1.md'
const realRename = vaultFileSystem.rename
const realLstat = vaultFileSystem.lstat
const vaults: TestVault[] = []

async function quietVault(logger?: VaultLogger) {
  const vault = await testVault({
    watch: QUIET_WATCH,
    now: () => Date.now(),
    ...(logger === undefined ? {} : { logger }),
  })
  vaults.push(vault)
  return vault
}

afterEach(async () => {
  vaultFileSystem.rename = realRename
  vaultFileSystem.lstat = realLstat
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

/** What the store gets for Personal notes, from the index as the last walk left it. */
async function storeAsWalked(vault: TestVault, scope: MemoryProviderScope = PERSONAL) {
  const pages = await new VaultIndex(vault.db).readablePages()
  const noteContext = { layout: vaultLayout(DEFAULT_SETTINGS), vaultName: 'My Vault' }
  const context: StoreContext = {
    root: await realpath(vault.vault),
    db: vault.db,
    agentFolder: 'OpenWaggle',
    notes: vaultNotes(pages, noteContext, scope),
    shared: sharedNoteIds(pages, noteContext, scope),
    now: Date.now(),
  }
  return context
}

/** Whether `file`, as the store looks at it under the vault's real path, is the page `page`. */
function isPage(file: string, page: string) {
  return file.endsWith(`${path.sep}My Vault${path.sep}${path.join(...page.split('/'))}`)
}

/** A logger that keeps what it is told. */
function keptLogger() {
  const warnings: { readonly message: string; readonly details: unknown }[] = []
  const logger: VaultLogger = {
    warn: (message, details) => warnings.push({ message, details }),
    debug: () => undefined,
  }
  return { logger, warnings }
}

function accessDenied() {
  return Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' })
}

/** Runs `change` right after the next new page is put in place, as a person's edit then. */
function afterNextNewPage(change: () => Promise<void>) {
  vaultFileSystem.rename = async (from, to) => {
    vaultFileSystem.rename = realRename
    await realRename(from, to)
    await change()
  }
}

describe('a write after a change the watcher missed', () => {
  it('keeps a page the person took over, removing memory-id, when the agent removes the note', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.list()
    const mine = '---\ntags: [mine]\n---\nMy own essay, written over the agent page.\n'
    await vault.write(TEA, mine)

    const removed = await vault.provider.delete({ scope: PERSONAL, ids: ['n_1'], signal: SIGNAL })

    expect(removed.deleted).toEqual([])
    expect(await vault.read(TEA)).toBe(mine)
  })

  it('keeps a page the person took over when the agent corrects or replaces the note', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.list()
    const mine = '# My page\nI rewrote this myself.\n'
    await vault.write(TEA, mine)

    // The correction finds no page of n_1 now, so it writes a new one, which n_2 then replaces.
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers coffee' }))
    expect(await vault.read(TEA)).toBe(mine)
    await vault.save(writeNote({ id: 'n_2', text: 'Prefers tea' }), { replaces: ['n_1'] })

    expect(await vault.pages()).toEqual(['OpenWaggle/Prefers tea 2.md', TEA])
    expect(await vault.read(TEA)).toBe(mine)
  })

  it('pins the agent page from its text now, keeping a paragraph the person added', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Earl Grey.' }))
    await vault.list()
    await vault.write(TEA, `${await vault.read(TEA)}\nMy added paragraph.\n`)

    await vault.provider.setLoad({ scope: PERSONAL, id: 'n_1', load: 'always', signal: SIGNAL })

    const page = await vault.read(TEA)
    expect(page).toContain('openwaggle: always')
    expect(page).toContain('My added paragraph.')
  })

  it('never pins a page the person marked openwaggle: never since', async () => {
    const vault = await quietVault()
    await vault.write('Diary/a.md', 'A plain page.')
    await vault.list()
    const never = '---\nopenwaggle: never\n---\nNow private.\n'
    await vault.write('Diary/a.md', never)

    await expect(
      vault.provider.setLoad({ scope: PERSONAL, id: 'Diary/a.md', load: 'always', signal: SIGNAL }),
    ).rejects.toThrow()
    expect(await vault.read('Diary/a.md')).toBe(never)
  })
})

describe('a page that changes between the walk and the write', () => {
  it.each([
    ['its text changed', (page: string) => `${page}\nMy added paragraph.\n`],
    ['its memory-id is gone', () => '---\ntags: [mine]\n---\nMine now.\n'],
    ['its header no longer parses', (page: string) => page.replace('---\n', '---\ntags: [a\n')],
    ['it is marked never', (page: string) => page.replace('---\n', '---\nopenwaggle: never\n')],
  ])('is left as it is when %s, for a correction, a removal or a pin', async (_case, edit) => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    const store = await storeAsWalked(vault)
    const edited = edit(await vault.read(TEA))
    await vault.write(TEA, edited)

    for (const write of [
      () =>
        saveAgentNote(
          store,
          writeNote({ id: 'n_1', text: 'Prefers tea', details: 'x' }),
          [],
          undefined,
        ),
      () => saveAgentNote(store, writeNote({ id: 'n_1', text: 'Prefers coffee' }), [], undefined),
      () => deleteAgentNotes(store, ['n_1']),
      () => setNoteLoad(store, 'n_1', 'always'),
    ]) {
      await expect(write()).rejects.toThrow(`${TEA} changed while OpenWaggle was`)
    }
    expect(await vault.pages()).toEqual([TEA])
    expect(await vault.read(TEA)).toBe(edited)
  })

  it('answers with the notes it removed when a later page changes after the check', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Likes milk' }))
    await vault.list()
    const pages = [TEA, 'OpenWaggle/Likes milk.md']
    const before = new Map(
      await Promise.all(pages.map(async (page) => [page, await vault.read(page)] as const)),
    )
    // Once the first page is gone, the person edits the second, which was already checked.
    let editedPage: string | undefined
    vaultFileSystem.lstat = async (file) => {
      const page = pages.find((held) => isPage(file, held))
      const other = pages.find((held) => held !== page)
      if (page !== undefined && other !== undefined && !(await vault.exists(other))) {
        vaultFileSystem.lstat = realLstat
        editedPage = page
        await writeFile(file, `${before.get(page)}\nMine.\n`)
      }
      return realLstat(file)
    }

    const result = await vault.provider.delete({
      scope: PERSONAL,
      ids: ['n_1', 'n_2'],
      signal: SIGNAL,
    })

    // Not refused: a refusal tells the Host nothing changed, and one note is gone.
    if (editedPage === undefined) throw new Error('No page was edited')
    expect(result.deleted).toEqual([editedPage === TEA ? 'n_2' : 'n_1'])
    expect(await vault.pages()).toEqual([editedPage])
    expect(await vault.read(editedPage)).toBe(`${before.get(editedPage)}\nMine.\n`)
  })

  it('is refused when the only page it would remove changed after the check', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.list()
    const edited = `${await vault.read(TEA)}\nMine.\n`
    let looks = 0
    vaultFileSystem.lstat = async (file) => {
      // The check reads the page twice; the edit lands before the removal's own look.
      if (isPage(file, TEA) && (looks += 1) === 3) await writeFile(file, edited)
      return realLstat(file)
    }

    await expect(
      vault.provider.delete({ scope: PERSONAL, ids: ['n_1'], signal: SIGNAL }),
    ).rejects.toThrow(`${TEA} changed in the vault while OpenWaggle was removing a note`)
    expect(await vault.read(TEA)).toBe(edited)
  })

  it('writes nothing when the page is gone', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    const store = await storeAsWalked(vault)
    await vault.remove(TEA)

    await expect(
      saveAgentNote(store, writeNote({ id: 'n_1', text: 'Prefers tea' }), [], undefined),
    ).rejects.toThrow(PageChangedError)
    expect(await vault.pages()).toEqual([])
  })

  it('writes nothing when a replaced page or the page moved from changed', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    const store = await storeAsWalked(vault)
    const [held] = store.notes
    const edited = `${await vault.read(TEA)}\nMine.\n`
    await vault.write(TEA, edited)

    await expect(
      saveAgentNote(store, writeNote({ id: 'n_2', text: 'Prefers tea' }), ['n_1'], undefined),
    ).rejects.toThrow(PageChangedError)
    const project = {
      ...store,
      agentFolder: 'OpenWaggle/Projects/app',
      notes: [],
      shared: new Map(),
    }
    await expect(
      saveAgentNote(project, writeNote({ id: 'n_1', text: 'Prefers tea' }), [], held),
    ).rejects.toThrow(PageChangedError)
    expect(await vault.pages()).toEqual([TEA])
    expect(await vault.read(TEA)).toBe(edited)
  })

  it('keeps a replaced page that changed after the new note was written, and does not report it replaced', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    const store = await storeAsWalked(vault)
    const edited = `${await vault.read(TEA)}\nMine.\n`
    afterNextNewPage(() => writeFile(vault.file(TEA), edited))

    const outcome = await saveAgentNote(
      store,
      writeNote({ id: 'n_2', text: 'Prefers green tea' }),
      ['n_1'],
      undefined,
    )

    expect(outcome.replaced).toEqual([])
    expect(await vault.read(TEA)).toBe(edited)
    expect(await vault.pages()).toEqual(['OpenWaggle/Prefers green tea.md', TEA])
  })

  it.each([
    ['a renamed note', 'OpenWaggle', 'Prefers coffee', 'OpenWaggle/Prefers coffee.md', false],
    [
      'a moved note',
      'OpenWaggle/Projects/app',
      'Prefers tea',
      'OpenWaggle/Projects/app/Prefers tea.md',
      true,
    ],
  ])(
    'keeps the old page of %s when it changed after the new page was written, and removes the new one',
    async (_case, agentFolder, text, written, moves) => {
      const vault = await quietVault()
      await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
      const store = await storeAsWalked(vault)
      const [held] = store.notes
      const target = moves ? { ...store, agentFolder, notes: [], shared: new Map() } : store
      const edited = `${await vault.read(TEA)}\nMine.\n`
      afterNextNewPage(() => writeFile(vault.file(TEA), edited))

      await expect(
        saveAgentNote(target, writeNote({ id: 'n_1', text }), [], moves ? held : undefined),
      ).rejects.toThrow(`${TEA} changed while OpenWaggle was saving a note`)
      expect(await vault.read(TEA)).toBe(edited)
      expect(await vault.exists(written)).toBe(false)
      // With one page carrying the ID, trying again works.
      await vault.save(writeNote({ id: 'n_1', text: 'Prefers coffee' }))
      expect(await vault.pages()).toEqual(['OpenWaggle/Prefers coffee.md'])
    },
  )

  it('never removes a page the note already had where it moves', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    const here = 'OpenWaggle/Projects/app/Prefers tea.md'
    await vault.write(here, await vault.read(TEA))
    await vault.save(writeNote({ id: 'n_2', text: 'Likes milk' })) // Walks the vault again.
    const pages = await new VaultIndex(vault.db).readablePages()
    const noteContext = { layout: vaultLayout(DEFAULT_SETTINGS), vaultName: 'My Vault' }
    const personal = vaultNotes(pages, noteContext, PERSONAL).find((held) => held.page.path === TEA)
    const page = pages.find((indexed) => indexed.path === here)
    if (personal === undefined || page === undefined) throw new Error('Not indexed')
    const store = {
      ...(await storeAsWalked(vault)),
      agentFolder: 'OpenWaggle/Projects/app',
      notes: [{ ...personal, page }],
      shared: new Map(),
    }
    // Its page there is renamed for the new text; then the old page changes, so the move fails.
    const edited = `${await vault.read(TEA)}\nMine.\n`
    afterNextNewPage(() => writeFile(vault.file(TEA), edited))
    const error = await saveAgentNote(
      store,
      writeNote({ id: 'n_1', text: 'Prefers coffee' }),
      [],
      personal,
    ).catch((caught: unknown) => caught)

    // The save changed the vault, so its refusal says what it wrote as well as what it kept.
    expect(error).toBeInstanceOf(OldPageKeptError)
    expect(refusalReason(error, 'save')).toBe(
      'The note was saved as OpenWaggle/Projects/app/Prefers coffee.md, but OpenWaggle/Prefers tea.md changed in the vault meanwhile and was kept. If both still carry its "memory-id", delete the one not needed in Obsidian.',
    )
    expect(await vault.exists('OpenWaggle/Projects/app/Prefers coffee.md')).toBe(true)
    expect(await vault.read(TEA)).toBe(edited)
  })

  it('removes no replaced page when the page a note moves from changed after the write', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Likes milk' }))
    const store = await storeAsWalked(vault)
    const held = store.notes.find((note) => note.note.id === 'n_1')
    const target = {
      ...store,
      agentFolder: 'OpenWaggle/Projects/app',
      notes: store.notes.filter((note) => note.note.id === 'n_2'),
    }
    const edited = `${await vault.read(TEA)}\nMine.\n`
    afterNextNewPage(() => writeFile(vault.file(TEA), edited))

    await expect(
      saveAgentNote(target, writeNote({ id: 'n_1', text: 'Prefers tea' }), ['n_2'], held),
    ).rejects.toThrow('changed while OpenWaggle was saving a note')
    expect(await vault.pages()).toEqual(['OpenWaggle/Likes milk.md', TEA])
    expect(await vault.read(TEA)).toBe(edited)
  })

  it('refuses to pin a page of the person that is now marked never', async () => {
    const vault = await quietVault()
    await vault.write('Diary/a.md', 'A plain page.')
    await vault.list()
    const store = await storeAsWalked(vault)
    const never = '---\nOpenWaggle: Never\n---\nNow private.\n'
    await vault.write('Diary/a.md', never)

    await expect(setNoteLoad(store, 'Diary/a.md', 'always')).rejects.toThrow(
      'It is now marked "openwaggle: never"',
    )
    await expect(setNoteLoad(store, 'Diary/a.md', 'on-demand')).rejects.toThrow(
      'It is now marked "openwaggle: never"',
    )
    expect(await vault.read('Diary/a.md')).toBe(never)
  })
})

/** A vault with the agent's page and a copy of it carrying its ID, `extra` in its header. */
async function copied(extra = '') {
  const vault = await testVault()
  vaults.push(vault)
  await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
  const copy = `${(await vault.read(TEA)).replace('---\n', `---\n${extra}`)}\nMy additions.\n`
  await vault.write(COPY, copy)
  return { vault, copy }
}

describe('two pages with one note ID, as Make a copy or a sync conflict leaves', () => {
  it('lists the page as the note and its copy as the person’s page', async () => {
    const { vault } = await copied()
    expect((await vault.list()).map((note) => [note.id, note.readOnly ?? false])).toEqual([
      ['n_1', false],
      [COPY, true],
    ])
  })

  it.each([
    [
      'a correction',
      (vault: TestVault) => vault.save(writeNote({ id: 'n_1', text: 'Prefers coffee' })),
    ],
    [
      'a replacement',
      (vault: TestVault) =>
        vault.save(writeNote({ id: 'n_2', text: 'Green' }), { replaces: ['n_1'] }),
    ],
    [
      'a removal',
      (vault: TestVault) =>
        vault.provider.delete({ scope: PERSONAL, ids: ['n_1'], signal: SIGNAL }),
    ],
    [
      'a pin',
      (vault: TestVault) =>
        vault.provider.setLoad({ scope: PERSONAL, id: 'n_1', load: 'always', signal: SIGNAL }),
    ],
    [
      'a move',
      (vault: TestVault) =>
        vault.provider.save({
          scope: PROJECT,
          movedFrom: PERSONAL,
          note: writeNote({ id: 'n_1', text: 'Prefers tea' }),
          signal: SIGNAL,
        }),
    ],
  ])('refuses %s before writing anything, naming both pages', async (_case, write) => {
    const { vault, copy } = await copied()
    const original = await vault.read(TEA)

    await expect(write(vault)).rejects.toThrow(
      `${TEA} and ${COPY} carry the same note ID, as a copy made in Obsidian or by a sync tool does, so OpenWaggle changed none of them. Delete one copy, or remove "memory-id" from it in Obsidian, then try again.`,
    )
    expect(await vault.pages()).toEqual([COPY, TEA])
    expect(await vault.read(TEA)).toBe(original)
    expect(await vault.read(COPY)).toBe(copy)
  })

  it('counts a retired copy, and no longer a copy whose memory-id was removed', async () => {
    const { vault } = await copied('status: deprecated\n')

    await expect(
      vault.provider.delete({ scope: PERSONAL, ids: ['n_1'], signal: SIGNAL }),
    ).rejects.toThrow('carry the same note ID')

    await vault.write(COPY, (await vault.read(COPY)).replace('memory-id: n_1\n', ''))
    const removed = await vault.provider.delete({ scope: PERSONAL, ids: ['n_1'], signal: SIGNAL })

    expect(removed.deleted).toEqual(['n_1'])
    expect(await vault.pages()).toEqual([COPY])
  })
})

describe('what reaches the model after a change the watcher missed', () => {
  it('leaves out of search a page marked never since it was indexed', async () => {
    const vault = await quietVault()
    await vault.write('Diary/secret.md', 'My passport number is in here, zebra.')
    expect((await vault.search('zebra')).map((result) => result.note.id)).toEqual([
      'Diary/secret.md',
    ])

    await vault.write('Diary/secret.md', '---\nopenwaggle: never\n---\nMy passport, zebra.')

    expect(await vault.search('zebra')).toEqual([])
  })

  it('leaves out of the pinned pages one marked never since, and shows another as it is now', async () => {
    const vault = await quietVault()
    await vault.write('Diary/a.md', '---\nopenwaggle: always\n---\nFirst text.')
    await vault.write('Travel.md', '---\nopenwaggle: always\n---\nWindow seat.')
    expect(await vault.list(PERSONAL, 'always')).toHaveLength(2)

    await vault.write('Diary/a.md', '---\nopenwaggle: never\n---\nNow private.')
    await vault.write('Travel.md', '---\nopenwaggle: always\n---\nAisle seat, changed.')

    expect((await vault.list(PERSONAL, 'always')).map((note) => [note.id, note.details])).toEqual([
      ['Travel.md', 'Aisle seat, changed.'],
    ])
  })
})

describe('reading a page through a folder that leads out of the vault', () => {
  it('is refused, as a write is', async () => {
    const vault = await quietVault()
    const outside = path.join(vault.folder, 'Outside')
    await vault.write('../Outside/Secret.md', 'Outside the vault.')
    await symlink(outside, vault.file('Linked'))

    await expect(readPageFile(await realpath(vault.vault), 'Linked/Secret.md')).rejects.toThrow(
      'leads outside the vault',
    )
  })
})

describe('a write that fails partway, after it changed the vault', () => {
  const MILK = 'OpenWaggle/Likes milk.md'

  it.each([
    [
      'became a link',
      async (vault: TestVault, file: string) => {
        const outside = path.join(vault.folder, 'outside.md')
        await writeFile(outside, 'Outside the vault.')
        await Bun.file(file).delete()
        await symlink(outside, file)
      },
    ],
    [
      'cannot be read',
      () => {
        throw accessDenied()
      },
    ],
  ])('answers a removal with the notes it removed when a later page %s', async (_case, change) => {
    const { logger, warnings } = keptLogger()
    const vault = await quietVault(logger)
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Likes milk' }))
    await vault.list()
    const pages = [TEA, MILK]
    // Once one page is gone, the other, already checked, changes before it is removed.
    let left: string | undefined
    vaultFileSystem.lstat = async (file) => {
      const page = pages.find((held) => isPage(file, held))
      const other = pages.find((held) => held !== page)
      if (page !== undefined && other !== undefined && !(await vault.exists(other))) {
        vaultFileSystem.lstat = realLstat
        left = page
        await change(vault, file)
      }
      return realLstat(file)
    }

    const result = await vault.provider.delete({
      scope: PERSONAL,
      ids: ['n_1', 'n_2'],
      signal: SIGNAL,
    })

    // Not refused or failed: the Host must hear that one note went.
    if (left === undefined) throw new Error('No page was changed')
    expect(result.deleted).toEqual([left === TEA ? 'n_2' : 'n_1'])
    expect(await vault.pages()).toEqual([left])
    expect(warnings).toEqual([
      {
        message: "A note's page was left after others of the removal went",
        details: { path: left, error: expect.any(String) },
      },
    ])
  })

  it('is refused as saved, not as unchanged, when the old page of a moved note cannot be removed', async () => {
    const vault = await quietVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Likes milk' }))
    await vault.list()
    // n_1's new text takes n_2's page, which it replaces; then its old page cannot be removed.
    vaultFileSystem.lstat = async (file) => {
      if (isPage(file, TEA) && (await readFile(vault.file(MILK), 'utf8')).includes('n_1')) {
        vaultFileSystem.lstat = realLstat
        throw accessDenied()
      }
      return realLstat(file)
    }

    const error = await vault
      .save(writeNote({ id: 'n_1', text: 'Likes milk' }), { replaces: ['n_2'] })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MemoryProviderRefusedError)
    expect((error as MemoryProviderRefusedError).reason).toBe(
      `The note was saved as ${MILK}, but ${TEA} could not be removed and was kept. If both still carry its "memory-id", delete the one not needed in Obsidian.`,
    )
    expect(await vault.read(MILK)).toContain('memory-id: n_1')
    expect(await vault.exists(TEA)).toBe(true)
  })

  it('saves, leaving out of the replaced notes one whose page cannot be removed', async () => {
    const { logger, warnings } = keptLogger()
    const vault = await quietVault(logger)
    await vault.save(writeNote({ id: 'n_2', text: 'Likes milk' }))
    await vault.list()
    vaultFileSystem.lstat = async (file) => {
      if (isPage(file, MILK) && (await vault.exists(TEA))) {
        vaultFileSystem.lstat = realLstat
        throw accessDenied()
      }
      return realLstat(file)
    }

    const receipt = await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }), {
      replaces: ['n_2'],
    })

    expect(receipt.replaced).toEqual([])
    expect(await vault.pages()).toEqual([MILK, TEA])
    expect(warnings).toEqual([
      {
        message: "A replaced note's page could not be removed after the save; it stays",
        details: { path: MILK, error: 'EACCES: permission denied, lstat' },
      },
    ])
  })
})
