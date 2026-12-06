# Install OCE with Strands Box on EKS

For a fresh Amazon EKS 1.36 installation with one empty managed tenant, render
the `stock-box` profile and run `occ installation install` with the standard Helm chart.
OpenShell remains the default.

Start the tenant at Restricted. Before switching to Baseline, verify that only
the trusted Box launcher container may use an unmasked outer `/proc`. The launcher
restores the masks before starting the Agent.

| Who                                | What they prepare                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| EKS administrator                  | A compatible node pool, kernel, runtime, enforced profiles, placement and networking |
| Independent security administrator | Reserve policies and bindings protected from other writers                           |
| OCE operator                       | Site inputs, chart installation, primary policies, tenant transition and recovery    |

Rehearse the exact configuration on an isolated cluster before rollout. With
synthetic credentials, verify a saved Agent and the return to Restricted.
Keep ordinary enrollment closed until both pass.

Before installation, confirm you can read trusted
[EKS audit events](https://docs.aws.amazon.com/eks/latest/userguide/control-plane-logs.html)
and identify every serving API server. Delivery is best effort. Missing evidence blocks cutover.

## 1. Prepare AWS and node infrastructure

- Use your existing infrastructure workflow to prepare the EKS cluster and node
  pool. For a CloudFormation-managed node group, keep changes in its owning stack.
  For a Terraform-managed cluster, follow the
  [Terraform handoff](production-installation-preparation.md#use-a-terraform-managed-eks-cluster).
  Follow [Kubernetes preparation](kubernetes.md) before installing the chart.
  Use this same cluster for Compute, Configuration and Secrets. Prepare
  PostgreSQL, verified TLS, DNS, routing, storage and an enforced NetworkPolicy
  implementation.
- Qualify every eligible Linux node using the
  [stock Box node checks](../../../deploy/runtime/strands-box/profiles/README.md).
  Verify NodeRestriction and a protected placement label, the actual runc
  RuntimeClass, enforced AppArmor and seccomp bytes, private user namespaces,
  UID mapping, dropped capabilities, no privilege escalation and restored inner
  proc masks. Restrict node placement and profile administration to trusted
  identities. Generate seccomp from the actual Restricted control on that node.
  If the generator rejects the runtime defaults, stop and qualify the new
  baseline. Do not copy a profile from a different node or exempt the RuntimeClass.
- Establish an independent, continuously enforced transition fence. It must
  block enrollment, material delivery, queued and recoverable work, tenant
  writers, old ReplicaSets and release reinstatement, autoscalers, GitOps,
  alternate binders and guard removal. It must survive application restarts and
  guard loss while allowing only the intended initialization-hook, database and
  target API startup effects at first. Permit the verified successor Worker only
  at its own stage, after rechecking queues, leases and background producers.
  An ingress block or stopped Worker is insufficient.
  If the fence cannot be enforced, remain at bootstrap.

Match Controller, chart, OCC, Gateway and companion versions. Pin images by
digest. [Build the companion](../integrations/build-strands-box-companion.md)
from the pinned Gateway. See the
[production prerequisites](production-installation-preparation.md).
For admission, follow [the tenant transition in this guide](#4-fence-drain-and-bind-the-tenant).

## 2. Bootstrap with Pod Security Restricted

Use Bash in the matched checkout with locked dependencies. Set the site to Helm
release `oce` in `openclaw-system`, as required by the shared examples.

```bash
export RELEASE=oce CONTROL_NAMESPACE=openclaw-system
export CONTROL_PLANE_NAMESPACE="$CONTROL_NAMESPACE"
```

Set `OCC_INPUT_DIRECTORY` to a fresh private directory under an operator-owned
0700 parent. Use `umask 077`, retain the pinned kubeconfig and context, and do
not print protected files or enable shell tracing.

Prepare the ordinary [site JSON](installation-profiles.md). Add `stockBox` and
replace the entire `channels` object with the one below.
Set `runtime.nodeSelector` to Linux, the companion architecture and protected
pool label. Keep Gateway placement separate.

```json
{
  "stockBox": {
    "phase": "bootstrap",
    "companionImage": "registry.example.org/oce/box@sha256:<digest>",
    "policyVersion": "v1.36",
    "bootstrapNamespace": "stock-box-unused-<unique-name>"
  },
  "channels": { "managedEgress": false }
}
```

Verify the bootstrap target does not exist and never create or register it.
Render offline and require `preflight.json` to report `ok: true`.

```bash
set -euo pipefail
umask 077
node scripts/render-installation-profile.ts --profile stock-box \
  --input "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" \
  --out-dir "$OCC_INPUT_DIRECTORY/bootstrap"
jq -e '.ok == true and (.errors | length) == 0' "$OCC_INPUT_DIRECTORY/bootstrap/preflight.json" >/dev/null
```

Follow [production installation](production-installation.md) for startup,
database, authentication and routing. Run prerequisite checks and prepare
the startup Secret with `bootstrap/` as the input root for `installation.yaml`
and `values.yaml`. Keep absolute kubeconfig and manifest paths.

Restore the original input root and verify checksums. Leave the bootstrap
credentials Secret absent so OCC generates the key. Install once and protect
the receipt.

```bash
unset OCC_BOOTSTRAP_KEY_FILE
INSTALL_RECEIPT_DIRECTORY="$OCC_INPUT_DIRECTORY/install-receipt"
occ installation install --release "$RELEASE" \
  --chart deploy/helm/openclaw-enterprise \
  --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  --kube-namespace "$CONTROL_NAMESPACE" \
  --values "$OCC_INPUT_DIRECTORY/bootstrap/values.yaml" \
  --receipt "$INSTALL_RECEIPT_DIRECTORY" --wait-timeout 10m
```

In the same shell, verify that `OCC_URL` points to this installation and
[authenticate](production-installation.md#authenticate-to-the-production-api).
Record the server-owned Installation ID and verify the release, images and
mounted startup Secret identity.

Use `occ namespace list` to find the empty bootstrap Namespace `default`.
Set `NAMESPACE_ID` to its server-assigned ID. Follow
[Namespace preparation](production-agents.md#prepare-each-namespace)
to discover its backing Kubernetes Namespace, grant the three tenant RoleBindings
and verify `occ namespace get "$NAMESPACE_ID"` reports `ready`. Record its OCE
ID, canonical Kubernetes name, UID, resourceVersion, Active phase, ownership and
Gateway membership. Require enforce, audit and warn all `restricted`, with no
Agent or material present.

## 3. Capture inputs and prepare offline

Before changing Pod Security enforcement, set `OLD` to the startup Secret name
verified on the mounted API and Worker templates. Capture complete effective
values and that Secret using the pinned context and control namespace.

```bash
helm get values "$RELEASE" --all -o json \
  --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" > "$OCC_INPUT_DIRECTORY/effective-values.json"
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" get secret "$OLD" -o json \
  > "$OCC_INPUT_DIRECTORY/current-secret.json"
SECRET_UID="$(jq -er .metadata.uid "$OCC_INPUT_DIRECTORY/current-secret.json")"
export SECRET_UID
SECRET_RV="$(jq -er .metadata.resourceVersion "$OCC_INPUT_DIRECTORY/current-secret.json")"
export SECRET_RV
```

Bind the startup Secret [once](production-upgrade.md#bind-the-installation-once)
while the API is reachable and the tenant is Restricted. Set `INSTALLATION_ID`
from the authenticated API. Reject conflicting ownership and skip a matching
annotation.

```bash
set -euo pipefail
binding=$(jq -er --arg id "${INSTALLATION_ID:?}" '
  (.metadata.annotations // {}) as $a |
  if ($a | has("openclaw.dev/installation-id") | not) then "bind"
  elif $a["openclaw.dev/installation-id"] == $id then "bound"
  else error("conflicting installation binding") end
' "$OCC_INPUT_DIRECTORY/current-secret.json")
if [[ "$binding" == bind ]]; then
  jq -n --arg uid "$SECRET_UID" --arg rv "$SECRET_RV" --arg id "$INSTALLATION_ID" \
    --slurpfile old "$OCC_INPUT_DIRECTORY/current-secret.json" '
    [{op:"test",path:"/metadata/uid",value:$uid},
     {op:"test",path:"/metadata/resourceVersion",value:$rv}] +
    (if $old[0].metadata.annotations == null then
      [{op:"add",path:"/metadata/annotations",value:{"openclaw.dev/installation-id":$id}}]
     else [{op:"add",path:"/metadata/annotations/openclaw.dev~1installation-id",value:$id}] end)
  ' > "$OCC_INPUT_DIRECTORY/startup-binding.patch"
  kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
    --namespace "$CONTROL_NAMESPACE" patch secret "$OLD" --type=json \
    --patch-file "$OCC_INPUT_DIRECTORY/startup-binding.patch" -o name
fi
```

Read back the same Secret UID,
exact annotation and data. Recapture the current Secret after binding and after
the later drain, rejecting identity, annotation or data drift. Prepare `bind-request.json` with exactly the following fields. Paths
resolve relative to that request file.

```json
{
  "direction": "bind",
  "bootstrapSite": "stock-bootstrap.json",
  "values": "effective-values.json",
  "secret": "current-secret.json",
  "installationId": "<authenticated-installation-id>",
  "tenant": {
    "namespaceId": "<OCE-Namespace-ID>",
    "namespaceName": "<canonical-Kubernetes-name>",
    "namespaceUid": "<current-UID>",
    "policyVersion": "v1.36"
  },
  "predecessor": {
    "name": "<mounted-Secret-name>",
    "uid": "<current-Secret-UID>",
    "resourceVersion": "<current-Secret-resourceVersion>",
    "sha256": "<SHA-256-of-exact-mounted-installation-file-bytes>"
  },
  "successorName": "<new-unused-Secret-name>"
}
```

```bash
node scripts/prepare-stock-box-transition.ts \
  --input "$OCC_INPUT_DIRECTORY/bind-request.json" \
  --out-dir "$OCC_INPUT_DIRECTORY/bind-prepared"
```

Review the immutable create-only `successor-secret.json` and complete
`api-values.json` and `worker-values.json`. Render both with the matched chart
and `helm template --is-upgrade --kube-version 1.36.0`. Verify every resource,
all three startup Secret references, exact file bytes and checksum, unchanged
images, distinct hook attempt IDs and API/Worker replicas 1/0 then 1/1. The bound
profile's values alone do not switch startup Secrets. Do not normalize YAML to
make a predecessor comparison pass.

Save exactly the four tenant fields as `tenant.json`. In `admission-pins.json`, set only
`creatorUid` (ReplicaSet creator), `operator` and `operatorUid` (distinct
transition ServiceAccount), `gatewayMembership`, `nodeSelectorKey` and
`nodeSelectorValue` from verified identities and labels. Use full ServiceAccount
usernames (`system:serviceaccount:<namespace>:<name>`). Set `CREATOR_SA` to the creator.

Add `Audit` alongside `Deny` on primary bindings only. Kubernetes reports one
denial in the response. Reserve the shared failure annotation for the primary.

```bash
TENANT_NAMESPACE="$(jq -er .namespaceName "$OCC_INPUT_DIRECTORY/tenant.json")"
export TENANT_NAMESPACE
COMPANION_IMAGE="$(jq -er .stockBox.companionImage "$OCC_INPUT_DIRECTORY/stock-bootstrap.json")"
export COMPANION_IMAGE
OCE_STOCK_TENANT_ADMISSION="$(jq -c . "$OCC_INPUT_DIRECTORY/tenant.json")"
export OCE_STOCK_TENANT_ADMISSION
OCE_STOCK_ADMISSION_PINS="$(jq -c . "$OCC_INPUT_DIRECTORY/admission-pins.json")"
export OCE_STOCK_ADMISSION_PINS
env -u OCE_STOCK_ADMISSION_SET node deploy/runtime/strands-box/admission/render.mjs \
  "$TENANT_NAMESPACE" "$COMPANION_IMAGE" "$CREATOR_SA" |
  jq -e '(.items[] | select(.kind == "ValidatingAdmissionPolicyBinding").spec.validationActions) += ["Audit"]' \
  > "$OCC_INPUT_DIRECTORY/guard.json"
```

In a separate shell, the security administrator sets `SECURITY_INPUT_DIRECTORY`,
`SECURITY_KUBECONFIG_FILE` and `SECURITY_CONTEXT` independently. Verify and set
`TENANT_NAMESPACE`, `COMPANION_IMAGE` and `CREATOR_SA` to the same pins.

```bash
set -euo pipefail
umask 077
OCE_STOCK_TENANT_ADMISSION="$(jq -c . "$SECURITY_INPUT_DIRECTORY/tenant.json")"
export OCE_STOCK_TENANT_ADMISSION
OCE_STOCK_ADMISSION_PINS="$(jq -c . "$SECURITY_INPUT_DIRECTORY/admission-pins.json")"
export OCE_STOCK_ADMISSION_PINS
OCE_STOCK_ADMISSION_SET=reserve node deploy/runtime/strands-box/admission/render.mjs \
  "$TENANT_NAMESPACE" "$COMPANION_IMAGE" "$CREATOR_SA" \
  > "$SECURITY_INPUT_DIRECTORY/reserve-guard.json"
jq -e '
  [.items[] | {kind, name:.metadata.name, policy:(.spec.policyName // .metadata.name)}]
  | sort_by(.name) | group_by(.name)
  | (map(.[0].name) == ["oce-strands-box-reserve", "oce-strands-box-scheduling-reserve", "oce-strands-box-tenant-reserve"])
    and all(.[]; (map(.kind) | sort) == ["ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding"]
      and all(.[]; .name == .policy))
' "$SECURITY_INPUT_DIRECTORY/reserve-guard.json" >/dev/null
```

Require identical restrictions and pins. Check Kubernetes, cluster and EKS
grants. Neither administrator may change the other's set or acquire that access.

Save the rendered Worker `OCC_CHART_GATEWAY_ROUTING` JSON as `chart-routing.json`.
Verify agreement across API, Worker and Installation check Job in both stages,
and Gateway name and namespace against tenant membership. Keep
[Gateway routing](../../reference/gateway-routing.md) outside `installation.yaml`.

Before drain or Agent creation, inspect the synthetic Deployment's image,
command, namespace, placement and references. **Server dry-run only. Never apply it.**

```bash
node tests/fixtures/render-stock-box-admission.ts \
  --site "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" \
  --tenant "$OCC_INPUT_DIRECTORY/tenant.json" \
  --routing "$OCC_INPUT_DIRECTORY/chart-routing.json" \
  --out-dir "$OCC_INPUT_DIRECTORY/admission-input"
```

Verify narrow impersonation and dry-run rights for positive and negative
identities in the tenant and a controlled foreign test namespace.

## 4. Fence, drain and bind the tenant

Under the independent fence, serialize Helm writers. Stop on pending release
changes, paused or unobserved Deployments, deletion, drift, outstanding Jobs or
unknown writers. With fresh UID and resourceVersion checks, scale the unpaused
API and Worker to zero. Verify no replicas or terminating Pods remain, nothing
can restart them and the release, Secret and prepared inputs still match.

While Restricted, inspect Namespace managedFields. Add missing `enforce-version`,
`audit-version` and `warn-version` labels at `v1.36` with one fresh
UID/resourceVersion-tested JSON Patch. Stop on conflicts, unexpected ownership
or Compute Apply fields that could prune the pins. Do not force SSA or omit
Apply-owned fields. Restored enforce may have shared same-value ownership.

**Isolated rehearsal only.** Verify the primary alone under Restricted,
with no reserve policies or bindings present. Unset `OCE_STOCK_ADMISSION_SET`
and omit `OCE_STOCK_ADMISSION_SET=reserve` from the first probe command below.
Exercise evaluation failure, weakening, policy loss and binding loss here.
Verify that ordinary noncompliant Pods remain denied.

**Target cluster.** Keep the tenant Restricted and fenced through both rounds.
The security administrator installs the reserve alone.

```bash
kubectl --kubeconfig "$SECURITY_KUBECONFIG_FILE" --context "$SECURITY_CONTEXT" \
  create --dry-run=server -f "$SECURITY_INPUT_DIRECTORY/reserve-guard.json" -o name
kubectl --kubeconfig "$SECURITY_KUBECONFIG_FILE" --context "$SECURITY_CONTEXT" \
  create -f "$SECURITY_INPUT_DIRECTORY/reserve-guard.json" -o name
```

Use a separate caller already authorized for both Binding routes and Namespace
updates. Set `OCE_STOCK_CHECK_CALLER` to its username. Permit narrow creator
and operator impersonation. Never extend controller permissions. Run this
private proxy in another shell. Stop it after all checks.

```bash
kubectl --kubeconfig "$CHECK_KUBECONFIG_FILE" --context "$CHECK_CONTEXT" proxy \
  --unix-socket="$OCC_INPUT_DIRECTORY/admission.sock"
```

In the OCE shell, save each probe result privately. Before adding the primary,
verify all seven reserve cases and the reserve inventory on every serving API
server as described below.

```bash
export OCE_STOCK_CHECK_SOCKET="$OCC_INPUT_DIRECTORY/admission.sock"
export OCE_STOCK_CHECK_CALLER
OCE_STOCK_ADMISSION_SET=reserve node tests/fixtures/verify-stock-box-restricted.ts \
  --site "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" --creator "$CREATOR_SA"
```

Leave the reserve intact. The OCE operator installs the primary separately.

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  create --dry-run=server -f "$OCC_INPUT_DIRECTORY/guard.json" -o name
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  create -f "$OCC_INPUT_DIRECTORY/guard.json" -o name
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  get validatingadmissionpolicies,validatingadmissionpolicybindings \
  -o json > "$OCC_INPUT_DIRECTORY/live-guards.json"
```

Repeat with both sets enforcing.

```bash
OCE_STOCK_ADMISSION_SET=both node tests/fixtures/verify-stock-box-restricted.ts \
  --site "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" --creator "$CREATOR_SA"
```

`requires-audit-review` leaves cutover blocked. For **each server in both rounds**:

1. Match each `auditID` to one trusted `ResponseComplete` event. Verify cluster,
   time, caller, impersonation, dry-run URI, operation and status. Map events to
   the current server roster using authenticated routing or control plane logs.
   Retain evidence for all seven cases per server, including any replacement.
   A load balancer address alone is insufficient.
2. Require Pod and operator approvals, native Restricted denial and four guard denials
   (preStop, both Binding routes, unauthorized transition). Round one names
   only the reserve. Round two can name either. For **each** round-two guard
   denial, decode the event annotation
   `validation.policy.admission.k8s.io/validation_failure`. Require exact JSON
   equality with that request's `requiredFailures`, including primary policy,
   binding, rule index, message and both actions.
3. Compare live specs against reviewed manifests, accounting for API defaults.
   Verify generations, type checks, `Fail`, `Deny`, custody and the fence.
   Match Namespace and guard UIDs/resourceVersions across receipts and fresh
   inventory. After round two, confirm that all six reserve objects stayed
   unchanged and verify both complete sets before cutover.

On drift, failure or uncertainty, stay Restricted. Keep the fence and guards.
Reconcile partial creates by UID before recovery. Never disable admission to
force attribution.

Confirm the [tenant is empty](../../reference/drivers/kubernetes-compute/configuration.md#guarded-stock-box-tenant).
Check for workload Pods and any controllers that could recreate them.

Only after all gates pass may the pinned operator change enforce alone to
`baseline` with fresh UID and resourceVersion tests. Read back the same UID and
ownership. Audit and warn stay `restricted`. All three versions stay `v1.36`.

Run the [admission checker](../../../deploy/runtime/strands-box/admission/check.mjs)
against the synthetic Deployment using the same proxy.

```bash
export OCE_STOCK_CHECK_FOREIGN_TENANT="$FOREIGN_TEST_NAMESPACE"
OCE_STOCK_ADMISSION_SET=both node deploy/runtime/strands-box/admission/check.mjs "$CREATOR_SA" \
  < "$OCC_INPUT_DIRECTORY/admission-input/approved-deployment.json"
```

Check the approved shape and every expected refusal. Qualify template writers,
UPDATE, status, ephemeral containers, resize and bindings under their real
identities. On failure, keep the fence closed. Reconcile any uncertain change
before restoring Restricted on the verified UID under both guards.

## 5. Create the successor and upgrade twice

Recheck release state, fence, both admission sets, tenant UID and six labels, predecessor
UID/resourceVersion and bytes, unused successor name and current database
identity/schema. Server-dry-run the successor, create it once and verify its new
UID, immutable flag, type, complete data and Installation ID. Protect both Secret
names from replacement. There is no cross-object transaction.

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" create --dry-run=server \
  -f "$OCC_INPUT_DIRECTORY/bind-prepared/successor-secret.json" -o name
# Recheck all pins before the create-only request.
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" create \
  -f "$OCC_INPUT_DIRECTORY/bind-prepared/successor-secret.json" -o name
```

Before each upgrade, retain the preceding hook receipt and record the intended
revision and distinct attempt ID. Both upgrades rerun initialization hooks.

```bash
helm upgrade "$RELEASE" deploy/helm/openclaw-enterprise \
  --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" \
  --values "$OCC_INPUT_DIRECTORY/bind-prepared/api-values.json" --wait --timeout 10m
```

Before stage two, verify the completed hook, database identity, ready API Pod
with the successor mounted, and successor Worker ReplicaSet at zero through
owner UIDs. Require no predecessor Pod or old writer. Recheck the fence, both
admission sets, queues, leases and producers before permitting the successor Worker.

```bash
helm upgrade "$RELEASE" deploy/helm/openclaw-enterprise \
  --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" \
  --values "$OCC_INPUT_DIRECTORY/bind-prepared/worker-values.json" --wait --timeout 10m
```

Verify the new hook and Worker Pod, mounted bytes, Installation ID, release
revision, unchanged rights, Configuration and Secrets isolation, and bound
Compute's no-Namespace-apply behavior. The Worker can claim work immediately.
Do not use `--atomic`, `--force`, `--install`, `--no-hooks` or automatic rollback.

Keep enrollment and credential delivery closed. Installed qualification needs a
separately authorized exception for one isolated synthetic Agent, invented
credential and controlled TLS Responses origin. Verify readiness, both chat
histories, nested masks, UID mapping, arbitrary-child isolation, route refusals,
Stop/removal and cleanup; close the exception. Git, managed model grants, real
provider credentials and production need separate acceptance.

## 6. Retire or recover

While bound and guarded at Baseline, block new work, Stop Agents, remove material
and verify absence. Fence and drain again. Restore enforce to `restricted` with
a fresh UID/resourceVersion-tested change under the guard. Keep audit/warn
Restricted and all version pins. Prepare an `unbind` request from the current
bound Secret and effective values with a fresh successor name. Repeat offline
review, create-only successor and the two upgrades toward bootstrap. Verify the
ordinary Compute Apply preserves all six labels. After unbound verification, keep the fence closed against a return to Baseline.
Each administrator may retire their own tenant lock before normal OCE Namespace
deletion. Keep protection until Restricted is independently verified. Never adopt a replacement tenant UID by name.

On rollout, rollback or operation uncertainty, stop. Retain both Secrets, both
admission sets, fence, hook receipts and release history. Reconcile the exact
effect before recovery. Never replay an unknown submission. Do not restore a bound
release under Restricted or an unbound writer under Baseline. Retire obsolete
Secrets only after no Pod, Job, ReplicaSet, release history or automation can
restore their references, using UID and resourceVersion deletion preconditions.
Use the separate [production upgrade](production-upgrade.md) for image changes.
