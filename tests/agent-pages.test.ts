import { afterEach, describe, expect, it } from 'bun:test'
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import type { MemoryProviderScope } from '@openwaggle/extension-sdk'
import { putPageBytes } from '../main/vault-files.ts'
import { INDEX_VERSION, NewerIndexError } from '../main/vault-index.ts'
import type { WatchVault } from '../main/vault-watch.ts'
import {
  NOW,
  PERSONAL,
  SIGNAL,
  type TestVault,
  testVault,
  writeNote,
} from './support/test-vault.ts'

/** A watcher that never reports a change, so the vault is walked only once. */
const QUIET_WATCH: WatchVault = () => ({ close: () => {} })
const READ_AND_LIST = 0o555
const OWNER_ALL = 0o755
const DAY_MS = 86_400_000
const vaults: TestVault[] = []

async function vaultWith(options: Parameters<typeof testVault>[0] = {}) {
  const vault = await testVault(options)
  vaults.push(vault)
  return vault
}

afterEach(async () => {
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

describe("the agent's own pages (decision 24)", () => {
  it('saves a note as a page in OpenWaggle/ named after it, and lists it back', async () => {
    const vault = await vaultWith()

    const saved = await vault.save(
      writeNote({ id: 'n_1', text: 'Answers in Spanish.', details: 'Even when asked in English.' }),
    )

    expect(await vault.pages()).toEqual(['OpenWaggle/Answers in Spanish.md'])
    expect(saved.note).toMatchObject({
      id: 'n_1',
      text: 'Answers in Spanish.',
      details: 'Even when asked in English.',
      folder: 'OpenWaggle',
      openUrl: 'obsidian://open?vault=My%20Vault&file=OpenWaggle%2FAnswers%20in%20Spanish',
    })
    expect(saved.note.readOnly).toBeUndefined()
    expect(await vault.list()).toEqual([saved.note])
  })

  it('names a long note without cutting a character in half, and lists it back', async () => {
    const vault = await vaultWith()
    const text = `${'あ'.repeat(59)}😀${'い'.repeat(10)}`

    const saved = await vault.save(writeNote({ id: 'n_1', text }))

    expect(await vault.pages()).toEqual([`OpenWaggle/${'あ'.repeat(59)}.md`])
    expect(saved.note.openUrl).toStartWith('obsidian://open?vault=My%20Vault&file=OpenWaggle')
    expect((await vault.list()).map((note) => note.id)).toEqual(['n_1'])
  })

  it('names a clash with a short number', async () => {
    const vault = await vaultWith()
    await vault.write('OpenWaggle/Prefers tea.md', 'A page the user put there.')

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Prefers tea' }))

    expect(await vault.pages()).toEqual([
      'OpenWaggle/Prefers tea 2.md',
      'OpenWaggle/Prefers tea 3.md',
      'OpenWaggle/Prefers tea.md',
    ])
    const notes = await vault.list()
    expect(notes.find((note) => note.id === 'OpenWaggle/Prefers tea.md')?.readOnly).toBe(true)
  })

  it('keeps a page the agent wrote as its own after it is renamed or moved inside its folder', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await mkdir(vault.file('OpenWaggle/Drinks'))
    await rename(vault.file('OpenWaggle/Prefers tea.md'), vault.file('OpenWaggle/Drinks/Tea.md'))

    const [note] = await vault.list()
    expect(note).toMatchObject({ id: 'n_1', text: 'Prefers tea', folder: 'OpenWaggle/Drinks' })
    expect(note?.readOnly).toBeUndefined()

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers green tea' }))
    expect(await vault.pages()).toEqual(['OpenWaggle/Drinks/Tea.md'])
  })

  it("reads a page moved out of the agent's folder as the user's, read-only", async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await rename(vault.file('OpenWaggle/Prefers tea.md'), vault.file('Prefers tea.md'))

    const [note] = await vault.list()

    expect(note).toMatchObject({ id: 'Prefers tea.md', readOnly: true, generatedBy: 'user' })
    await expect(
      vault.provider.delete({ scope: PERSONAL, ids: ['n_1'], signal: SIGNAL }),
    ).resolves.toEqual({ deleted: [] })
  })

  it('writes in the agent folder the user chose', async () => {
    const vault = await vaultWith({ settings: { agentFolder: 'AI/Memory' } })

    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.pages()).toEqual(['AI/Memory/Prefers tea.md'])
  })

  it('replaces a corrected page with one named after the new text, leaving none of the old', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Earl Grey.' }))

    const saved = await vault.save(writeNote({ id: 'n_1', text: 'Prefers coffee' }))

    expect(await vault.pages()).toEqual(['OpenWaggle/Prefers coffee.md'])
    expect(saved.note.details).toBeUndefined()
    expect(await vault.read('OpenWaggle/Prefers coffee.md')).not.toContain('Earl Grey')
  })

  it('takes over the name of the note a correction replaces', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    const saved = await vault.save(writeNote({ id: 'n_2', text: 'Prefers tea' }), {
      replaces: ['n_1'],
    })

    expect(saved.replaced).toEqual(['n_1'])
    expect(await vault.pages()).toEqual(['OpenWaggle/Prefers tea.md'])
    expect((await vault.list()).map((note) => note.id)).toEqual(['n_2'])
  })

  it('keeps the folder, name and keys the person gave a note the agent corrects by replacing it', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Earl Grey.' }))
    await mkdir(vault.file('OpenWaggle/Drinks'))
    await rename(vault.file('OpenWaggle/Prefers tea.md'), vault.file('OpenWaggle/Drinks/Tea.md'))
    const page = await vault.read('OpenWaggle/Drinks/Tea.md')
    await vault.write(
      'OpenWaggle/Drinks/Tea.md',
      page.replace('---\n', '---\ntags: [drinks]\nmemory-environment: env-home\n'),
    )

    const saved = await vault.save(writeNote({ id: 'n_2', text: 'Prefers coffee' }), {
      replaces: ['n_1'],
    })

    expect(saved.replaced).toEqual(['n_1'])
    expect(await vault.pages()).toEqual(['OpenWaggle/Drinks/Tea.md'])
    const corrected = await vault.read('OpenWaggle/Drinks/Tea.md')
    expect(corrected).toContain('tags: [drinks]')
    expect(corrected).toContain('memory-id: n_2')
    // Where the old note was saved says nothing of the new one.
    expect(corrected).not.toContain('memory-environment')
    expect(corrected).not.toContain('Earl Grey')
  })

  it('renames a replaced page in its folder while it has the name the agent gave it', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await mkdir(vault.file('OpenWaggle/Drinks'))
    await rename(
      vault.file('OpenWaggle/Prefers tea.md'),
      vault.file('OpenWaggle/Drinks/Prefers tea.md'),
    )

    await vault.save(writeNote({ id: 'n_2', text: 'Prefers coffee' }), { replaces: ['n_1'] })

    expect(await vault.pages()).toEqual(['OpenWaggle/Drinks/Prefers coffee.md'])
  })

  it('writes a note that merges several as a new page', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.save(writeNote({ id: 'n_2', text: 'Drinks it black' }))

    await vault.save(writeNote({ id: 'n_3', text: 'Prefers black tea' }), {
      replaces: ['n_1', 'n_2'],
    })

    expect(await vault.pages()).toEqual(['OpenWaggle/Prefers black tea.md'])
  })

  it('removes only its own pages', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', 'Window seat.')
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    const result = await vault.provider.delete({
      scope: PERSONAL,
      ids: ['n_1', 'n_missing'],
      signal: SIGNAL,
    })

    expect(result).toEqual({ deleted: ['n_1'] })
    expect(await vault.pages()).toEqual(['Travel.md'])
  })

  it("writes nothing outside the agent's folder, so a vault whose top cannot be written still saves", async () => {
    const vault = await vaultWith()
    await mkdir(vault.file('OpenWaggle'))
    await chmod(vault.vault, READ_AND_LIST)
    try {
      await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    } finally {
      await chmod(vault.vault, OWNER_ALL)
    }

    expect(await vault.pages()).toEqual(['OpenWaggle/Prefers tea.md'])
  })

  it('refuses to write through an agent folder that links out of the vault', async () => {
    const vault = await vaultWith()
    const outside = path.join(vault.folder, 'Elsewhere')
    await mkdir(outside)
    await symlink(outside, vault.file('OpenWaggle'))

    await expect(vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))).rejects.toThrow(
      'OpenWaggle is a symbolic link or lies under one',
    )
    expect(await readdir(outside)).toEqual([])
  })

  it.each([
    ['is', 'OpenWaggle', 'OpenWaggle'],
    ['lies under', 'AI/OpenWaggle', 'AI'],
  ])(
    'refuses an agent folder that %s a symbolic link leading inside the vault',
    async (_how, agentFolder, linked) => {
      const vault = await vaultWith({ settings: { agentFolder } })
      await mkdir(vault.file('Real'))
      await symlink(vault.file('Real'), vault.file(linked))

      await expect(vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))).rejects.toThrow(
        `${agentFolder} is a symbolic link or lies under one`,
      )
      expect(await vault.pages('Real')).toEqual([])
    },
  )

  it('pins its own page through its openwaggle property, keeping the rest', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Earl Grey.' }))

    await vault.provider.setLoad({ scope: PERSONAL, id: 'n_1', load: 'always', signal: SIGNAL })

    expect(await vault.read('OpenWaggle/Prefers tea.md')).toContain('openwaggle: always\n')
    expect(await vault.list(PERSONAL, 'always')).toMatchObject([
      { id: 'n_1', details: 'Earl Grey.', load: 'always' },
    ])
  })

  it('lists expired pages only when asked, and the notes a Session saved', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_old', text: 'Until yesterday', expiresAt: NOW - DAY_MS }))
    await vault.save(writeNote({ id: 'n_now', text: 'Current', sourceSessionId: 'session-a' }))

    const current = await vault.provider.list({ scope: PERSONAL, signal: SIGNAL })
    const expired = await vault.provider.list({
      scope: PERSONAL,
      expiry: 'expired',
      signal: SIGNAL,
    })
    const bySession = await vault.provider.listBySourceSession?.({
      sourceSessionId: 'session-a',
      signal: SIGNAL,
    })

    expect(current.notes.map((note) => note.id)).toEqual(['n_now'])
    expect(expired.notes.map((note) => note.id)).toEqual(['n_old'])
    expect(bySession?.notes.map((entry) => [entry.scope, entry.note.id])).toEqual([
      [PERSONAL, 'n_now'],
    ])
    expect(await vault.search('yesterday')).toEqual([])
  })
})

