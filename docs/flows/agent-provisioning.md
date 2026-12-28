---
created: "2026-09-23"
updated: "2026-12-28"
last_updated_session: "authoring-run/b1309d7b-04d7-499d-a8c7-f7a4aa81fdcb"
---

# Agent provisioning flow

## Overview

Console submits Configuration, credential references and Preset bindings. OCC queues setup without placeholders. The worker creates the Configuration and Agent. One job tracks the first deployment; later deployments have separate handles.
See [worker reconciliation](controller-worker.md) and [Harness topology](harness-execution-topology.md).

## Entry Points

- Console: `apps/controller/src/console/agents/create.mts`, with the Slack Source picker in `apps/controller/src/console/channels/slack.mts`.
- API: `packages/contracts/src/api/routes.ts:provisionAgent`, `apps/controller/src/http/agents.ts:createAgentHandlers`, and `packages/occ/src/agent-provisioning-requests.ts:provisionAgent`.
- Preconditions: ready Namespace, Dedicated runtime, selected Drivers, PostgreSQL work storage, Agent/Configuration/deploy permissions, exact credential access and transactional IAM authority. No provisioning-input keyring required.

## Flow

```mermaid
graph TD
  Console["<b>Console</b><br/>Select or create credentials"] --> API["<b>Provision API</b><br/>Inline config and references"]
  API -->|Supported request| Queue["<b>Existing work queue</b><br/>Return job handle"]
  API -->|Unsupported model Source| ModelRefused["<b>Refuse provisioning</b><br/>Return 409 before queueing"]
  Queue --> Claim["<b>Worker</b><br/>Claim and authorize"]
  Claim --> Config["<b>Configuration Driver</b><br/>Write or recover Configuration"]
  Config -->|Repository selections still valid| Agent["<b>Create Agent</b><br/>Grant exact credential access"]
  Config -->|Repository selections refused| RepoRefused["<b>Refuse provisioning</b><br/>No new Agent or revision"]
  Agent --> Transport["<b>Compute Driver</b><br/>Trusted-proxy credentials"]
  Transport --> Deploy["<b>Ordinary deploy</b><br/>Record first version"]
  Agent -->|Gateway import| Hold["Reserve Agent for original provisioning claim"]
  Hold -->|Matching first revision| Deploy
  Hold -->|Other deployment| Refuse["Keep Agent held"]
  Deploy --> Observe["<b>Same provisioning handle</b><br/>Observe saved version"]
  Observe -->|Pending; version readable| UI["<b>Agent deployment view</b><br/>Open the deploying version"]
  Observe -->|Pending; version refused or unavailable| Observe
  Observe -->|Success seen in Create| Settings["<b>Agent configuration view</b><br/>Open the activated version"]
  Observe -->|Superseded| Superseded["<b>Create stays open</b><br/>Newer deployment took over"]
  Observe -->|Malformed present ID| Unknown["<b>Outcome unknown</b><br/>Keep job; offer Retry"]
  Observe -->|Confirmed failure| Terminal["<b>Creation failed</b><br/>Keep Agent and version"]
  Claim -->|Failure| Failed["<b>Retain outputs</b><br/>Retry known failures"]
  Failed -->|Uncertain write| Recovery["<b>Recovery required</b><br/>Do not repeat blindly"]

  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef condition fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class Console,API,Queue state
  class Claim,Config,Agent,Transport,Deploy,Observe,UI,Settings operation
  class Failed,Recovery,Terminal,Superseded,RepoRefused,Unknown,ModelRefused condition
```

## Execution Trace

### 1. Console saves credentials and freezes a provisioning request

`apps/controller/src/console/agents/create.mts:renderCreateAgent`

On supported Dedicated Installations, `harnessAuth` names the model Source from a Preset,
Credentials, or setup. An enrolled Source stays in Credentials if setup fails. Scoped repositories and
additional Agent Source bindings require a draft.

Slack requires a ready static Source. Creating one requires Namespace Source `create`
and holds navigation. After uncertainty or conflict, check Credentials before retrying.
Apply sets `Configuration.secretBindings`; saving requires exact Source `operate`.

Create sends Configuration, credential references, Agent options and repository access
profiles. Retry reuses the request ID and inputs.

