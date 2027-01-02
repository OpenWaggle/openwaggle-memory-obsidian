import { describe, test } from 'bun:test'
import {
  type MemoryProviderRefusedWriteCase,
  runMemoryProviderContractTests,
} from '@openwaggle/extension-sdk/testing'
import { createFakeEmbeddings } from './support/fake-embeddings.ts'
import { type TestVault, testVault, writeNote } from './support/test-vault.ts'

/** The vault of the contract case running now, which a refused write's `arrange` writes pages in. */
let current: TestVault | undefined

function vaultNow() {
  if (current === undefined) throw new Error('No contract vault is open.')
  return current
}

async function contractVault(withEmbeddings: boolean) {
  const vault = await testVault(withEmbeddings ? { embeddings: createFakeEmbeddings() } : {})
  current = vault
  return { provider: vault.provider, cleanup: vault.cleanup }
}

/** A write the provider declares; the vault provider declares every one. */
function writable<Request, Result>(write: ((request: Request) => Promise<Result>) | undefined) {
  if (write === undefined) throw new Error('The vault provider declares every write.')
  return write
}

/** Writes the provider understands and refuses, with a reason OpenWaggle shows. */
const REFUSED_WRITES: readonly MemoryProviderRefusedWriteCase[] = [
  {
    name: 'a save over a page written in Obsidian',
    arrange: () => vaultNow().write('Travel.md', 'Window seat.'),
    attempt: (provider, { scope, signal }) =>
      writable(provider.save)({
        scope,
        signal,
        note: writeNote({ id: 'Travel.md', text: 'Aisle seat' }),
      }),
  },
  {
    name: 'the removal of a page written in Obsidian',
    arrange: () => vaultNow().write('Travel.md', 'Window seat.'),
    attempt: (provider, { scope, signal }) =>
      writable(provider.delete)({ scope, signal, ids: ['Travel.md'] }),
  },
  {
    name: 'a correction of a note two pages carry',
    arrange: async (provider, { scope, signal }) => {
      await writable(provider.save)({
        scope,
        signal,
        note: writeNote({ id: 'n_1', text: 'Prefers tea' }),
      })
      const vault = vaultNow()
      await vault.write(
        'OpenWaggle/Prefers tea 1.md',
        await vault.read('OpenWaggle/Prefers tea.md'),
      )
    },
    attempt: (provider, { scope, signal }) =>
      writable(provider.save)({
        scope,
        signal,
        note: writeNote({ id: 'n_1', text: 'Prefers coffee' }),
      }),
  },
  {
    name: 'a pin of a page whose front matter is a list',
    arrange: () => vaultNow().write('Travel.md', '---\n- one\n- two\n---\nWindow seat.'),
    attempt: (provider, { scope, signal }) =>
      writable(provider.setLoad)({ scope, signal, id: 'Travel.md', load: 'always' }),
  },
  {
    name: 'a pin of a note the vault no longer holds',
    attempt: (provider, { scope, signal }) =>
      writable(provider.setLoad)({ scope, signal, id: 'Gone.md', load: 'always' }),
  },
]

runMemoryProviderContractTests({
  name: 'Obsidian vault provider: Memory provider contract (word search)',
  runner: { describe, test },
  createProvider: () => contractVault(false),
  refusedWrites: REFUSED_WRITES,
})

runMemoryProviderContractTests({
  name: 'Obsidian vault provider: Memory provider contract (word and meaning search)',
  runner: { describe, test },
  createProvider: () => contractVault(true),
  refusedWrites: REFUSED_WRITES,
})