describe('Project notes in the vault (decision 24)', () => {
  const app: MemoryProviderScope = { kind: 'project', projectPath: '/code/app' }
  const otherApp: MemoryProviderScope = { kind: 'project', projectPath: '/work/app' }

  it("keeps a project's notes in OpenWaggle/Projects/<project name>/, apart from Personal notes", async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_p', text: 'Use bun run check' }), { scope: app })
    await vault.save(writeNote({ id: 'n_q', text: 'Deploy on Fridays' }), { scope: otherApp })
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    expect(await vault.pages()).toEqual([
      'OpenWaggle/Prefers tea.md',
      'OpenWaggle/Projects/app 2/Deploy on Fridays.md',
      'OpenWaggle/Projects/app/Use bun run check.md',
    ])
    expect((await vault.list(app)).map((note) => note.id)).toEqual(['n_p'])
    expect((await vault.list(PERSONAL)).map((note) => note.id)).toEqual(['n_1'])
    expect(await vault.search('bun')).toEqual([])
    expect((await vault.search('bun', app)).map((result) => result.note.id)).toEqual(['n_p'])
    expect((await vault.search('deploy', app)).map((result) => result.note.id)).toEqual([])
  })

  it('moves a note to Personal notes, leaving nothing in the project folder', async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_p', text: 'Use bun run check' }), { scope: app })

    await vault.provider.save({
      scope: PERSONAL,
      note: writeNote({ id: 'n_p', text: 'Use bun run check' }),
      movedFrom: app,
      signal: SIGNAL,
    })

    expect(await vault.pages()).toEqual(['OpenWaggle/Use bun run check.md'])
    expect(await vault.list(app)).toEqual([])
  })
  it("keeps a project's notes out of Personal notes and other projects after the agent's folder moves", async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_p', text: 'Project secret' }), { scope: app })
    await vault.save(writeNote({ id: 'n_q', text: 'Other project plan' }), { scope: otherApp })
    await vault.settings({ agentFolder: 'Memory' })

    expect(await vault.list(PERSONAL)).toEqual([])
    expect(await vault.search('secret')).toEqual([])
    expect((await vault.list(app)).map((note) => note.text)).toEqual(['Project secret'])
    expect((await vault.list(otherApp)).map((note) => note.text)).toEqual(['Other project plan'])
    expect((await vault.search('secret', otherApp)).map((result) => result.note.text)).toEqual([])
    expect((await vault.search('secret', app)).map((result) => result.note.text)).toEqual([
      'Project secret',
    ])

    await vault.save(writeNote({ id: 'n_r', text: 'New plan' }), { scope: app })
    expect(await vault.pages()).toContain('Memory/Projects/app/New plan.md')
    expect(await vault.list(PERSONAL)).toEqual([])
  })
})

