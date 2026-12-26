/**
 * One Markdown page of the user's vault as the provider reads and pins it (OpenWaggle #622,
 * decision 24). Every page is read as the user wrote it. Its `openwaggle` property decides how it
 * loads: `always` puts it at the start of every Session, `never` keeps it out of Memory entirely,
 * and any other page is found by search. A page whose header carries `memory-id`, or
 * `x-openwaggle-id` with Comb's fields as pages written before 2026-12-18 do, may be one of the
 * agent's own pages; where it lives decides that (`layout.ts`). The agent's pages are laid out in
 * `agent-page.ts`.
 *
 * Pinning a page the user wrote changes only that property: the header is spliced, so every other
 * key, comment, the fences, the line endings (a CRLF page stays CRLF) and the page's text stay
 * byte for byte. Unpinning a page OpenWaggle pinned gives back the bytes it had when the page had
 * no header or a header with other properties; a header left with nothing but the pin goes, so a
 * page whose header was empty or blank loses it on pin then unpin. Unpinning a page that is not
 * pinned leaves it as it is, whatever its header holds.
 */
import type { MemoryNoteLoadKind } from '@openwaggle/extension-sdk'
import {
  AGENT_PAGE_ID,
  type AgentNote,
  EARLIER_AGENT_PAGE_ID,
  type PageTimes,
  readAgentPage,
  readEarlierAgentPage,
} from './agent-page.ts'
import { spliceFrontmatter } from './frontmatter-edit.ts'
import { ALWAYS, LOAD_PROPERTY, NEVER, pinEdit } from './page-pin.ts'
import { frontmatterValue } from './yaml-header.ts'

const HEADER_PATTERN = /^(?<open>---[ \t]*\r?\n)(?<yaml>[\s\S]*?)^(?<close>---[ \t]*(?:\r?\n|$))/m
const OPENING_FENCE = /^---[ \t]*\r?\n/
const NAMES_PROPERTY = /openwaggle/i
const NAMES_NEVER = /\bnever\b/i

/** Why a page cannot be pinned or unpinned, said without quoting the page. */
export class PagePinError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'PagePinError'
  }
}

/**
 * What a page holds: `never`, which Memory leaves out, or a `page` with its load kind, its text
 * after the header (an agent page's details), and the agent's note when the header carries one
 * (`agentReason` says why one with an ID could not be read).
 */
export type VaultPageReading =
  | { readonly kind: 'never' }
  | {
      readonly kind: 'page'
      readonly load: MemoryNoteLoadKind
      /** The text after the header; an agent page's note and details are in `agent`. */
      readonly body: string
      readonly agent: { readonly note: AgentNote; readonly retired: boolean } | null
      readonly agentReason?: string
      /** The YAML error codes of a header that does not parse, read as the page's text instead. */
      readonly headerErrors?: readonly string[]
    }

/** The header's opening line, YAML, closing line and everything after it, as written. */
function splitHeader(content: string) {
  const match = HEADER_PATTERN.exec(content)
  if (match?.index !== 0) return null
  return {
    open: match.groups?.open ?? '',
    yaml: match.groups?.yaml ?? '',
    close: match.groups?.close ?? '',
    rest: content.slice(match[0].length),
  }
}

/** The line break `text` uses, from its first line: `\r\n` or `\n`. */
function lineBreakOf(text: string) {
  return /\r?\n/.exec(text)?.[0] ?? '\n'
}

function propertyOf(value: unknown, key: string) {
  const property: unknown =
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined
  return property
}

const NEVER_PAGE: VaultPageReading = { kind: 'never' }

function plainPage(body: string) {
  const reading: VaultPageReading = { kind: 'page', load: 'on-demand', body, agent: null }
  return reading
}

function namesNever(text: string) {
  return NAMES_PROPERTY.test(text) && NAMES_NEVER.test(text)
}

function isNeverValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(isNeverValue)
  return typeof value === 'string' && value.trim().toLowerCase() === NEVER
}

/** Whether a parsed header says `never` under `openwaggle`, in any letter case, or in a list. */
function headerSaysNever(header: unknown) {
  if (typeof header !== 'object' || header === null) return false
  return Object.entries(header).some(
    ([key, value]) => key.trim().toLowerCase() === LOAD_PROPERTY && isNeverValue(value),
  )
}

/**
 * Whether a page whose header could not be read may still mean `never`, so it is left out: a
 * header that does not parse but names `openwaggle` and `never`, or an opened header with no
 * closing fence that has a line naming both.
 */
function unreadHeaderSaysNever(content: string, yaml: string | null) {
  if (yaml !== null) return namesNever(yaml)
  return OPENING_FENCE.test(content) && content.split('\n').some(namesNever)
}

