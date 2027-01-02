/**
 * One of the agent's own pages in the vault, laid out for Obsidian (OpenWaggle #622, decision 24,
 * amended 2026-12-18; see docs/decisions/0001-page-layout.md). The note's text is the page's first
 * line and its details follow after a blank line, so the page reads as the note. The header holds
 * flat `memory-*` properties, short enough that Obsidian's Properties labels tell them apart, and
 * nothing nested:
 *
 * - `memory-id`, which marks the page as the agent's inside its folder;
 * - `memory-saved`, when the note was last saved, and `memory-created` only when it was made in
 *   another minute;
 * - `memory-author: user` only for a note the person wrote in Settings;
 * - `memory-confirmed` and `memory-expires` only when set, and `memory-source` (the Session it was
 *   saved from) when there is one;
 * - `memory-imported-from`, the other tool's file, only for a note the person imported;
 * - `memory-environment`, kept as the page has it (the SDK's write note carries no environment);
 * - `openwaggle: always` when the note is pinned.
 *
 * Times are local `YYYY-MM-DDTHH:mm`, the one form Obsidian infers as a date and time, so a page
 * keeps them to the minute. Pages written before carry Comb's header with `x-openwaggle-id`; they
 * still read (`readEarlierAgentPage`), and a correction or a pin rewrites them in this layout,
 * keeping every key the person or Obsidian added.
 */
import type { MemoryNoteLoadKind, MemoryProviderWriteNote } from '@openwaggle/extension-sdk'
import { editFrontmatter, type FrontmatterEdit, scalarText } from './frontmatter-edit.ts'
import { ALWAYS, LOAD_PROPERTY, pinEdit } from './page-pin.ts'
import { frontmatterValue, splitHeader } from './yaml-header.ts'

/** The agent's note as a page holds it: the write note OpenWaggle saved. */
export type AgentNote = MemoryProviderWriteNote

export const AGENT_PAGE_ID = 'memory-id'
/** The ID key of agent pages in the earlier layout, with Comb's fields. */
export const EARLIER_AGENT_PAGE_ID = 'x-openwaggle-id'
const SAVED = 'memory-saved'
const CREATED = 'memory-created'
const AUTHOR = 'memory-author'
const CONFIRMED = 'memory-confirmed'
const EXPIRES = 'memory-expires'
const SOURCE = 'memory-source'
const IMPORTED_FROM = 'memory-imported-from'
const ENVIRONMENT = 'memory-environment'
const EARLIER_ENVIRONMENT = 'x-openwaggle-environment'
const USER_AUTHOR = 'user'
const TIME_KEYS = [SAVED, CREATED, CONFIRMED, EXPIRES] as const
const TEXT_KEYS = [AGENT_PAGE_ID, AUTHOR, SOURCE, IMPORTED_FROM, ...TIME_KEYS] as const
type TextKey = (typeof TEXT_KEYS)[number]
/** The earlier layout's keys, Comb's, which a rewrite removes. */
const EARLIER_KEYS = [
  'type',
  'description',
  'generated',
  'verified',
  EARLIER_AGENT_PAGE_ID,
  'x-openwaggle-load',
  'x-openwaggle-expires',
  'x-openwaggle-source-session',
  'x-openwaggle-imported-from',
  EARLIER_ENVIRONMENT,
  'x-openwaggle-created',
] as const
const FENCE = '---'
const MINUTE_MS = 60_000
const DATE_PART_WIDTH = 2
const YEAR_WIDTH = 4
/** OKF §5.4: any other status value is not current. */
const CURRENT_STATUSES: ReadonlySet<unknown> = new Set(['stable', 'draft'])

/** The note's text as one line: what a note's text always is. */
export function noteTextAsOneLine(text: string) {
  return text.replace(/\s+/gu, ' ').trim()
}

function minuteOf(time: number) {
  return Math.floor(time / MINUTE_MS)
}

function twoDigits(value: number) {
  return String(value).padStart(DATE_PART_WIDTH, '0')
}

/** `time` as local `YYYY-MM-DDTHH:mm`, which Obsidian shows as a date and time. */
export function pageTime(time: number) {
  const date = new Date(time)
  const day = `${String(date.getFullYear()).padStart(YEAR_WIDTH, '0')}-${twoDigits(date.getMonth() + 1)}-${twoDigits(date.getDate())}`
  return `${day}T${twoDigits(date.getHours())}:${twoDigits(date.getMinutes())}`
}