describe('an agent page that grew past 2 MB since the vault was read', () => {
  it('is never replaced by a correction or a pin', async () => {
    const vault = await testVault({ watch: QUIET_WATCH })
    vaults.push(vault)
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    const file = 'OpenWaggle/Prefers tea.md'
    const grown = `${await vault.read(file)}\n${'Long notes. '.repeat(200_000)}`
    await vault.write(file, grown)

    // The walk before each write finds the page too large to read, so it holds no note now.
    await expect(
      vault.provider.setLoad({ scope: PERSONAL, id: 'n_1', load: 'always', signal: SIGNAL }),
    ).rejects.toThrow(
      'That note is no longer in the vault: its page was removed, renamed or left out since it was read.',
    )
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Earl Grey.' }))
    expect(await vault.read(file)).toBe(grown)
  })
})

describe('pinning an agent page with CRLF line breaks', () => {
  it('adds only the openwaggle line in CRLF, and unpinning takes it out again', async () => {
    const vault = await testVault()
    vaults.push(vault)
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea', details: 'Green.' }))
    const page = 'OpenWaggle/Prefers tea.md'
    // As a Windows editor saves it, with the spaces and blank lines the person left.
    const written = (await vault.read(page))
      .replace('Green.\n', 'Green.  \n\nSecond paragraph.\n\n\n')
      .replaceAll('\n', '\r\n')
    await vault.write(page, written)

    await vault.provider.setLoad({ scope: PERSONAL, id: 'n_1', load: 'always', signal: SIGNAL })

    const lines = written.split('\r\n')
    const closing = lines.indexOf('---', 1)
    expect(await vault.read(page)).toBe(
      [...lines.slice(0, closing), 'openwaggle: always', ...lines.slice(closing)].join('\r\n'),
    )
    await vault.provider.setLoad({ scope: PERSONAL, id: 'n_1', load: 'on-demand', signal: SIGNAL })
    expect(await vault.read(page)).toBe(written)
  })
})

