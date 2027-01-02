/**
 * Loads the bundled `dist/main.mjs` in Node, as OpenWaggle's main process does (Electron runs
 * Node, not Bun), and runs the provider over a temporary vault: activate, search a page, save a
 * note, pin a page, stop. `sdk.sqlite` is a small adapter over `node:sqlite`.
 *
 * Run with `node scripts/smoke-node.mjs` after `bun run build`.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const root = path.resolve(import.meta.dirname, '..')

function handle(name, db) {
  const run = (sql, params = []) => {
    const result = db.prepare(sql).run(...params)
    return { changes: Number(result.changes), lastInsertRowid: Number(result.lastInsertRowid) }
  }
  return {
    name,
    query: async (sql, params = []) => db.prepare(sql).all(...params),
    get: async (sql, params = []) => db.prepare(sql).get(...params),
    run: async (sql, params) => run(sql, params),
    transaction: async (statements) => {
      db.exec('BEGIN')
      try {
        const results = statements.map((statement) => run(statement.sql, statement.params))
        db.exec('COMMIT')
        return results
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    migrate: async (migrations) => {
      // By `PRAGMA user_version`, as OpenWaggle up to beta.58 does (one process, so no gap).
      let currentVersion = Number(db.prepare('PRAGMA user_version').get().user_version)
      const appliedVersions = []
      for (const migration of migrations.toSorted((left, right) => left.version - right.version)) {
        if (migration.version <= currentVersion) continue
        const sql = typeof migration.sql === 'string' ? [migration.sql] : migration.sql
        db.exec('BEGIN')
        for (const statement of sql) db.exec(statement)
        db.exec(`PRAGMA user_version = ${String(migration.version)}`)
        db.exec('COMMIT')
        currentVersion = migration.version
        appliedVersions.push(migration.version)
      }
      return { currentVersion, appliedVersions }
    },
    close: async () => undefined,
  }
}

function sqliteSdk() {
  const files = new Map()
  return {
    open: async (name) => {
      if (!files.has(name)) files.set(name, new DatabaseSync(':memory:'))
      return handle(name, files.get(name))
    },
  }
}

async function waitFor(done, attempts = 100) {
  if (done() || attempts === 0) return
  await new Promise((resolve) => setTimeout(resolve, 50))
  await waitFor(done, attempts - 1)
}

const folder = await mkdtemp(path.join(tmpdir(), 'ow-vault-smoke-'))
const vault = path.join(folder, 'Smoke Vault')
await mkdir(path.join(vault, '.obsidian'), { recursive: true })
await writeFile(path.join(vault, '.obsidian', 'app.md'), 'never read')
await writeFile(path.join(vault, 'Travel.md'), '# Trips\nWindow seat on day flights.\n')

try {
  const sqlite = sqliteSdk()
  const registered = []
  let notified = 0
  const { activate } = await import(path.join(root, 'dist', 'main.mjs'))
  const db = await sqlite.open('vault')
  const cleanup = await activate({
    extension: {
      id: 'openwaggle-memory-obsidian',
      name: 'smoke',
      version: '0.1.0',
      packagePath: root,
      scope: { kind: 'global' },
      contentHash: 'smoke',
    },
    sdk: {
      sqlite,
      memory: {
        registerProvider: (provider) => {
          registered.push(provider)
          return () => undefined
        },
        notifyChanged: () => {
          notified += 1
        },
      },
    },
  })
  const [provider] = registered
  assert.equal(provider.id, 'obsidian')
  await db.run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [
    'vault',
    JSON.stringify({ vaultPath: vault, agentFolder: 'OpenWaggle', excludedFolders: [] }),
  ])
  const signal = new AbortController().signal
  const personal = { kind: 'personal' }

  assert.deepEqual(await provider.getStatus(), { state: 'ready' })
  const [found] = (await provider.search({ scope: personal, query: 'window', signal })).results
  assert.equal(found.note.id, 'Travel.md')
  assert.equal(found.note.readOnly, true)
  assert.equal(found.note.openUrl, 'obsidian://open?vault=Smoke%20Vault&file=Travel')

  const saved = await provider.save({
    scope: personal,
    note: {
      id: 'n_smoke',
      text: 'Prefers tea',
      load: 'on-demand',
      createdAt: 1,
      updatedAt: 1,
      generatedBy: 'agent',
    },
    signal,
  })
  assert.equal(saved.note.id, 'n_smoke')
  assert.deepEqual(await readdir(path.join(vault, 'OpenWaggle')), ['Prefers tea.md'])

  await provider.setLoad({ scope: personal, id: 'Travel.md', load: 'always', signal })
  assert.match(
    await readFile(path.join(vault, 'Travel.md'), 'utf8'),
    /^---\nopenwaggle: always\n---\n/,
  )

  await writeFile(path.join(vault, 'Outside edit.md'), 'Written in Obsidian.')
  await waitFor(() => notified > 0)
  assert.ok(notified > 0, 'the watcher told OpenWaggle about a page written outside it')

  await cleanup()
  console.log('Node smoke test of dist/main.mjs passed.')
} finally {
  await rm(folder, { recursive: true, force: true })
}
