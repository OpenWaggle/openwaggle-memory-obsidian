/**
 * Builds `@openwaggle/extension-sdk` from an OpenWaggle checkout into `.sdk/extension-sdk`, which
 * `package.json` depends on as `file:./.sdk/extension-sdk`.
 *
 * TODO(sdk-0.4.0): the 0.4.0 contract (Memory providers, `sdk.sqlite`, `sdk.embeddings`) is not on
 * npm yet. Once it is, depend on `"@openwaggle/extension-sdk": "^0.4.0"` and delete this script.
 *
 * The checkout is `$OPENWAGGLE_REPO`, or `../OpenWaggle` beside this repository. Only its
 * `packages/extension-sdk` and `tsconfig.package.base.json` are read: they are copied into
 * `.sdk/build`, which installs the SDK's own dependencies and is compiled with this repository's
 * TypeScript, so the checkout needs no install and is left as it was.
 */
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(import.meta.dir, '..')
const checkout = path.resolve(process.env['OPENWAGGLE_REPO'] ?? path.join(root, '..', 'OpenWaggle'))
const sdkSource = path.join(checkout, 'packages', 'extension-sdk')
const build = path.join(root, '.sdk', 'build')
const target = path.join(root, '.sdk', 'extension-sdk')

function run(command: readonly string[], cwd: string) {
  const result = Bun.spawnSync([...command], { cwd, stdout: 'inherit', stderr: 'inherit' })
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(' ')} failed in ${cwd} (${String(result.exitCode)}).`)
  }
}

function record(value: unknown) {
  if (typeof value !== 'object' || value === null) throw new Error('Expected an object.')
  return value
}

/** The package's `exports`, ESM only: the CommonJS build is left out, and so is `require`. */
function esmExports(exportsField: unknown) {
  return Object.fromEntries(
    Object.entries(record(exportsField)).map(([key, value]: [string, unknown]) => [
      key,
      { types: Reflect.get(record(value), 'types'), import: Reflect.get(record(value), 'import') },
    ]),
  )
}

const manifest = record(JSON.parse(await readFile(path.join(sdkSource, 'package.json'), 'utf8')))
await rm(path.join(root, '.sdk'), { recursive: true, force: true })
await mkdir(build, { recursive: true })
await cp(path.join(sdkSource, 'src'), path.join(build, 'src'), { recursive: true })
await cp(
  path.join(checkout, 'tsconfig.package.base.json'),
  path.join(build, 'tsconfig.package.base.json'),
)
const tsconfig = await readFile(path.join(sdkSource, 'tsconfig.build.json'), 'utf8')
await writeFile(
  path.join(build, 'tsconfig.build.json'),
  tsconfig.replace('../../tsconfig.package.base.json', './tsconfig.package.base.json'),
)
await writeFile(
  path.join(build, 'package.json'),
  `${JSON.stringify({ name: 'sdk-build', private: true, type: 'module', dependencies: Reflect.get(manifest, 'dependencies') }, null, 2)}\n`,
)
run(['bun', 'install', '--no-save'], build)
// Before the first install (CI), this repository has no TypeScript yet: the one it pins is fetched.
const installedTsc = path.join(root, 'node_modules', '.bin', 'tsc')
const ownManifest = record(JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')))
const typescript: unknown = Reflect.get(
  record(Reflect.get(ownManifest, 'devDependencies')),
  'typescript',
)
const tsc = existsSync(installedTsc)
  ? [installedTsc]
  : ['bunx', '-p', `typescript@${String(typescript)}`, 'tsc']
run(
  [...tsc, '-p', path.join(build, 'tsconfig.build.json'), '--outDir', path.join(target, 'dist')],
  build,
)
await writeFile(
  path.join(target, 'package.json'),
  `${JSON.stringify({ ...manifest, exports: esmExports(Reflect.get(manifest, 'exports')), scripts: {} }, null, 2)}\n`,
)
for (const file of ['README.md', 'LICENSE']) {
  await cp(path.join(sdkSource, file), path.join(target, file))
}
const revision = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: checkout })
await writeFile(path.join(target, 'BUILT_FROM'), `${revision.stdout.toString().trim()}\n`)
await rm(build, { recursive: true, force: true })
console.log(`Built @openwaggle/extension-sdk from ${checkout} into ${target}`)
