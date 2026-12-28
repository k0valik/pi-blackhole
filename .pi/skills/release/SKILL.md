---
name: release
description: Prepare and publish a pi-blackhole release from dev. Use when the user asks to release, cut a version, bump the package, tag a release, or publish the current dev branch. Covers release notes, validation, the main merge, the version tag, and syncing dev back to the release commit.
---

# pi-blackhole release workflow

Releases are cut from `dev`; `main` is the published release branch. Work in a clean
worktree on `dev` (the integration worktree may be
`/home/k0valik/projects/pi-blackhole-dev`), never in an active feature-branch checkout.

## 1. Choose the version

Read the current version from `package.json` and the previous release from
`CHANGELOG.md`. Default to a **patch bump** for fixes and small internal changes.
Use a minor bump for backward-compatible features and a major bump only for
breaking changes. Confirm the version and scope with the user before publishing.

## 2. Prepare the release on dev

1. Fetch remotes and confirm `dev` is clean and current. Review all changes since
   the previous release; ensure every substantial change has a `CHANGELOG.md`
   entry under `## [Unreleased]`.
2. Add a separator below the empty Unreleased section and finalize it as
   `## [X.Y.Z] - YYYY-MM-DD`, using the current date.
3. Rotate the README `## ✨ What's new` section: link the new version's changelog
   anchor (`#xyz---yyyy-mm-dd`, without dots in the version) and summarize the
   release's user-facing changes. Keep any maintainer/development note intact.
4. Bump `package.json` to the exact release version. Keep the lockfile consistent
   if the package manager requires it.
5. Commit the preparation as `chore(release): prepare X.Y.Z`. Keep unrelated
   implementation commits separate.

## 3. Validate before publishing

Run from the release worktree, with pnpm only:

```bash
pnpm check
pnpm build
pnpm test
```

Also verify the publish artifact. CI runs `npm pack --dry-run --json
--ignore-scripts | node scripts/check-tarball.mjs`; if shell policy blocks npm,
use `pnpm pack --pack-destination /tmp` and inspect the resulting tarball for
`dist/index.js`, `scripts/prepare.mjs`, `package.json`, README, and CHANGELOG.
Do not publish with failing checks or missing package artifacts.

## 4. Merge to main and tag

Push `dev`, then merge it into `main` with a non-fast-forward release merge so the
release remains visible in history:

```bash
git push origin dev
git switch main
git merge --ff-only origin/main
git merge --no-ff dev -m "Merge branch 'dev' (X.Y.Z)"
```

Create and push an annotated tag; pushing the tag triggers the npm trusted-publish
workflow:

```bash
git tag -a vX.Y.Z -m "X.Y.Z"
git push origin main
git push origin vX.Y.Z
```

Check the GitHub Actions publish workflow once to confirm that the tag triggered
it. npm publication is staged and requires the maintainer's manual approval, so
there is no need to poll the run. Report the workflow/package URL and let the
user approve publication. If the workflow was not triggered, investigate that
before proceeding; if the staged publication later fails, fix/re-run the workflow
rather than moving the tag blindly.

## 5. Sync dev back to the release

Fast-forward `dev` to the exact release commit (no extra merge commit), then push:

```bash
git switch dev
git merge --ff-only main
git push origin dev
```

Finish with a clean worktree and `dev`, `main`, and `vX.Y.Z` pointing at the same
release merge commit. New work starts from this synchronized `dev`.
