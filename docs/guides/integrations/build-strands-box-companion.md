# Build the stock Strands Box companion image

The [stock launcher](../../reference/drivers/strands-box.md#stock-launcher-preview) needs three binaries from one Box release and the bridge modules from the same OCE checkout as the controller. The [companion Dockerfile](../../../deploy/runtime/strands-box/Dockerfile) installs them on top of the Gateway runtime.

Use a clean checkout of the OCE commit you plan to deploy. Follow the [Driver reference](../../reference/drivers/strands-box.md) to verify the Gateway runtime's provenance. Set `OCE_RUNTIME_IMAGE` to that same image by digest for your target architecture.

Run the commands from the checkout root in one Bash shell on a native Linux builder with Git, curl, tar, awk, sha256sum and Docker Buildx.

## Verify the Box distribution

The [release](https://github.com/strands-agents/box/releases/tag/v0.3.3) includes both the distribution and a CLI archive. Use the **distribution**. Check the archive before extraction and all three executables against the [reviewed digests](../../flows/strands-box-companion.md#stock-launcher).

```bash
set -euo pipefail
test -z "$(git status --porcelain)"
test "$(uname -s)" = Linux
case "$(uname -m)" in
  aarch64|arm64) arch=arm64; distribution=arm64 ;;
  x86_64|amd64) arch=amd64; distribution=x86_64 ;;
  *) echo 'Unsupported architecture' >&2; exit 1 ;;
esac
case "$(docker info --format '{{.Architecture}}')" in
  aarch64|arm64) daemon_arch=arm64 ;;
  x86_64|amd64) daemon_arch=amd64 ;;
  *) exit 1 ;;
esac
test "$daemon_arch" = "$arch"
[[ "${OCE_RUNTIME_IMAGE:?Set the verified Gateway image}" =~ @sha256:[0-9a-f]{64}$ ]]

work=$(mktemp -d)
printf 'Work directory: %s\n' "$work"
archive="box-v0.3.3-linux-$distribution.tar.gz"
flow=docs/flows/strands-box-companion.md
check_artifact() {
  local digest
  digest=$(awk -F '`' -v arch="$arch" -v name="$1" \
    '$2 == arch && $4 == name {print $(NF-1)}' "$flow")
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]]
  printf '%s  %s\n' "$digest" "$2" | sha256sum --check
}

curl --fail --location --proto '=https' \
  "https://github.com/strands-agents/box/releases/download/v0.3.3/$archive" \
  --output "$work/$archive"
check_artifact "$archive" "$work/$archive"
mkdir "$work/dist"
tar -xzf "$work/$archive" -C "$work/dist"
for file in box strands-box-contain-trampoline strands-box-sock-alias; do
  check_artifact "$file" "$work/dist/$file"
done
```

## Build the image

The build context is a small directory outside the checkout. Supply the release's `box` as `strands-box`. Only the top-level `.mjs` files belong in `bridge/`. Use the [Box release commit](https://github.com/strands-agents/box/commit/b4e3d3999d0df8d3b916dfc081868c451b7bbfe9) for the source label.

```bash
src=deploy/runtime/strands-box
ctx="$work/context"
mkdir -p "$ctx/bridge"
cp "$work/dist/box" "$ctx/strands-box"
cp "$work/dist/strands-box-contain-trampoline" "$work/dist/strands-box-sock-alias" "$ctx/"
git ls-files -- ":(glob)$src/*.mjs" |
  while IFS= read -r module; do cp "$module" "$ctx/bridge/"; done

box_revision=b4e3d3999d0df8d3b916dfc081868c451b7bbfe9
image="oce-strands-box:$(git rev-parse --short=12 HEAD)-$arch"
docker buildx build --builder default --platform "linux/$arch" --network=none --load \
  --file "$src/Dockerfile" \
  --build-arg "OCE_RUNTIME_IMAGE=$OCE_RUNTIME_IMAGE" \
  --build-arg "STRANDS_BOX_SOURCE_REVISION=$box_revision" \
  --tag "$image" "$ctx"
```

## Check the installed files

Inspect a stopped container so you can check the files without starting Box.

```bash
test "$(docker image inspect "$image" --format \
  '{{.Os}}/{{.Architecture}} {{.Config.User}} {{index .Config.Labels "org.strands-box.source-revision"}}')" \
  = "linux/$arch node $box_revision"
