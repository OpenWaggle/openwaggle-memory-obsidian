# Obsidian Vault Memory for OpenWaggle

`@openwaggle/memory-obsidian` is an [OpenWaggle](https://openwaggle.ai) extension that gives
OpenWaggle's Memory your existing Obsidian vault. It adds a Memory provider, **Obsidian vault**,
which you turn on in **Settings > Memory**.

- Every Markdown page of the vault can be found with `search_notes`. A result is the page's title
  and the passage that matched.
- Pages marked `openwaggle: always` load at the start of every Session with their text. OpenWaggle
  1.0.0-beta.58 and earlier load only their titles (see [Known limits](#known-limits)). **Pin** and
  **Unpin** in Settings > Memory set or clear that mark.
- The agent writes, corrects and removes only its own pages, in an `OpenWaggle/` folder at the top
  of the vault. Your pages are read-only to it.
- OpenWaggle reads the files directly, so Obsidian doesn't need to be running, and no Obsidian
  plugin is needed.

It is built only on the public
[`@openwaggle/extension-sdk`](https://openwaggle.ai/docs/packages/extension-sdk/) (OpenWaggle ADR
0097): its Memory provider contract, Host-managed SQLite (`sdk.sqlite`) and the local embedding
model (`sdk.embeddings`).

## Install

The extension needs an OpenWaggle with extension Memory providers (extension SDK 0.4.0 or later);
OpenWaggle 1.0.0-beta.59 or later also shows why a change was refused.
Install it for all projects, as each way below does by default: Settings > Memory lists the
providers of global extensions only.

### From npm

In OpenWaggle, open the **Extensions** page from the sidebar, type
`npm:@openwaggle/memory-obsidian` into the install box and click **Install**. You can also find
**Obsidian Vault Memory** under **Browse**, or click **Install** beside **Obsidian vault** in
Settings > Memory.

From a terminal:

```bash
openwaggle extensions install npm:@openwaggle/memory-obsidian
```

Without a version, the **Installed** tab offers each new version as an update. Add `@0.1.0` to the
name to stay on one version.

### From a folder

To run your own copy, clone this repository, then:

```bash
bun install
bun run build      # writes dist/main.mjs and dist/settings.js
```

On the **Extensions** page, click **Folder…** and pick the folder, or run
`openwaggle extensions install /path/to/openwaggle-memory-obsidian`. A folder install runs from
the folder, so after an edit, build again and click **Refresh**.

## Set it up

1. Open **Settings > Memory** and turn on **Obsidian vault**. Its settings show below it.
2. Under **Vault folder**, click **Choose…** and pick your vault's folder, or enter its full path,
   such as `/Users/you/Documents/My Vault`. Pick the vault's top folder, the one that holds
   Obsidian's hidden `.obsidian` folder. Any other folder is refused, so a folder picked by mistake
   is neither read nor written.
3. Optionally, change the folder the agent writes in (`OpenWaggle` by default), and list the
   folders Memory leaves out, one per line, by their path in the vault (`Journal/2025`) or their
   full path. The agent's folder can't be hidden (a name starting with `.`) or a symbolic link, or
   lie under one: Memory never reads those, so the agent couldn't read its own notes back.
4. Click **Save**. To have the agent save new notes in the vault, choose **Obsidian vault** as
   where new notes go.

## Front matter keys

### On any page

| Key | Value | Effect |
| --- | --- | --- |
| `openwaggle` | `always` | The page loads at the start of every Session (see [Known limits](#known-limits) for how much of it). Pin and Unpin in Settings set and clear it, changing only this line on a page you wrote ([on the agent's pages](#on-the-agents-pages), a little more). |
| `openwaggle` | `never` | The page is never read, searched or loaded. |

`never` counts in any letter case and with spaces around it, under the key in any letter case
(`OpenWaggle: Never`), and in a list (`openwaggle: [never]`). When the front matter doesn't parse
as properties, or has no closing `---`, a page that names `openwaggle` and `never` there is left
out too, rather than read by mistake. Any other page that only mentions them in its text is read.

Any other value, or no `openwaggle` key, leaves the page to search.

On a page you wrote, Pin and Unpin change only the `openwaggle` line: other keys, comments,
quoting, line endings and a leading byte order mark stay as they are. When the front matter can't be changed one line at a time
(a flow mapping such as `{title: x}`, or `openwaggle: [always]`), or the page isn't UTF-8, they
refuse and say why, and the page stays as it was. Change it in Obsidian instead.

### On the agent's pages

The agent's pages read as the note in Obsidian. The note is the page's first line, and its details
follow after a blank line. The header is flat, with short keys, because Obsidian's Properties
view cuts long labels and can't edit nested values:

| Key | Meaning |
| --- | --- |
| `memory-id` | The note's ID. It marks the page as the agent's |
| `memory-saved` | When the note was last saved |
| `memory-created` | When it was made, only when that was in another minute |
| `memory-source` | The Session it was saved from |
| `memory-author: user` | Only for a note you wrote in Settings |
| `memory-confirmed` | When you confirmed it |
| `memory-expires` | When it stops applying |
| `memory-imported-from` | The other tool's file it was imported from |
| `memory-environment` | Kept as the page has it |
| `openwaggle: always` | Pinned |
| `status` | OKF's status: `deprecated`, or any value other than `stable` or `draft`, hides the note |

Times are local `YYYY-MM-DDTHH:mm`, the form Obsidian shows as a date and time. They are kept to
the minute and have no time zone (see [the decision record](docs/decisions/0001-page-layout.md)).

A page is the agent's while it carries `memory-id` **and** lies in the agent's folder. You can
rename it or move it to another folder inside the agent's folder and it stays the agent's. If you
move it out, it becomes your page, read-only to the agent. Keys you or Obsidian add are kept when
the agent rewrites the page.

An edit you make while the agent writes wins. (A correction replaces the page's whole text, so what
you added to it earlier goes with the old note.) Before every write the agent walks the vault, and
right before it replaces, renames, removes or pins one of its pages it reads the page again. If you
changed the page since (new text, `memory-id` removed, front matter that no longer parses,
`openwaggle: never`), or removed it, the agent leaves it as it is and the write is refused with
"`<page>` changed in the vault while OpenWaggle was …, so it was left as it is. Try again." A pin is
written from the page as it is then, so a paragraph you added stays. When the agent replaces one
note with another and you change the old page in the moment between, the old page stays.

When two pages in the agent's folder carry the same `memory-id`, as Obsidian's **Make a copy** and
a sync tool's conflict copies do, the page itself reads as the note and the copy as your page (`Tea.md`
comes before `Tea 1.md`; for copies in different folders, the first by path is the note).
Until one of them is gone, the agent refuses to correct, replace, remove, move or pin that note,
and says which pages carry it: delete one of them, or remove `memory-id` from it, in Obsidian. A
retired page (`status`) counts too.

Pages OpenWaggle wrote before 2026-12-18 carry Comb's fields (`type: Note`, `description`,
`generated`, `x-openwaggle-id`…). They still read as the agent's, and a correction or a pin
rewrites them in the layout above.

On one of the agent's pages, Pin and Unpin write the front matter in the layout above. They set or
remove `openwaggle: always`, write each fence as a plain `---`, remove the earlier layout's keys
(`type`, `description`, `generated`, `verified` and the `x-openwaggle-` ones) and drop a leading
byte order mark. Every other key, comment and quoting stays, and so do the page's line endings
(CRLF or LF) and everything below the front matter, byte for byte. A page in the earlier layout
also gets its text, which that layout kept in `description`, as its first line, with its details
below, trimmed.

The agent names its pages after the note (`OpenWaggle/Answers in Spanish.md`). Characters a file
name or an Obsidian link can't hold are removed, the name is cut at about 60 characters, and a
number follows it when another page has the name. A correction replaces the page, and renames it
when it still has the name the agent gave it. A page you renamed or moved inside the agent's folder
keeps its name and folder, and the keys you added. A note that merges several gets a new page.

### On your pages

Your page's ID is its path in the vault, so renaming or moving it gives it a new ID. In Settings >
Memory and in search results, its text is the page's title (the file name). Its details are the
page's text without the front matter and without the `#` markers of headings, so a heading and the
line under it don't run together as `# Alice person`. A first heading that only repeats the title
is left out, and code blocks stay as written. OpenWaggle shows the start of a long page. A search
result also shows the passage that matched, as written.

### Project notes

A project's notes live in `OpenWaggle/Projects/<project folder name>/`. A project's Sessions search
your vault and that folder. Chats leave out every project's folder, and so do other projects. Two
projects whose folders share a name get `app` and `app 2`. If you change the agent's folder, the
old `Projects/` folder stays with its projects and out of Chats.

Project notes depend on OpenWaggle asking the provider for a project's notes. The current
OpenWaggle doesn't yet: it uses extension providers for Personal notes only, so this part is tested
here but hasn't run end to end inside OpenWaggle.

## Privacy: what is read

**Read and searchable**: every `.md` file in the vault, including private pages, until you leave
their folder out or mark the page `openwaggle: never`.

**Never read**:

- `.obsidian/`, `.trash/` and every other hidden folder (a name starting with `.`)
- folders you leave out in the settings. If one of them holds the agent's folder, only the agent's
  folder inside it is read, never the left-out folder's other pages. You can leave out a folder
  inside the agent's folder too, with every page in it, the agent's included, but not the agent's
  folder itself, its `Projects/` folder or a folder in that
- pages marked `openwaggle: never`
- files that aren't `.md`, files over 2 MB, and anything reached through a symbolic link, so
  nothing outside the vault is read through a link. A hard link is a file like any other: a page
  hard-linked to a file outside the vault is read, and pinning it writes to that file

**Written**: only the agent's own pages, in its folder. On your pages the only change is the
`openwaggle: always` line, when you pin or unpin one. While that line is written, the page's earlier
text is kept in OpenWaggle's data folder, and it is put back if the write fails. A copy that a
crash left unsettled is kept when you choose another vault, and is settled when you choose that
vault again. A copy that was not put back because you changed the page since stays in that data
folder until you choose another vault.

**Kept outside the vault**: the search index, with the text of the pages it read and their
embeddings, is in OpenWaggle's data folder (`sdk.sqlite`), never in the vault. Choosing another
vault empties it. Meaning search uses OpenWaggle's local embedding model, so page text never leaves
your computer. OpenWaggle removes secrets (API keys, tokens) from a note's text, its details and
the passage that matched before the model sees them, but not from file and folder names, so keep
secrets out of the names of your pages and folders. The files themselves stay as they are.

**Obsidian plugins that run code**: the agent writes what a conversation gives it, so a page of
its could hold code that an Obsidian plugin runs. Dataview runs a `dataviewjs` block when Obsidian
shows the page, and Templater runs the `<% %>` commands in a new file when **Trigger Templater on
new file creation** is on. Keep the agent's folder (`OpenWaggle/`) out of those plugins: turn
Templater's trigger off or keep it away from that folder, and turn off Dataview's **Enable
JavaScript queries** unless you need them.

**Sent to your model**: like the rest of a conversation, the pinned pages and the pages a search
finds go to the model provider the Session uses.

Notes from this provider count as outside content (ADR 0088): after a Run reads one, OpenWaggle
asks you before the agent saves a note.

## How it works

- **Index:** at the start of an operation the provider walks the vault and reads again only the
  pages whose size or modification time changed. A watcher (`fs.watch`, recursive) tells OpenWaggle
  about changes made outside it (`sdk.memory.notifyChanged`), and lets a read skip the walk while
  nothing changed. The vault is walked at least once a minute anyway, and before every write, since
  watchers can miss changes on synced and network folders. Before search results or the pinned
  pages go to the model, the provider checks that each of those pages is still as the walk saw it;
  if one changed or is gone, it walks the vault and reads again. The watcher reports a changed
  page, and a folder (`Journal 2.0` too) or file that appears, moves or goes; saving an attachment
  doesn't make OpenWaggle read the notes again.
- **Word search:** SQLite FTS5 over passages of each page, ranked by BM25 with the title counting
  more. Pages that match every word come first.
- **Meaning search:** when OpenWaggle's local model is ready, passages are embedded in the
  background and joined with the word results by reciprocal rank fusion. Until then, and whenever
  the model is unavailable, search uses words only.
- **Links:** each note links to `obsidian://open?vault=<vault>&file=<page>`. The manifest declares
  `"openUrlSchemes": ["obsidian"]`, so OpenWaggle asks you once before it opens Obsidian links.
  OpenWaggle accepts only schemes on its reviewed allow list, which includes `obsidian`.
- **Database:** the index, the settings, each project's folder and the page backups live in one
  SQLite database in OpenWaggle's data folder, never in the vault. A newer version of the extension
  may update it; an older one then leaves it as it is and reports "This vault index was made by a
  newer version of Obsidian Vault Memory; update the extension." An index a newer version built (one
  that reads pages differently) is left as it is too, with "This vault index was built by a newer
  version of Obsidian Vault Memory; update the extension." A database a development build from
  before 0.1.0 made (one with a schema version but without the `application_id` 0.1.0 sets) is built
  again in one transaction. That keeps the settings, each project's folder (the first of two
  projects that shared a folder name), the `Projects/` folders used, and the page backups whose
  vault is known. It loses the search index, which the next operation builds again from the vault,
  and any backup whose vault it cannot tell.

## Known limits

- **A pinned page loads its first 4,000 characters.** That is the most OpenWaggle keeps of a note's
  details. The agent finds the rest with `search_notes`. The text counts toward the
  **Always-loaded limit** in Settings > Memory, and a page that doesn't fit is left out, so raise the
  limit if you pin long pages. OpenWaggle 1.0.0-beta.58 and earlier load only the page's title. The
  agent's own notes load as one line, without their details.
- **OpenWaggle 1.0.0-beta.58 and earlier don't show why a change was refused.** When the
  extension refuses a pin, a correction or a removal, it gives a one-line reason, naming a page by
  its path in the vault where you need it to act. OpenWaggle 1.0.0-beta.59 and later show that
  reason to you and to the agent; earlier versions show only a general "refused" message, with the
  reason in OpenWaggle's log. The usual causes are two pages with one `memory-id`, a page changed a
  moment ago, and front matter that can't be changed one line at a time.
- **Two OpenWaggle processes correcting the same agent page at once.** OpenWaggle may run the
  provider both in the app and in its Session Host. Writes are serialized within one process, two
  new pages never overwrite each other (a new page takes its name first, and only a free one), and a pin
  in one process is never undone by the other (a backup younger than 30 seconds is left alone, and
  a pin is refused while another write to the same page has not settled). Each write also reads
  the page again right before it changes it. But if both processes correct or remove the *same
  agent page* within those few milliseconds, the later write replaces the earlier one. The
  extension SDK has no lock that spans processes.
- **Meaning search has no similarity floor.** When the model is ready, the pages nearest the query
  in meaning join the word results even when they are only loosely related. A fixed floor isn't
  principled for this model: `multilingual-e5-small` is trained with a low temperature, so its
  cosine scores sit between about 0.7 and 1.0 for related and unrelated text alike, and only their
  order is meaningful (the model card's FAQ says so). A floor would need measuring on real vaults.
- **Times are kept to the minute, without a time zone,** so a vault synced across time zones reads
  them shifted.
- **A write can still overwrite an edit made in the same instant.** Before a pin, or before the
  agent replaces, renames or removes one of its pages, the page's size and modification time are
  checked again, and the write is refused if they changed, but an edit saved between that check and
  the write (a few milliseconds) is overwritten. Obsidian's File recovery snapshots, or a sync
  tool's history, are the way back. If you change a page in the instant the agent renames it onto a
  page it also replaces, the save fails with the replaced note already gone and both pages carrying
  one `memory-id`; delete one of them. The same holds when the page a note moves from changes in
  that instant, or can't be removed: the note is saved at its new page, the old page stays, and the
  reason names both. When the agent removes several notes and one page changes meanwhile, or can't
  be removed, the others are removed, only they are reported removed, and OpenWaggle's log names the
  page left. A replaced page that can't be removed stays the same way.
- **A change that keeps a page's size and modification time goes unseen.** The walk, and the check
  before a write, compare a page's size and modification time, not its text. A sync tool that
  restores the modification time it synced (as Syncthing and rsync `-t` do) with text of the same
  size, or an edit on a FAT or exFAT drive (which keep modification times to 2 seconds) that keeps
  the size within those 2 seconds, isn't noticed: search shows the earlier text until the page
  changes again, and the agent correcting or removing one of its pages can replace or remove the
  edit. A pin still writes to the page as it is then.
- **A very large vault can miss the first Session.** The first index reads every page of the
  vault. OpenWaggle starts building it when the extension starts, but on a very large vault a
  Session that starts before it is done gets neither the pinned pages nor search results, since
  OpenWaggle stops waiting for the provider. The index carries on being built, and later Sessions
  use it.
- **A page emptied within 10 seconds of a failed pin can get its old text back.** When a pin's
  write fails partway, the page's earlier text is put back the next time the vault is used, if the
  page is empty or holds the start of what the pin or the put-back was writing, and was last
  changed within 10 seconds of the pin. If you emptied the page, or cut it to such a start, in
  those seconds, your change is undone.
- **On Windows, a link made in the instant before a pin can be written through.** A pin, or
  putting a page's text back, writes the page in place. Elsewhere the file is opened so that it
  fails on a symbolic link, but Windows has no such option, so there only the check for a link
  right before the write guards it: a link that replaces the page in the few milliseconds between
  that check and the write is written through, to the file it leads to.
- **A new page can appear empty for an instant.** The agent takes the page's name with an empty file,
  so it never replaces a page you have, and puts the finished page in its place at once. Text
  another program, such as a template plugin, writes into the empty page in that instant can be
  overwritten. On Windows it takes up to about a second while a virus scanner or a sync tool has the
  new file open. If the page still can't be put in place, or OpenWaggle crashes at that moment, an
  empty page can stay behind; delete it.
- **The vault is never created.** A vault folder that is missing or unreadable, or that has no
  `.obsidian` folder, makes the provider unavailable until that is put right. A change the agent
  tries then is refused with a reason that says to choose the vault's top folder in Settings >
  Memory. Obsidian makes
  `.obsidian` when it first opens a folder as a vault. If you changed **Override config folder** in
  Obsidian and removed `.obsidian`, the vault is refused too.

## Building

```bash
bun install
bun run check        # format, lint, typecheck, build, tests, Node smoke test
```

The extension builds against [`@openwaggle/extension-sdk`](https://www.npmjs.com/package/@openwaggle/extension-sdk)
`^0.5.0` from npm. The bundles include it, so an installed copy needs no `node_modules`, and the
published package holds the two bundles OpenWaggle runs (`dist/main.mjs`, `dist/settings.js`), the
TypeScript they are built from (`main/`, `settings/` and `shared/`) so you can read the code you
installed, the manifest, this README, the license and the changelog. Tests and scripts
stay in the repository. Releasing is in [docs/releasing.md](docs/releasing.md).

| Script | What it does |
| --- | --- |
| `bun run build` | Bundles `main/activate.ts` into `dist/main.mjs` (Node) and `settings/vault-settings.ts` into `dist/settings.js` (the settings frame) |
| `bun run test` | Builds, then runs `bun test`. It includes the SDK's `runMemoryProviderContractTests` on a temporary vault |
| `bun run smoke` | Loads `dist/main.mjs` in Node, as OpenWaggle's main process does, and runs it over a temporary vault |
| `bun run check` | Everything CI runs |

### Hidden QA (OpenWaggle developers)

A hidden QA app (`bun run dev:debug`) runs a `trusted.main` module only from a folder listed in
`OPENWAGGLE_AUTOMATION_TRUSTED_MAIN` (ADR 0102):

```bash
OPENWAGGLE_AUTOMATION_FIRST_PARTY_EXTENSIONS=1 \
OPENWAGGLE_AUTOMATION_TRUSTED_MAIN=/path/to/openwaggle-memory-obsidian \
  bun run dev:debug
```

Then install it from the DevTools endpoint:

```js
await window.api.installExtension({
  source: '/path/to/openwaggle-memory-obsidian',
  scope: { kind: 'global' },
})
```

## Layout

| Folder | Holds |
| --- | --- |
| `main/` | The `trusted.main` module: the provider, the vault files, the index, search, the watcher |
| `settings/` | The settings section shown in Settings > Memory |
| `shared/` | Page format, names, layout rules, settings and the database schema, used by both |
| `tests/` | `bun test` suites and their support |
| `docs/decisions/` | Design decisions, starting with the page layout |
| `docs/releasing.md` | How a version is published to npm, and the one-time setup |
| `scripts/` | Build and the Node smoke test |

## License

MIT
