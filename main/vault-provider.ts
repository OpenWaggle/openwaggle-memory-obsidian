/**
 * The `obsidian` Memory provider (OpenWaggle #622, decision 24): the user's existing Obsidian
 * vault, read from its Markdown files directly, so Obsidian need not run.
 *
 * - Every page is a note of Personal notes, except pages in hidden folders (`.obsidian/` and
 *   `.trash/` among them), in folders the user left out, in project folders, and pages marked
 *   `openwaggle: never`, which are never read. Pages marked `openwaggle: always` load at the start
 *   of a Session; Pin and Unpin set or clear the mark (`setLoad`).
 * - The agent writes, corrects and removes only its own pages, in `OpenWaggle/` (or the folder
 *   the user chose); the user's pages come back as read-only notes.
 * - A project's notes live in `<agent folder>/Projects/<project name>/`; a `Projects/` folder used
 *   before the agent's folder moved stays the projects' (`projects.ts`).
 * - Search is word search (FTS5) and, when OpenWaggle's embedding model is ready, meaning search,
 *   over an index in OpenWaggle's data folder; each result is a page with the passage that matched.
 */
import {
  defineMemoryProvider,
  type ExtensionEmbeddingsSdk,
  type ExtensionSqliteDatabase,
  type MemoryProviderListNotesRequest,
  type MemoryProviderListNotesResult,
  type MemoryProviderScope,
  type MemoryProviderSearchResult,
  type MemoryProviderStatus,
} from '@openwaggle/extension-sdk'
import { projectsRootOf, scopeFolders, vaultLayout, type VaultLayout } from '../shared/layout.ts'
import { vaultNameOf } from '../shared/open-url.ts'
import { readSettings, type VaultSettings } from '../shared/settings.ts'
import { VAULT_PROVIDER_ID, VAULT_SETTINGS_SECTION_ID } from '../shared/database.ts'
import { settlePageBackups } from './page-backup.ts'
import { ensureProjectFolder, projectFolders, projectRoots, recordProjectRoot } from './projects.ts'
import { openVaultRoot, pageStat, VaultUnavailableError } from './vault-files.ts'
import { type IndexedPage, VaultIndex } from './vault-index.ts'
import { createVaultMeaning } from './vault-meaning.ts'
import { NoteGoneError, refusing } from './refusals.ts'
import {
  byExpiry,
  type NoteContext,
  sharedNoteIds,
  type VaultNote,
  vaultNotes,
  withPageText,
} from './vault-notes.ts'
import {
  refreshVaultIndex,
  reindexPages,
  SILENT_LOGGER,
  type VaultLogger,
} from './vault-refresh.ts'
import { fused, wordSearch } from './vault-search.ts'
import {
  deleteAgentNotes,
  refuseShared,
  saveAgentNote,
  setNoteLoad,
  type StoreContext,
} from './vault-store.ts'
import {
  createVaultWatcher,
  nodeWatchVault,
  type OwnWrite,
  type WatchVault,
} from './vault-watch.ts'

const DEFAULT_SEARCH_LIMIT = 10
const PERSONAL: MemoryProviderScope = { kind: 'personal' }

/** The database the provider works on, or why it could not be opened. */
export type VaultDatabase =
  | { readonly kind: 'open'; readonly db: ExtensionSqliteDatabase }
  | { readonly kind: 'unavailable'; readonly message: string }

export interface VaultProviderOptions {
  readonly database: VaultDatabase
  readonly embeddings: ExtensionEmbeddingsSdk | undefined
  /** Tells OpenWaggle the notes changed outside a tool call (`sdk.memory.notifyChanged`). */
  readonly notifyChanged?: () => void
  /** How the vault is watched; null walks it at every operation instead. */
  readonly watch?: WatchVault | null
  readonly now?: () => number
  readonly logger?: VaultLogger
}

interface VaultContext {
  readonly db: ExtensionSqliteDatabase
  readonly root: string
  readonly settings: VaultSettings
  readonly layout: VaultLayout
  readonly index: VaultIndex
  readonly pages: readonly IndexedPage[]
  readonly noteContext: NoteContext
  readonly now: number
  readonly logger: VaultLogger
}

function scopeKey(scope: MemoryProviderScope) {
  return scope.kind === 'personal' ? 'personal' : `project:${scope.projectPath}`
}

/** `work`'s result, or the abort reason as soon as `signal` aborts; `work` carries on. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined) {
  if (signal === undefined) return work
  work.catch(() => undefined)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/** Runs one operation at a time, in the order they came. */