container=$(docker create --pull=never --network=none --entrypoint /bin/true "$image")
docker cp "$container:/opt/strands-box" - > "$work/bin.tar"
docker cp "$container:/opt/oce/strands-box" - > "$work/bridge.tar"
docker rm "$container"

tar --numeric-owner -tvf "$work/bin.tar"
tar --numeric-owner -tvf "$work/bridge.tar"
mkdir "$work/bin" "$work/installed-bridge"
tar -xf "$work/bin.tar" -C "$work/bin" --strip-components=1
tar -xf "$work/bridge.tar" -C "$work/installed-bridge" --strip-components=1
check_artifact box "$work/bin/strands-box"
for file in strands-box-contain-trampoline strands-box-sock-alias; do
  check_artifact "$file" "$work/bin/$file"
done
diff -qr "$ctx/bridge" "$work/installed-bridge"
```

Check the two archive listings before publishing. The three executables must be root-owned (`0/0`) with mode `0555` (`-r-xr-xr-x`). The bridge directory must be root-owned with mode `0555` and its modules root-owned with mode `0444` (`-r--r--r--`).

Publish `$image` to your registry. For EKS, pin the Gateway digest in
`runtime.image` and the companion digest in `stockBox.companionImage`.
In the protected Installation YAML, verify those references in
`drivers.compute.configuration.images.gateway` and
`drivers.compute.configuration.images.agent` respectively. For manual
configuration, set those fields directly. Pin that companion in each
applicable admission policy. You can now remove the temporary directory.

Before deploying an Agent, complete the
[node profile checks](../../../deploy/runtime/strands-box/profiles/README.md)
and follow the guide for your cluster.

- [Amazon EKS 1.36 with an OCE-managed tenant](../deploy/strands-box-installation.md)
- [Self-managed Kubernetes 1.35](../../reference/drivers/strands-box.md#stock-launcher-preview)

## Upgrade or roll back the image pair

### Plan EKS maintenance

Use these steps only for releases installed with the [stock Box EKS
profile](../deploy/strands-box-installation.md). They cannot convert an
existing tenant from another admission policy. Keep that policy and its
placement controls until you have verified a migration and recovery plan.

**Stop if the Gateway or Box companion image must change.** This EKS installation
has no documented procedure for replacing or restoring the pair. Retain both images, Secrets
and recovery records. Rehearse retirement, change and recovery under the
fence. Both administrators must verify their guard's companion digest.
Never exempt the RuntimeClass.

**After each verified bind or unbind**, preserve originals and hook receipts. With tracing
off, save two files (mode `0600`) outside the checkout in a fresh
operator-owned directory (mode `0700`).

- Copy the verified final `worker-values.json` to `values.yaml`.
- Read `installation.secretName` and `installation.key` there. Verify the
  mounted successor UID and Installation ID. Base64-decode that entry to
  `installation.yaml`. Match the mounted bytes exactly. Check their SHA-256 against
  `controlPlane.installationChecksum`.

[Compare both files with the release](../deploy/upgrade-baseline.md#record-the-release-and-its-configuration)
now and before maintenance. Use the pinned kubeconfig, context, release and
namespace. Compare the saved values with `helm get values` without `--all`.
Stop on drift, failure or uncertainty.

**Refresh networking** before maintenance. Repeat the [EKS inventory](../deploy/prerequisite-diagnosis.md#collect-eks-addresses),
policy updates and webhook checks. If `cluster.cidrs` differs from
`apiCidrs`, reconcile separately under the fence.

1. Preserve deployed and protected values and the previous hook receipt.
   Confirm the pre-upgrade hook can run under the previous chart policies.
2. Change only `cluster.cidrs` in a protected copy of the deployed values.
   From the installed checkout, run just the **last** `helm upgrade` command in
   [step 5](../deploy/strands-box-installation.md#5-create-the-successor-and-upgrade-twice).
   Use the same release, kubeconfig, context and namespace. **Replace the
   `--values` path with the edited copy.** Keep the images, Secret, checksum
   and replica counts unchanged. Skip successor creation and the API-only upgrade.
3. Record the new Job UID and release revision. The hook reuses the attempt
   ID. Verify completion, rollout and live policies. Save the applied copy
   as the protected `values.yaml` (mode `0600`) and compare again.

**To preview a controller change**, check [bridge compatibility](../../flows/strands-box-companion.md#kubernetes-startup-convergence)
and [production prerequisites](../deploy/production-upgrade.md#prepare-the-release).
In the [profile](../deploy/production-upgrade-command.md#run-the-image-upgrade),
set `installationDirectory` to the baseline and select only `images.controller`
by digest. Omit `imagePublication` and `images.runtime`. Both select a single
runtime and fail for this pair.

Run `occ installation upgrade plan --profile /secure/occ/upgrade.json` from
the reviewed checkout with your profile path. This checks local inputs only.
Stop here. Rehearse rollout and recovery separately, preserving the guards,
fence and hook evidence. For a bound tenant, verify the target renderer
can still prepare unbind. For bind and unbind, follow the
[EKS transition steps](../deploy/strands-box-installation.md). The generic
upgrade uses Helm `--install`, which those steps forbid.

### Self-managed Kubernetes 1.35

Use the chart-owned Installation settings procedure to change the Gateway and
Box companion separately. The image upgrade helper accepts one runtime for
both fields, even when you supply candidate files.

If the controller will change, pause deployments and manual rotations. Keep the
original API, Worker, companion and grants available. Stop affected managed
Agents and wait for Stop work to succeed. Verify that the active revision cleared
and the Pods and managed credential copies are gone. Check for unfinished cleanup
even when an Agent is already stopped or deleting. A `202` only confirms receipt.
The repository restart assessment covers repository access.

Drain API and Worker writers and settle submitted changes before switching
controllers. If an outcome is unknown, keep the switch on hold. This applies to
upgrades and rollbacks. Restarting the same software with unchanged configuration
does not require this handoff. For dedicated keys, use the image-pair steps below.

1. Review the new Gateway digest and a companion built on that Gateway for the
   target architecture. The companion bridge must match the controller that
   will serve the Agents. Check whether the companion must be installed
   [before or with a controller change](../../flows/strands-box-companion.md#kubernetes-startup-convergence).
   Retain the previous pair, policy, protected values and Installation file.
2. Pause deployments and competing changes. With the original Worker available,
   Stop affected Agents and wait for their Pods and managed credential copies to
   disappear.
3. Set
   `drivers.compute.configuration.images.gateway` to the Gateway digest and
   `drivers.compute.configuration.images.agent` to the companion digest.
   Update the admission policy's exact image pin for the same tenant and
   ReplicaSet controller. Keep the validating policy and Deny binding effective
   throughout the RuntimeClass exemption.
4. From the installed controller's matching checkout, keep chart-owned image
   values unchanged. Prepare the startup Secret for the Helm upgrade in step 5.
   - For a mutable Secret, edit a protected copy of the Installation YAML
     with the two digests. Use the merge patch in [Installation changes](../deploy/production-installation-changes.md)
     to patch only its Installation data key. Preserve the bound Installation
     ID and other keys.
   - For an immutable Secret, start with [Prepare the staged configuration](../deploy/immutable-installation-upgrade.md#prepare-the-staged-configuration).
     Keep both originals. In `staged-installation.yaml`, set the two digests
     from step 3 and skip the single-runtime edit. [Create the successor](../deploy/immutable-installation-upgrade.md#create-the-successor)
     from that file. Use the complete `candidate-values.yaml` with
     `installation.secretName` pointing to the successor. Skip the guide's
     final single-runtime upgrade command.
5. Set `controlPlane.installationChecksum` in those values to the lowercase
   SHA-256 of the exact file used for the patch or successor. Run the chart-owned
   `helm upgrade` from the [Installation changes procedure](../deploy/production-installation-changes.md).
   Verify the initialization Job, API and Worker rollout, mounted Secret name
   and key, checksum, authenticated Installation identity, and admission policy
   status and companion pin. If a controller upgrade is also required, keep
   Agents stopped until the compatible companion and controller are in place.
6. Before resuming general deployment, use a controlled new Agent revision to
   repeat the [stock launcher qualification](../../flows/strands-box-companion.md#self-managed-admission).
   Check admission against the actual Deployment, exact Gateway and Harness
   images, readiness, enforced node profiles, restored procfs masks, Agent and
   child isolation with a disposable value, and an approved request. Deploy the
   remaining affected Agents from their reviewed drafts and verify each result.

For rollback, complete the same retirement and writer drain with the current
controller before restoring the previous compatible image pair and policy pin.
Confirm the recovery controller can read the retained schema and data. Repeat
the Secret selection, checksum, Helm rollout and qualification steps. If a
mutable Secret patch or initialization check fails,
reconcile and restore the protected inputs before restarting writers. Retain
immutable Secrets while referenced. Restoring images does not reverse database
or workload-data changes.
