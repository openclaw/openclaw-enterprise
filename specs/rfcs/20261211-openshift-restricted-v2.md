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
request UID and primary GID 1000. Helm also requests filesystem group 1000;
Compute requests it for Pods with private home volumes. Stock `restricted-v2`
rejects a requested UID or filesystem group outside the ranges that the OpenShift
project allows. In contrast, PSA accepts these nonzero values but does not fill
them in when omitted. Removing the pins everywhere could leave the kubelet
unable to verify that the named image user `node` is nonroot and leave volume
roots inaccessible. The [runtime image](../../deploy/runtime/Dockerfile) creates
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
credentials are allowed.

<a id="design"></a>

## Proposal

### Select who assigns Pod identity

The Installation operator chooses whether OCE or an admission policy supplies
numeric identity fields. Set `podIdentity: admission` in the
[installation profile input](../../docs/guides/deploy/installation-profiles.md)
when a cluster policy assigns a numeric nonroot UID and a filesystem group.
The renderer sets the same choice in Helm and in the Kubernetes Compute Driver
configuration. Operators who supply the files directly set both values. Agent
authors cannot select a mode.

| Target                                     | Profile setting               | Who supplies the Pod identity                                                                                                                                                                            |
| ------------------------------------------ | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kubernetes with PSA enforcing `restricted` | Omit `podIdentity`.           | Helm and Compute set `runAsUser: 1000` and `runAsGroup: 1000`. Helm also sets `fsGroup: 1000`, as does Compute where it prepares private home volumes. PSA validates but does not mutate these settings. |
| OpenShift with stock `restricted-v2`       | Set `podIdentity: admission`. | Helm and Compute omit `runAsUser`, `runAsGroup`, and `fsGroup`. SCC assigns the UID, filesystem group, and SELinux label. It does not have to assign the primary GID.                                    |

The contract depends on what admission supplies, not the Kubernetes distribution.
Another policy can supply the same identity fields. This RFC targets stock
`restricted-v2` and PSA enforcing `restricted`, not additional admission products. Do not
select `admission` on a PSA-only cluster. OCE does not detect the policy, read
SCCs, or retry under a different identity if admission or startup fails.

Both modes keep `runAsNonRoot: true`, disabled privilege escalation, dropped
Linux capabilities, existing read-only root filesystems, and network isolation.
Qualify both targets with `RuntimeDefault` seccomp. In admission mode leave
SELinux options and supplemental groups unset, and do not assume the primary
GID matches `fsGroup`.

Helm applies this behavior to its API and worker Deployment and to the Jobs
needed for migration and Installation bootstrap. Kubernetes Compute applies it
to the Gateway, Harness, and init containers it renders for the supported
Agent deployments. Preserve Kubernetes admission and startup failures in
operator diagnostics. Reject the Helm host-log collector and the Driver's
`runtime.codexSeccompProfile` setting when admission mode is selected, rather
than silently disabling requested functionality.

### Use the effective identity for private state

Keep the image's nonroot default. In Kubernetes, use the existing mounted home
and temporary directories so the runtime does not need write access to image
paths owned by `node`. The existing nonroot init
container prepares writable paths as its effective UID, including private Agent
state directories (`0700`) and private files (`0600` where required). Set `HOME`
to the mounted home so an identity without a passwd entry can write there.
Runtime ownership checks compare with the effective UID, not the image account.
The chart's writable paths and projected files must also work with the effective
identity. The volume provider must honor `fsGroup` where OCE relies on group
access to mount roots.

A replacement Pod with the same effective UID must reopen the state and
reconnect without changing the owner. If a volume is not writable or
retained state belongs to a different UID, stop startup and identify the
affected path. Do not escalate, widen permissions, or discard state to recover.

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
The installation profile input and Helm values expose the same setting for
chart-owned workloads.

## Simplifications

Use the existing profile renderer, Pod builders, and volume initialization.
Provide one identity setting instead of an arbitrary security context overlay.
Use the cluster's existing admission policies without adding an OCE-specific
SCC, webhook, privileged initializer, or cluster permissions.

## Acceptance Criteria

Use a disposable cluster and a fresh PostgreSQL database for each target. Use
the documented Helm workflow and ordinary install permissions.

- **AC-1 — OpenShift admission and bootstrap:** Set `podIdentity: admission`.
  Verify OCE's control-plane and Agent templates omit fixed UID, GID, filesystem
  group, and SELinux settings. Verify the required Jobs complete, API and worker
  become Ready, and all scoped Pods use `openshift.io/scc: restricted-v2` and a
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
- **AC-3 — Failure remains closed:** Verify the chart and Driver reject their
  incompatible options in admission mode. Verify a foreign-owned retained
  directory prevents startup, remains intact, and appears in the error.
  Do not widen permissions, use a root initializer, or change the admission
  policy to pass the checks.
- **AC-4 — Kubernetes admission and bootstrap:** Use plain Kubernetes without
  SCCs or an identity mutator. Enforce PSA `restricted` in the control-plane and
  Agent namespaces, without exemptions for OCE. Confirm enforcement by checking
  that server-side dry run rejects a Pod that uses `hostPath`. Omit `podIdentity`
  and verify the required Jobs complete, API and worker become Ready, and the
  control-plane and Agent Pods retain their existing explicit numeric identities.

## Delivery and verification

Connect profile rendering, Helm, and Kubernetes Compute in the implementation
plan. Record the cluster, admission policy, image digests, and results for both
targets. Update the deployment guides and Compute reference and flow with
the behavior that ships.

An intermediate implementation passed OpenShift control-plane and Embedded
OpenClaw lifecycle checks. Dedicated Codex Pods reached Ready and retained their
workspace after replacement. With `RuntimeDefault` in effect, the Codex sandbox
could not create a namespace for a model turn on the tested node. The plain
Kubernetes lifecycle is not yet qualified. This RFC does not ship the
implementation.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

A custom SCC that permits UID 1000 preserves the current storage owner but
requires extra grants. Omitting identity fields everywhere would require a
mutator on PSA-only clusters. A numeric image user would help the kubelet verify
nonroot execution but would not supply a filesystem group. Keep the explicit
identity defaults where admission only validates, and delegate identity where
admission assigns it.
