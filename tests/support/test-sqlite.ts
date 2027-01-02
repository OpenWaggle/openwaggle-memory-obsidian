/**
 * `sdk.sqlite` for tests, over `bun:sqlite` (SQLite with FTS5), with the contract OpenWaggle's
 * Host gives an extension: `open` by name, `query`, `get`, `run`, an atomic `IMMEDIATE` `transaction`, and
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

/**
 * How the Host's `migrate` decides what to apply. Both read `user_version` first, without the
 * write lock, and skip every version it has reached.
 * - `reads-before-lock`: OpenWaggle up to beta.58, which then applies each version above it.
 * - `reads-in-lock`: beta.59 on (OpenWaggle #748), which reads the version again inside each
 *   migration's `IMMEDIATE` transaction and skips, without reporting it as applied, a version
 *   another process reached meanwhile.
 */
export type TestHostMigrate = 'reads-before-lock' | 'reads-in-lock'

interface HandleOptions {
  readonly host: TestHostMigrate
  readonly beforeMigrationWrite?: (() => Promise<void>) | undefined
}

function handleOf(name: string, db: Database, options: HandleOptions) {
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
    // IMMEDIATE, as the Host's: the write lock is taken before the first statement, reads included.
    transaction: async (statements) =>
      open()
        .transaction(() => statements.map((statement) => run(statement.sql, statement.params)))
        .immediate(),
    migrate: async (migrations) => {
      // As OpenWaggle's Host does (`options.host`): by `PRAGMA user_version`, each version in its
      // own transaction.
      const database = open()
      const versionNow = () =>
        Number(Reflect.get(database.query('PRAGMA user_version').get() as object, 'user_version'))
      let currentVersion = versionNow()
      // The Host reads the version before it takes the write lock, so another process may apply
      // the same version, or a later one, in between.
      await new Promise((resolve) => setTimeout(resolve, 0))
      await options.beforeMigrationWrite?.()
      const appliedVersions: number[] = []
      for (const migration of migrations.toSorted((left, right) => left.version - right.version)) {
        if (migration.version <= currentVersion) continue
        const outcome = database
          .transaction(() => {
            const locked = versionNow()
            if (options.host === 'reads-in-lock' && locked >= migration.version) {
              return { version: locked, applied: false }
            }
            const sql = typeof migration.sql === 'string' ? [migration.sql] : migration.sql
            for (const statement of sql) database.run(statement)
            database.run(`PRAGMA user_version = ${String(migration.version)}`)
            return { version: migration.version, applied: true }
          })
          .immediate()
        currentVersion = outcome.version
        if (outcome.applied) appliedVersions.push(migration.version)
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
 * OpenWaggle process. `host` picks how `migrate` reads the version (`reads-in-lock`, the current
 * Host, by default). `beforeMigrationWrite` runs in `migrate`'s gap between its first read of the
 * version and its writes, where another process may commit.
 */
export function createTestSqlite(
  options: {
    readonly folder?: string
    readonly host?: TestHostMigrate
    readonly beforeMigrationWrite?: () => Promise<void>
  } = {},
): ExtensionSqliteSdk & {
  readonly closeAll: () => void
  readonly fileOf: (name: string) => string
} {
  const files = new Map<string, Database>()
  const connections: Database[] = []
  const fileOf = (name: string) => `${options.folder ?? ''}/${name}.sqlite`
  const handleOptions: HandleOptions = {
    host: options.host ?? 'reads-in-lock',
    beforeMigrationWrite: options.beforeMigrationWrite,
  }
  return {
    open: async (name) => {
      if (options.folder !== undefined) {
        const connection = new Database(fileOf(name))
        connections.push(connection)
        return handleOf(name, connection, handleOptions)
      }
      let db = files.get(name)
      if (db === undefined) {
        db = new Database(':memory:')
        files.set(name, db)
      }
      return handleOf(name, db, handleOptions)
    },
    fileOf,
    closeAll: () => {
      for (const db of [...files.values(), ...connections.splice(0)]) db.close()
      files.clear()
    },
  }
}
