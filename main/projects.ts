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

/** Gives `projectPath` a folder unless it has one; returns every project's folder. */
export async function ensureProjectFolder(db: ExtensionSqliteDatabase, projectPath: string) {
  const known = await projectFolders(db)
  if (known.has(projectPath)) return known
  const taken = new Set([...known.values()].map(foldPath))
  const stem = projectFolderName(projectPath)
  let name = stem
  for (let number = FIRST_CLASH_NUMBER; taken.has(foldPath(name)); number += 1) {
    name = `${stem} ${String(number)}`
  }
  await db.run('INSERT OR IGNORE INTO projects (project_path, folder) VALUES (?, ?)', [
    projectPath,
    name,
  ])
  return projectFolders(db)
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
