import { describe, expect, it } from 'bun:test'
import { userPageDetails } from '../shared/page-details.ts'

describe("a user page's details (decision 24)", () => {
  it('drops a first heading that repeats the title, so the details do not read "# Alice person"', () => {
    expect(userPageDetails('Alice', '# Alice\nperson')).toBe('person')
    expect(userPageDetails('Always rules', '# Always rules\n\nBe kind')).toBe('Be kind')
    expect(userPageDetails('alice', '  ## ALICE ##\nperson')).toBe('person')
  })

  it('removes the # markers of every other heading and keeps its words and the lines around it', () => {
    expect(
      userPageDetails('Travel', '# Trips\nWindow seat.\n\n## Hotels ##\nNear the station.'),
    ).toBe('Trips\nWindow seat.\n\nHotels\nNear the station.')
  })

  it('keeps a repeated title heading once text came before it', () => {
    expect(userPageDetails('Alice', 'Intro.\n\n# Alice\nperson')).toBe('Intro.\n\nAlice\nperson')
  })

  it('leaves what is not a heading as written: tags, #hashes in text, and lines in fenced code', () => {
    const body = [
      '#person #friend',
      'Issue #12 is fixed.',
      '#######  seven hashes',
      '```bash',
      '# a shell comment',
      '```',
      '~~~',
      '## inside tildes',
      '~~~',
      '# After',
    ].join('\n')

    expect(userPageDetails('Notes', body)).toBe(
      [
        '#person #friend',
        'Issue #12 is fixed.',
        '#######  seven hashes',
        '```bash',
        '# a shell comment',
        '```',
        '~~~',
        '## inside tildes',
        '~~~',
        'After',
      ].join('\n'),
    )
  })

  it('reads CRLF pages, folds the blank lines a dropped heading leaves, and an empty page is empty', () => {
    expect(userPageDetails('Me', '# Me\r\n\r\n\r\nI live in Lisbon.\r\n')).toBe('I live in Lisbon.')
    expect(userPageDetails('Me', '# Me\n')).toBe('')
    expect(userPageDetails('Me', '#\nText')).toBe('Text')
  })
})
