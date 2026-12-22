---
status: Proposed
implementation_status: Implemented
author: EmilienM
---

# Proposal: Check a retained workload before the predecessor stops

- **ID:** RFC-20261221-check-retained-workload-before-stop
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **Implementation:** In the same change as this RFC. See the [retained Sandbox check](../../docs/reference/drivers/kubernetes-openshell-compute.md#retained-sandbox-check) and the [Worker flow](../../docs/flows/controller-worker.md).
- **Implementation plan:** None. The change is small and keeps its delivery record below.
- **Related:** [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997)

## Summary

A Compute Driver can refuse a new revision before the Worker stops the revision that serves. The Worker asks during exclusive replacement, when the new revision takes over a workload that the Agent retains. The bundled OpenShell Sandbox Driver compares the retained Sandbox with its configuration and refuses a setting that OpenShell cannot change. The Agent then continues to run its current version.

## Motivation

A Kubernetes Dedicated Agent with the OpenShell Sandbox Driver keeps one Sandbox for all its revisions. OpenShell cannot change some settings of a Sandbox that exists: resource requests and limits, the log level, the user namespace setting and the static policy.

The Driver compares these settings only during preparation. For exclusive replacement, the Worker stops the predecessor before preparation. When an administrator or a new release changes one of these settings, each redeploy stops the Agent and then fails. The Agent stays stopped until someone restores the setting and deploys again. See [#8997](https://github.com/openclaw/openclaw-enterprise/issues/8997).

A changed static policy had a second problem. Preparation reported it as a failure that can clear, so the Worker retried the deployment before it failed with `DEPENDENCY_UNAVAILABLE`.

## Goals

- A redeploy that the retained workload cannot accept fails before the predecessor stops.
- The comparison before the stop and the comparison during preparation give the same result.
- A changed static policy fails the deployment on the first attempt with its own code.

## Non-goals

[#8997](https://github.com/openclaw/openclaw-enterprise/issues/8997) tracks this adjacent work:

- A deployment status that names the setting that differs.
- A deployment that succeeds after a release changes a default of these settings.
- A list in `occ installation upgrade preflight` of the Agents whose next deployment will fail.
- A restart of Sandboxes with no new revision.

This RFC does not change the Worker's rules for the maintenance of a selected version that has a newer refused version.

## Proposal

1. `ComputeDriver` gains the optional member `verifyRetainedWorkload(revision, signal)`. It has no effects. It resolves when the retained workload accepts the revision, or when the Agent retains no workload. A Driver that cannot confirm that absence rejects (step 7).
2. `SandboxDriver` gains the optional member `verifyRetainedHarness(context)` with the same rules for a retained Sandbox.
3. During exclusive replacement, the Worker calls `verifyRetainedWorkload` before it stops earlier revisions. It makes the call only when one of them is the Agent's selected version and the Worker has no record that it stopped that version. Passes for the selected version itself, and passes for an Agent with no selected version, do not make the call.
4. A permanent refusal fails the deployment with the Driver's code. The Worker stops no earlier revision and does not prepare the new revision.
5. Any other failure of the call follows the Worker's rules for a preparation failure. The Worker stops no earlier revision in that pass.
6. Preparation repeats the comparison after the stop. The settings can change between the two comparisons, and a Driver can omit the new member.
7. A workload that the Driver cannot find counts as "no workload" only when the Driver can confirm that. The OpenShell gateway also answers `NOT_FOUND` for a Sandbox in a Workspace that it hides from the controller. So the OpenShell check accepts a missing Sandbox only while the owned, active Workspace is visible, and after a second read that agrees. It compares a Sandbox that the second read finds. If it cannot confirm, the check fails as in step 5. This is the rule that the stop already has: without it, the Worker stops the serving Gateway and then cannot finish the stop.

### Dependency on managed credential replacement

Before [managed credential exclusive replacement](20261221-managed-credential-exclusive-replacement.md) ([#9005](https://github.com/openclaw/openclaw-enterprise/pull/9005)), deployment admission refused a new revision for a running Agent with managed credentials. The Agents of the report are OpenShell Agents with a managed model Source. Such an Agent gets to this check while it serves only with that change, so this change contains it and merges after it. Without it, the new members are correct and have no such Agent to protect.

### Architecture

Existing owners keep their work. The Worker orders the check, the stop and the preparation. Kubernetes Compute owns the Namespace and sends the check to the selected Sandbox Driver. The Sandbox Driver owns the comparison. No component is new.

The OpenShell Sandbox Driver gets the settings from its configuration only. One function, `sandboxFixedSettings`, gives them to the check and to the Sandbox specification that preparation sends. The check reads the Sandbox and its policy status from the OpenShell gateway. It does not render the revision, change the runtime Provider or read a credential.

The check gives no new authority. It runs after the Worker's authorization checks, under the same claim, and it returns no Sandbox content to the caller.

A refused redeploy has the same effects on the candidate as other refusals before the stop. The Worker's cleanup calls `stopRevision` for the refused candidate. That call does not stop a Sandbox that a different revision owns.

The Worker's record of stopped revisions is in memory. After a Worker restart during a replacement, the Worker can make the call when the predecessor is already stopped. A refusal then has the same result as the refusal that preparation gives.

### Request lifecycle

This sequence is implemented.

```mermaid
sequenceDiagram
  participant Worker
  participant Compute as Compute Driver
  participant Sandbox as Sandbox Driver
  participant Gateway as OpenShell gateway
  Worker->>Compute: verifyRetainedWorkload
  Compute->>Sandbox: verifyRetainedHarness
  Sandbox->>Gateway: Read the Sandbox and its policy
  alt A fixed setting differs
    Sandbox-->>Worker: Permanent refusal
    Note over Worker: Fail the deployment. The predecessor continues to run.
  else The read fails
    Sandbox-->>Worker: Failure
    Note over Worker: Stop nothing. Try again in a later pass.
  else The settings agree
    Worker->>Compute: Stop earlier revisions
    Worker->>Compute: prepareRevision
  end
```

## Interface changes

### APIs

| Change  | Operation                                                             | Behavior and contract change                                                                    |
| ------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Changed | `GET /namespaces/:namespaceId/agents/:agentId/deployments/:deploymentId` | No route or schema change. `error.code` can be the new failure code `SANDBOX_POLICY_IMMUTABLE`. |

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

- [`ComputeDriver.verifyRetainedWorkload`](../../docs/reference/drivers/compute.md#method-verify-retained-workload) is a new optional member. A Driver must not change state in it. A Driver throws a permanent refusal only for a difference that `prepareRevision` also refuses after the stop.
- [`SandboxDriver.verifyRetainedHarness`](../../docs/reference/drivers/sandbox.md#method-verify-retained-harness) is a new optional member with the same rules in relation to `provisionHarness`.
- The OpenShell Sandbox Driver throws `SANDBOX_POLICY_IMMUTABLE` for a changed static policy, as a permanent refusal. Before this change, it threw an error that the Worker retried.

## Simplifications

No simpler change meets the goals. A Worker check that does not use the Drivers cannot know which settings a Sandbox provider can change. The proposal reuses the comparison that preparation makes, and it removes the stop and the manual recovery for these Agents.

## Acceptance Criteria

All criteria use Kubernetes Compute, a Dedicated Agent and the OpenShell Sandbox Driver, unless a criterion says otherwise.

- **AC-1, refusal before the stop:** Given a running Agent whose Sandbox has resource limits that differ from the Driver configuration, when the operator deploys, then the deployment fails with `SANDBOX_WORKLOAD_IMMUTABLE` and the running version continues to serve.
- **AC-2, static policy:** Given a static policy that differs, the deployment fails on the first attempt with `SANDBOX_POLICY_IMMUTABLE` and the running version continues to serve.
- **AC-3, no effects:** The check sends no write to the OpenShell gateway.
- **AC-4, read failure:** Given a check that fails for a reason that can clear, the Worker stops no revision in that pass, and the redeploy completes after the check succeeds.
- **AC-5, unchanged settings:** Given unchanged settings, the redeploy stops the predecessor and activates the new version.
- **AC-7, no serving version:** Given an Agent with no selected version, the Worker does not make the call.
- **AC-8, absence not confirmed:** Given a gateway that returns no Sandbox for a serving Agent, and no Workspace or a refusal of the Workspace read, the check fails, the Worker stops no revision, and the selected version continues to serve.
- **AC-6, same result:** For the same Sandbox and configuration, the check and preparation refuse with the same code.

## Delivery and verification

The contract members, the Worker call, the OpenShell check, their documentation and their tests ship together.

A [PostgreSQL Worker integration test](../../tests/integration/postgres-worker-agent-revision-yielded-redeploy.test.ts) verifies the Worker's order in AC-1, AC-4 and AC-5 with a controlled Compute Driver. A [Sandbox Driver test](../../tests/integration/sandbox-driver-managed-startup-rendering-cases.ts) verifies the codes in AC-1 and AC-2, and AC-3 and AC-6, for the OpenShell Sandbox Driver with a controlled gateway. A [Compute conformance test](../../tests/conformance/kubernetes-provider-harness.test.mjs) verifies that Kubernetes Compute sends the call to the Sandbox Driver and returns its refusal. A [Worker workflow test](../../tests/integration/postgres-worker-agent-revision-credential-sources.test.ts) sends ordinary deploy requests for a managed OpenShell Agent. The Worker, the Compute check and stop, and the Sandbox Driver are real, and the gateway is controlled. It verifies AC-1, AC-3 and AC-8 through the deployment status while the selected version serves. It also verifies AC-7: a deploy after an Agent Stop makes no call. The Sandbox Driver test also verifies AC-8 for a refused Workspace read. A local k3d cluster with a real OpenShell gateway verified AC-1, AC-2 and AC-5 through the HTTP workflow. The Agent in that cluster uses a managed model Source. At that time `main` refused the redeploy of such an Agent while it ran, so the cluster also ran the change of [#9005](https://github.com/openclaw/openclaw-enterprise/pull/9005), which removes that refusal.

## Rationale and alternatives

- **Keep the comparison after the stop.** The code stays the same, and each such redeploy stops the Agent.
- **Compare at deployment admission.** `admitRevision` and the `validate*` members are synchronous. The comparison needs a read of the Sandbox gateway.
- **Let the Worker read the Sandbox through the existing observation member.** The Worker would then own provider rules about which settings can change. Those rules belong to the Sandbox Driver.
- **Use the retained settings when the configuration changes.** The Agent would deploy, but an administrator's change to the static policy would have no effect on existing Agents and no message. This needs its own product and security decision.

## References

- [Compute exclusive replacement](../../docs/reference/drivers/compute.md#production-revision-stages)
- [OpenShell lifecycle and retained files](../../docs/reference/drivers/kubernetes-openshell-compute.md#lifecycle-and-retained-files)
- [Managed OpenShell workload flow](../../docs/flows/openshell-managed-workload.md)
