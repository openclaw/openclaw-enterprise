---
created: 2026-09-21
updated: "2026-12-07"
last_updated_session: "authoring-run/11ec25d4-62f9-4589-815f-a2a93128dd60"
---

# Container publication flow

## Overview

**Publish OCE images** checks Linux AMD64 and ARM64 controller and runtime images
and publishes their indexes to GHCR. **Enterprise Containers** can also publish
a versioned Helm chart. [Release OCE](release-oce.md) uses the same image
publisher to move the aliases after the chart and CLI publish.

## Entry Points

- `.github/workflows/publish-oce-images.yml:jobs.validate` selects the successful
  push CI for the selected commit in `main` history on a direct dispatch.
- `.github/workflows/container-publish.yml:jobs.validate`: manual dispatch on
  `main` with its exact source SHA, successful main-push CI run ID, publish flag,
  optional mutable image tag, and opt-in chart flag.
- `scripts/ci/container-release.ts:main`: validation, smoke, seal, and publication
  commands called by the workflow.
- Publication requires pre-existing public packages. The manual dispatch
  authorizes publication without a separate environment approval. GitHub grants
  manual dispatch to repository writers, including maintainers.

## Flow

```mermaid
graph TD
  A["Operator selects main SHA and successful CI"] --> B["Validate source, CI and approved base"]
  B --> C["Pin timestamps to the source commit"]
  C --> D["Build controller and runtime on native AMD64 and ARM64"]
  D -->|controller| E["Verify native image and run smoke"]
  D -->|runtime| T["Install selected tools and record client identities"]
  T --> R["Retain untested OCI build"]
  R --> S["Fresh native runner verifies build and runs smoke"]
  S --> H
  E --> H["Canonicalize descriptors and assemble OCI indexes"]
  H -->|either fails| X["Stop before publication"]
  H -->|both pass| F["Seal and upload each archive"]
  F -->|publish false| G["Finish with retained artifacts"]
  F -->|publish true| I["Recheck source, CI, seals and public packages"]
  I --> J["Copy and verify both immutable source tags"]
  J --> K["Copy and verify selected mutable aliases"]
  K --> L["Recheck digests and write image receipt"]
  L -->|publish_chart false| O["Finish image publication"]
  L -->|publish_chart true| M["Separate job tags image digests and pushes chart"]
  M --> N["Pull chart, verify bytes and write release receipt"]
```

## Execution Trace

### 1. Admit the source and initialize preparation

