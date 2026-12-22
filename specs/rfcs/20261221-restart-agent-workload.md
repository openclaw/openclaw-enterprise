---
status: Proposed
implementation_status: Not implemented
author: EmilienM
---

# Proposal: Restart an Agent's workload with no new revision

- **ID:** RFC-20261221-restart-agent-workload
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **RFC PR:** This change.
- **Implementation plan:** None yet.
- **Related:** [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997), [reconciliation](../../docs/reference/controller/reconciliation.md), [planned replacement](../../docs/reference/agents/planned-replacement.md)

## Summary

An operator can restart the workload of a running Agent. OCE stops the workload of the selected revision and starts it again. The Agent gets no new revision, and `activeRevisionId` does not change. The `occ` command can restart many Agents in batches.

**This RFC needs a product decision before code.** Today, a stopped workload comes back only through a deployment, which makes a new revision. This proposal adds a second way.

## Motivation

After an OpenShell gateway upgrade, a running Sandbox keeps its supervisor and sandbox images until it stops. The same is true for other changes that a workload reads only at its start. An operator must restart each workload to move it.

OCE has `stopAgent` and `deployAgent`, and no operation between them. The help text of `occ agent stop` says: "There is no start command". In #8997, the operators stopped and deployed 6 Agents, one at a time, in 11 minutes. Each Agent got a new revision with the same content. That has three costs:

- **History.** The revision list gets an entry for each restart, with no change in it.
- **Work.** A deployment runs admission, renders the revision and activates credential delivery again. In a local k3d cluster, two redeploys with no change took 31 and 36 seconds. The Sandbox Pod ran again about 9 seconds after the stop.
- **Risk.** A deployment uses the current saved settings and the current Installation. A restart for one reason can deploy a change that someone saved for another reason, or fail on an Installation setting that changed.

## Goals

- One operation restarts the workload of an Agent's selected revision.
- The Agent has the same revisions and the same selected revision before and after.
- An operator can restart the Agents of a Namespace or of the Installation in batches, and a failure stops the batches.

## Non-goals

- A restart of a stopped Agent. A deployment starts it.
- A change to the workload. A restart applies nothing that a deployment must apply.
- A restart policy, a schedule, or an automatic restart after a gateway upgrade.
- A restart of one Agent in a shared Embedded Gateway.

## Proposal

1. **Operation.** `POST /namespaces/{namespaceId}/agents/{agentId}/restart` (`restartAgent`). The request can name `expectedActiveRevisionId`, as a Stop request can. OCE refuses with a conflict when the Agent is not running, when it has no selected revision, when a deployment or a Stop is in progress, or when the selected revision is not Dedicated.
2. **Authority.** The caller needs `agent:operate` on the exact Agent, the permission of Stop. The Worker authorizes the original actor again before it acts, as for Stop.
3. **Record.** OCE queues Controller work for the exact Agent with a new target, `restarted`, next to `stopped` and `deleted`. The Agent's desired runtime state stays `running`. A second request for the same Agent, while the first is open, returns the same work.
4. **Worker.** Under the Namespace and Agent locks, the Worker checks that the selected revision is still the expected one. It calls `stopRevision` and then `prepareRevision` for that revision, and waits until the workload is ready. It closes no credential session and changes no revision record.
5. **Failure.** A failure that can clear is retried. A permanent failure ends the work with its code. The Agent stays selected on the same revision with a workload that is not ready, as after a workload loss. The recovery is a new restart or a deployment.
6. **Evidence.** OCE writes an audit record for the request and for the result. The deployment runtime view of the selected revision shows the new Pod.
7. **Command.** `occ agent restart ID` restarts one Agent and waits. `occ agent restart --all [--namespace ID] --batch-size N` lists the running Dedicated Agents, restarts N at a time, waits for each batch, and stops at the first failure. The batches are in the command. OCE gets no fleet operation.

### Request lifecycle

