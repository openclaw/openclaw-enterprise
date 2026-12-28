---
created: "2026-09-23"
updated: "2026-12-28"
last_updated_session: "authoring-run/bb3c9345-6aa2-4bbe-be89-1deee502484e"
---

# Agent provisioning flow

## Overview

Console selects Slack Credential Sources and model authentication, then submits Configuration, credential references, and retained Preset bindings. OCC queues setup without placeholders. The worker creates Configuration and Agent and submits deployment for admission. Its handle tracks activation or failure; later deployments use separate handles.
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

On a supported Dedicated Installation, Console can provision an Agent with
a model Source selected in a Preset, picked from Credentials or created during
setup. The request names that Source in `harnessAuth`. Scoped repositories and
additional Agent Source bindings require a draft. If Agent setup fails after
enrollment, the Source remains available in Credentials.

Slack accepts a ready static Source. Creating one in the Source dialog requires Namespace
Source `create` and holds navigation. Check Credentials after an uncertain
result or conflict before retrying. Apply sets `Configuration.secretBindings`.
Saving requires exact Source `operate`.

Create Agent sends Configuration, credential references, Agent options and
repository access profiles. Retry reuses the same request ID and inputs.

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

For Gateway import, the request identifies a preview rather than supplying configuration or
storage information. An exact replay uses the original work record, not temporary storage.
A new Apply requires a matching owner-scoped preview and selection from protected storage;
the shipped Drivers cannot supply one. It does not fall back to ordinary provisioning.

The `202` response contains `data.provisioning`, with the work ID and status URL. Public progress exposes result IDs and safe errors without input values or backend credentials.

### 3. The worker creates resources and credentials

`packages/occ/src/agent-provisioning-worker.ts:processAgentProvisioning`

Before effects and commits, `fenceAgentProvisioning` checks the claim, Namespace readiness and requester permissions. It holds the account through commit. A disabled account stops further work.
Retries reuse completed outputs. The worker saves the inline Configuration and bindings,
creates a stopped Agent and records authentication, provider, plugin, repository and
workspace selections. It grants the Agent's service principal access to the planned Sources
under the Source locks from the same claim check.

The bundled worker uses Installation repository policy for saved selections and first deployment. A programmatic controller without this binding uses its registered repository Driver. After checking the claim and Namespace readiness, the worker checks saved selections. A refusal prevents Agent and revision creation. If the Configuration Driver already wrote the Configuration, normal recovery rules apply.

Compute prepares runtime credentials without loopback HTTP. Kubernetes
`apps/controller/src/drivers/compute/kubernetes/index.ts:provisionAgentRuntimeCredentials` confirms complete owned Secrets after
create-only provisioning. Failure retains them and blocks configured success or
first revision admission.
`kubernetesGatewayConfigurationDocument` defaults to machine-only trusted-proxy
administration and preserves human identities/scopes. Provisioning and
deploy admission reject an invalid `allowUsers` or malformed `deviceAutoApprove` (Configuration
save also refuses both), unknown or padded operator scopes, blank or padded identity keys,
grants for identities outside `allowUsers`, malformed `requiredHeaders`, and human
admission with admin device scopes, including whitespace; human allowlists render
`x-openclaw-scopes` as required. With private status, `validateConfiguration`
also refuses a Codex Configuration without `gateway.auth.password`, which the
workspace node check signs in with. These refusals precede workload replacement.
Human ingress and its network policy remain operator-managed; no OCE human
account is required. See [Gateway authentication](../reference/drivers/kubernetes-compute/gateway-authentication.md).
Provisioning supplies no Gateway token or trust override; losing its claim cancels
Kubernetes Configuration requests.

### 4. Deployment becomes the lifecycle owner

`packages/occ/src/agent-provisioning-worker.ts:observeProvisioningDeployment`

Handoff records the first revision in its Read Committed admission transaction.
Provisioning waits without using attempts. On success, PostgreSQL
marks provisioning `succeeded`.
If the claim has an audit attempt ID, State stages `openclaw.controller_work.completed`
for [delivery after commit](audit-ledger.md).

