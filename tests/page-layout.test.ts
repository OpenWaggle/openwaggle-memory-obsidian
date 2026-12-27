/**
 * The agent's pages as the provider writes them in a vault (decision 24, amended 2026-12-18; see
 * docs/decisions/0001-page-layout.md), ported from OpenWaggle PR #650's vault-page-layout tests.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import type { MemoryProviderWriteNote } from '@openwaggle/extension-sdk'
import { parse } from 'yaml'
import { PERSONAL, SIGNAL, type TestVault, testVault, writeNote } from './support/test-vault.ts'

/** Obsidian 1.15 infers a property as a date and time only from exactly this form (local time). */
const OBSIDIAN_DATETIME = /^\d{4}-[01]\d-[0-3]\dT[0-2]\d:[0-5]\d$/
const MINUTE_MS = 60_000
const SAVED = new Date(2026, 11, 18, 9, 30).getTime()
const vaults: TestVault[] = []

async function vaultWith() {
  const vault = await testVault()
  vaults.push(vault)
  return vault
}

afterEach(async () => {
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

function propertiesOf(page: string) {
  const match = /^---\n([\s\S]*?)---\n/.exec(page)
  const header: unknown = parse(match?.[1] ?? '')
  if (typeof header !== 'object' || header === null) throw new Error('No properties')
  return Object.fromEntries(Object.entries(header))
}

function agentNote(fields: Partial<MemoryProviderWriteNote> = {}) {
  return writeNote({
    id: 'n_01',
    text: 'Answers in Spanish.',
    load: 'always',
    sourceSessionId: 'chat-1',
    createdAt: SAVED,
    updatedAt: SAVED,
    ...fields,
  })
}

describe("the agent's pages read well in Obsidian (decision 24, 2026-12-18)", () => {
  it('writes the note as the first line, details after a blank line, and short flat properties', async () => {
    const vault = await vaultWith()
    const note = agentNote({ details: 'Even when the user writes in English.' })

    await vault.save(note)

    const page = await vault.read('OpenWaggle/Answers in Spanish.md')
    const properties = propertiesOf(page)
    expect(Object.keys(properties).toSorted()).toEqual([
      'memory-id',
      'memory-saved',
      'memory-source',
      'openwaggle',
    ])
    expect(properties).toMatchObject({
      'memory-id': note.id,
      openwaggle: 'always',
      'memory-source': 'chat-1',
    })
    expect(properties['memory-saved']).toMatch(OBSIDIAN_DATETIME)
    expect(
      page.endsWith('---\nAnswers in Spanish.\n\nEven when the user writes in English.\n'),
    ).toBe(true)
    expect(await vault.list()).toMatchObject([note])
  })

  it('keeps every field of the note in properties Obsidian shows as text and dates, none nested', async () => {
    const vault = await vaultWith()
    const note = agentNote({
      text: 'Confirmed: deploys go through staging first.',
      details: 'Said in the release chat.\n\n- uses `bun run`\n- see [[Travel]]',
      load: 'on-demand',
      generatedBy: 'user',
      createdAt: SAVED - 3 * MINUTE_MS,
      confirmedByUserAt: SAVED + MINUTE_MS,
      expiresAt: new Date(2027, 0, 11, 18).getTime(),
    })

    await vault.save(note)

    const [file] = await vault.pages()
    const page = await vault.read(file ?? '')
    const properties = propertiesOf(page)
    expect(Object.keys(properties).toSorted()).toEqual([
      'memory-author',
      'memory-confirmed',
      'memory-created',
      'memory-expires',
      'memory-id',
      'memory-saved',
      'memory-source',
    ])
    for (const value of Object.values(properties)) expect(typeof value).toBe('string')
    for (const key of ['memory-saved', 'memory-created', 'memory-confirmed', 'memory-expires']) {
      expect(properties[key]).toMatch(OBSIDIAN_DATETIME)
    }
    expect(page).toContain(
      '---\nConfirmed: deploys go through staging first.\n\nSaid in the release chat.\n\n- uses `bun run`\n- see [[Travel]]\n',
    )
    expect(await vault.list()).toMatchObject([note])
  })

  it('records where an imported note came from as flat text, kept on a pin and an edit', async () => {
    const vault = await vaultWith()
    const imported = writeNote({
      id: 'n_02',
      text: 'Answers in Spanish.',
      generatedBy: 'user',
      importedFrom: 'Hermes MEMORY.md (profile work)',
      createdAt: SAVED,
      updatedAt: SAVED,
    })
    const file = 'OpenWaggle/Answers in Spanish.md'

    await vault.save(imported)
    await vault.provider.setLoad({ scope: PERSONAL, id: 'n_02', load: 'always', signal: SIGNAL })
    await vault.save({ ...imported, details: 'Unless asked.' })

    expect(propertiesOf(await vault.read(file))).toMatchObject({
      'memory-imported-from': 'Hermes MEMORY.md (profile work)',
      'memory-author': 'user',
    })
    const { importedFrom: _gone, ...unmarked } = imported
    await vault.save(unmarked)
    expect(propertiesOf(await vault.read(file))).not.toHaveProperty('memory-imported-from')
  })

  it("reads a page with memory-id but no text as the user's page", async () => {
    const vault = await vaultWith()
    await vault.save(agentNote())
    const file = 'OpenWaggle/Answers in Spanish.md'
    const page = await vault.read(file)
    await vault.write(file, page.slice(0, page.lastIndexOf('---\n') + 4))

    const [read] = await vault.list()

    expect(read).toMatchObject({ readOnly: true, text: 'Answers in Spanish', id: file })
  })
})

/** An agent page in the layout OpenWaggle wrote before 2026-12-18: Comb's header. */
const EARLIER_PAGE = [
  '---',
  'type: Note',
  'description: "Confirmed: deploys go through staging first."',
  'generated:',
  '  by: openwaggle/agent',
  '  at: 2026-12-18T08:12:04.149Z',
  'x-openwaggle-id: n_01ma43ak5shvmzz1ax7sp49jsz',
  'x-openwaggle-source-session: chat-1',
  'x-openwaggle-environment: env-home',
  'x-openwaggle-created: 2026-12-18T08:10:00.000Z',
  'tags: [deploys]  # mine',
  '---',
  'Staging runs the full suite.',
  '',
].join('\n')

describe('agent pages in the earlier layout (Comb fields, text in description)', () => {
  const id = 'n_01ma43ak5shvmzz1ax7sp49jsz'
  const file = 'OpenWaggle/Confirmed deploys go through staging first.md'

  it("lists and finds them as the agent's", async () => {
    const vault = await vaultWith()
    await vault.write(file, EARLIER_PAGE)

    expect(await vault.list()).toMatchObject([
      { id, text: 'Confirmed: deploys go through staging first.', sourceSessionId: 'chat-1' },
    ])
    expect((await vault.search('staging suite')).map((result) => result.note.id)).toEqual([id])
  })

  it('rewrites one in the new layout on a correction, keeping the keys the person added', async () => {
    const vault = await vaultWith()
    await vault.write(file, EARLIER_PAGE)
    const [old] = await vault.list()
    if (!old) throw new Error('Expected the note')

    await vault.save(
      writeNote({
        id,
        text: 'Deploys go through staging, always.',
        details: 'Staging runs the full suite.',
        sourceSessionId: 'chat-1',
      }),
    )

    expect(await vault.pages()).toEqual(['OpenWaggle/Deploys go through staging, always.md'])
    const page = await vault.read('OpenWaggle/Deploys go through staging, always.md')
    expect(page).toContain('tags: [deploys]  # mine\n')
    const properties = propertiesOf(page)
    for (const key of ['type', 'description', 'generated', 'verified']) {
      expect(properties).not.toHaveProperty(key)
    }
    expect(Object.keys(properties).filter((key) => key.startsWith('x-openwaggle'))).toEqual([])
    expect(properties).toMatchObject({ 'memory-id': id, 'memory-source': 'chat-1' })
    expect(
      page.endsWith('---\nDeploys go through staging, always.\n\nStaging runs the full suite.\n'),
    ).toBe(true)
  })

  it('pins one in the new layout, and removes it', async () => {
    const vault = await vaultWith()
    await vault.write(file, EARLIER_PAGE)

    await vault.provider.setLoad({ scope: PERSONAL, id, load: 'always', signal: SIGNAL })

    const pinned = await vault.read(file)
    expect(propertiesOf(pinned)).toMatchObject({ openwaggle: 'always', 'memory-id': id })
    expect(pinned).toContain('tags: [deploys]  # mine\n')
    expect(
      pinned.endsWith(
        '---\nConfirmed: deploys go through staging first.\n\nStaging runs the full suite.\n',
      ),
    ).toBe(true)
    expect(await vault.list(PERSONAL, 'always')).toMatchObject([{ id, load: 'always' }])
    const { deleted } = await vault.provider.delete({ scope: PERSONAL, ids: [id], signal: SIGNAL })
    expect(deleted).toEqual([id])
    expect(await vault.pages()).toEqual([])
  })
})
