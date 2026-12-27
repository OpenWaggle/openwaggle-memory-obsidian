/**
 * What the user chooses in the settings section, which shows inline in Settings > Memory: the
 * vault folder, the folder the agent writes its pages in, and the folders Memory leaves out. They
 * are kept in the extension's database, where the provider reads them at every operation.
 */
import type { ExtensionSqliteDatabase } from '@openwaggle/extension-sdk'
import { foldPath, keptIn, projectsRootOf } from './layout.ts'

export const DEFAULT_AGENT_FOLDER = 'OpenWaggle'
const SETTINGS_KEY = 'vault'

export interface VaultSettings {
  /** The vault's absolute path, or null before the user chose one. */
  readonly vaultPath: string | null
  /** Where the agent writes its pages, relative to the vault, `/` between names. */
  readonly agentFolder: string
  /** Folders Memory never reads, relative to the vault. */
  readonly excludedFolders: readonly string[]
}

export const DEFAULT_SETTINGS: VaultSettings = {
  vaultPath: null,
  agentFolder: DEFAULT_AGENT_FOLDER,
  excludedFolders: [],
}

/**
 * A folder inside the vault as `a/b`, or null when it is not one: empty, or with a `.` or `..`
 * part. Backslashes count as slashes and the slashes around it are dropped.
 */
export function vaultFolder(input: string) {
  const parts = input
    .trim()
    .replaceAll('\\', '/')
    .split('/')
    .map((part) => part.trim())
    .filter((part) => part !== '')
  if (parts.length === 0 || parts.some((part) => part === '.' || part === '..')) return null
  return parts.join('/')
}

/** A full path: `/…`, a drive letter, or a network share (`\\\\server\\share`). */
const FULL_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u

function isHidden(folder: string) {
  return folder.split('/').some((part) => part.startsWith('.'))
}

function partsOf(text: string) {
  return text
    .trim()
    .replaceAll('\\', '/')
    .split('/')
    .filter((part) => part !== '')
}

/**
 * A line of "Folders left out", or the agent's folder, as a folder inside the vault: as typed, or a full path into the
 * vault at `vaultPath` as its path in the vault. Null for anything else, any other full path too.
 */
export function folderInVaultOf(line: string, vaultPath: string) {
  if (!FULL_PATH.test(line.trim())) return vaultFolder(line)
  if (!FULL_PATH.test(vaultPath.trim())) return null
  const root = partsOf(vaultPath)
  const parts = partsOf(line)
  const inside =
    parts.length > root.length &&
    root.every((part, index) => foldPath(part) === foldPath(parts[index] ?? ''))
  return inside ? vaultFolder(parts.slice(root.length).join('/')) : null
}

/** What the settings form holds, as typed. */
export interface SettingsForm {
  readonly vaultPath: string
  readonly agentFolder: string
  /** One folder per line. */
  readonly excludedFolders: string
}

/** Why the form's values cannot be saved, or null when they can. */
function formProblem(form: SettingsForm, agent: string | null, lines: readonly string[]) {
  const vaultPath = form.vaultPath.trim()
  if (vaultPath !== '' && !FULL_PATH.test(vaultPath)) {
    return 'The vault folder must be a full path, such as /Users/you/Documents/My Vault.'
  }
  if (form.agentFolder.trim() !== '' && agent === null) {
    return 'The agent’s folder must be a folder inside the vault, such as OpenWaggle.'
  }
  if (agent !== null && isHidden(agent)) {
    return 'The agent’s folder cannot be hidden (a name starting with “.”): Memory never reads hidden folders, so the agent could not read its notes back.'
  }
  const wrong = lines.filter((line) => folderInVaultOf(line, vaultPath) === null)
  if (wrong.length > 0) return `Not folders inside the vault: ${wrong.join(', ')}.`
  const agentFolder = agent ?? DEFAULT_AGENT_FOLDER
  const kept = lines.filter((line) => keptIn(agentFolder, folderInVaultOf(line, vaultPath) ?? ''))
  if (kept.length > 0) {
    return `${kept.join(', ')} cannot be left out: the agent keeps its notes in ${agentFolder} and project notes in ${projectsRootOf(agentFolder)}. Leave out other folders inside ${agentFolder} instead.`
  }
  return null
}

/** The settings the form describes, or why they cannot be saved. */
export function formSettings(form: SettingsForm) {
  const agent =
    form.agentFolder.trim() === '' ? null : folderInVaultOf(form.agentFolder, form.vaultPath)
  const lines = form.excludedFolders
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const problem = formProblem(form, agent, lines)
  if (problem !== null) return { ok: false, problem } as const
  const settings = settingsOf({
    vaultPath: form.vaultPath,
    agentFolder: agent ?? '',
    excludedFolders: lines.map((line) => folderInVaultOf(line, form.vaultPath)),
  })
  return { ok: true, settings } as const
}

function textOf(value: unknown) {
  return typeof value === 'string' ? value : undefined
}

/** The settings a stored value describes; anything missing or wrong reads as the default. */
export function settingsOf(value: unknown) {
  const record = typeof value === 'object' && value !== null ? value : {}
  const vaultPath = textOf(Reflect.get(record, 'vaultPath'))?.trim() ?? ''
  const agentFolder = vaultFolder(textOf(Reflect.get(record, 'agentFolder')) ?? '')
  // A hidden folder is never read, so the agent could not read its own pages back.
  const visibleAgentFolder = agentFolder !== null && !isHidden(agentFolder) ? agentFolder : null
  const excluded: unknown = Reflect.get(record, 'excludedFolders')
  const excludedFolders = (Array.isArray(excluded) ? excluded : [])
    .map((folder: unknown) => (typeof folder === 'string' ? vaultFolder(folder) : null))
    .filter((folder): folder is string => folder !== null)
  const settings: VaultSettings = {
    vaultPath: vaultPath === '' ? null : vaultPath,
    agentFolder: visibleAgentFolder ?? DEFAULT_AGENT_FOLDER,
    excludedFolders: [...new Set(excludedFolders)],
  }
  return settings
}

interface SettingsRow {
  readonly value: string
}

function parsed(text: string) {
  try {
    const value: unknown = JSON.parse(text)
    return value
  } catch {
    return null
  }
}

export async function readSettings(db: ExtensionSqliteDatabase) {
  const row = await db.get<SettingsRow>('SELECT value FROM settings WHERE key = ?', [SETTINGS_KEY])
  return row === undefined ? DEFAULT_SETTINGS : settingsOf(parsed(row.value))
}

export async function writeSettings(db: ExtensionSqliteDatabase, settings: VaultSettings) {
  await db.run(
    `INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [SETTINGS_KEY, JSON.stringify(settingsOf(settings))],
  )
}

/** What moving the agent's folder does to the pages already in the old one. */
export function movedAgentFolderText(before: string, after: string) {
  if (before.normalize('NFC').toLowerCase() === after.normalize('NFC').toLowerCase()) return ''
  return ` The agent's pages already in ${before} stay there and now read as yours. Project notes in ${before}/Projects stay with their projects and out of Personal notes.`
}
