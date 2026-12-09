---
created: 2026-10-15
updated: "2026-12-09"
last_updated_session: "authoring-run/8ce7e394-e7e1-4314-a665-f78b561bd921"
---

# Agent sandbox policy flow

## Overview

OCC saves desired network additions per Agent. Deployment freezes them. Operators review
denials and recommendations.

## Entry Points

- Trigger: [Repositories](../guides/topics/agent-sandbox-policy.md#repository-access), Policy denials or `occ agent policy`.
- Source: `apps/controller/src/http/sandbox-policy.ts:sandboxPolicyHandlers` and
  `packages/occ/src/sandbox-policy.ts:updateAgentSandboxPolicy` / `applyAgentSandboxPolicy`.
- Assumptions: ready Namespace, active Agent, admitted grants, editing enabled for
  mutations, shared API/worker Installation ceiling.

## Flow

```mermaid
graph TD
  U["User opens Agent settings"] --> Cfg["Discover authorized<br/>owner-bound schemas"]
  Cfg --> Draft["Edit local additions"]
  Draft --> Preview["Preview draft<br/>without writes"]
  Preview -->|errors| Draft
  Preview -->|valid| U2["Review proposal"]
  Cfg --> Grants["Choose repositories or confirm<br/>no managed grants"]
  Grants --> A
  U2 --> A["OCC save admission<br/>IAM, schema and ceiling"]
  A --> P["PostgreSQL<br/>desired policy version"]
  P --> D["Explicit deployment<br/>immutable snapshot"]
  P -->|"Explicit apply<br/>policy and revision<br/>lack repository lists"| W["Live application work<br/>exact running revision"]
  W --> C["Persist provider CAS<br/>before mutation"]
  C --> S["Sandbox Driver<br/>apply canonical policy"]
  S --> V["Confirm matching<br/>loaded version"]
  V --> R["Record applied<br/>or unconfirmed failure"]
```

Arrows show implementation. Verify provider enforcement separately. OCC rejects apply for repository lists in
saved policy or active Agent revision, even `[]`.
Other admission checks apply.

## Execution Trace

### 1. Admit and persist desired additions

`apps/controller/src/index.ts` delegates authorization through `OpenClawController`
to `packages/occ/src/sandbox-policy.ts` before reading policy request bodies.
Save requires Agent `manage_policy` and SandboxPolicy `update`. Apply also requires
policy `read`. Admission repeats these checks.

`SandboxNetworkGrantsSchema` and the [SQL validator](../../migrations/0126_sandbox_policy_capacity.sql)
limit ceilings and additions to 16,384 grants each. Driver defaults count toward
neither limit. `createSandboxNetworkGrantChecker` indexes executable transport
coverage. Restricted requests and Agent-wide ceilings retain full matching.
The compiled ceiling count bounds cached union intervals. See
[limits](../reference/sandbox-policies.md).

`internal/occcli/agent_policy.go:agentPolicyCommand` reads JSON updates,
prints JSON (default) or YAML and rejects unsupported formats before requests.

`SetupDiscovery.discoverConfigurations` lists selected Driver contributions.
Installation `administer` permits [startup inspection](driver-plugin-loading.md#4-load-current-policy-and-hand-off-lifecycle-ownership).
Agent discovery shares policy GET descriptors and requires Agent and policy `read`.
Additions cannot select Drivers.

`validateAgentSandboxPolicy` checks permissions, editing, versions, pending
work, schemas and Driver rules. `packages/contracts/src/deployment-policy.ts:networkGrantAdmissionDetails`
checks executable, host and port against ceiling, wildcard and range support.
Preview writes nothing. Save and deploy revalidate.

Validation identifies failed fields and checks. Stale or denied requests retain resource errors.
`internal/occclient/transport.go:APIError.Error` prints up to 32 escaped details without Unicode controls.

OpenShell derives preset and Template [model requests](../reference/credential-sources.md#implementation-status)
for `/**` outside the ceiling. Revisions separate network and injection policies.

`packages/occ/src/sandbox-policy.ts:updateAgentSandboxPolicy` locks Namespace
and Agent, requiring Agent `manage_policy` and SandboxPolicy `update`.
Active managed credentials permit clearing additions but block nonempty
saves and live application. Unreadable scoped revisions report `protectedExecution: null`.

`composeInstallationConfiguration` passes [Installation defaults](../reference/sandbox-policies.md#authority-and-admission)
to the Driver. Deployment rechecks admission and freezes eligible
[public reads](../reference/repository-credentials/access-levels.md#public-git-reads).
Only `apps/controller/src/drivers/sandbox/openshell/git-network-policy.ts:publicGitReadRule`
may overlap managed Git. Withdrawal preserves this uncredentialed rule.

On [OCC renewal](credential-source-lifecycle.md), `pushCredentialUpdate`
checks serving recipients' loaded and effective Git policies before writing
and again at acknowledgment. Concurrent drift can invalidate acknowledgment
after the conditional write commits.

For an explicit native GitHub refresh, `nativeRepositoryRefreshReady` checks
each serving recipient against its frozen revision. If the token is ready but
delivery is unconfirmed, OCC records a delivery failure. Gateway status cannot
identify which request minted the token, so OCC credits no mutation to that
failed request.

The Gateway also renews without OCC. The installed check compares the applied
generation, bindings and policy with the initial observation around each Git
read. This checks continuity at those points only. It cannot prove the initial
grant set or observe every background rotation.
After a Git detach receipt, `removeDeployment` rechecks the reduced policy
and remaining Providers before confirming withdrawal on a surviving Sandbox.

`packages/occ/src/agent-deployment-admission.ts:prepareGitHubRepository` refuses
a separate policy before Source enrollment. Selections, registry, ceiling and
verified Sources determine grants. The integration declares GET-only storage rules.
`packages/occ/src/sandbox-policy-admission.ts:checkedSandboxPolicySnapshot`
submits them through `admitNetworkPolicy` separately from Agent additions and
rejects changed or omitted results. The revision freezes the approved policy.

`admitCredentialPolicy` checks overlap across bindings. If the ceiling permits
`/usr/bin/curl` on `api.github.com:443`, it separates [public metadata](../reference/repository-credentials/access-levels.md#public-repository-metadata)
from injection. On withdrawal, OpenShell removes downloads owned by the
withdrawn binding and retains the public metadata GET.
`apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts:stagedCredentialPolicies`
tracks rule ownership. Strands Box compiles equivalent Cedar rules. See
[Sandbox limits](../reference/drivers/sandbox.md#optional-network-policy-operations)
and [GitHub eligibility](../reference/repository-credentials/access-levels.md#github-actions-download-egress).

`apps/controller/src/http/sandbox-policy.ts` stages an observation of the approved
additions and version in the save transaction. The only facet is `networking`.
`TEMPORARY_API_WILL_BREAK_IN_FUTURE_setAgentSandboxPolicyEditing` requires
Installation and Agent administration. New Agents start with editing disabled.

`packages/occ/src/state/postgres-state.ts` versions saves. A trigger creates
one policy per Agent. Constraints check revision and Agent ownership, document
shape, immutable application identity and version transitions. Both adapters prevent removal
of pending applications. The Worker records the expected provider version
and settles the application as `applied` or `failed`. Deleting the Agent
removes its policy and exact IAM access.

For the separate Sandbox policy list, omission preserves saved grants. OCC
checks SandboxPolicy `read` before handling an empty list in a PUT. Withdrawal
saves an empty list of managed grants. Independent public Git reads can still work.
A PUT with `resetLegacyRepositoryPolicy: true`
removes that list. The Agent must be stopped with no selected revision,
unfinished deployment, or saved Git access. Its latest Stop must have succeeded
if one was requested. Reset preserves ordinary additions and historical
revision policy snapshots. PUT uses Read Committed
to observe revocations during IAM lock waits. Live application refuses
explicit lists.

Removing Git selections from the draft requests withdrawal and preserves
independent model access. `supportsScopedRepositoryHistory` rejects unscoped
Git history. Supported standalone model-only Agents can add Git after Stop.
Deployment rechecks scope and Driver identities. Git scopes OpenShell's HTTPS
placeholder by repository.

### 2. Freeze deployment or enqueue live application

`packages/occ/src/sandbox-policy.ts:admitDeploymentSnapshot` freezes Driver
defaults and additions in `AgentRevision.sandboxPolicy`. The OpenShell Driver
provisions from that snapshot. When a stopped Sandbox is reused,
its creation spec can describe an earlier revision. The Proxy checks the
current policy against the replacement revision's baseline before composing
managed Git routes. OpenClaw workers use the Supervisor CA for inspected
GitHub reads, even without a Git credential.

For a saved repository policy and a bound Channel Secret,
`packages/occ/src/deployment-channels.ts:startDeploymentValidation` checks
deployment admission before handing the Secret to the Channel provider.
The Channel handoff and final deployment admission start PostgreSQL transactions
at Read Committed. The policy preview reuses the Channel handoff transaction.
The IAM reads after the lock wait see permission changes committed by the
previous lock holder, even when the connection defaults to Repeatable Read.
A platform dependency failure returns a retryable `503 DEPENDENCY_UNAVAILABLE`
with bounded request diagnostics. An incompatible Compute topology or an
unscoped revision history returns `409 RESOURCE_CONFLICT` with recovery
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
and Compute placement. Shared definition and provider admission are rerun before
provider effects. One pass records the provider CAS version; a later pass
can mutate with that fixed version and operation ID. Provider reads and effects
are bounded by the claim lease. A database transaction failure rolls back the pass.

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
`renderEditor` keeps edits local. Review compares the validated draft with
saved additions. Save submits the full validated array and reviewed version.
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

Hostname patterns pass through existing grant fields. `host-pattern.ts` proves
label-wise containment and conservative overlap. OpenShell emits native DNS-label
globs. Box uses Cedar `like` with an extra-label denial because Cedar stars can
otherwise cross dots. Both Drivers reject recursive globs. Credential injection
retains exact-host Driver validation. Admission checks every public grant against
credentialed hosts, ports and paths before persistence.

## Debugging and Verification

- Before retrying, compare `occ agent policy get`, the active revision and its audit
  records. Pending and failed applications remain unconfirmed.
- Before a controller return, [check the saved OpenShell policy](../guides/deploy/upgrade-dispositions.md#check-a-saved-openshell-policy).
  `scripts/check-openshell-return-policy.ts:run` reads the active revision on a
  restored copy. It tests compilation and rendering in the return controller.
  Verify effective policy and withdrawal separately.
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

- 2026-12-09 07:50: Trace native Git refresh delivery, audit attribution and post-detach checks. (authoring-run/8ce7e394-e7e1-4314-a665-f78b561bd921 - d6abed6d30a373d6a076bad0b42fe283f5073f7b)

- 2026-12-08 00:58: Trace public Git defaults alongside the grant limits and binding-owned downloads. (authoring-run/f3de6384-602c-4673-a7b9-3001530b836c - 93f6bc8d6f4b90a0a8e35cfa5b135894136dd5d8)

- 2026-12-07 17:12: Trace Driver wildcard admission and retention of saved exact grants. (authoring-run/567d6ca4-7f2f-48e5-8b97-3147527d8f18 - c9ae3a74883de99f8cd442c40d1fb2c42c981bca)

- 2026-12-07 17:14: Remove policy and shared write throttling; retain authorization before body reads. (authoring-run/cc2236c7-09aa-4e9d-b750-3143c5b1f515 - d75055f711)
- 2026-12-07 20:34: Trace generic deployment grant admission and binding-owned withdrawal. (authoring-run/2f782445-ba33-4c2f-839b-d7d3ea886d1f - ff701c434)
- 2026-12-07 17:45: Trace Installation defaults and Git renewal checks. (authoring-run/bcaadf43-863f-44b9-a882-3534c7bac853 - 673b1176451f4a6305136429200e18912b6b5175)
- 2026-12-05 19:00: Trace public Git alongside managed grants. (authoring-run/3db349b4-1d71-4e8a-a3a0-ff0b542a0514 - 410ca7c18e41cc4a0ae7b9bfb615bbc27355f053)
- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)

- 2026-12-03 19:38: Check retained OpenShell policies on return. (authoring-run/90ae7158-257c-416f-9617-c3d64a444480 - 81652bb359db300f0fbe213d94cbfcad501e5e39)

- 2026-11-26 04:30: Trace public metadata routes derived from Repository grants. (authoring-run/7d89351c-291e-4e5a-828d-3c7c81cdb253 - 28b1973112c415befd20b168336bbfaa6cbc09fb)

- 2026-11-23 22:32: Preserve capacity beside saved repository API limits. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - c7519e99cacc4b50700808b15f5c4fa8a2619e09)

- 2026-11-23 22:01: Preserve capacity admission alongside Namespace-derived REST permissions. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - 713ecb6effe69c9e254676e22aec6b00d1514794)

- 2026-11-23 18:37: Preserve capacity and pre-body authorization across policy extraction and repository constraints. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - b3c6ef3d045f8812063ac0721b1d33afbd70a8c4)

Earlier entries are preserved in the [documentation history](agent-sandbox-policy/history.md).
