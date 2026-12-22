---
status: Proposed
implementation_status: Implemented
author: EmilienM
---

# Proposal: Keep the defaults of a retained Sandbox

- **ID:** RFC-20261221-retained-sandbox-defaults
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **Implementation:** In the same change as this RFC. See the [retained Sandbox check](../../docs/reference/drivers/kubernetes-openshell-compute.md#retained-sandbox-check) and the [managed workload flow](../../docs/flows/openshell-managed-workload.md).
- **Implementation plan:** None. The change is small and keeps its delivery record below.
- **Related:** [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997), [RFC-20261221-check-retained-workload-before-stop](20261221-check-retained-workload-before-stop.md)

## Summary

The bundled OpenShell Sandbox Driver refuses a revision when a fixed setting of the Agent's retained Sandbox differs from the requested value. With this RFC, the Sandbox keeps a value that OCE supplied at its creation, and the deployment continues. The Driver still refuses a different value that the Installation sets, and a difference that is not an earlier default. A refusal names the settings that differ in the Worker log.

**This RFC needs a product and a security decision.** After this change, a new release default for a fixed setting does not reach the Sandboxes that exist. See [Security](#security) and the [unresolved questions](#unresolved-questions).

## Motivation

OpenShell cannot change the sizing, the log level, the user namespace setting or the static filesystem and process policy of a Sandbox that exists. The Driver compares these settings with the values that it calculates for each new revision. The two values differ in two cases:

- An administrator changes an Installation setting, for example `kubernetes.agentResources`.
- A release changes a value that the Driver supplies, for example a default read-only path or the `ephemeral-storage` limit. No Installation setting holds that value.

The Driver refused both. In the second case, each Agent that exists fails its next deployment after an upgrade, and the upgrade makes that deployment necessary. An operator can only set the old value in the Installation, where it then also applies to new Sandboxes, or delete the Agent with its files. The report in #8997 has one occurrence: a default read-only path changed, and five Agents on two clusters were down for 17 to 22 minutes.

The refusal also did not say which setting differs. The deployment status and the Worker log had only the code.

## Goals

- An Agent with a retained Sandbox deploys after a release changes a value that the Driver supplies.
- An administrator's change to a fixed setting still fails the deployment.
- The Worker log names the settings that cause a refusal.

## Non-goals

- A change to the settings of a Sandbox that exists. OpenShell does not support it.
- A deployment status that names the settings. The deployment result has a database constraint on its data, and this RFC adds no migration.
- A report of the Sandboxes that keep an earlier default. `occ installation upgrade preflight` is the planned place for it (#8997).
- A change to the Compute or Sandbox Driver interfaces.

## Proposal

1. The Driver gets the names of the settings that differ between the retained Sandbox and the request. A name is a path such as `template.resources.limits.ephemeral-storage` or `policy.filesystem.read_only`. A list is one setting.
2. `sandboxFixedSettingOwners` is the one table of ownership. It has one entry for each field that `sandboxFixedSettings` gives, and a new field does not compile without an entry. An entry lists the settings that the Driver configuration sets now: `logLevel`, `kubernetes.userNamespaces`, each quantity in `kubernetes.agentResources` that the Driver layout does not set itself, `policy.process` and `policy.filesystem`. The Landlock setting and the policy version have one supported value and are `fixed`. The layout names the quantities that it sets (`ephemeral-storage` in requests and limits). They are not Installation settings, also when the Installation has the same value.
3. **The Sandbox keeps a differing setting** when all of these conditions are true:
   - The setting is in a field of the table, and that field is not `fixed`.
   - The Installation does not set it now.
   - The Sandbox has a value for it. A missing limit or a missing policy section is not an earlier default.
   - For the filesystem policy, only the read-only and read-write path lists differ, and both lists hold the paths that the Harness needs.
4. When the Sandbox keeps each differing setting, the request takes the retained values and preparation continues with that request. The comparison before the predecessor stops gives the same result.
5. In all other cases the Driver refuses the revision with `SANDBOX_WORKLOAD_IMMUTABLE` or `SANDBOX_POLICY_IMMUTABLE`. The message lists up to three setting names and no values, in at most 256 characters.
6. The policy stored at creation and the current policy must agree on each kept setting. If they do not, the Driver refuses and names the setting.
7. A Sandbox that the same call created must equal the request. It has no earlier value to keep.
8. Kubernetes Compute puts the code and the message of these two refusals in its preparation diagnostic. The Worker logs them in `worker.compute-prepare-failed`.

### What an administrator sees

| Change | Agents that exist | New Agents |
| --- | --- | --- |
| A release changes a supplied value | Deploy. The Sandbox keeps the old value. | Get the new value. |
| A release adds a supplied setting that the Sandbox does not have | Deployment fails. The log names the setting. | Get the new setting. |
| The Installation sets a different value | Deployment fails. The log names the setting. | Get the new value. |
| The Installation removes a setting | Deploy. The Sandbox keeps the old value. | Get the supplied value. |
| The Installation sets `policy.filesystem`, and a release changes a path that the Driver adds | Deployment fails. No Installation setting recovers the Agent. | Get the new path. |

The fourth row is a behavior change. Before, the removal of a setting failed the next deployment. The Driver keeps no record of the settings that the Installation held when it created the Sandbox, so it cannot tell a removed setting from a changed default.

The second and the last row do not meet the goal. The Agent continues to run its current version, and the recovery is a replacement Agent.

## Interface changes

### APIs

| Change | Operation | Behavior and contract change |
| --- | --- | --- |
| Changed | `GET /namespaces/:namespaceId/agents/:agentId/deployments/:deploymentId` | No route or schema change. The messages of `SANDBOX_WORKLOAD_IMMUTABLE` and `SANDBOX_POLICY_IMMUTABLE` refer to the Worker log. Fewer deployments fail with these codes. |

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

No interface member changes. The bundled OpenShell Sandbox Driver changes the conditions of two refusals in `provisionHarness` and `verifyRetainedHarness`, as the proposal describes.

## Security

The static policy is a security control. Before this change, a new default for it stopped each Agent that exists until an operator set the old value in the Installation. After this change, the Agents continue with the path lists from their creation, and nothing reports it.

- OCE never applied a new default to a Sandbox that exists. The earlier recovery also kept the old policy, and it gave that policy to new Sandboxes too.
- A release that must tighten the static policy of Sandboxes that exist needs a different mechanism. That is a new Sandbox for the Agent, which removes its files.
- A Sandbox never keeps a policy without Landlock, without its filesystem section, or without the paths that the Harness needs.
- The comparison still refuses a difference between the stored and the current policy.
- The log message holds setting names from the Driver's own structure. It holds no values.

## Architecture

The rule stays in the OpenShell Sandbox Driver, which owns the settings and their supplied values. `settleWorkload` and `settlePolicy` replace the two refusal helpers. `verifyRetainedHarness`, `reconcileHarness` and `reconcilePolicy` call them, so the three places make one decision. `reconcileHarness` reads the current policy one more time only when the stored policy differs from the request.

## Simplifications

No simpler change meets the goals. The proposal adds no stored state, no setting and no interface member. It replaces two comparisons with one rule that three callers share.

## Acceptance Criteria

- **AC-1, changed default:** Given a retained Sandbox whose supplied sizing, log level or path list differs from the current one, a deployment updates and starts the Sandbox, and the Sandbox keeps its values.
- **AC-2, Installation change:** Given an Installation that sets a different value, the deployment fails with the same code as before, and the message names the setting.
- **AC-3, removed setting:** Given an Installation that removed `kubernetes.userNamespaces`, the Sandbox keeps its value.
- **AC-4, not a default:** Given a field that OCE does not send, a setting that the Sandbox does not have, a different Landlock setting, or path lists without a path that the Harness needs, the Driver refuses and names the setting.
- **AC-5, policy drift:** Given a current policy that differs from the stored policy in a kept setting, the Driver refuses and names the setting.
- **AC-6, new Sandbox:** Given a gateway that stores a new Sandbox without its sizing, the Driver does not start it, also on a retry.
- **AC-7, log:** The Compute preparation diagnostic has the Driver's code and message for the two refusals.

## Delivery and verification

A [Sandbox Driver test](../../tests/integration/sandbox-driver-managed-startup-rendering-cases.ts) verifies AC-1 to AC-6 for the OpenShell Sandbox Driver with a controlled gateway. An [existing case](../../tests/integration/sandbox-driver-harness-lifecycle-cases.ts) covers a restart policy that OCE does not send. A [Compute conformance test](../../tests/conformance/kubernetes-provider-harness.test.mjs) verifies AC-7.

A local k3d cluster with the OpenShell gateway verified AC-1, AC-2 and AC-7 for one Dedicated Agent. A local build simulated the release: it changed one default path and one supplied limit. The cluster did not verify the other criteria.

## Unresolved questions

- Is a silent continuation with earlier path lists acceptable? The alternatives are an Installation setting that turns the rule on, or a report of the affected Sandboxes first.
- Must a release be able to add a supplied setting to Sandboxes that exist? This proposal refuses such a deployment.

## Rationale and alternatives

- **Record the Installation's settings on the Sandbox at creation.** The Driver could then tell a removed setting from a changed default. Sandboxes that exist have no record, so the first upgrade with this change would not help them. A record can follow later.
- **Keep every retained value.** An administrator's change would then have no effect and no message for Agents that exist.
- **An Installation setting that turns the rule on.** It makes the decision visible. It also keeps the outage for each Installation that does not know the setting.
- **Create the Sandbox again on its volume.** OpenShell owns the volume of a managed workspace and removes it with the Sandbox.

## References

- [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997)
- [Kubernetes Compute with OpenShell](../../docs/reference/drivers/kubernetes-openshell-compute.md)
- [OpenShell managed workload flow](../../docs/flows/openshell-managed-workload.md)
