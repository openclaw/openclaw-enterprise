# Implementation plan for an automatic OCE patch bump

- **ID** `TASK-0059`
- **Delivery status** Implemented for review. Hosted release checks pending.
- **Owner** OCE release maintainers
- **Authority** [Release OCE](../../docs/release/README.md) and [release flow](../../docs/flows/release-oce.md)
- **Source baseline** `cc22fe8c84a8d3f2f90391b7528129cacab00cf7`

## Problem and Decision

Add a **Bump patch** checkbox to [Release OCE](../../.github/workflows/release-oce.yml).
After approval, one dispatch cuts a release branch from the selected commit,
increments the patch version, tests that commit and publishes it. The run
then opens one ready-for-review PR with the version and changelog for `main`.

Unrelated changes can land on `main` at any time. They stay out of the
release. A maintainer reviews and merges the version PR after publication.
This follows [OpenClaw's stable release order](https://github.com/openclaw/openclaw/blob/f4e3350fe60986651eaabc748256dfff19629942/.agents/skills/release-openclaw-maintainer/references/stable-main-closeout.md).
It replaces the earlier plan to wait for a PR merge before publishing.

## Scope

For example, select `bump_patch=true`, `publish=true`, `images_only=true` and
leave the alias blank. The run prepares `0.1.0` → `0.1.1`. It
verifies the native images, publishes their release SHA tags and moves both
`latest` aliases. It skips Full Integration and creates no version tags, chart,
CLI or GitHub Release. It opens the version PR after both aliases pass verification.

Full releases still require Full Integration, native checks, chart preparation
and CLI verification. Keep standalone workflows, deployment and non-OCE
versions unchanged.

## Contract

- `bump_patch` defaults to `false`. Ordinary dispatches keep their current checks.
- For a bump, require `publish=true`, an empty `recovery_run_id` and a
  `source_sha` equal to the protected `main` workflow SHA at dispatch.
  Rehearsals stay read-only. Later changes to the tip do not invalidate the base.
- Approval covers the base, exact version change, mode and alias. Keep the
  protected workflow at the approved base A. Use R, the one version commit
  directly on A, for all tests, builds, tags and published bytes.
- The branch job needs `contents: write`. After publication, use a short-lived
  [OpenClaw Barnacle token](../../docs/release/configuration.md#overview) with
  `pull-requests: write` for this repository only. The closeout job uses
  `GITHUB_TOKEN` with `actions: read` for release history and `contents: write`
  for the changelog branch. The workflow does not approve or merge PRs.

## Implementation

1. **Approve the change.** In [release admission](../../scripts/ci/release-oce.ts),
   reuse the [CLI check](../../scripts/ci/cli-release.ts) for matching numeric
   `X.Y.Z` versions. Show the base SHA, old and new versions, mode and alias.
   Keep the dispatcher's environment approval and verification. Confirm the
   base remains in protected `main` history.
2. **Cut the release branch.** Give the branch creation job `contents: write`.
   From A, create one commit R that increments only [package.json](../../package.json)
   `version` and [Chart.yaml](../../deploy/helm/openclaw-enterprise/Chart.yaml)
   `version` and `appVersion`. Pass the base and release SHAs to the checks.
   Create one branch per target version. Stop on a competing bump. Never
   rebase, merge in `main`, force-push or write directly to `main`.
3. **Pin the source.** Use `release-patch-<version>` to reserve the patch
   number. Require R as the branch head and A as its sole parent. Rebuild
   the expected tree and compare it to R. Check that A is still in main
   history and that the version on main has not changed. Allow changes to
   other fields in both manifests.
4. **Qualify and publish R.** Record A, R, mode, alias and the producer run ID
   in the source selection job name. Derive the version from A. Use the
   existing [receipts](../../docs/release/receipts.md) to identify artifacts.
   Verify the exact remote branch before publication. A branch name or
   checkbox alone grants no exception to the source checks.

   - [QA Matrix](../../.github/workflows/ci.yml),
     [End2End](../../.github/workflows/end2end.yml) and
     [test checkout](../../.github/actions/select-integration-source/action.yml)
     must test and aggregate R.
   - [Native images](../../scripts/ci/container-release/admission.ts),
     [chart](../../scripts/ci/prepare-release-chart.ts), CLI,
     [registry](../../.github/workflows/release-registry.yml),
     [image publisher](../../.github/workflows/publish-oce-images.yml) and
     [registry checks](../../scripts/ci/release-registry.ts) must use R for
     preparation, qualification, publication and receipts. A full release
     creates its Git tag at R.
   - For recovery and [full release promotion](../../scripts/ci/container-promote.ts),
     check the approved run, its first attempt and the Git tree again. Preserve the original
     bytes for partial publication. Keep image-only releases ineligible for promotion.

5. **Record the release on main.** Only after the selected publisher succeeds,
   find the previous successful publisher in the protected workflow history.
   Use its patch base or image receipt to identify the start of the range.
   Include full and image-only releases. Group first-parent changes through R
   by title prefix. Link each PR once and use commit links for other changes.
   Recheck R and add `CHANGELOG/<version>.md` and the `CHANGELOG.md` index
   in one commit on `release-closeout-<version>` with R as its sole parent.
   Barnacle opens one ready PR from that branch against `main` so checks start
   automatically. Keep the release branch pinned at R. If any step fails,
   finish the PR manually without publishing again. After merge, promotion
   of a full release can verify R from the retained version tag.
6. **Document retry behavior.** Update the release guide, flow and receipts.
   If qualification fails, include the original run ID in the
   retry instructions. Use the recovery input to find the original
   source selection job. Only if publication never started, repeat the selected checks
   from R with fresh approval and the bump off. For partial publication,
   select R with the original recovery run ID, mode and alias. Never
   substitute the latest `main` commit.

## Verification

### Local checks

- Verified with local Git repositories that a bump from `0.1.9` to `0.1.10`
  excludes an unrelated edit in the same manifest on `main`. Changed heads,
  unexpected edits, existing branches and competing version changes stopped
  the release. Verified promotion from the tag after branch deletion.
- Checked workflow conditions for both modes, fresh qualification and
  recovery of the original artifacts. Simulated GitHub responses verified
  the ready PR request and manual recovery after a denied write.
- Verified that the changelog covers only the published range when release
  jobs overlap. A later publication and unrelated changes on `main` stay out
  of the notes. The release commit remains unchanged.

### Hosted checks pending

In an authorized trial of each mode, confirm one approval and a successful
publication before PR creation. Verify native digests, SHA tags and aliases
against the receipts. For a full release, also check the suite marker, chart,
CLI and GitHub Release against R. Confirm that the PR contains the three
version edits and only the two changelog files in the next commit. Check that
CI starts without manual workflow approval and merging does not publish again.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-22 01:32 UTC — Include the changelog in the version PR after publication
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `183b4c3b4c2e315fec8dd026a79c3b6f7a82b914`).
- 2026-12-22 01:29 UTC — Avoid the existing `release` branch when creating a patch branch
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `183b4c3b4c2e315fec8dd026a79c3b6f7a82b914`).
- 2026-12-22 01:27 UTC — Link the shared workflows that verify patch releases.
  (authoring-run/241a2eab-0bec-4a6f-add5-9ca5baa5fab9 - 183b4c3b4c2e315fec8dd026a79c3b6f7a82b914)
