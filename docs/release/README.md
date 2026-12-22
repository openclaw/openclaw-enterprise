# Release OpenClaw Enterprise

Use **Release OCE** for a full release of the controller image, runtime image,
Helm chart, and OCC CLI from one reviewed commit in protected `main`.
[Rehearse the release](#rehearse-a-release), then [publish and verify it](#publish-and-verify).
If publication stops, use [full-release recovery](#recover-a-partial-release).
To publish only the controller and runtime, see [Publish images only](#publish-images-only).

<a id="overview"></a>
<a id="release-guides"></a>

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
   Leave `publish` and `images_only` false for a rehearsal. No previous push CI run is required.
   Choose `image_tag` now: **blank selects `latest` for both images**;
   a custom alias leaves `latest` unchanged. See [alias rules](containers.md#prepare-and-publish).
4. Check the version, SHA, and alias in the summary. Approve your dispatch through
   `integration-main-approval`. Require **Full Integration / Full Integration Aggregate** for
   `lane=all`, native Linux amd64/arm64 image checks, CLI verification, and chart preparation.

A successful rehearsal checks destinations and retains prepared artifacts and
`qualified-release-<run-id>-1`. It publishes nothing. The source SHA identifies
the release code; the workflow SHA identifies the protected workflow that tested it.

## Publish and verify

Dispatch a fresh **Release OCE** run with the reviewed inputs, `publish: true`, and
`images_only: false`. Approve it and require successful qualification and publication.
Release OCE calls **Publish OCE images** for the image transfers. It publishes in this order.
The image paths below are examples. The `container-publish` environment sets
`GHCR_CONTROLLER_IMAGE` and `GHCR_RUNTIME_IMAGE`. The prepared chart and CLI
record those destinations with the tested digests, even for an unpublished rehearsal.

| Output                     | Published location and verification                                                                                                                                                                                   |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Controller image           | `ghcr.io/openclaw/openclaw-enterprise-controller`, Linux amd64/arm64 index at `sha-<source_sha>` and `<version>`; compare the digest with the image receipt.                                                          |
| Runtime image              | `ghcr.io/openclaw/openclaw-enterprise-runtime`, with the same platforms and tag rules.                                                                                                                                |
| Helm chart                 | `oci://ghcr.io/openclaw/charts/openclaw-enterprise:<version>`; verify version, appVersion, source SHA, and both image digests against the chart receipt. [Pull and inspect](chart-publication.md#pull-and-install).   |
| Git tag and GitHub Release | [`v<version>`](https://github.com/openclaw/openclaw-enterprise/releases), with the tag pointing to `source_sha` and release notes identifying the source commit. GitHub also provides source archives for the tag.    |
| OCC CLI downloads          | `occ-v<version>-darwin-amd64`, `occ-v<version>-darwin-arm64`, `occ-v<version>-linux-amd64`, `occ-v<version>-linux-arm64`, and `SHA256SUMS`, attached to that GitHub Release. [Download and verify](../guides/cli.md). |
| Image alias                | Both images receive `latest` or the selected custom alias after the chart and CLI pass verification. Compare both alias digests with the final image receipt.                                                         |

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

Dispatch **Release OCE** on current protected `main` with the original
`source_sha`, original `image_tag`, `publish: true`, and
`recovery_run_id` set to the failed publication run ID. Approve the new run.
Recovery verifies the original qualification and bytes, then completes missing
steps. The source must remain in `main` history. Expired evidence, conflicting
bytes, or a newer alias stops recovery. Preserve the original run and refer
conflicts to a release maintainer.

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

To publish through **Release OCE** with maintainer approval and alias recovery:

1. Check [release configuration](configuration.md) and [GHCR package setup](configuration.md#bootstrap-ghcr-packages).
   Select a reviewed commit in `main` history. No version change or previous push CI run is required.
2. Dispatch [Release OCE](../../.github/workflows/release-oce.yml) on `main` with the full
   40-character `source_sha`, `publish: true`, and `images_only: true`. Leave
   `recovery_run_id` empty. **A blank `image_tag` updates `latest` for both images.**
   Use a [custom alias](containers.md#prepare-and-publish) to leave `latest` unchanged.
   Release OCE requires publication for this mode.
3. Check the SHA and alias in the summary, then approve through `integration-main-approval`.
   Require the native Linux amd64 and arm64 checks for both images.
4. Compare both `sha-<source_sha>` tags and selected aliases with the digests in
   `container-publication-<run-id>-1`. The receipt expires after 30 days.
   If publication stops, [recover it](#recover-an-image-only-publication).

Both image-only workflows skip Full Integration. The Release OCE image-only mode publishes no version tags, Helm chart, OCC CLI,
or GitHub Release. Docker Hub promotion and Staging Release Qualification do not accept this run.

#### Recover an image-only publication

If publication fails, times out, or is cancelled, inspect both source tags and aliases.
Use digest references if the aliases differ.

1. Keep the original run at attempt 1. Its prepared images and
   `release-image-baseline-<run-id>-1` expire after seven days.
2. Dispatch **Release OCE** on `main` with the original `source_sha` and `image_tag`,
   `publish: true`, `images_only: true`, and `recovery_run_id` set to the original run ID.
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
