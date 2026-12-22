---
status: Proposed
implementation_status: Implemented
author: EmilienM
---

# Proposal: Replace running managed-credential Agents without a manual Stop

- **ID:** RFC-20261221-managed-credential-exclusive-replacement
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **Implementation:** In the same change as this RFC. See the [replacement rules](../../docs/reference/agents.md#replace-managed-credential-version) and the [Worker flow](../../docs/flows/controller-worker.md).
- **Implementation plan:** None. The change is small and keeps its delivery record below.
- **Related:** [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997), [Credential Design 1.0 amendment](20261124-credential-design-1-0/worker-credential-configuration.md#amendment-hold-startup-until-revision-activation)

<a id="problem-and-decision"></a>

## Summary

OpenClaw Control Plane (OCC) accepts a deployment that replaces a running version with managed credential delivery, when the Compute Driver stops the running version before it prepares the new one. The operator sends one deploy and no Stop. The Worker stops the running version, which removes its credential delivery, and then prepares the new version. The Agent does not serve during that interval.

## Motivation

An operator redeploys a running Dedicated Agent whose model Source uses managed credential delivery, for example after an image upgrade. Before this change, OCC returned `409 RESOURCE_CONFLICT`. The operator had to complete Stop, wait for **No current version**, and then deploy.

`occ installation upgrade apply` with `--runtime-image` redeploys running Agents with `occ agent deploy`. OCC refused that deploy for each such Agent. Operators therefore stopped all of them before the upgrade, and the Agents stayed stopped for the whole upgrade window. See [#8997](https://github.com/openclaw/openclaw-enterprise/issues/8997).

The [earlier decision](20261124-credential-design-1-0/worker-credential-configuration.md#amendment-hold-startup-until-revision-activation) made this replacement unsupported until later routing and drain work. Exclusive replacement needs neither, because only one version runs at a time. The Worker already uses it for Kubernetes Dedicated Agents.

<a id="scope"></a>

## Goals

- A running Dedicated Agent on Kubernetes can deploy a new version that uses managed credential delivery, with no manual Stop.
- The new version gets credential delivery only after OCC removes the delivery of the old version.
- OCC keeps the refusal where it cannot give that order.

## Non-goals

[#8997](https://github.com/openclaw/openclaw-enterprise/issues/8997) tracks this adjacent work:

- Replacement of an Agent whose draft has GitHub App repository access.
- Replacement of a running version that the Worker checks periodically: Strands Box versions, and versions with native repository credentials or Platform Drivers.
- Replacement with Compute that has no exclusive replacement.
- Replacement without an interruption.
- Batching or a canary in the upgrade helper.
- Schema migrations that need stopped Agents.
- A check of a retained Sandbox before the stop.
- A restart for new Sandbox images with no new revision.

<a id="design"></a>

## Proposal

This decision replaces the replacement refusal in the earlier amendment, only for the cases that the rules below accept. It also removes the need to complete Stop before a retry when a failed launch already selected a version.

1. OCC accepts a deployment when the running version or the new version uses managed credential delivery, and `requiresStoppedPredecessors(revision)` returns `true` for the new revision. Kubernetes returns `true` for Dedicated Agents.
2. The Worker stops the running version first. Kubernetes `stopRevision` removes that version's Credential Proxy deployment. Only then does the Worker prepare the new version and configure its delivery.
3. If the stop or the removal fails, the Worker does not prepare the new version. The work retries a limited number of times and then the deployment fails. A new deployment or a Stop tries the removal again.
4. OCC still returns `409` with the same messages in these cases:
   - A requested Stop is not finished.
   - The running version uses managed credential delivery and the draft has GitHub App repository access. Deployment prepares the GitHub Source before the Worker can stop the running version.
   - The running version uses managed credential delivery and the Worker checks it periodically. Today a newer revision ends those checks, even when the Worker refuses that revision before the stop. The running version would then serve without its credential checks. This refusal can go when the Worker keeps the checks for a version whose replacement did not start.
   - The Compute Driver has no exclusive replacement, or does not use it for the new revision.

### Architecture

Existing owners keep their work. Deployment admission decides whether to accept the request. The Compute Driver decides exclusive replacement for each revision and removes credential delivery during stop. The Worker orders the stop and the preparation. The Credential Proxy Driver owns the delivery copies. No component is new.

The order is the security boundary. The Worker prepares a successor only after each predecessor stop returns. When a predecessor has a recorded delivery target, the Kubernetes stop returns only after the Proxy removal succeeds. A Driver that returns `true` must keep this behavior.

The deploy permission, the Source permissions and the Worker authorization checks do not change.

A deploy can now interrupt a running managed-credential Agent without a separate Stop. This matches other exclusive replacements. Running turns [do not resume](../../docs/reference/agents/interrupted-turns.md).

### Request lifecycle

This sequence is implemented.

```mermaid
sequenceDiagram
  participant Operator
  participant OCC as OCC API
  participant Worker
  participant Compute as Compute Driver
  participant Proxy as Credential Proxy
  Operator->>OCC: Deploy the running Agent
  OCC-->>Operator: 202, new version queued
  Worker->>Compute: Stop the running version
  Compute->>Proxy: Remove its deployment
  alt Stop or removal fails
    Proxy-->>Compute: Failure
    Compute-->>Worker: Failure
    Note over Worker: Do not prepare the new version. Retry.
  else Stop succeeds
    Proxy-->>Compute: Removed
    Compute-->>Worker: Stopped
    Worker->>Compute: Prepare the new version
    Compute->>Proxy: Configure its delivery
    Worker->>Compute: Activate the new version
  end
```

The Agent does not serve between the stop and the activation. If the new version fails, OCC does not roll back. The Agent stays stopped until a retry or a newer version succeeds. The operator corrects the cause and deploys again.

After such a failure, the stopped version stays selected and has no credential delivery. A Source withdrawal for that version can stay pending, because its delivery record is gone. No credential stays in use. A Stop or a successful deployment completes the withdrawal.

A deployer with `deploy` and without Agent `operate` can now interrupt a running Agent with managed credentials. `deploy` already had this effect for other Dedicated Agents.

## Interface changes

### APIs

| Change  | Operation                                              | Behavior and contract change                                                                                                                    |
| ------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Changed | `POST /namespaces/:namespaceId/agents/:agentId/deploy` | No route or schema change. `409 RESOURCE_CONFLICT` applies to [fewer cases](../../docs/reference/agents.md#replace-managed-credential-version). |

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

- [`ComputeDriver.requiresStoppedPredecessors`](../../docs/reference/drivers/compute.md#method-requires-stopped-predecessors) gains a required behavior and no new member. When it returns `true`, `stopRevision` must remove the stopped revision's recorded managed credential delivery before it returns.

## Simplifications

No simpler change meets the goals. The proposal narrows one refusal and reuses the Worker's existing stop order. It removes the manual Stop, wait and deploy steps for these Agents during an upgrade, when the selected controller includes this change.

## Acceptance Criteria

All criteria use Kubernetes Compute, a Dedicated Agent and a Credential Proxy, unless a criterion says otherwise.

- **AC-1, one deploy:** Given a running Agent with managed credential delivery, when the operator deploys, then OCC returns `202`.
- **AC-2, order:** Given that deployment, the Proxy deployment of the old version is removed before the Worker prepares the new version.
- **AC-3, failure:** Given a Proxy removal that fails, the Worker does not prepare the new version and the work retries.
- **AC-4, refusals:** OCC returns `409` for an unfinished Stop, for GitHub App access over a running managed-credential version, for a running managed-credential version that the Worker checks periodically, and for a new revision without exclusive replacement.
- **AC-5, service:** Given the new active version, a model turn succeeds.

## Delivery and verification

The admission change, its documentation and its tests ship together.

A [PostgreSQL Worker integration test](../../tests/integration/postgres-worker-agent-revision-credential-sources.test.ts) verifies the admission in AC-1, AC-2, AC-3 and the exclusive replacement refusal of AC-4. It uses the real Kubernetes Compute Driver and OpenShell registration over a controlled Kubernetes transport, with a controlled Proxy removal. The other AC-4 refusals have tests for [GitHub App access](../../tests/integration/postgres-staged-github-source-admission.test.ts), and for [an unfinished Stop and a running Strands Box version](../../tests/integration/postgres-staged-strands-credential-binding.test.ts). A local k3d cluster with the OpenShell Sandbox Driver and a real model turn verifies the HTTP workflow and AC-5.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

- **Keep the refusal.** A deploy never interrupts these Agents. Operators must stop each Agent by hand, and a fleet upgrade stops all of them for the whole window.
- **Stop inside the upgrade helper.** This keeps admission strict, but repeats the Worker's stop order in a script and does not help a manual redeploy.
- **Prepare the new version while the old one serves.** This shortens the interruption, but needs the routing and drain work that the earlier decision names.
- **Add a separate Driver member for credential removal on stop.** Only Kubernetes Compute supports managed credential delivery, so the member would have one implementation and one value. Stop already releases the resources of a revision, and credential delivery is one of them. A new Compute Driver with managed delivery needs its own test of this behavior.

## References

- [Compute exclusive replacement](../../docs/reference/drivers/compute.md#production-revision-stages)
- [Planned replacement](../../docs/reference/agents/planned-replacement.md)
- [Credential Source implementation status](../../docs/reference/credential-sources.md#implementation-status)
