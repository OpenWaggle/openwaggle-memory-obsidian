import { describe, expect, it } from 'bun:test'
import { PagePinError, readVaultPage, withPagePin } from '../shared/page-file.ts'
import { pagePassages } from '../shared/passages.ts'

const FILE_TIMES = { createdAt: 1_000, updatedAt: 2_000 }

describe('reading a vault page (decision 24)', () => {
  it('reads a page with no header as on-demand text', () => {
    expect(readVaultPage('Window seat.\n', FILE_TIMES)).toEqual({
      kind: 'page',
      load: 'on-demand',
      body: 'Window seat.',
      agent: null,
    })
  })

  it('loads a page marked openwaggle: always at the start', () => {
    const reading = readVaultPage(
      '---\ntags: [travel]\nopenwaggle: always\n---\nWindow seat.',
      FILE_TIMES,
    )

    expect(reading).toMatchObject({ kind: 'page', load: 'always', body: 'Window seat.' })
  })

  it.each([
    ['a plain header', '---\nopenwaggle: never\n---\nPrivate.'],
    ['a quoted value', '---\n\'openwaggle\': "never"  # keep out\n---\nPrivate.'],
    ['a header that does not parse', '---\nopenwaggle: never\ntitle: [unclosed\n---\nPrivate.'],
  ])('never reads a page marked openwaggle: never, in %s', (_case, content) => {
    expect(readVaultPage(content, FILE_TIMES)).toEqual({ kind: 'never' })
  })

  it.each([
    ['any letter case', '---\nopenwaggle: NEVER\n---\nPrivate.'],
    ['surrounding spaces', '---\nopenwaggle: " Never "\n---\nPrivate.'],
    ['the key in any letter case', '---\nOpenWaggle: never\n---\nPrivate.'],
    ['a list', '---\nopenwaggle:\n  - always\n  - never\n---\nPrivate.'],
    ['a flow list', '---\nopenwaggle: [Never]\n---\nPrivate.'],
    ['a header with never anywhere', '---\ntags: [a\nopenwaggle:\n  - never\n---\nPrivate.'],
    ['an unclosed flow list', '---\nopenwaggle: [never\n---\nPrivate.'],
    ['no space after the colon', '---\nopenwaggle:never\n---\nPrivate.'],
    ['a header with no closing fence', '---\ntitle: x\nopenwaggle: never\nPrivate.'],
    ['a CRLF header with no closing fence', '---\r\nOpenWaggle: Never\r\nPrivate.'],
  ])('fails closed on openwaggle: never written with %s', (_case, content) => {
    expect(readVaultPage(content, FILE_TIMES)).toEqual({ kind: 'never' })
  })

  it.each([
    ['in the body of a page with no header', 'Notes on openwaggle: never use it for secrets.'],
    ['in the body after a header', '---\ntags: [a]\n---\nopenwaggle: never mind.'],
    ['under another key', '---\nwhy: openwaggle should never forget\n---\nText.'],
  ])('still reads a page that mentions openwaggle and never %s', (_case, content) => {
    expect(readVaultPage(content, FILE_TIMES)).toMatchObject({ kind: 'page' })
  })

  it('reads a page whose header does not parse as plain text, with the error codes', () => {
    const reading = readVaultPage('---\ntitle: [unclosed\n---\nThe text.', FILE_TIMES)

    expect(reading).toMatchObject({ kind: 'page', load: 'on-demand', body: 'The text.' })
    expect(reading.kind === 'page' ? reading.headerErrors?.length : 0).toBeGreaterThan(0)
  })

  it("reads a page with x-openwaggle-id as the agent's note", () => {
    const reading = readVaultPage(
      [
        '---',
        'type: Note',
        'description: Answers in Spanish',
        'generated:',
        '  by: openwaggle/agent',
        '  at: 2026-12-20T09:30:00.000Z',
        'x-openwaggle-id: n_1',
        'openwaggle: always',
        'x-openwaggle-source-session: session-a',
        'x-openwaggle-created: 2026-12-19T08:00:00.000Z',
        '---',
        'Even when asked in English.',
      ].join('\n'),
      FILE_TIMES,
    )

    expect(reading).toMatchObject({
      kind: 'page',
      load: 'always',
      agent: {
        retired: false,
        note: {
          id: 'n_1',
          text: 'Answers in Spanish',
          details: 'Even when asked in English.',
          load: 'always',
          sourceSessionId: 'session-a',
          createdAt: Date.UTC(2026, 11, 19, 8),
          updatedAt: Date.UTC(2026, 11, 20, 9, 30),
          generatedBy: 'agent',
        },
      },
    })
  })

  it("reads a page with x-openwaggle-id but no description as the user's, saying why", () => {
    const reading = readVaultPage('---\nx-openwaggle-id: n_1\n---\nText.', FILE_TIMES)

    expect(reading).toMatchObject({
      kind: 'page',
      agent: null,
      agentReason: 'The page has no description',
    })
  })
})

