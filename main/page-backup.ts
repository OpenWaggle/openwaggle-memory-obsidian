/**
 * The one change the provider makes to a page the user wrote (OpenWaggle #622, decision 24): its
 * pin, written in place so the file keeps its mode and creation time. Writing in place truncates
 * the page first, so its bytes, and the bytes the pin means to write, wait in the extension's
 * database (OpenWaggle's data folder, never the vault) until the page is written, keyed by the
 * vault's root and the page's path.
 *
 * A backup a crash or a failed put-back left is put back before a later write only when the page
 * still looks like that write's leftovers: the page is the start of what the write meant to put
 * there (an interrupted write leaves that) or of the backup itself (an interrupted put-back), and
 * it was last modified around the time the backup was taken. A page modified before the backup, or well after it, or holding anything else, was
 * changed by someone else, and the backup is kept instead. A backup taken moments ago may belong
 * to a write still running in another OpenWaggle process (the app and its Session Host each run
 * the provider), so it is left alone until it is older than `IN_FLIGHT_MS`.
 */
import type { ExtensionSqliteDatabase } from '@openwaggle/extension-sdk'
import { lstat } from 'node:fs/promises'
import { PagePinError } from '../shared/page-file.ts'
import { LOAD_PROPERTY_NAMED } from '../shared/page-pin.ts'
import {
  absolutePath,
  BYTE_ORDER_MARK,
  isNotFound,
  pageStat,
  type VaultFileStat,
  putPageBytes,
  readPageBytes,
  rewritePageInPlace,
  VAULT_PAGE_MAX_BYTES,
} from './vault-files.ts'

/** A page modified this long after its backup was taken was modified by someone else. */
const FAILED_WRITE_WINDOW_MS = 10_000
/** How far a file system's coarse modification time (FAT keeps 2 s) may fall before the backup. */
const MODIFIED_TIME_SLACK_MS = 2_000
/** A backup younger than this may belong to a write still running, in this process or another. */
export const IN_FLIGHT_MS = 30_000
const UTF8_BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf] as const

interface BackupRow {
  readonly path: string
  readonly content: Uint8Array
  readonly intended: Uint8Array | null
  readonly written_at: number
}

/** What became of a backup a write left. */
export type SettledBackup = {
  /**
   * `restored`: put back over a failed write's leftovers. `matched`: the page already holds it.
   * `written`: the page holds what the write meant to write. `gone`: the page is gone. `kept`: the
   * page was changed by someone else, so the backup stays but stops nothing.
   */
  readonly outcome: 'restored' | 'matched' | 'written' | 'gone' | 'kept'
  readonly path: string
  /** Why the backup could not be settled, when it is kept for that reason. */
  readonly error?: string
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
}

/** Whether `bytes` is the start of `whole`, as a write cut short leaves a file. */
function isStartOf(bytes: Uint8Array, whole: Uint8Array) {
  return bytes.length <= whole.length && bytes.every((byte, index) => byte === whole[index])
}

function startsWithByteOrderMark(bytes: Uint8Array) {
  return UTF8_BYTE_ORDER_MARK.every((byte, index) => bytes[index] === byte)
}

