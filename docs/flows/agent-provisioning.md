---
created: "2026-09-23"
updated: "2026-12-30"
last_updated_session: authoring-run/21658a21-8c77-4b7b-bedd-e12eac5642a3
---

# Agent provisioning flow

## Overview

OCC queues the Console request without creating placeholders. One job tracks setup through the first deployment; later deployments have separate handles.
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

On supported Dedicated Installations, `harnessAuth` names the model Source from a Preset, Credentials or setup. Setup failure leaves enrolled Sources in Credentials. Scoped repositories and additional Agent Source bindings require a draft.

Creating a Slack Source requires Namespace Source `create` and holds navigation. After uncertainty or conflict, check Credentials before retrying. Apply sets `Configuration.secretBindings`; saving requires exact Source `operate`.

Create sends Configuration, credential references, Preset bindings, Agent options and repository access profiles. Retry reuses the request ID and inputs.

Drafts save the Configuration and Agent. Deployment checks Source access. OCC-managed transactional Native IAM can add missing exact Agent grants; otherwise selected IAM must authorize the Agent. Credential-access retry retains the Agent but cannot grant Slack Source access.

### 2. OCC admits one job

`packages/occ/src/agent-provisioning-requests.ts:provisionAgent`

[OCC checks](../../packages/occ/src/agent-credential-delivery.ts) [development mode](../reference/agents/deployment.md#development-mode). Guided creation saves the choice in the plan; retries must match. New deployments default to off. The worker checks each launch or repair before fetching credentials or stopping a predecessor. Stop and cleanup remain available.

`apps/controller/src/http/agents.ts:createAgentHandlers` uses the route Namespace and stages the audit event in the controller transaction.

`packages/occ/src/agent-provisioning-requests.ts:authorizeProvisioningRequest` checks Agent and Configuration `create` in the Namespace. Setting `gatewayManagedMode` to `false` also requires Installation `administer`, including on status, retry and worker checks of the saved plan. OCC validates the Configuration,
workspace, execution mode and Harness authentication. It rejects cross-Namespace
references and missing or `runtime` authentication. A taken Agent name returns
`409`.

Before Channel calls or writes, `validateProvisioningModel` checks routing. API and [worker](../../apps/controller/src/worker.ts) use Box’s `agentModelGrant` for the whole Agent. Template edits can block work, not status. Replay rechecks grants.
[Deployment admission](credential-source-lifecycle.md#3-bind-and-admit-an-agent-revision)
rechecks the saved Agent before delivery.

Configuration checks precede Channel validation. Each Slack app or bot token needs a ready static [Gateway Source](../reference/drivers/kubernetes-compute/gateway-credentials.md) and the caller's exact `operate` permission. After TokenService resolves it, OCC rechecks provisioning authority, Source ownership and delivery support. The Slack Driver checks roles and authenticates bot tokens. Credential versions remain unpinned; queued work does not revalidate Slack credentials.

OCC checks Namespace repository selections. Admission and retry refuse undeliverable bindings, including Sandbox repositories, with `409` ([Compute admission](../reference/drivers/compute-admission.md)). Before staging workspace files, Compute calls the selected Sandbox’s `validateWorkspaceSetup` or refuses unsupported placement. Deployment checks Harness topology.

OCC stores the request fingerprint and queues provisioning. Reusing an actor’s request ID in its Namespace with changed inputs conflicts.

Under the Namespace lock, Apply checks committed work before selection and after refusal. Authorized replay returns its handle without staging or write capabilities. New choices require the reviewed destination.

At [consumption](../../packages/occ/src/state/postgres-provisioning.ts), OCC rechecks the locked Source and Drivers. PostgreSQL checks both deadlines and commits the job with its preview reference. Lost or changed destinations need a new preview and request ID. Bundled Compute cannot perform protected selection.

`202`: `data.provisioning` contains the work ID and status URL. Progress excludes input values and backend credentials.

### 3. The worker creates resources and credentials

`packages/occ/src/agent-provisioning-worker.ts:processAgentProvisioning`

Before effects and commits, `fenceAgentProvisioning` checks the claim, Namespace readiness and requester permissions, holding the account through commit. Disabling the account stops further work.
The worker saves the inline Configuration and bindings, creates a stopped Agent and records authentication, provider, plugin, repository and workspace selections. With the same claim's Source locks, it grants the Agent's service principal access to planned Sources.

After claim and Namespace checks, the worker rechecks repository selections against Installation policy, including at first deployment. Programmatic controllers without this binding use their registered repository Driver. Refusal blocks new Agents and revisions; earlier Configuration writes remain recoverable.

Compute prepares credentials without loopback HTTP. Kubernetes
`apps/controller/src/drivers/compute/kubernetes/index.ts:provisionAgentRuntimeCredentials`
verifies complete, owned Secrets after create-only provisioning. Failure keeps Secrets and blocks configured success or first revision admission. Claim loss cancels Kubernetes Configuration requests.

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

Handoff records the first revision in a Read Committed admission transaction. Reconciliation starts and activates it; provisioning waits without spending attempts. On success PostgreSQL marks provisioning `succeeded`. With a claim audit attempt ID, State stages `openclaw.controller_work.completed` for [delivery after commit](audit-ledger.md).

Imports hold the Agent for the original claim. Forward provisioning and first-revision dispatch compare the consumed preview’s commitment with the current Source and installed Sandbox registration. Missing or changed evidence refuses writes, not exact replay or owned cleanup. Only revision 1 carries the restore reference. Release requires an active revision and both [storage receipts](../reference/drivers/compute.md#interface).

Job status shows wait, success or a safe deployment error. Stop during rollout gives `REVISION_STOPPED`; Stop or Delete before handoff gives `PROVISIONING_CANCELLED` with its action. Agent and revision IDs survive restart.

`apps/controller/src/console/agents/create.mts:waitForProvisioning` polls the job. With Agent and revision IDs on a pending job, Create allows one second to read Deployment:

- Success: stop polling and open that revision's Deployment tab for progress, Stop and recovery.
- 403 or 404: show generic job status; stop deployment checks for this attempt.
- Unavailable or timed out: show the job's reported wait and retry the read next poll.
- 401: prompt for sign-in.

Success before tab handoff opens Configuration. Leaving stops polling, not provisioning. If a newer deployment supersedes this one, Create stays open without retry or link. **Latest visible deployment** shows the wait even when folded. Temporary read failure marks it last recorded; refusal clears it.

Admission, status and retry return the stored client `requestId`, not HTTP `meta.requestId`. `apps/controller/src/console/agents/provisioning-job.mts:provisioningJob` parses replies for `apps/controller/src/console/agents/create.mts:submitProvisioningAttempt`. Missing or changed client IDs preserve the request and confirmed job. Malformed present `agentId` or `revisionId` makes even `failed` uncertain: Create keeps the request and job URL, disables Create and offers `/retry` without a recovery link. If retry refuses an unknown outcome, resend the original request ID.

`packages/occ/src/agent-provisioning-requests.ts:retryAgentProvisioning` rejects forward retry after lifecycle changes, handoff or import expiry. During backoff, the initiator can authorize cleanup of a confirmed reservation without resetting attempts or making work due. Duplicate requests keep the grant. If a worker holds the claim, retry after the attempt finishes. An expired import can requeue only for Configuration inspection or cleanup. Otherwise, retry returns `409` with the [expiry instructions](../reference/agents.md#supported-operations).

With valid IDs but a missing, empty or non-string failure message, `ProvisioningFailure` shows “Provisioning did not complete.” and keeps the code and applicable [version recovery link](../reference/console/create-and-deploy.md#create-an-agent). After Stop, deploy when ready.

For Dedicated OpenClaw, `packages/occ/src/agent-harness-topology.ts:requireDedicatedNativeSupport` requires native worker support and all required Sandbox Driver containment facets. The pinned runtime declares native support; custom images require an operator declaration in [Installation startup configuration](../reference/configuration.md#installation-startup-configuration).
Admission does not prove workload delivery. Sandbox receives the setup identity and Secret
reference through `HarnessWorkloadRequirements.workspaceSetup`; OpenShell runs
[workspace initialization](workspace-files.md#2-deployment-initializes-storage-before-execution)
through `ExecSandbox` before Harness startup.
Stock OpenShell rejects Secret-backed environment projection; the
[OpenShell flow](openshell-sandbox-provisioning.md#3-validate-and-serialize-the-sandbox)
covers remaining limits and verification-only support.

### 5. Failures preserve useful outputs

`packages/occ/src/state/postgres-state.ts:provisioning`

Retries of safe failures reuse completed resources with fresh claims and authorization. Unresolved writes retain target and owner evidence. Neither expiry nor absence permits redispatch, except for ordinary Configuration creates: if absent after 90 seconds, they are [resent](configuration-driver.md#2-resolve-singleton-state-and-select-drivers) only with fresh admission.

An expired Gateway import can inspect and settle its exact recorded target or compensate a confirmed but unrecorded Configuration. It cannot start or resend a write or hand off a revision. If Compute cannot be resolved, lacks a status operation or cannot confirm transport, the worker checks the deadline on the database clock under its claim. After expiry it fails the import with retained-Agent guidance, keeping the unresolved target and owner. Absence is not a receipt; positive inspection can record the original receipt.

For imports, [the selected Configuration Driver](../reference/drivers/configuration.md) owns dispatch evidence. Before calling it, OCC pins the Driver and original operation to the job. Only that live sender can confirm non-dispatch. Never resend a create after a lost reply, unconfirmed reservation or missing object. Positive inspection returns an opaque, bounded receipt. OCC records it and marks cleanup before asking the same Driver to delete only the unchanged document. Failed deletion retains the receipt. Namespace deletion waits for the owner to confirm deletion or authoritative absence with the receipt. Changed targets, missing owners and legacy writes without evidence stay held. If the original sender confirms an empty reservation and never sent the document, its receipt permits only conditional cleanup on authorized retry. Status and exact replay hide private receipts.

Provisioning blocks conflicting edits and manual deployment. Stale workers
cannot hand off. Stop or Delete stages `openclaw.agents.provision.cancelled` with cancellation if request audit is enabled or the claim has an audit attempt ID. It records `workId` and available request and attempt IDs.

Agent deletion defers runtime credential removal one lease without spending attempts and saves the receipt with deletion. Deploy, Agent update and runtime-credential requests return `409` until lease expiry, then settle the effect. Namespace deletion waits for queued or running work and effects
without receipts. Credential Sources and completed Configurations remain.

Requests have no delete API; Agent deletion removes its requests. Agent-less requests remain; for migration `0049` blockers, see [legacy bindings](../reference/settings/operations.md#clear-legacy-managed-pat-bindings-before-0049).

## Debugging and Verification

- [Import recovery cases](../../tests/integration/postgres-agent-provisioning-import-recovery.test.ts) cover Apply expiry, exact replay and Configuration cleanup.
- Only the initiator can poll `data.provisioning.url` (`GET /namespaces/:namespaceId/agents/provision/:workId`). Before handoff, POST an empty body to its `/retry` URL. Match request IDs in `agent_provisioning.compute_refused` and `worker.completed`.
- Configuration compensation rechecks the initiator, Namespace, transactional IAM, selected Driver and live claim. It reads no staging or Sources.
- Status skips repository, Plugin, image, Compute and Harness admission checks. For Source-backed jobs, it checks the ready Namespace Source, TokenService owner, selected Sandbox and exact caller and existing Agent grants. Forward retry revalidates the plan, including Agent repositories before lifecycle checks.
- After Source retirement, the initiator can read or replay cleanup-only imports. When the [worker](../../packages/occ/src/agent-provisioning-worker.ts) records permanent deadline rejection with no Configuration effect to recover, GET and exact replay return the saved failure. Retry checks lifecycle and returns expiry without requeueing. These operations check current grants and Driver identities, not Compute admission, Sandbox provisioning, IAM policy writes or completed Configuration cleanup. Before any write, OCC checks grants on saved Source references even after retirement. A retained Agent still needs its Source grant.
- Other failed jobs report deleted Sources or ServiceAccounts (`409`); changed Driver identities can give `503`. Configuration refusals name caller-owned settings without values. Other Compute failures use fixed text. Worker refusal gives `PROVISIONING_REJECTED` after write inspection. Kubernetes requires explicit `dedicated`; omission selects `embedded`.
- Inspect `worker.completed`, `worker.error`, the `agent_provisioning` work metric and PostgreSQL job state (`occ.controller_work`, `occ.agent_provisioning_work`).
- `tests/integration/postgres-agent-provisioning.test.ts` covers persisted admission, deduplication, safe retry, retained outputs and authorization.
- Console tests cover channel Source selection, reuse after failure and deployment navigation. The Kubernetes fixture proves Driver handoff, not native enrollment, model execution or Slack replies.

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

- 2026-12-30 20:44: Separate committed Gateway replay from write admission. (authoring-run/21658a21-8c77-4b7b-bedd-e12eac5642a3 - 70814612)

- 2026-12-30 18:05: Trace the consumed destination through worker dispatch. (authoring-run/7f26019b-5e37-406b-8697-aa50a4e7361a - 75ef6c07)

- 2026-12-29 08:08: Separate terminal expiry reads from write admission. (authoring-run/478a5f89-04ce-4cf7-ac61-c51b3d09fcf6 - 10da5b7f0b2e8eb02b2850f4b1414b131143f9d1)

- 2026-12-29 07:21: Trace destination checks before selection and consumption. (authoring-run/910a1a1b-cc53-43f7-8994-122ecc4d8b62 - 4a825400ead747c3da7f14a4baf7150952751ffb)

- 2026-12-29 06:41: Distinguish expired Apply from correctable choices and trace terminal deadline reads. (authoring-run/c1276a2f-cf6a-4f2d-b069-84ea1fef9fd1 - 25bbfd8c2c40da64cb5f601c45cf77b8046d0d0f)

- 2026-12-29 05:02: Trace retry refusal after terminal import expiry. (authoring-run/25c9e288-1263-4211-93b9-ff8d325c22da - b1bdf31886970b740324ff54ec125190578d5029)

- 2026-12-29 03:41: Describe terminal reads for jobs without a deadline marker. (authoring-run/9c7f6b70-442f-4bc6-bec1-98fac81f9b34 - 062c04430b8b20db9601cc73c2db4f3c8fe10d99)

- 2026-12-29 03:36: Clarify refused selections and reads after transport expiry. (authoring-run/8664614b-3cb3-42ec-9126-c576f4c9600c - 062c04430b8b20db9601cc73c2db4f3c8fe10d99)

- 2026-12-29 02:37: Condense the provisioning trace and recovery guidance. (authoring-run/2f4ab58a-26b8-4968-9298-c31c51a34588 - 1a57157b6fa70f4cfa7f1a69930f4ef29f04f236)

- 2026-12-29 02:23: Trace terminal status and replay before the first write and expiry when Compute cannot inspect transport. (authoring-run/d1c4c2fe-7c2f-46cb-a63f-bc50352f1bc3 - b6d5c5d3d69439bd5276f4a9ab684184b9761c6e)

- 2026-12-29 00:50: Explain cleanup authorization during backoff and unobserved transport after expiry. (authoring-run/02be2e21-33e6-4ca6-9d4e-8d26f3dff58a - 7db40130af37cf90466b6735efd2c9cf211dc2cc)

- 2026-12-28 21:49: Document reserved-only compensation and read-only recovery after Source retirement. (authoring-run/82d78145-15f4-4aa1-a7e3-21c51c9cae3e - b8fb883d5c1d2ce661b507fe447e8b0c46724f59)

- 2026-12-28 19:09: Explain provider-owned import receipts, expiry and cleanup-only retry. (authoring-run/29d4c24f-56de-4360-8d73-73e0e1b55842 - 3c40a2b8035c28f49a831177b58388868f182b5c)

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

[Agent provisioning documentation history](agent-provisioning/history.md) preserves the older dated entries.
