# Implementation plan for an automatic OCE patch bump

- **ID** `TASK-0059`
- **Delivery status** Implemented for review. Hosted release checks pending.
- **Owner** OCE release maintainers
- **Authority** [Release OCE](../../docs/release/README.md) and [release flow](../../docs/flows/release-oce.md)
- **Source baseline** `cc22fe8c84a8d3f2f90391b7528129cacab00cf7`

## Problem and Decision

Add a **Bump patch** checkbox to [Release OCE](../../.github/workflows/release-oce.yml).
One dispatch selects the release base. After approval, the workflow cuts a
release branch from that exact commit and adds only the patch bump. A maintainer
opens the branch's PR against `main` and merges it under normal review rules.
The same run then tests and publishes the pinned release branch commit.

Unrelated changes can land on `main` during approval or review. They stay out
of the release. The PR merge records the version on `main` and authorizes the
run to continue. No second dispatch or release approval is needed.

## Scope

For example, select `bump_patch=true`, `publish=true`, `images_only=true` and
leave the alias blank. The run prepares `0.1.0` → `0.1.1`. After merge, it
verifies the native images, publishes their release SHA tags and moves both
`latest` aliases. It skips Full Integration and creates no version tags, chart,
CLI or GitHub Release.

Full releases still require Full Integration, native checks, chart preparation
and CLI verification. Keep standalone workflows, deployment and non-OCE
versions unchanged.

## Contract

- `bump_patch` defaults to `false`. Ordinary dispatches keep their current checks.
- For a bump, require `publish=true`, an empty `recovery_run_id` and a
  `source_sha` equal to the protected `main` workflow SHA at dispatch.
  Rehearsals stay read-only. Later changes to the tip do not invalidate the base.
- Approval covers the base, exact version change, mode and alias. Keep three
  commits distinct throughout the [release flow](../../docs/flows/release-oce.md).

| Commit                | Example                                    | Purpose                                         |
| --------------------- | ------------------------------------------ | ----------------------------------------------- |
| Dispatch base         | A                                          | Pins the approved code and trusted workflow.    |
| Release commit        | R = A plus the version bump                | Pins tests, builds, tags and published bytes.   |
| Squash commit on main | M = A plus unrelated change B and the bump | Proves the version PR merged. B stays out of R. |

## Implementation

1. **Approve the change.** In [release admission](../../scripts/ci/release-oce.ts),
   reuse the [CLI check](../../scripts/ci/cli-release.ts) for matching numeric
   `X.Y.Z` versions. Show the base SHA, old and new versions, mode and alias.
   Keep the dispatcher's environment approval and verification. Confirm the
   base remains in protected `main` history.
2. **Cut the release branch.** Give the branch creation job `contents: write`.
   From A, create one commit R that increments only [package.json](../../package.json)
   `version` and [Chart.yaml](../../deploy/helm/openclaw-enterprise/Chart.yaml)
   `version` and `appVersion`. Save its SHA and expected tree before review.
   Create one branch per target version. Stop on a competing bump. Never
   rebase, merge in `main`, force-push or write directly to `main`.
3. **Wait for the version PR.** Show the compare link and four-hour deadline
   in the completed job's summary. The default Actions token cannot open PRs
   here, so the maintainer opens a ready-for-review PR. A read-only job polls
   for the same repository, branch, head R and `main` target, then pins the PR
   number. Waiting uses a runner and leaves the publication lock free. Stop on
   a changed head or target, closure without merge, cancellation or timeout.
   A late merge cannot restart the run.
4. **Verify the merge.** Require GitHub to report that the pinned PR merged
   with head R and commit M in protected `main` history. Require M's sole
   parent to equal A or descend from A. Applying the approved version edits
   to that parent must produce M's exact tree. Allow unrelated changes,
   including other fields in the same files. Stop if the starting version
   changed or the merge introduced extra edits. Verify R has A as its sole
   parent and exactly the approved tree.
5. **Continue automatically from R.** Each job that needs the source must
   fetch `refs/pull/<number>/head` and verify R even after branch deletion. Fail
   closed if it is unavailable. Expose R as the single release source and
   check the new version and full release destinations before building.
   Keep release tooling at A. Require successful source verification even
   for jobs using `!cancelled()`.
6. **Enforce the source at each boundary.** A squash merge can leave R outside
   `main` history. Only a verified bump may use this exception. Bind A, R, M,
   PR number, version, mode and alias to the original run and attempt in the
   [release evidence](../../docs/release/receipts.md) before starting checks.
   Recheck it before publication. A branch name or checkbox alone grants no
   exception.

   - [QA Matrix](../../.github/workflows/qa-matrix-full.yml),
     [End2End](../../.github/workflows/end2end-full.yml) and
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
     verify the original bump evidence and source again. Preserve the original
     bytes for partial publication. Keep image-only releases ineligible for promotion.

7. **Document retry behavior.** Update the release guide, flow and receipts.
   If qualification fails after merge, include the original run ID in the
   retry instructions. Use the existing recovery input to find the verified
   bump record. Only if publication never started, repeat the selected checks
   from R with fresh approval and the bump off. For partial publication,
   select R with the original recovery run ID, mode and alias. Never
   substitute M or the latest `main` commit.

## Verification

Local verification passed on the implementation branch. The focused release,
promotion, container, CLI and workflow checks passed 70 tests. The opt-in
registry test was skipped. TypeScript, lint, CI selection, workflow checks
and the documentation build passed. No public release ran.

### Local checks

- Extend [release tests](../../tests/integration/release-oce.test.ts) with a
  real Git history. Cut R from A, land B on `main`, squash the version PR,
  delete its branch and advance `main` again. Verify R contains `0.1.10` after
  a `0.1.9` bump and excludes B. Check that unrelated edits to the manifests
  survive on `main` without entering R.
- Reject a competing version, replaced PR head, extra bump edits, missing
  evidence and invalid recovery. Check cancellation, timeout and late merge.
  Run the CLI, container and Full Integration selection checks, CI selection
  audit and workflow lint. Keep ordinary releases restricted to approved history.

### Hosted checks pending

- In an authorized trial of each mode, confirm one dispatch, one approval and
  one run ID across the merge. Verify no release build or publication before
  merge. Check native digests, SHA tags and aliases against the receipts. For
  a full release also check the suite marker, chart, CLI and GitHub Release
  against R. Confirm recovery preserves both digests.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 21:06 UTC — Implemented the single dispatch and verified local release and recovery paths
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `cc22fe8c84a8d3f2f90391b7528129cacab00cf7`).
- 2026-12-21 20:49 UTC — Pin the release branch so unrelated main changes can land
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `cc22fe8c84a8d3f2f90391b7528129cacab00cf7`).
- 2026-12-21 20:21 UTC — Keep the approved run active through PR merge and release
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `cc22fe8c84a8d3f2f90391b7528129cacab00cf7`).
- 2026-12-21 20:02 UTC — Proposed the patch bump for review
  (`01a299dc-cd26-79c2-8971-4e873a38258c`, `e3590fd1105df3f3d5c26b6e6a6c6ce12160beca`).
