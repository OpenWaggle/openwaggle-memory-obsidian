/**
 * One of the agent's own pages in the vault (OpenWaggle #622, decision 24). The header keeps
 * Comb's fields (OpenWaggle ADR 0085, an Open Knowledge Format 0.3 concept): `type: Note`,
 * `description` (the note's one line), `generated` (who wrote it and when), `verified` once the
 * user confirmed it, and OpenWaggle's own fields as flat `x-openwaggle-*` keys. The body holds the
 * note's details. Pinning uses the vault's one rule, `openwaggle: always`, instead of Comb's
 * `x-openwaggle-load`.
 *
 * `x-openwaggle-id` marks the page as the agent's; where the page lies decides whether it is
 * (`layout.ts`), so renaming or moving it inside the agent's folder keeps it the agent's.
 *
 * Another tool, or the person in Obsidian, may add keys. A rewrite keeps them (OKF §4.1) and
 * changes only OpenWaggle's own values. OKF's `status` is read: a page that is `deprecated`, or has
 * a status outside OKF's list, is retired and never listed (§5.4).
 */
import type { MemoryProviderWriteNote } from '@openwaggle/extension-sdk'
import { stringify } from 'yaml'
import { editFrontmatter, type FrontmatterEdit } from './frontmatter-edit.ts'
import { ALWAYS, LOAD_PROPERTY, pinEdit } from './page-pin.ts'
import { frontmatterValue, splitFrontmatter } from './yaml-header.ts'

/** The agent's note as a page holds it: the write note OpenWaggle saved. */
export type AgentNote = MemoryProviderWriteNote

export const AGENT_PAGE_ID = 'x-openwaggle-id'
export const COMB_NOTE_TYPE = 'Note'
const FENCE = '---'
const AGENT_ACTOR = 'openwaggle/agent'
/** OKF §7: only a `human:` actor makes a concept human-written. */
const USER_ACTOR = 'human:user'
const EXPIRES = 'x-openwaggle-expires'
const SOURCE = 'x-openwaggle-source-session'
const IMPORTED_FROM = 'x-openwaggle-imported-from'
const CREATED = 'x-openwaggle-created'
/** Comb's pin key; a vault page pins with `openwaggle: always`, so a rewrite drops it. */
const COMB_LOAD = 'x-openwaggle-load'
/** OKF §5.4: any other status value is not current. */
const CURRENT_STATUSES: ReadonlySet<unknown> = new Set(['stable', 'draft'])

/** The note's text as one line: what a note's text always is. */
export function noteTextAsOneLine(text: string) {
  return text.replace(/\s+/gu, ' ').trim()
}

function actorOf(author: AgentNote['generatedBy']) {
  return author === 'user' ? USER_ACTOR : AGENT_ACTOR
}

function authorOf(actor: unknown) {
  const author: AgentNote['generatedBy'] =
    typeof actor === 'string' && actor.startsWith('human:') ? 'user' : 'agent'
  return author
}

function isoTime(time: number) {
  return new Date(time).toISOString()
}

function bodyOf(note: AgentNote) {
  return note.details === undefined || note.details.trim() === '' ? '' : `${note.details.trim()}\n`
}

/** A new page for the agent's note, keys in a fixed order so a rewrite diffs small. */
export function serializeAgentPage(note: AgentNote) {
  const header = {
    type: COMB_NOTE_TYPE,
    description: note.text,
    generated: { by: actorOf(note.generatedBy), at: isoTime(note.updatedAt) },
    ...(note.confirmedByUserAt === undefined
      ? {}
      : { verified: { by: USER_ACTOR, at: isoTime(note.confirmedByUserAt) } }),
    [AGENT_PAGE_ID]: note.id,
    ...(note.load === 'always' ? { [LOAD_PROPERTY]: ALWAYS } : {}),
    ...(note.expiresAt === undefined ? {} : { [EXPIRES]: isoTime(note.expiresAt) }),
    ...(note.sourceSessionId === undefined ? {} : { [SOURCE]: note.sourceSessionId }),
    ...(note.importedFrom === undefined ? {} : { [IMPORTED_FROM]: note.importedFrom }),
    [CREATED]: isoTime(note.createdAt),
  }
  return `${FENCE}\n${stringify(header, { lineWidth: 0 })}${FENCE}\n${bodyOf(note)}`
}

