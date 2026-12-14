---
status: Proposed
implementation_status: Not implemented
author: sjenning
---

# Proposal: run OCE workloads under restricted Pod admission policies

- **ID:** RFC-20261211-openshift-restricted-v2
- **Created:** 2026-12-11
- **Last updated:** 2026-12-11
- **Related:** [Gateway and Harness storage split](0003-gateway-harness-storage-split.md), [RuntimeClass ownership](0041-runtimeclass-agnostic-deployment.md)

<a id="problem-and-decision"></a>

## Summary

Run the OpenClaw Control Plane (OCC) and standard Kubernetes Agent workloads
under restrictive Pod admission policies without exemptions for OpenClaw
Enterprise (OCE). On OpenShift, the stock `restricted-v2` Security Context
Constraint (SCC) assigns workload identities without extra SCC grants. On
plain Kubernetes, [Pod Security Admission](https://kubernetes.io/docs/concepts/security/pod-security-admission/)
(PSA) validates workload Pods against
the [Restricted Pod Security Standard](https://kubernetes.io/docs/concepts/security/pod-security-standards/#restricted)
(`restricted`). PSA does not assign identities, so OCE supplies its existing
numeric defaults there.

## Motivation

The [Helm Pod security helper](../../deploy/helm/openclaw-enterprise/templates/_helpers.tpl)
and [Kubernetes Compute Driver](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
request user ID (UID) and primary group ID (GID) 1000. Stock `restricted-v2`
rejects a UID or filesystem group outside the project's allocated ranges.
Removing the numeric defaults on a PSA-only cluster could leave volume roots
inaccessible or prevent the kubelet from verifying that the named image user
`node` is nonroot. The [runtime image](../../deploy/runtime/Dockerfile) creates
`/home/node/.codex` and `generated_images` with UID 1000 and mode `0700`.

## Goals

- Bootstrap OCC through Helm and run Embedded OpenClaw and Kubernetes-hosted
  Dedicated Codex under both stock `restricted-v2` SCC and PSA enforcing
  `restricted`, without additional SCC grants or PSA exemptions.
- Keep Agent state private and usable after Pod replacement in the same
  namespace. Preserve Gateway and Harness storage separation.
- Keep the same install and Agent lifecycle on both platforms. Do not require
  another admission component on a cluster that uses PSA alone.

## Non-goals

Do not add or change SCCs, namespace UID ranges, ordinary Kubernetes
RoleBindings, or how OCE sets PSA labels. Operators enforce `restricted` for
the namespaces they administer. Do not migrate existing claims to another UID
or move them to a different namespace.

Provider-owned OpenShell and Strands Box workloads, the Helm Pod-log collector
that uses `hostPath`, and custom Codex `Localhost` seccomp profiles are outside
the qualification scope. This proposal does not expand where direct model
credentials are allowed. Operators provide any required routing infrastructure
separately. This proposal does not change that infrastructure.

<a id="design"></a>

## Proposal

### Select who assigns Pod identity

The Installation operator chooses whether OCE or an admission policy supplies
numeric identity fields. In the `openclaw` and `codex`
[installation profiles](../../docs/guides/deploy/installation-profiles.md), set
`controlPlane.podIdentity: admission` when cluster admission assigns a numeric
nonroot UID and a filesystem group. The renderer writes
`controlPlane.podIdentity: admission` to Helm values and
`drivers.compute.configuration.podIdentity: admission` to the Installation YAML.
Operators who prepare the files separately must set both values. Agent authors
cannot select a mode.

| Target                                     | Profile setting                            | Who supplies the Pod identity                                                                                                                                            |
| ------------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Kubernetes with PSA enforcing `restricted` | Omit `controlPlane.podIdentity`.           | Helm and Compute set `runAsUser: 1000` and `runAsGroup: 1000`. Helm always sets `fsGroup: 1000` for the scoped Pods. Compute sets it for Pods with private home volumes. |
| OpenShift with stock `restricted-v2`       | Set `controlPlane.podIdentity: admission`. | Helm and Compute omit `runAsUser`, `runAsGroup`, and `fsGroup`. SCC assigns the UID, filesystem group, and SELinux label. It need not assign the primary GID.            |

Do not select `admission` on a PSA-only cluster. OCE does not detect the policy,
read SCCs, or retry with a different identity.

Both modes keep `runAsNonRoot: true`, disabled privilege escalation, dropped
Linux capabilities, existing read-only root filesystems, and network isolation.
Qualify both targets with `RuntimeDefault` seccomp. In admission mode leave
SELinux options and supplemental groups unset, and do not assume the primary
GID matches `fsGroup`.

Helm applies this behavior to the API and worker Deployments and the
initialization Job that runs migration and Installation bootstrap. Kubernetes
Compute applies it to the Gateway, Harness, and init containers it renders
for the scoped Agent deployments. Preserve Kubernetes admission and startup
failures in operator diagnostics.

In admission mode, the profile renderer and chart reject the Pod-log collector
because it requires `hostPath`. The renderer and Compute reject an explicit
`runtime.codexSeccompProfile`; the `codex` renderer omits the Localhost profile
it normally requires. Compute also rejects `stockTenantAdmission` because that
tenant's admission guard checks for UID 1000. Omit the identity setting to retain
existing profile behavior. For the plain Kubernetes Codex test with
`RuntimeDefault`, supply the Installation YAML directly without
`runtime.codexSeccompProfile`.

### Use the effective identity for private state

Keep the image's nonroot default. In Kubernetes, use the existing mounted home
and temporary directories so the runtime does not need write access to image
paths owned by `node`. The existing nonroot init container creates private state
directories with mode `0700` as its effective UID. Keep private files at mode
`0600` where required. Set `HOME` to the mounted home, including for the Dedicated
Gateway in admission mode, so a UID without a passwd entry uses a writable path.
The chart's writable paths and projected files must also work with the effective
identity. The volume provider must honor `fsGroup` where OCE uses group access
to volume roots.

A replacement Pod with the same effective UID must reopen the state and
reconnect without changing the owner. In admission mode, the init container
checks the owner and type of each private state path it prepares before setting
its mode. If the path is not a directory owned by the effective UID, or the
volume is not writable, the init container stops startup and reports the path. It does not move or recreate
foreign-owned state. The existing fixed-UID path retains its handling of
kubelet-created workspace subpaths.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

Add the optional `podIdentity: admission` setting to the
[Kubernetes Compute Driver configuration](../../docs/reference/drivers/kubernetes-compute/configuration.md).
It changes how that implementation renders Pods and validates incompatible
options. The shared Compute Driver interface and other Drivers do not change.
The installation profile input and Helm values expose the setting as
`controlPlane.podIdentity`.

## Simplifications

Use the existing profile renderer, Pod builders, and volume initialization.
Provide one identity setting instead of an arbitrary security context overlay.
Use the cluster's existing admission policies without adding an OCE-specific
SCC, webhook, privileged initializer, or cluster permissions.

## Acceptance Criteria

Use a disposable cluster and a fresh PostgreSQL database for each target. Use
the documented Helm workflow and ordinary install permissions.

- **AC-1 — OpenShift admission and bootstrap:** Set
  `controlPlane.podIdentity: admission` in the profile input.
  Verify OCE's control-plane and Agent templates omit fixed UID, GID, filesystem
  group, and SELinux settings. Verify the initialization Job completes, API and
  worker become Ready, and the scoped Pods use `openshift.io/scc: restricted-v2` and a
  namespace-assigned UID other than 1000. Verify the workload ServiceAccounts
  have no extra SCC grants.
- **AC-2 — Agent lifecycle on both targets:** Deploy Embedded OpenClaw and
  Kubernetes-hosted Dedicated Codex through the normal API and worker path on
  each cluster. Verify the Gateway, Harness, and init containers use the
  identity selected for that cluster. Use approved images and model credentials
  with per-Agent development mode for direct credentials. Complete a model
  turn for each topology, replace the Pods, and complete a turn that uses the
  retained session. Verify workspace retention and that another unprivileged
  UID cannot read private directories or credentials. A Codex startup probe
  alone does not prove that its sandbox can start a turn under `RuntimeDefault`.
- **AC-3 — Failure remains closed:** Verify that the profile renderer and chart
  reject the Pod-log collector, the renderer and Driver reject an explicit
  Codex Localhost profile, and the Driver rejects `stockTenantAdmission` in
  admission mode. Verify a foreign-owned retained directory prevents startup,
  remains intact, and appears in the error. Do not widen permissions, use a
  root initializer, or change the admission policy to pass the checks.
- **AC-4 — Kubernetes admission and bootstrap:** Use plain Kubernetes without
  SCCs or an identity mutator. Enforce PSA `restricted` in the control-plane and
  Agent namespaces, without exemptions for OCE. In each namespace, use a
  server-side dry run to verify that a Linux Pod meeting Restricted requirements
  is admitted. Repeat the dry run with only `allowPrivilegeEscalation` changed
  to `true`. Verify that PSA rejects the Pod and that the denial names both
  `restricted` and `allowPrivilegeEscalation`. Leave the Pod identity settings
  unset. Verify migration and bootstrap complete, API and worker become Ready,
  and the scoped Pods retain their existing explicit numeric identities.

## Delivery and verification

The candidate at `87ec3bd3d1` on `feat/restricted-pod-admission` connects the
renderer, Helm, and Compute. The
[implementation plan](../plans/20261211-openshift-restricted-v2.md) records the
qualification setup and results. The implementation is not on this RFC branch
or on `main`.

- **OpenShift:** The initialization Job completed migration and bootstrap,
  and the API and worker became Ready under stock `restricted-v2` without
  extra SCC grants. Embedded OpenClaw completed model turns and recovered its
  session and private workspace after Pod replacement. Normal redeployment
  rejected a foreign-owned state directory without modifying it.
- **Dedicated Codex on OpenShift:** The Gateway and Harness became Ready
  before and after Pod replacement, and the Harness retained its private
  workspace. The startup model probe passed, but the Codex sandbox could not
  create a namespace for a model turn under the tested node's `RuntimeDefault`.
  Model turns and retained sessions remain unqualified.
- **Plain Kubernetes:** Chart and Compute checks retained the explicit numeric
  defaults. Live bootstrap and the Agent lifecycle with PSA enforcing
  `restricted` remain unqualified.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

A custom SCC that permits UID 1000 preserves the current storage owner but
requires extra grants. Omitting identity fields everywhere would require a
mutator on PSA-only clusters. A numeric image user would help the kubelet verify
nonroot execution but would not supply a filesystem group. Keep the explicit
identity defaults where admission only validates, and delegate identity where
admission assigns it.
