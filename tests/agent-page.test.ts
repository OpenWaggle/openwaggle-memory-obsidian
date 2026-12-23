import { describe, expect, it } from 'bun:test'
import { parse } from 'yaml'
import { readAgentPage, rewriteAgentPage, serializeAgentPage } from '../shared/agent-page.ts'
import { readVaultPage } from '../shared/page-file.ts'
import { NOW, writeNote } from './support/test-vault.ts'

const FILE_TIMES = { createdAt: 1_000, updatedAt: 2_000 }
const HOUR_MS = 3_600_000

describe("the agent's page keeps Comb's fields (decision 24)", () => {
  it('writes the note in the description, the details as the body, and flat x-openwaggle keys', () => {
    const page = serializeAgentPage(
      writeNote({
        id: 'n_1',
        text: 'Answers in Spanish',
        details: 'Even when asked in English.',
        load: 'always',
        sourceSessionId: 'session-a',
        createdAt: NOW - HOUR_MS,
      }),
    )

    expect(page).toBe(
      [
        '---',
        'type: Note',
        'description: Answers in Spanish',
        'generated:',
        '  by: openwaggle/agent',
        `  at: ${new Date(NOW).toISOString()}`,
        'x-openwaggle-id: n_1',
        'openwaggle: always',
        'x-openwaggle-source-session: session-a',
        `x-openwaggle-created: ${new Date(NOW - HOUR_MS).toISOString()}`,
        '---',
        'Even when asked in English.',
        '',
      ].join('\n'),
    )
  })

  it('reads back every field it wrote', () => {
    const note = writeNote({
      id: 'n_2',
      text: 'Tax spreadsheet lives in Documents',
      details: 'Folder 2026.',
      expiresAt: NOW + HOUR_MS,
      importedFrom: 'Hermes USER.md',
      confirmedByUserAt: NOW,
      generatedBy: 'user',
      sourceSessionId: 'session-b',
    })

    const reading = readVaultPage(serializeAgentPage(note), FILE_TIMES)

    expect(reading).toMatchObject({ kind: 'page', agent: { note, retired: false } })
  })

  it('keeps keys the person added on a rewrite, and clears details the note no longer has', () => {
    const original = serializeAgentPage(
      writeNote({ id: 'n_3', text: 'Old text', details: 'Old details.', load: 'always' }),
    ).replace('type: Note\n', 'type: Note\ntags:\n  - travel   # mine\n')

    const rewritten = rewriteAgentPage(original, writeNote({ id: 'n_3', text: 'New text' }))

    expect(rewritten).toContain('tags:\n  - travel   # mine\n')
    expect(rewritten).not.toContain('openwaggle: always')
    expect(rewritten.endsWith('---\n')).toBe(true)
    expect(parse(rewritten.split('---\n')[1] ?? '')).toMatchObject({
      description: 'New text',
      'x-openwaggle-id': 'n_3',
      tags: ['travel'],
    })
  })

  it("drops Comb's x-openwaggle-load: the vault pins with openwaggle: always", () => {
    const comb = [
      '---',
      'type: Note',
      'description: Prefers tea',
      'generated:',
      '  by: openwaggle/agent',
      `  at: ${new Date(NOW).toISOString()}`,
      'x-openwaggle-id: n_4',
      'x-openwaggle-load: always',
      `x-openwaggle-created: ${new Date(NOW).toISOString()}`,
      '---',
      '',
    ].join('\n')

    const rewritten = rewriteAgentPage(
      comb,
      writeNote({ id: 'n_4', text: 'Prefers tea', load: 'always' }),
    )

    expect(rewritten).not.toContain('x-openwaggle-load')
    expect(rewritten).toContain('openwaggle: always')
  })

  it.each([
    ['deprecated', true],
    ['stable', false],
    ['draft', false],
  ])('reads OKF status %s, retiring the page or not', (status, retired) => {
    const header = { 'x-openwaggle-id': 'n_5', description: 'Old fact', status }

    expect(readAgentPage(header, '', 'on-demand', FILE_TIMES)).toMatchObject({
      kind: 'note',
      retired,
    })
  })

  it('takes the times the header leaves out from the file', () => {
    const header = { 'x-openwaggle-id': 'n_6', description: 'Written by hand in Obsidian' }

    expect(readAgentPage(header, '', 'on-demand', FILE_TIMES)).toMatchObject({
      kind: 'note',
      note: { createdAt: 1_000, updatedAt: 2_000, generatedBy: 'agent' },
    })
  })

  it('never reads an expiry it cannot parse as "does not expire"', () => {
    const header = {
      'x-openwaggle-id': 'n_7',
      description: 'Until Friday',
      'x-openwaggle-expires': 'next Friday',
    }

    expect(readAgentPage(header, '', 'on-demand', FILE_TIMES)).toEqual({
      kind: 'unreadable',
      reason: 'x-openwaggle-expires "next Friday" is not a time',
    })
  })
})