```mermaid
sequenceDiagram
  participant O as Operator
  participant A as API
  participant W as Worker
  participant C as Compute Driver
  O->>A: POST .../agents/{id}/restart
  A->>A: authorize, check state, queue "restarted" work
  A-->>O: 202 with the Agent
  W->>W: claim work, lock Agent, authorize the actor again
  W->>C: stopRevision(selected)
  W->>C: prepareRevision(selected)
  C-->>W: ready
  W->>W: complete work, write audit record
```

All arrows are proposed. `stopRevision` and `prepareRevision` exist.

## Interface changes

### APIs

| Change | Operation | Behavior and contract change |
| --- | --- | --- |
| New | `POST /namespaces/{namespaceId}/agents/{agentId}/restart` | Queues a restart of the selected revision's workload. Returns the Agent. |

### IAM

No new action. `restartAgent` requires `agent:operate` on the exact Agent.

### Database entities

`occ.controller_work.agent_target` accepts the value `restarted`. The constraint `controller_work_agent_target_valid` changes in a migration.

### Driver contracts

No member changes. The proposal relies on one behavior that the implementation must verify for each bundled Compute Driver: `prepareRevision` for the selected revision, after `stopRevision` for the same revision, starts its workload again. A Driver that cannot do this refuses the restart in admission.

## Security

- A restart interrupts an Agent, as Stop does, so it uses the permission of Stop. It gives the caller no new data and no new access.
- The workload starts with the revision's stored inputs. A restart cannot deliver a credential or a setting that a deployment did not deliver.
- The Worker authorizes the actor again, so a revoked grant stops a queued restart.

## Simplifications

A restart in the `occ` command only, as Stop followed by a deployment, needs no new operation. It is what operators do now, and it has the three costs of the motivation.

A restart with no Worker step, where the API asks the Sandbox gateway directly, skips the locks and the audit path that Stop and deployment use.

## Acceptance Criteria

- **AC-1, same revision:** Given a running Dedicated Agent, when an operator restarts it, the workload has a new Pod, the Agent answers a turn, and its revisions and `activeRevisionId` are unchanged.
- **AC-2, new images:** Given an OpenShell gateway with new Sandbox images, the restarted Sandbox runs them.
- **AC-3, refusals:** Given a stopped Agent, an Agent with a deployment in progress, or a caller without `agent:operate`, OCE refuses and stops no workload.
- **AC-4, failure:** Given a restart whose start fails, the work ends with a code, the Agent keeps its selected revision, and a deployment recovers it.
- **AC-5, batches:** Given 5 running Agents and a batch size of 2, at most 2 Agents are not ready at one time, and a failed restart stops the next batch.

## Delivery and verification

Not implemented. The smallest connected result is steps 1 to 6 for Kubernetes Compute with the OpenShell Sandbox Driver, then the command. Verification needs API and PostgreSQL Worker tests for the operation and its refusals, and a real k3d run with a model turn before and after the restart.

## Rationale and alternatives

- **A deployment flag that reuses the selected revision.** It keeps one operation. Deployment admission and replacement assume a new revision in many places, so the flag changes more code than a separate target.
- **Stop, then a new Start operation.** Start is a larger product change: a stopped Agent would have two ways back. A restart keeps the rule that a deployment starts a stopped Agent.
- **A fleet operation in OCE.** The server would own the batches, their state and their recovery. The command can do this with the per-Agent operation.

## Unresolved questions

- Does the product accept a second way to start a workload, next to deployment?
- Is `agent:operate` the correct permission, or does a restart need `agent:deploy`?
- After a permanent failure, must OCE mark the Agent in a visible way beyond the audit record and the runtime view?
- Does the Console get a Restart control in the first version?

## References

- [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997)
- [Controller reconciliation](../../docs/reference/controller/reconciliation.md)
- [Planned replacement](../../docs/reference/agents/planned-replacement.md)
