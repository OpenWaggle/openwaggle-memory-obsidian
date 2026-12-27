import { afterEach, describe, expect, it } from 'bun:test'
import { utimes } from 'node:fs/promises'
import { createFakeEmbeddings } from './support/fake-embeddings.ts'
import { type TestVault, testVault, writeNote } from './support/test-vault.ts'

const vaults: TestVault[] = []

async function vaultWith(options: Parameters<typeof testVault>[0] = {}) {
  const vault = await testVault(options)
  vaults.push(vault)
  return vault
}

afterEach(async () => {
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

describe('vault word search (decision 24)', () => {
  it('returns each page by its title with the passage that matched and a score, best first', async () => {
    const vault = await vaultWith()
    await vault.write(
      'Taxes.md',
      `# Household\n${'Groceries and rent. '.repeat(40)}\n\n## Taxes\nThe quarterly tax spreadsheet lives in Documents/2026.`,
    )
    await vault.write('Other.md', 'Nothing about money here.')

    const [result, ...rest] = await vault.search('spreadsheet')

    expect(rest).toEqual([])
    expect(result?.note).toMatchObject({ id: 'Taxes.md', text: 'Taxes', readOnly: true })
    expect(result?.passage).toBe('## Taxes\nThe quarterly tax spreadsheet lives in Documents/2026.')
    expect(Number.isFinite(result?.score)).toBe(true)
  })

  it('ranks pages with every word before pages with some, and matches word starts', async () => {
    const vault = await vaultWith()
    await vault.write('Some.md', 'Train tickets.')
    await vault.write('Every.md', 'Night train tickets in sleeper cabins.')

    const results = await vault.search('night ticket')

    expect(results.map((result) => result.note.id)).toEqual(['Every.md', 'Some.md'])
  })

  it('counts the title above the text, and ignores accents and letter case', async () => {
    const vault = await vaultWith()
    await vault.write('Café.md', 'Where to sit.')
    await vault.write('Places.md', 'A cafe near the station.')

    const results = await vault.search('CAFE')

    expect(results.map((result) => result.note.id)).toEqual(['Café.md', 'Places.md'])
  })

  it("finds the agent's own pages by their note, with no passage", async () => {
    const vault = await vaultWith()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers green tea', details: 'Sencha.' }))

    const [result] = await vault.search('green')

    expect(result?.note).toMatchObject({ id: 'n_1', text: 'Prefers green tea', details: 'Sencha.' })
    expect(result?.passage).toBeUndefined()
  })

  it('follows the vault as pages change, keeping its index outside the vault', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', 'Window seat.')
    expect((await vault.search('window')).map((result) => result.note.id)).toEqual(['Travel.md'])

    await vault.write('Travel.md', 'Aisle seat, always.')
    await utimes(vault.file('Travel.md'), new Date(), new Date(Date.now() + 5_000))

    expect(await vault.search('window')).toEqual([])
    expect((await vault.search('aisle')).map((result) => result.note.id)).toEqual(['Travel.md'])
    expect(await vault.pages()).toEqual(['Travel.md'])
  })

  it('finds nothing for a query with no words, and lets no FTS5 operator through', async () => {
    const vault = await vaultWith()
    await vault.write('Travel.md', 'Window seat.')

    expect(await vault.search('***')).toEqual([])
    expect((await vault.search('window" OR NEAR(')).map((result) => result.note.id)).toEqual([
      'Travel.md',
    ])
  })
})

describe('vault meaning search (decision 24)', () => {
  it('gives word results at once, and joins meaning results once the model is ready', async () => {
    const embeddings = createFakeEmbeddings({ ready: false })
    const vault = await vaultWith({ embeddings })
    await vault.write('Garage.md', 'The car needs new tyres before winter.')
    await vault.write('Automobile insurance.md', 'Renew the policy in May.')

    const before = await vault.search('automobile')
    expect(before.map((result) => result.note.id)).toEqual(['Automobile insurance.md'])
    await vault.settled()
    expect(embeddings.calls.passage).toBe(0)

    embeddings.makeReady()
    await vault.search('automobile')
    await vault.settled()
    const after = await vault.search('automobile')

    expect(after.map((result) => result.note.id).toSorted()).toEqual([
      'Automobile insurance.md',
      'Garage.md',
    ])
    expect(after.find((result) => result.note.id === 'Garage.md')?.passage).toBe(
      'The car needs new tyres before winter.',
    )
  })

  it('keeps meaning results inside the set searched', async () => {
    const embeddings = createFakeEmbeddings()
    const vault = await vaultWith({ embeddings })
    const project = { kind: 'project', projectPath: '/code/app' } as const
    await vault.save(writeNote({ id: 'n_p', text: 'The sedan is parked at the office' }), {
      scope: project,
    })
    await vault.write('Garage.md', 'The car needs new tyres.')
    await vault.list()
    await vault.settled()

    const personal = await vault.search('vehicle')

    expect(personal.map((result) => result.note.id)).toEqual(['Garage.md'])
  })
})
