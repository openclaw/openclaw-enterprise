---
status: Proposed
implementation_status: Not implemented
author: EmilienM
---

# Proposal: List in preflight the Agents that the candidate release cannot deploy

- **ID:** RFC-20261221-preflight-retained-sandbox-forecast
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **RFC PR:** This change.
- **Implementation plan:** None yet.
- **Related:** [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997), [check before the stop (#9012)](https://github.com/openclaw/openclaw-enterprise/pull/9012), [retained Sandbox defaults (#9013)](https://github.com/openclaw/openclaw-enterprise/pull/9013), [upgrade flow](../../docs/flows/coordinated-production-upgrade.md)

## Summary

`occ installation upgrade preflight` asks the candidate controller image if it can deploy each Agent that the upgrade deploys again. It does not ask if the Agent's retained Sandbox accepts the candidate's settings. This RFC adds that question. The preflight Worker Job reads each retained Sandbox and prints the Agents that the candidate release refuses, with the settings that differ.

**This RFC needs a security decision before code.** The preflight Pod runs an image that is not installed yet. Today it can reach DNS, PostgreSQL and the Kubernetes API. The proposal lets one preflight Pod, the Worker Job that makes this check, reach the Sandbox gateway too.

## Motivation

A Kubernetes Dedicated Agent with the OpenShell Sandbox Driver keeps one Sandbox for all its revisions. OpenShell cannot change the sizing or the static policy of a Sandbox that exists, so the Driver refuses a revision that asks for other values. An operator learns this only when the deployment fails, after the controller moved to the new release.

In #8997, `plan`, `migration check` and `preflight` passed. Then the first deployment of each Agent failed, and five Agents on two clusters were down for 17 to 22 minutes.

Two open PRs decrease the damage. With #9012, a refused deployment leaves the Agent on its current version. With #9013, a changed release default is no longer a refusal. The operator still learns of the remaining refusals after the upgrade, one Agent at a time.

## Goals

- Preflight lists each Agent whose next deployment the retained Sandbox refuses on the candidate release.
- The list names the Agent and the settings that differ.
- The check reads only. It changes no Sandbox and no Agent.

## Non-goals

- A forecast for Compute or Sandbox Drivers that keep no workload across revisions.
- A fix of the difference. The operator restores the Installation setting or stops the Agent.
- A forecast of runtime failures after the Sandbox starts.

## Proposal

The existing preflight already has this shape for two checks: the API Job runs deployment admission on each recorded Agent draft, and the Worker Job forecasts the channel direct-egress guard. This proposal adds a third check of the same kind.

1. **Input.** `scripts/upgrade-startup-preflight.ts` adds the Namespace ID, Agent ID and name of each recorded Dedicated Agent to the Worker Job's input, in the temporary preflight Secret. The Secret budget rules that exist apply.
2. **Check.** The Worker Job calls a new method of the bundled Kubernetes Compute Driver, next to `verifyUpgradeChannelDirectEgressGuard`. For each Agent, Compute resolves the Kubernetes Namespace and asks the Sandbox Driver for the comparison of #9012. The Agent has no candidate revision yet, so the Sandbox Driver gets the Agent ID only.
3. **Output.** The Job prints one line for each refused Agent: `Retained Sandbox refused:` and a JSON object with the Agent, the code and the Driver's message. The message names the settings (#9013). The Job then exits 1, as it does for refused drafts.
4. **Result.** The helper counts and prints the refused Agents. Preflight fails. A gateway that the Job cannot read is an incomplete check, which also fails, as other unknown assessments do.
5. **Recovery.** The action depends on the cause of the difference.
   - **An Installation setting changed** (sizing, the log level, the user namespace setting, `policy.process` or `policy.filesystem`): the operator restores the setting and runs preflight again. This restores compatibility.
   - **No Installation setting gives the earlier value.** An example is a path that a release adds while the Installation sets `policy.filesystem`. Only a new Sandbox accepts the candidate settings. The operator copies the Agent's retained files and replaces the Agent, as [Lifecycle and retained files](../../docs/reference/drivers/kubernetes-openshell-compute.md#lifecycle-and-retained-files) describes.
   - **Stop only defers the deployment.** A stopped Agent is not in the Agents that the upgrade deploys, so preflight does not list it. Its Sandbox stays, and the next deployment of that Agent gets the same refusal. Stop is not a recovery.

### Architecture

```mermaid
flowchart LR
  helper["Upgrade helper"] -- "Agent IDs in Secret" --> job["Preflight Worker Job<br/>candidate image"]
  job -- "resolve Namespace" --> kube["Kubernetes API"]
  job -. "proposed: read Sandbox and policy" .-> gateway["Sandbox gateway"]
  job -. "proposed: token, oidcClientCredentials only" .-> issuer["OIDC issuer"]
  job -- "refused Agents" --> helper
```

The dotted lines are the new paths. The Job uses the Pod spec of the Worker, so it has the Sandbox management credentials of the Worker. The Job builder removes the `openshell-operator` certificate. The NetworkPolicy of the Job gives it only the dependency egress of the chart: DNS, PostgreSQL and the Kubernetes API.

### The new network path

The check needs a path from one Pod to the Sandbox gateway. The proposal keeps the path as narrow as the check.

- **One Pod.** Today the API Job and the Worker Job have the same `upgrade-preflight` labels, and one generated NetworkPolicy selects those labels. The helper also makes that policy for identity-only checks. A new rule in that policy opens the gateway to the candidate API Pod too. So the helper gives the forecast Worker Pod one more label and makes a second NetworkPolicy that selects only that label. It makes this policy only when the Worker Job runs the forecast. The API Job keeps its present boundary.
- **One identity.** The Job uses the Sandbox management identity that the Worker uses for `GetSandbox`. The Backend keeps the operator certificate for credential retrieval, and the forecast keeps the exclusion of its mount. Thus the Pod cannot read Provider credentials.
- **Named destinations.** New chart values give the gateway address and port, in the same form as `database.cidrs` and `database.port`. With the `oidcClientCredentials` profile, a new Pod must get a token from the issuer before its first gateway call, and the issuer can be on another host. For that profile the values also give the issuer address and port, and the policy has a second rule for the issuer.

The check has three results that are not a list of Agents:

- **Unavailable.** The chart values do not name the gateway, or they do not name the issuer that the profile needs. The Job skips the check and prints `retained-sandbox-forecast-unavailable` with the reason. The helper prints a warning, and preflight does not fail for that reason.
- **Incomplete.** The values are present, and the Job cannot get a token or cannot read the gateway. Preflight fails, as for other unknown assessments.
- **Passed.** The Job read each retained Sandbox and found no refusal.

**Alternative:** the forecast Worker Pod gets the Worker's egress, which has no limit. This needs no new values. It removes a boundary that the preflight has on purpose, so it is not the recommendation.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

- **Sandbox Driver:** one new optional member, or a wider input for `verifyRetainedHarness` of #9012, so that a caller can ask for an Agent that has no candidate revision. The member reads only and has the refusal rules of #9012.
- **Compute Driver:** no contract change. The new method is on the bundled Kubernetes Compute class, as `verifyUpgradeChannelDirectEgressGuard` is.

The implementation PR must contain the exact signature.

## Security

- The candidate image runs before an operator installs it. With this change the forecast Worker Pod, and no other preflight Pod, can call the Sandbox gateway with the Sandbox management identity. The gateway cannot limit that identity to reads.
- The Pod has no operator certificate, so it cannot retrieve Provider credentials.
- The same image gets the same credentials and full egress minutes later, when `apply` installs it. The new exposure is the time between `preflight` and `apply`, and a preflight that an operator runs and then abandons.
- The check sends no Agent data to the gateway. It reads the Sandbox specification and the policy status.
- The output holds Agent IDs and names, codes and setting names. It holds no setting values.

## Simplifications

A check that reads only Kubernetes objects needs no new network path. It can compare the sizing of the Sandbox Pod, but OpenShell keeps the static policy in the gateway, and the policy caused the outage in #8997. A partial check that passes is worse than no check.

## Acceptance Criteria

- **AC-1, refusal listed:** Given a running Dedicated Agent and an Installation setting that its retained Sandbox refuses, `preflight` exits 1 and prints the Agent and the setting name.
- **AC-2, no refusal:** Given Agents whose Sandboxes accept the candidate settings, `preflight` records that the check passed.
- **AC-3, read only:** The gateway receives no write call from the Job.
- **AC-4, incomplete:** Given chart values that name the gateway, and a gateway or an issuer that the Job cannot reach, `preflight` fails and says that the check is incomplete.
- **AC-5, unavailable:** Given no gateway address in the chart values, or the `oidcClientCredentials` profile with no issuer address, `preflight` prints the warning with the reason and does not fail for that reason.
- **AC-6, stopped Agent:** Given a stopped Agent with a Sandbox that refuses, `preflight` does not list it.
- **AC-7, one Pod:** Given enforcing NetworkPolicies, the forecast Worker Pod reaches the gateway. The API preflight Pod and the Pod of an identity-only check do not.
- **AC-8, issuer:** Given the `oidcClientCredentials` profile with the gateway and the issuer at different addresses, the forecast gets a token and reads the gateway.
- **AC-9, operator identity:** The forecast Pod has no `openshell-operator` mount, and a credential retrieval from it fails.

## Delivery and verification

Not implemented. The smallest connected result is steps 1 to 4 with the narrow network path. Verification needs the startup preflight cases, a Sandbox Driver test with a controlled gateway, and k3d runs of `occ installation upgrade preflight` with the bundled OpenShell gateway and enforcing NetworkPolicies. The runs cover the forecast Worker Pod and the API Pod, and one run has a separate issuer.

## Rationale and alternatives

- **Check after the controller moves, before the fleet deployment.** It needs no new network path, because the installed Worker makes the check. The operator then learns of the refusal after the switch, which is the present situation with a better message.
- **Ask the installed release.** The installed Worker can reach the gateway, but it does not know the candidate's settings.
- **A new API operation that returns the fixed settings of each Sandbox.** The helper could then compare outside the cluster. This adds a public operation and a permission for one upgrade step.

## Unresolved questions

- Does the security review accept the gateway path for the forecast Worker Pod with the Sandbox management identity?
- Must a refusal fail preflight, or only print a warning? With #9012, a refused deployment leaves the Agent on its current version.
- Does the check cover Agents that the upgrade does not deploy again?

## References

- [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997)
- [Coordinated production upgrade flow](../../docs/flows/coordinated-production-upgrade.md)
- [Production upgrade guide](../../docs/guides/deploy/production-upgrade.md)
