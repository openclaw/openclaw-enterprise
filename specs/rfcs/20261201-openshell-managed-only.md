---
status: Proposed
implementation_status: Partially implemented
author: sjenning
---

# Proposal: Use only OpenShell-managed Workspaces in the bundled Sandbox Driver

- **ID:** RFC-20261201-openshell-managed-only
- **Created:** 2026-12-01
- **Implementation plan:** [TASK-0056](../plans/0056-remove-openshell-legacy-integration.md)
- **Related:** [Managed Workspaces proposal (#6649)](https://github.com/openclaw/openclaw-enterprise/pull/6649) and [implementation (#6641)](https://github.com/openclaw/openclaw-enterprise/pull/6641)

## Summary

When an operator selects the bundled OpenShell Sandbox Driver with Kubernetes
Compute, use the existing managed service path. Remove the legacy path and
remove `integrationMode` from the Installation schema. An Installation that
supplies either old value fails validation rather than changing which system
owns the Harness workspace.

## Motivation

Today, omitting `integrationMode` selects the operator integration. It uses
Compute-owned workspace storage and creates a Sandbox per Agent revision.
Setting `integrationMode: service` selects OpenShell-owned storage and keeps
one Sandbox per Agent across revisions. The [managed Workspaces proposal](https://github.com/openclaw/openclaw-enterprise/pull/6649)
describes this as opt-in. The two paths use the same Driver IDs but cannot use
one another's saved storage admissions. Removing the legacy path leaves one
storage owner and removes the need for operators, launchers, and tests to choose
between the two.

## Goals

- Select the managed runtime without an option. Reject removed fields at startup.
- Keep the existing authorization, network, and credential boundaries through
  Agent deployment, replacement, and deletion.
- Move supported OpenShell installation entry points to the managed path and
  qualify dedicated Codex and dedicated OpenClaw before retiring the legacy path.

## Non-goals

No automatic conversion of existing workspaces or saved Agent revisions. No
change to other Sandbox Drivers, OpenShell's separate server-side `workspaceMode`,
or support for embedded OpenClaw or separate-cluster execution in this integration.

## Proposal

The OpenClaw Control Plane (OCC) validates the Installation before it composes
Drivers. A valid bundled selection uses the configured OpenShell Backend and
the existing managed runtime. The [current managed runtime limits](../../docs/reference/drivers/kubernetes-openshell-compute.md)
apply: dedicated Harness, one cluster, one worker, an OpenShell gateway that
supports the required lifecycle operations, and OpenShell-managed persistent
storage. Launchers and quickstarts must supply the matching server settings and
scoped network rules.

### Kubernetes permission boundary

The Kubernetes-only launcher and Kubernetes quickstart must not grant OCC
workload access in OpenShell-managed Harness namespaces. The local Compose
launcher can keep mounting the administrator kubeconfig for the disposable k3d
cluster it creates. This development exception does not apply to other
installation paths. In every profile, OCC manages the Harness through the
OpenShell API, not directly through Kubernetes.

The OpenShell Gateway has a separate Kubernetes identity. With the
[stock OpenShell 0.1.9 chart](https://github.com/ai-openshell/openshell/blob/ce58cf8e9b953281352d98a637e41616295b1318/deploy/helm/openshell/templates/clusterrole.yaml),
managed mode lets that identity create and delete Namespaces and Secrets, and
create and get ServiceAccounts, across the cluster. If managed SSH ingress is
enabled, it can also patch and update NetworkPolicies across the cluster. In
operator mode, a Workspace Role grants the Secret permissions in that namespace
instead. Keeping OCC out of the Harness namespace does not limit the Gateway's
cluster-wide authority.

This RFC uses OpenShell's supported managed mode. It does not change the
Gateway's Kubernetes grants or define supported OpenShell deployment topologies.

### OpenShell network decision audit

Retire the OpenShell supervisor's network decision exporter. A managed Sandbox
keeps the same ID across Agent revisions, so a delayed decision cannot be
attributed to one revision using that ID. Helm must reject a non-empty
`controlPlaneAudit.openShellExporterSecret` before deploying workloads. Gateway
runtime audit and OpenShell network policy enforcement remain unchanged.

### Agent lifecycle and cutover eligibility

Kubernetes Compute still owns the Agent Gateway and its route in the OpenClaw
Enterprise (OCE) tenant namespace. OpenShell owns Harness placement and storage.
The worker keeps the existing authorization, resource identity, and storage-owner
checks before acting on a saved revision. It must refuse an operator-owned revision instead of
adopting its workload or cleaning up its storage as if OpenShell owned it. On
managed replacement the worker stops the predecessor, checks and reads back the
update, then starts and verifies the workload before activation. Stop and
revision retirement preserve the Sandbox and workspace; final Agent deletion
removes both. Keep [the current managed lifecycle](../../docs/flows/openshell-managed-workload.md)
and its policy and credential checks.

For cutover, use a fresh Installation or an existing Installation with no
saved OpenShell revisions that use operator-owned storage.
This includes stopped Agents and historical revisions: final Agent deletion
retires every saved revision before removing the runtime. If an incompatible
revision remains at cutover, the worker refuses to retire it, so final deletion
cannot complete. Only a release and settings that still support operator-owned
storage can retire those revisions and delete their Agents. An Installation that
needs to retain those Agents in place is not eligible for cutover.

The dashed arrows show proposed startup decisions. The solid arrows show the
existing responsibilities of the managed runtime, not new qualification proof.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Input["<b>Installation</b><br/>Bundled OpenShell"] --> Check{"<b>OCC startup</b><br/>Validate configuration"}
  Check -.->|removed setting present| Reject["<b>Reject startup</b><br/>No resource changes"]
  Check -.->|valid managed settings| Worker["<b>OCC worker</b><br/>Check saved revision"]
  Worker -->|prepare| Gateway["<b>Kubernetes Compute</b><br/>Tenant Agent Gateway"]
  Worker -->|reconcile| Sandbox["<b>OpenShell</b><br/>Stable Agent Sandbox<br/>Persistent workspace"]
  classDef input fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef blocked fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class Input input
  class Check gate
  class Reject blocked
  class Worker,Gateway,Sandbox operation
```

## Interface changes

### APIs

No route, permission, or response envelope changes. The existing Installation
Driver inspection response reports the accepted schema and settings. They no
longer include the removed fields.

### IAM

No changes.

### Database entities

No changes. Keep saved storage ownership and reject incompatible admissions.

### Driver contracts

- Remove `drivers.sandbox.configuration.integrationMode` from the [bundled OpenShell configuration](../../apps/controller/src/drivers/sandbox/openshell/driver.ts).
  Both `legacy` and `service` values fail as unknown fields. Do not alias or
  ignore the field.
- Remove `sandboxNamePrefix` from the bundled Sandbox Driver configuration.
  Reject it even when set to `oc`. The managed runtime keeps its fixed `oc-`
  prefix and derives the stable Sandbox name from the Agent ID.
- Reject operator-only settings: `gateway.operatorNamespaceLabels`,
  `gateway.operatorWorkspaceResources`, `gateway.networkPolicyResources`,
  `gateway.readiness`, `gateway.namespaceGatewayResources`,
  `kubernetes.sandboxDataMount.claimName`, and `kubernetes.agentResourceOverrides`.
  Keep Installation-level `kubernetes.agentResources`, the logical mount at
  `/sandbox/oce/workspace`, and the writable `/sandbox` requirement.
- No changes to the shared Sandbox or Compute interfaces or the configured
  Driver IDs. Other Driver implementations retain their current contracts.

## Simplifications

Do not retain a `service`-only enum or a second selector. Either would ask
operators to make a choice that no longer exists. Remove OCE's operator-specific
OpenShell workspace setup, mounts, and lifecycle cleanup. Keep compute-owned
storage for runtimes other than the bundled OpenShell integration. Do not add
new infrastructure to replace the removed paths.

## Acceptance Criteria

- **AC-1 — Configuration:** The real Installation loader composes the managed
  runtime from the configuration generated by both the local launcher and the
  Kubernetes quickstart. Both old selector values and `sandboxNamePrefix` are
  rejected before resource I/O. Authorized Installation inspection omits the
  removed fields and still redacts protected values. The worker refuses an
  operator-owned revision before adoption, start, or destructive cleanup. Final
  Agent deletion does not complete if even a historical revision has that owner.
- **AC-2 — Installation:** The OpenShell launcher cases and a separate install
  from the rendered Kubernetes quickstart reach Namespace readiness with managed
  storage and enforce the scoped network rules on disposable Kubernetes. Verify
  that the OpenShell Gateway runs in managed mode, and check allowed and denied
  connectivity in every profile. For the Kubernetes-only launcher and quickstart,
  verify that the installed OCC worker identity has no Kubernetes workload access
  in OpenShell-managed Harness namespaces. For Compose, verify that its mounted
  administrator kubeconfig targets only the disposable cluster that the launcher
  created. Check installed behavior, not just rendered manifests.
- **AC-3 — Agent lifecycle:** An authorized operator deploys both dedicated
  Harnesses through the API and worker with approved images and model credentials.
  Each completes a real turn, preserves Sandbox and PVC identity and a workspace
  file across replacement, and completes another turn. For dedicated OpenClaw,
  both turns use the same session through the Envoy node route. A fresh session
  does not qualify. An unauthorized peer remains denied. A refused update leaves
  the Sandbox stopped without activating the candidate. Final Agent deletion
  removes the Sandbox and workspace.

## Delivery and verification

[PR #7824](https://github.com/openclaw/openclaw-enterprise/pull/7824) implements
the managed-only cutover. For staged revisions with repository credentials,
the baseline digest still excludes generated HTTP and proxy-credential rules
by name. Exact validation of those rules and proof of worker handling through
the Agent workflow are deferred. The implementation PR has not merged; this
status does not record RFC acceptance or release qualification.

[TASK-0056](../plans/0056-remove-openshell-legacy-integration.md) owns the file
changes and proof. This proposal does not establish any of the three criteria.
Earlier managed [Codex evidence](https://github.com/openclaw/openclaw-enterprise/pull/6641#verification)
does not qualify dedicated OpenClaw or prove selector-free installation. In the
[earlier dedicated OpenClaw run](https://github.com/openclaw/openclaw-enterprise/pull/6649#issuecomment-7078440213),
replacement preserved storage and node identity, but the next turn in the same
session timed out. Complete AC-1 through AC-3 before removing the old default
from supported installations. If an OCE installation path cannot meet the
requirements, return its support scope to reviewers rather than weakening
isolation or leaving it with an invalid configuration.

## Rationale and alternatives

Keeping both paths would preserve operator-owned storage and its overrides, but
would keep two lifecycle implementations and two sets of installation inputs.
Changing the default while keeping a legacy opt-in would still require that
maintenance and would not retire the old storage model. Reusing the managed
runtime without a selector gives each supported Installation one way to run
OpenShell and refuses incompatible inputs explicitly.
