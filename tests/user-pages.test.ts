import { afterEach, describe, expect, it } from 'bun:test'
import { chmod, mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { BODY_READ_CHARACTERS } from '../main/vault-index.ts'
import { PERSONAL, SIGNAL, type TestVault, testVault, writeNote } from './support/test-vault.ts'

const OWNER_READ_WRITE = 0o600
const PERMISSION_BITS = 0o777
const vaults: TestVault[] = []

async function vaultWith(options: Parameters<typeof testVault>[0] = {}) {
  const vault = await testVault(options)
  vaults.push(vault)
  return vault
}

afterEach(async () => {
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

describe('the provider reads every page of the vault (decision 24)', () => {
  it("reads each Markdown page as the user's read-only note, named by its file", async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', '# Trips\nWindow seat on day flights.\n')
    await vault.write('Health/Doctor visits.md', 'Annual check-up in March.')
    await vault.write('Health/scan.pdf', 'not a page')

    const notes = await vault.list()

    expect(notes).toHaveLength(2)
    expect(notes.find((note) => note.id === 'Travel.md')).toMatchObject({
      text: 'Travel',
      details: 'Trips\nWindow seat on day flights.',
      load: 'on-demand',
      generatedBy: 'user',
      readOnly: true,
      openUrl: 'obsidian://open?vault=My%20Vault&file=Travel',
    })
    expect(notes.find((note) => note.id === 'Health/Doctor visits.md')).toMatchObject({
      text: 'Doctor visits',
      folder: 'Health',
      readOnly: true,
    })
  })

  it("never reads a folder left out inside the agent's folder, its notes included", async () => {
    const vault = await vaultWith({
      settings: { agentFolder: 'Notes', excludedFolders: ['Notes/Private'] },
    })
    await vault.write('Notes/Private/Diary.md', 'A secretword of mine.')
    await vault.write('Notes/Private/2025/Day.md', 'Another secretword.')
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'secretword' }))
    await vault.write('Notes/Private/Moved tea.md', await vault.read('Notes/Prefers tea.md'))
    await vault.remove('Notes/Prefers tea.md')

    expect(await vault.search('secretword')).toEqual([])
    expect(await vault.list()).toEqual([])
  })

  it.each([
    ['any letter case', '---\nOpenWaggle: NEVER\n---\nsecretword'],
    ['a list', '---\nopenwaggle:\n  - never\n---\nsecretword'],
    ['a header that does not parse', '---\nopenwaggle: [never\n---\nsecretword'],
    ['no closing fence', '---\nopenwaggle: never\nsecretword'],
  ])('never reads a page marked never in %s', async (_case, content) => {
    const vault = await vaultWith()
    await vault.write('Diary.md', content)

    expect(await vault.search('secretword')).toEqual([])
    expect(await vault.list()).toEqual([])
  })

  it('reads the title as the text, and the page without front matter or heading markers as details', async () => {
    const vault = await vaultWith()
    await vault.write('Alice.md', '---\ntags: [person]\n---\n# Alice\nperson\n')
    await vault.write(
      'Always rules.md',
      '---\nopenwaggle: always\n---\n# Always rules\n\nBe kind\n',
    )

    expect(await vault.list()).toMatchObject([
      { id: 'Alice.md', text: 'Alice', details: 'person' },
      { id: 'Always rules.md', text: 'Always rules', details: 'Be kind', load: 'always' },
    ])
    const [found] = await vault.search('kind')
    expect(found?.note).toMatchObject({ text: 'Always rules', details: 'Be kind' })
    expect(found?.passage).toBe('# Always rules\n\nBe kind')
  })

  it('never reads .obsidian, .trash, hidden or left-out folders, or pages marked never', async () => {
    const vault = await vaultWith({ settings: { excludedFolders: ['Private'] } })
    await vault.write('.obsidian/workspace.md', 'Obsidian settings')
    await vault.write('.trash/Old.md', 'Deleted page')
    await vault.write('.hidden/Secret.md', 'Hidden page')
    await vault.write('Private/Diary.md', 'Diary')
    await vault.write('Locked.md', '---\nopenwaggle: never\n---\nKeep this out.')
    await vault.write('Kept.md', 'Searchable page')

    expect((await vault.list()).map((note) => note.id)).toEqual(['Kept.md'])
    expect(await vault.search('Diary')).toEqual([])
    expect(await vault.search('Keep')).toEqual([])
  })

  it("keeps a left-out folder that holds the agent's folder out, reading only the agent's pages", async () => {
    const vault = await vaultWith({
      settings: { agentFolder: 'AI/OpenWaggle', excludedFolders: ['AI'] },
    })
    await vault.write('AI/Secret diary.md', 'Only for me')
    await vault.write('AI/Journal/Day.md', 'Also only for me')
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect((await vault.list()).map((note) => note.id)).toEqual(['n_1'])
    expect(await vault.search('only')).toEqual([])
    expect(await vault.pages()).toContain('AI/OpenWaggle/Prefers tea.md')
  })

  it('leaves out a folder named in composed form when the disk holds it decomposed', async () => {
    const vault = await vaultWith({ settings: { excludedFolders: ['R\u00e9unions'] } })
    await vault.write('Re\u0301unions/Private.md', 'Board minutes')
    await vault.write('Kept.md', 'Searchable page')

    expect((await vault.list()).map((note) => note.id)).toEqual(['Kept.md'])
    expect(await vault.search('minutes')).toEqual([])
  })

  it('loads pages marked openwaggle: always at the start, in full', async () => {
    const vault = await vaultWith()
    await vault.write('Me.md', '---\nopenwaggle: always\n---\nI live in Lisbon.\nI prefer tea.')
    await vault.write('Other.md', 'Not pinned.')

    const always = await vault.list(PERSONAL, 'always')

    expect(always.map((note) => [note.id, note.details])).toEqual([
      ['Me.md', 'I live in Lisbon.\nI prefer tea.'],
    ])
  })

  it('reads at most the start of a long page as its details, for a list of every page', async () => {
    const vault = await vaultWith()
    await vault.write('Long.md', `Start.\n${'Lots of text. '.repeat(5_000)}`)

    const [note] = await vault.list()

    expect(note?.details?.startsWith('Start.\n')).toBe(true)
    expect(note?.details?.length).toBeLessThanOrEqual(BODY_READ_CHARACTERS)
    expect(note?.details?.length).toBeGreaterThan(4_000)
  })

  it('follows no link out of the vault, so a page outside it is never read', async () => {
    const vault = await vaultWith()
    await writeFile(path.join(vault.folder, 'Outside.md'), 'Outside the vault')
    await symlink(path.join(vault.folder, 'Outside.md'), vault.file('Linked.md'))
    await symlink(vault.folder, vault.file('Linked folder'))

    expect(await vault.list()).toEqual([])
  })

  it('forgets a page once it is removed or its folder is left out', async () => {
    const vault = await vaultWith()
    await vault.write('Work/Plan.md', 'Ship it.')
    await vault.write('Travel.md', 'Window seat.')
    expect(await vault.list()).toHaveLength(2)

    await vault.remove('Travel.md')
    await vault.settings({ excludedFolders: ['Work'] })

    expect(await vault.list()).toEqual([])
  })
})

