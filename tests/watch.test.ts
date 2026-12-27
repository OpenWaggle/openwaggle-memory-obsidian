/**
 * The watcher, mostly through a fake `fs.watch`, so the timing is the test's; one test runs the
 * real one. Node's recursive watcher is also checked by `scripts/smoke-node.mjs`, which loads the
 * bundled module in Node.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { vaultLayout } from '../shared/layout.ts'
import { DEFAULT_SETTINGS } from '../shared/settings.ts'
import {
  createVaultWatcher,
  nodeWatchVault,
  WALK_AT_LEAST_EVERY_MS,
  type WatchVault,
} from '../main/vault-watch.ts'
import { NOW, type TestVault, testVault, writeNote } from './support/test-vault.ts'

const DEBOUNCED_MS = 600
const vaults: TestVault[] = []

function fakeWatch() {
  const events: { onEvent?: (path: string | null) => void; onError?: (error: unknown) => void } = {}
  let closed = 0
  let opened = 0
  const watch: WatchVault = (_root, onEvent, onError) => {
    opened += 1
    events.onEvent = onEvent
    events.onError = onError
    return { close: () => (closed += 1) }
  }
  return {
    watch,
    opened: () => opened,
    emit: (path: string | null) => events.onEvent?.(path),
    fail: () => events.onError?.(new Error('watch failed')),
    closed: () => closed,
  }
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Waits until `done()` holds, checking every 100 ms, for at most `ms`. */
async function waitFor(done: () => boolean, ms: number) {
  const until = Date.now() + ms
  while (!done() && Date.now() < until) await wait(100)
}

async function watchedVault(now = () => NOW) {
  const watcher = fakeWatch()
  let notified = 0
  const vault = await testVault({ watch: watcher.watch, notifyChanged: () => (notified += 1), now })
  vaults.push(vault)
  return { vault, watcher, notified: () => notified }
}

afterEach(async () => {
  await Promise.all(vaults.splice(0).map((vault) => vault.cleanup()))
})

describe('watching the vault (decision 24)', () => {
  it('tells OpenWaggle once about a burst of changes made outside it', async () => {
    const { vault, watcher, notified } = await watchedVault()
    await vault.list()

    watcher.emit('Travel.md')
    watcher.emit('Health/Doctor.md')
    watcher.emit('Health')
    await wait(DEBOUNCED_MS)

    expect(notified()).toBe(1)
  })

  it('ignores its own writes, hidden folders, left-out folders and files that are not pages', async () => {
    const { vault, watcher, notified } = await watchedVault()
    await vault.settings({ excludedFolders: ['Private'] })
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))
    await vault.write('Pictures/cat.png', 'An attachment saved.')

    watcher.emit('OpenWaggle/Prefers tea.md')
    watcher.emit('OpenWaggle')
    watcher.emit('.obsidian/workspace.json')
    watcher.emit('.trash/Old.md')
    watcher.emit('OpenWaggle/.Prefers tea.md.1234.tmp')
    watcher.emit('Private/Diary.md')
    watcher.emit('Pictures/cat.png')
    await wait(DEBOUNCED_MS)

    expect(notified()).toBe(0)
  })

  it("reports the agent's folder under a left-out folder, and nothing else of that folder", async () => {
    const { vault, watcher, notified } = await watchedVault()
    await vault.settings({ agentFolder: 'AI/OpenWaggle', excludedFolders: ['AI'] })
    await vault.list()

    watcher.emit('AI/Secret diary.md')
    watcher.emit('AI/Journal')
    watcher.emit('AI/Journal/Day.md')
    await wait(DEBOUNCED_MS)
    expect(notified()).toBe(0)

    // The agent's folder moved away, or back.
    watcher.emit('AI/OpenWaggle')
    await waitFor(() => notified() > 0, 2000)
    expect(notified()).toBe(1)
  })

  it('skips the walk while the watcher sees nothing change, and walks again when it does', async () => {
    const { vault, watcher } = await watchedVault()
    expect(await vault.list()).toEqual([])

    await vault.write('Travel.md', 'Window seat.')
    expect(await vault.list()).toEqual([])

    watcher.emit('Travel.md')
    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
  })

  it('walks at every operation once the watcher fails', async () => {
    const { vault, watcher } = await watchedVault()
    await vault.list()
    watcher.fail()

    await vault.write('Travel.md', 'Window seat.')

    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
  })

  it('walks again after a while even when the watcher saw nothing', async () => {
    let now = NOW
    const { vault } = await watchedVault(() => now)
    await vault.list()
    await vault.write('Travel.md', 'Window seat.')

    now += WALK_AT_LEAST_EVERY_MS

    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
  })

  it('watches the new vault when the user chooses another one', async () => {
    const { vault, watcher } = await watchedVault()
    await vault.list()
    await vault.write('Other vault/.obsidian/app.json', '{}')
    await vault.write('Other vault/Travel.md', 'Window seat.')

    await vault.settings({ vaultPath: vault.file('Other vault') })

    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
    expect(watcher.closed()).toBe(1)
  })
})

