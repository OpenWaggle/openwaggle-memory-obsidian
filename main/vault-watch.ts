/**
 * Watches the vault for changes made outside OpenWaggle (in Obsidian, by a sync tool, by hand) and
 * tells OpenWaggle, which reads the provider's notes again (`sdk.memory.notifyChanged`). It also
 * tells the provider whether the vault may have changed since its last walk, so an operation skips
 * the walk when nothing did. A watcher can miss changes on a synced or network folder, so the
 * provider still walks the vault at least every `WALK_AT_LEAST_EVERY_MS`, and on every operation
 * when the watcher cannot run.
 *
 * Changes the provider made itself, in hidden folders, in left-out folders and to files that are
 * not pages are not reported.
 */
import { watch as nodeWatch } from 'node:fs'
import { isHiddenName, isPageLeftOut, type VaultLayout } from '../shared/layout.ts'

/** How long a burst of changes is gathered before OpenWaggle is told once. */
const DEBOUNCE_MS = 400
/** How long a change to a page the provider wrote is taken as its own write. */
const OWN_WRITE_MS = 3_000
/** The longest the provider trusts the watcher alone. */
export const WALK_AT_LEAST_EVERY_MS = 60_000

/** Starts watching `root` and every folder below it; `onEvent` gets the path inside it, if known. */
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
  readonly walked: (now: number) => void
  /** Takes changes to these pages, for a few seconds, as the provider's own writes. */
  readonly ownWrites: (paths: readonly string[], now: number) => void
  readonly stop: () => void
}

function isPageOrFolder(name: string) {
  const dot = name.lastIndexOf('.')
  return dot <= 0 || name.slice(dot).toLowerCase() === '.md'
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
  const own = new Map<string, number>()

  function relevant(relativePath: string | null) {
    if (relativePath === null) return true
    const pagePath = relativePath.replaceAll('\\', '/')
    const name = pagePath.slice(pagePath.lastIndexOf('/') + 1)
    if (pagePath.split('/').some(isHiddenName) || !isPageOrFolder(name)) return false
    if (layout !== null && isPageLeftOut(layout, pagePath)) return false
    const until = own.get(pagePath.toLowerCase())
    return until === undefined || until < input.now()
  }

  function onEvent(relativePath: string | null) {
    if (!relevant(relativePath)) return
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
      if (current?.root === root || input.watch === null) return
      close()
      dirty = true
      try {
        const handle = input.watch(root, onEvent, (error) => {
          healthy = false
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
    walked: (now) => {
      dirty = false
      lastWalk = now
    },
    ownWrites: (paths, now) => {
      for (const [pagePath, until] of own) if (until < now) own.delete(pagePath)
      for (const pagePath of paths) {
        // The page, and the folders a write may have made on the way to it.
        const parts = pagePath.toLowerCase().split('/')
        parts.forEach((_part, index) => {
          own.set(parts.slice(0, index + 1).join('/'), now + OWN_WRITE_MS)
        })
      }
    },
    stop: close,
  }
  return watcher
}
