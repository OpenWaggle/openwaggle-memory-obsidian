/**
 * Watches the vault for changes made outside OpenWaggle (in Obsidian, by a sync tool, by hand) and
 * tells OpenWaggle, which reads the provider's notes again (`sdk.memory.notifyChanged`). It also
 * tells the provider whether the vault may have changed since its last walk, so a read skips the
 * walk when nothing did (a write always walks). A watcher can miss changes on a synced or network
 * folder, so the provider still walks the vault at least every `WALK_AT_LEAST_EVERY_MS`, and on
 * every operation when the watcher cannot run; the pages a read returns to the model are checked
 * again too (`vault-provider.ts`).
 *
 * Changes the provider made itself, in hidden folders, in left-out folders and to files that are
 * not pages are not reported. A name without `.md` counts when it is a folder or is gone, so a
 * folder such as `Journal 2.0` moved or removed is reported, and an attachment saved is not. A
 * change to a page the provider just wrote counts as its own only while the page still has the
 * size and modification time that write left, so a person's edit seconds later is still
 * reported. A watcher that fails is opened again by the next operation;
 * one stopped is never opened again and reports nothing more.
 */
import { watch as nodeWatch } from 'node:fs'
import { lstat } from 'node:fs/promises'
import path from 'node:path'
import {
  foldPath,
  isFolderOnPathLeftOut,
  isHiddenName,
  isPageLeftOut,
  type VaultLayout,
} from '../shared/layout.ts'

/** How long a burst of changes is gathered before OpenWaggle is told once. */
const DEBOUNCE_MS = 400
/** How long a change to a page the provider wrote is taken as its own write. */
const OWN_WRITE_MS = 3_000
/** The longest the provider trusts the watcher alone. */
export const WALK_AT_LEAST_EVERY_MS = 60_000

/** Watches `root` and every folder below it; `onEvent` gets the path inside it, if known. */
export type WatchVault = (
  root: string,
  onEvent: (relativePath: string | null) => void,
  onError: (error: unknown) => void,
) => { readonly close: () => void }

export const nodeWatchVault: WatchVault = (root, onEvent, onError) => {
  const watcher = nodeWatch(root, { recursive: true, persistent: false }, (_event, fileName) => {
    onEvent(fileName === null ? null : String(fileName))
  })
  watcher.on('error', onError)
  return { close: () => watcher.close() }
}

export interface VaultWatcher {
  /** Watches `root` with `layout`'s left-out folders, unless it already does. */
  readonly ensure: (root: string, layout: VaultLayout) => void
  /** Whether the vault may have changed since `walked` was last called. */
  readonly needsWalk: (now: number) => boolean
  /** A walk starts: a change from now on needs another one. */
  readonly walking: () => void
  /** The walk that started at `now` finished, or failed (`ok: false`, so the next one walks). */
  readonly walked: (now: number, ok?: boolean) => void
  /**
   * Takes changes to these pages, for a few seconds, as the provider's own writes, while each still
   * has the stamp the write left (null: the write removed it).
   */
  readonly ownWrites: (writes: readonly OwnWrite[], now: number) => void
  readonly stop: () => void
}

/** A page the provider wrote or removed, and its size and modification time after that. */
export interface OwnWrite {
  readonly path: string
  readonly stamp: { readonly modifiedAt: number; readonly size: number } | null
}

interface OwnEntry {
  readonly until: number
  /** The page's stamp after the write; absent for a folder the write may have made. */
  readonly stamp?: OwnWrite['stamp']
}

function nameOf(pagePath: string) {
  return pagePath.slice(pagePath.lastIndexOf('/') + 1)
}

function isPageFile(name: string) {
  const dot = name.lastIndexOf('.')
  return dot > 0 && name.slice(dot).toLowerCase() === '.md'
}

/** Whether the page still has the stamp the provider's own write left. */
async function stillOwn(root: string, pagePath: string, stamp: OwnWrite['stamp']) {
  try {
    const info = await lstat(path.join(root, ...pagePath.split('/')))
    return stamp !== null && info.mtimeMs === stamp.modifiedAt && info.size === stamp.size
  } catch {
    return stamp === null
  }
}

