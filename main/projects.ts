/**
 * The folder each project's notes live in (OpenWaggle #622, decision 24):
 * `<agent folder>/Projects/<project name>/`, named after the project's folder, with a short number
 * when another project already has that name. A project gets its folder the first time an
 * operation names it, and keeps it, so two projects whose folders share a name stay apart.
 *
 * Each `Projects/` folder that held project folders is recorded (`project_roots`): when the person
 * moves the agent's folder, the project notes in the old one stay out of Personal notes and with
 * their projects.
 */
import type { ExtensionSqliteDatabase } from '@openwaggle/extension-sdk'
import { foldPath } from '../shared/layout.ts'
import { pageFileStem } from '../shared/page-names.ts'

const UNNAMED_PROJECT = 'Project'
const FIRST_CLASH_NUMBER = 2
/** Names tried before giving up, when other processes keep claiming them first. */
const CLAIM_ATTEMPTS = 20

interface ProjectRow {
  readonly project_path: string
  readonly folder: string
}

/** The project's own folder's name, as a file name can hold it. */
export function projectFolderName(projectPath: string) {
  const parts = projectPath.split(/[\\/]/u).filter((part) => part !== '')
  return pageFileStem(parts[parts.length - 1] ?? '') || UNNAMED_PROJECT
}

/** Every project given a folder so far: project path to the folder's name under `Projects/`. */
export async function projectFolders(db: ExtensionSqliteDatabase) {
  const rows = await db.query<ProjectRow>('SELECT project_path, folder FROM projects')
  return new Map(rows.map((row) => [row.project_path, row.folder]))
}

/** The first name for `projectPath`'s folder that no project in `known` has. */
function freeFolderName(known: ReadonlyMap<string, string>, projectPath: string) {
  const taken = new Set([...known.values()].map(foldPath))
  const stem = projectFolderName(projectPath)
  let name = stem
  for (let number = FIRST_CLASH_NUMBER; taken.has(foldPath(name)); number += 1) {
    name = `${stem} ${String(number)}`
  }
  return name
}

/**
 * Gives `projectPath` a folder unless it has one; returns every project's folder. The database
 * keeps one project per folder name (`folder_key`), so when another OpenWaggle process claims the
 * same name first, this one reads the folders again and takes the next free name.
 */
export async function ensureProjectFolder(db: ExtensionSqliteDatabase, projectPath: string) {
  for (let attempt = 1; attempt <= CLAIM_ATTEMPTS; attempt += 1) {
    const known = await projectFolders(db)
    if (known.has(projectPath)) return known
    const name = freeFolderName(known, projectPath)
    await db.run(
      'INSERT OR IGNORE INTO projects (project_path, folder, folder_key) VALUES (?, ?, ?)',
      [projectPath, name, foldPath(name)],
    )
  }
  const known = await projectFolders(db)
  if (known.has(projectPath)) return known
  throw new Error(`No folder could be claimed for the project ${projectPath}.`)
}

interface RootRow {
  readonly folder: string
}

/** Every `Projects/` folder that held project folders, current one included once recorded. */
export async function projectRoots(db: ExtensionSqliteDatabase) {
  const rows = await db.query<RootRow>('SELECT folder FROM project_roots ORDER BY folder')
  return rows.map((row) => row.folder)
}

/** Records `root` as a `Projects/` folder, once; returns every one recorded. */
export async function recordProjectRoot(db: ExtensionSqliteDatabase, root: string) {
  const known = await projectRoots(db)
  if (known.some((folder) => foldPath(folder) === foldPath(root))) return known
  await db.run('INSERT OR IGNORE INTO project_roots (folder) VALUES (?)', [root])
  return projectRoots(db)
}