/** Reads a page's text; `file` gives the times an agent page's header leaves out. */
export function readVaultPage(content: string, file: PageTimes) {
  const header = splitHeader(content)
  if (header === null) {
    return unreadHeaderSaysNever(content, null) ? NEVER_PAGE : plainPage(content.trim())
  }
  const body = header.rest.trim()
  const parsed = frontmatterValue(header.yaml)
  if (!parsed.ok) {
    if (unreadHeaderSaysNever(content, header.yaml)) return NEVER_PAGE
    const reading: VaultPageReading = { ...plainPage(body), headerErrors: parsed.codes }
    return reading
  }
  if (headerSaysNever(parsed.value)) return NEVER_PAGE
  // A header that is one value or a list, not properties, as `openwaggle:never` reads.
  const properties = typeof parsed.value === 'object' && !Array.isArray(parsed.value)
  if (!properties && namesNever(header.yaml)) return NEVER_PAGE
  const property = propertyOf(parsed.value, LOAD_PROPERTY)
  const load: MemoryNoteLoadKind = property === ALWAYS ? 'always' : 'on-demand'
  const agent =
    propertyOf(parsed.value, AGENT_PAGE_ID) !== undefined
      ? readAgentPage(parsed.value, body, load)
      : propertyOf(parsed.value, EARLIER_AGENT_PAGE_ID) !== undefined
        ? readEarlierAgentPage(parsed.value, body, load, file)
        : null
  if (agent === null) {
    const reading: VaultPageReading = { kind: 'page', load, body, agent: null }
    return reading
  }
  if (agent.kind === 'unreadable') {
    const reading: VaultPageReading = {
      kind: 'page',
      load,
      body,
      agent: null,
      agentReason: agent.reason,
    }
    return reading
  }
  const reading: VaultPageReading = {
    kind: 'page',
    load,
    body,
    agent: { note: agent.note, retired: agent.retired },
  }
  return reading
}

/** Whether Memory leaves the page out, as `openwaggle: never` in any form says. */
export function isNeverPage(content: string) {
  return readVaultPage(content, { createdAt: 0, updatedAt: 0 }).kind === 'never'
}

/** Whether the page's `openwaggle` is `always`; a header that does not parse holds no pin. */
function pagePinnedNow(content: string) {
  const header = splitHeader(content)
  if (header === null) return false
  const parsed = frontmatterValue(header.yaml)
  return parsed.ok && propertyOf(parsed.value, LOAD_PROPERTY) === ALWAYS
}

/** The header's properties, or why a pin cannot be added to them (never quoting the header). */
function headerProperties(yaml: string) {
  const parsed = frontmatterValue(yaml)
  if (!parsed.ok) {
    throw new PagePinError(`Its header does not parse as YAML (${parsed.codes.join(', ')}).`)
  }
  const { value } = parsed
  if (value === null || value === undefined) {
    throw new PagePinError('Its header holds no properties, only comments or an empty value.')
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new PagePinError(
      `Its header is ${Array.isArray(value) ? 'a list' : 'one value'}, not properties.`,
    )
  }
  return value
}

/**
 * A page pinned or unpinned: only its `openwaggle` line changes, written with the page's own line
 * break, and every other byte stays. A page with no header gets one; a header left empty by
 * unpinning goes, and one left with only comments stays. A header that is not properties, or
 * whose pin cannot be changed without rewriting the header (a flow mapping such as `{title: x}`,
 * or `openwaggle: [always]`), throws `PagePinError` with the reason.
 */
export function withPagePin(content: string, pinned: boolean) {
  if (!pinned && !pagePinnedNow(content)) return content
  const header = splitHeader(content)
  if (header === null) {
    const newline = lineBreakOf(content)
    return pinned
      ? `---${newline}${LOAD_PROPERTY}: ${ALWAYS}${newline}---${newline}${content}`
      : content
  }
  const newline = lineBreakOf(header.open)
  const pinLine = `${LOAD_PROPERTY}: ${ALWAYS}${newline}`
  if (header.yaml.trim() === '') {
    return `${header.open}${pinLine}${header.close}${header.rest}`
  }
  headerProperties(header.yaml)
  const yaml = spliceFrontmatter(header.yaml, [pinEdit(pinned)])
  if (yaml === null) {
    throw new PagePinError(
      `Its header is written in a form the pin cannot change without rewriting it, such as {…} or a list; change "${LOAD_PROPERTY}" in Obsidian instead.`,
    )
  }
  if (!pinned && yaml.trim() === '') return header.rest
  const ending = yaml === '' || yaml.endsWith('\n') ? '' : newline
  return `${header.open}${yaml}${ending}${header.close}${header.rest}`
}
