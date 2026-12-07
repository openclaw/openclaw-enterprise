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

### Guarded managed inference preview

Rehearse [managed recovery](../../reference/drivers/kubernetes-compute/configuration.md#guarded-managed-inference)
separately from the dedicated installer. Throughout both transitions, block
enrollment, submissions, delivery, queued work, retries and competing writers.
Withdraw access and verify retirement under original registrations.
Preserve history and its required Proxy. Reapprove changed files independently.

Verify the predecessor and both guards on every serving API server.
Start only the API. Verify identity, mounts and permissions. Recheck queues,
leases and producers before Worker startup. Maintain restrictions until the
running Worker verifies and stale work cannot resume.

### Verify EKS admission through maintenance

Follow the [installation procedure](../deploy/strands-box-installation.md)
for the fence, both guard sets, server inventory and audit checks. Repeat
qualification after policy, identity or API server changes. Stop on uncertainty.
Keep the fence and surviving protections while you reconcile.

**Check writers on the target and in rehearsal.** Before cutover and credential
delivery, record who can act through Kubernetes, controllers, admission,
cluster grants and EKS access. Include inherited groups, credential holders,
proxy access and indirect escalation. Before any switch, verify that the
release operator, OCE and delegated writers cannot weaken or remove the last
effective policy or binding. Include patch, update, delete, collection deletion
and routes through grants, role binding, escalation and impersonation. Require
independent enforcement outside these policies. Maintain these restrictions
through operation, maintenance and recovery. Recheck after permission changes.

- Only trusted operators and OCE components may write workloads, templates,
  mounted inputs or Secrets, mutate admission, or exec, attach or debug.
  A template writer can mount a Secret without permission to read it directly.
  The ReplicaSet creator check cannot identify that writer.
- Count the probe caller and anyone who controls its credentials or proxy
  as operators. Impersonation also works outside dry-run. Close the proxy
  and revoke temporary access after checks. Verify revocation before delivery.
  Record custody of any permanent grants.
- Test as a separate untrusted caller without impersonation. Include chat users.
  Use server dry-run where supported and effective authorization checks. Require
  authorization denial for creating or changing an ordinary Pod referencing
  an inert Secret and a Deployment with that template. Verify trusted dry-run
  approval of both. Require denial for class use, direct Secret access,
  mounted input changes, admission mutation, exec, attach, debug and impersonation
  of both the creator and operator. Missing resources and admission failures
  cannot establish authorization denial.

**Exercise failures only in an authorized isolated rehearsal.** Never inject faults on the
target. Use synthetic inputs and an empty fenced tenant. Rehearse both maintenance and teardown.
Allow only the designated tester to inject each planned primary fault.
Keep the independent reserve and workload fence effective throughout.
Never remove the last protection under Baseline.

1. After the primary-only check, reset the isolated rehearsal under
   Restricted for the two rounds. Verify the reserve alone, then both complete
   sets under independent control. Switch to Baseline under both guards.
   Require authorization denials for weakening or deleting the last effective
   pair during each loss. Use server dry-run and verify collection rights separately.
   Never submit a live change to that pair.
2. With the reserve intact, separately cause a primary evaluation error,
   weaken a rule, remove the primary policy, remove its binding and remove
   the primary pair together.
   Repeat for the Pod, scheduling and tenant pairs.
   Check inventory before and after each probe. Confirm the intended fault
   took effect and the reserve stayed unchanged. Restore and verify both
   sets on every server between cases. Record new identities after recreation.
3. During each fault, use otherwise authorized server dry-runs on **every**
   serving API server. Reuse the [Restricted probe's requests](../../../tests/fixtures/verify-stock-box-restricted.ts)
   individually. Its inventory check requires intact sets. Require approval
   of the compliant ordinary Pod. Change only `allowPrivilegeEscalation` to true. Baseline
   permits this change. Require denial by the surviving Pod guard. Check
   both Binding routes and a nonoperator change back to Restricted against
   the surviving scheduling and tenant guards.
4. Use the installation audit procedure to attribute each result. Require
   the exact reserve policy, binding and rule for the affected pair on every
   server. Either verified set can deny on unaffected pairs. Trigger the
   evaluation error on a distinct request and verify denial for that error.
   If another denial hides the reserve decision, use a probe that only
   the reserve rejects during the fault. Stop if attribution fails.
   Reverify both sets and complete the guarded return to Restricted.

#### Verify restored enforcement

On the target and in rehearsal, keep both sets and the fence active. Verify
the restored labels and both inventories. Use the installation audit procedure
for both dry-runs on every serving path.

Restart the private proxy. Verify its owner, private socket directory and original caller.
Impersonate only the Pod creator. Leave temporary Namespace update and
operator impersonation rights revoked. Use the pinned tenant, image, creator
and `CREATOR_UID`. Change to a fresh private (`0700`) directory (`PROBE_DIR`) and
choose a fresh `POD_NAME` per pair. Disable shell tracing.

```bash
set -euo pipefail
umask 077
cd "${PROBE_DIR:?}"
jq -n --arg name "${POD_NAME:?}" --arg ns "${TENANT_NAMESPACE:?}" --arg image "${COMPANION_IMAGE:?}" '
  {apiVersion:"v1",kind:"Pod",metadata:{name:$name,namespace:$ns},
   spec:{hostUsers:false,automountServiceAccountToken:false,
     securityContext:{runAsNonRoot:true,runAsUser:1000,seccompProfile:{type:"RuntimeDefault"}},
     containers:[{name:"ordinary",image:$image,command:["/bin/true"],
       securityContext:{allowPrivilegeEscalation:false,capabilities:{drop:["ALL"]}}}]}}
' > ordinary.json
jq '.spec.containers[0].securityContext.allowPrivilegeEscalation = true' \
  ordinary.json > escalation.json
probe() {
  curl -q --silent --show-error --noproxy '*' --unix-socket "${OCE_STOCK_CHECK_SOCKET:?}" \
    -H 'Content-Type: application/json' -H 'Accept: application/json' \
    -H "Impersonate-User: ${CREATOR_SA:?}" -H "Impersonate-Uid: ${CREATOR_UID:?}" \
    --data-binary "@$1.json" --dump-header "$1.headers" --output "$1.response" \
    "http://localhost/api/v1/namespaces/${TENANT_NAMESPACE:?}/pods?dryRun=All&fieldValidation=Strict"
}
probe ordinary
```

Require HTTP 201 and the expected Pod. Then run `probe escalation`.
Require HTTP 403 from native Pod Security for
`allowPrivilegeEscalation != false` under `restricted:v1.36`. Match the
exact denial in the Restricted probe.
Check both replies and match each `Audit-Id` to its `ResponseComplete` event. A guard
denial, warning or authorization failure cannot establish restoration.
Close the proxy and retire temporary access again. Stay fenced on missing
evidence, drift or unresolved submissions.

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