export function createVaultWatcher(input: {
  readonly watch: WatchVault | null
  readonly onChanged: () => void
  readonly now: () => number
  readonly onError?: (error: unknown) => void
}) {
  let current: { root: string; close: () => void } | null = null
  let layout: VaultLayout | null = null
  let healthy = false
  let dirty = true
  let lastWalk = Number.NEGATIVE_INFINITY
  let timer: ReturnType<typeof setTimeout> | undefined
  const own = new Map<string, OwnEntry>()
  let stopped = false

  function pagePathOf(relativePath: string | null) {
    if (relativePath === null) return null
    const pagePath = relativePath.replaceAll('\\', '/')
    if (pagePath.split('/').some(isHiddenName)) return undefined
    // A name without `.md` may be a folder: the agent's own, under a left-out folder, is watched.
    const leftOut = isPageFile(nameOf(pagePath)) ? isPageLeftOut : isFolderOnPathLeftOut
    if (layout !== null && leftOut(layout, pagePath)) return undefined
    return pagePath
  }

  /** Whether a path that is not a page is a folder or is gone; an attachment saved is neither. */
  async function folderOrGone(pagePath: string) {
    if (current === null) return false
    try {
      return (await lstat(path.join(current.root, ...pagePath.split('/')))).isDirectory()
    } catch {
      return true
    }
  }

  async function counts(pagePath: string) {
    if (!isPageFile(nameOf(pagePath)) && !(await folderOrGone(pagePath))) return false
    return !(await isOwn(pagePath))
  }

  /** Whether a change at `pagePath` is one the provider made itself. */
  async function isOwn(pagePath: string) {
    const entry = own.get(foldPath(pagePath))
    if (entry === undefined || entry.until < input.now()) return false
    if (entry.stamp === undefined || current === null) return true
    return stillOwn(current.root, pagePath, entry.stamp)
  }

  function onEvent(relativePath: string | null) {
    const pagePath = pagePathOf(relativePath)
    if (pagePath === undefined) return
    if (pagePath === null) {
      changed()
      return
    }
    void counts(pagePath)
      .catch(() => true)
      .then((counted) => {
        if (counted) changed()
        return counted
      })
  }

  function changed() {
    if (stopped) return
    dirty = true
    clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      input.onChanged()
    }, DEBOUNCE_MS)
  }

  function close() {
    clearTimeout(timer)
    timer = undefined
    current?.close()
    current = null
    healthy = false
  }

  const watcher: VaultWatcher = {
    ensure: (root, nextLayout) => {
      layout = nextLayout
      if (stopped || current?.root === root || input.watch === null) return
      close()
      dirty = true
      try {
        const handle = input.watch(root, onEvent, (error) => {
          // Closed, so the next operation opens it again; until then every operation walks.
          close()
          dirty = true
          input.onError?.(error)
        })
        current = { root, close: handle.close }
        healthy = true
      } catch (error) {
        input.onError?.(error)
      }
    },
    needsWalk: (now) => !healthy || dirty || now - lastWalk >= WALK_AT_LEAST_EVERY_MS,
    walking: () => {
      dirty = false
    },
    walked: (now, ok = true) => {
      if (!ok) {
        dirty = true
        return
      }
      lastWalk = now
    },
    ownWrites: (writes, now) => {
      for (const [pagePath, entry] of own) if (entry.until < now) own.delete(pagePath)
      for (const write of writes) {
        // The folders a write may have made on the way to the page, then the page.
        const parts = foldPath(write.path).split('/')
        parts.slice(0, -1).forEach((_part, index) => {
          own.set(parts.slice(0, index + 1).join('/'), { until: now + OWN_WRITE_MS })
        })
        own.set(parts.join('/'), { until: now + OWN_WRITE_MS, stamp: write.stamp })
      }
    },
    stop: () => {
      stopped = true
      close()
    },
  }
  return watcher
}
