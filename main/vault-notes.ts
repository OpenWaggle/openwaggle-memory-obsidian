/**
 * The notes one set (Personal notes, or a project's) holds in the vault (OpenWaggle #622, decision
 * 24), from the pages the index keeps. A page is the agent's when its header carries `memory-id`
 * (or `x-openwaggle-id` in the earlier layout) and it lies in the set's agent folder, however it
 * was renamed or moved there; it reads as the agent's note. Every other page reads as a page the
 * user wrote: read-only (`readOnly: true`), its file name as its text, its text without heading
 * markers as its details (`page-details.ts`), and its path inside the vault as its ID. When two
 * pages carry one ID, the first by path keeps it, and the provider changes neither while both do
 * (`sharedNoteIds`, `vault-store.ts`).
 */
import type {
  MemoryNoteExpiryFilter,
  MemoryProviderReadNote,
  MemoryProviderScope,
} from '@openwaggle/extension-sdk'
import { noteTextAsOneLine } from '../shared/agent-page.ts'
import { agentHolds, scopeHolds, type VaultLayout } from '../shared/layout.ts'
import { userPageDetails } from '../shared/page-details.ts'
import { pageTitle } from '../shared/page-names.ts'
import { obsidianOpenUrl } from '../shared/open-url.ts'
import type { IndexedPage } from './vault-index.ts'

const UNTITLED = 'Untitled'

/** A note of the set and the page it comes from. */
export interface VaultNote {
  /** The note; a user page's has no details here (`withPageText` adds them). */
  readonly note: MemoryProviderReadNote
  readonly page: IndexedPage
  readonly owner: 'agent' | 'user'
}

export interface NoteContext {
  readonly layout: VaultLayout
  readonly vaultName: string
}

function folderOf(pagePath: string) {
  const slash = pagePath.lastIndexOf('/')
  return slash === -1 ? undefined : pagePath.slice(0, slash)
}

function linkOf(context: NoteContext, page: IndexedPage) {
  const openUrl = obsidianOpenUrl(context.vaultName, page.path)
  return openUrl === undefined ? {} : { openUrl }
}

function userPageNote(page: IndexedPage, context: NoteContext) {
  const folder = folderOf(page.path)
  const title = noteTextAsOneLine(pageTitle(page.path.slice(page.path.lastIndexOf('/') + 1)))
  const note: MemoryProviderReadNote = {
    id: page.path,
    text: title === '' ? UNTITLED : title,
    load: page.load,
    createdAt: Math.min(page.createdAt, page.modifiedAt),
    updatedAt: page.modifiedAt,
    generatedBy: 'user',
    readOnly: true,
    ...(folder === undefined ? {} : { folder }),
    ...linkOf(context, page),
  }
  return note
}

function agentPageNote(
  page: IndexedPage,
  agent: NonNullable<IndexedPage['agent']>,
  context: NoteContext,
) {
  const folder = folderOf(page.path)
  const note: MemoryProviderReadNote = {
    ...agent.note,
    load: page.load,
    ...(folder === undefined ? {} : { folder }),
    ...linkOf(context, page),
  }
  return note
}

function byAge(left: VaultNote, right: VaultNote) {
  return (
    (left.note.createdAt ?? 0) - (right.note.createdAt ?? 0) ||
    left.page.path.localeCompare(right.page.path)
  )
}

/**
 * Pages by path without `.md`, so a page comes before the copies Obsidian and sync tools name after
 * it (`Tea.md`, then `Tea 1.md`) and keeps its ID when two carry it.
 */
function byPagePath(left: string, right: string) {
  const [first, second] = [left, right].map((page) => page.replace(/\.md$/iu, ''))
  return (first ?? '').localeCompare(second ?? '') || left.localeCompare(right)
}

/** The set's notes, oldest first, leaving out agent pages OKF's `status` retires. */
export function vaultNotes(
  pages: readonly IndexedPage[],
  context: NoteContext,
  scope: MemoryProviderScope,
) {
  const held = pages
    .filter((page) => page.kind === 'page' && scopeHolds(context.layout, scope, page.path))
    .toSorted((left, right) => byPagePath(left.path, right.path))
  const agentIds = new Set<string>()
  const notes: VaultNote[] = []
  for (const page of held) {
    const agent =
      page.agent !== null && agentHolds(context.layout, scope, page.path) ? page.agent : null
    if (agent !== null && !agentIds.has(agent.note.id)) {
      agentIds.add(agent.note.id)
      if (!agent.retired) {
        notes.push({ note: agentPageNote(page, agent, context), page, owner: 'agent' })
      }
      continue
    }
    notes.push({ note: userPageNote(page, context), page, owner: 'user' })
  }
  return notes.toSorted(byAge)
}

/**
 * The note IDs that more than one agent page of the set carries, retired pages included, with
 * those pages by path: a copy made in Obsidian or by a sync tool keeps the ID.
 */
export function sharedNoteIds(
  pages: readonly IndexedPage[],
  context: NoteContext,
  scope: MemoryProviderScope,
) {
  const byId = new Map<string, string[]>()
  for (const page of pages) {
    if (page.kind !== 'page' || page.agent === null) continue
    if (!agentHolds(context.layout, scope, page.path)) continue
    const { id } = page.agent.note
    byId.set(id, [...(byId.get(id) ?? []), page.path])
  }
  const shared = new Map<string, readonly string[]>()
  for (const [id, paths] of byId) if (paths.length > 1) shared.set(id, paths.toSorted(byPagePath))
  return shared
}

export function isExpired(note: MemoryProviderReadNote, now: number) {
  return note.expiresAt !== undefined && note.expiresAt <= now
}

/** The notes an expiry filter keeps (`current` when left out). */
export function byExpiry(
  notes: readonly VaultNote[],
  expiry: MemoryNoteExpiryFilter | undefined,
  now: number,
) {
  if (expiry === 'all') return notes
  const expired = expiry === 'expired'
  return notes.filter((held) => isExpired(held.note, now) === expired)
}

/** The whole notes: a user page's details are the start of its text, from the index (`page-details.ts`). */
export async function withPageText(
  notes: readonly VaultNote[],
  bodiesOf: (paths: readonly string[]) => Promise<ReadonlyMap<string, string>>,
) {
  const userPaths = notes.filter((held) => held.owner === 'user').map((held) => held.page.path)
  const bodies = userPaths.length === 0 ? new Map<string, string>() : await bodiesOf(userPaths)
  return notes.map((held) => {
    if (held.owner === 'agent') return held.note
    const details = userPageDetails(held.note.text, bodies.get(held.page.path) ?? '')
    const note: MemoryProviderReadNote = details === '' ? held.note : { ...held.note, details }
    return note
  })
}