/** Whether a written time is `time` to the minute; it keeps its own form when it is. */
function sameMinute(time: number) {
  return (existing: unknown) =>
    typeof existing === 'string' && minuteOf(Date.parse(existing)) === minuteOf(time)
}

function createdApart(note: AgentNote) {
  return minuteOf(note.createdAt) !== minuteOf(note.updatedAt)
}

function propertiesOf(note: AgentNote, environment: string | undefined) {
  const properties: Record<string, string> = { [AGENT_PAGE_ID]: note.id }
  if (note.load === 'always') properties[LOAD_PROPERTY] = ALWAYS
  properties[SAVED] = pageTime(note.updatedAt)
  if (createdApart(note)) properties[CREATED] = pageTime(note.createdAt)
  if (note.generatedBy === 'user') properties[AUTHOR] = USER_AUTHOR
  if (note.confirmedByUserAt !== undefined) {
    properties[CONFIRMED] = pageTime(note.confirmedByUserAt)
  }
  if (note.expiresAt !== undefined) properties[EXPIRES] = pageTime(note.expiresAt)
  if (note.sourceSessionId !== undefined) properties[SOURCE] = note.sourceSessionId
  if (note.importedFrom !== undefined) properties[IMPORTED_FROM] = note.importedFrom
  if (environment !== undefined) properties[ENVIRONMENT] = environment
  return properties
}

/** `text` with each line break (`\r\n`, or a lone `\r`) as `\n`. */
function withLineFeeds(text: string) {
  return text.replaceAll(/\r\n?/gu, '\n')
}

/** The note's text and details as the page's body, with `\n` line breaks. */
function bodyOf(note: AgentNote) {
  const details = withLineFeeds(note.details ?? '').trim()
  const text = withLineFeeds(note.text)
  return details === '' ? `${text}\n` : `${text}\n\n${details}\n`
}

/** A new page for the agent's note. */
export function serializeAgentPage(note: AgentNote) {
  const yaml = Object.entries(propertiesOf(note, undefined))
    .map(([key, value]) => `${key}: ${scalarText(value)}\n`)
    .join('')
  return `${FENCE}\n${yaml}${FENCE}\n${bodyOf(note)}`
}

function timeEdit(key: string, time: number | undefined) {
  const edit: FrontmatterEdit =
    time === undefined
      ? { path: [key] }
      : { path: [key], value: pageTime(time), same: sameMinute(time) }
  return edit
}

function textEdit(key: string, value: string | undefined) {
  const edit: FrontmatterEdit = value === undefined ? { path: [key] } : { path: [key], value }
  return edit
}

function propertyOf(value: unknown, key: string) {
  const property: unknown =
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
  return property
}

