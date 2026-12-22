# Release OpenClaw Enterprise

Use **Release OCE** for a full release of the controller image, runtime image,
Helm chart, and OCC CLI. [Bump the patch version](#bump-the-patch-version) to
prepare and publish the next patch in one run. To release an existing commit
from protected `main`, [rehearse](#rehearse-a-release), then
[publish and verify](#publish-and-verify).
If publication stops, use [full-release recovery](#recover-a-partial-release).
To publish only the controller and runtime, see [Publish images only](#publish-images-only).

<a id="overview"></a>
<a id="release-guides"></a>

## Bump the patch version

Full and image-only patch releases publish the approved `main` commit plus
the version change.

1. Check [release configuration](configuration.md). Dispatch
   [Release OCE](../../.github/workflows/release-oce.yml) on `main`. Set
   `source_sha` to its current 40-character SHA, `publish: true` and
   `bump_patch: true`. Leave `recovery_run_id` empty. Set `images_only: true`
   to publish only the two images. A blank `image_tag` moves both `latest` aliases.
2. Check the base SHA, version change, mode and alias in the summary. Approve
   through `integration-main-approval`. The workflow increments the patch
   number in root `package.json` and both chart version fields. For example,
   `0.1.9` becomes `0.1.10`.
3. The workflow creates `release-patch-<version>`, checks its commit and
   publishes from that SHA. Use the [release SHA](receipts.md#patch-release-source)
   to verify the [full release](#publish-and-verify) or [image tags](#publish-images-only).
4. After publication, OpenClaw Barnacle opens one ready-for-review PR from
   `release-closeout-<version>` to `main` for the version and changelog.
   [PR checks start automatically](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).
5. Check the [release range](../flows/release-oce.md#5-prepare-the-changelog-and-open-the-pr),
   counts, contributors and links in `CHANGELOG/records/<version>.md`.
   The PR and job summary flag any fallback from AI drafting to rule-based notes.
6. Use the [changelog skill](../../.agents/skills/oce-changelog/SKILL.md) to
   review or recover the notes. Check `CHANGELOG/<version>.md` against the linked changes,
   especially **Before upgrading** instructions. Refine the notes as needed
   and merge under normal rules. Keep `release-patch-<version>` unchanged
   until merge. The next bump requires the version on `main` to advance.

### Recover a missing changelog PR

**Do not republish.** Check for an existing PR first.

1. If `release-closeout-<version>` is missing, create it at the [release SHA](receipts.md#patch-release-source).
   Add the notes, complete record and `CHANGELOG.md` index entry in one commit.
2. Verify the range and confirm that only changelog edits follow the release SHA.
3. Open a ready-for-review PR to `main`. Use the run summary's compare link if available.

### Retry a patch release

If checks or publication fail, keep the original attempt and the release branch.
Dispatch **Release OCE** with the release branch commit as `source_sha`, the
failed run ID as `recovery_run_id`, `publish: true`, `bump_patch: false` and
the same `images_only` and `image_tag` settings. Approve the new run. If
qualification failed before publication, the workflow repeats the checks.
After partial publication it uses the retained artifacts. See
[full release recovery](#recover-a-partial-release) or
[image-only recovery](#recover-an-image-only-publication) for retention limits.

## Rehearse a release

1. Set root `package.json` and the Helm chart's `version` and `appVersion` to
   the same numeric `X.Y.Z` version. Merge the version change to protected `main`.
2. Select a reviewed commit in `main` history. Its CLI must support
   `occ version -o json` and report the chart and image references embedded by the
   release build. Packaging stops if that check fails. Review [release configuration](configuration.md),
   [GHCR package setup](configuration.md#bootstrap-ghcr-packages), and the
   [integration approval environment](../testing/ci/configuration.md#environments).
3. Dispatch [Release OCE](../../.github/workflows/release-oce.yml) on `main`.
   Supply the full 40-character `source_sha` (the only required input).
   Leave `publish`, `images_only` and `bump_patch` false for a rehearsal. No previous push CI run is required.
   Choose `image_tag` now: **blank selects `latest` for both images**;
   a custom alias leaves `latest` unchanged. See [alias rules](containers.md#prepare-and-publish).
4. Check the version, SHA, and alias in the summary. Approve your dispatch through
   `integration-main-approval`. Require **Full Integration / Full Integration Aggregate** for
   `lane=all`, native Linux amd64/arm64 image checks, CLI verification, and chart preparation.

A successful rehearsal checks destinations and retains prepared artifacts and
`qualified-release-<run-id>-1`. It publishes nothing. The source SHA identifies
the release code; the workflow SHA identifies the protected workflow that tested it.

## Publish and verify

For a rehearsed commit, dispatch **Release OCE** with the reviewed inputs,
`publish: true` and `images_only: false`. Approve the new run. For an automatic
patch bump, stay in the original run. In both cases, verify the published
outputs against the release source SHA in the receipts.
Release OCE calls **Publish OCE images** for the image transfers. It publishes in this order.
The image paths below are examples. The `container-publish` environment sets
`GHCR_CONTROLLER_IMAGE` and `GHCR_RUNTIME_IMAGE`. The prepared chart and CLI
record those destinations with the tested digests, even for an unpublished rehearsal.

| Output                     | Published location and verification                                                                                                                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Controller image           | `ghcr.io/openclaw/openclaw-enterprise-controller`, Linux amd64/arm64 index at `sha-<release-source-sha>` and `<version>`; compare the digest with the image receipt.                                                         |
| Runtime image              | `ghcr.io/openclaw/openclaw-enterprise-runtime`, with the same platforms and tag rules.                                                                                                                                       |
| Helm chart                 | `oci://ghcr.io/openclaw/charts/openclaw-enterprise:<version>`; verify version, appVersion, source SHA, and both image digests against the chart receipt. [Pull and inspect](chart-publication.md#pull-and-install).          |
| Git tag and GitHub Release | [`v<version>`](https://github.com/openclaw/openclaw-enterprise/releases), with the tag pointing to the release source SHA and release notes identifying the source commit. GitHub also provides source archives for the tag. |
| OCC CLI downloads          | `occ-v<version>-darwin-amd64`, `occ-v<version>-darwin-arm64`, `occ-v<version>-linux-amd64`, `occ-v<version>-linux-arm64`, and `SHA256SUMS`, attached to that GitHub Release. [Download and verify](../guides/cli.md).        |
| Image alias                | Both images receive `latest` or the selected custom alias after the chart and CLI pass verification. Compare both alias digests with the final image receipt.                                                                |

The public GHCR packages and GitHub Release assets do not have the Actions artifact
expiration period. They remain available unless removed. The prepared CLI copy in
Actions expires after 30 days; the published CLI downloads do not.

Open the run's **Artifacts** list for qualification, preparation, and publication
records. See [release receipts](receipts.md) for artifact names, retention periods,
and raw JSON. If publication stops, inspect the public outputs before
[recovering](#recover-a-partial-release).

## Recover a partial release

Keep the original failed or cancelled full publication run at attempt 1.
Image, chart, and alias-baseline artifacts expire after seven days. Inspect the run
summary, registry digests, and GitHub Release or draft. Writes are not atomic;
use digest references if the aliases differ.

For a [patch release](#retry-a-patch-release), use the release branch commit
as `source_sha`. Other releases require the original source in `main` history.
Dispatch **Release OCE** on protected `main` with that SHA, the original
`image_tag`, `publish: true`, `bump_patch: false` and
`recovery_run_id` set to the failed publication run ID. Approve the new run.
Recovery verifies the original qualification and bytes, then completes missing
steps. Expired evidence, conflicting bytes or a newer alias stops recovery.
Preserve the original run and refer conflicts to a release maintainer.

<a id="standalone-publication"></a>

## Advanced

Use these procedures for image-only or standalone publication, or to copy released
images to another registry.

### Publish images only

To publish both images from a reviewed commit in `main` history, run
[Publish OCE images](../../.github/workflows/publish-oce-images.yml).
Set `REVIEWED_SHA` to the full 40-character commit SHA. The workflow uses the publishing tools from `main`, finds the successful push CI run for the selected SHA, and builds and tests images from that SHA on both native architectures.

```sh
gh workflow run publish-oce-images.yml --repo openclaw/openclaw-enterprise \
  --ref main -f source_sha="$REVIEWED_SHA" -f publish=true
```

Omit `publish` for a rehearsal. Publication moves `latest` by default.
Supply `image_tag` to move a custom alias. Check the native amd64 and arm64 results
and compare both published digests with the final image receipt. For an interrupted
standalone run, see [source tag recovery](containers.md#recover-a-partial-publication).

To increment the version during image-only publication, follow
[Bump the patch version](#bump-the-patch-version). For an existing commit,
use **Release OCE** with maintainer approval and alias recovery as follows.

1. Check [release configuration](configuration.md) and [GHCR package setup](configuration.md#bootstrap-ghcr-packages).
   Select a reviewed commit in `main` history. No version change or previous push CI run is required.
2. Dispatch [Release OCE](../../.github/workflows/release-oce.yml) on `main` with the full
   40-character `source_sha`, `publish: true`, and `images_only: true`. Leave
   `recovery_run_id` empty. **A blank `image_tag` updates `latest` for both images.**
   Use a [custom alias](containers.md#prepare-and-publish) to leave `latest` unchanged.
   Release OCE requires publication for this mode.
3. Check the SHA and alias in the summary, then approve through `integration-main-approval`.
   Require the native Linux amd64 and arm64 checks for both images.
4. Compare both `sha-<release-source-sha>` tags and selected aliases with the digests in
   `container-publication-<run-id>-1`. The receipt expires after 30 days.
   If publication stops, [recover it](#recover-an-image-only-publication).

Both image-only workflows skip Full Integration. The Release OCE image-only mode publishes no version tags, Helm chart, OCC CLI,
or GitHub Release. Docker Hub promotion and Staging Release Qualification do not accept this run.

#### Recover an image-only publication

If publication fails, times out, or is cancelled, inspect both source tags and aliases.
Use digest references if the aliases differ.

1. Keep the original run at attempt 1. Its prepared images and
   `release-image-baseline-<run-id>-1` expire after seven days.
2. Dispatch **Release OCE** on `main` with the published source SHA from the
   image baseline as `source_sha`, the original `image_tag`, `publish: true`,
   `images_only: true`, `bump_patch: false` and the original run ID as
   `recovery_run_id`. For a [patch release](#retry-a-patch-release), the
   baseline identifies the release branch commit.
   Approve the new run.
3. Check the new receipt and both aliases. Recovery reuses the original bytes and
   accepts each alias only at its previous or intended digest. A conflict stops recovery;
   preserve the evidence and contact a release maintainer.

### Standalone procedures

- [Publish container images independently](containers.md#prepare-and-publish)
- [Publish images with a Helm chart](chart-publication.md#publish)
- [Publish the OCC CLI independently](cli-publication.md#publish)
- [Check standalone published images](staging-qualification.md)
- [Copy released images to private Docker Hub repositories](container-promotion.md#promote)
- [Recover a standalone image publication](containers.md#recover-a-partial-publication)

Standalone workflows qualify only their own outputs. Before the first versioned
rollout, maintainers must decide whether versioned releases require Release OCE
or verified recovery. Coordinate updates to `latest` across all image publishers.

## Implementation flows

- [Release OCE](../flows/release-oce.md)
- [Container publication](../flows/container-publication.md)
- [Package bootstrap](../flows/container-package-bootstrap.md)
- [CLI publication](../flows/cli-publication.md)
