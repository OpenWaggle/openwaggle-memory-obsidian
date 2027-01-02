/**
 * The provider logs through `VaultLogger`; only the extension's logger in `main/activate.ts` writes
 * to the console, and only it may call `console.debug`.
 */
import { describe, expect, it } from 'bun:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { SILENT_LOGGER } from '../main/vault-refresh.ts'

const root = path.join(import.meta.dirname, '..')

interface LintConfig {
  readonly rules: Readonly<Record<string, unknown>>
  readonly overrides: readonly {
    readonly files: readonly string[]
    readonly rules: Readonly<Record<string, unknown>>
  }[]
}

describe('logging', () => {
  it('allows console.debug only in the extension logger', async () => {
    const config = JSON.parse(
      await readFile(path.join(root, '.oxlintrc.json'), 'utf8'),
    ) as LintConfig

    expect(config.rules['no-console']).toEqual(['error', { allow: ['warn', 'error'] }])
    const debugAllowed = config.overrides.filter((override) =>
      JSON.stringify(override.rules['no-console'] ?? null).includes('debug'),
    )
    expect(debugAllowed.map((override) => override.files)).toEqual([['main/activate.ts']])
  })

  it('logs debug through the provider logger, which is silent by default', async () => {
    expect(SILENT_LOGGER.debug('Nothing', {})).toBeUndefined()
    const activate = await readFile(path.join(root, 'main', 'activate.ts'), 'utf8')
    expect(activate.match(/console\.debug\(/g)).toHaveLength(1)
    expect(activate).toContain('logger.debug(')
  })
})
