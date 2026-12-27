import { describe, test } from 'bun:test'
import { runMemoryProviderContractTests } from '@openwaggle/extension-sdk/testing'
import { createFakeEmbeddings } from './support/fake-embeddings.ts'
import { testVault } from './support/test-vault.ts'

async function contractVault(withEmbeddings: boolean) {
  const vault = await testVault(withEmbeddings ? { embeddings: createFakeEmbeddings() } : {})
  return { provider: vault.provider, cleanup: vault.cleanup }
}

runMemoryProviderContractTests({
  name: 'Obsidian vault provider: Memory provider contract (word search)',
  runner: { describe, test },
  createProvider: () => contractVault(false),
})

runMemoryProviderContractTests({
  name: 'Obsidian vault provider: Memory provider contract (word and meaning search)',
  runner: { describe, test },
  createProvider: () => contractVault(true),
})