`scripts/ci/container-release/admission.ts:validate` checks source ancestry, push CI,
the approved Node base digest, and the [image alias](../release/containers.md#prepare-and-publish).
Direct dispatch builds the selected commit with tools from `main`. Receipts record both commits.
A blank alias selects `latest`. Invalid aliases stop preparation.

**Enterprise Containers** permits private source for no-push preparation.
Publication and recovery require the public repository, public packages, and a main-only
environment. Preparation has read-only access.

The [native build matrix](../../.github/workflows/container-check.yml) builds the controller
and runtime on AMD64 and ARM64 Linux. See [runner settings](../release/configuration.md#build-settings).

### Runtime source verification

To verify runtime changes locally, first
[resolve the build arguments](../../deploy/runtime/README.md#resolve-openclaw-build-arguments), then run:

```bash
docker build -f deploy/runtime/Dockerfile \
  "${openclaw_build_args[@]}" --target openclaw-bridge-tests .
```

`openclaw-bridge-tests` typechecks and runs only the tests that exercise a kept
carried patch; upstream CI covers the rest. Failure blocks smoke and upload.

The resource step checks the native architecture, CPU count, and memory.
Before smoke, `scripts/ci/setup-tools.sh` installs checksum-pinned kubectl, k3d,
Helm and yq. See [build settings](../release/configuration.md#build-settings).

Buildx runs up to two steps at once and caches by image and architecture on
Blacksmith sticky disks or in GitHub Actions. Standalone `container-check.yml`
uses the source's CI base. Manual `CI` and publication use the approved
repository base. BuildKit sets `SOURCE_DATE_EPOCH` from the OCE commit to
normalize image and filesystem timestamps, including cold-cache rebuilds.
It exports OCI directories without registry credentials.

`scripts/lib/openclaw-source.ts` reads the commit, archive checksum, and timestamp
from `deploy/runtime/openclaw-source.json`. The Dockerfile verifies build arguments
against the manifest before downloading source. Manifest changes invalidate runtime
build caches independently of credential-service targets.

The `openclaw-source` stage verifies and patches the archive. Then
`scripts/build-runtime-assets.ts inputs` copies preparation manifests and lists
required bundled plugins, Codex, and Slack for the frozen production install.
The standalone Codex command uses the plugin's installation. Build stages use full Bookworm; final images use separately
pinned slim bases. The controller and runtime require stock Node 24.22.1+
within the 24 series. The runtime uses the executable from each selected base
without compiling Node or applying a Node patch. The repository-credential
service retains its original base.
Both bases apply updates from mutable Debian repositories, even with pinned image digests.
Every index refresh uses
`apt-get update --error-on=any` to stop builds on incomplete downloads.

The `inventory` command records the installed Node executable digest in
`downloadClients`, with the other native download clients. Native qualification
requires packaged Gateway shutdown and restart tests. Stock Node 24.22.1 can
abort the Gateway if worker termination interrupts synchronous ESM loading;
see the [runtime limits](../../deploy/runtime/README.md#build-a-local-runtime-image).

The Agent runtime installs stock GitHub CLI. `deploy/runtime/Dockerfile`
retries the archive and manifest downloads up to six times, including partial
transfers and permanent errors. Curl resets partial files. Before extraction
or execution, the build checks the pinned manifest digest and the archive checksum.
Exhausted retries or a checksum failure stop the build immediately.

Publication builds use the default package registries. Operators building from
source can [configure a package registry mirror](../guides/deploy/production-installation.md#build-through-a-package-registry-mirror)
for both the pinned pnpm download and dependency installation.

`deploy/runtime/Dockerfile:curl-packages` builds the Bookworm curl backport
from checksum-pinned Debian source and runs its proxy authentication and TLS
tests without external networking. `deploy/runtime/curl/build.sh` inserts the
CVE-2026-86414 fix before Debian's backend patches, so both OpenSSL curl and
Git's GnuTLS library reject origin authentication challenges on CONNECT. The
final runtime installs all three generated Debian packages together and records
their source and package checksums under `/usr/share/doc/curl/oce/`. Debian
package metadata and the changelog retain the base version and the `+oce1`
backport revision; a vulnerability scanner may still report the upstream CVE.
The final install compares fresh APT indexes with the recorded Debian base
version before selecting local packages, so a cached backport cannot silently
replace a newer Debian security update.

The build runs the caller-authority, Gateway recovery and Linux private-store
tests offline. The private-store bridge normalizes inherited setgid only for a
new owner-only directory, so native first use can create private SQLite stores
under the Sandbox workspace. Existing parent permissions and filesystem admission
checks remain unchanged. The final image records the patch checksums in its
provenance.

The [Codex profile patch](../../deploy/runtime/openclaw-codex-full-access-profile.patch)
requires the requested named profile before returning a thread. Non-full-access
refusals report fixed request-source, selector-agreement and response-comparison
categories, omitting profile names and configuration. Missing metadata or a
different returned ID fails. The message asks administrators to check profile
availability and runtime compatibility before retrying. Full-access refusals
classify sandbox or response-shape mismatches; acceptance still requires
`sandbox.type` equal to `dangerFullAccess`.

The runtime disables npm background update checks. See the
[runtime defaults](../../deploy/runtime/README.md).

`deploy/runtime/native-tools/fetch.ts` downloads artifacts pinned by version
and SHA-256 for the selected architecture and [tool paths](../../deploy/runtime/README.md#select-optional-native-tools).
`scripts/ci/download-pinned.sh` rejects failed downloads and checksum mismatches.
`deploy/runtime/native-tools/install.sh` installs the verified files offline.
Cargo adds `gcc` and `libc6-dev` from signed Debian repositories.

`scripts/build-runtime-assets.ts` packages the pruned tree. After normalizing
permissions, its `inventory` command records the path and SHA-256 of each
download client's native executable alongside the contents digest and Codex
identity. Missing files, unexpected paths, or scripts stop the build.
`org.openclaw.image.revision` identifies the packaged OpenClaw source.
`org.opencontainers.image.revision` and receipt `sourceSha` identify OCE.

Final image checks require `@openclaw/proc-safe/reaper` to return true from
`isSupported()`.

### 2. Verify and assemble both platform variants

Fresh native runners execute `.github/workflows/container-check.yml:jobs.runtime-smoke`.
`scripts/ci/container-release/oci.ts:runtimeBuild` binds `build.json` (`native: false`) to source,
workflow, run/attempt, CI, base, platform and digest. Receivers verify that identity
and referenced OCI blobs, rejecting preexisting `platform.json`.
`built-runtime-*` cannot qualify for publication. Controllers retain one-job build/smoke.

`scripts/ci/container-release/native-smoke.ts:smoke` requires the selected native architecture.
It binds the OCI export to the build digest, loads it with Skopeo, checks the
loaded config and architecture, and runs startup tests by immutable image ID
with native deadlines. For containerd, `scripts/upgrade-image-identity.py` exports
and hash-verifies the manifest/config against the original OCI config, binding
configuration and ordered layer diff IDs. The legacy store compares config IDs
directly. Runtime startup rehashes each download client. The default Agent
user runs the selected tools with fresh state and networking disabled. Smoke
checks Rustup, compiles and runs Rust and Go programs, and evaluates JavaScript
with Bun. Success writes `platform.json`, binding source, workflow, run/attempt,
CI, image, base and platform digest. Failure blocks `platform-*` uploads.
Recovery requires both runtime smoke jobs to pass.

Native runtime smoke requires the Gateway restart tests to measure peak memory
through the first turn. An unreadable peak or a mismatched cgroup limit fails
qualification with the budget unchecked. A measured peak above the budget fails
separately. Ordinary local tests can skip an unavailable measurement. For earlier
exports, check the job log for the measurement. The platform receipt omits test
outcomes.

`.github/workflows/container-check.yml:jobs.assemble` downloads both qualified
platform artifacts from this run/attempt. `scripts/ci/container-release/oci.ts:assemble`
rejects receipt, platform, size or hash mismatches before linking blobs into one
OCI layout. Descriptors retain media type, digest, size and platform, excluding
exporter annotations such as timestamps and local names. Assembly writes the
index and archive without rebuilding, then removes temporary layouts.
`readArchivePlatforms` verifies exactly one AMD64 and one ARM64 Linux manifest
with matching configs and digests. Assembly needs no registry access.

`scripts/ci/prepare.ts:prepareRuntimeImageSmoke` imports the verified image into
disposable k3d. It reuses the Images and Packaging lane's Codex seccomp derivation
and sandbox probes, passing profile and ownership state to Docker tests. Smoke
cleans up on exit. After command interruption, the workflow attempts cleanup if
the runner remains available; runner loss can prevent cleanup.

### 3. Seal and enter publication

`scripts/ci/container-release/publication.ts:seal` rechecks the platform contents and records
the archive hash, index digest, each platform’s manifest and config digests,
source, workflow run and attempt, CI identity, and approved base. Both prepared artifacts must exist before **Publish OCE images** publishes.
**Enterprise Containers** calls the publisher when the operator selects `publish: true`.

For artifact retention and package access, see [operator instructions](../release/containers.md).

### 4. Publish and hand off immutable references

`scripts/ci/container-release/publication.ts:publishPrepared` checks the selected alias,
both seals, archive hashes, index digests, and destinations before either copy.
During transfer it rechecks source, CI, environment branch policy, and packages.
It keeps matching source tags and fails on conflicts or ambiguous registry errors.
For an absent tag, Skopeo `--all --preserve-digests` copies the index and both
child manifests.
After both source tags verify, ordinary publication copies each sealed archive to
`latest` or the selected custom alias, then checks both source and alias digests.
The custom alias replaces `latest` for that dispatch; recovery does not move an
alias. Aliases update separately. Failure can leave one on the previous build.
The receipt follows verification of both aliases.

Package names, public visibility, and any reported repository linkage must
match. Deploy using each verified index digest. The container runtime selects
its architecture. After a partial failure, recovery uses the original
multi-platform archives and producer identity. It rejects older amd64-only seals.

For an optional chart, `scripts/ci/prepare-release-chart.ts:stageReleaseChart`
packages both image digests and the source SHA in chart annotations. The
controller digest is the default image. Operator values can override it.
After image publication, `scripts/ci/chart-release.ts:publishChart` checks the prepared chart and
image receipt against the source, CI run, producer, package names, and digests.
It requires matching package, chart, and appVersion values before writing tags.

The [client projection](../guides/deploy/published-images.md#read-runtime-download-client-identities)
checks image and executable provenance against the authenticated receipt.
`scripts/ci/runtime-download-client-projection.ts:selectNativeArtifact` supplies the
separate AMD64 smoke ZIP selection. Gateway builds use both outputs.

The jobs share the protected environment and hold the workflow lock from
preparation through publication.
The chart publisher checks image version tags and any existing chart before writing. Existing tags must resolve to the receipt's digests;
an existing chart version must have identical packaged files. It rechecks the trusted
source, CI, environment, and public chart package before each write. After
`helm push`, it pulls the chart, compares its packaged files and new-push archive bytes, inspects the remote
manifest digest, and writes a separate `chart-publication.json`. A partial
failure requires a new full dispatch with identical source; chart-only reruns
lack the new attempt's image receipt. Chart failure leaves image success intact
but fails the combined run. `jobs.summary` reports both outcomes.
The receipt binds the chart manifest digest observed after the pull. This
assumes the protected publication workflows and trusted package administrators
are the only package writers; their workflow concurrency group does not exclude
independent GHCR writers. A tag change between the pull and digest lookup could
make the receipt refer to a different manifest. The operator's
[single-writer requirement](../release/chart-publication.md#choose-one-release-version)
owns package-write access and coordination.

## Debugging and Verification

- For rejected source arguments, [resolve the manifest values](../../deploy/runtime/README.md#resolve-openclaw-build-arguments)
  and rebuild without bypassing checksum verification.
- Run `node --test tests/integration/container-{release,resume,promote}.test.ts`
  for platform/archive validation and release gate coverage. The archive case uses
  real OCI blobs and tar; recovery uses transport fixtures.
- Run the [registry integration](../testing/docker.md#container-publication-registry-proof)
  to check real Skopeo alias replacement against a disposable local registry.
  This does not prove GHCR access.
- Run `actionlint .github/workflows/container-publish.yml` for workflow syntax.
- In a hosted preparation, require smoke output for both architectures of both
  images. A config mismatch, missing platform, or failed startup blocks upload.
- Repeat publication for the same source and CI evidence to prove that the
  registry index identity is stable; the second run must retain the existing
  source tag. Mutable external package inputs can still produce a legitimate
  conflict, which remains fail-closed.
- Inspect each image's source tag and selected alias with `docker buildx imagetools inspect`.
  Require Linux amd64 and arm64. Compare both index digests with the digest recorded
  for that image in the publication receipt.
  After alias failure, compare tags with `digest` from its verified original
  `metadata.json` for the same trusted run and attempt.
  [Use verified digest references](../release/containers.md#prepare-and-publish)
  until publication updates both aliases. Startup checks do not establish native
  ARM64 performance, cluster behavior, or model turns.

## Related docs

- [Publication and recovery instructions](../release/containers.md)
- [Chart publication and pull](../release/chart-publication.md)
- [Package bootstrap flow](container-package-bootstrap.md)
- [Image startup checks](../testing/docker.md#images-and-helm)

## Manual Notes

## Changelog

- 2026-12-07 23:03: Require a measured first-turn Gateway peak for native runtime smoke. (authoring-run/11ec25d4-62f9-4589-815f-a2a93128dd60 - 5ce686733db72428e47ebf5463d77c98e08c14d5)
- 2026-12-04 22:37: Keep the pinned GitHub CLI download in the Agent runtime only. (authoring-run/32facce4-0e97-4c9c-b7b6-ac4950680c7c - 0b8e7c19939df7eb55cbeca2acb45f5ee2a384fc)
- 2026-11-30 12:24: Trace standalone image preparation from an earlier main commit. (authoring-run/01a22e05-ea40-7e62-9a83-4c8f9d51c05e - eb35f28e88d7286c99f813110830189c4ed4b32f)

- 2026-11-30 11:25: Trace the direct and reusable image publication workflow. (authoring-run/fbf671d4-c85d-476e-8f47-dd38bba3fe58 - c2fb1e773d579148c35fa33872ddd3dabaf69fd5)

- 2026-11-25 08:08: Link the Release OCE image-only path to native preparation. (authoring-run/7c685762-5846-42ed-80aa-4038fc0856b2 - 67865414220f9d67820f165fe932fe23df025322)

- 2026-11-24 11:32: Trace shared native assembly and chart preparation. (authoring-run/90c31b49-3d89-43f7-922e-ba48b6f34371 - 6908216b29038bd850b44f084b07ba7f886614d5)

- 2026-11-23 01:11: Correct alias digest verification. (authoring-run/815d54c2-4420-4421-8561-9b92e61353c1 - b4f0775e12dcd79f2ee4724d8b73baeda139f6db)

- 2026-11-19 18:56: Remove the custom Node build and worker-termination patch; use stock Node from the pinned bases. (01a1f528-3827-7cb0-9d72-19b91cbb6f69 - 32662b9d2)

- The source-built Node repair is removed from runtime packaging. (NOT_IN_SPEC)

- 2026-11-19 15:20: Bridge tests cover only kept carried patches.

- 2026-11-19 08:19: Bridge tests no longer check CUA inputs; the node setup bridge carries no computer-use hunks. (authoring-run/fce9aadb-9500-4a97-949d-80408d45b612 - ebafb89344294a28044b07ef5650efa2a4939bbd)

- 2026-11-18 03:26: Point preparation callers to the TypeScript command. (authoring-run/ac86eb9c-8f66-4c1a-b92a-ec70193e5fd5 - f5ac2329754d41a36a6cc47950cd3a95eae1ebfc)

- 2026-11-17 23:51: Bridge tests cover revision-scoped restart resume. (finding 3347)

- 2026-11-14 22:54: Document native ZIP selection. (authoring-run/a59f5478-cdb3-4f32-8e10-534fb4fba07e - e2ca224aa9657568ded513872d2fe6315d8d5301)

- 2026-11-14 15:07: Document optional native tool selection, image verification, and published client identities. (authoring-run/b93b80a6-de4f-4ade-b2de-0a80efedde44 - 1c56c61909b9f480845f4579e2add893207fa759)

- 2026-11-12 19:30: Document shared publisher alias validation. (authoring-run/3d91deeb-c702-4376-b918-2394dc2e27ff - 3b0efb219416109116f50ff643e7979ac2233711)

- 2026-11-10 04:12: Separate runtime OCI construction from native smoke with an unqualified artifact handoff. (authoring-run/72ec367a-a73a-495d-a83b-4cd72345f6d4 - 8719eb3a5ca0adf5016e8123b6f17e51032987c8)

- 2026-11-10 00:50: Select ARM runtime compiler parallelism from observed capacity. (authoring-run/fa776ae0-d057-4981-a158-368024f6a38f - 13f2bf05a5c39bf01c35290583122f08ed7ae5ab)

- 2026-11-09 05:23: Bind native smoke to the original OCI config with either Docker image store. (authoring-run/0cf74a54-fba6-49b1-950c-18d296f43bd9 - 3b898fdc4a27c5cfcc6cbeb7196d96b02368da8b)

- 2026-11-08 11:56: Retry partial GitHub CLI downloads without weakening checksum verification. (authoring-run/47fd7930-a5df-419c-91d9-0d56b7476cc0 - 4566d20b8ef66a3268e27bceac946765ecd5d336)

- 2026-11-08 10:25: Integrate Node termination repair with current source verification and strict package-index refresh. (authoring-run/303c3a8b-1e62-44ed-b31f-e7ab26a94c0f - 0d828be256d49c5cad9f57a25d716e472347ec6b)

- 2026-11-07 00:55: Stop image builds when Debian package indexes cannot refresh. (authoring-run/8cbd0aef-172d-4a4f-baa0-cd6d0d75025c - c8a9a5f66d138afa4ded680080fad0dc821a5af6)

- 2026-11-06 10:40: Separate local runtime assembly from required native CI source verification. (authoring-run/67960fd7-f16d-459d-83ae-8dc02997f0d5 - a239e6df5946cc62367ab7872791e4c0edf358bc)

- 2026-11-05 20:42: Document the source-built Node termination repair, final executable provenance and native full/slim verification. (authoring-run/e800e024-db39-481b-a057-372ef95213de - 0eab6d6c320f8f4e522ccb1b1ebfd3ad7e400e6a)

- 2026-11-05 19:00: Categorize named-profile refusals without exposing profile values. (authoring-run/d159cc84-e825-40d4-a8db-8adc7ca9ce42 - 0ecbe50bfe)

- 2026-11-04 22:30: Document the Debian curl CONNECT-authentication backport and package verification. (authoring-run/2811a56d-1652-4ba4-bb5f-a5be2e647c16 - 80b9e2c5238385ff8a8f52e9ab047b76da4c8fb4)

- 2026-10-30 10:12: Document the private-store bridge and its offline owning tests. (authoring-run/9d2efbc4-c4d4-4678-a191-7b23d350a008 - 319e24a88facddd38a883bdfd5b226652d2a6e26)

- 2026-10-26 10:23: Read OpenClaw source metadata from one manifest; validate build arguments and provenance. (authoring-run/3032d748-8d18-4cef-a903-f9a72ed8cda9 - 37d28e211ed5831dc201433d36bb23eadd834f6b)

- 2026-10-23 15:28: Require patched Node 24.22.1 bases before controller and runtime preparation (authoring-run/9b2870c6-312f-48b7-a654-186ae5ec4668 - 5370e972f8b1d51222d79b64c375e8e13a2bd452)

[Container publication documentation history](container-publication/history.md) preserves the older dated entries.
