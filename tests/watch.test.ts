/**
 * The watcher, through a fake `fs.watch`, so the timing is the test's. Node's real recursive
 * watcher is checked by `scripts/smoke-node.mjs`, which loads the bundled module in Node.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { WALK_AT_LEAST_EVERY_MS, type WatchVault } from '../main/vault-watch.ts'
import { NOW, type TestVault, testVault, writeNote } from './support/test-vault.ts'

const DEBOUNCED_MS = 600
const vaults: TestVault[] = []

function fakeWatch() {
  const events: { onEvent?: (path: string | null) => void; onError?: (error: unknown) => void } = {}
  let closed = 0
  const watch: WatchVault = (_root, onEvent, onError) => {
    events.onEvent = onEvent
    events.onError = onError
    return { close: () => (closed += 1) }
  }
  return {
    watch,
    emit: (path: string | null) => events.onEvent?.(path),
    fail: () => events.onError?.(new Error('watch failed')),
    closed: () => closed,
  }
}

function wait(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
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
    await vault.write('Other vault/Travel.md', 'Window seat.')

    await vault.settings({ vaultPath: vault.file('Other vault') })

    expect((await vault.list()).map((note) => note.id)).toEqual(['Travel.md'])
    expect(watcher.closed()).toBe(1)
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
