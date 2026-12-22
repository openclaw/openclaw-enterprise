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
- **Work.** A deployment runs admission and renders the revision again. In a local k3d cluster, two redeploys with no change took 31 and 36 seconds. The Sandbox Pod ran again about 9 seconds after the stop.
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
2. **Authority.** The caller needs `agent:operate` on the exact Agent, the permission of Stop. A restart of a revision with managed credentials delivers those credentials again, so it also needs the grants that reconciliation of that revision needs today: `read` on the Configuration for the caller, and `operate` on each Credential Source for the caller and for the Agent's service principal. Step 4 gives the times of these checks.
3. **Record.** OCE queues Controller work for the exact Agent with a new target, `restarted`, next to `stopped` and `deleted`. The Agent's desired runtime state stays `running`. The response is a restart receipt: the work ID, the Agent, the selected revision and the status. A second request for the same Agent, while the first is open, returns the same receipt.
4. **Worker.** The Worker does the work in three phases under the Namespace and Agent locks.
   - **Check.** The selected revision is still the expected one. The grants of step 2 hold. The Drivers that the revision pinned still match their registration, because preparation needs an exact match and Stop does not. A check that fails ends the work as refused, and the Worker stops nothing.
   - **Stop.** The Worker calls `stopRevision`. Then, under its live claim, it writes a row in `controller_work_progress` that records the completed stop.
   - **Start.** The Worker uses the path that reconciles a selected revision today: `prepareRevision`, then, when Compute reports that credential activation is pending, the release-time authorization and withdrawal checks and `activateRevision`, then the readiness check. A workload that is not ready yet keeps the work open.
5. **Retry.** A claim that finds the progress row of the completed stop does not call `stopRevision` again. It continues with the Start phase. Thus a retry, or a Worker that takes the work after another Worker lost its claim, cannot stop the workload that the first attempt started.
6. **Failure.** A failure that can clear is retried. A permanent failure ends the work with its code. The Agent stays selected on the same revision with a workload that is not ready, as after a workload loss. The recovery is a new restart or a deployment.
7. **Result.** `GET /namespaces/{namespaceId}/agents/{agentId}/restarts/{restartId}` returns the receipt with the current status: `queued`, `stopping`, `starting`, `succeeded` or `failed` with its code. `succeeded` means that the workload of this restart is ready. OCE also writes an audit record for the request and for the result.
8. **Command.** `occ agent restart ID` restarts one Agent and waits for its receipt. `occ agent restart --all [--namespace ID] --batch-size N` lists the running Dedicated Agents and restarts N at a time. It starts the next batch only after each receipt of the batch is `succeeded`, and it stops at the first `failed` receipt. The batches are in the command. OCE gets no fleet operation.

### Request lifecycle

```mermaid
sequenceDiagram
  participant O as Operator
  participant A as API
  participant W as Worker
  participant C as Compute Driver
  O->>A: POST .../agents/{id}/restart
  A->>A: authorize, check state and grants, queue "restarted" work
  A-->>O: 202 with the restart receipt
  W->>W: claim work, lock Agent, check revision, grants and Drivers
  W->>C: stopRevision(selected)
  W->>W: record the completed stop
  W->>C: prepareRevision(selected)
  C-->>W: credential activation pending
  W->>W: authorize credential delivery
  W->>C: activateRevision(selected)
  C-->>W: ready
  W->>W: complete work, write audit record
  O->>A: GET .../restarts/{restartId}
  A-->>O: succeeded
```

All arrows are proposed. `stopRevision`, `prepareRevision` and `activateRevision` exist. A revision without managed credentials has no activation step.

## Interface changes

### APIs

| Change | Operation | Behavior and contract change |
| --- | --- | --- |
| New | `POST /namespaces/{namespaceId}/agents/{agentId}/restart` | Queues a restart of the selected revision's workload. Returns the restart receipt. |
| New | `GET /namespaces/{namespaceId}/agents/{agentId}/restarts/{restartId}` | Returns the receipt and the status of one restart. |

### IAM

No new action. `restartAgent` requires `agent:operate` on the exact Agent and the grants of step 2. The result read requires `read` on the selected revision, as `getAgentDeployment` does.

