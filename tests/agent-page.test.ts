import { describe, expect, it } from 'bun:test'
import { parse } from 'yaml'
import {
  pageTime,
  readAgentPage,
  readEarlierAgentPage,
  rewriteAgentPage,
  serializeAgentPage,
} from '../shared/agent-page.ts'
import { readVaultPage } from '../shared/page-file.ts'
import { writeNote } from './support/test-vault.ts'

const FILE_TIMES = { createdAt: 1_000, updatedAt: 2_000 }
const MINUTE_MS = 60_000
/** A whole minute: a page keeps its times to the minute. */
const SAVED = new Date(2026, 11, 18, 9, 30).getTime()

function headerOf(page: string) {
  const match = /^---\n([\s\S]*?)---\n/.exec(page)
  if (match?.[1] === undefined) throw new Error('The page has no header')
  const header: unknown = parse(match[1])
  return header
}

describe("the agent's page, laid out for Obsidian (decision 24, 2026-12-18)", () => {
  it('writes the note as the first line, details after a blank line, and short flat keys', () => {
    const page = serializeAgentPage(
      writeNote({
        id: 'n_1',
        text: 'Answers in Spanish.',
        details: 'Even when asked in English.',
        load: 'always',
        sourceSessionId: 'chat-1',
        createdAt: SAVED,
        updatedAt: SAVED,
      }),
    )

    expect(page).toBe(
      [
        '---',
        'memory-id: n_1',
        'openwaggle: always',
        'memory-saved: 2026-12-18T09:30',
        'memory-source: chat-1',
        '---',
        'Answers in Spanish.',
        '',
        'Even when asked in English.',
        '',
      ].join('\n'),
    )
  })

  it('writes the times as local YYYY-MM-DDTHH:mm, the form Obsidian shows as a date and time', () => {
    expect(pageTime(new Date(2027, 0, 5, 7, 4, 59).getTime())).toBe('2027-01-05T07:04')
  })

  it('reads back every field it wrote, its times to the minute', () => {
    const note = writeNote({
      id: 'n_2',
      text: 'Confirmed: deploys go through staging first.',
      details: 'Said in the release chat.\n\n- uses `bun run`\n- see [[Travel]]',
      expiresAt: SAVED + 60 * MINUTE_MS,
      importedFrom: 'Hermes USER.md',
      confirmedByUserAt: SAVED + MINUTE_MS,
      generatedBy: 'user',
      sourceSessionId: 'session-b',
      createdAt: SAVED - 3 * MINUTE_MS,
      updatedAt: SAVED,
    })
    const page = serializeAgentPage(note)

    expect(Object.keys(headerOf(page) ?? {}).toSorted()).toEqual([
      'memory-author',
      'memory-confirmed',
      'memory-created',
      'memory-expires',
      'memory-id',
      'memory-imported-from',
      'memory-saved',
      'memory-source',
    ])
    expect(readVaultPage(page, FILE_TIMES)).toMatchObject({ kind: 'page', agent: { note } })
    const seconds = serializeAgentPage({ ...note, updatedAt: SAVED + 45_123 })
    expect(readVaultPage(seconds, FILE_TIMES)).toMatchObject({
      agent: { note: { updatedAt: SAVED } },
    })
  })

  it('reads the text from the first line the person edited, and keeps keys they added', () => {
    const page = serializeAgentPage(
      writeNote({ id: 'n_3', text: 'Answers in Spanish.', updatedAt: SAVED }),
    )
      .replace('---\n', '---\ntags: [language]  # mine\n')
      .replace('Answers in Spanish.\n', 'Answers in Spanish, mostly.\n\nUnless asked.\n')

    const reading = readVaultPage(page, FILE_TIMES)
    expect(reading).toMatchObject({
      agent: { note: { id: 'n_3', text: 'Answers in Spanish, mostly.', details: 'Unless asked.' } },
    })
    if (reading.kind !== 'page' || reading.agent === null) throw new Error('Expected the note')

    const pinned = rewriteAgentPage(page, { ...reading.agent.note, load: 'always' })

    expect(pinned).toContain('tags: [language]  # mine\n')
    expect(headerOf(pinned)).toMatchObject({ openwaggle: 'always', 'memory-id': 'n_3' })
    expect(pinned.endsWith('---\nAnswers in Spanish, mostly.\n\nUnless asked.\n')).toBe(true)
  })

  it.each([
    ['the closing fence', (page: string) => page.replace('\n---\n', '\n--- \t\n')],
    ['the opening fence', (page: string) => page.replace('---\n', '---  \n')],
    [
      'both fences, with CRLF',
      (page: string) => page.replaceAll('---\n', '--- \n').replaceAll('\n', '\r\n'),
    ],
  ])('keeps the keys the person added when spaces follow %s', (_name, change) => {
    const note = writeNote({ id: 'n_3', text: 'Answers in Spanish.', updatedAt: SAVED })
    const page = change(serializeAgentPage(note).replace('---\n', '---\ntags: [language]\n'))
    expect(readVaultPage(page, FILE_TIMES)).toMatchObject({ agent: { note: { id: 'n_3' } } })

    const rewritten = rewriteAgentPage(page, { ...note, text: 'Answers in Catalan.' })
    // The page's own line break stays.
    const newline = page.includes('\r\n') ? '\r\n' : '\n'

    expect(rewritten).toContain(`tags: [language]${newline}`)
    expect(rewritten.endsWith(`${newline}---${newline}Answers in Catalan.${newline}`)).toBe(true)
    expect(rewritten.replaceAll(newline, '')).not.toContain('\n')
  })

  it('pins a CRLF page in this layout changing only its openwaggle line, and unpins it back', () => {
    const note = writeNote({ id: 'n_3', text: 'Answers in Spanish.', updatedAt: SAVED })
    const page = serializeAgentPage(note)
      .replace('---\n', "---\ntags: [language]  # mine\ntitle: 'Spanish'\n")
      .replace('Answers in Spanish.\n', 'Answers in Spanish.   \n\n  Unless asked.  \n\n\n')
      .replaceAll('\n', '\r\n')
    const reading = readVaultPage(page, FILE_TIMES)
    if (reading.kind !== 'page' || reading.agent === null) throw new Error('Expected the note')

    const pinned = rewriteAgentPage(page, { ...reading.agent.note, load: 'always' }, 'pin')

    const lines = page.split('\r\n')
    const closing = lines.indexOf('---', 1)
    expect(pinned).toBe(
      [...lines.slice(0, closing), 'openwaggle: always', ...lines.slice(closing)].join('\r\n'),
    )
    expect(rewriteAgentPage(pinned, reading.agent.note, 'pin')).toBe(page)
  })

  it.each([
    ['a CRLF page', '\r\n'],
    ['an LF page', '\n'],
  ])('writes a note whose details hold CRLF over %s in that line break only', (_case, newline) => {
    const note = writeNote({ id: 'n_3', text: 'Answers in Spanish.', updatedAt: SAVED })
    const page = serializeAgentPage(note).replaceAll('\n', newline)

    const rewritten = rewriteAgentPage(page, {
      ...note,
      details: 'First line.\r\nSecond line.\rThird line.',
    })

    expect(
      rewritten.endsWith(
        ['', 'Answers in Spanish.', '', 'First line.', 'Second line.', 'Third line.', ''].join(
          newline,
        ),
      ),
    ).toBe(true)
    expect(rewritten.replaceAll(newline, '')).not.toMatch(/[\r\n]/)
  })

  it("writes a header of mixed line breaks in its opening fence's", () => {
    const note = writeNote({ id: 'n_3', text: 'Answers in Spanish.', updatedAt: SAVED })
    const page = serializeAgentPage(note)
      .replace('---\n', '---\r\ntags: [language]\n')
      .replace('memory-id: n_3\n', 'memory-id: n_3\r\n')
      .replace('memory-saved:', 'title: Spanish\rmemory-saved:')

    const rewritten = rewriteAgentPage(page, { ...note, text: 'Answers in Catalan.' })

    expect(rewritten).toContain(
      '---\r\ntags: [language]\r\nmemory-id: n_3\r\ntitle: Spanish\r\nmemory-saved:',
    )
    expect(rewritten.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/)
  })

  it('moves a page in the earlier layout to this one on a pin, in its own line break', () => {
    const page = EARLIER_PAGE.replaceAll('\n', '\r\n')
    const reading = readVaultPage(page, FILE_TIMES)
    if (reading.kind !== 'page' || reading.agent === null) throw new Error('Expected the note')

    const pinned = rewriteAgentPage(page, { ...reading.agent.note, load: 'always' }, 'pin')

    expect(headerOf(pinned.replaceAll('\r\n', '\n'))).toMatchObject({
      'memory-id': reading.agent.note.id,
      openwaggle: 'always',
    })
    expect(pinned).not.toContain('x-openwaggle-id')
    expect(pinned).toContain(`---\r\n${reading.agent.note.text}\r\n`)
    expect(pinned.replaceAll('\r\n', '')).not.toContain('\n')
  })

  it("reads a page with memory-id but no text, or no memory-saved, as the user's", () => {
    expect(
      readAgentPage({ 'memory-id': 'n_4', 'memory-saved': '2026-12-18T09:30' }, '', 'on-demand'),
    ).toEqual({
      kind: 'unreadable',
      reason: 'The page has no text on its first line',
    })
    expect(readAgentPage({ 'memory-id': 'n_4' }, 'Text', 'on-demand')).toEqual({
      kind: 'unreadable',
      reason: 'The page has no memory-saved',
    })
  })

  it('never reads an expiry it cannot parse as "does not expire"', () => {
    const header = {
      'memory-id': 'n_5',
      'memory-saved': '2026-12-18T09:30',
      'memory-expires': 'next Friday',
    }

    expect(readAgentPage(header, 'Until Friday', 'on-demand')).toEqual({
      kind: 'unreadable',
      reason: 'memory-expires "next Friday" is not a time',
    })
  })

  it.each([
    ['deprecated', true],
    ['stable', false],
    ['draft', false],
  ])('reads OKF status %s, retiring the page or not', (status, retired) => {
    const header = { 'memory-id': 'n_6', 'memory-saved': '2026-12-18T09:30', status }

    expect(readAgentPage(header, 'Old fact', 'on-demand')).toMatchObject({ kind: 'note', retired })
  })
})

