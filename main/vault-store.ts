/**
 * The provider's writes (OpenWaggle #622, decision 24). The agent writes, corrects and removes
 * only its own pages, in its folder; the user's pages are read-only to it, and a save or a removal
 * that names one fails before anything is written. A page is named after its note; a correction
 * replaces the page and renames it when it still has the name OpenWaggle gave it. Pinning is the
 * one change made to a user's page: its `openwaggle` property, spliced in place.
 *
 * The provider walks the vault before every write, and right before each page is replaced,
 * renamed away, removed or pinned it is read again (`agentPageNow`): a page whose size or
 * modification time changed since, or that no longer holds the agent's note with that ID, is left
 * as it is and the write fails, so an edit the person made meanwhile is never lost. A note ID that
 * two pages of the agent's folder carry, as a copy made in Obsidian or by a sync tool does, is
 * refused before anything is written.
 */
import type { ExtensionSqliteDatabase, MemoryNoteLoadKind } from '@openwaggle/extension-sdk'
import { type AgentNote, rewriteAgentPage, serializeAgentPage } from '../shared/agent-page.ts'
import { foldPath } from '../shared/layout.ts'
import { isNeverPage, PagePinError, readVaultPage, withPagePin } from '../shared/page-file.ts'
import { pageFileStem, pageTitle, uniquePageFileName } from '../shared/page-names.ts'
import { LOAD_PROPERTY, NEVER } from '../shared/page-pin.ts'
import { rewriteUserPage } from './page-backup.ts'
import {
  folderFileNames,
  folderOf,
  nameOf,
  PageExistsError,
  pageStat,
  readPageFile,
  readPageToRewrite,
  removePageFile,
  writePageFile,
} from './vault-files.ts'
import type { VaultNote } from './vault-notes.ts'
import type { VaultLogger } from './vault-refresh.ts'

/** How often a new page's name is chosen again when another write took it first. */
const NAME_ATTEMPTS = 5
const SAVING = 'saving a note'
const DELETING = 'removing a note'

/** A save or removal that names a page the user wrote; nothing was written. */
export class ReadOnlyPageError extends Error {
  readonly paths: readonly string[]
  constructor(notes: readonly VaultNote[]) {
    const named = notes
      .map((held) => `${held.note.id} (${JSON.stringify(held.note.text)})`)
      .join(', ')
    super(
      `${named} ${notes.length === 1 ? 'is a page' : 'are pages'} the user wrote in their vault; OpenWaggle never changes or removes them. Save a note of your own instead.`,
    )
    this.name = 'ReadOnlyPageError'
    this.paths = notes.map((held) => held.page.path)
  }
}

/** A page changed since the vault was walked, so the write left it as it is. */
export class PageChangedError extends Error {
  readonly path: string
  readonly doing: string
  constructor(pagePath: string, doing: string) {
    super(`${pagePath} changed while OpenWaggle was ${doing}, so it was left as it is; try again.`)
    this.name = 'PageChangedError'
    this.path = pagePath
    this.doing = doing
  }
}

/**
 * A save that wrote the note's page but could not remove its old page: the person changed it
 * meanwhile (`changed`), or removing it failed another way. The note is saved either way, and
 * both pages may carry its ID; the cause says why the old one stayed.
 */
export class OldPageKeptError extends Error {
  readonly written: string
  readonly kept: string
  readonly changed: boolean
  constructor(written: string, kept: string, options: ErrorOptions & { readonly cause: unknown }) {
    const changed = options.cause instanceof PageChangedError
    super(
      `The note was saved as ${written}, but ${kept} ${changed ? 'changed meanwhile' : 'could not be removed'} and was kept.`,
      options,
    )
    this.name = 'OldPageKeptError'
    this.written = written
    this.kept = kept
    this.changed = changed
  }
}

/** A write naming a note ID that more than one page carries; nothing was written. */
export class SharedIdError extends Error {
  readonly paths: readonly string[]
  constructor(id: string, paths: readonly string[]) {
    super(
      `${paths.join(', ')} all carry the note ID ${id}, as a copy made in Obsidian or by a sync tool does, so OpenWaggle changes none of them. In Obsidian, delete one of them or remove memory-id from it, then try again.`,
    )
    this.name = 'SharedIdError'
    this.paths = paths
  }
}

