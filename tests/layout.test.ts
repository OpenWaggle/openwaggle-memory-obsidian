import { describe, expect, it } from 'bun:test'
import {
  agentHolds,
  isFolderLeftOut,
  isPageLeftOut,
  isWithin,
  scopeHolds,
  vaultLayout,
} from '../shared/layout.ts'
import { pathKey } from '../main/vault-index.ts'
import { obsidianOpenUrl, vaultNameOf } from '../shared/open-url.ts'
import {
  DEFAULT_SETTINGS,
  formSettings,
  movedAgentFolderText,
  type SettingsForm,
  settingsOf,
  vaultFolder,
} from '../shared/settings.ts'

const PROJECTS = new Map([['/code/app', 'app']])
const ALPHA = { kind: 'project', projectPath: '/code/app' } as const
const PERSONAL = { kind: 'personal' } as const

describe('what the vault walk leaves out (decision 24)', () => {
  const layout = vaultLayout({ ...DEFAULT_SETTINGS, excludedFolders: ['Private', 'Work/HR'] })

  it.each([
    ['.obsidian', true],
    ['.trash', true],
    ['Notes/.hidden', true],
    ['Private', true],
    ['private/Diary', true],
    ['Work/HR', true],
    ['Work', false],
    ['Work/HRM', false],
    ['OpenWaggle', false],
  ])('decides whether %s is left out', (folder, leftOut) => {
    expect(isFolderLeftOut(layout, folder)).toBe(leftOut)
  })

  it('compares folders in composed form and without letter case', () => {
    const accented = vaultLayout({ ...DEFAULT_SETTINGS, excludedFolders: ['R\u00e9unions'] })

    expect(isFolderLeftOut(accented, 'Re\u0301unions')).toBe(true)
    expect(isFolderLeftOut(accented, 'RE\u0301UNIONS/2026')).toBe(true)
    expect(isWithin('Proje\u0301t/Plan.md', 'proj\u00e9t')).toBe(true)
    expect(pathKey('Re\u0301unions/Plan.md')).toBe(pathKey('r\u00e9unions/plan.md'))
  })

  it('leaves out a page in any left-out folder on its path', () => {
    expect(isPageLeftOut(layout, 'Private/2026/Diary.md')).toBe(true)
    expect(isPageLeftOut(layout, 'Work/Plan.md')).toBe(false)
  })

  it("honours a left-out folder inside the agent's folder, and keeps one that holds it", () => {
    const overlapping = vaultLayout({
      ...DEFAULT_SETTINGS,
      agentFolder: 'AI/OpenWaggle',
      excludedFolders: [
        'AI',
        'AI/OpenWaggle/Old',
        'AI/OpenWaggle',
        'ai/openwaggle/projects',
        'AI/OpenWaggle/Projects/app',
        'Diary',
      ],
    })

    // The agent's folder, its Projects folder and the folders in that are never left out.
    expect(overlapping.excludedFolders).toEqual(['AI', 'AI/OpenWaggle/Old', 'Diary'])
    // The walk crosses AI on the way to the agent's folder, reading none of AI's own pages.
    expect(isFolderLeftOut(overlapping, 'AI')).toBe(false)
    expect(isFolderLeftOut(overlapping, 'AI/OpenWaggle')).toBe(false)
    expect(isFolderLeftOut(overlapping, 'AI/OpenWaggle/Projects/app')).toBe(false)
    expect(isFolderLeftOut(overlapping, 'AI/OpenWaggle/Old')).toBe(true)
    expect(isFolderLeftOut(overlapping, 'AI/Journal')).toBe(true)
    expect(isPageLeftOut(overlapping, 'AI/Secret diary.md')).toBe(true)
    expect(isPageLeftOut(overlapping, 'AI/Journal/Day.md')).toBe(true)
    expect(isPageLeftOut(overlapping, 'AI/OpenWaggle/Prefers tea.md')).toBe(false)
    expect(isPageLeftOut(overlapping, 'AI/OpenWaggle/Projects/app/Build.md')).toBe(false)
    expect(isPageLeftOut(overlapping, 'AI/OpenWaggle/Old/Plan.md')).toBe(true)
    expect(isPageLeftOut(overlapping, 'AI/OpenWaggle/Old/2025/Plan.md')).toBe(true)
  })
})

describe('which set of notes holds a page (decision 24)', () => {
  const layout = vaultLayout(DEFAULT_SETTINGS, PROJECTS)

  it('keeps project folders out of Personal notes, and each project to its own folder', () => {
    expect(scopeHolds(layout, PERSONAL, 'Travel.md')).toBe(true)
    expect(scopeHolds(layout, PERSONAL, 'OpenWaggle/Prefers tea.md')).toBe(true)
    expect(scopeHolds(layout, PERSONAL, 'OpenWaggle/Projects/app/Build.md')).toBe(false)
    expect(scopeHolds(layout, ALPHA, 'OpenWaggle/Projects/app/Build.md')).toBe(true)
    expect(scopeHolds(layout, ALPHA, 'OpenWaggle/Projects/other/Build.md')).toBe(false)
    expect(scopeHolds(layout, { kind: 'project', projectPath: '/unknown' }, 'Travel.md')).toBe(
      false,
    )
  })

  it('keeps every Projects folder used before out of Personal notes, and with its projects', () => {
    const moved = vaultLayout({ ...DEFAULT_SETTINGS, agentFolder: 'Memory' }, PROJECTS, [
      'OpenWaggle/Projects',
    ])

    expect(scopeHolds(moved, PERSONAL, 'OpenWaggle/Projects/app/Build.md')).toBe(false)
    expect(scopeHolds(moved, PERSONAL, 'Memory/Projects/app/Build.md')).toBe(false)
    expect(scopeHolds(moved, PERSONAL, 'OpenWaggle/Prefers tea.md')).toBe(true)
    expect(scopeHolds(moved, ALPHA, 'OpenWaggle/Projects/app/Build.md')).toBe(true)
    expect(scopeHolds(moved, ALPHA, 'Memory/Projects/app/Build.md')).toBe(true)
    expect(agentHolds(moved, ALPHA, 'OpenWaggle/Projects/app/Build.md')).toBe(false)
    expect(moved.projectFolderOf('/code/app')).toBe('Memory/Projects/app')
  })

  it("warns that pages stay in the agent's old folder when it moves", () => {
    expect(movedAgentFolderText('OpenWaggle', 'openwaggle')).toBe('')
    expect(movedAgentFolderText('OpenWaggle', 'Memory')).toContain(
      'Project notes in OpenWaggle/Projects stay with their projects',
    )
  })

  it("counts the agent's mark only inside the set's agent folder", () => {
    expect(agentHolds(layout, PERSONAL, 'OpenWaggle/Sub/Prefers tea.md')).toBe(true)
    expect(agentHolds(layout, PERSONAL, 'Inbox/Prefers tea.md')).toBe(false)
    expect(agentHolds(layout, ALPHA, 'OpenWaggle/Projects/app/Build.md')).toBe(true)
  })
})

