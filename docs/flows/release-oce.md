---
created: "2026-11-24"
updated: "2026-12-27 18:12"
last_updated_session: "authoring-run/50e6cfd2-74ec-4ddb-99af-38cee62815d6"
---

# OpenClaw Enterprise release flow

## Overview

A maintainer dispatches **Release OCE** on protected `main`. The default
rehearsal qualifies the images, Helm chart, and CLI from one commit. A full
publication verifies all four outputs before moving the selected image alias.
Image-only publication runs the native image checks and skips Full Integration.
With `bump_patch=true`, the same run publishes from a pinned release branch
commit and then opens one PR for the version and changelog. Unrelated merges
stay out of the release and its notes.

## Entry Points

- `.github/workflows/release-oce.yml:jobs.validate` requires only the 40-character source SHA.
  The image alias, publication choices, `bump_patch` and recovery run ID are optional.
- `scripts/ci/full-integration-preflight.ts:validateTeamApproval` verifies
  the protected environment, reviewer team, and dispatcher's approval.

## Flow

```mermaid
graph TD
  Gate["Verify dispatch and source"] --> Approval["Approve release run"]
  Approval -->|patch bump| Branch["Commit the version change"]
  Branch --> Source["Select the release commit"]
  Approval -->|existing source or retry| Source
  Source -->|full| Tests["Call CI for Full Integration"]
  Tests --> Suites["QA Matrix and End2End"]
  Source -->|full| Build["Native images, chart and CLI"]
  Suites --> Check["Verify qualification and prepared bytes"]
  Build --> Check
  Approval -->|full release recovery| Lock
  Check -->|rehearsal| End["Check destinations and report artifacts"]
  Check -->|publish| Lock["Acquire shared publication lock"]
  Lock --> Recheck["Verify original evidence and destinations"]
  Recheck --> Image["Publish immutable images"]
  Image --> Chart["Verify and publish chart"]
  Chart --> CLI["Verify and publish GitHub Release"]
  CLI --> Alias["Update selected image aliases"]
  Source -->|images only| Native["Build and test both native images"]
  Native --> ImageLock["Acquire shared publication lock"]
  Approval -->|image-only recovery| ImageLock
  ImageLock --> Sha["Verify both immutable source tags"]
  Sha --> Alias
  Alias -->|patch release| Notes["Add the changelog on a separate branch"]
  Notes --> PR["Open one PR against main"]
```

## Execution Trace

### 1. Bind approval to the reviewed release

`.github/workflows/release-oce.yml:jobs.validate` normally requires the
selected source commit to be the protected workflow commit or one of its
ancestors. A new patch bump requires the workflow commit itself as the base,
`publish=true` and no recovery run ID. The summary identifies the source,
version change, alias and publication mode before approval.
`scripts/ci/full-integration-preflight.ts:validateTeamApproval`
checks the dispatcher against the approval history of the release run.

### 2. Pin the release source

After approval, `scripts/ci/release-patch-git.ts:createPatch` creates
`release-patch-<version>` with one commit on the approved base. It changes
only the root package version and the chart's `version` and `appVersion`.
An existing branch for that version stops a new bump.

The protected workflow passes the approved base and pinned release SHA to
the release jobs. `scripts/ci/release-source.ts:verifyReleaseSource` checks
that the live release branch points to that SHA. The approved base must be
the commit's only parent. The entire Git tree must match the result of
applying the expected version change to that base. Unrelated merges on
`main` stay out of the release. A competing version change stops the run.

