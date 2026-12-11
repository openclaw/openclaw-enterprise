---
status: Proposed
implementation_status: Not implemented
author: sjenning
---

# Proposal: run OCE workloads under OpenShift restricted-v2

- **ID:** RFC-20261211-openshift-restricted-v2
- **Created:** 2026-12-11
- **Last updated:** 2026-12-11
- **Related:** [Gateway and Harness storage split](0003-gateway-harness-storage-split.md), [RuntimeClass ownership](0041-runtimeclass-agnostic-deployment.md)

<a id="problem-and-decision"></a>

## Summary

Let OpenShift assign Pod identities for the OpenClaw Control Plane (OCC) and
standard Kubernetes Agent workloads. An operator can install OpenClaw Enterprise
(OCE), bootstrap an Installation, and run Agents under the stock `restricted-v2`
Security Context Constraint (SCC). OCE does not create a custom SCC, grant `use`
of an SCC, or require operators to add an SCC RoleBinding. Plain Kubernetes keeps
its existing Pod identity settings.

## Motivation

The [Helm Pod security helper](../../deploy/helm/openclaw-enterprise/templates/_helpers.tpl)
and [Kubernetes Compute Driver](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
request UID and primary GID 1000. Helm also requests filesystem group 1000;
Compute requests it for Pods with private home volumes. Stock `restricted-v2`
rejects a requested UID or filesystem group outside the ranges that the OpenShift
project allows. Removing only the UID pin does not fix filesystem group admission
or storage access. The [runtime image](../../deploy/runtime/Dockerfile) creates
`/home/node/.codex` and `generated_images` with UID 1000 and mode `0700`.

## Goals

- Bootstrap the OCC Helm chart and run Embedded OpenClaw and plain Kubernetes
  Dedicated Codex Agents under the stock SCC, without additional SCC grants.
- Keep Agent state private and usable after Pod replacement in the same
  OpenShift project. Preserve current Gateway and Harness storage separation.
- Preserve the plain Kubernetes install and Agent lifecycle without a new
  admission dependency.

## Non-goals

Do not change SCCs, namespace ranges, Kubernetes RoleBindings for ordinary
resource access, or Pod Security Admission policy. Do not support an in-place UID
change for existing claims or project moves in this proposal. Provider-owned
OpenShell and Strands Box workloads, the optional Helm Pod-log collector with
its `hostPath`, and custom Codex `Localhost` seccomp profiles are outside the
qualified scope. This proposal does not expand where direct model credentials
are allowed.

<a id="design"></a>

## Proposal

### Select who assigns Pod identity

The installation operator selects `podIdentity: admission` in the
[installation profile input](../../docs/guides/deploy/installation-profiles.md).
The renderer passes that choice to Helm and to the Kubernetes Compute Driver in
the Installation configuration. Operators who supply the files directly set
both values. Omission keeps the existing explicit identity settings. Admission
mode requires a cluster policy that assigns a numeric nonroot UID and a
filesystem group. OCE does not detect OpenShift, read SCCs, or retry under a
different identity mode when admission fails. The setting is not available to
Agent authors.

In admission mode, the chart and Driver omit `runAsUser`, `runAsGroup`, and
`fsGroup` in Pod and container security contexts. They leave SELinux options and
supplemental groups unset. Stock `restricted-v2` supplies the allowed UID,
SELinux label, and filesystem group. OCE does not request a primary GID or
assume that the primary GID matches `fsGroup`. Keep `runAsNonRoot: true`,
`RuntimeDefault` seccomp, disabled privilege escalation, and dropped Linux
capabilities. Keep existing read-only root filesystems and network isolation.

Helm applies this behavior to its API and worker Deployment and to the Jobs
needed for migration and Installation bootstrap. Kubernetes Compute applies it
to the Gateway, Harness, and init containers it renders for the supported
Agent deployments. Preserve Kubernetes admission and startup failures in
operator diagnostics. Reject the Helm host-log collector and the Driver's
`runtime.codexSeccompProfile` setting when admission mode is selected, rather
than silently disabling requested functionality.

### Use the admitted identity for private state

Keep the image's nonroot default for callers that do not use SCC. In Kubernetes,
use the existing mounted home and temporary directories so the runtime does not
need write access to image paths owned by `node`. The existing nonroot init
container prepares writable paths as the admitted UID, including private Agent
state directories (`0700`) and private files (`0600` where required). Runtime
ownership checks compare with the effective UID, not the image account. The
chart's writable paths and required projected files must also work with the
admitted identity. The volume provider must honor the admitted filesystem group
where OCE relies on group access to mount roots.

A replacement Pod under the same project allocation must be able to reopen the
state and reconnect without changing the owner. If a volume is not writable or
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
Provide one choice for identity assignment instead of an arbitrary security
context overlay. This removes the need for an OCE-specific SCC and SCC grants
without adding a webhook, a privileged initializer, or new cluster permissions.

## Acceptance Criteria

- **AC-1 — Stock admission:** On a disposable OpenShift cluster, use the
  documented Helm workflow and PostgreSQL prerequisites to bootstrap a new
  Installation. Use normal install permissions and service accounts with no
  extra SCC grants. Verify the required Jobs complete, the API and worker are
  ready, and their Pods show `openshift.io/scc: restricted-v2` with an admitted
  UID other than 1000. Verify OCE requests no fixed UID, GID, filesystem group,
  or SELinux label for those Pods.
- **AC-2 — Agent state survives replacement:** On that cluster, use the
  corresponding Installation profiles to deploy Embedded OpenClaw and plain
  Kubernetes Dedicated Codex through the normal API and worker path. Use
  approved images and model credentials, with per-Agent development mode for
  direct credentials. Verify the Pods use `restricted-v2`, Gateway, Harness,
  and init containers use the admitted identity, and a model turn succeeds
  for each topology. Replace the Pods and verify a subsequent turn can use
  retained session and workspace state. Verify private directories and
  credentials remain inaccessible to a different unprivileged UID.
- **AC-3 — Failure remains closed:** Verify the chart and Driver reject their
  incompatible options in admission mode. Verify a retained directory owned by
  another UID prevents startup, leaves existing state intact, and reports the
  affected path. Confirm no elevated SCC, root init container, or permission
  widening is used.
- **AC-4 — Plain Kubernetes:** With the setting omitted, install and run the
  existing real Kubernetes Agent workflow on a cluster without SCC, under
  Restricted Pod Security Admission. Verify bootstrap, a model turn, and Pod
  replacement still work with the explicit identity settings.

## Delivery and verification

After submission for review, write an implementation plan that connects the
profile renderer, Helm chart, and Kubernetes Compute Driver. Extend the real
Agent workflow checks and record the cluster, image digests, and results by
criterion. Update the OpenShift guide and the Kubernetes Compute reference and
flow with the behavior that ships. No implementation or live qualification has
run for this proposal.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

A custom SCC that permits UID 1000 preserves the present storage owner, but
requires the grants the operator wants to avoid. Omitting every identity field
on all clusters is simpler to render, but plain Kubernetes does not supply a
filesystem group and kubelet cannot verify a named image user for
`runAsNonRoot`. A numeric image default addresses the second issue, not the
first. An explicit installation choice supports both environments without
relying on cluster detection or weakening the existing protections.
