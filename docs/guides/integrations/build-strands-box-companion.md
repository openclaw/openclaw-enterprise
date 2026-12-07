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

Publish `$image` to your registry. In the protected Installation YAML, set
`drivers.compute.configuration.images.gateway` to the verified base digest and
`drivers.compute.configuration.images.agent` to the companion digest. Pin that
same companion reference in the admission policy. You can now remove the
temporary directory printed at the start.

Before deploying an Agent, follow the [stock launcher setup](../../reference/drivers/strands-box.md#stock-launcher-preview) and [node profile checks](../../../deploy/runtime/strands-box/profiles/README.md). They cover admission, procfs masks and the checks inside a running Agent.

## Upgrade or roll back the image pair

Use the chart-owned Installation settings procedure to change the Gateway and
Box companion separately. The image upgrade helper accepts one runtime for
both fields, even when you supply candidate files.

If the controller will change, pause deployments and manual rotations. Keep the
original API, Worker, companion and grants available. Stop affected managed
Agents and wait for Stop work to succeed. Verify that the active revision cleared
and the Pods and managed credential copies are gone. Check for unfinished cleanup
even when an Agent is already stopped or deleting. A `202` only confirms receipt.
The repository restart assessment covers repository access.

For [guarded managed inference](../../reference/drivers/kubernetes-compute/configuration.md#guarded-managed-inference),
rehearse both directions with retained history. Use the original registrations
to withdraw access and complete retirement. Keep revision records intact.
Even after Stop, managed revisions require their recorded Credential Proxy.
API and Worker startup reject a dedicated-key return while those records remain.
Rehearse recovery with the compatible managed release and its approved inputs.

Block enrollment, submissions, delivery, queued and recoverable work, and
competing writers throughout the switch and recovery. Verify the predecessor
and both guards on every serving Kubernetes API server. Start the new API
alone. Verify the Installation, mounts and permissions. Recheck queues,
leases and producers before starting the Worker. It can claim work immediately.
Verify the running Worker and exclude stale work before lifting restrictions.
On uncertainty keep the restrictions and recovery inputs.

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
   repeat the [stock launcher qualification](../../flows/strands-box-companion.md#stock-launcher).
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
