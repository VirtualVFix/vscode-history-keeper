# History Keeper releases
**Project files**:

> [CHANGELOG.md](../CHANGELOG.md): the changes of each version, and the Unreleased section the release workflow reads
> [ci.yml](../.github/workflows/ci.yml): checks every push to `main` and every pull request
> [release.yml](../.github/workflows/release.yml): bumps the version and publishes a release
> [ci-integration.mjs](../scripts/ci-integration.mjs): runs the integration tests with a time limit per attempt, and reruns once after a file watcher crash on 1.81.0
> [release-changelog.mjs](../scripts/release-changelog.mjs): turns Unreleased into the new version and writes the release notes
> [release-github.mjs](../scripts/release-github.mjs): records the `.vsix` digest, checks an earlier attempt's tag and makes the GitHub Release hold the recorded `.vsix` and the notes of `release-notes.md`

How History Keeper is checked, versioned and released. Two GitHub Actions workflows do the work. CI runs on every push to `main` and every pull request. The release workflow runs only when you start it, runs CI first, and is the only thing that changes the version.

## Links
- [Publishing extensions](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)
- [Marketplace publisher management](https://marketplace.visualstudio.com/manage)
- [History Keeper on GitHub](https://github.com/VirtualVFix/vscode-history-keeper)

## CI
`ci.yml` has two jobs. Both run on macOS, because the integration tests open a real VS Code window.

`check` runs these steps:

1. `npm ci`, `npm run typecheck`, `npm run lint`
2. `npm run test:unit`
3. The identity check, see below
4. `npm run package`, with the `.vsix` kept as the `vsix` artifact of the run

`integration` runs one job on the newest VS Code (`stable`) and one on `1.81.0`, the oldest version History Keeper supports. Each job runs `npm run test:integration`. The `stable` job must pass: when it fails, the workflow fails and blocks a release. One failing doesn't cancel the other, so each result shows. Each run covers all three test setups: the multi-root workspace, the single folder and the empty window with no folder.

The job starts the tests through `scripts/ci-integration.mjs`, which runs `npm run test:integration` for one VS Code version. Each attempt has a time limit of 15 minutes. Normal runs take 3 to 7 minutes. A run that hits the limit froze, so the script kills it with VS Code and all its helper processes, and the run fails. The job has a 40-minute timeout as a backstop, in case the script itself hangs.

On `1.81.0` only, the script runs the tests once more when an attempt failed or froze and VS Code's own log shows that its file watcher process crashed. It reruns only once. VS Code 1.81's file watcher crashes now and then on GitHub's macOS runners, and the watcher tests then wait for events that never come. The `stable` run never reruns, because a failure there is a real one. A failure without the crash fails at once.

A rerun shows as a warning on the run, in its summary, and the warning names the crash. The last line of the log says how many attempts ran and how each ended. A warning with a green result means the rerun passed, and nothing needs doing. Repeated warnings mean the 1.81 file watcher problem is getting worse, and they are worth a look.

The `1.81.0` job reports but doesn't block a release. When it fails, the job shows as failed, a warning in the run's summary names `integration (1.81.0)` and points at the local check, and the workflow still succeeds, so the release goes on. The reason: on GitHub's macOS runners both attempts on 1.81.0 froze after a file watcher crash, in release runs and with the code of 0.1.0 alike, while the same tests pass on 1.81.0 on a local machine. So before each release the maintainer runs `npm run test:integration -- --code-version 1.81.0` locally and records the result. This reverses, for this repo, the part of the Task Bar audit's V-01 that made the 1.81.0 result required in CI.

Every action in both workflows is pinned to a full commit SHA, with its version in a comment.

## Identity check
The identity check runs on pushes to `main` and in the release workflow, which calls CI. It doesn't run on pull requests. Pull requests skip it because their commits belong to the contributor.

It fails when:

- an author or committer is not the owner's no-reply address
- a commit message has an AI attribution line
- a tracked file holds an email address

`package-lock.json` is left out of the address search, because the registry metadata in it can hold third-party addresses of package authors and maintainers. A match prints as file and line only, never the value, because the log is public and the file and line are enough to find it.

## Artifacts
- `vsix` comes from CI. It is the `.vsix` of the commit CI ran on, so it has the version before the bump. It shows that the package builds, and it isn't what a release ships.
- `release-vsix` comes from the release workflow's build job. It is the release candidate: built after the bump, so it has the new version. A dry run produces it. The release and publish jobs use this file, and the GitHub Release gets it.
- `release-files` holds `package.json`, `package-lock.json`, `CHANGELOG.md`, the release notes and `release-asset.json`, all after the bump. The release job commits the first three. `release-asset.json` records the name and the SHA-256 of the built `.vsix`, and the job summary of the build prints both. The release job checks the `.vsix` it publishes against this record.

To check the package contents locally, run `npx vsce ls`. It lists only `dist/extension.js`, `package.json`, `README.md`, `CHANGELOG.md`, `LICENSE`, `ThirdPartyNotices.txt` and `images/icon.png`. `.vscodeignore` is an allowlist: it leaves out everything, then names these files, so a stray local file never ships.

## Changelog
Every change that users or maintainers notice gets a line under `## Unreleased` in `CHANGELOG.md`, in the same commit as the change. Add the heading when it isn't there. The release workflow refuses to run when the section is missing or empty, so every release has notes.

`scripts/release-changelog.mjs <version> <notes-file>` does the work during a release:

- It finds the `## Unreleased` heading and takes everything up to the next `## ` heading as the release notes.
- It renames the heading to `## <version>` and writes the notes to the file you name.
- It stops with an error when there is no Unreleased heading, when the section is empty, or when a `## <version>` heading exists already.

## Cutting a release
1. Check that CI is green on `main` and that `## Unreleased` lists everything in the release.
2. Open Actions > Release > Run workflow, on `main`. The workflow stops when it runs from another branch.
3. Pick the bump: `patch` for fixes, `minor` for new features or changed settings, `major` for breaking changes after 1.0. `package.json` starts at 0.0.0, so the first release uses `minor`, which gives 0.1.0. A `patch` would give 0.0.1.
4. Leave Publish off until the Marketplace setup below is done. Turn Dry run on to try the workflow without pushing anything.

The workflow has four jobs:

1. `ci` runs `ci.yml`. The next jobs wait for it.
2. `build` has read access only. It stops when the run isn't on `main`. It checks out the commit CI tested, not whatever `main` points to by now, and checks that `HEAD` is that commit. Then it runs `npm ci` and `npm version <bump>`, moves `## Unreleased` into the new version with `release-changelog.mjs`, builds `vscode-history-keeper-<version>.vsix`, records its name and SHA-256 in `release-asset.json` with `scripts/release-github.mjs record`, and uploads `release-vsix` and `release-files`. The job summary names the tested commit, the parent of the bump and the recorded name and digest.
3. `release` is the only job that can write, and a dry run skips it. It runs no npm, so no package script sees the token. It checks that the `.vsix` and `package.json` both have the new version and that only the three files differ from the tested commit. In `package.json` and `package-lock.json` only the version fields may change: any other difference from the tested commit stops the job before the commit. `release-github.mjs check-tag` checks that the `.vsix` is the recorded one and, when the tag already exists, that the tag is ours, see below. The job then commits `Release <version>` as Mr.ToxFox with the owner's no-reply address, tags `v<version>`, pushes both, and runs `release-github.mjs github-release`. That creates the GitHub Release `v<version>` as a draft with the notes and no files, uploads the `.vsix`, checks the uploaded file against the record and only then publishes the release.
4. `publish` runs only with Publish on and no dry run. It installs the locked `vsce` with `npm ci --ignore-scripts`, downloads `release-vsix` and publishes it to the VS Code Marketplace with `npm exec --no -- vsce publish`, which never downloads a tool from the registry.

A dry run ends after the `build` job. Its `.vsix` is the `release-vsix` artifact of the run, with the new version, and the notes are in the run's summary. Only one release run goes at a time.

The commit and the tag go in one atomic push, `git push --atomic origin HEAD:refs/heads/main refs/tags/v<version>`, with no force. When `main` has moved since CI ran, the push is refused and no tag is created. Neither main nor the tag changes, and you start the release again from the new `main`.

## Retrying a failed release
When the GitHub Release step fails after the push, `main` and the tag are already in place. Re-run the failed jobs of the failed run from the run's page. Don't start a new release run, because it would bump the version again.

The re-run first runs `scripts/release-github.mjs check-tag`. The `.vsix` must be the one the build recorded in `release-asset.json`, name and SHA-256. When tag `v<version>` already exists, it must also be ours:

- Its commit sits right on top of the tested commit.
- It differs from the tested commit only in `package.json`, `package-lock.json` and `CHANGELOG.md`.
- Those three files are, byte for byte, the files the build made. So the version and the `CHANGELOG.md` section are the intended bump, and nothing else came along.

When all of that holds, the push is skipped. Anything else stops the run with a message, and nothing is changed.

Then `scripts/release-github.mjs github-release` finishes the GitHub Release, step by step:

1. When there is no release, it creates a draft release with the notes and no files.
2. When the release exists, it compares the release's notes with `release-notes.md`, ignoring one trailing newline. When they differ, it replaces them from the file. A failed replacement fails the job and leaves a draft unpublished.
3. It downloads the recorded asset from the release and compares its SHA-256 with the record.
4. When the asset is missing, incomplete or not the recorded file, it uploads the `.vsix` again with `--clobber` and checks the download again. A second mismatch fails the job.
5. Only then is a draft published, or an existing published release accepted. A published release whose `.vsix` was wrong gets the right one.

So a run that stopped between the upload and the publish leaves a draft that the next re-run completes, and a re-run of the whole workflow also gets to the publish job.

A re-run of the whole workflow builds the `.vsix` again. Its digest can differ from the file an earlier attempt uploaded, even for the same commit. The release then holds a file other than the recorded one, so the script replaces it. Re-running only the failed job reuses the recorded file. Once the publish job has passed, don't re-run the whole workflow: the GitHub Release would get the new file, while the Marketplace keeps the one it already has.

A failed publish job is re-run the same way. `--skip-duplicate` keeps a version that is already on the Marketplace from being an error.

## Marketplace setup
Needed once, before the first run with Publish on:

1. Sign in at [marketplace.visualstudio.com/manage](https://marketplace.visualstudio.com/manage) with a Microsoft account.
2. Use the publisher with the ID `virtualvfix`, and create it first when it doesn't exist. The ID must match `publisher` in `package.json` and can't be changed later.
3. In the publisher's settings, add a Trusted Publishing policy: owner `VirtualVFix`, repository `vscode-history-keeper`, workflow file `release.yml`, no environment. Other plugins under the same publisher have a policy of their own.

The workflow signs in with GitHub's OIDC token (`vsce publish --oidc`), so the repository holds no Marketplace secret. Azure DevOps personal access tokens don't work for this after December 1, 2026. The publish step runs `vsce publish --packagePath <the .vsix> --oidc --skip-duplicate`, so a second run for the same version does nothing.

To publish a version by hand instead, download the `.vsix` from its GitHub Release and upload it on the publisher management page.

## Dependency advisories
Advisories in dev dependencies are handled with `overrides` in `package.json`. They pin `glob`, `serialize-javascript` and `diff` to fixed releases, because mocha and `@vscode/test-cli` ask for older ones.

Two minimatch advisories, GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4, have no fixed release yet, so they stay open upstream. They are dev-only. The lockfile holds several minimatch copies, pulled in by mocha, eslint, typescript-eslint and `vsce`. minimatch only matches glob patterns this project writes itself, in mocha's spec lookup, the test CLI's file list, the lint config and `vsce`'s `.vscodeignore`. None of those patterns comes from outside the repository. The only third-party code in the `.vsix` is `picomatch`, which the build bundles into `dist/extension.js`. Its license text is in `ThirdPartyNotices.txt`, which the `.vsix` ships, and a unit test checks that the notice matches the locked version. These dev-only tools never reach users.

## Undoing a release
- A wrong GitHub Release: delete it on GitHub, delete the tag with `git push origin :refs/tags/v<version>`, then revert the `Release <version>` commit.
- A wrong Marketplace version: publish a fixed version. On the Marketplace a version number can't be reused, and Unpublish hides the whole extension.