async function modifiedMs(root: string, pagePath: string) {
  try {
    return (await lstat(absolutePath(root, pagePath))).mtimeMs
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/**
 * Whether the page now is what a failed write of this backup left, so the backup goes back: the
 * start of the bytes the write meant to write, or of the backup when putting it back failed too.
 */
async function leftByFailedWrite(root: string, row: BackupRow, page: Uint8Array) {
  const leftovers =
    row.intended === null ||
    isStartOf(page, new Uint8Array(row.intended)) ||
    isStartOf(page, new Uint8Array(row.content))
  if (!leftovers) return false
  const modified = await modifiedMs(root, row.path)
  return (
    modified !== null &&
    modified >= row.written_at - MODIFIED_TIME_SLACK_MS &&
    modified <= row.written_at + FAILED_WRITE_WINDOW_MS
  )
}

async function outcomeOf(root: string, row: BackupRow) {
  const original = new Uint8Array(row.content)
  const page = await readPageBytes(root, row.path)
  let outcome: SettledBackup['outcome']
  if (page === null) outcome = 'gone'
  else if (sameBytes(page, original)) outcome = 'matched'
  else if (row.intended !== null && sameBytes(page, new Uint8Array(row.intended))) {
    outcome = 'written'
  } else if (await leftByFailedWrite(root, row, page)) {
    outcome = (await putPageBytes(root, row.path, original)) ? 'restored' : 'gone'
  } else {
    outcome = 'kept'
  }
  return outcome
}

async function settleOne(db: ExtensionSqliteDatabase, root: string, row: BackupRow) {
  const outcome = await outcomeOf(root, row)
  if (outcome === 'kept') {
    // Someone changed the page since; the backup stays, but no longer stops writes.
    await db.run('UPDATE page_backup SET kept = 1 WHERE root = ? AND path = ?', [root, row.path])
  } else {
    await db.run('DELETE FROM page_backup WHERE root = ? AND path = ?', [root, row.path])
  }
  const settled: SettledBackup = { outcome, path: row.path }
  return settled
}

/**
 * Settles every backup a write left in the vault at `root`, except those younger than
 * `IN_FLIGHT_MS` at `now`; returns what became of each.
 */
export async function settlePageBackups(db: ExtensionSqliteDatabase, root: string, now: number) {
  const rows = await db.query<BackupRow>(
    `SELECT path, content, intended, written_at FROM page_backup
      WHERE root = ? AND kept = 0 AND written_at <= ?`,
    [root, now - IN_FLIGHT_MS],
  )
  const settled: SettledBackup[] = []
  for (const row of rows) {
    try {
      settled.push(await settleOne(db, root, row))
    } catch (error) {
      // The page became a link or a folder, its folder leads out of the vault, or it cannot be
      // read: the backup is kept and stops nothing, so one page never blocks every write.
      await db
        .run('UPDATE page_backup SET kept = 1 WHERE root = ? AND path = ?', [root, row.path])
        .catch(() => undefined)
      settled.push({
        outcome: 'kept',
        path: row.path,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return settled
}

function forget(input: {
  readonly db: ExtensionSqliteDatabase
  readonly root: string
  readonly path: string
}) {
  return input.db.run('DELETE FROM page_backup WHERE root = ? AND path = ?', [
    input.root,
    input.path,
  ])
}

/**
 * The page's text; `PagePinError` when its bytes are not UTF-8 (Latin-1, UTF-16), which a rewrite
 * as UTF-8 would corrupt.
 */
function utf8Text(bytes: Uint8Array) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new PagePinError(
      `Its text is not UTF-8, and writing the pin would change its other characters. Change ${LOAD_PROPERTY_NAMED} in Obsidian instead.`,
      { cause: error },
    )
  }
}

function sameStamp(left: VaultFileStat | null, right: VaultFileStat | null) {
  return (
    left !== null &&
    right !== null &&
    left.modifiedAt === right.modifiedAt &&
    left.size === right.size
  )
}

/**
 * Rewrites a page the user wrote in place with `edit` applied to its text (without a leading byte
 * order mark, which is kept). The page's bytes are backed up first and put back when the write
 * fails. False when the page is gone, before or during the write (no backup stays then);
 * unchanged when `edit` returns the same text.
 *
 * `PagePinError` when another write to the page has an unsettled backup (it may still be running,
 * in this process or another), or when the page changed while the pin was prepared, such as an
 * Obsidian autosave: the pin is not written over a change it did not read.
 */
export async function rewriteUserPage(input: {
  readonly db: ExtensionSqliteDatabase
  readonly root: string
  readonly path: string
  readonly edit: (content: string) => string
  readonly now: number
}) {
  const before = await pageStat(input.root, input.path)
  if (before !== null && before.size > VAULT_PAGE_MAX_BYTES) {
    throw new PagePinError(
      `It is larger than 2 MB, so OpenWaggle does not change it. Change ${LOAD_PROPERTY_NAMED} in Obsidian instead.`,
    )
  }
  const original = await readPageBytes(input.root, input.path)
  if (original === null || before === null) return false
  const decoded = utf8Text(original)
  const text = decoded.startsWith(BYTE_ORDER_MARK) ? decoded.slice(BYTE_ORDER_MARK.length) : decoded
  const edited = input.edit(text)
  if (edited === text) return true
  const hadByteOrderMark = startsWithByteOrderMark(original)
  const intended = new TextEncoder().encode(
    hadByteOrderMark && !edited.startsWith(BYTE_ORDER_MARK)
      ? `${BYTE_ORDER_MARK}${edited}`
      : edited,
  )
  // A kept backup (the page changed since) is replaced; an unsettled one is never overwritten.
  const backedUp = await input.db.run(
    `INSERT INTO page_backup (root, path, content, intended, written_at, kept)
      VALUES (?, ?, ?, ?, ?, 0)
      ON CONFLICT (root, path) DO UPDATE SET content = excluded.content,
        intended = excluded.intended, written_at = excluded.written_at, kept = 0
      WHERE page_backup.kept = 1`,
    [input.root, input.path, original, intended, input.now],
  )
  if (backedUp.changes === 0) {
    throw new PagePinError('Another write to this page is in progress. Try again in a moment.')
  }
  if (!sameStamp(before, await pageStat(input.root, input.path).catch(() => null))) {
    await forget(input)
    throw new PagePinError('It changed while OpenWaggle was writing the pin. Try again.')
  }
  let written: boolean
  try {
    written = await rewritePageInPlace(input.root, input.path, edited, hadByteOrderMark)
  } catch (error) {
    // A write that failed before touching the page (a read-only page) left it as it was.
    const intact =
      (await putPageBytes(input.root, input.path, original).catch(() => false)) ||
      (await readPageBytes(input.root, input.path).then(
        (bytes) => bytes !== null && sameBytes(bytes, original),
        () => false,
      ))
    if (!intact) {
      throw new Error(
        `${input.path} could not be rewritten or put back; its earlier text is kept and the next change to the vault puts it back.`,
        { cause: error },
      )
    }
    await forget(input).catch(() => undefined)
    throw error
  }
  await forget(input)
  // The page went between the look and the write: nothing was written, and no backup stays.
  return written
}