describe("the user's pages are read-only to the agent (decision 24)", () => {
  it("refuses a save over a user's page, a correction replacing one, and its removal", async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', 'Window seat.')

    const saving =
      'Travel.md is a page written in Obsidian, and OpenWaggle never changes or removes such pages. Save a separate note instead.'
    await expect(vault.save(writeNote({ id: 'Travel.md', text: 'Aisle seat' }))).rejects.toThrow(
      saving,
    )
    await expect(
      vault.save(writeNote({ id: 'n_1', text: 'Aisle seat' }), { replaces: ['Travel.md'] }),
    ).rejects.toThrow(saving)
    await expect(
      vault.provider.delete({ scope: PERSONAL, ids: ['Travel.md'], signal: SIGNAL }),
    ).rejects.toThrow(
      'Travel.md is a page written in Obsidian, and OpenWaggle never changes or removes such pages. Delete it in Obsidian if it is no longer needed.',
    )

    expect(await vault.read('Travel.md')).toBe('Window seat.')
    expect(await vault.pages()).toEqual(['Travel.md'])
  })
})

async function pinThenUnpin(content: string | Uint8Array) {
  const vault = await vaultWith()
  await vault.write('Travel.md', content)
  await vault.provider.setLoad({
    scope: PERSONAL,
    id: 'Travel.md',
    load: 'always',
    signal: SIGNAL,
  })
  const pinnedNotes = await vault.list(PERSONAL, 'always')
  const pinned = await readFile(vault.file('Travel.md'), 'utf8')
  await vault.provider.setLoad({
    scope: PERSONAL,
    id: 'Travel.md',
    load: 'on-demand',
    signal: SIGNAL,
  })
  const unpinned = await readFile(vault.file('Travel.md'), 'utf8')
  return { pinnedNotes, pinned, unpinned, vault }
}

