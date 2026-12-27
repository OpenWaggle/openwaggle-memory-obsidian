/**
 * Bundles each entry the manifest names into one self-contained module, SDK and `yaml` included:
 * OpenWaggle runs `trusted.main` from a copy of the package that has no `node_modules`.
 *
 * - `main/activate.ts` -> `dist/main.mjs`, for Node (the main process and the Session Host).
 * - `settings/vault-settings.ts` -> `dist/settings.js`, for the settings section's frame.
 */
import { rm } from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve(import.meta.dir, '..')

const entries = [
  { entry: 'main/activate.ts', output: 'dist/main.mjs', target: 'node' },
  { entry: 'settings/vault-settings.ts', output: 'dist/settings.js', target: 'browser' },
] as const

await rm(path.join(root, 'dist'), { recursive: true, force: true })
for (const { entry, output, target } of entries) {
  const result = await Bun.build({
    entrypoints: [path.join(root, entry)],
    target,
    format: 'esm',
    minify: false,
    sourcemap: 'none',
    splitting: false,
  })
  if (!result.success) {
    for (const log of result.logs) console.error(log)
    throw new Error(`${entry} did not build.`)
  }
  const [artifact, ...others] = result.outputs
  if (artifact === undefined || others.length > 0) {
    throw new Error(
      `${entry} must bundle into one module; it built ${String(result.outputs.length)}.`,
    )
  }
  await Bun.write(path.join(root, output), artifact)
  console.log(`${output} ${String(Math.round(artifact.size / 1024))} KB`)
}