function sameInstant(time: number) {
  return (existing: unknown) => typeof existing === 'string' && Date.parse(existing) === time
}

function optionalTimeEdit(key: string, time: number | undefined) {
  const edit: FrontmatterEdit =
    time === undefined
      ? { path: [key] }
      : { path: [key], value: isoTime(time), same: sameInstant(time) }
  return edit
}

function optionalTextEdit(key: string, value: string | undefined) {
  const edit: FrontmatterEdit = value === undefined ? { path: [key] } : { path: [key], value }
  return edit
}

function propertyOf(value: unknown, key: string) {
  const property: unknown =
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
  return property
}

/** The `verified` mapping when it has an actor and a time; another shape reads as none. */
function verifiedOf(value: unknown) {
  const verified = propertyOf(value, 'verified')
  const by = propertyOf(verified, 'by')
  const at = propertyOf(verified, 'at')
  return typeof by === 'string' && typeof at === 'string' ? { by, at } : undefined
}

/**
 * `yamlText` with OKF's `verified` saying the user confirmed `note` when they did. A note the user
 * has not confirmed loses only a `human:` confirmation; another actor's `verified` stays.
 */
function withConfirmation(yamlText: string, note: AgentNote) {
  const parsed = frontmatterValue(yamlText)
  const verified = parsed.ok ? verifiedOf(parsed.value) : undefined
  if (note.confirmedByUserAt === undefined) {
    if (verified === undefined || authorOf(verified.by) !== 'user') return yamlText
    return editFrontmatter(yamlText, [{ path: ['verified'] }])
  }
  const at = isoTime(note.confirmedByUserAt)
  if (verified === undefined) {
    // A `verified` of another shape gives way to the user's.
    const rest = editFrontmatter(yamlText, [{ path: ['verified'] }])
    const block = stringify({ verified: { by: USER_ACTOR, at } }, { lineWidth: 0 })
    return `${rest}${rest === '' || rest.endsWith('\n') ? '' : '\n'}${block}`
  }
  return editFrontmatter(yamlText, [
    { path: ['verified', 'by'], value: USER_ACTOR },
    { path: ['verified', 'at'], value: at, same: sameInstant(note.confirmedByUserAt) },
  ])
}

/**
 * The page's text after `note` replaced the one `content` held: OpenWaggle's values change, the
 * body becomes the note's details, and every other key and value stays as written.
 */
export function rewriteAgentPage(content: string, note: AgentNote) {
  const parts = splitFrontmatter(content)
  if (parts === null || !frontmatterValue(parts.yaml).ok) return serializeAgentPage(note)
  const edits: FrontmatterEdit[] = [
    { path: ['type'], value: COMB_NOTE_TYPE },
    {
      path: ['description'],
      value: note.text,
      // A hand-written description that reads as this one line keeps its own form.
      same: (existing) => typeof existing === 'string' && noteTextAsOneLine(existing) === note.text,
    },
    {
      path: ['generated', 'by'],
      value: actorOf(note.generatedBy),
      same: (existing) => authorOf(existing) === note.generatedBy,
    },
    {
      path: ['generated', 'at'],
      value: isoTime(note.updatedAt),
      same: sameInstant(note.updatedAt),
    },
    { path: [AGENT_PAGE_ID], value: note.id },
    pinEdit(note.load === 'always'),
    { path: [COMB_LOAD] },
    optionalTimeEdit(EXPIRES, note.expiresAt),
    optionalTextEdit(SOURCE, note.sourceSessionId),
    optionalTextEdit(IMPORTED_FROM, note.importedFrom),
    optionalTimeEdit(CREATED, note.createdAt),
  ]
  const yaml = withConfirmation(editFrontmatter(parts.yaml, edits), note)
  return `${FENCE}\n${yaml}${yaml === '' || yaml.endsWith('\n') ? '' : '\n'}${FENCE}\n${bodyOf(note)}`
}