For an import, `guardAgentProvisioning` reserves the Agent for its provisioning claim.
An ordinary deployment, another first-deployment request, a cancellation, or a failed restore
cannot release it. The worker looks up the restore by Agent before preparation and activation
(`apps/controller/src/worker/revision-inputs.ts:revisionInitialState`). Only the matching first
revision carries the restore reference. To release the hold, provisioning checks the two
[storage receipts](../reference/drivers/compute.md#interface) with Compute and confirms
the same revision is still active before it commits success.

The job reports the wait, success, or a safe deployment error. During rollout,
Stop gives `REVISION_STOPPED`. Stop or Delete before handoff gives
`PROVISIONING_CANCELLED` with its action. Agent and revision IDs survive restart.

Create Agent (`apps/controller/src/console/agents/create.mts:waitForProvisioning`) polls the job.
When a pending job names its Agent and first revision, Create gives the deployment read one
second to finish. If it succeeds, Create stops polling and opens that revision's Deployment tab
for progress, Stop, and recovery. A 403 or 404 keeps Create on the job with generic status and
ends deployment checks for this attempt. If the read is unavailable or times out, Create shows
any wait reported by the job and checks the deployment again on the next poll. A 401 sends the
caller to sign in again. If Create sees job success before opening Deployment, it opens Configuration.

The **Latest visible deployment** summary shows the version's recorded wait, even with Deployment
details folded. A temporary read failure labels a retained wait as last recorded. A refused read
clears it.

Admission, status, and retry report the stored client `requestId`.
If absent or different, Create keeps the original request and any confirmed job.
`meta.requestId` identifies each HTTP request. Leaving stops polling, not provisioning.
If Create sees that a newer deployment took over, it explains what happened without a retry
or a link. The job identifies only the deployment that ended. For a failure, follow the linked
version's recovery guidance. After a Stop, deploy when ready.
Reconciliation owns startup and activation; later versions use Deploy.

Console parses each reply in
`apps/controller/src/console/agents/provisioning-job.mts:provisioningJob` before
`apps/controller/src/console/agents/create.mts:submitProvisioningAttempt` selects
recovery. A malformed present `agentId` or `revisionId` makes even a terminal
`failed` reply unknown. The form keeps the accepted job URL and original request,
disables Create, and offers Retry without a recovery link. Retry posts to the same
job's `/retry`. `packages/occ/src/agent-provisioning-requests.ts:retryAgentProvisioning` refuses a changed
Agent lifecycle or an existing deployment handoff with `409`. After refusal during
unknown-outcome recovery, the form enables a resend of the original request ID.

With valid IDs, a failure whose message is absent or not a nonempty string stays
confirmed. `ProvisioningFailure` uses “Provisioning did not complete.” while keeping
the failure code and any applicable recovery link. For a confirmed failure with a linked
version, follow its [recovery guidance](../reference/console/create-and-deploy.md).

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
are [resent](configuration-driver.md#2-resolve-singleton-state-and-select-drivers).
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

- Only the initiator can poll `data.provisioning.url` (`GET /namespaces/:namespaceId/agents/provision/:workId`). For a pre-handoff retry, POST an empty body to that URL plus `/retry`. Retry revalidates the plan. Match request IDs in `agent_provisioning.compute_refused` and `worker.completed`.
- Status skips write-admission checks for repository selections, Plugin policy, runtime-image support, Compute planning and Harness compatibility. For a stored Source-backed job, it checks the caller's exact Source grant, a ready Source in the same Namespace, its TokenService owner and the selected Sandbox. If the Agent exists, status also checks its exact Source grant. Retry rechecks that Agent's repository selections before lifecycle checks and can refuse a readable job.
- If a failed job's Credential Source or ServiceAccount was deleted, status and retry return `409`. Changed Driver IDs or Sandbox containment can give `503`. Caller-owned Configuration refusals name the setting without its value. Other Compute refusals use fixed public text. A worker refusal fails that attempt with `PROVISIONING_REJECTED` after inspecting earlier unsettled writes. An unobservable write still retries. Kubernetes provisioning requires explicit `dedicated`, because omission defaults to `embedded`.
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
