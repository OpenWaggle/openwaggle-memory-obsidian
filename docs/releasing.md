# Releasing

`@openwaggle/memory-obsidian` is published to npm by `.github/workflows/release.yml` when a
`vX.Y.Z` tag is pushed. It uses npm trusted publishing: GitHub Actions proves who it is with OIDC,
npm checks that against the package's trusted publisher, and the package is published with
provenance. No npm token exists, in the repository or anywhere else.

npm can only set up a trusted publisher for a package that already exists. So the first time, a
maintainer publishes a placeholder by hand, then hands publishing over to the workflow. This follows
OpenWaggle's "One-Time Namespace Bootstrap" (`docs/release-and-versioning.md` in the OpenWaggle
repository), done by hand for one package.

## One-time setup

Do these steps once, in order, from your own computer. You need:

- an npm account with two-factor authentication turned on, that can publish to the `@openwaggle`
  scope;
- the GitHub CLI (`gh`), signed in as an admin of `OpenWaggle/openwaggle-memory-obsidian`.

### 1. Use npm 11.18.0 and sign in

```bash
npm install --global npm@11.18.0
npm --version        # must print 11.18.0
npm login --auth-type=web
npm whoami
```

`npm trust` needs npm 11.15.0 or later. The workflow pins 11.18.0, so use the same version here.

### 2. Publish the placeholder

The placeholder holds no code. It goes out under the `bootstrap` dist-tag. npm also points `latest`
at the first version a package gets, and won't let that tag be removed, so `latest` points at the
placeholder until 0.1.0 replaces it.

```bash
bootstrap_dir=$(mktemp -d)
cd "$bootstrap_dir"
cat > package.json <<'JSON'
{
  "name": "@openwaggle/memory-obsidian",
  "version": "0.0.0-bootstrap.0",
  "description": "Namespace-only bootstrap placeholder. This package contains no runtime code.",
  "license": "UNLICENSED",
  "files": [],
  "publishConfig": { "access": "public", "tag": "bootstrap" }
}
JSON
npm publish --tag bootstrap --access public --ignore-scripts
cd - && rm -rf "$bootstrap_dir"
```

npm asks for a one-time password, or opens the browser, to confirm the publish.

### 3. Require two-factor authentication to publish, and deprecate the placeholder

```bash
npm access set mfa=publish @openwaggle/memory-obsidian
npm deprecate @openwaggle/memory-obsidian@0.0.0-bootstrap.0 "Namespace bootstrap placeholder; use a released version."
```

`mfa=publish` means a person must confirm every manual publish with 2FA, and no automation token
can publish. Trusted publishing from the workflow still works.

### 4. Trust the release workflow

```bash
npm trust github @openwaggle/memory-obsidian \
  --file release.yml \
  --repository OpenWaggle/openwaggle-memory-obsidian \
  --environment npm \
  --allow-publish \
  --yes
npm trust list @openwaggle/memory-obsidian
```

`npm trust list` should show one GitHub configuration: repository
`OpenWaggle/openwaggle-memory-obsidian`, workflow `release.yml`, environment `npm`. npm keeps one
configuration per package. To change it, find its ID with `npm trust list`, remove it with
`npm trust revoke @openwaggle/memory-obsidian --id <id>`, and run `npm trust github` again.

### 5. Create the GitHub `npm` environment

The workflow's job runs in the `npm` environment, and npm only trusts a run from it. The
environment allows release tags (`v*.*.*`), and `main` so the workflow can be run again by hand.

```bash
repo=OpenWaggle/openwaggle-memory-obsidian
gh api --method PUT "repos/$repo/environments/npm" --input - <<'JSON'
{ "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true } }
JSON
gh api --method POST "repos/$repo/environments/npm/deployment-branch-policies" \
  -f name='v*.*.*' -f type=tag
gh api --method POST "repos/$repo/environments/npm/deployment-branch-policies" \
  -f name=main -f type=branch
gh api "repos/$repo/environments/npm/deployment-branch-policies"
```

The environment needs no secrets.

### 6. Optional: only admins may create release tags

Anyone who can push a `v*.*.*` tag can publish. To keep that to admins:

```bash
gh api --method POST "repos/OpenWaggle/openwaggle-memory-obsidian/rulesets" --input - <<'JSON'
{
  "name": "Release tags",
  "target": "tag",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["refs/tags/v*.*.*"], "exclude": [] } },
  "rules": [{ "type": "creation" }, { "type": "update" }, { "type": "deletion" }],
  "bypass_actors": [{ "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" }]
}
JSON
```

## Each release

1. On a branch, set the new version in both `package.json` and `openwaggle.extension.json`, and
   add a `## X.Y.Z` section at the top of `CHANGELOG.md`. Users read it, so say what changed for
   them in plain words.
2. Run `bun run check`, open a pull request, and merge it into `main` once CI passes.
3. Tag the merged commit and push the tag:

   ```bash
   git switch main
   git pull --ff-only
   git tag -a v0.1.0 -m "v0.1.0"
   git push origin v0.1.0
   ```

The workflow then runs three jobs, so the job that installs and runs the project's dependencies
can neither publish nor write to the repository:

1. **Check and pack** (read access only): refuses a tag that isn't `vX.Y.Z` or isn't on `main`,
   or that differs from the version in `package.json` or the manifest. It installs with
   `--frozen-lockfile`, runs `bun run check`, packs the tarball, records its sha256, and takes the
   version's `CHANGELOG.md` section as the release notes.
2. **Publish** (the `npm` environment, `id-token: write`): installs nothing of the project. It
   installs npm 11.18.0, checks the tarball against the recorded sha256, and runs
   `npm publish <tarball> --provenance --access public --ignore-scripts`.
3. **Create the GitHub release** (`contents: write`): with the notes from step 1.

If a run fails after it published, run it again: **Actions > Release > Run workflow**, with the tag,
such as `v0.1.0`. It skips a version npm already has and a release that already exists.

After the first release, check that `latest` points at it and that it has provenance:

```bash
npm view @openwaggle/memory-obsidian dist-tags
npm view @openwaggle/memory-obsidian@0.1.0 dist.attestations
```

OpenWaggle's extension list finds the package by its `openwaggle-extension` keyword within a few
hours, and shows it as **By OpenWaggle**.
