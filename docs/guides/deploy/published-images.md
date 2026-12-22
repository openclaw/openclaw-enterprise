# Use published controller and runtime images

Select the controller and runtime with matching `stable` or `latest` tags, then use the source
checkout and chart that match those images. This procedure works for
[local setup](../quickstart.md#optional-use-matching-published-images) and
[production installation](production-installation.md#use-published-images).
Run it before generating Installation configuration.

You need Bash, Docker, Git, jq, and an existing repository checkout. The published
GHCR packages are public. The deployment tools use immutable image references
internally; the commands below resolve the selected tags so you do not need to
find or copy a SHA manually.

## Rehearse a fresh installation

For an independent release check, have an operator who did not build the images follow
the [custom Helm guide](production-installation.md). Keep a short record of the run:

1. Before pulling, record the guide revision, installation profile and prerequisites.
   Use a fresh workstation image store and fresh nodes for the controller and Agent.
   Record whether either release image was present before its first pull.
2. Keep the GHCR pull results and compare both image references with the
   [publication record](#check-publication-and-source). For each multi-platform image,
   record the node OS and architecture. Match the manifest digest from the node’s
   pull record to that platform in the published index. If the runtime exposes
   only an image ID with no manifest mapping, record the platform check as unverified.
3. Record the Installation ID from [API authentication](production-installation.md#authenticate-to-the-production-api)
   and the [Namespace ID](production-agents.md#use-a-driver-managed-kubernetes-namespace).
   Verify that the Agent returns the fresh nonce from the [model-response check](../operate/model-verification.md).
4. Record any help the operator needed and the step where they needed it. If the
   run stops early, record the first blocked step, who can resolve it and which
   checks remain.

<a id="pull-the-latest-pair"></a>

## Pull a matching pair

Run the following block in Bash from the repository root. It pulls the `stable`
controller and runtime by default. To pull the `latest` pair, set
`export OCE_IMAGE_CHANNEL=latest` first. The block exports the image references
only after both pulls succeed and the source commits match.

```bash
unset CONTROLLER_IMAGE RUNTIME_IMAGE OCE_IMAGE_REVISION
CHANNEL="${OCE_IMAGE_CHANNEL:-stable}"
CONTROLLER_TAG="ghcr.io/openclaw/openclaw-enterprise-controller:$CHANNEL"
RUNTIME_TAG="ghcr.io/openclaw/openclaw-enterprise-runtime:$CHANNEL"
if docker pull "$CONTROLLER_TAG" && docker pull "$RUNTIME_TAG" &&
   controller_image="$(docker image inspect "$CONTROLLER_TAG" --format '{{json .RepoDigests}}' |
     jq -er --arg repo "${CONTROLLER_TAG%:*}@" 'map(select(startswith($repo))) | unique | select(length == 1) | first')" &&
   runtime_image="$(docker image inspect "$RUNTIME_TAG" --format '{{json .RepoDigests}}' |
     jq -er --arg repo "${RUNTIME_TAG%:*}@" 'map(select(startswith($repo))) | unique | select(length == 1) | first')" &&
   controller_revision="$(docker image inspect "$controller_image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" &&
   runtime_revision="$(docker image inspect "$runtime_image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" &&
   [[ "$controller_image" =~ @sha256:[a-f0-9]{64}$ ]] &&
   [[ "$runtime_image" =~ @sha256:[a-f0-9]{64}$ ]] &&
   [[ "$controller_revision" =~ ^[a-f0-9]{40}$ ]] &&
   [[ "$controller_revision" = "$runtime_revision" ]]; then
  export CONTROLLER_IMAGE="$controller_image"
  export RUNTIME_IMAGE="$runtime_image"
  export OCE_IMAGE_REVISION="$controller_revision"
  printf 'Source: %s\nController: %s\nRuntime: %s\n' \
    "$OCE_IMAGE_REVISION" "$CONTROLLER_IMAGE" "$RUNTIME_IMAGE"
else
  printf '%s\n' 'Image selection failed or revisions differ; stop before installation.' >&2
  false
fi
```

Stop if selection fails. If an anonymous pull returns `unauthorized` or
`denied`, ask the publisher for the publication record for the requested channel
and both image names and tags, and ask them to confirm package visibility and
pull access. The error alone does not establish publication status. After image
selection succeeds, [compare both resolved references with the publication record](#check-publication-and-source).
If no approved pair is available,
[build images from your checkout](production-installation.md#build-and-publish-production-images)
instead, or [start the local stack](../quickstart.md#start-the-local-stack)
without image selections, which builds this checkout. The two aliases are not
updated atomically; retry both pulls after publication completes if they refer
to different source commits.
Each alias identifies the last publication to that channel. The two channels can point to different commits.

## Check publication and source

Sign in to GitHub. For the printed source commit, find the approved attempt in
[Publish OCE images](https://github.com/openclaw/openclaw-enterprise/actions/workflows/publish-oce-images.yml),
[Release OCE](https://github.com/openclaw/openclaw-enterprise/actions/workflows/release-oce.yml),
or [Enterprise Containers](https://github.com/openclaw/openclaw-enterprise/actions/workflows/container-publish.yml).
Check that the image publication job succeeded. A successful run can skip
publication. Rebuilding the same commit can also produce different digests.

Verify the selected channel, full image source commit and both image references.
Save the evidence and the attempt URL. **Stop before installation** if you
cannot verify the pair or any value differs. Ask the publisher for the approved pair.

- **With a receipt**, download `container-publication-<run-id>-<attempt>`
  and extract it outside the checkout. Check `aliasTag` for both images in
  `publication.json`. In the shell where you selected the images, set
  `receipt_dir` to that directory. Run the Bash check below for the source and digests.
- **If the artifact expired**, compare the publication summary and log manually.
  For example, open the publishing step in the
  [October 30 image job](https://github.com/openclaw/openclaw-enterprise/actions/runs/40986763739/job/123858574664).
  Check `SOURCE_SHA` and both `Verified` digests for the selected channel.
  The workflow commit can differ from the image source. After a match,
  skip the receipt check and verify your checkout.

```bash
if [[ -n "${receipt_dir:-}" ]] && jq -es '
  length == 1 and (.[0] |
    type == "array" and
    map([.image, .sourceSha, .destination + "@" + .digest]) == [
      ["controller", env.OCE_IMAGE_REVISION, env.CONTROLLER_IMAGE],
      ["runtime", env.OCE_IMAGE_REVISION, env.RUNTIME_IMAGE]
    ])
' "$receipt_dir/publication.json" >/dev/null; then
  echo "Both images match the publication receipt."
else
  unset CONTROLLER_IMAGE RUNTIME_IMAGE OCE_IMAGE_REVISION
  echo "Cannot confirm the published pair. Stop before installation." >&2
  false
fi
```

Compare the source commit with your checkout:

```bash
git rev-parse HEAD
printf '%s\n' "${OCE_IMAGE_REVISION:?Select the published images first}"
```

If they differ, you can reuse an existing checkout that is clean and available
for this installation. From the checkout you intend to reuse, run:

```bash
changes=$(git status --porcelain=v1 --untracked-files=all) &&
  test -z "$changes" &&
  { git cat-file -e "${OCE_IMAGE_REVISION:?}^{commit}" || git fetch origin "$OCE_IMAGE_REVISION"; } &&
  git switch --detach --no-overwrite-ignore "$OCE_IMAGE_REVISION"
```

If the status includes changes, leave that checkout in place. To use a
separate checkout in the Codex app, use the managed worktree action to create
or select a release checkout at the exact commit in
`OCE_IMAGE_REVISION`. If the app requests worktree permission, wait for the
operator to approve that request before continuing. In the shell that holds the
image selections, change to the path supplied by the app.

For a shell-managed worktree, choose a new path and run:

```bash
OCE_RELEASE_CHECKOUT="../oce-release-${OCE_IMAGE_REVISION:?}"
git fetch origin "$OCE_IMAGE_REVISION" &&
  git worktree add --detach "$OCE_RELEASE_CHECKOUT" "$OCE_IMAGE_REVISION" &&
  cd "$OCE_RELEASE_CHECKOUT"
```

For each route, check that `git status --porcelain=v1 --untracked-files=all`
succeeds and prints nothing. Then confirm the checkout matches the image source:

```bash
test "$(git rev-parse HEAD)" = "${OCE_IMAGE_REVISION:?}"
```

Continue in this shell with the verified `CONTROLLER_IMAGE` and `RUNTIME_IMAGE`.
Use the chart, CLI, renderer and installation instructions from the matching
checkout. On GitHub, open the instructions at the full `OCE_IMAGE_REVISION`.

**Skip repeated image selection in older guides.** That step can clear your
verified references and pull a different channel. Complete the prerequisites.
Before generating configuration, check the checkout and both exports against
your saved record. If any value is missing or differs, stop and verify the pair again.

If you need a feature introduced after the published commit,
[build images from that newer checkout](production-installation.md#build-and-publish-production-images)
instead of combining its configuration with images from a different revision.

For production, public GHCR pulls need no pull Secret. See
[private-registry delivery](private-registry-images.md) only when copying images
to a private mirror. For local setup, export the resolved pair as
[development image selections](../quickstart.md#optional-use-matching-published-images).

## Check the recovery runtime before an upgrade

Gateway startup can migrate the shared and Agent SQLite databases on retained
storage. The controller's PostgreSQL preflight cannot tell you whether an
older Gateway can reopen them.

Run this command for each verified pair, on the target architecture. Record
the output with the candidate and recovery runtime digests.

```bash
docker run --rm --pull=never --network none --read-only --entrypoint node \
  "${RUNTIME_IMAGE:?Select a verified runtime digest}" \
  -p 'JSON.stringify(require("/app/node_modules/openclaw/package.json").openclaw.schemaVersions)'
```

If the recovery image reports a lower `state` or `agent` version, choose
another recovery pair. Missing versions leave compatibility unknown.

Before relying on the recovery pair, [rehearse the upgrade and return](production-upgrade.md#rehearse-before-the-maintenance-window)
on an isolated copy. Get a reply in an existing conversation on the candidate.
With the recovery pair and the same data, verify that reply is still present
and continue the conversation.

## Read runtime download client identities

Use Node.js 24.22.1 or newer, Python 3, and Docker with the containerd image
store and `--platform` support for `docker image inspect` and `docker image save`.
Download the `container-publication-<run-id>-<attempt>` artifact from the
successful protected [image publication run](#check-publication-and-source).
It contains `publication.json`. Set `receipt_dir` to the absolute path of the
extracted artifact. Pull the receipt's runtime index by digest for the target
platform with `docker pull --platform`.

Export `SOURCE_SHA` (the full OCE source commit), `PUBLICATION_RUN_ID`,
`PUBLICATION_ATTEMPT`, `NODE_BASE_IMAGE` (the approved build base with digest),
and `GHCR_RUNTIME_IMAGE` (the runtime repository without a tag or digest) from
that publication. In the shell with these settings, change to a checkout at the
workflow commit shown on the publication run. Use it for both commands below. If
the publisher built an older source commit, the checkout must contain the Git
history back to `SOURCE_SHA`. Use the image source checkout for installation.

Run the verifier for the architecture where the Agent will run.

```bash
node scripts/ci/runtime-download-client-projection.ts "${receipt_dir:?}/publication.json" linux/amd64
```

Use `linux/arm64` for ARM64. The command checks the local runtime index,
platform manifest, config digest, and source against the receipt. It reads
`/opt/oce/runtime/provenance.json` from a stopped container and prints JSON
with `sourceImage`, `platformImage`, `platform`, and `downloadClients`. Each
client entry contains its absolute `resolvedBinary` path and `binarySha256`.
The stock inventory contains curl, both APT transport methods, and Node.js.
Both APT methods resolve to the same executable.

The command checks additional clients against the list at `SOURCE_SHA`. For a
custom image that adds a native download client, record the executable that
opens network connections in the same source change that installs it. Use its
actual path on both architectures. See the
[optional native tool paths](../../../deploy/runtime/README.md#select-optional-native-tools).

### Select a native archive for a gateway build

For a gateway build that verifies a packaged native runtime index, use an
authenticated receipt from a successful direct publication run. The entire run
must have succeeded, including the chart job when one was requested. Set
`GH_TOKEN` with Actions read access to the Enterprise repository. The native
archive is retained for one day.

```bash
node scripts/ci/runtime-download-client-projection.ts "${receipt_dir:?}/publication.json" linux/amd64 --native-selection
```

The command checks the original publication attempt and its successful AMD64
native smoke job against GitHub Actions metadata. It prints JSON with the parent
and child image references, config digest, producer identity, and the retained
artifact's `artifactId`, `artifactName`, and `archiveSha256`.
[Download the original ZIP by artifact ID](https://docs.github.com/en/rest/actions/artifacts#download-an-artifact),
save it as `platform.zip`, and [verify the native export](../../release/containers.md#retain-native-export-evidence).
Keep both JSON outputs. The gateway build uses the ordinary client projection,
the separate native selection, and the verified ZIP. The checksum in the selection covers
the Actions ZIP. The checksum in the publication receipt covers the assembled
image archive.

Keep using the command without the option for the download client projection.
Normal registry pulls use the published digest references. This option requires
the original per-platform ZIP and a direct publication receipt with platform
seals. A recovery receipt records the assembled archives and supplies no
independent admission for the original native ZIP.

## Verify after installation

The publication's startup checks do not establish a working Agent on your
cluster. Complete [Agent model verification](../operate/model-verification.md).
Keep the resolved image references with your deployment record so a later move
of the selected alias does not change which images were selected for this installation.

The default OpenShell policy lets Codex and OpenClaw read and execute
files throughout `/opt`. Keep secrets outside this
tree in custom images and mounts. For explicit policies, see the [OpenShell Driver configuration](../../reference/drivers/openshell-sandbox.md#configuration).
Verify each required tool through the deployed Agent with the exact image
digest and policy. Exercise a real allowed download and a connection the
policy must deny. Follow the
[OpenShell verification procedures](../../testing/openshell.md#openshell).
