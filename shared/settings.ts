/**
 * What the user chooses in the settings section, which shows inline in Settings > Memory: the
 * vault folder, the folder the agent writes its pages in, and the folders Memory leaves out. They
 * are kept in the extension's database, where the provider reads them at every operation.
 */
import type { ExtensionSqliteDatabase } from '@openwaggle/extension-sdk'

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

function textOf(value: unknown) {
  return typeof value === 'string' ? value : undefined
}

/** The settings a stored value describes; anything missing or wrong reads as the default. */
export function settingsOf(value: unknown) {
  const record = typeof value === 'object' && value !== null ? value : {}
  const vaultPath = textOf(Reflect.get(record, 'vaultPath'))?.trim() ?? ''
  const agentFolder = vaultFolder(textOf(Reflect.get(record, 'agentFolder')) ?? '')
  // A hidden folder is never read, so the agent could not read its own pages back.
  const visibleAgentFolder =
    agentFolder !== null && !agentFolder.split('/').some((part) => part.startsWith('.'))
      ? agentFolder
      : null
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
