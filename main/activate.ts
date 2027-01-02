/**
 * The extension's `trusted.main` module: registers the `obsidian` Memory provider. OpenWaggle
 * unregisters it when the extension stops; the cleanup stops the vault watcher and the background
 * meaning indexing, and closes the database.
 */
import type { ExtensionMainActivate, ExtensionSqliteSdk } from '@openwaggle/extension-sdk'
import { isVersionGuardFailure, openVaultDatabase, VAULT_PROVIDER_ID } from '../shared/database.ts'
import { createVaultProvider, type VaultDatabase } from './vault-provider.ts'
import type { VaultLogger } from './vault-refresh.ts'

/**
 * The extension's one place that writes to the console, since the SDK gives a main module no
 * logger. Messages name pages by path only, never their text.
 */
const logger: VaultLogger = {
  warn: (message, details) => {
    console.warn(`[memory-obsidian] ${message}`, details)
  },
  debug: (message, details) => {
    console.debug(`[memory-obsidian] ${message}`, details)
  },
}

/**
 * A first open that failed: at debug when a migration's guard failed, which is expected when the
 * app and its Session Host set up or migrate the file at once; at warn otherwise.
 */
function logFirstFailure(error: unknown) {
  const details = { error: error instanceof Error ? error.message : String(error) }
  if (isVersionGuardFailure(error)) {
    logger.debug(
      'Another process set up or migrated the vault index first; opening it again',
      details,
    )
    return
  }
  logger.warn('Opening the vault index failed once; trying again', details)
}

async function openDatabase(sqlite: ExtensionSqliteSdk | undefined) {
  if (sqlite === undefined) {
    return {
      kind: 'unavailable',
      message: 'This version of OpenWaggle has no extension SQLite, which the vault index needs.',
    } satisfies VaultDatabase
  }
  try {
    const db = await openVaultDatabase(sqlite, undefined, logFirstFailure)
    return { kind: 'open', db } satisfies VaultDatabase
  } catch (error) {
    return {
      kind: 'unavailable',
      message: error instanceof Error ? error.message : 'The vault index cannot be opened.',
    } satisfies VaultDatabase
  }
}

export const activate: ExtensionMainActivate = async ({ sdk }) => {
  const memory = sdk.memory
  if (memory === undefined) return undefined
  const database = await openDatabase(sdk.sqlite)
  const vault = createVaultProvider({
    database,
    embeddings: sdk.embeddings,
    notifyChanged: () => memory.notifyChanged(VAULT_PROVIDER_ID),
    logger,
  })
  const unregister = memory.registerProvider(vault.provider)
  // Builds the index and starts the watcher before the first Session asks, when a vault is chosen.
  void vault.provider
    .list({ scope: { kind: 'personal' }, load: 'always', signal: AbortSignal.timeout(120_000) })
    .catch(() => undefined)
  return async () => {
    unregister()
    vault.stop()
    if (database.kind === 'open') await database.db.close().catch(() => undefined)
  }
}
