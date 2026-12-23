/**
 * The one change the provider makes to a page the user wrote (OpenWaggle #622, decision 24): its
 * pin, written in place so the file keeps its mode and creation time. Writing in place truncates
 * the page first, so its path and bytes wait in the extension's database (OpenWaggle's data
 * folder, never the vault) until the page is written. A backup a crash or a failed put-back left
 * is put back before the next write, unless the person changed the page since.
 */
import type { ExtensionSqliteDatabase } from '@openwaggle/extension-sdk'
import { lstat } from 'node:fs/promises'
import {
  absolutePath,
  BYTE_ORDER_MARK,
  isNotFound,
  putPageBytes,
  readPageBytes,
  rewritePageInPlace,
} from './vault-files.ts'

/**
 * A page modified up to this long after its backup was written was modified by the write that
 * failed; one modified later was changed by the person, so the backup is not put back over it.
 */
const FAILED_WRITE_WINDOW_MS = 60_000
const UTF8_BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf] as const

interface BackupRow {
  readonly path: string
  readonly content: Uint8Array
  readonly written_at: number
}

/** What became of a backup a write left. */
export type SettledBackup = {
  readonly outcome: 'restored' | 'matched' | 'gone' | 'kept'
  readonly path: string
}

function sameBytes(left: Uint8Array, right: Uint8Array) {
  return left.length === right.length && left.every((byte, index) => byte === right[index])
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

async function settleOne(db: ExtensionSqliteDatabase, root: string, row: BackupRow) {
  const original = new Uint8Array(row.content)
  const now = await readPageBytes(root, row.path)
  let outcome: SettledBackup['outcome']
  if (now === null) outcome = 'gone'
  else if (sameBytes(now, original)) outcome = 'matched'
  else if (((await modifiedMs(root, row.path)) ?? 0) > row.written_at + FAILED_WRITE_WINDOW_MS) {
    outcome = 'kept'
  } else {
    await putPageBytes(root, row.path, original)
    outcome = 'restored'
  }
  if (outcome === 'kept') {
    // The person changed the page since; the backup stays, but no longer stops writes.
    await db.run('UPDATE page_backup SET kept = 1 WHERE path = ?', [row.path])
  } else {
    await db.run('DELETE FROM page_backup WHERE path = ?', [row.path])
  }
  const settled: SettledBackup = { outcome, path: row.path }
  return settled
}

/** Settles every backup a write left; returns what became of each. */
export async function settlePageBackups(db: ExtensionSqliteDatabase, root: string) {
  const rows = await db.query<BackupRow>(
    'SELECT path, content, written_at FROM page_backup WHERE kept = 0',
  )
  const settled: SettledBackup[] = []
  for (const row of rows) settled.push(await settleOne(db, root, row))
  return settled
}

/**
 * Rewrites a page the user wrote in place with `edit` applied to its text (without a leading byte
 * order mark, which is kept). The page's bytes are backed up first and put back when the write
 * fails. False when the page is gone; unchanged when `edit` returns the same text.
 */
export async function rewriteUserPage(input: {
  readonly db: ExtensionSqliteDatabase
  readonly root: string
  readonly path: string
  readonly edit: (content: string) => string
  readonly now: number
}) {
  const original = await readPageBytes(input.root, input.path)
  if (original === null) return false
  const decoded = new TextDecoder().decode(original)
  const text = decoded.startsWith(BYTE_ORDER_MARK) ? decoded.slice(BYTE_ORDER_MARK.length) : decoded
  const edited = input.edit(text)
  if (edited === text) return true
  await input.db.run(
    `INSERT INTO page_backup (path, content, written_at, kept) VALUES (?, ?, ?, 0)
      ON CONFLICT (path) DO UPDATE SET content = excluded.content,
        written_at = excluded.written_at, kept = 0`,
    [input.path, original, input.now],
  )
  try {
    await rewritePageInPlace(input.root, input.path, edited, startsWithByteOrderMark(original))
  } catch (error) {
    // A write that failed before touching the page (a read-only page) left it as it was.
    const intact =
      (await putPageBytes(input.root, input.path, original).then(
        () => true,
        () => false,
      )) ||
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
    await input.db
      .run('DELETE FROM page_backup WHERE path = ?', [input.path])
      .catch(() => undefined)
    throw error
  }
  await input.db.run('DELETE FROM page_backup WHERE path = ?', [input.path])
  return true
}
