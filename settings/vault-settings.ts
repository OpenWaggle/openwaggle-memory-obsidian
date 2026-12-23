/**
 * The vault's settings section, shown inline in Settings > Memory through the provider's
 * `settingsSectionId`: the vault folder, the folder the agent writes in, the folders left out, and
 * what the provider reads. It writes the settings to the extension's database, where the provider
 * reads them at every operation, and then tells OpenWaggle through `sdk.memory.notifyChanged`.
 *
 * The vault's path is typed or pasted. When the Host has the folder picker SDK 0.4.0 adds
 * (`sdk.openWaggle.actions.chooseFolder`), a Choose… button fills the field from it.
 * TODO(sdk-0.4.0): call `chooseFolder` directly once the extension requires `^0.4.0`, and keep the
 * text field only as the fallback for a picker that answers null (automation).
 */
import {
  createOpenWaggleExtensionUiStylesheet,
  OPENWAGGLE_EXTENSION_UI_ATTRIBUTES as uiAttributes,
  OPENWAGGLE_EXTENSION_UI_CLASS_NAMES as ui,
  type OpenWaggleExtensionMountContext,
  openWaggleExtensionClassName,
} from '@openwaggle/extension-sdk'
import { indexedPageCounts, openVaultDatabase, VAULT_PROVIDER_ID } from '../shared/database.ts'
import {
  DEFAULT_AGENT_FOLDER,
  readSettings,
  settingsOf,
  type VaultSettings,
  vaultFolder,
  writeSettings,
} from '../shared/settings.ts'

const ABSOLUTE_PATH = /^(?:\/|[A-Za-z]:[\\/]|\\\\)/u

type ChooseFolder = (input: {
  readonly title?: string
  readonly defaultPath?: string
}) => Promise<{ readonly path: string } | null>

/** The Host's folder picker, when it has one (SDK 0.4.0); found at run time, so an older Host works. */
function folderPicker(actions: object) {
  const choose: unknown = Reflect.get(actions, 'chooseFolder')
  if (typeof choose !== 'function') return null
  const picker: ChooseFolder = async (input) => {
    const chosen: unknown = await Reflect.apply(choose, actions, [input])
    const chosenPath: unknown =
      typeof chosen === 'object' && chosen !== null ? Reflect.get(chosen, 'path') : undefined
    return typeof chosenPath === 'string' && chosenPath !== '' ? { path: chosenPath } : null
  }
  return picker
}

function element<TTag extends keyof HTMLElementTagNameMap>(
  tagName: TTag,
  className: string,
  text = '',
) {
  const node = document.createElement(tagName)
  node.className = className
  node.textContent = text
  return node
}

function field(label: string, control: HTMLInputElement | HTMLTextAreaElement, hint: string) {
  const wrapper = element('label', openWaggleExtensionClassName(ui.field, ui.stack))
  wrapper.append(element('span', ui.text, label), control, element('span', ui.muted, hint))
  return wrapper
}

function problemText(error: unknown) {
  return error instanceof Error ? error.message : 'The vault settings cannot be read.'
}

function countText(counts: { readonly read: number; readonly never: number }) {
  const pages =
    counts.read === 1 ? '1 page is searchable' : `${String(counts.read)} pages are searchable`
  const never =
    counts.never === 0 ? '' : `, ${String(counts.never)} marked openwaggle: never are left out`
  return `${pages}${never}.`
}

/** The folders a textarea lists, one per line; the lines that are not folders, separately. */
function foldersOf(text: string) {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  const folders = lines.map(vaultFolder).filter((folder): folder is string => folder !== null)
  const wrong = lines.filter((line) => vaultFolder(line) === null)
  return { folders, wrong }
}

