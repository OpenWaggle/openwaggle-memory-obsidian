/**
 * The details of a page the user wrote, as Settings > Memory and `search_notes` show them
 * (OpenWaggle #622, decision 24). The note's text is the page's title, its file name; the details
 * are the page's text after its front matter, with each heading's `#` markers removed so a heading
 * and the paragraph under it do not read as one line of Markdown (`# Alice person`). A first
 * heading that only repeats the title goes. Headings inside fenced code stay as written, and so do
 * the page's other lines. OpenWaggle keeps the start of long details and marks the note shortened.
 */

const HEADING = /^ {0,3}#{1,6}(?:[ \t]+|$)/u
/** An ATX heading's optional closing sequence: spaces, then `#`s, at the end of the line. */
const CLOSING_HASHES = /[ \t]+#+[ \t]*$/u
const FENCE = /^ {0,3}(`{3,}|~{3,})/u
const BLANK_RUN = /\n{3,}/gu

function headingText(line: string) {
  if (!HEADING.test(line)) return null
  const text = line.replace(HEADING, '')
  return /^#+[ \t]*$/u.test(text) ? '' : text.replace(CLOSING_HASHES, '').trim()
}

function sameTitle(left: string, right: string) {
  return left.trim().toLocaleLowerCase() === right.trim().toLocaleLowerCase()
}

/** `body`, the page's text after its front matter, as a user page's details under `title`. */
export function userPageDetails(title: string, body: string) {
  const lines: string[] = []
  let fence: string | null = null
  let seenText = false
  for (const line of body.replace(/\r\n?/gu, '\n').split('\n')) {
    const opener = FENCE.exec(line)?.[1]
    if (fence !== null) {
      if (opener !== undefined && opener[0] === fence[0] && opener.length >= fence.length) {
        fence = null
      }
      lines.push(line)
      continue
    }
    if (opener !== undefined) fence = opener
    const heading = fence === null ? headingText(line) : null
    if (heading !== null && !seenText && sameTitle(heading, title)) {
      seenText = true
      continue
    }
    if (line.trim() !== '') seenText = true
    lines.push(heading ?? line)
  }
  return lines.join('\n').replace(BLANK_RUN, '\n\n').trim()
}
