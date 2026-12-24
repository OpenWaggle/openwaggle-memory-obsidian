/**
 * The package as OpenWaggle installs it from npm: a manifest OpenWaggle accepts that lists every
 * source file, a tarball with the bundles, the sources people can read and every file the manifest
 * names, and no test or fixture, the provider the manifest declares matching the one
 * `trusted.main` registers, and a bundled `dist/main.mjs` that activates on its own (`bun run
 * build` first; `bun run test` does).
 */
import { describe, expect, it } from 'bun:test'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  ExtensionMainBrokerSdk,
  ExtensionMainModule,
  MemoryProviderDefinition,
} from '@openwaggle/extension-sdk'
import { validateExtensionManifest } from '@openwaggle/extension-sdk/validation'
import { createVaultProvider } from '../main/vault-provider.ts'
import { createTestSqlite } from './support/test-sqlite.ts'
import { SIGNAL } from './support/test-vault.ts'

const root = path.resolve(import.meta.dir, '..')

async function manifest() {
  const value: unknown = JSON.parse(
    await readFile(path.join(root, 'openwaggle.extension.json'), 'utf8'),
  )
  const result = validateExtensionManifest(value)
  if (!result.success) throw new Error(JSON.stringify(result.issues))
  return result.value
}

async function packageJson() {
  const value: unknown = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
  if (typeof value !== 'object' || value === null) throw new Error('package.json is not an object')
  return value as {
    readonly version: string
    readonly keywords?: readonly string[]
    readonly repository?: { readonly url?: string }
  }
}

/** Every TypeScript file below `folder`, as a path from the package root. */
async function sourceFiles(folder: string): Promise<string[]> {
  const entries = await readdir(path.join(root, folder), { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const child = `${folder}/${entry.name}`
    if (entry.isDirectory()) files.push(...(await sourceFiles(child)))
    else if (entry.name.endsWith('.ts')) files.push(child)
  }
  return files
}

/** The files `npm pack` puts in the tarball, which is what OpenWaggle's npm install copies. */
function packedFiles() {
  const packed = Bun.spawnSync(['npm', 'pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root,
    stderr: 'pipe',
  })
  if (packed.exitCode !== 0) throw new Error(packed.stderr.toString())
  const [tarball] = JSON.parse(packed.stdout.toString()) as [{ files: { path: string }[] }]
  return tarball.files.map((file) => file.path).toSorted()
}

describe('the extension package', () => {
  it('has a manifest OpenWaggle accepts, listing every source file', async () => {
    const declared = (await manifest()).sourceFiles
    const found = [
      ...(await sourceFiles('main')),
      ...(await sourceFiles('settings')),
      ...(await sourceFiles('shared')),
    ]

    expect(declared.toSorted()).toEqual(['package.json', ...found].toSorted())
  })

  it('packs the bundles, the sources and every file the manifest names, and no test', async () => {
    const declared = await manifest()
    const packed = packedFiles()

    expect(packed).toEqual(
      [
        'CHANGELOG.md',
        'LICENSE',
        'README.md',
        'dist/main.mjs',
        'dist/settings.js',
        'openwaggle.extension.json',
        'package.json',
        'tsconfig.json',
        ...(await sourceFiles('main')),
        ...(await sourceFiles('settings')),
        ...(await sourceFiles('shared')),
      ].toSorted(),
    )
    // OpenWaggle refuses to run a package missing a declared source file or built artifact.
    const named = [
      ...declared.sourceFiles,
      ...declared.builtArtifacts,
      declared.trusted?.main ?? '',
      ...(declared.contributions?.settingsSections ?? []).map((section) => section.entry),
    ]
    for (const file of named) expect(packed).toContain(file)
    const testsOrFixtures = packed.filter((file) =>
      /(?:^|\/)(?:tests?|__tests__|fixtures?|scripts)\/|\.(?:test|spec)\.[cm]?[jt]s$/u.test(file),
    )
    expect(testsOrFixtures).toEqual([])
  })

  it('names its repository and the keyword OpenWaggle lists extensions by, at one version', async () => {
    const pkg = await packageJson()

    expect(pkg.keywords).toContain('openwaggle-extension')
    expect(pkg.repository?.url).toBe(
      'git+https://github.com/OpenWaggle/openwaggle-memory-obsidian.git',
    )
    expect((await manifest()).version).toBe(pkg.version)
    expect((await manifest()).category).toBe('memory')
  })

  it('declares the provider trusted.main registers', async () => {
    const [declared] = (await manifest()).contributions?.memoryProviders ?? []
    const { provider } = createVaultProvider({
      database: { kind: 'unavailable', message: 'not needed' },
      embeddings: undefined,
      watch: null,
    })

    expect(declared).toEqual({
      id: provider.id,
      name: provider.name,
      description: provider.description,
      storageKind: provider.storageKind,
      scopes: [...provider.scopes],
      settingsSectionId: provider.settingsSectionId,
    })
  })

  it('activates from the bundled dist/main.mjs and registers the provider', async () => {
    const bundled = (await import(path.join(root, 'dist', 'main.mjs'))) as ExtensionMainModule
    const sqlite = createTestSqlite()
    const registered: MemoryProviderDefinition[] = []
    let unregistered = 0
    const sdk = {
      sqlite,
      embeddings: undefined,
      memory: {
        registerProvider: (definition: MemoryProviderDefinition) => {
          registered.push(definition)
          return () => (unregistered += 1)
        },
        notifyChanged: () => undefined,
      },
    } as unknown as ExtensionMainBrokerSdk
    const identity = {
      id: 'openwaggle-memory-obsidian',
      name: 'Obsidian Vault Memory',
      version: '0.1.0',
      packagePath: root,
      scope: { kind: 'global' },
      contentHash: 'test',
    } as const

    const cleanup = await bundled.activate({ extension: identity, sdk })

    expect(registered.map((provider) => provider.id)).toEqual(['obsidian'])
    expect(await registered[0]?.getStatus?.()).toEqual({
      state: 'needs-setup',
      message: 'Choose your Obsidian vault folder in Settings > Memory.',
    })
    await expect(
      registered[0]?.list({ scope: { kind: 'personal' }, signal: SIGNAL }) ?? Promise.resolve(),
    ).rejects.toThrow('Choose your Obsidian vault folder')
    await cleanup?.()
    expect(unregistered).toBe(1)
    sqlite.closeAll()
  })
})
