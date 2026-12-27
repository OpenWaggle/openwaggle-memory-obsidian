# 0001: The vault's pages and how the agent lays out its own

Date: 2026-12-23

Status: accepted

This record carries over the vault decisions from OpenWaggle's ADR 0093 "The Vault provider keeps
Notes in the user's existing Obsidian vault" (decision 24 of OpenWaggle issue #622, amended
2026-12-18). ADR 0093 was written in OpenWaggle's draft PR #650, which was closed when the provider
moved into this extension, and it never merged: OpenWaggle's own ADR 0093 is a different decision.
The behaviour of decision 24 stands. This repository now keeps the part about pages.

## Decision

### The agent's pages read as the note

- **The note is the page's first line.** Its details follow after a blank line. A page opened in
  Obsidian reads as the note, and an edit to its first line edits the note.
- **The page is named after the note,** such as `OpenWaggle/Answers in Spanish.md`, because
  Obsidian shows the file name as the page's title. Characters a file name can't hold on macOS,
  Windows or Linux are removed, and so are `# ^ [ ]`, which break an Obsidian link. The name is cut
  at about 60 characters, at a space where one is near, and a short number follows it on a clash
  (`Prefers tea 2.md`). A correction replaces the page and renames it while it still has the name
  OpenWaggle gave it. A name the person chose stays, and so do its folder and the keys they added,
  also when the agent corrects it by saving a new note that replaces it.
- **The header is flat, with short keys:**

  | Key | Written |
  | --- | --- |
  | `memory-id` | Always. It marks the page as the agent's |
  | `memory-saved` | Always: when the note was last saved |
  | `memory-created` | Only when the note was made in another minute than it was saved |
  | `memory-source` | When the note was saved from a Session |
  | `memory-author: user` | Only for a note the person wrote in Settings |
  | `memory-confirmed` | Only once the person confirmed the note |
  | `memory-expires` | Only when the note stops applying at a set time |
  | `memory-imported-from` | Only for a note imported from another tool, naming its file |
  | `memory-environment` | Kept when a page has it (see below) |
  | `openwaggle: always` | When the note is pinned |

- **Ownership:** a page is the agent's when its header carries `memory-id` and it lies in the
  agent's folder (`OpenWaggle/` unless the person chose another). Renaming it, or moving it to
  another folder inside the agent's folder, keeps it the agent's. Moving it out makes it the
  person's page. When two pages carry one ID, as Obsidian's Make a copy or a sync tool's conflict
  copy leaves them, the page keeps it and its copy (`Tea 1.md`) reads as the person's page; across
  folders, the first by path keeps it. A
  correction, replacement, removal, move or pin of that ID is then refused before anything is
  written, naming both pages, until the person deletes one or removes `memory-id` from it. A
  retired page (`status`) counts.
- **The person's edit wins.** The agent walks the vault before every write, and reads each of its
  pages again right before it replaces, renames, removes or pins it. A page whose size or
  modification time changed since the walk, or that no longer holds the agent's note with that ID
  (gone, `memory-id` removed, a header that no longer parses, `openwaggle: never`), is left as it
  is and the write fails. A pin rewrites the page from the text just read, so a paragraph the
  person added stays. A replaced page that changes after the new page is written stays, and is not
  reported replaced.
- **The earlier layout still reads.** A page OpenWaggle wrote before 2026-12-18 carries Comb's
  header (`type`, `description`, `generated`, `verified` and `x-openwaggle-*` keys, with
  `x-openwaggle-id` as its ID) and still reads as the agent's. A correction or a pin rewrites it in
  the new layout: Comb's keys go, and every key the person or Obsidian added stays as written.

### The person's pages

- Every other page is the person's: a read-only note whose text is the page's title, its file
  name. Its details are the page's text after the front matter, with the `#` markers of headings
  removed and a first heading that repeats the title left out, so Settings and `search_notes`
  don't show a heading and its paragraph as one line of Markdown. A search result adds the
  passage that matched, as written. Its ID is its path in the vault, so it stays the same while the page stays where it
  is, and renaming or moving the page gives it a new one.
- The one change made to a person's page is its pin. Pin and Unpin set or clear `openwaggle:
  always` and change nothing else: other keys, comments, quoting, line endings (CRLF stays CRLF) and
  a leading byte order mark all stay. The page is rewritten in place, so it keeps its mode and
  creation time.
- `openwaggle: never` keeps a page out of Memory entirely, and fails closed: `never` in any letter
  case and with spaces around it, under the key in any letter case, or in a list. A header that
  doesn't parse as properties but names `openwaggle` and `never`, and a header with no closing
  fence that has a line naming both, leave the page out too. Any other page that only mentions
  them in its text is read. Pin and Unpin refuse a page that says `never` by the time they write.

## Why the keys are short and flat

The maintainer checked the first layout in the real Obsidian app (Obsidian 1.15) on 2026-12-18:

- Obsidian's Properties view shows about 12 characters of a key's label, so `x-openwaggle-source-session`
  and `x-openwaggle-created` showed as the same cut-off prefix. `memory-` plus one short word fits.
- Properties shows a nested value, such as Comb's `generated: { by, at }`, as raw JSON that can't be
  edited, so every key is flat text or a date.
- With the note only in `description`, a page opened as nothing but properties and an empty body.
  With the note as the first line, the page reads as the note.

## Times

Times are local `YYYY-MM-DDTHH:mm`. That is the one form Obsidian 1.15 infers as a date and time,
so it shows them as dates you can click and edit, not as text.

This is a deliberate trade-off:

- A page keeps its times to the minute. A note saved at 09:30:45 reads back as saved at 09:30, and
  a note can expire up to 59 seconds before the instant it was given.
- The times have no time zone. A vault synced between computers in different time zones reads every
  time shifted by the difference between them, `memory-expires` included.

## `memory-environment`

OpenWaggle's built-in store records the environment a note was saved in. The extension SDK's
write note (`MemoryProviderWriteNote`) carries no environment, so the extension does not write
`memory-environment` on new pages. A page that has the key, or the earlier layout's
`x-openwaggle-environment`, keeps its value as `memory-environment` when the page is rewritten.

## Considered and rejected

- **Comb's fields on the vault's pages**, OpenWaggle's built-in format. Obsidian cut the long labels,
  showed nested values as JSON, and showed the note's pages as empty (see above). Comb's own files
  keep Comb's layout.
- **Note IDs as file names**, as Comb uses. Obsidian shows the file name as the page's title.
- **Times with seconds and a time zone (ISO 8601).** Obsidian shows them as text, not dates.
