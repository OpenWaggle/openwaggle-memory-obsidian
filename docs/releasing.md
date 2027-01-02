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

Steps 5 to 7 are repository settings; all of them are required before the first release.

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

### 5. Create the GitHub `npm` environment, with a required reviewer

The publish job runs in the `npm` environment, and npm only trusts a run from it. The environment
allows release tags (`v*.*.*`), and `main` so the workflow can be run again by hand, and it waits
for a maintainer to approve each publish. `prevent_self_review` is off so a maintainer may approve a
release they tagged; turn it on once two people can approve.

```bash
repo=OpenWaggle/openwaggle-memory-obsidian
reviewer_id=$(gh api user --jq .id)   # or another maintainer: gh api users/<login> --jq .id
gh api --method PUT "repos/$repo/environments/npm" --input - <<JSON
{
  "wait_timer": 0,
  "prevent_self_review": false,
  "reviewers": [{ "type": "User", "id": $reviewer_id }],
  "deployment_branch_policy": { "protected_branches": false, "custom_branch_policies": true }
}
JSON
gh api --method POST "repos/$repo/environments/npm/deployment-branch-policies" \
  -f name='v*.*.*' -f type=tag
gh api --method POST "repos/$repo/environments/npm/deployment-branch-policies" \
  -f name=main -f type=branch
gh api "repos/$repo/environments/npm" --jq '.protection_rules'
gh api "repos/$repo/environments/npm/deployment-branch-policies"
```

The environment needs no secrets.

### 6. Only admins may create release tags

Required. The workflow file that runs is the one in the tagged commit, so its own "is the tag on
`main`" check is not a guard against someone who can push a tag: they could tag a branch whose
workflow skips it. This ruleset lets only repository admins create, move or delete `v*.*.*` tags.

```bash
repo=OpenWaggle/openwaggle-memory-obsidian
gh api --method POST "repos/$repo/rulesets" --input - <<'JSON'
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

`actor_id` 5 is GitHub's built-in admin repository role.

### 7. `main` takes changes only through a pull request that passes CI

Required. A release tag must be on `main`, so `main` holds only reviewed changes: every change is a
pull request, and CI's `check` job must pass. Force pushes and deletion are refused. Admins keep
an emergency bypass.

```bash
repo=OpenWaggle/openwaggle-memory-obsidian
gh api --method POST "repos/$repo/rulesets" --input - <<'JSON'
{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [{ "context": "check" }]
      }
    }
  ],
  "bypass_actors": [{ "actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always" }]
}
JSON
gh api "repos/$repo/rulesets" --jq '.[] | {name, target, enforcement}'
```

Raise `required_approving_review_count` to 1 once a second maintainer reviews pull requests.

## Each release

1. On a branch, set the new version in both `package.json` and `openwaggle.extension.json`, and
   add a `## X.Y.Z` section at the top of `CHANGELOG.md`. Users read it, so say what changed for
   them in plain words.

   A schema change after 0.1.0 is a new migration appended to `VAULT_MIGRATIONS` in
   `shared/database.ts`, with the next version number. Version 1 and its sha256 pin in
   `tests/database.test.ts` are frozen from the `v0.1.0` tag on, since installed databases then have
   it; until that tag they may still change, with the pin updated on purpose. Never change the
   database's `application_id` (`VAULT_APPLICATION_ID`, which version 1 sets): a database with a
   version but without it is taken for a development build's and built again. Begin each new
   migration with `...versionGuard(<previous version>)`, which fails it unless the file is at the
   version before it (`CHECK (version = <previous version>)`, under a constraint named for the new
   version, `versionGuardName`): a Host that reads `user_version` before taking its write lock could
   otherwise apply it over a file another process has migrated meanwhile. Never copy version 1's
   guard, which checks for version 0. An older release refuses a database whose version is above its
   newest migration, says the extension needs an update, and changes nothing in it.

   A new migration must leave the file usable by the release before it, which may still be
   running: the app and its Session Host each run the extension, and a running release that
   opened the file before the migration keeps working on it until it restarts. So a migration is
   additive: it adds tables, nullable columns or indexes, and never drops, renames or retypes
   what the release before it reads or writes.

   A change to how pages are read, cut into passages or searched raises `INDEX_VERSION` in
   `main/vault-index.ts` instead, which empties the index so it is built again from the vault.
   The same rule holds for it: the release before it may still be running. That release finds
   the higher `INDEX_VERSION`, leaves the index as it is and reports the provider unavailable
   ("built by a newer version … update the extension") until it restarts, rather than emptying
   it, which would have the two builds empty and rebuild it in turn at every operation. So never
   lower `INDEX_VERSION`, and raise it only in a release.
2. Run `bun run check`, open a pull request, and merge it into `main` once CI passes.
3. Tag the merged commit and push the tag (an admin, per step 6):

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
2. **Publish** (the `npm` environment, `id-token: write`): waits until a reviewer approves the
   deployment under **Actions**, and installs nothing of the project. It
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