describe('what the watcher catches (review round 1)', () => {
  it('keeps a change seen during a walk for the next walk', () => {
    const watcher = fakeWatch()
    const watching = createVaultWatcher({
      watch: watcher.watch,
      onChanged: () => {},
      now: () => NOW,
    })
    watching.ensure('/vault', vaultLayout(DEFAULT_SETTINGS))
    watching.walking()

    watcher.emit(null)
    watching.walked(NOW)

    expect(watching.needsWalk(NOW)).toBe(true)
    watching.walking()
    watching.walked(NOW)
    expect(watching.needsWalk(NOW)).toBe(false)
    watching.stop()
  })

  it("reports a person's edit seconds after the provider wrote the page", async () => {
    const { vault, watcher, notified } = await watchedVault()
    await vault.save(writeNote({ id: 'n_1', text: 'Prefers tea' }))

    await writeFile(vault.file('OpenWaggle/Prefers tea.md'), 'Edited in Obsidian at once, longer.')
    watcher.emit('OpenWaggle/Prefers tea.md')
    await wait(DEBOUNCED_MS)

    expect(notified()).toBe(1)
  })

  it('opens the watcher again after it failed', async () => {
    const { vault, watcher } = await watchedVault()
    await vault.list()
    watcher.fail()

    await vault.list()

    expect(watcher.opened()).toBe(2)
    expect(watcher.closed()).toBe(1)
  })

  it('tells OpenWaggle about a page written outside it, through the real fs.watch', async () => {
    let notified = 0
    const vault = await testVault({ watch: nodeWatchVault, notifyChanged: () => (notified += 1) })
    vaults.push(vault)
    await vault.list()

    // macOS may miss a change made right after a watch starts, so the page is written again each
    // second until the watcher reports one.
    for (let second = 0; second < 10; second += 1) {
      await vault.write('Travel.md', `Window seat. ${String(second)}`)
      await waitFor(() => notified > 0, 1000)
      if (notified > 0) break
    }

    expect(notified).toBeGreaterThan(0)
    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
  }, 15_000)
})

describe('what the watcher catches (review round 2)', () => {
  it('reports a folder with a dot in its name, or a name that is gone, but not an attachment saved', async () => {
    const { vault, watcher, notified } = await watchedVault()
    await vault.write('Journal 2.0/Day.md', 'A day.')
    await vault.write('Pictures/cat.png', 'An attachment saved.')
    await vault.list()

    watcher.emit('Pictures/cat.png')
    await wait(DEBOUNCED_MS)
    expect(notified()).toBe(0)

    watcher.emit('Journal 2.0')
    await waitFor(() => notified() > 0, 2000)
    expect(notified()).toBe(1)

    await vault.remove('Archive 1.5')
    watcher.emit('Archive 1.5')
    await waitFor(() => notified() > 1, 2000)
    expect(notified()).toBe(2)
  })

  it('never opens again or reports a change once stopped', async () => {
    const watcher = fakeWatch()
    let notified = 0
    const watching = createVaultWatcher({
      watch: watcher.watch,
      onChanged: () => (notified += 1),
      now: () => NOW,
    })
    watching.ensure('/vault', vaultLayout(DEFAULT_SETTINGS))
    watcher.emit('Travel.md')
    watching.stop()
    watcher.emit('Health.md')
    watching.ensure('/vault', vaultLayout(DEFAULT_SETTINGS))
    watching.ensure('/other vault', vaultLayout(DEFAULT_SETTINGS))
    await wait(DEBOUNCED_MS)

    expect(watcher.opened()).toBe(1)
    expect(notified).toBe(0)
  })
})

describe('an operation OpenWaggle gives up on', () => {
  it('answers at once, finishes the walk under way and writes nothing', async () => {
    const vault = await testVault()
    vaults.push(vault)
    await vault.write('Travel.md', 'Window seat.')
    const controller = new AbortController()

    const saving = vault.provider.save({
      scope: { kind: 'personal' },
      note: writeNote({ id: 'n_1', text: 'Prefers tea' }),
      signal: controller.signal,
    })
    controller.abort(new Error('timed out'))

    await expect(saving).rejects.toThrow('timed out')
    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
    expect(await vault.pages()).toEqual(['Travel.md'])
  })
})
