---
created: 2026-10-15
updated: "2026-12-15"
last_updated_session: "authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601"
---

# Agent sandbox policy flow

## Overview

OCC previews and saves network additions for one Agent. Deployment freezes
a revision. Eligible OpenShell workloads can also apply changes live.
The [managed delivery block](../reference/drivers/credential-proxy.md#limits)
prevents both bundled pairs from reaching the credentialed paths below.

## Entry Points

- Trigger: [Repositories](../guides/topics/agent-sandbox-policy.md#repository-access), Policy denials or `occ agent policy`.
- Source: `apps/controller/src/http/sandbox-policy.ts:sandboxPolicyHandlers` and
  `packages/occ/src/sandbox-policy.ts:updateAgentSandboxPolicy` / `applyAgentSandboxPolicy`.
- Assumptions: ready Namespace, active Agent, admitted grants, editing enabled for
  mutations, shared API/worker Installation ceiling.

## Flow

```mermaid
graph TD
  Draft["<b>Editor</b><br/>Change additions"] --> Check{"<b>OCC preview</b><br/>Version, ceiling and<br/>bindings valid?"}
  Check -->|No| Draft
  Check -->|Yes| Review["<b>Editor</b><br/>Review restricted ports"]
  Review -->|Save| Store["<b>OCC</b><br/>Recheck and save<br/>desired policy"]
  Git["<b>Agent draft</b><br/>Select repositories"] --> Deploy
  Store -->|Deploy| Deploy["<b>OCC</b><br/>Recheck authority<br/>Freeze revision"]
  Deploy --> Sandbox["<b>Sandbox</b><br/>Enforce saved scope"]
  Store -->|Explicit live apply| Worker["<b>Worker</b><br/>Recheck and pin<br/>provider version"]
  Worker --> Update["<b>OpenShell</b><br/>Update policy"]
  Update --> Confirm["<b>Worker</b><br/>Confirm loaded policy<br/>or record failure"]
  classDef input fill:#F1EEF5,stroke:#A091AD,color:#3A3243
  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  class Draft,Review,Git input
  class Store,Deploy state
  class Check gate
  class Worker,Sandbox,Update,Confirm operation
```

Verify provider enforcement separately. Live application requires an eligible
running revision without saved or deployed repository lists, even `[]`.

## Execution Trace

### 0. Initialize and manage the Installation ceiling

API composition calls
`packages/occ/src/sandbox-policy.ts:initializeSandboxNetworkPolicyCeiling` before exposing
routes. It takes the exclusive ceiling lock and creates absent state. After commit,
it queues audit evidence attributed to the bootstrap identity. Concurrent starts serialize the seed; an
existing record, including empty rules, is unchanged. No startup fingerprint or
dedicated ownership session survives initialization. Workers never seed state.

`apps/controller/src/console/network-policy-ceiling.mts:renderNetworkPolicyCeiling`
retains drafts and requires server preview before an explicit save.

`apps/controller/src/http/installation-handlers.ts:createInstallationHandlers` dispatches the
Installation endpoints under exact-Installation `administer`.
`updateInstallationSandboxNetworkPolicyCeiling` fences authority, validates grants,
locks exclusively, rechecks the version, and commits rules. The State owner then queues
attributable [audit evidence](audit-ledger.md); delivery can fail independently.
Preview uses the same checks without writes or reconciliation. Preview and save check
Installation authority before reading bodies and share the finite 32 MiB policy
request limit, including an explicit `maxBodyBytes` override.

Admission and worker application explicitly use Read Committed, taking the shared
ceiling lock before Namespace and Agent locks. They read committed updates;
unrelated Stop and credential operations avoid this lock. Outer controller transactions
request `{ readCommitted: true }` for these operations; unrelated mutations retain
the normal transaction settings. Missing or invalid
state fails explicitly. See the
[ceiling contract](../reference/sandbox-policies.md#installation-ceiling).

### 1. Admit and persist desired additions

`apps/controller/src/http/request-admission.ts:authorizeBeforeBody` checks Agent
`manage_policy` and SandboxPolicy `update` before reading a save request.
Apply also requires policy `read`. Admission repeats these checks.

`packages/contracts/src/sandbox-policy.ts:sandboxNetworkPolicyBinaries`
expands omitted Installation rule selectors to `/**`.
`SandboxNetworkAdditionsSchema` permits omission in Agent input.
`SandboxNetworkGrantsSchema` and [PostgreSQL](../../migrations/0149_shared_sandbox_network_policy.sql)
require explicit selectors in stored grants. See [limits](../reference/sandbox-policies.md#installation-ceiling).

`internal/occcli/agent_policy.go:agentPolicyCommand` reads JSON and rejects
unsupported output formats before sending requests.

`SetupDiscovery.discoverConfigurations` lists selected contributions. Installation
`administer` permits [startup inspection](driver-plugin-loading.md#4-load-current-policy-and-hand-off-lifecycle-ownership); Agent discovery requires Agent/policy
`read`. Submitted additions cannot select a Driver.

`packages/occ/src/sandbox-policy.ts:reviewNetworkEdit` serves preview and save.
After authorization, editing, version and pending-work checks, it supplies
`/**` for omitted `binary`. `networkGrantAdmissionDetails` in
`packages/contracts/src/deployment-policy.ts` checks executable, host and ports
against the Installation ceiling and Driver capabilities. For exact names,
`packages/contracts/src/sandbox-network-authority.ts:derivePublicOnlyAdditions`
limits `publicOnlyAdditions` to the [port budget](../reference/settings/installation-network-policy-ceiling.md).
Drivers must keep wildcard-delegated ports public-only.

Nonempty edits need a readable active revision if one exists.
`packages/occ/src/agent-deployment-admission.ts:reviewCredentialNetwork`
uses the draft's Configuration and Sources for the next deployment.
Running bindings remain frozen. `narrowCredentialPorts` rejects covering wildcards.
It removes each protected port from all exact additions in the compiled policy.
The saved additions keep those ports. `canReviewRequests` limits preview details
to [authorized readers](../reference/sandbox-policies.md#discovery-and-preview).

Preview writes nothing. Save takes the shared ceiling lock, then locks Namespace
and Agent. A stale version or refused edit leaves the policy unchanged.
`internal/occclient/transport.go:APIError.Error` prints up to 32 escaped details.

`apps/controller/src/drivers/compute/kubernetes/index.ts:sandboxNetworkAdmission`
pins the sorted exclusion list. `validateExecutionAdmission` checks it before
predecessor Stop, launch, live apply and recovery. Cleanup uses the saved inputs.

Deployment rechecks authority. `admitCredentialPolicy` requires exact
ceiling coverage for exact Plugin hosts. The preset or Template approves
model and direct requests. Repository grants authorize the metadata GET. `requireCredentialPolicySupport` checks the
combined policy before saving nonempty edits or admitting deployment.
Unsupported credential delivery returns a refusal without preview restrictions.

`packages/occ/src/agent-deployment-admission.ts:prepareGitHubRepository` derives
repository access from verified Sources and grants. The integration declares
GET-only storage rules. `packages/occ/src/sandbox-policy-admission.ts:checkedSandboxPolicySnapshot`
submits them through `admitNetworkPolicy`, separately from Agent additions, and
rejects changed or omitted results. The revision freezes the approved policy.
`admitCredentialPolicy` checks overlap after all credential bindings contribute.

`apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts:stagedCredentialPolicies`
checks the saved scope before rendering. It tracks binding ownership for
withdrawal. The public metadata GET remains independent. See
[GitHub eligibility](../reference/repository-credentials/access-levels.md#github-actions-download-egress).

`apps/controller/src/http/sandbox-policy.ts` stages an observation of the approved
additions and version in the save transaction. The only facet is `networking`.
`TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing` requires
Installation and Agent administration. New Agents start with editing disabled.
Enabling editing requires a Driver that supports per-Agent network policy,
even for an Agent with a saved repository list.

A trigger creates one policy per Agent. PostgreSQL constrains ownership,
document shape, application identity and version changes. Both stores retain
pending applications. The Worker records the provider version and outcome.
Agent deletion removes the policy and its IAM grants.

With Agent and SandboxPolicy `read`, GET returns the repository ceiling and
any [separately saved list](../reference/sandbox-policies.md#separately-saved-repository-grants).
The Console displays the list read-only. Agent creation and Sandbox policy PUT
reject `repositoryNetworkPolicy`. PUT rejects `resetLegacyRepositoryPolicy`
and preserves any saved list when updating ordinary additions.

For Agents with a `protected` revision, the [upgrade](../../migrations/0147_retire_protected_revision_settings.sql)
checks Stop, pending work and repository selections under lock. It withdraws
nonempty lists, then removes the empty list. Each change advances the policy
version and preserves additions and application evidence.

On the Source-backed path, an authorized operator edits Git access in the Agent
draft. Removing the selections requests withdrawal from the active revision
and leaves independently admitted model access in place. An existing Agent
can add Git regardless of its prior revisions. For an active managed
revision, `refuseActiveStagedReplacement` requires Stop first.
Deployment rechecks the scope and enforcing Driver identities before saving
the revision. Git uses a repository-scoped HTTPS credential helper with
OpenShell's placeholder.

#### Strands Box public reads

`apps/controller/src/composition/installation-config.ts` passes the Installation
selection to each Driver. On Box, `deploymentDefaults` in
`apps/controller/src/drivers/sandbox/strands-box/driver.ts` checks for the
managed stock launcher and paired Credential Proxy before adding the
[public Git default](../reference/repository-credentials/public-git-reads.md).
The Driver checks conflicts before it freezes the rule. Only managed Git can
share `github.com:443`. The rule needs no endpoint entry or network ceiling.

`apps/controller/src/drivers/sandbox/strands-box/config.ts:compileStockRoutes`
renders Cedar rules for clone and fetch. `stockGitConfig` in
`deploy/runtime/strands-box/stock-guard.mjs` scopes the Git header to selected
repositories. Box checks the path but ignores the service query. Anonymous
push discovery and the dumb protocol can reach GitHub, which refuses them.
The rule excludes push and `HEAD`. Changing defaults requires a new deployment.

### 2. Freeze deployment or enqueue live application

`packages/occ/src/sandbox-policy.ts:admitDeploymentSnapshot` freezes Driver
defaults and additions in `AgentRevision.sandboxPolicy`. The Drivers provision
from that snapshot. [Box](strands-box-companion.md#resource-adoption-and-endpoint-refresh)
requires redeployment. OpenShell also supports live updates. When a stopped Sandbox is reused, the Proxy
verifies the current policy against the replacement revision's baseline before
composing managed Git routes. OpenClaw workers use the Supervisor CA for
inspected GitHub reads, even without a Git credential.

For a saved repository policy and a bound Channel Secret,
`packages/occ/src/deployment-channels.ts:startDeploymentValidation` checks
deployment admission before handing the Secret to the Channel provider.
The Channel handoff and final deployment admission use Read Committed and
take the shared Installation ceiling lock before the Namespace lock.
`admitPreparedDeployment` takes the lock for final admission. The policy preview
reuses the Channel handoff transaction and its lock. The IAM reads after the
lock wait see permission changes committed by the
previous lock holder, even when the connection defaults to Repeatable Read.
A platform dependency failure returns a retryable `503 DEPENDENCY_UNAVAILABLE`
with bounded request diagnostics. An incompatible Compute topology
returns `409 RESOURCE_CONFLICT` with recovery
instructions. Credential check failures use the Channel credential response.
Authorization denials still return `403 FORBIDDEN`.

`applyAgentSandboxPolicy` checks Agent `manage_policy` and SandboxPolicy
`update` and `read` before disclosing saved additions. It requires the exact
active revision and a supporting Driver. One transaction saves supplied
changes, records the pending application and queues work. Omitting additions
keeps the saved policy version. Provider readback confirms enforcement.
CLI `--file` sends checked JSON.

### 3. Reconcile provider effects

`apps/controller/src/worker/sandbox-policy.ts:reconcileSandboxPolicy` locks the
same lifecycle owners and rechecks current authority, ceiling, Driver identity,
and Compute placement. `sandboxNetworkAuthorityRetained` requires exact ceiling coverage
for ports that allow private answers. A broader ceiling cannot expand a
pending request. The Worker rechecks Driver admission, records the provider
version and reuses it with the operation ID. The claim lease bounds reads
and writes. Transaction failure rolls back the pass.

`apps/controller/src/drivers/sandbox/openshell/driver.ts` verifies exact provider
ownership, preserves the Sandbox's static policy and generated access, and uses
native status/UpdateConfig RPCs. A full candidate match plus loaded active version
is required for `applied`. If the current resource version already differs from the
pinned version and the policy does not match, the worker fails before it sends a write.
After a refused write, the worker reads the provider again and confirms its lease.
A matching policy still loading is deferred within the deadline, `applied` is recorded
only for a loaded active match, and a changed resource version with a nonmatch fails as
`SANDBOX_POLICY_PROVIDER_FAILED` (the pinned version cannot succeed). Worker shutdown during
that read rolls back so the next worker recovers the claim; other outcomes retry within limits;
exhausted abandoned claims become unconfirmed failures. The worker calls
`failAbandonedSandboxPolicies` inside the same `transactWithQueue` that recovers
exhausted work, so the queue and application failures commit together or
remain recoverable after interruption. [Audit delivery](audit-ledger.md) follows commit. A failed live request does
not deploy another revision. Last confirmed live evidence is retained separately.

### 4. Read contextual evidence

`apps/controller/src/drivers/sandbox/openshell/log-decisions.ts:openShellLogDecision` decorates recognized provider
records. `packages/occ/src/runtime-logs/sandbox.ts` validates them;
`runtime-logs/sanitize.ts` redacts metadata and raw text through the existing
bounded log path. See [runtime logs](agent-runtime-logs.md).

`readAgentSandboxRecommendations` checks Agent/policy read authority and revision
ownership before audited, limited provider reads. Native suggestions are untrusted;
submission uses ordinary OCC admission.

`renderLogs` pages five denials with cross-page selection. Follow retains 1,000
records; Show newest accepts them and drops stale selections. Configuration fields
preserve Unicode drafts and safe diagnostics.

`stageGrants` deduplicates exact executable/host/port candidates and excludes
requests covered by saved or proposed grants. It preserves all additions and
opens the schema editor or batch preview. Missing metadata prevents prefilling.
Incomplete drafts block further staging. `ruleList` searches and pages explicit rules five at
a time; row controls edit or remove local additions.

`console/agents/sandbox-policy.mts:renderPolicy` shows policy status and three
expandable suggestions above the log, independent of mutation authority.
`openNetworkLimits` displays the ceiling read-only. Defaults and versions remain
on the main page. The Network policy card authorizes editing separately and
retains feedback, read errors and recovery with the dialog closed.
`ruleScope` defaults to **Whole Agent** and offers executable selection when
`distinguishesExecutable` is true. Review compares the validated draft with
saved additions and shows restricted ports. Save submits the full array and
reviewed version.
Confirmation closes the dialog and clears the completed selection. Stale
responses cannot overwrite drafts. Writes invalidate earlier reads and pause
polling. A fresh read resumes polling for pending applications. Unreadable
previews and refusals preserve edits. The combined response must contain the
reviewed rules, next policy version and fresh pending application for the
selected running revision. A lost or mismatched response triggers a GET.
If it fails, **Refresh policy** remains available. Provider confirmation
settles pending status. **Save for later** only saves. **Apply saved rules**
targets the saved version and requires a clean draft. `loadPolicy(true)`
records inspection before retry through the apply descriptor. Refresh only
reads. Retry checks current permissions, lifecycle and draft.

`console/agents/sandbox-policy.mts:mutate` displays rejected saves as focused
alerts and scrolls the reason into view after rendering. Ceiling rejection
preserves the attempted additions for correction without changing saved state.
`console/navigation.mts:createNavigation` admits the `policy` tab in login
destinations, preserving an Agent's Policy denials link after sign-in.

The console reads the policy owner even without a discovery descriptor.
This reports unsupported capability or refusal before independently
authorized log and suggestion reads. `sandboxPolicyRead: false` skips policy
and suggestion reads and hides the suggestions card. The network policy card
shows the refusal. An unknown answer keeps the reads. Reopening the tab
refreshes permissions. A revision without `sandboxDriverId` skips log and
suggestion reads and reports no denials, as does
`RUNTIME_LOGS_SOURCE_UNAVAILABLE`. These states and drafts hide denial
counters, controls and empty rows.

`packages/contracts/src/host-pattern.ts:hostPatternCovered` checks each DNS
label and requires an exact match for IP literals. OpenShell emits native DNS-label
globs. Box uses Cedar `like` with an extra-label denial because Cedar stars can
otherwise cross dots. Both Drivers reject recursive globs. Credential injection
retains exact-host Driver validation. Admission checks every public grant against
credentialed hosts, ports and paths before persistence.

## Debugging and Verification

- Before retrying, compare `occ agent policy get`, the active revision and its audit
  records. Pending and failed applications remain unconfirmed.
- During [upgrade preflight](coordinated-production-upgrade.md#1-prepare-the-candidate),
  `scripts/upgrade-production-images` flags changes to private DNS access, Box
  settings, public Git and repository metadata. Pending work that needs
  incompatible grants blocks replacement. Let the original Worker finish
  retirement before retrying. History stays unchanged.
- Before a controller return, [check the saved OpenShell policy](../guides/deploy/upgrade-dispositions.md#check-a-saved-openshell-policy).
  `scripts/check-openshell-return-policy.ts:run` reads the active revision on a
  restored copy. It tests compilation and rendering in the return controller.
  Verify effective policy and withdrawal separately.
- [Sandbox egress QA](../testing/ci.md#verify-sandbox-egress-on-a-disposable-installation)
  compares requests before and after redeployment on each Driver.
- [PostgreSQL admission integration](../../tests/integration/postgres-agent-sandbox-policy.test.mjs)
  exercises HTTP/IAM/storage, application-role refusal of pending application
  removal, and worker settlement. The [archived OpenShell scenario](https://github.com/openclaw/openclaw-enterprise/blob/bfe2cc4cac1ba1de94a471a0c24e1f47ef0247db/docs/testing/openshell-coverage.md#agent-network-policy)
  records the pre-cutover live enforcement checks.
- [Console batch browser tests](../../tests/browser/console-policy-denials.test.ts)
  exercise pagination, Follow, deduplication, saved rules, ceiling rejection
  and failed-application retry. They use real routes with simulated logs,
  storage and Drivers. Verify enforcement at the provider.

## Related docs

- [Policy reference](../reference/sandbox-policies.md)
- [Operator workflow](../guides/topics/agent-sandbox-policy.md)
- [OpenShell provisioning](openshell-sandbox-provisioning.md)
- [Implementation plan](../../specs/plans/0045-python-sandbox-policy-denials.md)

## Manual Notes

## Changelog

- 2026-12-15 01:03: Distinguish policy admission from blocked credential delivery. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - 1f91cb88bb9121a7616874b1a003a5dbb52f5d95)

- 2026-12-15 00:32: Trace shared network admission, protected ports and GitHub defaults. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - a31e11ea27c13d91d92e28043505f3c382ba7406)

- 2026-12-14 14:48: Trace read-only repository lists and Git selection in the Agent draft. (authoring-run/f647b437-7471-4106-b2f0-5e33b8823187 - e924021564)
- Removed manual withdrawal and reset of separately saved repository policies. (NOT_IN_SPEC)

- 2026-12-14 13:32: Trace native Git admission and automatic policy reset. (authoring-run/ef12d718-a611-455f-ac60-a0b127205b17 - 16cde93432)

- 2026-12-11 11:12: Trace the shared ceiling lock in deployment admission and Channel policy preview. (authoring-run/b3a429f6-d29f-43c5-a06d-0df2ae5921cd - b49a2c7cfb)

- 2026-12-10 13:44: Preserve the saved Installation ceiling alongside Sandbox Driver defaults. (authoring-run/17830cb8-65a9-4feb-8cc5-d5d7a4abaab2 - 27747be511)

- 2026-12-10: Trace Strands Box public Git reads.
- 2026-12-10: Trace OpenShell public Git defaults, OpenClaw worker CA trust, and managed baseline checks.
- 2026-12-07 17:12: Trace Driver wildcard admission and retention of saved exact grants. (authoring-run/567d6ca4-7f2f-48e5-8b97-3147527d8f18 - c9ae3a74883de99f8cd442c40d1fb2c42c981bca)

- 2026-12-08 08:38: Trace current Installation handlers, request admission, and asynchronous audit delivery after the main refactor. (authoring-run/d37176fd-2d0b-4247-a17e-262e58f194cf - 8b20080792)

- 2026-12-07 18:11: Integrate persisted ceiling ownership with current Source-backed admission and 16,384-rule capacity. (authoring-run/1ec79df7-1542-406e-8108-dcb950ecb7dc - ca345f4548)

- 2026-12-07 17:14: Remove policy and shared write throttling; retain authorization before body reads. (authoring-run/cc2236c7-09aa-4e9d-b750-3143c5b1f515 - d75055f711)
- 2026-12-07 20:34: Trace generic deployment grant admission and binding-owned withdrawal. (authoring-run/2f782445-ba33-4c2f-839b-d7d3ea886d1f - ff701c434)
- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)

- 2026-12-03 19:38: Check retained OpenShell policies on return. (authoring-run/90ae7158-257c-416f-9617-c3d64a444480 - 81652bb359db300f0fbe213d94cbfcad501e5e39)

- 2026-11-26 04:30: Trace public metadata routes derived from Repository grants. (authoring-run/7d89351c-291e-4e5a-828d-3c7c81cdb253 - 28b1973112c415befd20b168336bbfaa6cbc09fb)

- 2026-11-23 22:32: Preserve capacity beside saved repository API limits. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - c7519e99cacc4b50700808b15f5c4fa8a2619e09)

- 2026-11-23 22:01: Preserve capacity admission alongside Namespace-derived REST permissions. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - 713ecb6effe69c9e254676e22aec6b00d1514794)

- 2026-11-23 18:37: Preserve capacity and pre-body authorization across policy extraction and repository constraints. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - b3c6ef3d045f8812063ac0721b1d33afbd70a8c4)

Earlier entries are preserved in the [documentation history](agent-sandbox-policy/history.md).
