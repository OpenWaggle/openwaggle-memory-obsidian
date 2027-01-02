/**
 * Brings the index up to date with the vault (OpenWaggle #622, decision 24): a walk of the
 * vault's folders, a size and modification time for each page, and a read of only the pages that
 * changed since the index last saw them. A page that is gone, or now in a left-out folder, leaves
 * the index. The provider runs it at the start of every write, and of a read unless its watcher
 * saw nothing change (`vault-watch.ts`), and runs `reindexPages` on the pages it just wrote.
 */
import { readVaultPage } from '../shared/page-file.ts'
import { pageTitle } from '../shared/page-names.ts'
import { pagePassages } from '../shared/passages.ts'
import { pageStat, readPageFile, type VaultFileStat, walkVault } from './vault-files.ts'
import type { IndexedPage, PagePassages, ReadPage, VaultIndex } from './vault-index.ts'
import type { VaultLayout } from '../shared/layout.ts'

/** Pages read at once when many changed, as on the first walk of a vault. */
const READ_CONCURRENCY = 16

/**
 * Where the provider reports what it skipped, by path only: never a page's text. `debug` is for
 * what is expected and needs no attention, such as another process setting up the index first.
 */
export interface VaultLogger {
  readonly warn: (message: string, details: Readonly<Record<string, unknown>>) => void
  readonly debug: (message: string, details: Readonly<Record<string, unknown>>) => void
}

export const SILENT_LOGGER: VaultLogger = { warn: () => undefined, debug: () => undefined }

function fileName(pagePath: string) {
  return pagePath.slice(pagePath.lastIndexOf('/') + 1)
}

function stamped(found: VaultFileStat) {
  return {
    path: found.path,
    modifiedAt: found.modifiedAt,
    createdAt: found.createdAt,
    size: found.size,
  }
}

/** What the index keeps of a page read now, and its passages; none for one Memory leaves out. */
export function indexedPageOf(found: VaultFileStat, content: string | null, logger: VaultLogger) {
  const skipped: IndexedPage = {
    ...stamped(found),
    kind: 'skipped',
    load: 'on-demand',
    agent: null,
  }
  const left: ReadPage = { page: skipped, body: '', passages: null }
  if (content === null) return left
  const reading = readVaultPage(content, {
    createdAt: found.createdAt,
    updatedAt: found.modifiedAt,
  })
  if (reading.kind === 'never') {
    const never: ReadPage = { ...left, page: { ...skipped, kind: 'never' } }
    return never
  }
  if (reading.headerErrors !== undefined) {
    // The codes only: YAML's messages quote the header's lines.
    logger.warn('Read a vault page whose header does not parse as plain text', {
      path: found.path,
      errors: reading.headerErrors,
    })
  }
  if (reading.agentReason !== undefined) {
    logger.warn("Read a vault page with an unreadable OpenWaggle header as the user's page", {
      path: found.path,
      reason: reading.agentReason,
    })
  }
  const page: IndexedPage = {
    ...stamped(found),
    kind: 'page',
    load: reading.load,
    agent: reading.agent,
  }
  const body = reading.agent === null ? reading.body : (reading.agent.note.details ?? '')
  const passages: PagePassages = {
    title: reading.agent?.note.text ?? pageTitle(fileName(found.path)),
    passages: pagePassages(body),
  }
  const read: ReadPage = { page, body, passages }
  return read
}

async function readChanged(root: string, found: VaultFileStat, logger: VaultLogger) {
  try {
    return indexedPageOf(found, await readPageFile(root, found.path), logger)
  } catch (error) {
    logger.warn('Skipped a vault page it could not read', {
      path: found.path,
      error: error instanceof Error ? error.name : 'unknown',
    })
    return indexedPageOf(found, null, logger)
  }
}

async function readAll(root: string, found: readonly VaultFileStat[], logger: VaultLogger) {
  const read: ReadPage[] = []
  for (let start = 0; start < found.length; start += READ_CONCURRENCY) {
    const batch = found.slice(start, start + READ_CONCURRENCY)
    read.push(...(await Promise.all(batch.map((item) => readChanged(root, item, logger)))))
  }
  return read
}

/** Walks the vault and records what changed; returns whether anything did. */
export async function refreshVaultIndex(input: {
  readonly index: VaultIndex
  readonly root: string
  readonly layout: VaultLayout
  readonly logger: VaultLogger
  readonly signal?: AbortSignal | undefined
}) {
  const found = await walkVault(input.root, input.layout, input.signal)
  const known = await input.index.stamps()
  const seen = new Set(found.map((item) => item.path))
  const changed = found.filter((item) => {
    const stamp = known.get(item.path)
    return stamp?.modifiedAt !== item.modifiedAt || stamp.size !== item.size
  })
  const removed = [...known.keys()].filter((pagePath) => !seen.has(pagePath))
  if (changed.length === 0 && removed.length === 0) return false
  await input.index.apply(await readAll(input.root, changed, input.logger), removed)
  return true
}

/** Reads again the pages at `paths` that the provider just wrote or removed. */
export async function reindexPages(input: {
  readonly index: VaultIndex
  readonly root: string
  readonly paths: readonly string[]
  readonly logger: VaultLogger
}) {
  const found: VaultFileStat[] = []
  const removed: string[] = []
  for (const pagePath of new Set(input.paths)) {
    const stat = await pageStat(input.root, pagePath)
    if (stat === null) removed.push(pagePath)
    else found.push(stat)
  }
  await input.index.apply(await readAll(input.root, found, input.logger), removed)
}