/** A page that cannot be pinned or unpinned, and why (`PagePinError`, the cause). */
export class PageNotPinnedError extends Error {
  readonly path: string
  readonly pinned: boolean
  readonly why: string
  constructor(pagePath: string, pinned: boolean, error: PagePinError) {
    super(`${pagePath} cannot be ${pinned ? 'pinned' : 'unpinned'}. ${error.message}`, {
      cause: error,
    })
    this.name = 'PageNotPinnedError'
    this.path = pagePath
    this.pinned = pinned
    this.why = error.message
  }
}

/** Refuses a write naming an ID in `shared` (ID to the pages that carry it). */
export function refuseShared(
  shared: ReadonlyMap<string, readonly string[]>,
  ids: readonly string[],
) {
  for (const id of ids) {
    const paths = shared.get(id)
    if (paths !== undefined) throw new SharedIdError(id, paths)
  }
}

export interface StoreContext {
  readonly root: string
  readonly db: ExtensionSqliteDatabase
  /** The folder new agent pages of the set go in. */
  readonly agentFolder: string
  /** The set's notes as the walk before this write read them. */
  readonly notes: readonly VaultNote[]
  /** The note IDs more than one agent page of the set carries, with those pages. */
  readonly shared: ReadonlyMap<string, readonly string[]>
  readonly now: number
  /** Where a write reports a page it left after changing others; silent when not given. */
  readonly logger?: VaultLogger
}

function join(folder: string, name: string) {
  return folder === '' ? name : `${folder}/${name}`
}

/**
 * The agent's page `held` names, read now: its text and its note. `PageChangedError` when its size
 * or modification time is not what the walk saw, or it no longer holds the agent's note with that
 * ID (gone, its header changed or no longer parses, or marked `never`).
 */
async function agentPageNow(root: string, held: VaultNote, doing: string) {
  const { path } = held.page
  const content = await readPageToRewrite(root, path)
  const stamp = await pageStat(root, path)
  const unchanged =
    content !== null &&
    stamp !== null &&
    stamp.modifiedAt === held.page.modifiedAt &&
    stamp.size === held.page.size
  if (!unchanged) throw new PageChangedError(path, doing)
  const reading = readVaultPage(content, {
    createdAt: stamp.createdAt,
    updatedAt: stamp.modifiedAt,
  })
  const agent = reading.kind === 'page' ? reading.agent : null
  if (agent === null || agent.note.id !== held.note.id) throw new PageChangedError(path, doing)
  return { content, note: agent.note }
}

/** Removes the agent's page `held` names, once `agentPageNow` finds it unchanged. */
async function removeAgentPage(root: string, held: VaultNote, doing: string) {
  await agentPageNow(root, held, doing)
  await removePageFile(root, held.page.path)
}

/** Whether `name` is the one OpenWaggle gives a page about `text`, a clash number included. */
export function namedAfter(name: string, text: string) {
  const stem = foldPath(pageFileStem(text))
  const title = foldPath(pageTitle(name))
  if (title === stem) return true
  const suffix = title.startsWith(`${stem} `) ? title.slice(stem.length + 1) : ''
  return /^\d+$/.test(suffix)
}

/** A free file name for `text` in `folder`, where the names in `freed` count as free. */
async function freeName(root: string, folder: string, text: string, freed: readonly string[]) {
  const names = await folderFileNames(root, folder)
  const free = new Set(freed.map(foldPath))
  const taken = new Set(names.map(foldPath).filter((name) => !free.has(name)))
  return uniquePageFileName(text, (name) => taken.has(foldPath(name)))
}

/**
 * Writes `content` as a page about `text` in `folder`: over one of the agent's pages in `freed`
 * when the name falls on it and it is unchanged, else under a new name no other write took
 * meanwhile. Returns the page's path.
 */
async function writeNamedPage(
  root: string,
  folder: string,
  text: string,
  content: string,
  freed: readonly VaultNote[],
) {
  const freedNames = freed.map((held) => nameOf(held.page.path))
  for (let attempt = 1; ; attempt += 1) {
    const name = await freeName(root, folder, text, freedNames)
    const onto = freed.find((held) => foldPath(nameOf(held.page.path)) === foldPath(name))
    try {
      if (onto !== undefined) {
        await agentPageNow(root, onto, SAVING)
        await writePageFile(root, onto.page.path, content, 'replace')
        return onto.page.path
      }
      const target = join(folder, name)
      await writePageFile(root, target, content, 'create')
      return target
    } catch (error) {
      if (!(error instanceof PageExistsError) || attempt >= NAME_ATTEMPTS) throw error
    }
  }
}

function inFolder(notes: readonly VaultNote[], folder: string) {
  return notes.filter((held) => foldPath(folderOf(held.page.path)) === foldPath(folder))
}