### Database entities

`occ.controller_work.agent_target` accepts the value `restarted`. The constraint `controller_work_agent_target_valid` changes in a migration. `occ.controller_work_progress` gets a reason code for the completed stop of a restart, with no new column.

### Driver contracts

No member changes. The proposal relies on one behavior that the implementation must verify for each bundled Compute Driver: `prepareRevision` and, for managed credentials, `activateRevision` for the selected revision, after `stopRevision` for the same revision, start its workload again. A Driver that cannot do this refuses the restart in admission.

## Security

- A restart interrupts an Agent, as Stop does, so it needs the permission of Stop. It gives the caller no new data.
- Stop removes the credential delivery of a revision with managed credentials, so the restart delivers the credentials again. `agent:operate` alone does not permit that. The caller and the Agent's service principal need the grants that reconciliation needs, and the activation step keeps its authorization and withdrawal checks.
- OCE checks the grants in the API, and the Worker checks them again before the stop. A caller without them, or a grant revoked after the request, stops no workload.
- The workload starts with the revision's stored inputs. A restart cannot deliver a credential or a setting that a deployment did not deliver.

## Simplifications

A restart in the `occ` command only, as Stop followed by a deployment, needs no new operation. It is what operators do now, and it has the three costs of the motivation.

A restart with no Worker step, where the API asks the Sandbox gateway directly, skips the locks and the audit path that Stop and deployment use.

## Acceptance Criteria

- **AC-1, same revision:** Given a running Dedicated Agent with a managed model Source, when an operator restarts it, the workload has a new Pod, the Agent answers a turn, and its revisions and `activeRevisionId` are unchanged.
- **AC-2, new images:** Given an OpenShell gateway with new Sandbox images, the restarted Sandbox runs them.
- **AC-3, refusals:** Given a stopped Agent, an Agent with a deployment in progress, a caller without `agent:operate`, or a caller without `operate` on a Credential Source of the revision, OCE refuses and stops no workload.
- **AC-4, failure:** Given a restart whose start fails, the work ends with a code, the Agent keeps its selected revision, and a deployment recovers it.
- **AC-5, batches:** Given 5 running Agents and a batch size of 2, at most 2 Agents are not ready at one time, and a `failed` receipt stops the next batch.
- **AC-6, grant revoked:** Given a queued restart whose caller then loses a grant of step 2, the Worker ends the work as refused before the stop, and the Agent keeps serving.
- **AC-7, retry:** Given a restart whose first attempt stopped the workload and started a new one that is not ready yet, when another Worker claims the work, it stops nothing and the restart succeeds with one stop.
- **AC-8, receipt:** Given a restart that failed, the result read for its receipt returns `failed` with the code, while the deployment status of the selected revision is unchanged.

## Delivery and verification

Not implemented. The smallest connected result is steps 1 to 7 for Kubernetes Compute with the OpenShell Sandbox Driver, then the command. Verification needs API and PostgreSQL Worker tests for the operation, its refusals, a start that stays pending and a Worker that takes the work after the stop. It also needs a real k3d run with a managed model Source and a model turn before and after the restart.

## Rationale and alternatives

- **A deployment flag that reuses the selected revision.** It keeps one operation. Deployment admission and replacement assume a new revision in many places, so the flag changes more code than a separate target.
- **Stop, then a new Start operation.** Start is a larger product change: a stopped Agent would have two ways back. A restart keeps the rule that a deployment starts a stopped Agent.
- **A fleet operation in OCE.** The server would own the batches, their state and their recovery. The command can do this with the per-Agent operation.

## Unresolved questions

- Does the product accept a second way to start a workload, next to deployment?
- Is `agent:operate` with the Credential Source grants the correct authority, or does a restart need `agent:deploy`?
- After a permanent failure, must OCE mark the Agent in a visible way beyond the restart result and the audit record?
- Does the Console get a Restart control in the first version?

## References

- [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997)
- [Controller reconciliation](../../docs/reference/controller/reconciliation.md)
- [Planned replacement](../../docs/reference/agents/planned-replacement.md)
