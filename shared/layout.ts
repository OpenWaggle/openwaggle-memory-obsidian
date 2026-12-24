/**
 * Where things are in the user's vault (OpenWaggle #622, decision 24), as paths relative to the
 * vault's root with `/` between names. The agent writes its own pages in the agent folder
 * (`OpenWaggle/` by default); each project's notes live in `<agent folder>/Projects/<project
 * name>/`. Every `Projects/` folder the agent ever used stays a projects folder when the agent's
 * folder changes, so a project's notes never become Personal notes. The rules here are pure: what a walk of the vault never enters, which pages a set of
 * notes holds, and which of those are the agent's.
 *
 * Names are compared without letter case, as the file systems of macOS and Windows compare them,
 * and in Unicode's composed form (NFC), so `Réunions` typed in the settings matches a folder macOS
 * or a sync tool wrote decomposed (`Re\u0301unions`).
 */
import type { MemoryProviderScope } from '@openwaggle/extension-sdk'
import type { VaultSettings } from './settings.ts'

/** Obsidian's own settings and its trash, always left out; so is every hidden folder. */
export const ALWAYS_LEFT_OUT = ['.obsidian', '.trash'] as const
export const PROJECTS_FOLDER = 'Projects'

export interface VaultLayout {
  readonly agentFolder: string
  /** `<agent folder>/Projects`: every new project folder lies in it. */
  readonly projectsRoot: string
  /** Every `Projects/` folder ever used, `projectsRoot` among them: none is Personal notes. */
  readonly projectRoots: readonly string[]
  /** The folder new notes of a project go in, by its path; null for one not given one yet. */
  readonly projectFolderOf: (projectPath: string) => string | null
  /** Every folder a project's notes may lie in: its folder under each of `projectRoots`. */
  readonly projectFoldersOf: (projectPath: string) => readonly string[]
  /** Folders the user left out, which the walk never enters. */
  readonly excludedFolders: readonly string[]
}

/** A path or name as the provider compares it: composed (NFC) and without letter case. */
export function foldPath(path: string) {
  return path.normalize('NFC').toLowerCase()
}

const folded = foldPath

/** Whether `path` is `folder` or lies inside it; the vault's root (`''`) holds every path. */
export function isWithin(path: string, folder: string) {
  if (folder === '') return true
  const inner = folded(path)
  const outer = folded(folder)
  return inner === outer || inner.startsWith(`${outer}/`)
}

function overlaps(left: string, right: string) {
  return isWithin(left, right) || isWithin(right, left)
}

/** The `Projects/` folder of an agent folder. */
export function projectsRootOf(agentFolder: string) {
  return `${agentFolder}/${PROJECTS_FOLDER}`
}

/**
 * The layout the settings, the known project folders (`projectFolders`, project path to the name
 * of its folder under `Projects/`) and the `Projects/` folders used before (`pastProjectRoots`)
 * describe. A left-out folder that holds the agent's folder, or lies in it, is ignored: the agent
 * always reads the pages it writes.
 */
export function vaultLayout(
  settings: VaultSettings,
  projectFolders: ReadonlyMap<string, string> = new Map(),
  pastProjectRoots: readonly string[] = [],
) {
  const { agentFolder } = settings
  const projectsRoot = projectsRootOf(agentFolder)
  const projectRoots = [projectsRoot]
  for (const root of pastProjectRoots) {
    if (!projectRoots.some((known) => folded(known) === folded(root))) projectRoots.push(root)
  }
  const layout: VaultLayout = {
    agentFolder,
    projectsRoot,
    projectRoots,
    projectFolderOf: (projectPath) => {
      const name = projectFolders.get(projectPath)
      return name === undefined ? null : `${projectsRoot}/${name}`
    },
    projectFoldersOf: (projectPath) => {
      const name = projectFolders.get(projectPath)
      return name === undefined ? [] : projectRoots.map((root) => `${root}/${name}`)
    },
    excludedFolders: settings.excludedFolders.filter((folder) => !overlaps(folder, agentFolder)),
  }
  return layout
}

/** Whether a folder's name keeps the walk out: hidden ones, Obsidian's own among them. */
export function isHiddenName(name: string) {
  return name.startsWith('.')
}

/** Whether the walk leaves this folder out: hidden ones, Obsidian's own, and the user's choices. */
export function isFolderLeftOut(layout: VaultLayout, folder: string) {
  const name = folder.slice(folder.lastIndexOf('/') + 1)
  if (isHiddenName(name)) return true
  return layout.excludedFolders.some((excluded) => isWithin(folder, excluded))
}

/** Whether a page at `path` lies in a folder the walk leaves out. */
export function isPageLeftOut(layout: VaultLayout, path: string) {
  const parts = path.split('/')
  return parts
    .slice(0, -1)
    .some((_part, index) => isFolderLeftOut(layout, parts.slice(0, index + 1).join('/')))
}

/**
 * Whether one set of notes holds the page at `path`. A project's set is its folders. Personal
 * notes are the rest of the vault, without any `Projects/` folder the agent ever used, so a Chat
 * never searches project notes and a project searches only its own (decision 24).
 */
export function scopeHolds(layout: VaultLayout, scope: MemoryProviderScope, path: string) {
  if (scope.kind === 'project') {
    return layout.projectFoldersOf(scope.projectPath).some((folder) => isWithin(path, folder))
  }
  return !layout.projectRoots.some((root) => isWithin(path, root))
}

/** The folder a set's new agent pages go in; null for a project not given a folder yet. */
export function agentFolderOf(layout: VaultLayout, scope: MemoryProviderScope) {
  return scope.kind === 'project' ? layout.projectFolderOf(scope.projectPath) : layout.agentFolder
}

/** Whether a page at `path` with the agent's mark is one of the agent's pages in this set. */
export function agentHolds(layout: VaultLayout, scope: MemoryProviderScope, path: string) {
  const folder = agentFolderOf(layout, scope)
  return folder !== null && scopeHolds(layout, scope, path) && isWithin(path, folder)
}

/**
 * Which part of the vault a set searches: inside one of `within` (anywhere when null; nowhere when
 * empty), and outside every one of `outside`.
 */
export interface ScopeFolders {
  readonly within: readonly string[] | null
  readonly outside: readonly string[]
}

/** The folder parts that `scopeHolds` uses, for a query that filters by path. */
export function scopeFolders(layout: VaultLayout, scope: MemoryProviderScope) {
  if (scope.kind === 'project') {
    const folders: ScopeFolders = {
      within: layout.projectFoldersOf(scope.projectPath),
      outside: [],
    }
    return folders
  }
  const folders: ScopeFolders = { within: null, outside: layout.projectRoots }
  return folders
}