Draft creation saves the Configuration and Agent. At deployment, admission checks Source access. OCC-managed transactional Native IAM can create missing exact Agent grants; otherwise, selected IAM must authorize the Agent. Credential-access retry retains the Agent but cannot grant Slack Source access.

### 2. OCC admits one job

`packages/occ/src/agent-provisioning-requests.ts:provisionAgent`

[OCC checks](../../packages/occ/src/agent-credential-delivery.ts)
[the deployment choice](../reference/agents/deployment.md#development-mode). Guided creation saves it in the plan.
A retry must match. Each new deployment defaults to off. The Worker checks each launch or repair
before fetching credentials or stopping a predecessor. Stop and cleanup remain available.

`apps/controller/src/http/agents.ts:createAgentHandlers` takes the Namespace from the route and stages the audit event in the controller transaction.

`packages/occ/src/agent-provisioning-requests.ts:authorizeProvisioningRequest` checks Agent and Configuration `create` in the Namespace. Setting `gatewayManagedMode` to `false` also requires Installation `administer`. Status, retry and worker checks apply this condition to the saved plan. OCC validates the Configuration,
workspace, execution mode and Harness authentication. It rejects cross-Namespace
references and missing or `runtime` authentication. A taken Agent name returns
`409`.

Before Channel calls and writes, `validateProvisioningModel` checks current routes.
The API and [Worker](../../apps/controller/src/worker.ts) use the same
`agentModelGrant` callback for Box's whole-Agent model route.
Template edits can block queued work. Status remains readable. Replay rechecks grants.
[Deployment admission](credential-source-lifecycle.md#3-bind-and-admit-an-agent-revision)
rechecks the saved Agent before delivery.

OCC applies Configuration rules before Channel credential validation. Each Slack app or bot token binds a ready static [Gateway Source](../reference/drivers/kubernetes-compute/gateway-credentials.md). OCC checks the caller's exact `operate` permission. After TokenService resolves the token, OCC rechecks provisioning authority, Source ownership, and delivery support. The Slack Driver checks token roles and authenticates bot tokens. This does not pin credential versions or revalidate Slack credentials in queued work.

OCC validates Namespace repository selections before queueing. Undeliverable bindings, including Sandbox repositories, retain Agent create's `409` on admission and retry ([Compute admission](../reference/drivers/compute-admission.md)). Initial workspace files require the selected Sandbox's `validateWorkspaceSetup`; Compute delegates validation or refuses unsupported placement before staging. Deployment checks the Harness topology.

OCC stores the request and deduplication fingerprint in `agent_provisioning_work`, then queues `controller_work` with `work_kind = 'provisioning'`. The same actor, Namespace, and request ID return existing work; changed input conflicts. Configuration and Agent creation follow.

Gateway import accepts a preview reference, not Configuration or storage details. Apply requires the owner's preview and protected selection. Shipped Drivers cannot supply them. OCC refuses instead of provisioning an empty Agent. Exact replay reads the original job.

The `202` response contains `data.provisioning`, with the work ID and status URL. Public progress exposes result IDs and safe errors without input values or backend credentials.

### 3. The worker creates resources and credentials

`packages/occ/src/agent-provisioning-worker.ts:processAgentProvisioning`

Before effects and commits, `fenceAgentProvisioning` checks the claim, Namespace readiness and requester permissions. It holds the account through commit. A disabled account stops further work.
Retries reuse completed outputs. The worker saves the inline Configuration and bindings,
creates a stopped Agent and records authentication, provider, plugin, repository and
workspace selections. It grants the Agent's service principal access to the planned Sources
under the Source locks from the same claim check.

After claim and Namespace checks, the worker validates repository selections against Installation policy, including at first deployment. Programmatic controllers without this binding use their registered repository Driver. Refusal prevents Agent and revision creation. Recovery covers earlier Configuration writes.

Compute prepares credentials without loopback HTTP. Kubernetes
`apps/controller/src/drivers/compute/kubernetes/index.ts:provisionAgentRuntimeCredentials`
verifies complete, owned Secrets after create-only provisioning. Failure retains the Secrets
and blocks configured success or first revision admission. Losing the claim cancels
Kubernetes Configuration requests.

`kubernetesGatewayConfigurationDocument` defaults to machine-only trusted-proxy administration
and preserves configured human identities and scopes. Provisioning supplies no Gateway token
or trust override. [Gateway authentication](../reference/drivers/kubernetes-compute/gateway-authentication.md)
defines the admission rules for allowlists, identity grants, device scopes and required headers.
When `allowUsers` admits a human, Compute requires `x-openclaw-scopes`. Operators manage human
ingress and network policy; no OCE account is required. With private status, `validateConfiguration`
requires `gateway.auth.password` for Codex workspace node sign-in. Admission rejects invalid
settings before workload replacement.

### 4. Deployment becomes the lifecycle owner

`packages/occ/src/agent-provisioning-worker.ts:observeProvisioningDeployment`

Handoff records the first revision in its Read Committed admission transaction.
Reconciliation owns startup and activation. Provisioning waits without using attempts. On success, PostgreSQL
marks provisioning `succeeded`.
If the claim has an audit attempt ID, State stages `openclaw.controller_work.completed`
for [delivery after commit](audit-ledger.md).

For imports, `guardAgentProvisioning` reserves the Agent for the original claim. Other deployments, cancellation and failure cannot release it. Before preparation and activation, `apps/controller/src/worker/revision-inputs.ts:revisionInitialState` checks the Agent. Only its first matching revision carries the restore reference. Before committing success and releasing the hold, provisioning verifies both [storage receipts](../reference/drivers/compute.md#interface) with Compute and confirms that revision remains active.

The job reports the wait, success, or a safe deployment error. During rollout,
Stop gives `REVISION_STOPPED`. Stop or Delete before handoff gives
`PROVISIONING_CANCELLED` with its action. Agent and revision IDs survive restart.

`apps/controller/src/console/agents/create.mts:waitForProvisioning` polls the job. Once a
pending job identifies its Agent and revision, Create allows one second to read Deployment:

- Success: stop polling and open that revision's Deployment tab for progress, Stop and recovery.
- 403 or 404: show generic job status; stop deployment checks for this attempt.
- Unavailable or timed out: show the job's reported wait and retry the read next poll.
- 401: prompt for sign-in.

Job success before handoff to the tab opens Configuration. Leaving stops polling, not provisioning.
A newer deployment leaves Create open without retry or link: the job identifies only the
superseded deployment. **Latest visible deployment** shows the recorded wait even when folded;
a temporary read failure marks it last recorded, and a refused read clears it.

Admission, status and retry return the stored client `requestId`, not HTTP `meta.requestId`. Missing or changed client IDs preserve the request and confirmed job.
`apps/controller/src/console/agents/provisioning-job.mts:provisioningJob` parses replies for
`apps/controller/src/console/agents/create.mts:submitProvisioningAttempt`. A malformed present `agentId` or `revisionId` makes even `failed` uncertain. Create retains the job URL and request, disables Create and offers `/retry` without a recovery link. If retry refuses an unknown outcome, resend the original request ID.

`packages/occ/src/agent-provisioning-requests.ts:retryAgentProvisioning` returns `409` after lifecycle changes, handoff or import expiry. Expiry preserves the hold and attempts without requeueing. Use a new preview and request ID. Delete a retained Agent before reusing its name or choose another name.

With valid IDs, a missing, empty or non-string message does not invalidate a failure:
`ProvisioningFailure` shows “Provisioning did not complete.” and retains the code and applicable
[version recovery link](../reference/console/create-and-deploy.md#create-an-agent). After Stop, deploy when ready.

Dedicated OpenClaw admission requires native worker support and a Sandbox Driver
with all required containment facets. The pinned runtime declares native support;
custom images still require an operator declaration in
[Installation startup configuration](../reference/configuration.md#installation-startup-configuration).
`packages/occ/src/agent-harness-topology.ts:requireDedicatedNativeSupport` enforces them.
Admission does not prove workload delivery. Sandbox receives the setup identity and Secret
reference through `HarnessWorkloadRequirements.workspaceSetup`; OpenShell runs
[workspace initialization](workspace-files.md#2-deployment-initializes-storage-before-execution)
through `ExecSandbox` before Harness startup.
Stock OpenShell rejects Secret-backed environment projection; the
[OpenShell flow](openshell-sandbox-provisioning.md#3-validate-and-serialize-the-sandbox)
covers remaining limits and verification-only support.

### 5. Failures preserve useful outputs

`packages/occ/src/state/postgres-state.ts:provisioning`

Safe failures retry with a fresh claim/authorization, reusing completed resources.
Unresolved writes retain target/ownership evidence; expiry or not-found alone
does not permit redispatch. Exception: Configuration creates absent after 90 seconds
are [resent](configuration-driver.md#2-resolve-singleton-state-and-select-drivers) only if
fresh admission still permits the write. An expired Gateway import can inspect and settle
its recorded exact target, and compensate a confirmed but unrecorded Configuration.
It cannot start or resend a write or hand off a revision.
Only pre-record Configuration refusals roll back, deleting the written Configuration
or marking it for later cleanup.

Provisioning blocks conflicting edits and manual deployment. Stale workers
cannot hand off. Stop or Delete stages `openclaw.agents.provision.cancelled`
with cancellation if request audit is enabled or the claim has an audit
attempt ID. The event saves `workId` and available request and attempt IDs.

Agent deletion defers runtime credential removal for one lease without spending
attempts. It saves the receipt with deletion. Deploy, Agent update, and
runtime-credential requests return `409` until lease expiry, then settle
the effect. Namespace deletion waits for queued or running work and effects
without receipts. Credential Sources and completed Configurations remain.

Requests have no delete API; Agent deletion removes its requests. Agent-less requests
remain; for migration `0049` blockers, see [legacy bindings](../reference/settings/operations.md#clear-legacy-managed-pat-bindings-before-0049).

## Debugging and Verification

- The settled-receipt expiry case in `tests/integration/postgres-agent-provisioning-import.test.ts`
  checks the interval after the Driver write and its OCC receipt, but before the Configuration
  row exists. In that interval expiry permits cleanup of the exact document, not a new
  Configuration, Agent or revision. This differs from losing the Driver reply before settlement.

- Only the initiator can poll `data.provisioning.url` (`GET /namespaces/:namespaceId/agents/provision/:workId`). Before handoff, POST an empty body to that URL plus `/retry`. Match request IDs in `agent_provisioning.compute_refused` and `worker.completed`.
- Status skips repository, Plugin, image, Compute and Harness admission checks. For Source-backed jobs, it checks the ready Namespace Source, TokenService owner, selected Sandbox and exact caller and existing Agent grants. Retry revalidates the plan, including Agent repositories before lifecycle checks. Readable jobs can fail retry.
- Deleted Sources or ServiceAccounts on failed jobs give `409` on status and retry. Changed Driver IDs or Sandbox containment can give `503`. Configuration refusals name caller-owned settings without values. Other Compute errors use fixed text. Worker refusal gives `PROVISIONING_REJECTED` after write inspection. Unobservable writes still retry. Kubernetes requires explicit `dedicated`; omission selects `embedded`.
- Inspect `worker.completed`, `worker.error` and the `agent_provisioning` work metric. PostgreSQL job state lives in `occ.controller_work` and `occ.agent_provisioning_work`.
- Use `tests/integration/postgres-agent-provisioning.test.ts` for persisted admission, deduplication, safe retry, retained outputs and authorization behavior.
- Use Console browser coverage for channel Source selection before provisioning, reference reuse after failure and job-to-deployment navigation. The disposable Kubernetes fixture proves actual Driver handoff, not native enrollment, model execution or Slack replies.

## Related docs

- [Console creation and API example](../reference/console/create-and-deploy.md)
- [Controller worker and durable reconciliation](controller-worker.md)
- [Configuration Driver flow](configuration-driver.md)
- [Secret storage and delivery](secret-storage-and-delivery.md)
- [Workspace files](workspace-files.md)
- [Asynchronous Agent provisioning spec](../../specs/plans/35-agent-provisioning.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-28 17:03: Trace the settled Configuration receipt expiry case. (authoring-run/b1309d7b-04d7-499d-a8c7-f7a4aa81fdcb - 7ca91072a8e731bd308568e39e107e53a1c390e4)
- 2026-12-28 16:13: Distinguish settlement and cleanup of a dispatched write from admission of an expired import retry. (authoring-run/180af328-4a9c-4b24-b699-00b11ef5799e - dbeca9fdd9c37af61013c8824d6cc548f7304d8b)
- 2026-12-28 07:56: Condense credential admission and deployment handoff guidance. (authoring-run/bd749733-0fdf-4f4b-9ced-ceaed28d6615 - a5e3205ac117c07252511aa1e901bc5de56ad8ea)
- 2026-12-28 06:58: Trace the Gateway import hold and receipt checks (authoring-run/bb3c9345-6aa2-4bbe-be89-1deee502484e - 7207df2f88ef0364f4993170782072587ea5bb0a)

- 2026-12-14 16:56: Trace member admission and account checks (authoring-run/737fd42c-3785-4f6d-8921-3e4e752452ed - 1e6edef875094278f2e2ad7dc068fefe2d8d31f9)
- 2026-12-11 11:24: Trace the Worker model grant. (authoring-run/3b0b597a-5e5d-472f-acf6-3f9cf1e5c2a8 - 075de117df3b85c8091acf4089e3f297dfc7e7d7)
- 2026-12-11 01:38: Trace Source grants during Agent creation. (authoring-run/ec034774-297a-408d-afc7-f574ad81d74a - 3db1e6e04ed8b4e1f3d4792da295e3f191b3504e)
- 2026-12-10 16:38: Clarify when Slack Source creation holds navigation. (authoring-run/60329860-9d80-4706-9de8-dcbf76b589c3 - 066513055089a6f5f3123afedfd881fd00e3934d)
- 2026-12-08 02:28: Trace the deployment choice through guided creation and Worker startup. (authoring-run/ff33f2e8-13a8-49f2-97a2-9e7942dab616 - d57d8c537529bd9d7f59d4e4a571eff210ca80c8)
- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)
- 2026-12-05 05:40: Trace model Source selection, the draft decision and retry after Source deletion. (authoring-run/4f6c8999-e011-45e6-b783-bd3bf0d624ad - 88d2605f75f97a7df82fa0d3e09a9ffd4bd655c8)

- 2026-12-02 19:57: Include both Gateway Source owners in Slack validation. (authoring-run/2223a603-f90c-4a96-b565-5433a4d4fb6a - 7d7b1952e62c86c89c06827361c3d8fbf1bd0699)
- 2026-11-26 17:31: Trace guided dedicated model Source admission and the Worker handoff. (authoring-run/df278eec-7f07-446e-a801-052ffa4e5fda - 972a23356848ff30bc40eaa375536eb1424eddca)
- 2026-11-26 23:36: Trace Slack enrollment failures. (authoring-run/3897c8a4-2327-47c6-a552-30b5e7ed61c2 - 0978257f991a04b699ce411820326119c09be20a)
- 2026-11-26 15:03: Trace inline Slack Source enrollment. (authoring-run/b01217a9-df42-4b2b-9110-e266330732d6 - 95d045c383baa1eb4bac2677ff4f5067e361ee45)
- 2026-11-26 10:14: Replace Slack Namespace Secret selection and Channel validation with Source bindings. (authoring-run/289d45aa-7fc1-43db-bc12-472d3ac827c5 - a4ca743d6a6be2bdeb50bad94cd6718e91a4239d)
- 2026-11-26 08:44: Trace Slack Channel validation through qualified OCC-owned Gateway Sources and the existing Secret path. (authoring-run/289d45aa-7fc1-43db-bc12-472d3ac827c5 - 5ce532c9533b8f14aabb245f4dd979c2449ec23f)
- 2026-11-22 10:05: Clarify the current guided managed-credential provisioning gap. (authoring-run/826943be-2c00-410c-8d78-b6eff00ea692 - 591f2311aa59379852d9ad57547ad00ba9b9091d)
- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
- 2026-11-13 16:01: Clarify provisioning audit. (authoring-run/6f9b8960-1432-46e9-97af-330142c01422 - e3e113d4111af1e467f10db2c6eef8e8d10a5b48)

- 2026-11-13 12:50: Recheck provisioning authority and Secret ownership before provider use. (authoring-run/01a1d4f7-afbf-7f20-8109-a5f81d8b7d5b - a056cbd25)

- 2026-11-12 14:06: Record provisioning cancellation. (authoring-run/b3f389f0-d5ed-434d-930a-11b1f97eef2d - 8658496ea654b960bebabca40d18c7d71994db50)

- 2026-11-12 07:02: Verify Kubernetes credentials after creation. (authoring-run/388069bb-c78c-4541-98c1-3ed46dc565ec - 25608d82659d7094e267a8dd106b728a5ccaca7b)

- 2026-11-10 23:12: Explain how the deployment summary shows a recorded wait at handoff. (authoring-run/8df1087c-23a7-43b9-8a29-537fd34e2d6e - cdd1e754e36d)

- 2026-11-10 19:32: Explain when Create opens the first deployment and how it follows the job if the deployment read fails. (authoring-run/a1d8ded8-9b07-4489-a86a-3cf43cf3891b - fb0fb0f46331)

- 2026-11-04 16:38: Explain how Create Agent handles malformed provisioning IDs and error messages. (authoring-run/03df9caf-3a28-496d-bb70-f5b0d838a028 - fe3f13a48d54e3ad3a0dc872f6e5313c783c1ed0)

- 2026-11-03 20:51: Document the selected repository policy during queued provisioning and the ordering of Configuration writes. (authoring-run/e4018630-07e7-4296-a60f-d51180ca700d - 43485a276ad6891f42ba7e0016ba8d0b3f574ae4)

- 2026-10-30 07:41: Omit admission-only Gateway catalog lookup from source-backed provisioning status; retain ownership and grant checks. (authoring-run/6e73ff4f-8905-4066-a81d-d629e40296e7 - 429951edfc002c1c6ef98970696e655e03ba3ec7)

- 2026-10-29 19:27: Use the resolved credential source type for Harness admission. (authoring-run/c2280447-76aa-4fbf-8243-bc452c961d6d - d19e41caf)

- 2026-10-29: Keep saved provisioning status readable after repository policy changes. Retry still checks current policy.

- 2026-10-27 01:52: Preserve current provisioning lifecycle while integrating required human scope headers. (authoring-run/7761d6fc-94f3-45f2-96c0-171d284aa937 - d56aaf212)
- 2026-10-25 16:40: Require human ingress scope headers and preserve current provisioning checks while rebasing. (authoring-run/7761d6fc-94f3-45f2-96c0-171d284aa937 - e1c6288c28b8dcc62926e44ba43f8edd945dfcd1)

- 2026-10-25: Name Slack's whole `${NAME}` token reading; move older entries to the history page. (finding 2512)
- 2026-10-25: Check Configuration rules before channel credentials. (finding 2506)

- 2026-10-21 13:21: Validate native identity grants before rollout and clarify external human ingress; accompanying local changes. (authoring-run/aba975bf-8e97-4c9d-9e34-dc2c9c79d591 - 4accde87c)

- 2026-10-20 14:57: Preserve human Gateway identities and reject malformed or automatic administrator grants; consolidate PR #2596 history. (PR #3049 - fd73e091f)

- 2026-10-25: Refuse a taken Agent name at admission. (finding 2420)
- 2026-10-25 03:30: Check a Secret binding's placement before the Compute plan check; Console runs the preflight first. (fix-postland-1025b - 2b1f510594)

- 2026-10-17: Bound optional deployment details to the provisioning poll interval. (PR #2685)

- 2026-10-14: Merge current contracts with native provisioning and retained-workspace preparation. (Codex/01a13654-be66-7741-b54f-f8ae80f2d496)

- 2026-10-15 07:00: A later attempt retries a failed unrecorded-Configuration delete. (fix-1399)
- 2026-10-15 06:30: Refused provisioning deletes its unrecorded Configuration. (fix-1395)
- 2026-10-14 23:59: Name the Stop or deletion that cancelled provisioning. (fix-1375-1377)
- 2026-10-14 20:21: Name a stopped initial deployment without changing its failed and non-retryable outcome. (authoring-run/b98d803a-436a-4437-84af-01be278a6460 - 8642bef0e3a39ff73459ef9e96a3404084135837)

[Agent provisioning documentation history](agent-provisioning/history.md) preserves the older dated entries.