/**
 * Writes the agent's note: its page rewritten in place, renamed when its text changed and the
 * page still has the name OpenWaggle gave it, or a new page. A new note rewrites the page it has
 * `takenOver` the same way. Returns the page's path.
 */
async function writeAgentPage(
  context: StoreContext,
  note: AgentNote,
  own: VaultNote | undefined,
  takenOver: VaultNote | undefined,
  replaced: readonly VaultNote[],
) {
  const existing = own ?? takenOver
  if (existing === undefined) {
    const freed = inFolder(replaced, context.agentFolder)
    return writeNamedPage(
      context.root,
      context.agentFolder,
      note.text,
      serializeAgentPage(note),
      freed,
    )
  }
  const { path } = existing.page
  const current = await agentPageNow(context.root, existing, SAVING)
  const content = rewriteAgentPage(current.content, note)
  const renames = note.text !== existing.note.text && namedAfter(nameOf(path), existing.note.text)
  if (!renames) {
    await writePageFile(context.root, path, content, 'replace')
    return path
  }
  const folder = folderOf(path)
  const freed = [existing, ...inFolder(replaced, folder)]
  const target = await writeNamedPage(context.root, folder, note.text, content, freed)
  // A replaced note's page goes with the others (`removeReplaced`), which keeps one that changed.
  if (own !== undefined && foldPath(target) !== foldPath(path)) {
    await removeOldPage(context.root, existing, target, content, replaced)
  }
  return target
}

/**
 * Removes the note's old page `old` once its new page `written` is in place. When the person changed
 * the old page meanwhile, the save fails with that page kept, and `written` is removed again so the
 * two never share the note's ID, unless it took the page of a note in `replaced`, or was there
 * before (`content` is null). Then the save did change the vault: `OldPageKeptError` says so.
 */
async function removeOldPage(
  root: string,
  old: VaultNote,
  written: string,
  content: string | null,
  replaced: readonly VaultNote[],
) {
  try {
    await removeAgentPage(root, old, SAVING)
  } catch (error) {
    const overReplaced = replaced.some((held) => foldPath(held.page.path) === foldPath(written))
    const mayUndo = content !== null && !overReplaced
    const undo = mayUndo && (await readPageFile(root, written).catch(() => null)) === content
    const undone = undo && (await removePageFile(root, written).catch(() => false))
    // Undone, nothing changed, and the error says why; otherwise the note is saved, whatever kept
    // the old page, so it must not read as a write that changed nothing.
    if (undone) throw error
    throw new OldPageKeptError(written, old.page.path, { cause: error })
  }
}

/** What a save wrote: the page, the IDs it replaced, and every page it touched. */
export interface SaveOutcome {
  readonly path: string
  readonly replaced: readonly string[]
  readonly touched: readonly string[]
}

/**
 * Removes the replaced pages still unchanged. The note is written by then, so a page that changed
 * meanwhile, or that could not be removed, stays and is left out of the replaced notes (logged
 * unless it changed), rather than failing a save that happened.
 */
