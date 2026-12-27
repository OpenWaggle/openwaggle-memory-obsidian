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
  /**
   * Folders the user left out, inside the agent's folder too. The walk never enters them, except a
   * left-out folder that holds the agent's folder, which it crosses on the way there, reading no
   * page of its own.
   */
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

/** The `Projects/` folder of an agent folder. */
export function projectsRootOf(agentFolder: string) {
  return `${agentFolder}/${PROJECTS_FOLDER}`
}

/**
 * The layout the settings, the known project folders (`projectFolders`, project path to the name
 * of its folder under `Projects/`) and the `Projects/` folders used before (`pastProjectRoots`)
 * describe. The agent's folder, its `Projects/` folder and the folders in that are never left out
 * (`keptIn`), so the agent always reads its notes; any other folder inside the agent's folder can
 * be. One that holds the agent's folder stays left out, apart from the agent's folder and the
 * folders on the way to it.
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
    excludedFolders: settings.excludedFolders.filter((folder) => !keptIn(agentFolder, folder)),
  }
  return layout
}

/** Whether a folder's name keeps the walk out: hidden ones, Obsidian's own among them. */
export function isHiddenName(name: string) {
  return name.startsWith('.')
}

/**
 * Whether `folder` cannot be left out with the agent's folder at `agentFolder`: the agent's folder
 * itself, its `Projects/` folder, and every folder in that.
 */
export function keptIn(agentFolder: string, folder: string) {
  return folded(folder) === folded(agentFolder) || isWithin(folder, projectsRootOf(agentFolder))
}

/**
 * Whether `folder` lies in a left-out folder. One that holds the agent's folder does not count for
 * the folders inside the agent's folder, which only a left-out folder in there leaves out.
 */
function inLeftOutFolder(layout: VaultLayout, folder: string) {
  const inAgentFolder = isWithin(folder, layout.agentFolder)
  return layout.excludedFolders.some(
    (excluded) =>
      isWithin(folder, excluded) && !(inAgentFolder && isWithin(layout.agentFolder, excluded)),
  )
}

/**
 * Whether the walk leaves this folder out: hidden ones, Obsidian's own, and the user's choices. A
 * left-out folder on the way to the agent's folder is entered, so the agent reads its own pages.
 */
export function isFolderLeftOut(layout: VaultLayout, folder: string) {
  const name = folder.slice(folder.lastIndexOf('/') + 1)
  if (isHiddenName(name)) return true
  if (isWithin(layout.agentFolder, folder)) return false
  return inLeftOutFolder(layout, folder)
}

/**
 * Whether the pages right in `folder` are left out: those of a left-out folder, even one the walk
 * crosses on the way to the agent's folder, and those of a left-out folder inside the agent's.
 */
export function arePagesLeftOut(layout: VaultLayout, folder: string) {
  return inLeftOutFolder(layout, folder)
}

/** Whether the walk leaves out the folder at `folder`, or one it lies in. */
export function isFolderOnPathLeftOut(layout: VaultLayout, folder: string) {
  const parts = folder.split('/')
  return parts.some((_part, index) => isFolderLeftOut(layout, parts.slice(0, index + 1).join('/')))
}

/** Whether a page at `path` lies in a folder the walk leaves out, or among its pages. */
export function isPageLeftOut(layout: VaultLayout, path: string) {
  const parts = path.split('/')
  const folders = parts.slice(0, -1).map((_part, index) => parts.slice(0, index + 1).join('/'))
  return (
    folders.some((folder) => isFolderLeftOut(layout, folder)) ||
    arePagesLeftOut(layout, folders.at(-1) ?? '')
  )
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