/** The environment the page names, in this layout or the earlier one. */
function environmentOf(header: unknown) {
  for (const key of [ENVIRONMENT, EARLIER_ENVIRONMENT]) {
    const value = propertyOf(header, key)
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/** `text`, written with `\n`, in the line break `newline`. */
function withLineBreak(text: string, newline: string) {
  return newline === '\n' ? text : text.replaceAll('\n', newline)
}

/**
 * The agent's page after `note` replaced the one it held, in this layout whichever it had: the
 * earlier layout's keys go, and every key the person or Obsidian added stays as written. The
 * environment stays only for the same note, since it says where that one was saved. The page
 * keeps its line break (its opening fence's, `\r\n` or `\n`).
 *
 * A `save` writes the note's text and details as the body. A `pin` (or unpin) keeps the body as
 * the page has it, every byte, when the page is in this layout already; a page in the earlier
 * layout, whose text is in its header, gets the body this layout needs.
 */
export function rewriteAgentPage(
  content: string,
  note: AgentNote,
  change: 'save' | 'pin' = 'save',
) {
  const parts = splitHeader(content)
  const newline = parts?.open.endsWith('\r\n') === true ? '\r\n' : '\n'
  // One line break throughout the header, whatever mix it had: the opening fence's.
  const yamlText = withLineFeeds(parts?.yaml ?? '')
  const parsed = parts === null ? null : frontmatterValue(yamlText)
  if (parts === null || parsed === null || !parsed.ok) return serializeAgentPage(note)
  const holdsNote = [AGENT_PAGE_ID, EARLIER_AGENT_PAGE_ID].some(
    (key) => propertyOf(parsed.value, key) === note.id,
  )
  const inThisLayout = propertyOf(parsed.value, AGENT_PAGE_ID) === note.id
  const environment = holdsNote ? environmentOf(parsed.value) : undefined
  const edits: FrontmatterEdit[] = [
    ...EARLIER_KEYS.map((key) => textEdit(key, undefined)),
    textEdit(AGENT_PAGE_ID, note.id),
    pinEdit(note.load === 'always'),
    timeEdit(SAVED, note.updatedAt),
    timeEdit(CREATED, createdApart(note) ? note.createdAt : undefined),
    textEdit(AUTHOR, note.generatedBy === 'user' ? USER_AUTHOR : undefined),
    timeEdit(CONFIRMED, note.confirmedByUserAt),
    timeEdit(EXPIRES, note.expiresAt),
    textEdit(SOURCE, note.sourceSessionId),
    textEdit(IMPORTED_FROM, note.importedFrom),
    textEdit(ENVIRONMENT, environment),
  ]
  const yaml = editFrontmatter(yamlText, edits)
  const header = `${FENCE}\n${yaml}${yaml === '' || yaml.endsWith('\n') ? '' : '\n'}${FENCE}\n`
  if (change === 'pin' && inThisLayout) return `${withLineBreak(header, newline)}${parts.rest}`
  return withLineBreak(`${header}${bodyOf(note)}`, newline)
}

/** What a header with the agent's ID turned out to be. */
export type AgentPageReading =
  | { readonly kind: 'note'; readonly note: AgentNote; readonly retired: boolean }
  | { readonly kind: 'unreadable'; readonly reason: string }

function unreadable(reason: string) {
  const reading: AgentPageReading = { kind: 'unreadable', reason }
  return reading
}

function retiredByStatus(header: unknown) {
  const status = propertyOf(header, 'status')
  return status !== undefined && status !== null && status !== '' && !CURRENT_STATUSES.has(status)
}

/**
 * The page's properties of this layout that are set, as text: a null value or an empty string is
 * the same as an absent key, as OKF §11.2 says. Why one is not text, when one is not.
 */
function fieldsOf(header: unknown) {
  if (typeof header !== 'object' || header === null) {
    return { reason: 'The header is not a list of properties' } as const
  }
  const fields: Partial<Record<TextKey, string>> = {}
  for (const key of TEXT_KEYS) {
    const value: unknown = Reflect.get(header, key)
    if (value === undefined || value === null || value === '') continue
    if (typeof value !== 'string') return { reason: `${key} is not text` } as const
    fields[key] = value
  }
  return { fields } as const
}

/** The page's times that are set, or why one is not a time. */
function timesOf(fields: Partial<Record<TextKey, string>>) {
  const times: Partial<Record<(typeof TIME_KEYS)[number], number>> = {}
  for (const key of TIME_KEYS) {
    const value = fields[key]
    if (value === undefined) continue
    const time = Date.parse(value)
    // An expiry it cannot read is never taken as "does not expire".
    if (!Number.isFinite(time)) {
      return { reason: `${key} ${JSON.stringify(value)} is not a time` } as const
    }
    times[key] = time
  }
  return { times } as const
}

/** The page's text split into the note's one line and its details. */
function textOf(body: string) {
  const end = body.indexOf('\n')
  const text = noteTextAsOneLine(end === -1 ? body : body.slice(0, end))
  const details = end === -1 ? '' : body.slice(end + 1).trim()
  return { text, details }
}

/**
 * The agent's note from a page in this layout: header `value`, `body` the text after the header
 * and `load` the kind its `openwaggle` property gives. `unreadable` when the ID, a time or the
 * first line is missing or wrong, so the page reads as the user's.
 */
export function readAgentPage(value: unknown, body: string, load: MemoryNoteLoadKind) {
  const read = fieldsOf(value)
  if ('reason' in read) return unreadable(read.reason)
  const { fields } = read
  const id = fields[AGENT_PAGE_ID]?.trim() ?? ''
  if (id === '') return unreadable(`${AGENT_PAGE_ID} is not a note ID`)
  const timed = timesOf(fields)
  if ('reason' in timed) return unreadable(timed.reason)
  const { times } = timed
  const updatedAt = times[SAVED]
  if (updatedAt === undefined) return unreadable(`The page has no ${SAVED}`)
  const { text, details } = textOf(body)
  if (text === '') return unreadable('The page has no text on its first line')
  const confirmedAt = times[CONFIRMED]
  const expiresAt = times[EXPIRES]
  const sourceSessionId = fields[SOURCE]
  const importedFrom = fields[IMPORTED_FROM]
  const note: AgentNote = {
    id,
    text,
    ...(details === '' ? {} : { details }),
    load,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(sourceSessionId === undefined ? {} : { sourceSessionId }),
    ...(importedFrom === undefined ? {} : { importedFrom }),
    createdAt: times[CREATED] ?? updatedAt,
    updatedAt,
    generatedBy: fields[AUTHOR] === USER_AUTHOR ? 'user' : 'agent',
    ...(confirmedAt === undefined ? {} : { confirmedByUserAt: confirmedAt }),
  }
  const reading: AgentPageReading = { kind: 'note', note, retired: retiredByStatus(value) }
  return reading
}

/** An earlier-layout header field: its value (absent is `undefined`), or why it is not one. */
type Field<T> =
  | { readonly value: T | undefined; readonly reason?: undefined }
  | { readonly value?: undefined; readonly reason: string }

/** OKF §11.2: a null value or an empty string is the same as an absent key. */
function presentText(value: unknown, key: string): Field<string> {
  if (value === undefined || value === null || value === '') return { value: undefined }
  if (typeof value !== 'string') return { reason: `${key} is not text` }
  return { value }
}

function timeOf(value: unknown, key: string): Field<number> {
  const text = presentText(value, key)
  if (text.reason !== undefined) return { reason: text.reason }
  if (text.value === undefined) return { value: undefined }
  const time = Date.parse(text.value)
  if (!Number.isFinite(time)) {
    return { reason: `${key} ${JSON.stringify(text.value)} is not a time` }
  }
  return { value: time }
}

/** When a page in the earlier layout says nothing about its times, the file's are used. */
export interface PageTimes {
  readonly createdAt: number
  readonly updatedAt: number
}

/** OKF §7: only a `human:` actor makes a concept human-written. */
function authorOf(actor: unknown) {
  const author: AgentNote['generatedBy'] =
    typeof actor === 'string' && actor.startsWith('human:') ? 'user' : 'agent'
  return author
}

/**
 * The agent's note from a page in the earlier layout (Comb's fields, OpenWaggle ADR 0085):
 * `description` the note, the body its details, `x-openwaggle-*` the rest. `unreadable` when the
 * ID, the description or a time is missing or wrong, so the page reads as the user's.
 */
export function readEarlierAgentPage(
  value: unknown,
  body: string,
  load: MemoryNoteLoadKind,
  file: PageTimes,
) {
  const id = propertyOf(value, EARLIER_AGENT_PAGE_ID)
  if (typeof id !== 'string' || id.trim() === '') {
    return unreadable(`${EARLIER_AGENT_PAGE_ID} is not a note ID`)
  }
  const description = propertyOf(value, 'description')
  const text = typeof description === 'string' ? noteTextAsOneLine(description) : ''
  if (text === '') return unreadable('The page has no description')
  const generated = propertyOf(value, 'generated')
  const updated = timeOf(propertyOf(generated, 'at'), 'generated.at')
  const created = timeOf(propertyOf(value, 'x-openwaggle-created'), 'x-openwaggle-created')
  const expires = timeOf(propertyOf(value, 'x-openwaggle-expires'), 'x-openwaggle-expires')
  const source = presentText(
    propertyOf(value, 'x-openwaggle-source-session'),
    'x-openwaggle-source-session',
  )
  const imported = presentText(
    propertyOf(value, 'x-openwaggle-imported-from'),
    'x-openwaggle-imported-from',
  )
  for (const field of [updated, created, expires, source, imported]) {
    if (field.reason !== undefined) return unreadable(field.reason)
  }
  const verified = propertyOf(value, 'verified')
  const verifiedBy = propertyOf(verified, 'by')
  const verifiedAt = propertyOf(verified, 'at')
  const confirmedAt =
    authorOf(verifiedBy) === 'user' && typeof verifiedAt === 'string'
      ? Date.parse(verifiedAt)
      : Number.NaN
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
    ...(Number.isFinite(confirmedAt) ? { confirmedByUserAt: confirmedAt } : {}),
  }
  const reading: AgentPageReading = { kind: 'note', note, retired: retiredByStatus(value) }
  return reading
}