async function removeReplaced(
  root: string,
  replaced: readonly VaultNote[],
  written: string,
  logger: VaultLogger | undefined,
) {
  const removed: VaultNote[] = []
  for (const old of replaced) {
    // The written page may carry a replaced note's path; that note was replaced by the write.
    if (foldPath(old.page.path) === foldPath(written)) {
      removed.push(old)
      continue
    }
    try {
      await removeAgentPage(root, old, SAVING)
      removed.push(old)
    } catch (error) {
      if (!(error instanceof PageChangedError)) {
        logger?.warn("A replaced note's page could not be removed after the save; it stays", {
          path: old.page.path,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }
  return removed
}

/**
 * Saves `note` and removes the agent pages it replaces, and the note's page in the set it moved
 * from (`movedFrom`). Fails before writing when a page the user wrote is named, when an ID is
 * shared, or when a page it would change changed since the walk.
 */
export async function saveAgentNote(
  context: StoreContext,
  note: AgentNote,
  replaces: readonly string[],
  movedFrom: VaultNote | undefined,
) {
  refuseShared(context.shared, [note.id, ...replaces])
  const byId = new Map(context.notes.map((held) => [held.note.id, held]))
  const existing = byId.get(note.id)
  const replaced = [...new Set(replaces)].flatMap((id) =>
    id === note.id ? [] : (byId.get(id) ?? []),
  )
  const readOnly = [
    ...(existing?.owner === 'user' ? [existing] : []),
    ...replaced.filter((held) => held.owner === 'user'),
    ...(movedFrom?.owner === 'user' ? [movedFrom] : []),
  ]
  if (readOnly.length > 0) throw new ReadOnlyPageError(readOnly)
  const moved = movedFrom === undefined ? [] : [movedFrom]
  for (const held of [...(existing === undefined ? [] : [existing]), ...replaced, ...moved]) {
    await agentPageNow(context.root, held, SAVING)
  }
  // The agent corrects a note by saving another that replaces it, so the new one takes over its
  // page: the folder, a name the person chose and the keys they added stay.
  const corrects = existing === undefined && movedFrom === undefined && replaced.length === 1
  const takenOver = corrects ? replaced[0] : undefined
  const written = await writeAgentPage(context, note, existing, takenOver, replaced)
  for (const old of moved) {
    if (foldPath(old.page.path) === foldPath(written)) continue
    // Before the replaced pages go, so a move that fails loses none of them. Only a page this
    // save created is removed again: one the note already had here stays.
    const content = existing === undefined ? serializeAgentPage(note) : null
    await removeOldPage(context.root, old, written, content, replaced)
  }
  const removed = await removeReplaced(context.root, replaced, written, context.logger)
  const outcome: SaveOutcome = {
    path: written,
    replaced: removed.map((held) => held.note.id),
    touched: [
      written,
      ...[...removed, ...moved].map((held) => held.page.path),
      ...(existing === undefined ? [] : [existing.page.path]),
    ],
  }
  return outcome
}

/**
 * Removes the agent pages `ids` names; returns the IDs removed (those the set held, less any page
 * changed meanwhile) and the pages touched.
 */
export async function deleteAgentNotes(context: StoreContext, ids: readonly string[]) {
  refuseShared(context.shared, ids)
  const wanted = new Set(ids)
  const named = context.notes.filter((held) => wanted.has(held.note.id))
  const readOnly = named.filter((held) => held.owner === 'user')
  if (readOnly.length > 0) throw new ReadOnlyPageError(readOnly)
  for (const held of named) await agentPageNow(context.root, held, DELETING)
  // A page that changed after that check, became a link, grew or could not be removed stays, and
  // the removal goes on to the others. Once one page went, the delete answers with the IDs it
  // removed, as the SDK's delete contract lets it, and OpenWaggle reports only those as removed;
  // the pages left are logged. Only when none went does the first error escape, a refusal or a
  // failure, since nothing changed then.
  const deleted: string[] = []
  const left: { readonly path: string; readonly error: unknown }[] = []
  for (const held of named) {
    try {
      await removeAgentPage(context.root, held, DELETING)
      deleted.push(held.note.id)
    } catch (error) {
      left.push({ path: held.page.path, error })
    }
  }
  const [first] = left
  if (first !== undefined && deleted.length === 0) throw first.error
  for (const { path, error } of left) {
    context.logger?.warn("A note's page was left after others of the removal went", {
      path,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return { deleted, touched: named.map((held) => held.page.path) }
}

/** A user's page pinned or unpinned; refused when it now says `openwaggle: never`. */
function userPagePin(pinned: boolean) {
  return (content: string) => {
    if (isNeverPage(content)) {
      throw new PagePinError(
        `It is now marked "${LOAD_PROPERTY}: ${NEVER}", so Memory leaves it out.`,
      )
    }
    return withPagePin(content, pinned)
  }
}

/**
 * Pins or unpins a note: the agent's page with its header written in the current layout from the
 * page read now and its body and line breaks kept (a page in the earlier layout moves to it,
 * keeping the keys the person added), a user's page in place with only its `openwaggle` property
 * changed. Returns the page touched; null when the set
 * has no such note.
 */
export async function setNoteLoad(context: StoreContext, id: string, load: MemoryNoteLoadKind) {
  refuseShared(context.shared, [id])
  const held = context.notes.find((note) => note.note.id === id)
  if (held === undefined) return null
  const pinned = load === 'always'
  const { path } = held.page
  try {
    if (held.owner === 'user') {
      const written = await rewriteUserPage({
        db: context.db,
        root: context.root,
        path,
        edit: userPagePin(pinned),
        now: context.now,
      })
      // The page went since the vault was read: nothing was pinned.
      return written ? path : null
    }
    const current = await agentPageNow(context.root, held, pinned ? 'pinning it' : 'unpinning it')
    const edited = rewriteAgentPage(current.content, { ...current.note, load }, 'pin')
    if (edited !== current.content) await writePageFile(context.root, path, edited, 'replace')
    return path
  } catch (error) {
    if (!(error instanceof PagePinError)) throw error
    throw new PageNotPinnedError(path, pinned, error)
  }
}
