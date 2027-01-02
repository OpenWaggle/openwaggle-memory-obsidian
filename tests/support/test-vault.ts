/**
 * A temporary vault with the provider over it, for tests: the vault is a folder of its own, the
 * index a `bun:sqlite` database in memory, and the vault is walked at every operation (no
 * watcher) unless a test passes one.
 */
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  ExtensionEmbeddingsSdk,
  MemoryProviderScope,
  MemoryProviderWriteNote,
} from '@openwaggle/extension-sdk'
import { openVaultDatabase } from '../../shared/database.ts'
import { DEFAULT_SETTINGS, type VaultSettings, writeSettings } from '../../shared/settings.ts'
import { createVaultProvider } from '../../main/vault-provider.ts'
import type { VaultLogger } from '../../main/vault-refresh.ts'
import type { WatchVault } from '../../main/vault-watch.ts'
import { createTestSqlite } from './test-sqlite.ts'

export const NOW = Date.UTC(2026, 11, 20, 9, 30)
export const PERSONAL: MemoryProviderScope = { kind: 'personal' }
export const SIGNAL = new AbortController().signal

export function writeNote(
  fields: Partial<MemoryProviderWriteNote> & Pick<MemoryProviderWriteNote, 'id' | 'text'>,
) {
  const note: MemoryProviderWriteNote = {
    load: 'on-demand',
    createdAt: NOW,
    updatedAt: NOW,
    generatedBy: 'agent',
    ...fields,
  }
  return note
}

export interface TestVaultOptions {
  readonly settings?: Partial<VaultSettings>
  readonly embeddings?: ExtensionEmbeddingsSdk
  readonly watch?: WatchVault | null
  readonly notifyChanged?: () => void
  readonly now?: () => number
  readonly logger?: VaultLogger
}

export async function testVault(options: TestVaultOptions = {}) {
  const folder = await mkdtemp(path.join(tmpdir(), 'ow-vault-'))
  const vault = path.join(folder, 'My Vault')
  // Obsidian makes this folder when it first opens a vault.
  await mkdir(path.join(vault, '.obsidian'), { recursive: true })
  const sqlite = createTestSqlite()
  const db = await openVaultDatabase(sqlite)
  await writeSettings(db, { ...DEFAULT_SETTINGS, vaultPath: vault, ...options.settings })
  const created = createVaultProvider({
    database: { kind: 'open', db },
    embeddings: options.embeddings,
    watch: options.watch ?? null,
    ...(options.notifyChanged === undefined ? {} : { notifyChanged: options.notifyChanged }),
    now: options.now ?? (() => NOW),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  })
  const { provider } = created
  const file = (relative: string) => path.join(vault, ...relative.split('/'))

  async function pages(relative = ''): Promise<string[]> {
    const entries = await readdir(file(relative), { withFileTypes: true }).catch(() => [])
    const found: string[] = []
    for (const entry of entries) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) found.push(...(await pages(child)))
      else found.push(child)
    }
    return found.toSorted()
  }

  return {
    folder,
    vault,
    db,
    sqlite,
    provider,
    settled: created.settled,
    file,
    write: async (relative: string, content: string | Uint8Array) => {
      await mkdir(path.dirname(file(relative)), { recursive: true })
      await writeFile(file(relative), content)
    },
    read: (relative: string) => readFile(file(relative), 'utf8'),
    exists: (relative: string) =>
      lstat(file(relative)).then(
        () => true,
        () => false,
      ),
    remove: (relative: string) => rm(file(relative), { recursive: true, force: true }),
    pages,
    settings: (settings: Partial<VaultSettings>) =>
      writeSettings(db, { ...DEFAULT_SETTINGS, vaultPath: vault, ...settings }),
    list: async (scope: MemoryProviderScope = PERSONAL, load?: MemoryProviderWriteNote['load']) =>
      (await provider.list({ scope, signal: SIGNAL, ...(load === undefined ? {} : { load }) }))
        .notes,
    search: async (query: string, scope: MemoryProviderScope = PERSONAL, limit?: number) =>
      (
        await provider.search({
          scope,
          query,
          signal: SIGNAL,
          ...(limit === undefined ? {} : { limit }),
        })
      ).results,
    save: (
      note: MemoryProviderWriteNote,
      extra: { readonly replaces?: readonly string[]; readonly scope?: MemoryProviderScope } = {},
    ) =>
      provider.save({
        scope: extra.scope ?? PERSONAL,
        note,
        signal: SIGNAL,
        ...(extra.replaces === undefined ? {} : { replaces: extra.replaces }),
      }),
    cleanup: async () => {
      created.stop()
      sqlite.closeAll()
      await rm(folder, { recursive: true, force: true })
    },
  }
}

export type TestVault = Awaited<ReturnType<typeof testVault>>
