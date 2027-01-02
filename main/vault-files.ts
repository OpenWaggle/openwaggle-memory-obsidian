/**
 * The provider's file access to the user's vault (OpenWaggle #622, decision 24), through
 * `node:fs`, which a `trusted.main` module may use. The vault is the user's folder: it is never
 * created, and one that is missing, not a folder, unreadable or without Obsidian's own `.obsidian`
 * folder makes the provider unavailable, so a folder chosen by mistake is neither read nor written.
 * A walk reads every Markdown page except in hidden folders (Obsidian's `.obsidian/` and `.trash/`
 * among them) and folders the user left out, and follows no symbolic link, so nothing outside the
 * vault is read, and a page is read only when its folder really lies inside the vault. Writes and
 * removals touch only regular files reached through real folders inside the vault, and a write
 * goes into no folder that is, or lies under, a symbolic link. A write goes to a hidden temporary
 * file that is renamed into place, for a new page over an empty one created exclusively
 * (`placeNewPage`). A hard link is a regular file, read and written like any page.
 */
import { randomUUID } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { arePagesLeftOut, isFolderLeftOut, type VaultLayout } from '../shared/layout.ts'
import { isPageFile } from '../shared/page-names.ts'

/**
 * The file calls a test replaces to act between two steps of a write: `rename` puts a finished
 * page in place, and `lstat` is the look at a page right before it is read, rewritten or removed.
 */
export const vaultFileSystem = {
  rename,
  lstat: (file: string): Promise<Stats> => lstat(file),
}

/** What a rename answers on Windows while another program has the file open. */
const HELD_OPEN = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_ATTEMPTS = 6
const RENAME_WAIT_MS = 60

/** The folder Obsidian makes in a vault when it first opens it. */
const OBSIDIAN_FOLDER = '.obsidian'

/** A page larger than this is not read: far above any note, and a sign of an export or a dump. */
export const VAULT_PAGE_MAX_BYTES = 2 * 1_048_576
export const BYTE_ORDER_MARK = '\uFEFF'
/** Files examined at once on a walk. */
const STAT_CONCURRENCY = 32

/** Why the vault cannot be used: not chosen yet (`needs-setup`) or not there (`unavailable`). */
export class VaultUnavailableError extends Error {
  readonly state: 'needs-setup' | 'unavailable'
  constructor(state: 'needs-setup' | 'unavailable', message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'VaultUnavailableError'
    this.state = state
  }
}

/** What is at a page's path is not a regular file any more (a link or a folder). */
export class NotRegularFileError extends Error {
  readonly path: string
  constructor(pagePath: string) {
    super(`${pagePath} is not a regular file in the vault.`)
    this.name = 'NotRegularFileError'
    this.path = pagePath
  }
}

/** A page too large to rewrite, so a rewrite never replaces a page it could not read. */
export class PageTooLargeError extends Error {
  readonly path: string
  constructor(pagePath: string) {
    super(
      `${pagePath} is larger than ${String(VAULT_PAGE_MAX_BYTES / 1_048_576)} MB, so OpenWaggle does not rewrite it. Shorten it in Obsidian.`,
    )
    this.name = 'PageTooLargeError'
    this.path = pagePath
  }
}

/** A new page's name is taken by a page written since the folder was read. */
export class PageExistsError extends Error {
  constructor(pagePath: string) {
    super(`${pagePath} already exists.`)
    this.name = 'PageExistsError'
  }
}

/** One page a walk found, by its path inside the vault. */
export interface VaultFileStat {
  readonly path: string
  readonly modifiedAt: number
  readonly createdAt: number
  readonly size: number
}

function codeOf(error: unknown) {
  const code: unknown =
    typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined
  return typeof code === 'string' ? code : undefined
}