`.github/workflows/release-oce.yml:jobs.source` records the base, release SHA,
mode, alias and producer run ID in the [job name](../release/receipts.md#patch-release-source).
Recovery and promotion use that selection to identify the source. Promotion
checks the version tag so it can verify the commit after branch deletion.

<a id="2-qualify-one-set-of-artifacts"></a>

### 3. Qualify one set of artifacts

`.github/workflows/release-oce.yml:jobs.integration` calls `ci.yml` directly
with `request=full-integ`, `lane=all` and the selected commit as `source_sha`.
For a patch release, it also passes the approved base as `patch_base`.
The trusted workflow reads the [Full Integration selection](../testing/ci/full-integration.md#scenarios)
at that commit. Each test job uses that source's helpers.
`.github/workflows/ci.yml:jobs.full-aggregate` checks the QA Matrix and
End2End results in this attempt. A scheduled result or coverage marker
cannot qualify a release.
`scripts/ci/release-oce.ts:validateQualification` requires evidence that the
full aggregate passed for that source in this release run and attempt. The
qualification record identifies the protected workflow commit separately
from the source under test.

`scripts/ci/container-release/oci.ts:assemble` joins the natively tested
controller and runtime exports into two Linux AMD64/ARM64 indexes. Their
digests identify the exact images for the packaged chart.
`scripts/ci/cli-release.ts:packageCli` builds and verifies four OCC binaries.
Artifacts in Actions preserve the prepared bytes for publication and recovery.
The qualification job saves `release.json` in
`qualified-release-<run-id>-1`. A rehearsal checks registry and CLI
destinations with read permissions, then ends.

### 4. Verify each public write

`.github/workflows/release-oce-publish.yml:jobs.immutable` calls
**Publish OCE images** to write and verify the immutable source and version
tags from the qualified archives. Chart publication uses those image digests.
`scripts/ci/cli-release.ts:publish` runs after chart verification. The caller holds the shared
`enterprise-container-publish` lock from its evidence checks through both
alias updates. Keep external writers off these tags during the release. Package jobs can write
GHCR packages. The CLI publisher can write repository contents. It verifies
the release tag, uploads missing draft assets, and compares the downloaded
files to the prepared binaries and checksum file before publishing the draft.
Release OCE also downloads the five public assets without credentials.
The release calls the image publisher again to update the aliases.
`scripts/ci/release-registry.ts:advanceReleaseAliases` verifies each alias
against its recorded prior digest or the intended release digest before moving it.

With `images_only=true`, the caller requires `publish=true`.
It skips Full Integration, chart and CLI preparation, and
release qualification. `.github/workflows/release-oce.yml:jobs.publish-images`
calls the same image publisher under the shared publication lock. It records
the previous alias digests, verifies both source tags, then moves both aliases.
The `container-publication-<run-id>-1` receipt identifies the two published images. The full release
version tags, chart, CLI binaries, and GitHub Release belong to the qualified path.

### 5. Prepare the changelog and open the PR

For full and image-only patches, `.github/workflows/release-oce.yml:jobs.closeout`
uses the previous successful **Release OCE** publication as the starting point.
It reads the [source selection job or image receipt](../release/receipts.md#patch-release-source)
and follows first-parent Git history after that release through the pinned SHA.

`scripts/ci/release-changelog.ts:renderChangelog` selects changes that affect
operators. Image-only notes exclude chart-only and CLI-only changes. The
renderer uses PR details only when the repository and merge SHA match.
If PR lookup is unavailable, the renderer uses Git titles and authors.
It keeps the PR link if only one change cites the number. For repeated
references, it links each commit by SHA and counts it as a direct commit.
If the PR is missing (HTTP 404) or does not match, the renderer uses a
commit link even for a single reference.

`scripts/ci/release-changelog-llm.ts:draftNarrative` makes at most one
OpenAI Responses API request with high reasoning effort, `store: false` and no
tools. It reads the [editorial rules](../../.agents/skills/oce-changelog/references/editorial.md)
from the trusted workflow checkout and uses the
[configured model](../release/configuration.md#overview).
It sends public commit or PR titles, verified PR summaries and short excerpts
from guide additions still present at the release SHA. The model drafts **Highlights**,
**Changes** and **Fixes**. It includes **Before upgrading** only when the
cited guide excerpts mention upgrades, migration or breaking changes.

The workflow rejects unsafe text, unknown source IDs and incomplete coverage.
If the model, key or editorial rules are missing, the workflow groups changes
by commit type under **Changes** and **Fixes**. It does the same for oversized input, incomplete
output, API errors, timeouts and validation failures. The PR and
job summary flag this fallback. The workflow generates all links, counts
and contributor credits in either case.

`scripts/ci/release-patch-git.ts:createCloseout` adds the index (`CHANGELOG.md`),
operator notes (`CHANGELOG/<version>.md`) and complete record
(`CHANGELOG/records/<version>.md`) in one commit on `release-closeout-<version>`.
The record retains internal changes. The release SHA stays pinned.

[OpenClaw Barnacle](../release/configuration.md#overview) opens one PR to `main`.
Maintainers verify claims and upgrade steps before merging. If the PR is missing,
[recover it](../release/README.md#recover-a-missing-changelog-pr) without publishing again.

### 6. Retry or recover a release

For a [patch retry](../release/README.md#retry-a-patch-release), the new
dispatch supplies the release branch SHA and the original run ID. It requires
the same branch head, mode and alias. A failed qualification before publication
requires fresh checks and produces new artifacts. Once publication starts,
recovery must reuse the original bytes.

`scripts/ci/release-oce.ts:verifyProducer` checks the producer for a fresh recovery dispatch with the
original publish run ID. The recovery workflow runs at the protected `main`
commit selected for recovery. It checks the original producer's workflow SHA,
source SHA, approval, full-suite result and artifact evidence. An ordinary
source must remain in `main` history. A verified patch can use the release commit
outside that history. Recovery verifies completed steps and stops at a
conflicting immutable object or an alias that another release has moved. Each
registry or GitHub write can succeed before the next one fails.

For image-only recovery, `recovery_run_id` identifies the original image-only
publish run. The workflow verifies the original preparation and approval,
then uses the retained native image archives. It checks each alias against
its recorded previous digest or the intended image digest. A conflict stops
publication. Full release recovery requires the original full-suite
qualification record.

## Debugging and Verification

- For a patch failure, compare the release branch head and its only parent
  with the release SHA and base in the source selection job name. Check the
  publication receipts to determine whether to recover the release or the changelog PR.
- For an ordinary admission failure, check whether the selected source belongs to the
  protected workflow commit's history. For a qualification failure, inspect
  that run's environment review and full-suite aggregate for the source SHA.
- For a partial full release, inspect the protected jobs and compare registry
  digests, the Git tag target, and the five release assets with the original
  preparation evidence. Follow [release recovery](../release/README.md#recover-a-partial-release).
- For a partial image-only publication, compare both source tags and aliases
  with the original image evidence. Follow [image-only recovery](../release/README.md#recover-an-image-only-publication).
- Staging qualification and Docker Hub promotion have separate entry points
  and evidence.

## Related docs

- [Release OpenClaw Enterprise](../release/README.md)
- [Container publication](container-publication.md)
- [OCC CLI publication](cli-publication.md)
- [Full Integration coverage](../testing/ci/full-integration.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-27 18:12: Distinguish unavailable PR lookups from missing or mismatched PRs. (authoring-run/50e6cfd2-74ec-4ddb-99af-38cee62815d6 - 04a6429306ffa6ecf212d217cf5885e6d1be894e)

- 2026-12-27 17:53: Explain how the changelog links commits that cite the same PR when lookup fails. (authoring-run/612114ed-b498-4a49-837e-679ce45bf103 - dd119d393f5d8bbda5feb81c2704539bf9b2c86f)

- 2026-12-22 11:07: Share editorial rules with the changelog skill and configure the model for high reasoning effort. (authoring-run/29494c1a-1fc0-450e-9238-43d60e7e91e2 - 7211efd41ced65ac9eab15a03b8614689f80158c)

- 2026-12-22 10:53: Describe the model request, source checks and fallback for release notes. (authoring-run/0f94b0cb-db19-4249-85a4-40b650fa349a - 16796d92e39931ffa392c073eeeb55aa75b94ccb)

- 2026-12-22 10:31: Describe operator highlights and the complete change record in the version PR. (authoring-run/e60678e1-90ef-4253-aa37-ea54c63d7fa4 - fa1c14ff8935e546bbe9e6d102fcfb1551fadb75)

- 2026-12-21 17:38: Trace the changelog range and the PR branch after patch publication. (authoring-run/b1a39efc-e2d3-4c49-862a-22351aa51c52 - 183b4c3b4c2e315fec8dd026a79c3b6f7a82b914)

- 2026-12-21 17:29: Use a flat patch branch name so the existing `release` branch can stay in place. (authoring-run/710b1909-394a-43fc-b312-3d82de7dab0c - 183b4c3b4c2e315fec8dd026a79c3b6f7a82b914)

- 2026-12-21 17:24: Trace the selected release commit and patch base through CI. (authoring-run/30882af4-c2ad-4360-be56-6e7699bf5271 - 40c336e49fdcdb545a9cddfb1e29c1f07d941454)

- 2026-12-21 17:09: Open the version PR with OpenClaw Barnacle so checks start automatically. (authoring-run/20a1b5b0-0523-437d-8ee3-c095843fdbe9 - d4865a7077d45867f9adc4c4e6cb6f81ea00b6d6)

- 2026-12-21 16:46: Trace the pinned patch commit and producer through the source selection job. (authoring-run/39594197-9867-4caa-a8ff-0a2c1f5b44c5 - 7d117ac3f7c2bf2ee6b1ea83d3008fcbfdc8be07)

- 2026-12-21 16:43: Use the workflow token for the version PR and explain who starts its checks. (authoring-run/84614e2d-7738-42b6-ad1d-8de6098c1cd0 - e041ac3f0fe0a3f8984b6fc953b5cf7a281371b2)

- 2026-12-21 16:41: Trace the direct CI call for release qualification. (authoring-run/068d54be-a9c9-40e9-936c-41e8f9f3312b - f685b33438913bd95471bef2292daadd0859ed23)

- 2026-12-21 14:19: Open the version PR after publication and document manual PR recovery. (authoring-run/4324e7b3-a89b-46b1-91b6-0dca7d6bdf5c - c9aa9c4c9cca5d8543fd2104ed0268ad36e14062)

- 2026-12-21 13:00: Trace the version PR and release from its pinned branch commit. (authoring-run/c2f9eac8-e348-4533-a9ad-719390cc8ab7 - cc22fe8c84a8d3f2f90391b7528129cacab00cf7)

- 2026-12-17 12:15: Trace the release aggregate across QA Matrix and End2End. (authoring-run/af035b19-61e6-4ab1-a763-24344b032ac3 - 9a37eea1cc32b8af866cb717dff5b294b3afd842)

- 2026-11-30 11:25: Trace the shared image publisher through immutable tags and final aliases. (authoring-run/fbf671d4-c85d-476e-8f47-dd38bba3fe58 - c2fb1e773d579148c35fa33872ddd3dabaf69fd5)

- 2026-11-25 08:15: Document image-only recovery from the original image archives and alias digests. (authoring-run/7c685762-5846-42ed-80aa-4038fc0856b2 - 684a6e0aeb28e8952f268c7b3989f172caad3f72)

- 2026-11-25 08:08: Document image-only publication and its native checks. (authoring-run/7c685762-5846-42ed-80aa-4038fc0856b2 - 67865414220f9d67820f165fe932fe23df025322)

- 2026-11-24 13:12: Document selection of a reviewed source in protected main history and its qualifying workflow commit. (authoring-run/90c31b49-3d89-43f7-922e-ba48b6f34371 - 165ced7e4797491e18768dafac4a76b369a025cb)

- 2026-11-24 11:31: Document release qualification, publication order, and recovery. (authoring-run/90c31b49-3d89-43f7-922e-ba48b6f34371 - 6908216b29038bd850b44f084b07ba7f886614d5)
