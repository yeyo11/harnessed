# Releasing `@yeyo11/harnessed`

The package is published by `.github/workflows/release.yml` when a version tag is pushed. It uses
npm Trusted Publishing: GitHub Actions proves its identity to npm with an OpenID Connect token, so no
npm token is stored in the repository, and npm records a provenance statement linking the package to
the commit and workflow that built it. Nothing in this repository publishes by itself until the owner
does the one-time setup below.

## One-time setup (owner)

1. **Create the package name on npm.** A Trusted Publisher can only be attached to an existing
   package. The scope `@yeyo11` must belong to your npm account. Publish a first version by hand
   (`npm publish --access public` from a clean checkout of the tagged commit, with your own login and
   two-factor authentication), or, if the npm settings allow it, add the trusted publisher to the
   package once it exists.
2. **Add the trusted publisher.** On npmjs.com open the package → Settings → Trusted Publisher →
   GitHub Actions, and enter exactly:
   - Organization or user: `yeyo11`
   - Repository: `harnessed`
   - Workflow filename: `release.yml`
   - Environment name: `npm`

   The workflow filename and the environment must match the file and the `environment:` in it, or
   npm rejects the publish.
3. **Create the GitHub environment.** Repository → Settings → Environments → New environment named
   `npm`. Add yourself under "Required reviewers" so no tag publishes without your approval, and
   restrict "Deployment branches and tags" to the `v*` tags.
4. **Tighten the package.** On npmjs.com, package → Settings → Publishing access: choose "Require
   two-factor authentication and disallow tokens", so the only way to publish is the workflow.
5. **Protect the tags.** Repository → Settings → Rules → Rulesets: a tag ruleset for `v*` that
   restricts creation and blocks deletion and updates, so a published version's tag cannot move.
6. **Check the pinned actions.** The workflows pin third-party actions by commit SHA. The SHAs were
   written without network access, so confirm each one points to the tag in its comment before the
   first release:

   ```sh
   gh api repos/actions/checkout/git/ref/tags/v4.2.2 --jq .object.sha
   gh api repos/actions/setup-node/git/ref/tags/v4.4.0 --jq .object.sha
   ```

   (An annotated tag returns the tag object: follow it with `gh api repos/<repo>/git/tags/<sha>
   --jq .object.sha`.) The same two SHAs appear in `.github/workflows/ci.yml`,
   `.github/workflows/release.yml` and `action/action.yml`; `action/workflow/harnessed-updates.yml`
   uses the checkout one.

## Releasing a version

1. On `main`, with CI green, set `version` in `package.json` (semver, for example `1.0.0` or
   `1.0.0-rc.1`) and commit it: `chore(release): 1.0.0`.
2. Tag that commit and push the tag:

   ```sh
   git tag v1.0.0
   git push origin v1.0.0
   ```

3. Approve the run in the Actions tab when it waits on the `npm` environment.

The workflow then:

- refuses to go on if the tag is not `v` plus `package.json`'s `version`, if the tagged commit is not
  on `main`, or if npm is older than 11.5.1;
- installs from the lockfile with install scripts off, then runs lint, type check, tests and the build;
- runs `npm publish --provenance --access public`. A tag with a pre-release part (`v1.0.0-rc.1`) is
  published under the `next` dist-tag, so `npm install` does not pick it up.

Check the result: the package page on npmjs.com shows a "Built and signed on GitHub Actions" badge,
and this must work from an empty directory:

```sh
npx @yeyo11/harnessed@1.0.0 --help
npm audit signatures
```

A published version cannot be changed. If it is wrong, publish a fixed one and run
`npm deprecate @yeyo11/harnessed@<bad> "<reason>"`.

## After the first release: the update-pull-request files

The files that open update pull requests have placeholders that only a release can fill:

- `action/workflow/harnessed-updates.yml`: replace `RELEASE_COMMIT_SHA` with the full SHA of a commit
  of this repository that has the action (the release commit or later) and `RELEASE_VERSION` with the
  version just published. Validation of a harness refuses the file until the SHA is real.
- `templates/gitlab-ci/harnessed-updates.yml`: set `HARNESSED_VERSION` to the exact version, and pin
  the `node:22-bookworm` image by digest (`node:22-bookworm@sha256:…`) once you have checked the one
  you use. It is a tag for now.

The library's copy of the workflow is the one teams install, so update it there too.

## What the repository's CI checks on every pull request

`.github/workflows/ci.yml` runs lint, type check, tests and the build on Node 22 and 24, then packs
the package and runs `harnessed --help` from the tarball with `npm exec`, which is what `npx` does
for the published package.