describe("pinning the user's page (decision 24)", () => {
  it('sets openwaggle: always, so the page loads at the start, and unpinning restores the bytes', async () => {
    const original = '---\ntitle: Trips\n---\nWindow seat.\n'

    const { pinnedNotes, pinned, unpinned, vault } = await pinThenUnpin(original)

    expect(pinnedNotes.map((note) => note.id)).toEqual(['Travel.md'])
    expect(pinned).toBe('---\ntitle: Trips\nopenwaggle: always\n---\nWindow seat.\n')
    expect(unpinned).toBe(original)
    expect(await vault.list(PERSONAL, 'always')).toEqual([])
  })

  it('keeps a CRLF page CRLF', async () => {
    const original = 'Window seat.\r\nAisle on night trains.\r\n'

    const { pinned, unpinned } = await pinThenUnpin(original)

    expect(pinned).toBe(`---\r\nopenwaggle: always\r\n---\r\n${original}`)
    expect(unpinned).toBe(original)
  })

  it('keeps a leading byte order mark', async () => {
    const original = '\uFEFF---\ntitle: Trips\n---\nWindow seat.\n'

    const { pinned, unpinned } = await pinThenUnpin(original)

    expect(pinned).toBe('\uFEFF---\ntitle: Trips\nopenwaggle: always\n---\nWindow seat.\n')
    expect(unpinned).toBe(original)
  })

  it('rewrites the page in place, keeping its mode and file identity', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', 'Window seat.')
    await chmod(vault.file('Travel.md'), OWNER_READ_WRITE)
    const before = await stat(vault.file('Travel.md'))

    await vault.provider.setLoad({
      scope: PERSONAL,
      id: 'Travel.md',
      load: 'always',
      signal: SIGNAL,
    })

    const after = await stat(vault.file('Travel.md'))
    expect(after.mode & PERMISSION_BITS).toBe(OWNER_READ_WRITE)
    expect(after.ino).toBe(before.ino)
    expect(await vault.read('Travel.md')).toBe('---\nopenwaggle: always\n---\nWindow seat.')
  })

  it('refuses to pin a page whose header is a list, saying why, and leaves it as it was', async () => {
    const vault = await vaultWith()
    const original = '---\n- one\n- two\n---\nWindow seat.'
    await vault.write('Travel.md', original)

    await expect(
      vault.provider.setLoad({ scope: PERSONAL, id: 'Travel.md', load: 'always', signal: SIGNAL }),
    ).rejects.toThrow(
      'Travel.md cannot be pinned. Its front matter is a list, not properties. Fix it in Obsidian, then try again.',
    )
    expect(await vault.read('Travel.md')).toBe(original)
  })

  it.each([
    ['Latin-1', Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x0a])],
    ['UTF-16', Uint8Array.from([0xff, 0xfe, 0x63, 0x00, 0xe9, 0x00, 0x0a, 0x00])],
  ])('refuses to pin a %s page, leaving its bytes as they were', async (_encoding, bytes) => {
    const vault = await vaultWith()
    await vault.write('Café.md', bytes)

    await expect(
      vault.provider.setLoad({ scope: PERSONAL, id: 'Café.md', load: 'always', signal: SIGNAL }),
    ).rejects.toThrow(
      'Café.md cannot be pinned. Its text is not UTF-8, and writing the pin would change its other characters. Change "openwaggle" in Obsidian instead.',
    )
    expect(new Uint8Array(await readFile(vault.file('Café.md')))).toEqual(bytes)
  })
})

describe('an unavailable vault', () => {
  it('needs setup until a vault is chosen', async () => {
    const vault = await vaultWith({ settings: { vaultPath: null } })

    expect(await vault.provider.getStatus?.()).toEqual({
      state: 'needs-setup',
      message: 'Choose your Obsidian vault folder in Settings > Memory.',
    })
    await expect(vault.list()).rejects.toThrow('Choose your Obsidian vault folder')
  })

  it('is unavailable when the folder is gone, and never creates it', async () => {
    const vault = await vaultWith()
    const missing = path.join(vault.folder, 'Gone')
    await vault.settings({ vaultPath: missing })

    expect(await vault.provider.getStatus?.()).toEqual({
      state: 'unavailable',
      message: `The vault folder ${missing} does not exist.`,
    })
    // A write is refused with fixed text; the path stays in the error's cause.
    await expect(vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))).rejects.toThrow(
      'The vault folder is missing, not readable or not an Obsidian vault',
    )
    expect(await stat(missing).catch(() => null)).toBeNull()
  })

  it('refuses a folder Obsidian never opened, reading and writing nothing in it', async () => {
    const vault = await vaultWith()
    const plain = path.join(vault.folder, 'Documents')
    await mkdir(plain)
    await writeFile(path.join(plain, 'Travel.md'), 'Window seat.')
    await vault.settings({ vaultPath: plain })

    const message = `${plain} is not an Obsidian vault: it has no .obsidian folder. Choose the vault's top folder, or open this folder as a vault in Obsidian first.`
    expect(await vault.provider.getStatus?.()).toEqual({ state: 'unavailable', message })
    await expect(vault.list()).rejects.toThrow(message)
    await expect(vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))).rejects.toThrow(
      'not an Obsidian vault (no .obsidian folder)',
    )
    expect(await readdir(plain)).toEqual(['Travel.md'])

    await mkdir(path.join(plain, '.obsidian'))
    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
  })

  it('refuses a folder where .obsidian is a file', async () => {
    const vault = await vaultWith()
    const plain = path.join(vault.folder, 'Documents')
    await mkdir(plain)
    await writeFile(path.join(plain, '.obsidian'), '')
    await vault.settings({ vaultPath: plain })

    await expect(vault.list()).rejects.toThrow('has no .obsidian folder')
  })
})

describe('a vault chosen through a link', () => {
  it('names the vault in Obsidian links by the chosen folder, not where the link leads', async () => {
    const vault = await testVault()
    vaults.push(vault)
    await vault.write('Travel.md', 'Window seat.')
    const linked = path.join(vault.folder, 'Linked Vault')
    await symlink(vault.vault, linked)
    await vault.settings({ vaultPath: linked })

    const [note] = await vault.list()

    expect(note?.openUrl).toBe('obsidian://open?vault=Linked%20Vault&file=Travel')
  })
})
