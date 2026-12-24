# Changelog

## 0.1.0

The first release. Obsidian Vault Memory lets OpenWaggle's Memory use the Obsidian vault you
already have. Turn on **Obsidian vault** in Settings > Memory and choose your vault's folder.

### What it does

- **The agent can search your whole vault.** `search_notes` finds any Markdown page by its words
  and, once OpenWaggle's local model is ready, by its meaning, in any language. A result shows the
  page's title and the part of the page that matched.
- **Pinned pages load at the start of every Session.** Click **Pin** on a page in Settings >
  Memory, or add `openwaggle: always` to its front matter. **Pin** adds that one line and
  **Unpin** removes it, changing nothing else on the page. When a page's front matter is written
  in a form that can't be changed one line at a time, such as `{title: x}`, they say so and leave
  the page alone.
- **The agent writes only its own pages,** in an `OpenWaggle/` folder at the top of the vault. Each
  page is named after the note it holds and opens in Obsidian as that note, with its details below
  and short properties Obsidian shows as text and dates. You can edit, rename or move these pages
  inside the folder, and they stay the agent's. Your other pages are read-only to the agent.
- **Each project gets its own folder,** `OpenWaggle/Projects/<project>/`. A project's Sessions see
  your vault and that folder, and never another project's notes.
- **Notes open in Obsidian.** Each note links to its page in Obsidian. OpenWaggle asks you once
  before it opens Obsidian links.
- **Changes you make in Obsidian show up on their own,** within a few seconds. Obsidian doesn't
  need to be running, and no Obsidian plugin is needed.

### What it never reads

- `.obsidian/`, `.trash/` and other hidden folders.
- Folders you leave out in the settings, and pages marked `openwaggle: never`.
- Files that aren't `.md`, files over 2 MB, and anything outside the vault, even through a link.

The search index lives in OpenWaggle's data folder, never in your vault, and your pages never
leave your computer.

### Known limits

- If two OpenWaggle processes change the same page at the same moment, the last change wins.
- Times on the agent's pages are kept to the minute, without a time zone.
- See the README for the full list.