describe('pinning a page removed since the vault was read', () => {
  it('fails instead of reporting the pin done', async () => {
    const vault = await testVault({ watch: QUIET_WATCH })
    vaults.push(vault)
    await vault.write('Travel.md', 'Window seat.')
    await vault.list()
    await vault.remove('Travel.md')

    await expect(
      vault.provider.setLoad({ scope: PERSONAL, id: 'Travel.md', load: 'always', signal: SIGNAL }),
    ).rejects.toThrow(
      'That note is no longer in the vault: its page was removed, renamed or left out since it was read.',
    )
    expect(await vault.exists('Travel.md')).toBe(false)
  })
})

describe('an index another release built', () => {
  it('is built again from the vault, unchanged pages included', async () => {
    const vault = await testVault({ watch: QUIET_WATCH })
    vaults.push(vault)
    await vault.write('Travel.md', 'Window seat.')
    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
    // What a build that read the page differently left; the page itself is unchanged.
    await vault.db.run("UPDATE pages SET kind = 'never'")
    expect(await vault.list()).toEqual([])

    await vault.db.run("UPDATE meta SET value = '0' WHERE key = 'index_version'")

    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
    expect(await vault.db.query("SELECT value FROM meta WHERE key = 'index_version'")).toEqual([
      { value: String(INDEX_VERSION) },
    ])
  })

  it('is left as it is when a newer build built it, and the provider says to update', async () => {
    const vault = await testVault({ watch: QUIET_WATCH })
    vaults.push(vault)
    await vault.write('Travel.md', 'Window seat.')
    await vault.list()
    // What a newer build, still running in the app or the Session Host, left.
    const newer = String(INDEX_VERSION + 1)
    await vault.db.run("UPDATE meta SET value = ? WHERE key = 'index_version'", [newer])
    const message =
      'This vault index was built by a newer version of Obsidian Vault Memory; update the extension.'

    await expect(vault.list()).rejects.toThrow(new NewerIndexError(INDEX_VERSION + 1))
    await expect(vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))).rejects.toThrow(message)
    expect(await vault.provider.getStatus?.()).toEqual({ state: 'unavailable', message })
    // Not emptied, so the newer build does not build it again at its next operation.
    expect(await vault.db.query('SELECT path FROM pages')).toEqual([{ path: 'Travel.md' }])
    expect(await vault.db.query("SELECT value FROM meta WHERE key = 'index_version'")).toEqual([
      { value: newer },
    ])
    expect(await vault.pages()).toEqual(['Travel.md'])
  })
})

describe('putting bytes back on a page', () => {
  it('never writes through a link or onto a page that is gone', async () => {
    const vault = await testVault()
    vaults.push(vault)
    await writeFile(path.join(vault.folder, 'Outside.md'), 'Outside the vault')
    await symlink(path.join(vault.folder, 'Outside.md'), vault.file('Linked.md'))
    const root = await realpath(vault.vault)

    await expect(putPageBytes(root, 'Linked.md', new TextEncoder().encode('x'))).rejects.toThrow(
      'not a regular file',
    )
    expect(await putPageBytes(root, 'Gone.md', new TextEncoder().encode('x'))).toBe(false)
    expect(await readFile(path.join(vault.folder, 'Outside.md'), 'utf8')).toBe('Outside the vault')
    expect(await vault.exists('Gone.md')).toBe(false)
  })
})
