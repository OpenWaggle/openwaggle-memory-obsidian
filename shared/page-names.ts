/**
 * The file names of the agent's pages in the vault (OpenWaggle #622, decision 24): named after the
 * note, as Obsidian shows a page's file name as its title (`OpenWaggle/Answers in Spanish.md`). Characters
 * a file name cannot hold on macOS, Windows or Linux, and those that break an Obsidian link, are
 * removed; the name is cut at about 60 characters, and a short number follows it when another page
 * already has it.
 */

const PAGE_EXTENSION = '.md'
const STEM_MAX_LENGTH = 60
/** Where a long name may be cut at a space rather than mid-word. */
const STEM_MIN_CUT = 40
const FIRST_CLASH_NUMBER = 2
const UNTITLED_STEM = 'Note'
/** `\ / : * ? " < > |` for file names, and `# ^ [ ]`, which break Obsidian links and headings. */
const UNSAFE_CHARACTERS = /[\\/:*?"<>|#^[\]\p{Cc}\p{Cf}]/gu
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** `text` cut to at most `length` UTF-16 units, never between the two halves of a character. */
function sliceWhole(text: string, length: number) {
  const last = text.charCodeAt(length - 1)
  const splitsPair = last >= 0xd800 && last <= 0xdbff
  return text.slice(0, splitsPair ? length - 1 : length)
}

function cut(text: string) {
  if (text.length <= STEM_MAX_LENGTH) return text
  const head = text.slice(0, STEM_MAX_LENGTH + 1)
  const space = head.lastIndexOf(' ')
  return space >= STEM_MIN_CUT ? head.slice(0, space) : sliceWhole(text, STEM_MAX_LENGTH)
}

/** The name a page about `text` gets, before `.md`; empty when nothing usable is left. */
export function pageFileStem(text: string) {
  const cleaned = text.replace(UNSAFE_CHARACTERS, ' ').replace(/\s+/g, ' ').trim()
  return cut(cleaned)
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '')
}

/** `name` without its `.md`, as the page's title. */
export function pageTitle(fileName: string) {
  return fileName.toLowerCase().endsWith(PAGE_EXTENSION)
    ? fileName.slice(0, -PAGE_EXTENSION.length)
    : fileName
}

export function isPageFile(fileName: string) {
  return fileName.toLowerCase().endsWith(PAGE_EXTENSION) && !fileName.startsWith('.')
}

/**
 * The file name for a page about `text` in a folder: its stem, or the stem and the first free
 * number when `taken` (which compares without letter case) says another page holds it.
 */
export function uniquePageFileName(text: string, taken: (fileName: string) => boolean) {
  const stem = pageFileStem(text) || UNTITLED_STEM
  const free = (name: string) => !WINDOWS_RESERVED.test(pageTitle(name)) && !taken(name)
  const first = `${stem}${PAGE_EXTENSION}`
  if (free(first)) return first
  for (let number = FIRST_CLASH_NUMBER; ; number += 1) {
    const numbered = `${stem} ${String(number)}${PAGE_EXTENSION}`
    if (free(numbered)) return numbered
  }
}