export function isNotFound(error: unknown) {
  const code = codeOf(error)
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

async function hasObsidianFolder(folder: string) {
  try {
    return (await stat(path.join(folder, OBSIDIAN_FOLDER))).isDirectory()
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

/**
 * The vault's real path; fails when it is not chosen, not a full path, missing, not a folder or not
 * a vault Obsidian has opened.
 */
export async function openVaultRoot(folder: string | null) {
  if (folder === null) {
    throw new VaultUnavailableError(
      'needs-setup',
      'Choose your Obsidian vault folder in Settings > Memory.',
    )
  }
  if (!path.isAbsolute(folder)) {
    throw new VaultUnavailableError(
      'needs-setup',
      `The vault folder ${JSON.stringify(folder)} is not a full path.`,
    )
  }
  try {
    const info = await stat(folder)
    if (!info.isDirectory()) {
      throw new VaultUnavailableError('unavailable', `The vault ${folder} is not a folder.`)
    }
    await readdir(folder)
    if (!(await hasObsidianFolder(folder))) {
      throw new VaultUnavailableError(
        'unavailable',
        `${folder} is not an Obsidian vault: it has no ${OBSIDIAN_FOLDER} folder. Choose the vault's top folder, or open this folder as a vault in Obsidian first.`,
      )
    }
    return await realpath(folder)
  } catch (error) {
    if (error instanceof VaultUnavailableError) throw error
    if (isNotFound(error)) {
      throw new VaultUnavailableError('unavailable', `The vault folder ${folder} does not exist.`, {
        cause: error,
      })
    }
    throw new VaultUnavailableError(
      'unavailable',
      `The vault ${folder} cannot be read: ${messageOf(error)}`,
      { cause: error },
    )
  }
}

export function absolutePath(root: string, relative: string) {
  return relative === '' ? root : path.join(root, ...relative.split('/'))
}

function joined(folder: string, name: string) {
  return folder === '' ? name : `${folder}/${name}`
}

/** The file's creation time where the system keeps one, else its last change. */
function createdMs(info: Stats) {
  return info.birthtimeMs > 0 ? info.birthtimeMs : info.ctimeMs
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<R>,
) {
  const results: R[] = Array.from({ length: items.length })
  let next = 0
  async function worker() {
    while (next < items.length) {
      const index = next
      next += 1
      const item = items[index]
      if (item !== undefined) results[index] = await run(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker))
  return results
}

async function statPage(root: string, pagePath: string) {
  const info = await lstat(absolutePath(root, pagePath))
  if (!info.isFile()) return null
  const found: VaultFileStat = {
    path: pagePath,
    modifiedAt: info.mtimeMs,
    createdAt: createdMs(info),
    size: info.size,
  }
  return found
}

/** Every page of the vault the layout lets in, by path inside it; links are not followed. */
export async function walkVault(root: string, layout: VaultLayout, signal?: AbortSignal) {
  const pages: string[] = []
  const folders = ['']
  while (folders.length > 0) {
    signal?.throwIfAborted()
    const folder = folders.pop() ?? ''
    let entries
    try {
      entries = await readdir(absolutePath(root, folder), { withFileTypes: true })
    } catch (error) {
      // A folder removed during the walk, or one the user cannot read, holds no pages.
      if (folder !== '' && (isNotFound(error) || codeOf(error) === 'EACCES')) continue
      throw error
    }
    const pagesLeftOut = arePagesLeftOut(layout, folder)
    for (const entry of entries) {
      const entryPath = joined(folder, entry.name)
      if (entry.isDirectory() && !isFolderLeftOut(layout, entryPath)) folders.push(entryPath)
      if (entry.isFile() && !pagesLeftOut && isPageFile(entry.name)) pages.push(entryPath)
    }
  }
  const stats = await mapWithConcurrency(pages, STAT_CONCURRENCY, (pagePath) =>
    statPage(root, pagePath).catch((error: unknown) => {
      if (isNotFound(error)) return null
      throw error
    }),
  )
  return stats.filter((found): found is VaultFileStat => found !== null)
}

/** The page's stamp now, or null when it is gone or not a regular file. */
export async function pageStat(root: string, pagePath: string) {
  try {
    return await statPage(root, pagePath)
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** A regular file at `pagePath`, not a link; null when nothing is there. */
async function regularFile(root: string, pagePath: string) {
  try {
    const info = await vaultFileSystem.lstat(absolutePath(root, pagePath))
    if (!info.isFile()) throw new NotRegularFileError(pagePath)
    return info
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/**
 * A page's text; null when it is gone or too large to be a page. A leading byte order mark is
 * left out, since a header is found only at the very start; `rewritePageInPlace` puts it back.
 */
export async function readPageFile(root: string, pagePath: string) {
  const info = await regularFile(root, pagePath)
  if (info === null || info.size > VAULT_PAGE_MAX_BYTES) return null
  const text = await readFile(await pageInside(root, pagePath), 'utf8')
  return text.startsWith(BYTE_ORDER_MARK) ? text.slice(BYTE_ORDER_MARK.length) : text
}

/**
 * A page's text to rewrite: null when it is gone, and an error when it is too large to read, so a
 * rewrite never replaces a page it could not read.
 */
export async function readPageToRewrite(root: string, pagePath: string) {
  const info = await regularFile(root, pagePath)
  if (info === null) return null
  if (info.size > VAULT_PAGE_MAX_BYTES) throw new PageTooLargeError(pagePath)
  return readPageFile(root, pagePath)
}

/** Whether `target` is `root` or below it, compared by path segment, so `..notes` is inside. */
function isInside(root: string, target: string) {
  const relative = path.relative(root, target)
  const leaves = relative === '..' || relative.startsWith(`..${path.sep}`)
  return !leaves && !path.isAbsolute(relative)
}

/** What is at `file`: a link, something else, or nothing. */
async function entryAt(file: string) {
  try {
    return (await lstat(file)).isSymbolicLink() ? 'link' : 'entry'
  } catch (error) {
    if (isNotFound(error)) return 'none'
    throw error
  }
}

function outside(root: string, folder: string) {
  return new Error(`${folder} leads outside the vault ${root}.`)
}

/** A write into a folder that is, or lies under, a symbolic link; nothing was written. */
export class LinkedFolderError extends Error {
  readonly folder: string
  constructor(folder: string) {
    super(
      `${folder} is a symbolic link or lies under one, so OpenWaggle does not write there: pages written through a link read as your pages. Choose a real folder of the vault for the agent's pages in Settings > Memory.`,
    )
    this.name = 'LinkedFolderError'
    this.folder = folder
  }
}

/**
 * The real folder `folder` names, refused when a symbolic link is on the way, even one leading
 * inside the vault, since the walk does not follow links and would not find the page there. Only
 * then is the rest made, one folder at a time, so a link never gets a folder made through it.
 */
async function realFolderInside(root: string, folder: string) {
  const segments = folder === '' ? [] : folder.split('/')
  let existing = 0
  while (existing < segments.length) {
    const entry = await entryAt(absolutePath(root, segments.slice(0, existing + 1).join('/')))
    if (entry === 'link') throw new LinkedFolderError(folder)
    if (entry === 'none') break
    existing += 1
  }
  let real = await realpath(absolutePath(root, segments.slice(0, existing).join('/')))
  if (!isInside(root, real)) throw outside(root, folder)
  for (const segment of segments.slice(existing)) {
    real = path.join(real, segment)
    await mkdir(real).catch((error: unknown) => {
      if (codeOf(error) !== 'EEXIST') throw error
    })
  }
  return real
}

/** The file names in a folder of the vault, none when it does not exist. */
export async function folderFileNames(root: string, folder: string) {
  try {
    return await readdir(absolutePath(root, folder))
  } catch (error) {
    if (isNotFound(error)) return []
    throw error
  }
}

function folderOf(pagePath: string) {
  const slash = pagePath.lastIndexOf('/')
  return slash === -1 ? '' : pagePath.slice(0, slash)
}

function nameOf(pagePath: string) {
  return pagePath.slice(pagePath.lastIndexOf('/') + 1)
}

/**
 * Puts a new page's finished `temporary` file at `target`. An exclusive create takes the name
 * first, so it fails with `PageExistsError` when another write (from another OpenWaggle process,
 * or the person) has it, and the finished file is renamed over that empty page at once. A page
 * found written to by then is theirs and stays; Node has no rename that refuses to replace, so
 * text written between that look and the rename, well under a millisecond, is overwritten. A hard
 * link would take the name in one step, but macOS never reports the removal of a page made that
 * way under its own name, so Obsidian and sync tools would keep showing a page that is gone.
 */
async function placeNewPage(temporary: string, target: string, pagePath: string) {
  const file = await open(target, 'wx').catch((error: unknown) => {
    if (codeOf(error) === 'EEXIST') throw new PageExistsError(pagePath)
    throw error
  })
  await file.close()
  try {
    await renameOverEmptyPage(temporary, target, pagePath)
  } catch (error) {
    if (await isEmptyFile(target)) await rm(target, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * On Windows a rename fails while a virus scanner, a sync tool or Obsidian has the new file open,
 * so it is tried again for about a second, each time only over a page that is still empty.
 */
async function renameOverEmptyPage(temporary: string, target: string, pagePath: string) {
  for (let attempt = 1; ; attempt += 1) {
    if (!(await isEmptyFile(target))) throw new PageExistsError(pagePath)
    try {
      await vaultFileSystem.rename(temporary, target)
      return
    } catch (error) {
      if (!HELD_OPEN.has(codeOf(error) ?? '') || attempt >= RENAME_ATTEMPTS) throw error
      await sleep(RENAME_WAIT_MS * attempt)
    }
  }
}

async function isEmptyFile(file: string) {
  const info = await lstat(file).catch(() => null)
  return info !== null && info.isFile() && info.size === 0
}

/**
 * Writes a page through a hidden temporary file beside it, then puts it in place: renamed over the
 * page when `replace`, or under a new name no other page has (`placeNewPage`).
 */
export async function writePageFile(
  root: string,
  pagePath: string,
  content: string,
  mode: 'create' | 'replace',
) {
  const folder = await realFolderInside(root, folderOf(pagePath))
  const name = nameOf(pagePath)
  if (mode === 'replace') await regularFile(root, pagePath)
  const target = path.join(folder, name)
  const temporary = path.join(folder, `.${name}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flush: true })
    // Never tried again: the page was read just before, and waiting could cover an edit since.
    if (mode === 'replace') await rename(temporary, target)
    else await placeNewPage(temporary, target, pagePath)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

/** The page's full path, refused when a link takes its folder out of the vault. */
async function pageInside(root: string, pagePath: string) {
  const real = await realpath(absolutePath(root, folderOf(pagePath)))
  if (!isInside(root, real)) throw outside(root, pagePath)
  return path.join(real, nameOf(pagePath))
}

/**
 * A page opened to be written in place (truncated), never through a link: `O_NOFOLLOW` fails the
 * open when a link took the page's place since it was looked at, where the platform has the flag.
 * Windows has none, so there only the look at the page right before (`regularFile`) keeps a link
 * out, and one made in the moment between that look and the open is written through. Null when
 * the page is gone; `NotRegularFileError` when a link, a folder, a pipe or anything but a regular
 * file is there now (`O_NONBLOCK` keeps the open of a pipe from waiting for a reader).
 */
async function openPageToWrite(file: string, pagePath: string) {
  const flags =
    constants.O_WRONLY |
    constants.O_TRUNC |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  const handle = await open(file, flags).catch((error: unknown) => {
    if (isNotFound(error)) return null
    // ELOOP for a link (EMLINK on FreeBSD, EFTYPE on NetBSD), EISDIR for a folder.
    if (['ELOOP', 'EMLINK', 'EFTYPE', 'EISDIR', 'ENXIO'].includes(codeOf(error) ?? '')) {
      throw new NotRegularFileError(pagePath)
    }
    throw error
  })
  if (handle === null) return null
  if (!(await handle.stat()).isFile()) {
    await handle.close()
    throw new NotRegularFileError(pagePath)
  }
  return handle
}

/** Writes `data` over the page in place, as `openPageToWrite` opens it; false when it is gone. */
async function writeInPlace(root: string, pagePath: string, data: string | Uint8Array) {
  if ((await regularFile(root, pagePath)) === null) return false
  const handle = await openPageToWrite(await pageInside(root, pagePath), pagePath)
  if (handle === null) return false
  try {
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
  return true
}

/** The page's bytes now, or null when it is gone. */
export async function readPageBytes(root: string, pagePath: string) {
  if ((await regularFile(root, pagePath)) === null) return null
  return new Uint8Array(await readFile(await pageInside(root, pagePath)))
}

/**
 * Rewrites a page in place: the same file, so its mode, owner and creation time stay. A leading
 * byte order mark the page had is kept. False when the page is gone.
 */
export async function rewritePageInPlace(
  root: string,
  pagePath: string,
  content: string,
  hadByteOrderMark: boolean,
) {
  const text =
    hadByteOrderMark && !content.startsWith(BYTE_ORDER_MARK)
      ? `${BYTE_ORDER_MARK}${content}`
      : content
  return writeInPlace(root, pagePath, text)
}

/**
 * Writes bytes back to a page in place, as `rewritePageInPlace` does, only over a regular file:
 * false when the page is gone, and an error when a link or a folder took its place.
 */
export async function putPageBytes(root: string, pagePath: string, bytes: Uint8Array) {
  return writeInPlace(root, pagePath, bytes)
}

/** Removes a page in the vault; false when it was already gone. */
export async function removePageFile(root: string, pagePath: string) {
  if ((await regularFile(root, pagePath)) === null) return false
  const file = await pageInside(root, pagePath)
  try {
    await rm(file)
    return true
  } catch (error) {
    if (isNotFound(error)) return false
    throw error
  }
}

export { folderOf, nameOf }
