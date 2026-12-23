/**
 * `sdk.sqlite` for tests, over `bun:sqlite` (SQLite with FTS5), with the contract OpenWaggle's
 * Host gives an extension: `open` by name, `query`, `get`, `run`, an atomic `transaction`, and
 * numbered `migrate` steps applied once each.
 */
import { Database, type SQLQueryBindings } from 'bun:sqlite'
import type {
  ExtensionSqliteDatabase,
  ExtensionSqliteParams,
  ExtensionSqliteSdk,
  ExtensionSqliteValue,
} from '@openwaggle/extension-sdk'

function bound(value: ExtensionSqliteValue) {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value
}

function bindings(params: ExtensionSqliteParams | undefined): SQLQueryBindings[] {
  if (params === undefined) return []
  if (Array.isArray(params)) return params.map(bound)
  const named: Record<string, string | number | null | Uint8Array> = {}
  for (const [key, value] of Object.entries(params)) named[`$${key}`] = bound(value)
  return [named]
}

function handleOf(name: string, db: Database) {
  let closed = false
  const open = () => {
    if (closed) throw new Error(`Database ${name} is closed.`)
    return db
  }
  const run = (sql: string, params?: ExtensionSqliteParams) => {
    const result = open()
      .query(sql)
      .run(...bindings(params))
    return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) }
  }
  const handle: ExtensionSqliteDatabase = {
    name,
    query: async <Row>(sql: string, params?: ExtensionSqliteParams) =>
      open()
        .query(sql)
        .all(...bindings(params)) as Row[],
    get: async <Row>(sql: string, params?: ExtensionSqliteParams) =>
      (open()
        .query(sql)
        .get(...bindings(params)) ?? undefined) as Row | undefined,
    run: async (sql, params) => run(sql, params),
    transaction: async (statements) =>
      open().transaction(() =>
        statements.map((statement) => run(statement.sql, statement.params)),
      )(),
    migrate: async (migrations) => {
      const database = open()
      database.run('CREATE TABLE IF NOT EXISTS _migrations (version INTEGER PRIMARY KEY)')
      const applied = new Set(
        database
          .query('SELECT version FROM _migrations')
          .all()
          .map((row) => Number(Reflect.get(row as object, 'version'))),
      )
      const appliedVersions: number[] = []
      for (const migration of migrations.toSorted((left, right) => left.version - right.version)) {
        if (applied.has(migration.version)) continue
        database.transaction(() => {
          const sql = typeof migration.sql === 'string' ? [migration.sql] : migration.sql
          for (const statement of sql) database.run(statement)
          database.run('INSERT INTO _migrations (version) VALUES (?)', [migration.version])
        })()
        appliedVersions.push(migration.version)
      }
      const versions = [...applied, ...appliedVersions]
      return { currentVersion: Math.max(0, ...versions), appliedVersions }
    },
    close: async () => {
      closed = true
    },
  }
  return handle
}

/** One Host's databases: each name opens one file, shared by every handle opened on it. */
export function createTestSqlite(): ExtensionSqliteSdk & { readonly closeAll: () => void } {
  const files = new Map<string, Database>()
  return {
    open: async (name) => {
      let db = files.get(name)
      if (db === undefined) {
        db = new Database(':memory:')
        files.set(name, db)
      }
      return handleOf(name, db)
    },
    closeAll: () => {
      for (const db of files.values()) db.close()
      files.clear()
    },
  }
}
