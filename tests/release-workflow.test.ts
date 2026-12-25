/**
 * The release workflow's shape (docs/releasing.md): the job that runs the project's dependencies
 * can neither mint an npm token nor write to the repository, and every action is pinned by SHA.
 */
import { describe, expect, it } from 'bun:test'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { parse } from 'yaml'

const root = path.resolve(import.meta.dir, '..')

interface Step {
  readonly uses?: string
  readonly run?: string
}

interface Job {
  readonly permissions?: Record<string, string>
  readonly environment?: string
  readonly needs?: string | readonly string[]
  readonly steps: readonly Step[]
}

async function workflow(name: string) {
  const value: unknown = parse(
    await readFile(path.join(root, '.github', 'workflows', name), 'utf8'),
  )
  return value as {
    readonly permissions: Record<string, string>
    readonly jobs: Record<string, Job>
  }
}

function runs(job: Job | undefined) {
  return (job?.steps ?? []).map((step) => step.run ?? '').join('\n')
}

describe('the release workflow', () => {
  it('builds with read access only, and publishes in another job that installs nothing', async () => {
    const { permissions, jobs } = await workflow('release.yml')

    expect(permissions).toEqual({ contents: 'read' })
    expect(jobs['build']?.permissions).toEqual({ contents: 'read' })
    expect(runs(jobs['build'])).toContain('bun run check')
    expect(runs(jobs['build'])).toContain('npm pack --ignore-scripts')

    const publish = jobs['publish']
    expect(publish?.environment).toBe('npm')
    expect(publish?.permissions).toEqual({ contents: 'read', 'id-token': 'write' })
    expect(publish?.steps.some((step) => step.uses?.startsWith('actions/checkout@'))).toBe(false)
    expect(runs(publish)).not.toMatch(/bun |npm ci|npm install(?! --global npm@11\.18\.0)/u)
    expect(runs(publish)).toContain('sha256sum --check --strict')
    expect(runs(publish)).toContain('--provenance --access public --ignore-scripts')
    expect(runs(publish)).not.toContain('NODE_AUTH_TOKEN')

    expect(jobs['release']?.permissions).toEqual({ contents: 'write' })
    expect(jobs['release']?.needs).toEqual(['build', 'publish'])
  })

  it.each(['ci.yml', 'release.yml'])('%s pins every action by its commit SHA', async (name) => {
    const { jobs } = await workflow(name)
    const actions = Object.values(jobs).flatMap((job) =>
      job.steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses])),
    )

    expect(actions.length).toBeGreaterThan(0)
    for (const action of actions) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/u)
  })
})