export async function mount(context: OpenWaggleExtensionMountContext) {
  const style = document.createElement('style')
  style.textContent = createOpenWaggleExtensionUiStylesheet({ theme: context.theme })
  const panel = element('section', openWaggleExtensionClassName(ui.root, ui.panel, ui.stack))

  const privacy = element(
    'p',
    ui.text,
    'OpenWaggle reads every Markdown page of your vault, so a private page is searchable until you leave its folder out below or mark the page openwaggle: never. Hidden folders, .obsidian/ and .trash/ are never read. The agent writes only its own pages, in its folder; your pages are read-only to it.',
  )
  const vaultPath = element('input', ui.input)
  vaultPath.type = 'text'
  vaultPath.placeholder = '/Users/you/Documents/My Vault'
  vaultPath.spellcheck = false
  const agentFolder = element('input', ui.input)
  agentFolder.type = 'text'
  agentFolder.placeholder = DEFAULT_AGENT_FOLDER
  agentFolder.spellcheck = false
  const excluded = element('textarea', ui.textarea)
  excluded.rows = 4
  excluded.spellcheck = false
  excluded.placeholder = 'Private\nJournal/2025'
  const save = element('button', ui.button, 'Save')
  save.type = 'button'
  save.setAttribute(uiAttributes.variant, 'primary')
  save.disabled = true
  const status = element('p', ui.muted)
  status.setAttribute('role', 'status')
  const counts = element('p', ui.muted)

  const picker = folderPicker(context.sdk.openWaggle.actions)
  const vaultField = field(
    'Vault folder',
    vaultPath,
    "The full path of your vault's folder. Obsidian need not be running.",
  )
  if (picker !== null) {
    const choose = element('button', ui.button, 'Choose…')
    choose.type = 'button'
    choose.setAttribute(uiAttributes.variant, 'secondary')
    choose.addEventListener('click', () => {
      const current = vaultPath.value.trim()
      picker({
        title: 'Choose your Obsidian vault',
        ...(current === '' ? {} : { defaultPath: current }),
      })
        .then((chosen) => {
          if (chosen !== null) vaultPath.value = chosen.path
          return chosen
        })
        .catch((error: unknown) => {
          status.textContent = problemText(error)
        })
    })
    vaultField.append(choose)
  }

  panel.append(
    privacy,
    vaultField,
    field(
      'Folder for the agent’s pages',
      agentFolder,
      `Inside the vault. ${DEFAULT_AGENT_FOLDER} when left empty; each project's notes go in its Projects/ folder.`,
    ),
    field(
      'Folders left out',
      excluded,
      'One folder of the vault per line. Memory never reads them.',
    ),
    save,
    status,
    counts,
  )
  context.root.append(style, panel)

  const sqlite = context.sdk.sqlite
  const opened =
    sqlite === undefined
      ? Promise.reject(new Error('This version of OpenWaggle has no extension SQLite.'))
      : openVaultDatabase(sqlite)

  async function load() {
    const db = await opened
    const settings = await readSettings(db)
    vaultPath.value = settings.vaultPath ?? ''
    agentFolder.value = settings.agentFolder === DEFAULT_AGENT_FOLDER ? '' : settings.agentFolder
    excluded.value = settings.excludedFolders.join('\n')
    counts.textContent = settings.vaultPath === null ? '' : countText(await indexedPageCounts(db))
    save.disabled = false
  }

  async function store(settings: VaultSettings) {
    try {
      await writeSettings(await opened, settings)
      await context.sdk.memory.notifyChanged(VAULT_PROVIDER_ID)
      status.textContent =
        settings.vaultPath === null
          ? 'Saved. Choose a vault folder to use the vault.'
          : 'Saved. OpenWaggle reads the vault again.'
    } catch (error) {
      status.textContent = problemText(error)
    } finally {
      save.disabled = false
    }
  }

  save.addEventListener('click', () => {
    const path = vaultPath.value.trim()
    const { folders, wrong } = foldersOf(excluded.value)
    const agent = agentFolder.value.trim()
    if (path !== '' && !ABSOLUTE_PATH.test(path)) {
      status.textContent =
        'The vault folder must be a full path, such as /Users/you/Documents/My Vault.'
      return
    }
    if (agent !== '' && vaultFolder(agent) === null) {
      status.textContent =
        'The agent’s folder must be a folder inside the vault, such as OpenWaggle.'
      return
    }
    if (wrong.length > 0) {
      status.textContent = `Not folders inside the vault: ${wrong.join(', ')}.`
      return
    }
    save.disabled = true
    status.textContent = ''
    void store(settingsOf({ vaultPath: path, agentFolder: agent, excludedFolders: folders }))
  })

  await load().catch((error: unknown) => {
    status.textContent = problemText(error)
  })

  // Closing this handle leaves the main module's own handle on the database working.
  return () => {
    style.remove()
    panel.remove()
    opened.then((db) => db.close()).catch(() => undefined)
  }
}