/** What a header with `x-openwaggle-id` turned out to be. */
export type AgentPageReading =
  | { readonly kind: 'note'; readonly note: AgentNote; readonly retired: boolean }
  | { readonly kind: 'unreadable'; readonly reason: string }

function unreadable(reason: string) {
  const reading: AgentPageReading = { kind: 'unreadable', reason }
  return reading
}

/** A header field read: its value (absent is `undefined`), or why it is not one. */
type Field<T> =
  | { readonly value: T | undefined; readonly reason?: undefined }
  | { readonly value?: undefined; readonly reason: string }

/** OKF §11.2: a null value or an empty string is the same as an absent key. */
function presentText(value: unknown, key: string): Field<string> {
  if (value === undefined || value === null || value === '') return { value: undefined }
  if (typeof value !== 'string') return { reason: `${key} is not text` }
  return { value }
}

/** A time the header gives, or why it is not one. */
function timeOf(value: unknown, key: string): Field<number> {
  const text = presentText(value, key)
  if (text.reason !== undefined) return { reason: text.reason }
  if (text.value === undefined) return { value: undefined }
  const time = Date.parse(text.value)
  if (!Number.isFinite(time))
    return { reason: `${key} ${JSON.stringify(text.value)} is not a time` }
  return { value: time }
}

/** When the page itself says nothing about its times, the file's are used. */
export interface PageTimes {
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * The agent's note from a page whose header carries `x-openwaggle-id`: header `value`, `body` the
 * text after the header and `load` from its `openwaggle` property. `unreadable` when the ID, the
 * description or a time is missing or wrong, so the page reads as the user's.
 */
export function readAgentPage(
  value: unknown,
  body: string,
  load: AgentNote['load'],
  file: PageTimes,
) {
  const id = propertyOf(value, AGENT_PAGE_ID)
  if (typeof id !== 'string' || id.trim() === '') {
    return unreadable(`${AGENT_PAGE_ID} is not a note ID`)
  }
  const description = propertyOf(value, 'description')
  const text = typeof description === 'string' ? noteTextAsOneLine(description) : ''
  if (text === '') return unreadable('The page has no description')
  const generated = propertyOf(value, 'generated')
  const updated = timeOf(propertyOf(generated, 'at'), 'generated.at')
  const created = timeOf(propertyOf(value, CREATED), CREATED)
  // An expiry it cannot read is never taken as "does not expire" (as OKF §5.5 says of stale_after).
  const expires = timeOf(propertyOf(value, EXPIRES), EXPIRES)
  const source = presentText(propertyOf(value, SOURCE), SOURCE)
  const imported = presentText(propertyOf(value, IMPORTED_FROM), IMPORTED_FROM)
  for (const field of [updated, created, expires, source, imported]) {
    if (field.reason !== undefined) return unreadable(field.reason)
  }
  const verified = verifiedOf(value)
  const confirmedAt =
    verified !== undefined && authorOf(verified.by) === 'user' ? Date.parse(verified.at) : undefined
  const updatedAt = updated.value ?? file.updatedAt
  const details = body.trim()
  const note: AgentNote = {
    id,
    text,
    ...(details === '' ? {} : { details }),
    load,
    ...(expires.value === undefined ? {} : { expiresAt: expires.value }),
    ...(source.value === undefined ? {} : { sourceSessionId: source.value }),
    ...(imported.value === undefined ? {} : { importedFrom: imported.value }),
    createdAt: created.value ?? Math.min(file.createdAt, updatedAt),
    updatedAt,
    generatedBy: authorOf(propertyOf(generated, 'by')),
    ...(confirmedAt === undefined || !Number.isFinite(confirmedAt)
      ? {}
      : { confirmedByUserAt: confirmedAt }),
  }
  const status = propertyOf(value, 'status')
  const retired =
    status !== undefined && status !== null && status !== '' && !CURRENT_STATUSES.has(status)
  const reading: AgentPageReading = { kind: 'note', note, retired }
  return reading
}
