/**
 * The provider's writes (OpenWaggle #622, decision 24). The agent writes, corrects and removes
 * only its own pages, in its folder; the user's pages are read-only to it, and a save or a removal
 * that names one fails before anything is written. A page is named after its note; a correction
 * replaces the page and renames it when it still has the name OpenWaggle gave it. Pinning is the
 * one change made to a user's page: its `openwaggle` property, spliced in place.
 */
import type { ExtensionSqliteDatabase, MemoryNoteLoadKind } from '@openwaggle/extension-sdk'
import { type AgentNote, rewriteAgentPage, serializeAgentPage } from '../shared/agent-page.ts'
import { foldPath } from '../shared/layout.ts'
import { PagePinError, withPagePin } from '../shared/page-file.ts'
import { pageFileStem, pageTitle, uniquePageFileName } from '../shared/page-names.ts'
import { rewriteUserPage } from './page-backup.ts'
import {
  folderFileNames,
  folderOf,
  nameOf,
  PageExistsError,
  readPageToRewrite,
  removePageFile,
  writePageFile,
} from './vault-files.ts'
import type { VaultNote } from './vault-notes.ts'

/** How often a new page's name is chosen again when another write took it first. */
const NAME_ATTEMPTS = 5

/** A save or removal that names a page the user wrote; nothing was written. */
export class ReadOnlyPageError extends Error {
  constructor(notes: readonly VaultNote[]) {
    const named = notes
      .map((held) => `${held.note.id} (${JSON.stringify(held.note.text)})`)
      .join(', ')
    super(
      `${named} ${notes.length === 1 ? 'is a page' : 'are pages'} the user wrote in their vault; OpenWaggle never changes or removes them. Save a note of your own instead.`,
    )
    this.name = 'ReadOnlyPageError'
  }
}

export interface StoreContext {
  readonly root: string
  readonly db: ExtensionSqliteDatabase
  /** The folder new agent pages of the set go in. */
  readonly agentFolder: string
  /** The set's notes as the index read them just now. */
  readonly notes: readonly VaultNote[]
  readonly now: number
}

function join(folder: string, name: string) {
  return folder === '' ? name : `${folder}/${name}`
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
 * Writes `content` as a page about `text` in `folder`: over one of `freed` when the name falls on
 * it, else under a new name no other write took meanwhile. Returns the page's path.
 */
async function writeNamedPage(
  root: string,
  folder: string,
  text: string,
  content: string,
  freed: readonly string[],
) {
  for (let attempt = 1; ; attempt += 1) {
    const name = await freeName(root, folder, text, freed)
    const target = join(folder, name)
    const existingName = freed.find((old) => foldPath(old) === foldPath(name))
    try {
      if (existingName !== undefined) {
        const onto = join(folder, existingName)
        await writePageFile(root, onto, content, 'replace')
        return onto
      }
      await writePageFile(root, target, content, 'create')
      return target
    } catch (error) {
      if (!(error instanceof PageExistsError) || attempt >= NAME_ATTEMPTS) throw error
    }
  }
}

/**
 * Writes the agent's note: its page rewritten in place, renamed when its text changed and the
 * page still has the name OpenWaggle gave it, or a new page. Returns the page's path.
 */
async function writeAgentPage(
  context: StoreContext,
  note: AgentNote,
  existing: VaultNote | undefined,
  replaced: readonly VaultNote[],
) {
  if (existing === undefined) {
    const freed = replaced
      .filter((old) => foldPath(folderOf(old.page.path)) === foldPath(context.agentFolder))
      .map((old) => nameOf(old.page.path))
    return writeNamedPage(
      context.root,
      context.agentFolder,
      note.text,
      serializeAgentPage(note),
      freed,
    )
  }
  const { path } = existing.page
  const current = await readPageToRewrite(context.root, path)
  const content = current === null ? serializeAgentPage(note) : rewriteAgentPage(current, note)
  const renames = note.text !== existing.note.text && namedAfter(nameOf(path), existing.note.text)
  if (!renames) {
    await writePageFile(context.root, path, content, 'replace')
    return path
  }
  const folder = folderOf(path)
  const freed = [
    nameOf(path),
    ...replaced
      .filter((old) => foldPath(folderOf(old.page.path)) === foldPath(folder))
      .map((old) => nameOf(old.page.path)),
  ]
  const target = await writeNamedPage(context.root, folder, note.text, content, freed)
  if (foldPath(target) !== foldPath(path)) await removePageFile(context.root, path)
  return target
}

/** What a save wrote: the page, the IDs it replaced, and every page it touched. */
export interface SaveOutcome {
  readonly path: string
  readonly replaced: readonly string[]
  readonly touched: readonly string[]
}

/**
 * Saves `note` and removes the agent pages it replaces, and the note's page in the set it moved
 * from (`movedFrom`). Fails before writing when a page the user wrote is named.
 */
export async function saveAgentNote(
  context: StoreContext,
  note: AgentNote,
  replaces: readonly string[],
  movedFrom: VaultNote | undefined,
) {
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
  const written = await writeAgentPage(context, note, existing, replaced)
  const removed: string[] = []
  for (const old of [...replaced, ...(movedFrom === undefined ? [] : [movedFrom])]) {
    // The written page may carry a replaced note's path, so it is kept rather than removed.
    if (foldPath(old.page.path) === foldPath(written)) continue
    await removePageFile(context.root, old.page.path)
    removed.push(old.page.path)
  }
  const outcome: SaveOutcome = {
    path: written,
    replaced: replaced.map((held) => held.note.id),
    touched: [written, ...removed, ...(existing === undefined ? [] : [existing.page.path])],
  }
  return outcome
}

/** Removes the agent pages `ids` names; returns the IDs the set held and the pages removed. */
export async function deleteAgentNotes(context: StoreContext, ids: readonly string[]) {
  const wanted = new Set(ids)
  const named = context.notes.filter((held) => wanted.has(held.note.id))
  const readOnly = named.filter((held) => held.owner === 'user')
  if (readOnly.length > 0) throw new ReadOnlyPageError(readOnly)
  const deleted: string[] = []
  for (const held of named) {
    await removePageFile(context.root, held.page.path)
    deleted.push(held.note.id)
  }
  return { deleted, touched: named.map((held) => held.page.path) }
}

/**
 * Pins or unpins a note: the agent's page rewritten in the current layout (a page in the earlier
 * layout moves to it, keeping the keys the person added), a user's page in place with only its
 * `openwaggle` property changed. Returns the page touched; null when the set has no such note.
 */
export async function setNoteLoad(context: StoreContext, id: string, load: MemoryNoteLoadKind) {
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
        edit: (content) => withPagePin(content, pinned),
        now: context.now,
      })
      // The page went since the vault was read: nothing was pinned.
      return written ? path : null
    }
    const content = await readPageToRewrite(context.root, path)
    const agent = held.page.agent
    if (content === null || agent === null) return null
    const edited = rewriteAgentPage(content, { ...agent.note, load })
    if (edited !== content) await writePageFile(context.root, path, edited, 'replace')
    return path
  } catch (error) {
    if (!(error instanceof PagePinError)) throw error
    throw new Error(`${path} cannot be ${pinned ? 'pinned' : 'unpinned'}. ${error.message}`, {
      cause: error,
    })
  }
}
