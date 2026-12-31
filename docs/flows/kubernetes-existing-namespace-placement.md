---
created: 2026-08-25
updated: 2026-12-25
last_updated_session: authoring-run/f02c7b52-2b14-4406-b85c-34cc4e3cd8db
---

# Existing Kubernetes Namespace Placement Flow

## Overview

An Installation administrator explicitly selects an operator-owned Kubernetes
namespace while creating its platform Namespace. The running worker verifies
authorization and isolation, binds exact tenant identity, and preserves the
namespace after deletion. Other tenants retain deterministic managed placement;
existing managed namespaces created with the previous deterministic name remain
in place when their tenant markers and OpenClaw manager label are exact.

## Entry Points

- Trigger: `POST /namespaces` with optional `existingNamespace`, subsequent
  worker provisioning or deletion, and Configuration CRUD.
- `packages/occ/src/namespace-operations.ts:createNamespace`
- `apps/controller/src/worker.ts:ControllerWorker.authorizeNamespace`
- `apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.ensureNamespace`
- Assumptions: the operator exclusively dedicates an existing, `Active`
  namespace to its tenant and prepares its external-lifecycle annotation,
  restricted Pod Security labels, and tenant-local RoleBindings before the API
  request. The worker cannot verify foreign-Pod absence. The caller holds both
  Namespace-create and Installation-`administer` authorization.

