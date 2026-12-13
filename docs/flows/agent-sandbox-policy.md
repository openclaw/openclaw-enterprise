---
created: 2026-10-15
updated: "2026-12-13"
last_updated_session: "authoring-run/6b217c7a-664a-4654-bae3-5b2687f4862c"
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
  Cfg --> Grants["Choose repository grants<br/>or confirm deny all"]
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

`apps/controller/src/http/request-admission.ts:authorizeBeforeBody` delegates authorization
before reading policy request bodies through `OpenClawController` to
`packages/occ/src/sandbox-policy.ts`. Save requires Agent `manage_policy` and
SandboxPolicy `update`; apply also requires policy `read`. Admission repeats checks.

`SandboxNetworkGrantsSchema` and the [SQL validator](../../migrations/0126_sandbox_policy_capacity.sql)
limit ceilings and additions to 16,384 grants. `createSandboxNetworkGrantChecker`
indexes executable transport coverage; restricted requests and Agent-wide ceilings retain full matching. Cached union
intervals stay within the compiled ceiling count. See [limits](../reference/sandbox-policies.md).

`internal/occcli/agent_policy.go:agentPolicyCommand` reads JSON updates and outputs JSON
(default) or YAML, rejecting unsupported formats before requests.

`SetupDiscovery.discoverConfigurations` lists selected contributions. Installation
`administer` permits [startup inspection](driver-plugin-loading.md#4-load-current-policy-and-hand-off-lifecycle-ownership); Agent discovery requires Agent/policy
`read`. Submitted additions cannot select a Driver.

`validateAgentSandboxPolicy` checks Agent and policy authorization, editing, version,
pending work, grant schemas and Driver rules. `networkGrantAdmissionDetails` in
`packages/contracts/src/deployment-policy.ts` checks executables, hosts and ports against the
persisted Installation ceiling and Sandbox wildcard and range support. Preview writes nothing; save and deploy repeat admission.

Validation names failed fields and checks. Stale or denied requests retain resource errors.
`internal/occclient/transport.go:APIError.Error` prints up to 32 escaped details without Unicode controls.

On OpenShell, model admission derives the preset or Template requests for every process
(`/**`); the Installation ceiling does not gate them. Revisions
store separate network and injection policies. [Source status](../reference/credential-sources.md#implementation-status)

`packages/occ/src/sandbox-policy.ts:updateAgentSandboxPolicy` requires Agent
`manage_policy` and SandboxPolicy `update`, takes the shared ceiling lock, then locks Namespace and Agent.
When a managed credential revision is active, the controller refuses saves
with nonempty additions and allows authorized callers to clear additions. It
also refuses live application to that revision. Unreadable scoped revisions
report `protectedExecution: null`.

Deployment admits saved additions against the Installation ceiling and the
Sandbox Driver's policy. `composeInstallationConfiguration` passes
[Installation defaults](../reference/sandbox-policies.md#authority-and-admission)
to the OpenShell Driver, and deployment freezes eligible
[public reads](../reference/repository-credentials/public-git-reads.md)
(outside the 16,384-grant ceiling/addition limits). Only
`apps/controller/src/drivers/sandbox/openshell/git-network-policy.ts:publicGitReadRule`
may overlap an admitted Repository credential route; withdrawal preserves this
uncredentialed rule.

`packages/occ/src/agent-deployment-admission.ts:prepareGitHubRepository` derives
repository access from verified Sources and grants. The integration declares
GET-only storage rules. `packages/occ/src/sandbox-policy-admission.ts:checkedSandboxPolicySnapshot`
submits them through `admitNetworkPolicy`, separately from Agent additions, and
rejects changed or omitted results. The revision freezes the approved policy.
`admitCredentialPolicy` checks overlap after all credential bindings contribute.

`apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts:stagedCredentialPolicies`
compiles generic rules and tracks binding ownership for withdrawal. Public
metadata remains available. Strands Box compiles equivalent Cedar rules.
[Sandbox limits](../reference/drivers/sandbox.md#optional-network-policy-operations)
and [GitHub eligibility](../reference/repository-credentials/access-levels.md#github-actions-download-egress)
have separate reference owners.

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
saves the empty list as deny-all. A PUT with `resetLegacyRepositoryPolicy: true`
removes that list. The Agent must be stopped with no selected revision,
unfinished deployment, or saved Git access. Its latest Stop must have succeeded
if one was requested. Reset preserves ordinary additions and historical
revision policy snapshots. PUT uses Read Committed
to observe revocations during IAM lock waits. Live application refuses
explicit lists.

On the Source-backed path, an authorized operator edits Git access in the Agent
draft. Removing the selections requests withdrawal from the active revision
and leaves independently admitted model access in place. OCC and the Worker
reject earlier unscoped Git history through `supportsScopedRepositoryHistory`.
A supported standalone model-only history can add Git after Stop.
Deployment rechecks the scope and enforcing Driver identities before saving
the revision. Git uses a repository-scoped HTTPS credential helper with
OpenShell's placeholder.

#### Strands Box public reads

On Strands Box, `apps/controller/src/drivers/sandbox/strands-box/driver.ts:publicGitReadsEnabled`
requires the managed stock launcher and `github.com:443` in
`policy.network.endpoints`; `[]` or a missing endpoint freezes `{}`.
`strands-box/model.ts:validateStockRevision` accepts only `{}` or the exact
`oce-public-git-reads` marker, and refuses a direct Credential Source on
`github.com:443` while the marker is set. `strands-box/config.ts:compileStockRoutes`
adds the two `PUBLIC_GIT_READ_CEDAR_PREDICATES` to the `github.com:443` request
permit and admits `/usr/bin/git`. `strands-box/resources.ts:strandsBoxResources`
lists the selected repositories in `workload.json`;
`deploy/runtime/strands-box/stock-guard.mjs:stockGitConfig` scopes the Git
header to them. Box attaches the token only under `[egress.github_git]`
destinations. Box admits the same clone and fetch paths as OpenShell, with
these differences:

- Box does not judge the query string, so anonymous push discovery and the
  dumb protocol reach GitHub, which refuses them. `HEAD` is not admitted.
- Only managed stock Box Installations with `github.com:443` in
  `policy.network.endpoints` get the default; omission skips the rest and
  pinning `[github-public-git]` fails startup.
- While the default is on, deployment refuses a direct Credential Source on
  `github.com:443`. Move the Source off that host and port, or set
  `sandboxNetworkPolicyDefaults: []`.
- Each revision freezes the default. Opting out or withdrawing takes effect on
  the next revision; retire older revisions to remove the rule.

### 2. Freeze deployment or enqueue live application

`packages/occ/src/sandbox-policy.ts:admitDeploymentSnapshot` freezes Driver
defaults and additions in `AgentRevision.sandboxPolicy`. The OpenShell Driver
provisions from that snapshot. When a stopped Sandbox is reused, the Proxy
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
same owners and rechecks authority, ceiling, Driver identity, placement and
admission. One pass records the provider CAS version. A later pass writes with that
version and operation ID. The lease bounds provider calls. Transaction failure
rolls back the pass.

For [withdrawal](../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent),
OpenShell reconstructs saved defaults. Repository deployments use
`withdrawRepositoryDeploymentRoute`. Others use `withdrawStagedCredentialRoute`.
Stopped Sandbox cleanup verifies the saved baseline and grouped Actions
download rules before removing them. Observation and application still check
for conflicts.

`apps/controller/src/drivers/sandbox/openshell/driver.ts` verifies exact provider
ownership, preserves the Sandbox's static policy and generated access, and uses
native status/UpdateConfig RPCs. Before writing, the Worker fails if the resource
version changed and the policy differs from the candidate.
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

- 2026-12-13 11:06: Reconstruct a saved model default only for withdrawal. (authoring-run/6b217c7a-664a-4654-bae3-5b2687f4862c - 3f260efa87bdcd4f22003c7c2bfb794dc7f8a47f)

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
- 2026-12-06 04:23: Trace repository withdrawal. (authoring-run/90cba007-06cc-4530-aaea-d020434ca045 - ddfc88a825ed8656c1218147d3b5775ed640422e)
- 2026-12-06 02:48: Trace withdrawal against older model defaults. (authoring-run/b0663e9d-203e-4d79-800f-6f2815d75711 - 0dc718f746e0de66ea964ea8c5a5cfadb2af1220)

- 2026-12-03 19:38: Check retained OpenShell policies on return. (authoring-run/90ae7158-257c-416f-9617-c3d64a444480 - 81652bb359db300f0fbe213d94cbfcad501e5e39)

- 2026-11-26 04:30: Trace public metadata routes derived from Repository grants. (authoring-run/7d89351c-291e-4e5a-828d-3c7c81cdb253 - 28b1973112c415befd20b168336bbfaa6cbc09fb)

- 2026-11-23 22:32: Preserve capacity beside saved repository API limits. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - c7519e99cacc4b50700808b15f5c4fa8a2619e09)

- 2026-11-23 22:01: Preserve capacity admission alongside Namespace-derived REST permissions. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - 713ecb6effe69c9e254676e22aec6b00d1514794)

- 2026-11-23 18:37: Preserve capacity and pre-body authorization across policy extraction and repository constraints. (01a1cb2b-f8fd-79b0-9789-7d0ca67c4ddd - b3c6ef3d045f8812063ac0721b1d33afbd70a8c4)

Earlier entries are preserved in the [documentation history](agent-sandbox-policy/history.md).