describe('settings', () => {
  it.each([
    ['OpenWaggle', 'OpenWaggle'],
    ['/AI/Notes/', 'AI/Notes'],
    ['AI\\Notes', 'AI/Notes'],
    ['  ', null],
    ['../Outside', null],
    ['a/./b', null],
  ])('reads folder %j as %j', (input, folder) => {
    expect(vaultFolder(input)).toBe(folder)
  })

  it('reads anything missing or wrong as the default, and never a hidden agent folder', () => {
    expect(settingsOf(null)).toEqual(DEFAULT_SETTINGS)
    expect(
      settingsOf({ vaultPath: ' /v ', agentFolder: '.hidden', excludedFolders: ['A', 'A/', 7] }),
    ).toEqual({ vaultPath: '/v', agentFolder: 'OpenWaggle', excludedFolders: ['A'] })
  })
})

function form(fields: Partial<SettingsForm>) {
  return formSettings({
    vaultPath: '/Users/ana/My Vault',
    agentFolder: '',
    excludedFolders: '',
    ...fields,
  })
}

describe('the settings form', () => {
  it.each([
    ['/Users/ana/My Vault/Private', 'Private'],
    ['/users/ana/my vault/Journal/2025/', 'Journal/2025'],
    ['Work/HR', 'Work/HR'],
  ])('reads the folder left out %j as %j', (line, folder) => {
    expect(form({ excludedFolders: line })).toEqual({
      ok: true,
      settings: {
        ...DEFAULT_SETTINGS,
        vaultPath: '/Users/ana/My Vault',
        excludedFolders: [folder],
      },
    })
  })

  it("reads a full path as the agent's folder only inside the vault", () => {
    expect(form({ agentFolder: '/Users/ana/My Vault/Memory' })).toMatchObject({
      ok: true,
      settings: { agentFolder: 'Memory' },
    })
    expect(form({ agentFolder: '/Users/ana/Memory' })).toMatchObject({ ok: false })
  })

  it('reads a full Windows path inside the vault as its path in the vault', () => {
    expect(
      formSettings({
        vaultPath: 'C:\\Users\\ana\\Vault',
        agentFolder: '',
        excludedFolders: 'c:\\users\\ana\\vault\\Private',
      }),
    ).toMatchObject({ ok: true, settings: { excludedFolders: ['Private'] } })
  })

  it.each([
    '/Users/ana/Private',
    '/Users/ana/My Vault',
    'D:\\Private',
    '\\\\server\\share\\Private',
    '../Outside',
  ])('refuses the folder left out %j, which is not inside the vault', (line) => {
    expect(form({ excludedFolders: `Work\n${line}` })).toEqual({
      ok: false,
      problem: `Not folders inside the vault: ${line}.`,
    })
  })

  it.each(['OpenWaggle', 'openwaggle/Projects', 'OpenWaggle/Projects/app'])(
    "refuses to leave out %j, which holds the agent's notes",
    (line) => {
      expect(form({ excludedFolders: line })).toMatchObject({
        ok: false,
        problem: expect.stringContaining(`${line} cannot be left out`),
      })
    },
  )

  it("leaves out another folder inside the agent's folder", () => {
    expect(form({ excludedFolders: 'OpenWaggle/Old' })).toMatchObject({
      ok: true,
      settings: { excludedFolders: ['OpenWaggle/Old'] },
    })
  })

  it.each(['.memory', 'AI/.memory'])('refuses the hidden agent folder %j', (agentFolder) => {
    expect(form({ agentFolder })).toMatchObject({
      ok: false,
      problem: expect.stringContaining('The agent’s folder cannot be hidden'),
    })
  })
})

describe('the link that opens a page in Obsidian', () => {
  it('names the vault by its folder and the page by its path without .md', () => {
    expect(obsidianOpenUrl(vaultNameOf('/Users/ana/My Vault/'), 'Trips/Café plan.md')).toBe(
      'obsidian://open?vault=My%20Vault&file=Trips%2FCaf%C3%A9%20plan',
    )
  })

  it('is left out, never thrown, for a name with a lone surrogate', () => {
    expect(obsidianOpenUrl('My Vault', 'Trips/\ud83d plan.md')).toBeUndefined()
    expect(obsidianOpenUrl('\udc00', 'Plan.md')).toBeUndefined()
  })
})
