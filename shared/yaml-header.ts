/**
 * The YAML header (front matter) at the top of a Markdown page: found, split off and parsed.
 */
import { parseDocument } from 'yaml'

/**
 * Fences may end in spaces or tabs, as an editor can leave them. The closing fence starts a line
 * only after `\n` (so after `\r\n` too): not after a lone `\r` or U+2028/U+2029, which the `m`
 * flag would count as line starts, closing the header inside a line. Without `m`, `$` is the end
 * of the page.
 */
const HEADER_PATTERN =
  /^(?<open>---[ \t]*\r?\n)(?<yaml>[\s\S]*?)(?<=\n)(?<close>---[ \t]*(?:\r?\n|$))/

/** The header's opening line, YAML, closing line and everything after it, as written. */
export function splitHeader(content: string) {
  const match = HEADER_PATTERN.exec(content)
  if (match?.index !== 0) return null
  return {
    open: match.groups?.open ?? '',
    yaml: match.groups?.yaml ?? '',
    close: match.groups?.close ?? '',
    rest: content.slice(match[0].length),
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
