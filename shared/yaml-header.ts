/**
 * The YAML header (front matter) at the top of a Markdown page: found, split off and parsed.
 */
import { parseDocument } from 'yaml'

const FENCE = '---'

/** The YAML between the fences, ending in a newline, and the body after them; CRLF read as LF. */
export function splitFrontmatter(content: string) {
  const text = content.replace(/\r\n/g, '\n')
  if (!text.startsWith(`${FENCE}\n`)) return null
  const end = text.indexOf(`\n${FENCE}`, FENCE.length)
  if (end === -1) return null
  const afterFence = end + 1 + FENCE.length
  if (afterFence < text.length && text[afterFence] !== '\n') return null
  return {
    yaml: text.slice(FENCE.length + 1, end + 1),
    body: text.slice(afterFence + 1).trim(),
  }
}

/**
 * The header as a value, or the codes of why it does not parse (never its messages, which quote
 * the header's lines). Duplicate keys do not parse (OKF §4); aliases are not expanded.
 */
export function frontmatterValue(yamlText: string) {
  const document = parseDocument(yamlText)
  if (document.errors.length > 0) {
    return { ok: false, codes: document.errors.map((error) => error.code) } as const
  }
  try {
    const value: unknown = document.toJS({ maxAliasCount: 0 })
    return { ok: true, value } as const
  } catch {
    // An alias, which a page header has no use for.
    return { ok: false, codes: ['ALIAS_COUNT'] } as const
  }
}
