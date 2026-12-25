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

function handleOf(name: string, db: Database, beforeMigrationWrite?: () => Promise<void>) {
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
      // As OpenWaggle's Host does: by `PRAGMA user_version`, each version in its own transaction.
      const database = open()
      const versionNow = () =>
        Number(Reflect.get(database.query('PRAGMA user_version').get() as object, 'user_version'))
      let currentVersion = versionNow()
      // The Host reads the version before it takes the write lock, so another process may apply
      // the same version, or a later one, in between.
      await new Promise((resolve) => setTimeout(resolve, 0))
      await beforeMigrationWrite?.()
      const appliedVersions: number[] = []
      for (const migration of migrations.toSorted((left, right) => left.version - right.version)) {
        if (migration.version <= currentVersion) continue
        database.transaction(() => {
          const sql = typeof migration.sql === 'string' ? [migration.sql] : migration.sql
          for (const statement of sql) database.run(statement)
          database.run(`PRAGMA user_version = ${String(migration.version)}`)
        })()
        currentVersion = migration.version
        appliedVersions.push(migration.version)
      }
      return { currentVersion, appliedVersions }
    },
    close: async () => {
      closed = true
    },
  }
  return handle
}

/**
 * One Host's databases: each name opens one in-memory database, shared by every handle opened on
 * it. With `folder`, each name is a file there and each `open` its own connection, as in another
 * OpenWaggle process. `beforeMigrationWrite` runs in `migrate`'s gap between reading the version
 * and writing, where another process may commit.
 */
export function createTestSqlite(
  options: {
    readonly folder?: string
    readonly beforeMigrationWrite?: () => Promise<void>
  } = {},
): ExtensionSqliteSdk & {
  readonly closeAll: () => void
  readonly fileOf: (name: string) => string
} {
  const files = new Map<string, Database>()
  const connections: Database[] = []
  const fileOf = (name: string) => `${options.folder ?? ''}/${name}.sqlite`
  return {
    open: async (name) => {
      if (options.folder !== undefined) {
        const connection = new Database(fileOf(name))
        connections.push(connection)
        return handleOf(name, connection, options.beforeMigrationWrite)
      }
      let db = files.get(name)
      if (db === undefined) {
        db = new Database(':memory:')
        files.set(name, db)
      }
      return handleOf(name, db, options.beforeMigrationWrite)
    },
    fileOf,
    closeAll: () => {
      for (const db of [...files.values(), ...connections.splice(0)]) db.close()
      files.clear()
    },
  }
}
