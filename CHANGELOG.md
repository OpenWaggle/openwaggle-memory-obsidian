# Changelog

## 0.1.0

The first release. Obsidian Vault Memory lets OpenWaggle's Memory use the Obsidian vault you
already have. Turn on **Obsidian vault** in Settings > Memory and choose your vault's folder. A
folder without Obsidian's own `.obsidian` folder is refused.

### What it does

- **The agent can search your whole vault.** `search_notes` finds any Markdown page by its words
  and, once OpenWaggle's local model is ready, by its meaning, in any language. A result shows the
  page's title and the part of the page that matched.
- **Pinned pages are there at the start of every Session,** with their first 4,000 characters.
  OpenWaggle 1.0.0-beta.58 and earlier load only their titles. Click **Pin** on a page in Settings >
  Memory, or add `openwaggle: always` to its front matter. On a page you wrote, **Pin** adds that
  one line and **Unpin** removes it, changing nothing else on the page. On one of the agent's pages
  they also write its front matter in the current layout, keeping its line endings and the text
  below the front matter as they are. When a page's front matter is written in a form that can't be
  changed one line at a time, such as `{title: x}`, they say so and leave the page alone.
- **The agent writes only its own pages,** in an `OpenWaggle/` folder at the top of the vault. Each
  page is named after the note it holds and opens in Obsidian as that note, with its details below
  and short properties Obsidian shows as text and dates. You can edit, rename or move these pages
  inside the folder, and they stay the agent's. Your other pages are read-only to the agent.
- **An edit you make while the agent writes wins.** The agent reads its page again right before it
  changes it, and leaves alone a page you changed since. A correction replaces the page's text, and
  keeps the folder, the name and the properties you gave it. If you copy one of its pages in Obsidian (or a sync tool makes a
  conflict copy), it refuses to change that note and tells you which pages carry its ID.
- **Each project gets its own folder,** `OpenWaggle/Projects/<project>/`. A project's Sessions see
  your vault and that folder, and never another project's notes. This takes an OpenWaggle that
  asks extensions for a project's notes; the current one uses them for Personal notes only.
- **Notes open in Obsidian.** Each note links to its page in Obsidian. OpenWaggle asks you once
  before it opens Obsidian links.
- **A refused change says why.** When the agent can't change a page (one you wrote, one you
  changed a moment ago, a note two pages carry, or a vault folder that is missing or not set up),
  OpenWaggle 1.0.0-beta.59 and later show you and the agent a one-line reason and what to do
  about it.
- **Changes you make in Obsidian show up on their own,** within a few seconds. Obsidian doesn't
  need to be running, and no Obsidian plugin is needed.

### What it never reads

- `.obsidian/`, `.trash/` and other hidden folders.
- Folders you leave out in the settings, by their path in the vault or their full path. If a
  left-out folder holds the agent's folder, only the agent's folder inside it is read. A folder
  inside the agent's folder can be left out too, except its `Projects/` folder.
- Pages marked `openwaggle: never`, in any letter case or in a list. A page whose front matter
  doesn't parse as properties, or isn't closed, is left out when it names `openwaggle` and
  `never` there.
- Files that aren't `.md`, files over 2 MB, and anything reached through a symbolic link. A hard
  link is read and written like any page, so a page hard-linked to a file outside the vault is
  read, and a pin writes to that file.

The search index lives in OpenWaggle's data folder, never in your vault, and it is built on your
computer. The pages the agent loads or finds go to your model provider, like the rest of a
conversation. OpenWaggle removes secrets such as API keys from a note's text, details and the
passage that matched, but not from file and folder names.

### Known limits

- OpenWaggle 1.0.0-beta.58 and earlier show only a general "refused" message when the extension
  refuses a change; the reason is in OpenWaggle's log.
- If the app and its Session Host correct the same agent page within the same few milliseconds,
  the later correction wins. A pin is never undone by the other process.
- With Dataview's JavaScript queries or Templater turned on, code the agent writes in its pages
  could run in Obsidian. Leave the `OpenWaggle/` folder out of those plugins.
- Times on the agent's pages are kept to the minute, without a time zone.
- A pin, or a change to one of the agent's pages, can overwrite an edit to the same page saved
  within milliseconds of it, and a page emptied within 10 seconds of a failed pin can get its
  earlier text back.
- A change that keeps a page's size and modification time goes unseen, as from a sync tool that
  restores modification times or on a FAT drive, which keeps them to 2 seconds.
- On a very large vault, the first Session can start before the first index is built, without
  the pinned pages or search.
- A new page can appear empty for an instant, or stay empty after a crash at that moment.
- See the README for the full list.
