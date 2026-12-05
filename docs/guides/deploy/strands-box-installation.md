# Install OCE with Strands Box on EKS

Use this guide for a fresh installation on Amazon EKS 1.36 with one empty,
managed tenant. OpenShell remains the default. For Strands Box, render the
`stock-box` profile and use `occ installation install` with the same OCE Helm chart.

Start with the tenant at Restricted. Before switching it to Baseline, verify
that admission policies reserve the unmasked outer `/proc` for the trusted Box
launcher container. The launcher restores the masks before it starts the Agent.

| Who                                | What they prepare                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------ |
| EKS administrator                  | A compatible node pool, kernel, runtime, enforced profiles, placement and networking |
| Independent security administrator | Reserve policies and bindings protected from other writers                           |
| OCE operator                       | Site inputs, chart installation, primary policies, tenant transition and recovery    |

Rehearse on an isolated cluster with the exact target configuration before any
live rollout. Verify a saved Agent and the return to Restricted with synthetic credentials.
Keep ordinary enrollment closed until both pass.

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
database, authentication and routing. For prerequisite checks and startup Secret
preparation, use `bootstrap/` as the input root and its rendered
`installation.yaml` and `values.yaml`; retain the absolute kubeconfig and manifest
path. Restore the original input root, verify checksums, and leave the bootstrap
credentials Secret absent for default OCC generation. Install once and protect
the receipt.

```bash
occ installation install --release "$RELEASE" \
  --chart deploy/helm/openclaw-enterprise \
  --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  --kube-namespace "$CONTROL_NAMESPACE" \
  --values "$OCC_INPUT_DIRECTORY/bootstrap/values.yaml" \
  --receipt "$OCC_INPUT_DIRECTORY/install-receipt" --wait-timeout 10m
```

[Authenticate](production-installation.md#authenticate-to-the-production-api),
record the server-owned Installation ID and verify the release, images and
mounted startup Secret identity. Run `occ namespace list` and select the empty
`default` Namespace created by bootstrap. Record its server-assigned ID as
`NAMESPACE_ID`. Follow [Namespace preparation](production-agents.md#prepare-each-namespace)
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

Prepare admission inputs independently. Save `tenant.json` containing exactly
the four tenant fields above. Save `admission-pins.json` containing exactly
`creatorUid`, `operator`, `operatorUid`, `gatewayMembership`, `nodeSelectorKey`
and `nodeSelectorValue`. Use the actual ReplicaSet creator ServiceAccount name and UID, a distinct
authorized transition operator ServiceAccount name and UID, the tenant's Gateway
membership and the protected node label. Set `CREATOR_SA` to the full creator
identity. Render the primary set in the OCE operator's private directory.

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
  "$TENANT_NAMESPACE" "$COMPANION_IMAGE" "$CREATOR_SA" \
  > "$OCC_INPUT_DIRECTORY/guard.json"
```

In a separate shell, the independent cluster security administrator sets
`SECURITY_INPUT_DIRECTORY`, `SECURITY_KUBECONFIG_FILE` and `SECURITY_CONTEXT` to
independently controlled inputs and credentials. Independently verify and set
`TENANT_NAMESPACE`, `COMPANION_IMAGE` and `CREATOR_SA` to the same pinned values,
then render the reserve set:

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

Compare the two sets. Paired policies must have identical restrictions and
pins. Check who can change either set through Kubernetes (including cluster
grants) and EKS. Neither administrator may change the other's set or grant
themselves that access. Keep the final protection in place until Restricted
is restored and re-entry is blocked.

Generate the test Deployment offline, before creating an Agent or draining
the API. It uses the stock renderer and synthetic references. Inspect the
image, command, namespace, placement and references. **Use it only as input
to a server dry-run. Never apply it.**

Save the reviewed `OCC_CHART_GATEWAY_ROUTING` JSON as `chart-routing.json`.
Use the exact value in the rendered Worker container. Check that the API,
Worker and Installation check Job agree in both stages. Verify the Gateway
name and namespace against the tenant's membership label. Keep routing out
of `installation.yaml`. See [Gateway routing](../../reference/gateway-routing.md).

```bash
node tests/fixtures/render-stock-box-admission.ts \
  --site "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" \
  --tenant "$OCC_INPUT_DIRECTORY/tenant.json" \
  --routing "$OCC_INPUT_DIRECTORY/chart-routing.json" \
  --out-dir "$OCC_INPUT_DIRECTORY/admission-input"
```

Use the actual full `system:serviceaccount:<namespace>:<name>` identities.
Verify the checker's narrow impersonation and dry-run rights for the intended
and negative identities in the tenant and a controlled foreign test namespace.
Stay Restricted if any check fails.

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

The Restricted probe requires exactly **one** set. In a separate isolated
primary-only rehearsal, use the primary creation commands below and run the
probe with `OCE_STOCK_ADMISSION_SET` unset. Keep that rehearsal Restricted.

On the target, the security administrator installs the reserve first.

```bash
kubectl --kubeconfig "$SECURITY_KUBECONFIG_FILE" --context "$SECURITY_CONTEXT" \
  create --dry-run=server -f "$SECURITY_INPUT_DIRECTORY/reserve-guard.json" -o name
kubectl --kubeconfig "$SECURITY_KUBECONFIG_FILE" --context "$SECURITY_CONTEXT" \
  create -f "$SECURITY_INPUT_DIRECTORY/reserve-guard.json" -o name
```

For the checks, use a separate authenticated test caller already authorized to
submit both Binding requests and a Namespace update. Set `OCE_STOCK_CHECK_CALLER`
to that username. Allow narrowly scoped impersonation of the creator for Pod
tests and the operator for its Namespace control. Never extend controller
permissions to make a probe pass. Start this caller's proxy in another private
shell, keep its socket private and stop it after both checks.

```bash
kubectl --kubeconfig "$CHECK_KUBECONFIG_FILE" --context "$CHECK_CONTEXT" proxy \
  --unix-socket="$OCC_INPUT_DIRECTORY/admission.sock"
```

In the shell containing the OCE inputs, check the reserve on each serving path.
The probe uses server dry-runs. A denial from RBAC, a missing target or a
different policy cannot count as the expected refusal.

```bash
export OCE_STOCK_CHECK_SOCKET="$OCC_INPUT_DIRECTORY/admission.sock"
export OCE_STOCK_CHECK_CALLER
OCE_STOCK_ADMISSION_SET=reserve node tests/fixtures/verify-stock-box-restricted.ts \
  --site "$OCC_INPUT_DIRECTORY/stock-bootstrap.json" --creator "$CREATOR_SA"
```

The OCE operator installs the primary with separate credentials.

```bash
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  create --dry-run=server -f "$OCC_INPUT_DIRECTORY/guard.json" -o name
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  create -f "$OCC_INPUT_DIRECTORY/guard.json" -o name
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  get validatingadmissionpolicies,validatingadmissionpolicybindings \
  -o json > "$OCC_INPUT_DIRECTORY/live-guards.json"
```

With both sets installed, stop using the single-set probe. Verify all policies
and bindings, specs, UIDs, generations, type checks, `Fail`, `Deny`, custody
and the fence. Require independent evidence for each set on each serving
path. An overlap denial identifies only the named pair. If you cannot verify
the other set, **stay Restricted**. Never remove the last protection to force
a particular denial.

In the isolated rehearsal, exercise evaluation failure, weakening, policy
loss and binding loss. Check that ordinary noncompliant Pods remain denied.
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
identities. Keep the fence closed on failure or uncertainty.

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
