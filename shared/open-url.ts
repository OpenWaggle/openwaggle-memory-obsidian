/**
 * The link that opens a page in Obsidian: `obsidian://open?vault=<name>&file=<path>`, the vault
 * named by its folder's name and the page by its path inside the vault without `.md`.
 *
 * The manifest declares `"openUrlSchemes": ["obsidian"]` (decision 24, amended 2026-12-23), so
 * OpenWaggle opens the link in Obsidian once the user allows the scheme for this extension. A Host
 * without `openUrlSchemes` keeps only `https:` links and shows the note without one.
 */
const PAGE_EXTENSION = /\.md$/iu

/** The link, or undefined when a name holds a lone surrogate, which a URL cannot encode. */
export function obsidianOpenUrl(vaultName: string, pagePath: string) {
  const file = pagePath.replace(PAGE_EXTENSION, '')
  try {
    return `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(file)}`
  } catch {
    return undefined
  }
}

/**
 * The vault's name as Obsidian shows it: the last name of the path it was opened at, the path the
 * person chose, not where a link there leads.
 */
export function vaultNameOf(vaultRoot: string) {
  const parts = vaultRoot.split(/[\\/]/u).filter((part) => part !== '')
  return parts[parts.length - 1] ?? vaultRoot
}