function createQueue() {
  let tail: Promise<unknown> = Promise.resolve()
  return <T>(run: () => Promise<T>) => {
    const result = tail.then(run, run)
    tail = result.catch(() => undefined)
    return result
  }
}

function notesOf(context: VaultContext, scope: MemoryProviderScope) {
  return vaultNotes(context.pages, context.noteContext, scope)
}

function bodiesOf(context: VaultContext) {
  return (paths: readonly string[]) => context.index.bodiesOf(paths)
}

/** The note as the index reads it now, after a write. */
async function noteAfterWrite(context: VaultContext, scope: MemoryProviderScope, id: string) {
  const pages = await context.index.readablePages()
  const held = vaultNotes(pages, context.noteContext, scope).find(
    (note) => note.owner === 'agent' && note.note.id === id,
  )
  if (held === undefined) throw new Error(`The vault lost note "${id}" right after saving it.`)
  return held.note
}

/** What the store needs to write in one set of notes. */
function storeContext(context: VaultContext, scope: MemoryProviderScope) {
  const agentFolder =
    scope.kind === 'project'
      ? context.layout.projectFolderOf(scope.projectPath)
      : context.layout.agentFolder
  if (agentFolder === null) throw new Error('The project has no folder in the vault.')
  const store: StoreContext = {
    root: context.root,
    db: context.db,
    agentFolder,
    notes: notesOf(context, scope),
    shared: sharedNoteIds(context.pages, context.noteContext, scope),
    now: context.now,
    logger: context.logger,
  }
  return store
}

/** Whether any of `held` changed or went since the walk that indexed it. */
async function anyChanged(root: string, held: readonly VaultNote[]) {
  const stamps = await Promise.all(
    held.map((note) => pageStat(root, note.page.path).catch(() => null)),
  )
  return stamps.some((stamp, index) => {
    const page = held[index]?.page
    return stamp === null || stamp.modifiedAt !== page?.modifiedAt || stamp.size !== page.size
  })
}

/** A read whose notes reach the model: its answer and the notes it returns. */
interface CheckedRead<T> {
  readonly value: T
  readonly held: readonly VaultNote[]
}

async function listNotes(context: VaultContext, request: MemoryProviderListNotesRequest) {
  // Filtered first, so a list of the pinned pages reads only their text.
  const held = byExpiry(notesOf(context, request.scope), request.expiry, context.now).filter(
    (note) => request.load === undefined || (note.note.load ?? 'on-demand') === request.load,
  )
  const read: CheckedRead<MemoryProviderListNotesResult> = {
    value: { notes: await withPageText(held, bodiesOf(context)) },
    held,
  }
  return read
}

