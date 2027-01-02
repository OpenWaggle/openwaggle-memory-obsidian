/** The messages the README quotes are the ones the extension gives. */
import { describe, expect, it } from 'bun:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { NewerIndexError } from '../main/vault-index.ts'
import { NewerVaultDatabaseError } from '../shared/database.ts'

describe('the README', () => {
  it('quotes what a newer database and a newer index say, word for word', async () => {
    const readme = (
      await readFile(path.join(import.meta.dirname, '..', 'README.md'), 'utf8')
    ).replaceAll(/\s+/g, ' ')

    expect(readme).toContain(`"${new NewerVaultDatabaseError(2).message}"`)
    expect(readme).toContain(`"${new NewerIndexError(2).message}"`)
  })
})