- 2026-12-22 01:10 UTC — Open the version PR with OpenClaw Barnacle so CI starts automatically
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `d4865a7077d45867f9adc4c4e6cb6f81ea00b6d6`).
- 2026-12-22 00:48 UTC — Verify the version change with Git and recover the release inputs from the protected run
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `7d117ac3f7c2bf2ee6b1ea83d3008fcbfdc8be07`).
- 2026-12-22 00:44 UTC — Use the built-in Actions token for the version PR after publication
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `5bc96dee9bf9d966dd6f7c46262542082478fc22`).
- 2026-12-21 22:21 UTC — Publish from the release branch and open the version PR afterward
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `c9aa9c4c9cca5d8543fd2104ed0268ad36e14062`).
- 2026-12-21 21:06 UTC — Implemented the single dispatch and verified local release and recovery paths
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `cc22fe8c84a8d3f2f90391b7528129cacab00cf7`).
- 2026-12-21 20:49 UTC — Pin the release branch so unrelated main changes can land
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `cc22fe8c84a8d3f2f90391b7528129cacab00cf7`).
- 2026-12-21 20:21 UTC — Keep the approved run active through PR merge and release
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `cc22fe8c84a8d3f2f90391b7528129cacab00cf7`).
- 2026-12-21 20:02 UTC — Proposed the patch bump for review
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `e3590fd1105df3f3d5c26b6e6a6c6ce12160beca`).