Before this flow starts, API and worker startup load the Installation YAML and
Kubernetes Compute validates `resources.namespace.quota`. Counted resources
must pass the native integer-precision rule: `pods: "1.5"` is refused with a
quota diagnostic before persistence or namespace operations. CPU `"500m"` and
whole-count suffixes retain their values. See the [configuration reference](../reference/drivers/kubernetes-compute/configuration.md#images-and-resources).

## Flow

```mermaid
graph TD
  A["Create platform Namespace"] --> B{"existingNamespace selected"}
  B -->|no| C["Provision deterministic managed namespace"]
  C --> J{"Tenant marker already exists"}
  J -->|current or previous managed name| H
  J -->|wrong name or ownership conflict| K["Fail closed"]
  B -->|yes| D["Authorize administer and persist unique selection"]
  D --> E["Running worker reauthorizes and verifies exact external namespace"]
  E --> F["Bind generated tenant identity while preserving external manager"]
  F --> G["Provision owned infrastructure and mark Namespace ready"]
  G --> H["Place workloads and ConfigMaps in the bound namespace"]
  H --> I["Delete orphans and owned infrastructure; retain external ownership"]
```

## Execution Trace

### 1. Authorize and persist explicit external selection

`packages/occ/src/namespace-operations.ts:createNamespace`

`internal/occcli/cli.go:namespaceCommand` checks whether the caller supplied
`--existing-namespace` before creating its HTTP client. An explicitly supplied
value, including an empty string, must be a DNS-1123 label of 1 through 63
characters. Invalid values return a local error without a request. Omitting
the flag retains managed placement; an empty adoption flag cannot select it.
`internal/occclient/client.go:Client.CreateNamespace` sends an admitted nonempty
selection to the same API operation below. The HTTP `201` reply must identify a Namespace
with a valid ID, the requested name and the requested placement. On HTTP
`408`, `5xx`, or an unreadable or mismatched success reply, `Client.postCreation`
preserves the status, any `Retry-After` delay and any body read error.
Creation may have succeeded. The CLI tells
the operator to list and inspect Namespaces and avoid resending the request.

`POST /namespaces` accepts `{ "name": "support", "existingNamespace":
"customer-support-prod" }`. Omitting `existingNamespace` keeps ordinary managed
placement and creates the current `oce-<hash15>` namespace name when no tenant
namespace already exists. Existing-namespace selection requires ordinary
Namespace-create permission plus Installation-level `administer` and the
selected bundled Kubernetes Compute Driver; Docker or external
Compute selections reject it with `409`. OCC persists the exact physical name
with its generated platform Namespace ID before queuing worker provisioning.
Partial database uniqueness prevents simultaneous active claims for the same name.

### 2. Reauthorize and bind the exact external namespace

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.ensureNamespace`

The running worker rechecks Installation `administer` immediately before
adoption. Compute reads the exact selected Kubernetes namespace and requires
`Active` status, `openclaw.dev/namespace-lifecycle: external`, all three
restricted Pod Security labels, and no foreign tenant markers or NetworkPolicies.
It binds its full Namespace-ID label and matching Namespace-ID annotation
together through a `resourceVersion`-guarded, non-forced patch; concurrent
ownership changes fail safely while preserving the manager and unrelated
metadata. Missing targets, termination, foreign ownership or additive policies,
ambiguous identity, and revoked authorization fail closed without managed
fallback. A missing worker RoleBinding keeps provisioning pending; a missing
API RoleBinding instead makes subsequent Configuration operations return `503`.
`KubernetesComputeDriver.validateConfiguration` checks counted quota precision
through `resource-quantities.ts:hasIntegerQuotaPrecision` during startup, before
`ensureNamespace` can copy these values into the ResourceQuota. Invalid counts
therefore do not enter this adoption phase. This does not validate quota capacity
or establish that a cluster is reachable.

Compute reconciles its owned quota, limit range, and isolation policies; no
worker pause, restart, or Installation setting is needed.

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.networkPolicies`
renders `allow-dns` with UDP and TCP ports `53` and `5353`, scoped to the
[configured DNS peer](../reference/drivers/kubernetes-compute/networking-and-isolation.md#networking).

For the separate [preprovisioned Namespace profile](../reference/drivers/kubernetes-compute/preprovisioned-namespace.md),
`KubernetesComputeDriver.verifyExistingNetworkPolicies` compares admitted specs
with the declared operator policies before initialization. The operator-owned
`OpenShellSandboxDriver.ensureNamespaceWorkspace` check uses the same
`drivers/kubernetes/network-policy.ts:networkPolicySpecToJson` projection on both
observed and configured specs. It restores the SDK ingress alias and accepts
omitted empty rule lists only for explicitly selected policy directions. Other
spec differences still stop preparation; neither check repairs the policy.

### 3. Colocate Configuration and workload resources

With the optional Helm tenant RoleBinding CronJob, Compute first creates the
managed Kubernetes namespace with its Namespace ID and Gateway membership
labels. Without the tenant Worker grant, Compute returns pending and the Worker
defers setup. The administrator verifies both Helm admission guards and grants
access to the [chart job](../../deploy/helm/openclaw-enterprise/templates/tenant-rolebindings.yaml).
The [reconciler](../../deploy/helm/openclaw-enterprise/files/reconcile-tenant-bindings.mjs)
checks for an admission denial, lists eligible namespaces across all pages, and
compares the three RoleBindings with their desired values. It skips matching
bindings and applies the Worker binding after both API bindings succeed. On a
failed grant, it moves on to the next namespace and reports a Job failure so the
next scheduled Job can retry. When Compute finishes setup, the Worker records
`ready`. The manual binding path remains available.
See [automatic tenant RoleBindings](../guides/deploy/production-agents.md#enable-automatic-tenant-rolebindings).

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.reconcileDnsPorts`

When preparing an Agent in a ready Namespace, Compute extends the installed
tenant and dedicated Gateway DNS policies with missing ports. It verifies exact
ownership and the configured DNS peer, then patches with the observed UID and
resource version. The patch preserves the installed Pod selector, existing
ports, peers, and other rules; policies from before network profiles continue
to admit other Agents' unprofiled Pods. Conflicts fail the preparation pass
without overwriting concurrent changes. A complete DNS grant causes no write.

`apps/controller/src/drivers/configuration/kubernetes/index.ts:KubernetesConfigurationDriver`

Configuration discovers the bound backing namespace by tenant label for each
ConfigMap operation. Managed discovery fails closed when multiple Kubernetes
Namespaces claim the tenant, when the claiming object lacks the full
`openclaw.dev/namespace` label and `openclaw.dev/namespace-id` annotation, or
when a managed namespace name is neither the current `oce-<hash15>` form nor the
previous `oce-<slug>-<hash12>` form. The previous form is accepted only for an
already discovered namespace with `app.kubernetes.io/managed-by=openclaw-enterprise`;
new managed namespaces still use the current name. Explicitly external Namespace
provisioning rejects Configuration creation with `409` until the worker marks
the Namespace `ready`. Compute uses the same resolved namespace for workloads,
dedicated Agent-owned shared PersistentVolumeClaims, private gateway state
claims, credentials, and deletion cleanup. Existing exact Namespace, Agent,
version, service-account, and child-resource ownership checks remain unchanged.
Version retirement preserves the current gateway and its owned claims; final
gateway teardown removes the exact-owned private and shared claims by UID.

### 4. Preserve externally owned namespaces during deletion

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.deleteNamespace`

OCC first rejects deletion while Agents, Configurations, Secrets, service
accounts, or other Namespace contents remain. Any object still carrying this Namespace's ownership (the
`app.kubernetes.io/managed-by=openclaw-enterprise` and `openclaw.dev/namespace`
labels plus the `openclaw.dev/namespace-id` annotation) is therefore an orphan,
for example a Configuration ConfigMap whose create applied but whose transaction
then failed. Compute deletes such ConfigMaps and ServiceAccounts by UID, and such
Secrets too when repository credentials are enabled, the only setup in which the
single-cluster chart lets the worker list Secrets. Two-cluster Compute keeps
Secrets and Configurations in the control-plane namespace, which it deletes. A failed list or delete keeps the Namespace `deleting`.
Compute then removes its owned `openclaw-quota`,
`openclaw-limits`, `allow-dns`, `allow-gateway-ingress`, and `default-deny`
objects, preserving default-deny until last. External namespace objects, their
tenant markers, RoleBindings, the operator's Secrets, and unrelated resources
remain untouched.
Deleting a failed selection that was never bound to either tenant marker also
leaves the external namespace untouched; partial or foreign markers fail
closed. An already-missing namespace counts as deleted. After deleting an
unclaimed failed tenant, an administrator can correct preparation and retry.

Retained markers block readoption. If the `openclaw.dev/namespace` label
or `openclaw.dev/namespace-id` annotation names another tenant, deletion of
the failed selection fails permanently and its status stays `deleting`.

Preserve the Kubernetes namespace. Before clearing any markers, follow the
[reuse checks](../reference/namespaces.md#ownership-and-supported-operations).
All tenant markers present must identify the same earlier OCC Namespace.
If they disagree or you cannot confirm OCC finished deleting that Namespace,
leave the markers in place. Otherwise, the operator can clear that Namespace's
stale label and annotation and, in single-cluster Compute, its
`openclaw.dev/gateway-namespace` label. Then
[retry deletion](../reference/namespaces.md#failure-semantics-and-limitations)
for the failed selection. Completing that retry establishes only that the
failed selection was deleted. Managed namespaces retain their existing
complete-deletion lifecycle.

## Debugging and Verification

- Before creating the platform Namespace, inspect external lifecycle,
  restricted Pod Security labels, tenant-local RoleBindings, NetworkPolicies,
  and Installation `administer` authorization. After provisioning, verify exact
  `openclaw.dev/namespace` identity and the `namespace-id` annotation.
- A refused selection reports only `status: "failed"` in the API. The worker's
  `worker.completed` line for `namespace.ensure` carries
  `code: NAMESPACE_INCOMPLETE` and a `reason` naming the failed check, for
  example the tenant marker key (`openclaw.dev/namespace` label,
  `openclaw.dev/namespace-id` annotation or `openclaw.dev/gateway-namespace`
  label) that names a different Namespace. It never logs that marker's value, the
  other Kubernetes namespace that already claims the tenant, or the name of a
  NetworkPolicy the Namespace does not own; list those with `kubectl`. Old
  tenant markers are usually left by an earlier OCC Namespace on the same
  Kubernetes namespace.
- In single-cluster Compute without repository credentials, an orphaned
  Secret outlives deletion. List Secrets labelled `openclaw.dev/namespace=<id>`
  and `app.kubernetes.io/managed-by=openclaw-enterprise` with `kubectl`, and
  delete those whose `openclaw.dev/namespace-id` annotation is also `<id>`.
- Run `node --test tests/conformance/kubernetes-compute.test.mjs` for driver
  contract coverage, including current managed placement, previous managed-name
  discovery, duplicate-claim rejection, foreign ownership rejection, and cleanup
  through the resolved namespace.
- Run `node --test tests/integration/kubernetes-compute-provisioning-real.test.mjs` against
  the explicitly selected disposable cluster documented in `AGENTS.md`.
  Missing cluster infrastructure is an explicit verification gap.

## Related docs

- [Existing namespace specification](../../specs/.archive/12-kubernetes-existing-namespaces.md)
- [Platform design](../design.md)
- [Kubernetes Compute Driver](../reference/drivers/kubernetes-compute.md)
- [Production Kubernetes deployment](../guides/deploy.md)
- [Configuration Driver flow](configuration-driver.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-25 08:03: Check the returned Namespace identity before reporting success. (authoring-run/f02c7b52-2b14-4406-b85c-34cc4e3cd8db - 7c08432b9f5172e2a2b553485edf089b37b11f4c)

- 2026-12-25 02:10: Cover unreadable creation responses. (authoring-run/583b6bf2-c500-4101-bdb3-c4b2578712d1 - d862635ec1c1ad9a298fe53614818bc5bcd83287)

- 2026-12-21 10:43: Trace admission activation, grant ordering, and retries. (authoring-run/94b24cce-bc44-4c32-ad5f-de0c88d39d49 - 6711dc24905b1567764740bb3f7fe067bba3c4b3)

- 2026-12-16 19:05: Trace Namespace recovery after a response body read fails. (authoring-run/7adf458e-df22-43f0-b282-18faae15dd1f - 6888942ec998ee2d36a9a07c50f3cf9685403d28)

- 2026-12-16 18:51: Explain how the CLI reports an uncertain Namespace creation result. (authoring-run/19109c61-856d-4482-bf44-80d2c9bb903f - 44c75db49efb0e5e53662bcee8289cd18d3ae354)

- 2026-11-23 15:30: Verify the marked tenant before retrying a failed selection. (authoring-run/cf4336a8-7bdc-4a0b-bdae-84b275c7b44a - 17c71bd601a523a0606797f89f741dbaa1dc00ce)

- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
- 2026-11-07 22:02: Trace the startup quota precision prerequisite before namespace placement. (authoring-run/0e565cf9-f7ee-4e08-8c3f-e680ea2b0b94 - 9b23338c49448b9fc56d637a53bd0d71ec3be76b)

- 2026-11-06 17:40: Trace admitted empty NetworkPolicy rule lists in both operator-owned checks. (authoring-run/22fe6796-3f06-49bf-bb59-d9ac13bb66f7 - eb1ea7a5a6bf1bc706a41e00246cb795ed8dd703)

- 2026-10-23 17:00: Deletion sweeps orphaned OCE-owned ConfigMaps, ServiceAccounts and, with repository credentials, Secrets. (fix-1400)
- 2026-10-09 20:19: Refuse an explicitly empty CLI adoption flag before creating a client. (authoring-run/ee7a6b77-c247-4a57-8aa7-cfc15eb650a5 - c4cc1d9f23f9bebac8fd82881561cce48fb4fc6a)

- 2026-10-06 18:55: A refused selection logs its reason in `worker.completed`, naming foreign markers by key only. (fix-d521)
- 2026-10-06 18:40: Name all three tenant markers that block readoption, the stuck deletion of a failed selection over foreign markers, and the reasonless `failed` status. (dogfood-r38)
- 2026-10-01 16:45: Trace additive DNS port updates during Agent preparation in already-ready Namespaces. (authoring-run/0cfc470c-ba88-4a95-86e0-35123f0de703 - d419e4e49513233c39f8975328902141a52d0a96)
- 2026-10-01 15:40: Documented the accompanying allow-dns change to permit UDP and TCP port 5353 alongside port 53. (authoring-run/a4c4fa72-fa88-4660-a8ef-25b347c15dcc - 4cab4887b863904bb7190599fc27cd93ecdef246)
- 2026-09-25 01:58: Documented managed namespace-name upgrade compatibility and resolved-namespace cleanup. (authoring-run/e9e7299c-b7ba-46de-9e24-fd8bb4b76388 - 8d256c22f13a0c79f1b7b9db617e895a503f1305)
- 2026-09-01 19:09: Corrected existing-namespace storage cleanup to final gateway teardown and removed the PR-number prefix from the title. (01a05f95-dd80-7011-990f-d1c46b5bb3cc - aa366c49c44834d59f74994c5fd37fb8096f169f)
- 2026-08-28 21:20: Removed the retired local-test Compute Driver from current selection boundaries. (01a036f4-cf1d-7cc1-bbc1-000879038ac8 - 3ec166eb5fae39ed0f51ffb5ebd93338c4a2db94)
- 2026-08-28 17:58: Updated moved feature-reference links for the documentation organization. (01a036f4-cf1d-7cc1-bbc1-000879038ac8 - 4270aa29b7015562049f46c6027962fd85b584a9)
- 2026-08-26 00:44: Traced explicit administrator-selected placement, persisted ownership, running-worker adoption, and fail-closed tenant cleanup. (01a03a24-5bf5-73f0-bc5c-21830985a7c2 - bcf21fb1bc6b)
- 2026-08-25 20:46: Simplified placement to tenant-label discovery and externally owned infrastructure cleanup. (01a03a24-5bf5-73f0-bc5c-21830985a7c2 - 05f06c051bf4)