/** An agent page in the layout OpenWaggle wrote before 2026-12-18: Comb's header. */
const EARLIER_PAGE = [
  '---',
  'type: Note',
  'description: "Confirmed: deploys go through staging first."',
  'generated:',
  '  by: openwaggle/agent',
  '  at: 2026-12-18T08:12:04.149Z',
  'verified:',
  '  by: human:user',
  '  at: 2026-12-18T08:13:00.000Z',
  'x-openwaggle-id: n_01ma43ak5shvmzz1ax7sp49jsz',
  'x-openwaggle-load: always',
  'x-openwaggle-source-session: chat-1',
  'x-openwaggle-environment: env-home',
  'x-openwaggle-created: 2026-12-18T08:10:00.000Z',
  'tags: [deploys]  # mine',
  '---',
  'Staging runs the full suite.',
  '',
].join('\n')

describe('agent pages in the earlier layout (Comb fields, text in description)', () => {
  it('reads every field', () => {
    expect(readVaultPage(EARLIER_PAGE, FILE_TIMES)).toEqual({
      kind: 'page',
      load: 'on-demand',
      body: 'Staging runs the full suite.',
      agent: {
        retired: false,
        note: {
          id: 'n_01ma43ak5shvmzz1ax7sp49jsz',
          text: 'Confirmed: deploys go through staging first.',
          details: 'Staging runs the full suite.',
          load: 'on-demand',
          sourceSessionId: 'chat-1',
          createdAt: Date.parse('2026-12-18T08:10:00.000Z'),
          updatedAt: Date.parse('2026-12-18T08:12:04.149Z'),
          generatedBy: 'agent',
          confirmedByUserAt: Date.parse('2026-12-18T08:13:00.000Z'),
        },
      },
    })
  })

  it('is rewritten in the new layout, keeping the keys the person added and the environment', () => {
    const reading = readVaultPage(EARLIER_PAGE, FILE_TIMES)
    if (reading.kind !== 'page' || reading.agent === null) throw new Error('Expected the note')

    const page = rewriteAgentPage(EARLIER_PAGE, {
      ...reading.agent.note,
      text: 'Deploys go through staging, always.',
    })

    expect(page).toContain('tags: [deploys]  # mine\n')
    const header = headerOf(page) ?? {}
    for (const key of ['type', 'description', 'generated', 'verified']) {
      expect(header).not.toHaveProperty(key)
    }
    expect(Object.keys(header).filter((key) => key.startsWith('x-openwaggle'))).toEqual([])
    expect(header).toMatchObject({
      'memory-id': 'n_01ma43ak5shvmzz1ax7sp49jsz',
      'memory-source': 'chat-1',
      'memory-environment': 'env-home',
      'memory-confirmed': pageTime(Date.parse('2026-12-18T08:13:00.000Z')),
    })
    expect(
      page.endsWith('---\nDeploys go through staging, always.\n\nStaging runs the full suite.\n'),
    ).toBe(true)
  })

  it('takes the times the header leaves out from the file', () => {
    const header = { 'x-openwaggle-id': 'n_7', description: 'Written by hand in Obsidian' }

    expect(readEarlierAgentPage(header, '', 'on-demand', FILE_TIMES)).toMatchObject({
      kind: 'note',
      note: { createdAt: 1_000, updatedAt: 2_000, generatedBy: 'agent' },
    })
  })
})
