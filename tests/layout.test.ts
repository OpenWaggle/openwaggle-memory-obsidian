import { describe, expect, it } from 'bun:test'
import {
  agentHolds,
  isFolderLeftOut,
  isPageLeftOut,
  scopeHolds,
  vaultLayout,
} from '../shared/layout.ts'
import { obsidianOpenUrl, vaultNameOf } from '../shared/open-url.ts'
import { DEFAULT_SETTINGS, settingsOf, vaultFolder } from '../shared/settings.ts'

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

  it('leaves out a page in any left-out folder on its path', () => {
    expect(isPageLeftOut(layout, 'Private/2026/Diary.md')).toBe(true)
    expect(isPageLeftOut(layout, 'Work/Plan.md')).toBe(false)
  })

  it("ignores a left-out folder that holds the agent's folder or lies in it", () => {
    const overlapping = vaultLayout({
      ...DEFAULT_SETTINGS,
      agentFolder: 'AI/OpenWaggle',
      excludedFolders: ['AI', 'AI/OpenWaggle/Old', 'Diary'],
    })

    expect(overlapping.excludedFolders).toEqual(['Diary'])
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

describe('the link that opens a page in Obsidian', () => {
  it('names the vault by its folder and the page by its path without .md', () => {
    expect(obsidianOpenUrl(vaultNameOf('/Users/ana/My Vault/'), 'Trips/Café plan.md')).toBe(
      'obsidian://open?vault=My%20Vault&file=Trips%2FCaf%C3%A9%20plan',
    )
  })
})
