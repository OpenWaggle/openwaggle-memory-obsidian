/** The header is found by its fences, each on a line of its own. */
import { describe, expect, it } from 'bun:test'
import { splitHeader } from '../shared/yaml-header.ts'

describe('the header of a page', () => {
  it.each([
    ['a lone carriage return', '\r'],
    ['a line separator', '\u2028'],
    ['a paragraph separator', '\u2029'],
  ])('does not close after %s, which starts no line', (_case, separator) => {
    const page = `---\ntitle: a${separator}---\nb: 1\n---\nBody\n`

    expect(splitHeader(page)).toEqual({
      open: '---\n',
      yaml: `title: a${separator}---\nb: 1\n`,
      close: '---\n',
      rest: 'Body\n',
    })
  })

  it('closes at a fence after a line feed or a carriage return and line feed', () => {
    expect(splitHeader('---\r\ntitle: a\r\n---\r\nBody')).toEqual({
      open: '---\r\n',
      yaml: 'title: a\r\n',
      close: '---\r\n',
      rest: 'Body',
    })
    expect(splitHeader('---\n---\nBody')).toEqual({
      open: '---\n',
      yaml: '',
      close: '---\n',
      rest: 'Body',
    })
    expect(splitHeader('---\ntitle: a\n--- \t')).toEqual({
      open: '---\n',
      yaml: 'title: a\n',
      close: '--- \t',
      rest: '',
    })
  })

  it('is no header when the closing fence is not at the end of a line', () => {
    expect(splitHeader('---\ntitle: a\n---\u2028Body')).toBeNull()
    expect(splitHeader('Body\n---\ntitle: a\n---\n')).toBeNull()
  })
})
