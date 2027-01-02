/**
 * The writes the provider understands and will not do, as `MemoryProviderRefusedError`: OpenWaggle
 * (1.0.0-beta.59 and later) shows the reason to the user and to the agent, after the provider's
 * name. Every other error stays as it is, a failure OpenWaggle shows as a general message.
 *
 * A reason is one line of at most 300 characters, one or two plain sentences: what is wrong, then
 * what to do. It names a page only by its path inside the vault, and only where the user needs
 * the name to act; never the vault's own path, which is sent to the model with the reason.
 * A vault that is not set up or not usable refuses the write with fixed text; a folder that leads
 * out of the vault stays a failure.
 */
import { MemoryProviderRefusedError } from '@openwaggle/extension-sdk'
import { AGENT_PAGE_ID } from '../shared/agent-page.ts'
import {
  LinkedFolderError,
  NotRegularFileError,
  PageExistsError,
  PageTooLargeError,
  VaultUnavailableError,
} from './vault-files.ts'
import {
  OldPageKeptError,
  PageChangedError,
  PageNotPinnedError,
  ReadOnlyPageError,
  SharedIdError,
} from './vault-store.ts'

/** The most characters OpenWaggle shows of a reason. */
export const REASON_MAX_CHARACTERS = 300
/** The most characters of one page name a reason shows. */
const NAME_MAX_CHARACTERS = 80

/** The write refused, for the wording of a reason. */
export type RefusedWrite = 'save' | 'delete' | 'pin' | 'unpin'

/** A setLoad, save or delete naming a note the set no longer holds. */
export class NoteGoneError extends Error {
  constructor(id: string) {
    super(`The vault holds no note "${id}" in this set of notes.`)
    this.name = 'NoteGoneError'
  }
}

function characters(text: string) {
  return Array.from(text).length
}

/** A page's path inside the vault on one line, its end kept when it is long. */
export function pageName(pagePath: string) {
  const plain = pagePath.replaceAll(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
  const all = Array.from(plain)
  return all.length <= NAME_MAX_CHARACTERS
    ? plain
    : `…${all.slice(all.length - NAME_MAX_CHARACTERS + 1).join('')}`
}

/** `a`, `a and b`, or `a, b and 3 more`. */
function listed(paths: readonly string[]) {
  const names = paths.map(pageName)
  if (names.length <= 2) return names.join(' and ')
  return `${names.slice(0, 2).join(', ')} and ${String(names.length - 2)} more`
}

/** The reason naming the pages, or the one without them when that would be too long. */
function fitted(named: string, unnamed: string) {
  return characters(named) <= REASON_MAX_CHARACTERS ? named : unnamed
}

function readOnlyReason(error: ReadOnlyPageError, write: RefusedWrite) {
  const one = error.paths.length === 1
  const todo =
    write === 'delete'
      ? `Delete ${one ? 'it' : 'them'} in Obsidian if ${one ? 'it is' : 'they are'} no longer needed.`
      : 'Save a separate note instead.'
  const what = `written in Obsidian, and OpenWaggle never changes or removes such pages. ${todo}`
  return fitted(
    `${listed(error.paths)} ${one ? 'is a page' : 'are pages'} ${what}`,
    `${one ? 'That note is a page' : 'Those notes are pages'} ${what}`,
  )
}

function sharedReason(error: SharedIdError) {
  const what = `carry the same note ID, as a copy made in Obsidian or by a sync tool does, so OpenWaggle changed none of them. Delete one copy, or remove "${AGENT_PAGE_ID}" from it in Obsidian, then try again.`
  return fitted(`${listed(error.paths)} ${what}`, `Pages of the vault ${what}`)
}

function changedReason(error: PageChangedError) {
  const what = `changed in the vault while OpenWaggle was ${error.doing}, so it was left as it is. Try again.`
  return fitted(`${pageName(error.path)} ${what}`, `The note's page ${what}`)
}

function notPinnedReason(error: PageNotPinnedError) {
  const verb = error.pinned ? 'pinned' : 'unpinned'
  return fitted(
    `${pageName(error.path)} cannot be ${verb}. ${error.why}`,
    `The page cannot be ${verb}. ${error.why}`,
  )
}

/** The reason OpenWaggle shows for `error`, or undefined when it is not a refusal. */
export function refusalReason(error: unknown, write: RefusedWrite) {
  if (error instanceof ReadOnlyPageError) return readOnlyReason(error, write)
  if (error instanceof SharedIdError) return sharedReason(error)
  if (error instanceof PageChangedError) return changedReason(error)
  if (error instanceof PageNotPinnedError) return notPinnedReason(error)
  if (error instanceof OldPageKeptError) {
    // The save did change the vault, so the reason says what it wrote as well as what it kept.
    return fitted(
      `The note was saved as ${pageName(error.written)}, but ${pageName(error.kept)} changed in the vault meanwhile and was kept. If both still carry its "${AGENT_PAGE_ID}", delete the one not needed in Obsidian.`,
      `The note was saved, but its old page changed in the vault meanwhile and was kept. If both still carry its "${AGENT_PAGE_ID}", delete the one not needed in Obsidian.`,
    )
  }
  if (error instanceof PageTooLargeError) {
    const what =
      'is larger than 2 MB, so OpenWaggle does not rewrite it. Shorten it in Obsidian, then try again.'
    return fitted(`${pageName(error.path)} ${what}`, `The note's page ${what}`)
  }
  if (error instanceof NotRegularFileError) {
    const what =
      'is no longer a regular file (it became a link or a folder), so OpenWaggle left it as it is.'
    return fitted(`${pageName(error.path)} ${what}`, `The note's page ${what}`)
  }
  if (error instanceof LinkedFolderError) {
    const what =
      "is a symbolic link or lies under one, and pages written through a link would read as pages written in Obsidian. Choose a real folder of the vault for the agent's pages in Settings > Memory."
    return fitted(`${pageName(error.folder)} ${what}`, `The agent's folder ${what}`)
  }
  if (error instanceof PageExistsError) {
    return 'Another program kept taking the page name this note needs, so it was not saved. Try again in a moment.'
  }
  if (error instanceof VaultUnavailableError) {
    // Fixed text: the error's own message holds the vault's path, which the reason never does.
    return error.state === 'needs-setup'
      ? 'Choose your Obsidian vault folder in Settings > Memory.'
      : "The vault folder is missing, not readable or not an Obsidian vault (no .obsidian folder). Choose the vault's top folder in Settings > Memory."
  }
  if (error instanceof NoteGoneError) {
    return 'That note is no longer in the vault: its page was removed, renamed or left out since it was read. List or search the notes again.'
  }
  return undefined
}

/**
 * `write`'s result, with an error the provider refuses on purpose turned into
 * `MemoryProviderRefusedError` (the error is its cause). Other errors, the abort reason included,
 * are passed on as they are.
 */
export async function refusing<T>(write: RefusedWrite, work: Promise<T>) {
  try {
    return await work
  } catch (error) {
    const reason = refusalReason(error, write)
    if (reason === undefined) throw error
    throw new MemoryProviderRefusedError(reason, { cause: error })
  }
}
