# Install OCE with Strands Box on EKS

Use the `stock-box` profile and standard Helm chart for one empty managed tenant
on a fresh Amazon EKS 1.36 installation. For OpenShell, follow the
[EKS setup guide](eks-openshell-setup.md).

Start at Restricted. Before switching to Baseline, verify that only the trusted
`box-workload` launcher can unmask outer `/proc`. It must restore masks before
Agent startup.

Rehearse on an isolated cluster before rollout. Require
[guard loss and writer checks](../integrations/build-strands-box-companion.md#verify-eks-admission-through-maintenance),
a saved Agent with synthetic credentials and a verified return to Restricted.
Keep ordinary enrollment closed until qualification passes.

Before installation, identify every serving API server and require trusted
[EKS audit events](https://docs.aws.amazon.com/eks/latest/userguide/control-plane-logs.html)
from each. Missing events block cutover.

## 1. Prepare AWS and node infrastructure

- Follow [Kubernetes](kubernetes.md) and
  [production prerequisites](production-installation-preparation.md) for PostgreSQL,
  verified TLS, DNS, routing, storage and NetworkPolicy enforcement. Use one cluster for Compute,
  Configuration and Secrets. Manage CloudFormation node groups through
  their stack. For Terraform use the [EKS handoff](production-installation-preparation.md#use-a-terraform-managed-eks-cluster).
- After nodes join, [collect EKS addresses](prerequisite-diagnosis.md#collect-eks-addresses).
  Update infrastructure policies until API egress matches `apiCidrs` and webhook
  ingress matches `eks.webhookCidrs`. Verify admission through each prerequisite
  webhook and a Ready certificate if using cert-manager. Set `controlPlane.clusterCidrs`
  to `apiCidrs`.
- Have the EKS administrator [qualify each eligible Linux node](../../../deploy/runtime/strands-box/profiles/README.md).
  Verify NodeRestriction, the protected placement label, actual `runc`
  [`oce-strands-box` RuntimeClass](../../../deploy/runtime/strands-box/admission/runtime-class.yaml),
  enforced AppArmor and seccomp bytes, private user namespaces, UID mapping, dropped capabilities,
  no privilege escalation and restored inner proc masks. Restrict placement and
  profile administration to trusted identities. Generate seccomp from that
  node's Restricted control; on refusal, stop and qualify the new defaults. Never
  copy another node's profile or exempt the RuntimeClass.
- Enforce an independent, continuous transition fence across restarts and guard loss:
  block enrollment, material delivery, queued work, competing writers (tenant,
  old ReplicaSets, autoscalers, GitOps, release restores, alternate binders) and
  guard removal. Permit only planned hook/API stages, then the verified successor
  Worker at its stage. Blocking ingress or stopping a Worker alone is insufficient.
  Without this fence, stay at bootstrap.

Match controller, chart, OCC, Gateway and [companion](../integrations/build-strands-box-companion.md).
Build from the pinned Gateway. Use image digests.

## 2. Bootstrap with Pod Security Restricted

As OCE operator, use Bash and locked dependencies in the matching checkout.
Match these exports to `controlPlane.releaseName` and `controlPlane.namespace`.

```bash
export RELEASE=oce CONTROL_NAMESPACE=openclaw-system
export CONTROL_PLANE_NAMESPACE="$CONTROL_NAMESPACE"
```

Set `OCC_INPUT_DIRECTORY` to a fresh private directory under an operator-owned
0700 parent. Use `umask 077` and the pinned kubeconfig and context throughout.
Never print protected files or enable tracing.

In [site JSON](installation-profiles.md), add `stockBox`, replace `channels`,
and omit unsupported `codex`, `repository`, `publicGithubRead`,
`runtime.codexSeccompProfile` and `runtime.modelProvider` fields. Set
`runtime.nodeSelector` to `kubernetes.io/os: "linux"`, `kubernetes.io/arch`
(`arm64` or `amd64`) and a `node-restriction.kubernetes.io/` pool key outside
the RuntimeClass selector (reusing a selector key can block the wrong-pool probe
before policy evaluation). Keep Gateway placement separate.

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
the startup Secret with `OCC_INPUT_DIRECTORY` temporarily pointed at
`$OCC_INPUT_DIRECTORY/bootstrap` for `installation.yaml` and `values.yaml`.
Keep absolute kubeconfig and manifest paths, then restore `OCC_INPUT_DIRECTORY`
and verify checksums. Leave the bootstrap credentials Secret absent so OCC
generates the key. Install once and protect the receipt.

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

In the same shell verify the installation URL `OCC_URL`, [authenticate](production-installation.md#authenticate-to-the-production-api)
and record the server-owned Installation ID. Verify release, images and mounted Secret identity.

From `occ namespace list`, set `NAMESPACE_ID` for `default`.
[Prepare the Namespace and all three RoleBindings](production-agents.md#prepare-each-namespace).
Require `ready` from `occ namespace get "$NAMESPACE_ID"`.
Record both Namespace identities, including Kubernetes name, UID,
resourceVersion, ownership and Gateway membership. Require Active,
Restricted enforce/audit/warn and no Agents or material.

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

Refresh `current-secret.json`. Verify exact binding, unchanged UID and bytes
now and after drain. Use the refreshed resourceVersion. In `bind-request.json`,
include exactly these fields. Paths are relative to this request.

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

Run the [admission checker](../../../deploy/runtime/strands-box/admission/check.mjs)
through the same proxy with `FOREIGN_TEST_NAMESPACE` set to an existing,
separate controlled namespace, saving each run privately.

```bash
results="$(mktemp "$OCC_INPUT_DIRECTORY/baseline.XXXXXXXX")"
export OCE_STOCK_CHECK_FOREIGN_TENANT="$FOREIGN_TEST_NAMESPACE"
OCE_STOCK_ADMISSION_SET=both node deploy/runtime/strands-box/admission/check.mjs "$CREATOR_SA" \
  < "$OCC_INPUT_DIRECTORY/admission-input/approved-deployment.json" > "$results"
```

Require exit zero and final approval (missing, malformed or repeated `Audit-ID`
values fail the run; keep partial output for diagnosis only). Match each case's
ID and HTTP status to one trusted `ResponseComplete` event per server as above,
counting only the named denial and audit-confirmed primary failures.

Compare inventories before and after. Qualify template writers, UPDATE, status,
ephemeral containers, resize and bindings under actual identities. After each
session and before delivery, stop the proxy, retire temporary impersonation and
verify denial. On failure, follow step 6's failure rule before restoring
Restricted on the same UID under both guards.

## 5. Create the successor and upgrade twice

Recheck step 4's release, fence, guards, tenant pins, predecessor bytes/UID/RV,
unused successor name and database identity/schema. Protect both Secret names
against replacement, create once, and verify UID, immutability, type, full data
and Installation ID.

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" create --dry-run=server \
  -f "$OCC_INPUT_DIRECTORY/bind-prepared/successor-secret.json" -o name
# Recheck all pins before the create-only request.
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" create \
  -f "$OCC_INPUT_DIRECTORY/bind-prepared/successor-secret.json" -o name
```

Each upgrade reruns initialization. Save the previous hook receipt, intended
revision and fresh attempt ID first.

```bash
helm upgrade "$RELEASE" deploy/helm/openclaw-enterprise \
  --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" \
  --namespace "$CONTROL_NAMESPACE" \
  --values "$OCC_INPUT_DIRECTORY/bind-prepared/api-values.json" --wait --timeout 10m
```

Verify the completed hook, database identity, ready API with successor mounted,
and successor Worker ReplicaSet at zero by owner UID. Exclude predecessor Pods
and old writers. To abandon this completed stage, follow step 6.
Recheck fence, guards, queues, leases and producers before permitting the Worker.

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

After binding, [save the upgrade baseline](../integrations/build-strands-box-companion.md#plan-eks-maintenance).

Keep enrollment and credential delivery closed. For [qualification](https://github.com/openclaw/openclaw-enterprise/blob/183cd43234ba3d8a3ed97447c9be97800f21a4a1/specs/rfcs/20261125-stock-box-launch.md#acceptance-criteria),
obtain separate approval for one isolated synthetic Agent, invented
credential and controlled TLS Responses origin. Verify readiness, both chat
histories, nested masks, UID mapping, arbitrary-child isolation, route refusals,
Stop/removal and cleanup. Close the exception. Git, managed model grants, real
provider credentials and production need separate acceptance.

## 6. Retire or recover

Block new work, keep both guards and the fence, and reconcile all submissions
(scaling leaves Helm's saved `worker.replicaCount` unchanged):

- **Completed bind** (`1` or `"1"`): at Baseline, Stop Agents and remove material.
- **API-only bind** (`0` or `"0"`): match Helm history, deployed revision,
  effective values, hook attempt, mounts and replicas to the completed first
  upgrade; require zero Workers, no prior bound Worker start and no outstanding
  second upgrade. Never edit saved counts or start that Worker to recover.

Verify emptiness, drain and recheck as in step 4. The pinned operator restores
`enforce` alone to `restricted` with fresh UID/resourceVersion tests, verifies
all three Restricted modes at `v1.36`, blocks return to Baseline, and verifies
[native Restricted enforcement](../integrations/build-strands-box-companion.md#verify-restored-enforcement)
on every server **before unbinding**.

In a fresh private `OCC_INPUT_DIRECTORY`, set `OLD` to the bound Secret name,
capture effective values and Secret as in step 3 (matching step 5's UID/bytes),
copy the original `phase: "bootstrap"` site JSON (`stock-bootstrap.json`), and
write `unbind-request.json` with `direction: "unbind"`, the same tenant pins,
refreshed predecessor details and an unused successor name.

```bash
node scripts/prepare-stock-box-transition.ts \
  --input "$OCC_INPUT_DIRECTORY/unbind-request.json" \
  --out-dir "$OCC_INPUT_DIRECTORY/unbind-prepared"
```

Repeat step 3's offline review and step 5's Secret creation and two upgrades
using `unbind-prepared` (verifying its fresh attempt IDs and API-only checks
before enabling the unbound Worker). Verify both hooks, the final release and
all six labels after ordinary Compute Apply, then
[save the unbound baseline](../integrations/build-strands-box-companion.md#plan-eks-maintenance).
Reverify Restricted independently and block reentry before either administrator
retires a tenant lock for deletion. Never adopt a replacement UID.

**Failure rule:** stop on drift, failure or uncertainty; retain both Secrets,
both admission sets, the fence, hook receipts and release history; reconcile
before recovery. Never replay an unknown submission, restore a bound release
under Restricted or restore an unbound writer under Baseline. Retire Secrets
with UID/resourceVersion preconditions only when nothing can restore their
references.