export function createVaultProvider(options: VaultProviderOptions) {
  const now = options.now ?? Date.now
  const logger = options.logger ?? SILENT_LOGGER
  const database = options.database
  const db = database.kind === 'open' ? database.db : null
  const index = db === null ? null : new VaultIndex(db)
  const meaning =
    db === null ? null : createVaultMeaning({ db, embeddings: options.embeddings, logger })
  const watcher = createVaultWatcher({
    watch: options.watch === undefined ? nodeWatchVault : options.watch,
    onChanged: () => options.notifyChanged?.(),
    now,
    onError: (error) => {
      logger.warn('The vault watcher stopped; the vault is walked at each operation instead', {
        error: error instanceof Error ? error.name : 'unknown',
      })
    },
  })
  const exclusive = createQueue()
  let walkedWith = ''

  function openDatabase() {
    if (database.kind === 'unavailable') throw new Error(database.message)
    if (db === null || index === null) throw new Error('The vault index is not open.')
    return { db, index }
  }

  /** Walks the vault into the index; a change the watcher sees meanwhile needs another walk. */
  async function walk(vaultIndex: VaultIndex, root: string, layout: VaultLayout) {
    const started = now()
    watcher.walking()
    try {
      await refreshVaultIndex({ index: vaultIndex, root, layout, logger })
    } catch (error) {
      watcher.walked(started, false)
      throw error
    }
    watcher.walked(started)
  }

  /**
   * Brings the index up to date and runs `run` on the vault, giving each project `scopes` names a
   * folder first. One operation runs at a time. The vault is walked unless the watcher saw nothing
   * change, and always for a write (`fresh`), which then checks each page again right before it
   * changes it (`vault-store.ts`). When OpenWaggle gives up on the operation (its signal aborts),
   * the caller is answered at once, but a walk under way finishes, so the first index of a large
   * vault is built across operations instead of started again by each; `run` does not start
   * after the abort.
   */
  function inVault<T>(
    scopes: readonly MemoryProviderScope[],
    signal: AbortSignal | undefined,
    run: (context: VaultContext) => Promise<T>,
    fresh = false,
  ) {
    const work = exclusive(async () => {
      signal?.throwIfAborted()
      const opened = openDatabase()
      const settings = await readSettings(opened.db)
      const root = await openVaultRoot(settings.vaultPath)
      const emptied = await opened.index.useRoot(root)
      // Before anything reads the vault, so a page a crash left cut short is never shown or
      // edited into a state its backup can no longer be put back over.
      const restored: string[] = []
      for (const settled of await settlePageBackups(opened.db, root, now())) {
        logger.warn('Settled a vault page backup a write left', settled)
        if (settled.outcome === 'restored') restored.push(settled.path)
      }
      let projects = await projectFolders(opened.db)
      for (const scope of scopes) {
        if (scope.kind === 'project' && !projects.has(scope.projectPath)) {
          projects = await ensureProjectFolder(opened.db, scope.projectPath)
        }
      }
      const roots =
        projects.size === 0
          ? await projectRoots(opened.db)
          : await recordProjectRoot(opened.db, projectsRootOf(settings.agentFolder))
      const layout = vaultLayout(settings, projects, roots)
      watcher.ensure(root, layout)
      const walkKey = JSON.stringify([root, settings])
      if (fresh || emptied || walkKey !== walkedWith || watcher.needsWalk(now())) {
        await walk(opened.index, root, layout)
        walkedWith = walkKey
      }
      if (restored.length > 0) {
        await reindexPages({ index: opened.index, root, paths: restored, logger })
      }
      signal?.throwIfAborted()
      const context: VaultContext = {
        db: opened.db,
        root,
        settings,
        layout,
        index: opened.index,
        pages: await opened.index.readablePages(),
        // Obsidian names a vault after the folder it was opened at, which may be a link to `root`.
        noteContext: { layout, vaultName: vaultNameOf(settings.vaultPath ?? root) },
        now: now(),
        logger,
      }
      try {
        return await run(context)
      } finally {
        meaning?.catchUp()
      }
    })
    return untilAborted(work, signal)
  }

  /** Records the pages a write touched, so the index and the watcher know them at once. */
  async function wrote(context: VaultContext, paths: readonly string[]) {
    const writes = await Promise.all(
      paths.map(async (pagePath) => {
        const found = await pageStat(context.root, pagePath).catch(() => null)
        const write: OwnWrite = {
          path: pagePath,
          stamp: found === null ? null : { modifiedAt: found.modifiedAt, size: found.size },
        }
        return write
      }),
    )
    watcher.ownWrites(writes, now())
    await reindexPages({ index: context.index, root: context.root, paths, logger })
  }

  /**
   * Runs `read`, then checks that the pages it returns are as the walk saw them: when one changed
   * or went (the watcher can miss a change, or not have reported it yet), walks the vault and runs
   * `read` once more, so a page marked `never` or emptied meanwhile does not reach the model.
   */
  async function checkedRead<T>(
    context: VaultContext,
    read: (context: VaultContext) => Promise<CheckedRead<T>>,
  ) {
    const first = await read(context)
    if (!(await anyChanged(context.root, first.held))) return first.value
    await walk(context.index, context.root, context.layout)
    const again: VaultContext = {
      ...context,
      pages: await context.index.readablePages(),
      now: now(),
    }
    return (await read(again)).value
  }

  async function search(
    context: VaultContext,
    scope: MemoryProviderScope,
    query: string,
    limit: number,
    signal: AbortSignal,
  ) {
    const current = new Map(
      byExpiry(notesOf(context, scope), 'current', context.now).map((held) => [
        held.page.path,
        held,
      ]),
    )
    const input = {
      query,
      folders: scopeFolders(context.layout, scope),
      limit,
      accept: (pagePath: string) => current.has(pagePath),
    }
    const word = await wordSearch(context.db, input)
    const meant = (await meaning?.search(input, signal).catch(() => [])) ?? []
    const hits = fused(word, meant, limit).flatMap((hit) => {
      const held = current.get(hit.path)
      return held === undefined ? [] : [{ hit, held }]
    })
    const found = hits.map((entry) => entry.held)
    const notes = await withPageText(found, bodiesOf(context))
    const results = hits.map(({ hit, held }, position) => {
      const passage = hit.passage.trim()
      const result: MemoryProviderSearchResult = {
        note: notes[position] ?? held.note,
        score: hit.score,
        ...(held.owner === 'user' && passage !== '' ? { passage } : {}),
      }
      return result
    })
    const read: CheckedRead<MemoryProviderSearchResult[]> = { value: results, held: found }
    return read
  }

  const provider = defineMemoryProvider({
    id: VAULT_PROVIDER_ID,
    name: 'Obsidian vault',
    description:
      'Your existing Obsidian vault: every page is searchable, and the agent writes its own pages in OpenWaggle/.',
    storageKind: 'local',
    scopes: ['personal', 'project'],
    settingsSectionId: VAULT_SETTINGS_SECTION_ID,
    list: (request) =>
      inVault([request.scope], request.signal, async (context) =>
        // The pinned pages load into every Session, so they are checked as search results are.
        request.load === 'always'
          ? checkedRead(context, (current) => listNotes(current, request))
          : (await listNotes(context, request)).value,
      ),
    search: (request) =>
      inVault([request.scope], request.signal, async (context) => ({
        results: await checkedRead(context, (current) =>
          search(
            current,
            request.scope,
            request.query,
            request.limit ?? DEFAULT_SEARCH_LIMIT,
            request.signal,
          ),
        ),
      })),
    save: (request) => {
      const movedFrom =
        request.movedFrom !== undefined && scopeKey(request.movedFrom) !== scopeKey(request.scope)
          ? request.movedFrom
          : undefined
      return refusing(
        'save',
        inVault(
          movedFrom === undefined ? [request.scope] : [request.scope, movedFrom],
          request.signal,
          async (context) => {
            const store = storeContext(context, request.scope)
            if (movedFrom !== undefined) {
              refuseShared(sharedNoteIds(context.pages, context.noteContext, movedFrom), [
                request.note.id,
              ])
            }
            const moved =
              movedFrom === undefined
                ? undefined
                : notesOf(context, movedFrom).find(
                    (held) => held.owner === 'agent' && held.note.id === request.note.id,
                  )
            const outcome = await saveAgentNote(store, request.note, request.replaces ?? [], moved)
            await wrote(context, outcome.touched)
            return {
              note: await noteAfterWrite(context, request.scope, request.note.id),
              replaced: outcome.replaced,
            }
          },
          true,
        ),
      )
    },
    delete: (request) =>
      refusing(
        'delete',
        inVault(
          [request.scope],
          request.signal,
          async (context) => {
            const outcome = await deleteAgentNotes(
              storeContext(context, request.scope),
              request.ids,
            )
            await wrote(context, outcome.touched)
            return { deleted: outcome.deleted }
          },
          true,
        ),
      ),
    listBySourceSession: (request) =>
      inVault(
        request.scope === undefined ? [] : [request.scope],
        request.signal,
        async (context) => {
          const scopes: readonly MemoryProviderScope[] =
            request.scope === undefined
              ? [
                  PERSONAL,
                  ...[...(await projectFolders(context.db)).keys()].map(
                    (projectPath) =>
                      ({ kind: 'project', projectPath }) satisfies MemoryProviderScope,
                  ),
                ]
              : [request.scope]
          const notes = scopes.flatMap((scope) =>
            notesOf(context, scope)
              .filter(
                (held: VaultNote) =>
                  held.owner === 'agent' && held.note.sourceSessionId === request.sourceSessionId,
              )
              .map((held) => ({ scope, note: held.note })),
          )
          return { notes }
        },
      ),
    setLoad: (request) =>
      refusing(
        request.load === 'always' ? 'pin' : 'unpin',
        inVault(
          [request.scope],
          request.signal,
          async (context) => {
            const touched = await setNoteLoad(
              storeContext(context, request.scope),
              request.id,
              request.load,
            )
            if (touched === null) {
              throw new NoteGoneError(request.id)
            }
            await wrote(context, [touched])
          },
          true,
        ),
      ),
    getStatus: async () => {
      try {
        const opened = openDatabase()
        await opened.index.refuseNewer()
        await openVaultRoot((await readSettings(opened.db)).vaultPath)
        const status: MemoryProviderStatus = { state: 'ready' }
        return status
      } catch (error) {
        const status: MemoryProviderStatus =
          error instanceof VaultUnavailableError
            ? { state: error.state, message: error.message }
            : {
                state: 'unavailable',
                message: error instanceof Error ? error.message : 'The vault cannot be read.',
              }
        return status
      }
    },
  })

  return {
    provider,
    /** Waits for background meaning indexing to finish (tests). */
    settled: () => meaning?.settled() ?? Promise.resolve(),
    stop: () => {
      watcher.stop()
      meaning?.stop()
    },
  }
}
