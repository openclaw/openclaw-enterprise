# Install OCE with Strands Box on EKS

On fresh EKS 1.36, install [managed stock Box](installation-profiles.md#choose-a-profile)
for one empty managed tenant.
For OpenShell, see [EKS setup](eks-openshell-setup.md).

Rehearse [guard loss and writer controls](../integrations/build-strands-box-companion.md#verify-eks-admission-through-maintenance),
a saved Agent with synthetic credentials and recovery to Restricted in isolation.
Start at Restricted. Before Baseline, verify that only the trusted `box-workload`
launcher can unmask outer `/proc` and that it restores masks before Agent startup.

Before installation, identify every serving API server and verify trusted
[EKS audit events](https://docs.aws.amazon.com/eks/latest/userguide/control-plane-logs.html)
from each. Recheck before cutover.

## 1. Prepare AWS and node infrastructure

- Follow [Kubernetes](kubernetes.md) and
  [production prerequisites](production-installation-preparation.md) for PostgreSQL,
  verified TLS, DNS, routing, storage and NetworkPolicy enforcement. Use one cluster for Compute,
  Configuration and Secrets. Manage CloudFormation node groups through
  their stack. For Terraform use the [EKS handoff](production-installation-preparation.md#use-a-terraform-managed-eks-cluster).
- After nodes join, [collect EKS addresses](prerequisite-diagnosis.md#collect-eks-addresses).
  Match API egress and `controlPlane.clusterCidrs` to `apiCidrs`. Match webhook
  ingress to `eks.webhookCidrs`. Verify each prerequisite webhook admits requests.
  With cert-manager, require a Ready certificate.
- As EKS administrator, verify the
  [`oce-strands-box` RuntimeClass](../../../deploy/runtime/strands-box/admission/runtime-class.yaml)
  uses `runc`. Create it if absent. Preserve scheduling restrictions.
  [Qualify each eligible Linux node](../../../deploy/runtime/strands-box/profiles/README.md).
  Verify NodeRestriction, the protected placement label,
  enforced AppArmor and seccomp bytes, private user namespaces, UID mapping, dropped capabilities,
  no privilege escalation and restored inner proc masks. Restrict placement and
  profile administration to trusted identities. Generate seccomp from that
  node's Restricted control. On refusal, stop and qualify the defaults.
  Never copy another node's profile or exempt the RuntimeClass.
- Maintain an independent fence across restarts and guard loss. Except for each
  step’s named operations, block writers, queued and recoverable work, old
  ReplicaSets, autoscalers, GitOps, restores, alternate binders and guard removal.
  Closing ingress or stopping Workers alone is insufficient. Stay at bootstrap
  without this fence.

Match controller, chart, OCC and Gateway. Pin images by digest. Build the
[companion](../integrations/build-strands-box-companion.md) from that Gateway.

## 2. Bootstrap with Pod Security Restricted

Use Bash and locked dependencies in the matching checkout. Match exports
and commands to `controlPlane.releaseName` and `controlPlane.namespace`.

```bash
export RELEASE=oce CONTROL_NAMESPACE=openclaw-system
export CONTROL_PLANE_NAMESPACE="$CONTROL_NAMESPACE"
```

Use a fresh absolute `OCC_INPUT_DIRECTORY`. Own it and its parent (0700).
Use one writer, no links, `umask 077` and pinned kubeconfig/context.
Never trace or print protected files.

In [site JSON](installation-profiles.md), set `channels.managedEgress` to
`false`. Keep the [cluster exclusions](../../reference/drivers/kubernetes-compute/configuration.md#network)
in `channels.excludedCidrs`. Omit `codex`, `repository`, `publicGithubRead`,
`runtime.codexSeccompProfile` and `runtime.modelProvider`. The
`runtime.nodeSelector` requires `kubernetes.io/os: "linux"`, `kubernetes.io/arch`
(`arm64` or `amd64`) and a `node-restriction.kubernetes.io/` pool key outside
the RuntimeClass selector (reusing a selector key can block the wrong-pool probe
before policy evaluation). Place Gateways separately.

```json
{
  "sandboxNetworkPolicyDefaults": [],
  "stockBox": {
    "phase": "bootstrap",
    "credentialDelivery": "managed",
    "companionImage": "registry.example.org/oce/box@sha256:<digest>",
    "policyVersion": "v1.36",
    "bootstrapNamespace": "stock-box-unused-<unique-name>"
  }
}
```

Omission enables [public Git](../../reference/repository-credentials/public-git-reads.md#select-the-default); `[]` disables defaults.

Unsupported Agents need [manual deletion](../../reference/agents.md#deletion),
including revisions and workspace data. Use
[managed OpenAI inference](../../reference/drivers/strands-box.md#use-a-managed-openai-source).

Verify the bootstrap target is absent. Never create or register it.
Require `ok: true`.

```bash
set -euo pipefail
umask 077
node scripts/render-installation-profile.ts --profile stock-box \
  --input "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" \
  --out-dir "$OCC_INPUT_DIRECTORY/bootstrap"
jq -e '.ok == true and (.errors | length) == 0' "$OCC_INPUT_DIRECTORY/bootstrap/preflight.json" >/dev/null
```

Follow [production installation](production-installation.md) for database,
authentication and routing. For prerequisites through startup Secret creation,
point `OCC_INPUT_DIRECTORY` at its `bootstrap/` output. Use absolute kubeconfig
and manifest paths. Restore the directory setting and verify checksums.
Leave the bootstrap credentials Secret absent for OCC key generation.

Under Restricted, permit the hooks, database, API, operator setup and initial
Worker reconciliation of `default`. Keep enrollment and credential delivery
closed pending qualification except for the approved synthetic Agent.
Install once and protect the receipt.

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

In this shell verify `OCC_URL`, [authenticate](production-installation.md#authenticate-to-the-production-api)
and set `INSTALLATION_ID` from the API. Verify release, images and mounted Secret identity.

For `default`, [export `NAMESPACE_ID` and look up `TENANT_NAMESPACE`](production-agents.md#use-a-driver-managed-kubernetes-namespace).
Verify ownership and Restricted before [granting the three tenant RoleBindings](production-agents.md#grant-tenant-rolebindings).
Then require `ready` from `occ namespace get "$NAMESPACE_ID"`.
Record both identities, including Kubernetes name, UID, resourceVersion, ownership
and Gateway membership. Require Active, Restricted enforce/audit/warn and
no Agents or material.

In the isolated rehearsal, verify unbound Compute Apply during provisioning.
Find the Worker ServiceAccount’s `patch` of that namespace in EKS audit logs.
Require `fieldManager=openclaw-enterprise-compute` and a 2xx `ResponseComplete` event.

## 3. Capture inputs and prepare offline

Set `OLD` to the Secret mounted by both Deployment templates. Capture inputs before changing enforcement.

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
from the authenticated API. The startup Secret must carry no labels and no
annotations besides `openclaw.dev/installation-id` (rejecting e.g.
`kubectl apply` annotations). Reject conflicting ownership and skip a matching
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

Refresh `current-secret.json`. Match binding, UID and bytes now and
after drain. Use its resourceVersion. Match site `controlPlane.controllerImage`
to live Helm `images.controller`. Paths are relative to `bind-request.json`.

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

Review immutable, create-only `successor-secret.json`. Render `api-values.json`
and `worker-values.json` with the matching chart and
`helm template --is-upgrade --kube-version 1.36.0`, checking all three startup
Secret references, exact bytes, checksum, unchanged images, distinct hook
attempt IDs and API/Worker replicas 1/0 then 1/1. Bound profile values alone
cannot switch Secrets. Never normalize YAML to pass the predecessor check.

Save exactly the four tenant fields as `tenant.json`. In `admission-pins.json`, set only
`creatorUid` (ReplicaSet creator), `operator` and `operatorUid` (distinct
transition ServiceAccount), `gatewayMembership` (`openclaw-enterprise.io/gateway`
label, 12 lowercase hex chars), `nodeSelectorKey` and `nodeSelectorValue` from
verified identities and labels. Use full ServiceAccount usernames
(`system:serviceaccount:<namespace>:<name>`). Set `CREATOR_SA` to the creator.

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
env -u OCE_STOCK_ADMISSION_SET node deploy/runtime/strands-box/admission/render.ts \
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
OCE_STOCK_ADMISSION_SET=reserve node deploy/runtime/strands-box/admission/render.ts \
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

Verify narrow impersonation and dry-run rights in both the tenant and a
controlled foreign namespace. Complete the
[writer checks](../integrations/build-strands-box-companion.md#verify-eks-admission-through-maintenance)
on the target. Keep effective permissions under review through recovery.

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

**Rehearsal only.** Test the primary alone under Restricted without reserve
objects, verifying all seven cases per server. Run the first probe below with
`OCE_STOCK_ADMISSION_SET` unset. Rehearse loss separately under Baseline with
independent protection. Never inject faults on the target.

**Target cluster.** Stay fenced and Restricted through both rounds.
The independent security administrator installs the reserve alone.

```bash
kubectl --kubeconfig "$SECURITY_KUBECONFIG_FILE" --context "$SECURITY_CONTEXT" \
  create --dry-run=server -f "$SECURITY_INPUT_DIRECTORY/reserve-guard.json" -o name
kubectl --kubeconfig "$SECURITY_KUBECONFIG_FILE" --context "$SECURITY_CONTEXT" \
  create -f "$SECURITY_INPUT_DIRECTORY/reserve-guard.json" -o name
```

Use a separate trusted caller (distinct from creator, operator and
`system:kube-scheduler`) authorized for `/version`, `selfsubjectreviews` create,
reading the tenant Namespace and admission objects, tenant `pods` create, both
Binding routes, Namespace updates, and narrow user+UID impersonation of the
creator and operator. Set `OCE_STOCK_CHECK_CALLER` to its username. Never extend
controller rights. Protect this private proxy as operator access and run it
separately.

```bash
kubectl --kubeconfig "$CHECK_KUBECONFIG_FILE" --context "$CHECK_CONTEXT" proxy \
  --unix-socket="$OCC_INPUT_DIRECTORY/admission.sock"
```

In the OCE shell, save results privately. Verify the reserve round before adding the primary.

```bash
export OCE_STOCK_CHECK_SOCKET="$OCC_INPUT_DIRECTORY/admission.sock"
export OCE_STOCK_CHECK_CALLER
OCE_STOCK_ADMISSION_SET=reserve node tests/fixtures/verify-stock-box-restricted.ts \
  --site "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" --creator "$CREATOR_SA" \
  > "$OCC_INPUT_DIRECTORY/restricted-reserve.json"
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
  --site "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" --creator "$CREATOR_SA" \
  > "$OCC_INPUT_DIRECTORY/restricted-both.json"
```

`requires-audit-review` leaves cutover blocked. For **each server in both rounds**:

1. Match each `auditID` to one trusted `ResponseComplete` event (cluster, time,
   caller, impersonation, dry-run URI, operation and status). Map events to the
   current server roster via authenticated routing or control-plane logs; retain
   all seven cases per server, including replacements. A load balancer address
   alone is insufficient.
2. Require Pod and operator approvals, native Restricted denial and four guard
   denials (preStop, both Binding routes, unauthorized transition). Round one
   names only the reserve; round two can name either. For **each** round-two
   guard denial, decode `validation.policy.admission.k8s.io/validation_failure`
   and require exact JSON equality with that request's `requiredFailures`
   (primary policy, binding, rule index, message and both actions).
3. Compare live specs against reviewed manifests (accounting for API defaults),
   verifying generations, type checks, `Fail`, `Deny`, custody and the fence.
   Match Namespace and guard UIDs/resourceVersions across receipts and fresh
   inventory; after round two, confirm all six reserve objects stayed unchanged.

On drift or failure, stay Restricted under step 6's failure rule; reconcile
partial creates by UID and never disable admission to force attribution.

Confirm the [tenant is empty](../../reference/drivers/kubernetes-compute/configuration.md#guarded-stock-box-tenant)
with no workload Pods or controllers that could recreate them.

Only after all gates pass may the pinned operator switch `enforce` alone to
`baseline` with fresh UID/resourceVersion tests, then read back the same UID,
ownership, `restricted` audit/warn and `v1.36` versions.

Run the [admission checker](../../../deploy/runtime/strands-box/admission/check.ts)
through the same proxy with `FOREIGN_TEST_NAMESPACE` set to an existing,
separate controlled namespace, saving each run privately.

```bash
results="$(mktemp "$OCC_INPUT_DIRECTORY/baseline.XXXXXXXX")"
export OCE_STOCK_CHECK_FOREIGN_TENANT="$FOREIGN_TEST_NAMESPACE"
OCE_STOCK_ADMISSION_SET=both node deploy/runtime/strands-box/admission/check.ts "$CREATOR_SA" \
  < "$OCC_INPUT_DIRECTORY/admission-input/approved-deployment.json" > "$results"
```

Require exit zero, final approval and all 40 managed cases. Reject partial output. Match each unique
`Audit-ID` and HTTP status to one trusted `ResponseComplete` per server as
above. Count only named denials with audit-confirmed primary failures.

Compare inventories before and after. Qualify template writers, UPDATE, status,
ephemeral containers, resize and bindings under actual identities. After each
session and before delivery, stop the proxy, retire temporary impersonation and
verify denial. On failure, follow step 6's failure rule before restoring
Restricted on the same UID under both guards.

## 5. Create the successor and upgrade twice

Recheck step 4’s release, fence, guards, tenant pins, predecessor bytes/UID/RV,
unused successor name and database identity/schema. Protect both Secret names against
replacement. Create once. Verify UID, immutability, type, full data and Installation ID.

```bash
create=(kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" --namespace "$CONTROL_NAMESPACE"
  create -f "$OCC_INPUT_DIRECTORY/bind-prepared/successor-secret.json" -o name)
"${create[@]}" --dry-run=server || exit 1
# Recheck all pins.
"${create[@]}"
```

Upgrades rerun initialization. Save the previous hook receipt, intended
revision and fresh attempt ID.
Do not use `--atomic`, `--force`, `--install`, `--no-hooks` or automatic rollback.

```bash
helm upgrade "$RELEASE" deploy/helm/openclaw-enterprise \
  --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" \
  --values "$OCC_INPUT_DIRECTORY/bind-prepared/api-values.json" --wait --timeout 10m
```

Verify hook completion, database identity, ready API mounting the successor
and successor Worker ReplicaSet at zero by owner UID. Exclude predecessor Pods
and old writers. Abandon via step 6. Recheck fence, guards, queues, leases,
producers and saved overrides (without `--all`). Workers can claim immediately.

```bash
set -o pipefail
helm get values "${RELEASE:?}" --kubeconfig "${KUBECONFIG_FILE:?}" --kube-context "${CONTEXT:?}" \
  --namespace "${CONTROL_NAMESPACE:?}" -o json |
  jq -se --slurpfile expected "${OCC_INPUT_DIRECTORY:?}/bind-prepared/api-values.json" \
    'length==1 and (.[0]|type=="object") and .==$expected' >/dev/null || exit 1
helm upgrade "${RELEASE:?}" deploy/helm/openclaw-enterprise \
  --kubeconfig "${KUBECONFIG_FILE:?}" --kube-context "${CONTEXT:?}" --namespace "${CONTROL_NAMESPACE:?}" \
  --values "${OCC_INPUT_DIRECTORY:?}/bind-prepared/worker-values.json" --wait --timeout 10m
```

Verify the hook, Worker Pod, mounted bytes, Installation ID, revision, unchanged rights,
Configuration and Secrets isolation, and no Namespace Apply by bound Compute.

[Save the upgrade baseline](../integrations/build-strands-box-companion.md#plan-eks-maintenance).

Keep enrollment and credential delivery closed. For [qualification](https://github.com/openclaw/openclaw-enterprise/blob/183cd43234ba3d8a3ed97447c9be97800f21a4a1/specs/rfcs/20261125-stock-box-launch.md#acceptance-criteria),
obtain separate approval for one isolated synthetic Agent, its model Source
grant and a controlled TLS Responses origin. Verify readiness, both chat
histories, nested masks, UID mapping, arbitrary-child isolation, route refusals,
Stop/removal and cleanup. Close the exception. Git, two-Agent delivery, real
provider credentials and production need separate acceptance.

## 6. Retire or recover

Freeze new work, retain both guards and reconcile submissions. Scaling leaves
Helm’s saved `worker.replicaCount` unchanged.

- **Completed bind** (`1` or `"1"`). Under Baseline, Stop Agents and remove material.
- **API-only bind** (`0` or `"0"`). Match Helm history, revision, effective values, hook attempt,
  mounts and replicas to the completed first upgrade. Require zero Workers,
  no prior bound Worker start and no outstanding second upgrade. Never edit
  saved counts or start that Worker for recovery.

Verify emptiness, drain and recheck as in step 4. The pinned operator restores
`enforce` alone to `restricted` with fresh UID/resourceVersion tests, verifies
all three Restricted modes at `v1.36`, blocks return to Baseline, and verifies
[native Restricted enforcement](../integrations/build-strands-box-companion.md#verify-restored-enforcement)
on every server **before unbinding**.

Copy `stock-bootstrap.json` into a fresh private `OCC_INPUT_DIRECTORY`.
After a verified controller upgrade, update only the copy’s `controlPlane.controllerImage`.
Set `OLD` to the bound Secret. Repeat step 3’s capture, checking step 5’s UID/bytes.
Use `direction: "unbind"`, unchanged tenant pins, fresh predecessor details
and an unused successor name in `unbind-request.json`.

```bash
node scripts/prepare-stock-box-transition.ts \
  --input "$OCC_INPUT_DIRECTORY/unbind-request.json" \
  --out-dir "$OCC_INPUT_DIRECTORY/unbind-prepared"
```

With `unbind-prepared`, repeat step 3’s offline review and step 5’s Secret
creation and upgrades. Check fresh attempt IDs and API-only results before
enabling the Worker. After restart, verify both hooks, release, original UID
and all six labels. [Save the unbound baseline](../integrations/build-strands-box-companion.md#plan-eks-maintenance).
The Worker skips setup for a `ready` Namespace. Recheck the UID and all six
labels after each later Compute Apply.

Reverify Restricted independently and block reentry before either administrator
retires a tenant lock for deletion. Never adopt a replacement UID.

On drift, failure or uncertainty, stop. Retain both Secrets, both admission sets,
the fence, hook receipts and release history. Reconcile before recovery.
Never replay uncertain submissions, restore a bound release under Restricted
or restore an unbound writer under Baseline. Retire Secrets with UID/resourceVersion
preconditions only when nothing can restore their references.