describe('pinning a page splices only its openwaggle property (decision 24)', () => {
  it('adds a header to a page with none, which unpinning removes', () => {
    const pinned = withPagePin('Window seat.\n', true)

    expect(pinned).toBe('---\nopenwaggle: always\n---\nWindow seat.\n')
    expect(withPagePin(pinned, false)).toBe('Window seat.\n')
  })

  it('keeps every other key, comment and the CRLF line endings', () => {
    const original = '---\r\ntitle: Trips   # mine\r\ntags: [a, b]\r\n---\r\nWindow seat.\r\n'

    const pinned = withPagePin(original, true)

    expect(pinned).toBe(
      '---\r\ntitle: Trips   # mine\r\ntags: [a, b]\r\nopenwaggle: always\r\n---\r\nWindow seat.\r\n',
    )
    expect(withPagePin(pinned, false)).toBe(original)
  })

  it('changes another openwaggle value to always, and leaves an unpinned page as it is', () => {
    const original = '---\ntitle: Trips\nopenwaggle: search\n---\nText.\n'

    expect(withPagePin(original, true)).toBe('---\ntitle: Trips\nopenwaggle: always\n---\nText.\n')
    expect(withPagePin(original, false)).toBe(original)
  })

  it.each([
    [
      'only a comment',
      '# Written by hand\n',
      'holds no properties, only comments or an empty value. Change "openwaggle" in Obsidian instead.',
    ],
    ['a list', '- one\n- two\n', 'is a list, not properties'],
  ])('refuses to pin a page whose header is %s, saying why', (_case, yaml, reason) => {
    expect(() => withPagePin(`---\n${yaml}---\nText.`, true)).toThrow(PagePinError)
    expect(() => withPagePin(`---\n${yaml}---\nText.`, true)).toThrow(reason)
  })
  it.each([
    ['a flow mapping', '{title: "x", tags: [a, b]}\n', true],
    ['a flow mapping holding the pin', '{title: "x", openwaggle: always}\n', false],
    ['a pin that is a list', 'title: x\nopenwaggle: [always]\n', true],
  ])(
    'refuses to change the pin of a header that is %s, rather than rewrite it',
    (_case, yaml, pin) => {
      const page = `---\n${yaml}---\nText.`

      expect(() => withPagePin(page, pin)).toThrow(PagePinError)
      expect(() => withPagePin(page, pin)).toThrow(
        'cannot change without rewriting it, such as {…} or a list. Change "openwaggle" in Obsidian instead.',
      )
    },
  )

  it("keeps a pin-only header's comments when unpinning", () => {
    const page = '---\n# Mine, keep this\nopenwaggle: always  # pinned\n---\nText.'

    expect(withPagePin(page, false)).toBe('---\n# Mine, keep this\n---\nText.')
  })
})

describe('passages', () => {
  it('cuts a long page at its headings and paragraphs', () => {
    const page = [
      '# Travel',
      'Window seat on day flights.',
      '',
      '## Trains',
      `${'Aisle on night trains. '.repeat(40)}`,
      '',
      'Bring earplugs.',
    ].join('\n')

    const passages = pagePassages(page)

    expect(passages[0]).toBe('# Travel\nWindow seat on day flights.')
    expect(passages.length).toBeGreaterThan(1)
    expect(passages.every((passage) => passage.length <= 1200)).toBe(true)
  })

  it('gives a page with no text one empty passage, so its title is still searched', () => {
    expect(pagePassages('')).toEqual([''])
  })
})
