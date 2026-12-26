import { describe, expect, it } from 'bun:test'
import { pageFileStem, uniquePageFileName } from '../shared/page-names.ts'

describe("the file name of the agent's vault page (OpenWaggle #622, decision 24)", () => {
  it.each([
    ['Answers in Spanish.', 'Answers in Spanish'],
    ['Tax: 2026/Q1 "final" <draft>?', 'Tax 2026 Q1 final draft'],
    ['See [[Home]] #travel ^block | pipe', 'See Home travel block pipe'],
    ['..hidden name...', 'hidden name'],
    ['line\nbreak\ttab', 'line break tab'],
    ['***', ''],
  ])('is %j as %j', (text, stem) => {
    expect(pageFileStem(text)).toBe(stem)
  })

  it('cuts a long note at a space near 60 characters', () => {
    const stem = pageFileStem(
      'The quarterly tax spreadsheet for the household lives in the Documents folder under 2026',
    )

    expect(stem).toBe('The quarterly tax spreadsheet for the household lives in the')
    expect(stem.length).toBeLessThanOrEqual(60)
  })

  it('never cuts a character made of two UTF-16 units in half', () => {
    const stem = pageFileStem(`${'あ'.repeat(59)}😀${'い'.repeat(10)}`)

    expect(stem).toBe('あ'.repeat(59))
    expect(encodeURIComponent(stem)).toBeString()
    expect(pageFileStem(`Emoji ${'x'.repeat(53)}😀 tail`)).toBe(`Emoji ${'x'.repeat(53)}`)
  })

  it('adds a short number when another page has the name, comparing without letter case', () => {
    const existing = new Set(['answers in spanish.md', 'answers in spanish 2.md'])
    const taken = (name: string) => existing.has(name.toLowerCase())

    expect(uniquePageFileName('Answers in Spanish.', taken)).toBe('Answers in Spanish 3.md')
    expect(uniquePageFileName('Prefers tea', taken)).toBe('Prefers tea.md')
  })

  it.each([
    ['***', 'Note.md'],
    ['NUL', 'NUL 2.md'],
  ])('names a note with no usable name, or a reserved one, %j as %j', (text, name) => {
    expect(uniquePageFileName(text, () => false)).toBe(name)
  })
})
