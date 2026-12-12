---
status: Proposed
implementation_status: Implemented
author: freeqaz
---

# Proposal: Helm GitOps lifecycle and declarative Envoy image pinning

- **ID:** RFC-20261207-helm-gitops-lifecycle
- **Created:** 2026-12-07
- **Last updated:** 2026-12-08
- **RFC PR:** [#8444](https://github.com/openclaw/openclaw-enterprise/pull/8444)
- **Related:** [#7249](https://github.com/openclaw/openclaw-enterprise/issues/7249), [#8438](https://github.com/openclaw/openclaw-enterprise/pull/8438), [#8443](https://github.com/openclaw/openclaw-enterprise/pull/8443)

<a id="problem-and-decision"></a>

## Summary

**Bootstrap once, then verify the same Installation before each rollout.** For a fresh OpenClaw Enterprise evaluation, one Argo CD Application manages the control plane at a fixed release. After the first sync, the operator records the Installation ID and switches the chart to verification.

## Motivation

An operator changes a metrics port and syncs again. [Argo CD renders the Helm chart](https://argo-cd.readthedocs.io/en/stable/user-guide/helm/) with install semantics, so the default hook can [ask the populated database to be empty again](https://github.com/openclaw/openclaw-enterprise/issues/7249). The chart needs to distinguish initial setup from a configuration change without weakening the first install’s safety checks.

<a id="scope"></a>

## Choose the release owner before installing

The platform team [prepares the cluster](../../docs/guides/deploy/argocd.md), including PostgreSQL, routing, storage, external Secrets, Agent Sandbox and OpenShell. The Helm chart has no Terraform dependency.

Choose Argo CD for manual configuration changes at a fixed release. Argo CD creates no Helm release history. For coordinated image or schema upgrades, choose the [OpenClaw Control Plane (OCC) CLI and Helm](../../docs/guides/deploy/production-upgrade.md) from the start. This proposal excludes automatic sync and adoption of existing releases.

<a id="design"></a>

## What happens on a full sync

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
    nodeSpacing: 24
    rankSpacing: 28
    padding: 12
---
flowchart TB
  Fresh["<b>First sync</b><br/>Migrate empty database<br/>Create administrator"]
  Bind["<b>Operator</b><br/>Record Installation ID<br/>Switch to verify"]
  Later["<b>Repeat syncs</b><br/>Keep the recorded ID"]
  Check["<b>Verification Job</b><br/>Check schema, ID<br/>and administrator"]
  Roll["<b>Argo CD</b><br/>Apply API and worker<br/>configuration"]
  Stop["<b>Stop rollout</b><br/>Preserve Job evidence"]
  Fresh -->|API and routing ready| Bind
  Bind -->|Second sync| Check
  Later --> Check
  Check -->|Pass| Roll
  Check -->|Fail| Stop
  classDef operator fill:#F1EEF5,stroke:#A091AD,color:#3A3243
  classDef operation fill:#E6F4F1,stroke:#4E8C7D,color:#1F3A34
  classDef caution fill:#F7F1E5,stroke:#B3A078,color:#514532
  class Bind,Later operator
  class Fresh,Check,Roll operation
  class Stop caution
  linkStyle default stroke:#8B949E,stroke-width:1px
```

_Implemented flow for manual full syncs, including unchanged commits._

### What the operator pins

The protected [Application](../../deploy/examples/argocd/occ/application.yaml) pins chart and site commits. Its `helm.valuesObject` overrides private site values for the controller image, bootstrap Secret name and Installation ID. Keep all image digests fixed.

| Site phase  | Installation ID                        | Worker replicas    |
| ----------- | -------------------------------------- | ------------------ |
| `bootstrap` | Empty string                           | Zero               |
| `verify`    | From authenticated `GET /installation` | One in the example |

Before starting the worker, the operator stages a new immutable startup Secret with the trusted Envoy addresses. Read back its contents and verify the Installation binding before updating the Secret reference and `controlPlane.installationChecksum` together. Changing the checksum alone can roll out stale settings.

The operator records the ID and advances the site commit in one Application update. Reverting the site alone to `bootstrap` then fails rendering because the Application still supplies the ID. Restrict Application edits and sync overrides to trusted administrators.

### Where rollout can stop

Use manual full syncs with hooks enabled. Selective sync can skip verification. Full sync applies the initialization NetworkPolicy and ServiceAccount before the [Job](../../deploy/helm/openclaw-enterprise/templates/jobs.yaml). Both phases check startup inputs first.

- **Bootstrap** retains the original Job across syncs and protects it from pruning. Only this Job mounts bootstrap credentials. It migrates with `--expect-empty` and creates the administrator with `--require-fresh`.
- **Verify** replaces a separate `Sync` hook each time. The migrator checks schema and identity with `--require-current-for-installation`. The application role checks the Installation and administrator with `--verify-existing`. Neither runs migrations.

Failure blocks later waves. Earlier resources may change and existing Pods may keep serving. Check the operation and Job UID even when workloads appear healthy.

### Boundaries and recovery

Protect both repositories and the [AppProject](../../deploy/examples/argocd/occ/project.yaml), which permits cluster RBAC changes. Check ownership independently of `FailOnSharedResource=true` and server-side apply. Keep channel egress disabled. The project excludes its extra routes and worker-managed Secrets.

Keep credentials outside Git, Argo parameters and Terraform state. Retire bootstrap credentials only after verifying owner access, recovery and remaining consumers. Reserve the Secret name permanently.

After interruption, freeze syncs and preserve operation, Job and Pod evidence. Migrations, authentication and Installation creation can commit separately. Even without a Job, reconcile database state and access. Never repeat bootstrap to repair verification.

Pending migrations block rollout. A coordinated upgrade must stop every writer, including the API. Reverting Git cannot undo committed SQL.

## Interface changes

### APIs

No changes.

### IAM

No changes to OCC IAM.

### Database entities

No changes.

### Driver contracts

No changes.

### Helm chart values

Omit `installation.argoCD` for ordinary Helm behavior. The [chart](../../deploy/helm/openclaw-enterprise/templates/_helpers.tpl) requires exactly `phase` and `installationId` when present. Verification requires `ins_` plus a lowercase UUIDv4 and an explicit Service name for enabled repository brokers. Direct mode rejects Helm upgrades, attempt IDs, preprovisioned Namespaces and separate migrations.

`gatewayRouting.envoyImage` pins the shared Gateway proxy by digest alongside optional node placement. Empty or omitted values preserve the default. Channel egress retains its own image.

## Simplifications

Separate Jobs preserve bootstrap evidence and repeat verification in one chart. Pinning Envoy removes a manual patch.

## Acceptance Criteria

| Criterion                     | How to verify it                                                                                                                                                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **AC-1 · Helm compatibility** | With identical inputs, compare each default Helm render byte for byte with the previous chart in the same mode (install or upgrade). [Exercise both phases](../../tests/integration/installation-change-preflight-cases.ts) and reject invalid settings, including a site-only rollback. |
| **AC-2 · Repeat sync**        | On fresh Kubernetes with PostgreSQL and Argo CD 3.6.4, activate the worker, retire bootstrap credentials and sync unchanged commits. Confirm owner access, the original bootstrap Job UID and a new successful verification Job.                                                         |
| **AC-3 · Wrong Installation** | Change both metrics ports with a different valid ID. Verify that the identity check fails and both Deployments still serve on the old ports. Correct only the ID. Confirm both new ports, the same Installation, saved Agent data, workspace contents and a fresh Agent reply.           |
| **AC-4 · Project scope**      | Use server-side apply in the release, Envoy and Installation secrets namespaces. Verify that Argo excludes Secret manifests and preserves external credentials.                                                                                                                          |
| **AC-5 · Envoy pin**          | Render with and without node placement. Reject malformed or mutable images. Verify the live proxy digest and trusted peers without a manual patch.                                                                                                                                       |
| **AC-6 · Recovery**           | Reconnect to the original operation after a lost response. Confirm that pending migrations block rollout and preserve evidence of partial bootstrap.                                                                                                                                     |

## Delivery and verification

[#8443](https://github.com/openclaw/openclaw-enterprise/pull/8443) added the [example](../../docs/guides/deploy/argocd-control-plane.md) and [recovery guide](../../docs/guides/deploy/argocd-sync.md). The decision awaits human review.

On EKS, bootstrap, repeat sync, wrong-ID refusal and repair exercised parts of AC-2 and AC-3. An Agent retained its workspace and used a synthetic provider before and after the change. Live model access remains unverified.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

Dropping freshness checks risks initializing existing data. Always rendering an upgrade skips first-install checks. An explicit phase change preserves both freshness and identity checks.
