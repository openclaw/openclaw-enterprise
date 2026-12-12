# Agents

An Agent is a named workload with its own identity, revision history, and gateway in one [Namespace](namespaces.md). Its permissions do not cross Namespaces.

A [Preset](presets.md) supplies draft launch settings.

[Set up an OpenShell Codex Agent](../guides/deploy/local-setup.md), choose
[Compute](../guides/topics/agent-compute.md), manage
[versions](../guides/topics/agent-revisions.md), or
[troubleshoot deployment](../guides/topics/agent-troubleshoot.md).

Creation saves the identity and exact Namespace-owned Configuration with `active` status and `stopped` desired runtime state. Authorized [deployment](#identity-and-deployment) creates the first revision and starts the workload.

## Supported operations

Operations beneath `/namespaces/:namespaceId/agents` return `201` for creation,
`200` for reads/updates, and `202` for deployment, stop, or deletion. Deployment
returns the saved `AgentRevision`. For an active Agent, Stop sets
`desiredRuntimeState` to `stopped`. Lists require each Agent's exact `read`.
See [API schemas, envelopes, and permissions](api.md).

An Agent can select a [Gateway channel Network proxy](agents/network-proxy.md) for its next deployment.

Responses include immutable `servicePrincipalId` for
[Namespace IAM bindings](authorization.md#manage-namespace-policy). Do not derive
it from the Agent ID; create/update reject caller-supplied values.

Creation body:

```json
{
  "name": "ticket-triage",
  "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000",
  "executionMode": "dedicated",
  "backendId": null
}
```

Creation requires a `provisioning` or `ready` Namespace, a same-Namespace
Configuration with `kind: "agent"`, Namespace Agent `create`, and exact
Configuration `read`. See [Harness authentication](#harness-authentication)
for credential permissions and [authorization](authorization.md) for grants.

### Unreadable saved settings

Agent list/detail and revision detail GETs omit unreadable saved settings
without defaults, keep readable metadata and siblings, and add
`configurationReadError` with `code: "SAVED_CONFIGURATION_UNREADABLE"` and the
affected `field`. Revision summaries have no error field: they preserve the recorded
Harness identity, version and mode, omitting overrides or resolved configuration
when those settings were not recorded. Opening such a revision returns the
metadata-only detail response. Authorization and strict mutation/runtime validation
are unchanged; query failures still fail requests. See the
[Console warning](../guides/console/agent-details.md#unreadable-saved-settings).

## Deployment status

The `deploymentId` is the saved AgentRevision ID from
`POST /namespaces/:namespaceId/agents/:agentId/deploy`. A `202` confirms that OCC
saved and queued the version. It does not confirm workload readiness. Poll with:

```text
GET /namespaces/:namespaceId/agents/:agentId/deployments/:deploymentId
```

This requires exact AgentRevision `read`, not Agent `operate`.
Responses include `deploymentId`, `namespaceId`, `agentId`, `status`, nullable
`error`, plugin `warnings`, nullable `progress`, and nullable `cleanup`.

- `queued`: not claimed yet.
- `running`: claimed, no result yet, also between attempts.
- `succeeded`: original work activated the version or found it already selected.
- `failed`: terminal failure or completion without activation.

Pending `progress.lastAttempt` contains the latest exact-work result's
allowlisted `code`, fixed `message`, and `at`; repeated deferrals record once,
except [refused-candidate stops](agents/deployment.md#pending-deployment-progress).
Null means no bound evidence. Maintenance and cleanup
results are excluded. `progress.nextAttemptAt` is the earliest queued
eligibility, not a promised start; null while claimed. Terminal `progress`
is null. Results describe recorded checks, not runtime health.

`cleanup` reports recorded retirement and nonserving session disposal, not
Git expiry or finite removal. Precedence: failed, running, queued, succeeded;
`nextAttemptAt`: earliest queued eligibility, null when terminal. No applicable
record: null. Requeued disposal reports queued. Success is not clearance to replace the worker.

Deployment failure remains terminal. Terminal preparation errors retain
`error.data.preparation` under schema limits (identities, reasons, scheduling, exits, timestamps),
excluding raw output and credentials.

Errors have fixed codes, messages, and allowlisted `error.data`. Each message
names the cause and the next step. The console offers **Deploy again** only for
codes that a new deployment can clear, such as `DEPENDENCY_UNAVAILABLE` or
`EXECUTION_ADMISSION_UNAVAILABLE`. A version stored inconsistently
(`INVALID_TARGET`, `INVALID_REVISION_OWNER`, `INVALID_ADMITTED_REVISION`,
`INVALID_ACTIVE_REVISION`) has no runtime logs; ask an Installation administrator.
`CONVERGENCE_DEADLINE_EXCEEDED` data includes `timeoutMs` and optional
`runtimeFailure` (`component`, `check`, `checkedAt`, `code`) from that version
(unknown values read `UNRECOGNIZED`); missing evidence leaves the cause
unspecified. Held failures end deployment early:
`RUNTIME_AUTHENTICATION_FAILED` (startup authentication failed), `RUNTIME_CPU_STARVED`, `RUNTIME_MODEL_PROBE_TIMEOUT`,
`RUNTIME_MODEL_PROBE_FAILED`, `RUNTIME_LOGIN_FAILED`, `RUNTIME_STARTUP_FAILED`,
`RUNTIME_STATE_LOCK_UNVERIFIED` (check `gateway-state-lock`), or
`WORKSPACE_SETUP_REFUSED`; fix and redeploy. A dedicated gateway that refuses its
own CLI fails with
[`AGENT_GATEWAY_UNAUTHORIZED`](agents/deployment.md#pending-deployment-progress). `RUNTIME_MODEL_PROBE_FAILED` adds
[`runtimeFailure`](agents/deployment.md#model-check-failure-cause). Success can include [plugin warnings](agent-plugins.md#lifecycle)
with a closed code and `pluginId`.

Polling reads only persisted state. Terminal results survive runtime deletion
and controller restart; later deployments cannot rewrite them.

### Current runtime diagnostics

A bodyless `POST` to
`/namespaces/:namespaceId/agents/:agentId/deployments/:deploymentId/diagnostics`
requests fresh checks for the specified Agent revision ID. It requires Agent read and operate
plus AgentRevision read. It returns an Agent revision ID, observation time, and at
most 32 checks. Kubernetes reports held startup failures and probes Slack
configuration, authentication, and connectivity without sending. Missing Pods
can yield `unknown`. Unavailable Compute diagnostics return `503`. The call changes
no stored state and proves no model response. When OpenShell provisions the
Harness, Compute reports `unknown` for `agent` / `runtime-status`. Check the
separate `agent` / `sandbox` result if present. See deployment status and [Harness logs](../guides/topics/agent-troubleshoot.md#read-openshell-sandbox-and-supervisor-logs). See the [diagnostics flow](../flows/agent-deployment-diagnostics.md).

## Backend association

An Agent can reference one Installation-configured [experimental Backend](backends.md)
through `backendId`, a nullable reference returned on Agent and AgentRevision
responses. Create/PATCH omission, `null`, and ID validation follow the
[association rules](backends.md#agent-association-and-immutable-deployment);
no default is inferred.

The reference is independent of native model names and Harness selection.
OpenAI or Anthropic API keys and directly supplied service account tokens need
no Backend. The ChatGPT Backend and ServiceAccount Driver issue a PAT through
[the ServiceAccount lifecycle](service-accounts.md#account-and-credential-lifecycle).
The Agent selects the resulting Credential Source. Creating an Agent does not
create a provider account or issue a PAT.

## Harness authentication

`harnessAuth` selects how an Agent obtains model credentials. Creation
omission stores `null`; PATCH omission preserves the binding and explicit `null`
clears it. Deployment requires a valid binding.
Select a ready Credential Source in the Agent's Namespace. For example,
include these fields in the Agent request, replacing the example ID in both places.

```json
{
  "harnessAuth": {
    "method": "credential_source",
    "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000"
  },
  "credentialSources": [{ "sourceId": "cs_123e4567-e89b-42d3-a456-426614174000" }]
}
```

The Installation determines [how the Harness uses the credential](harness-execution.md#harness-authentication).
For direct startup, choose a static Source. Opt in to [development mode](agents/deployment.md#development-mode) on deployment.
Only Dedicated Codex accepts the `codex-pat` preset.

Personal [Codex OAuth device login](../guides/deploy/credential-lifecycle.md#use-a-personal-codex-login)
is **Experimental**. Bind the returned credential source with
`{ "method": "credential_source", "sourceId": "cs_…" }`.

For an OCC-issued ChatGPT ServiceAccount PAT, select the
[issued Credential Source](service-accounts.md#version-snapshots-and-credential-delivery).
A ServiceAccount reference in `harnessAuth` returns `409 RESOURCE_CONFLICT`.

**Development upgrade limitation:** migration `0049` rejects retained
`chatgpt_service_account` bindings in Agent drafts, any historical AgentRevision,
or provisioning plans, and rolls back without converting them. An authorized
operator can clear a retired binding held only in the editable Agent draft if the
installed pre-upgrade Controller supports that update. A retired binding in any
saved Agent revision or provisioning plan still blocks migration. For draft
bindings and requests that never created an Agent, see
[clear legacy bindings](settings/operations.md#clear-legacy-managed-pat-bindings-before-0049).

For managed Dedicated execution, select a compatible Sandbox and Credential Proxy.

If a deployment returns `409 RESOURCE_CONFLICT`, read the message.
If it explicitly refuses replacement of an active staged managed-credential
revision or replacement with a staged managed credential, complete
[Stop](#revision-guarded-stop) before deploying the replacement.
For other conflicts, follow the reported cause.

For SSH embedded OpenClaw, use `{ "method": "runtime" }`. The operator supplies
credentials in the protected host environment file; OCC neither reads nor
delivers them and performs no authentication or model probe, so readiness does
not prove model access. The snapshot records only the method, so host credential
changes can affect existing versions. Agent and Configuration authorization,
topology checks, and process readiness remain required; no credential-source
permission is needed. See
[SSH credentials](drivers/ssh-compute.md#credentials-and-supported-boundaries).

An update checks the caller's `credential_source:operate` permission on the
current and requested Sources. Deployment also requires the Agent's own
[Source grants](credential-sources.md#bind-a-source-to-an-agent). The Worker
rechecks ownership and grants. Each revision records its binding. Deploy
again to apply draft changes. Public responses omit credential values and
private storage addresses.

## Plugin selections

An Agent can own an optional `plugins` map keyed by Driver-qualified ID,
such as `codex-plugin:linear@openai-curated-remote`. Omission at creation enables no
plugins. PATCH omission preserves the saved plugin map, `{}` clears every desired
plugin, and a nonempty map replaces the entire desired plugin set.

Create/update validates only structural shape. Catalog membership, native
identity resolution, and approval-policy support are checked when deployment
starts the version; unsupported selections fail that startup without partially
mutating the Agent. AgentRevision snapshots retain the requested plugin IDs and
policy. See [Agent plugins](agent-plugins.md) for field semantics
and the selected-only runtime contract.

## Workspace files

An Agent's workspace holds `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, and `USER.md`.
See [Agent workspace files](agents/workspace-files.md) for request shapes,
limits, permissions, and errors.

### Initial contents at creation

Creation accepts optional `initialWorkspaceFiles` and `workspaceDefaultsId`.
First deployment applies them once; pending inputs have no read/update API. See
[initial contents](agents/workspace-files.md#initial-contents-at-creation).

### Live file access

`GET` and `PUT` on `/namespaces/:namespaceId/agents/:agentId/workspace/files/:name`
read (Agent `read`) or replace (Agent `operate`) one file in the live workspace.
See [live file access](agents/workspace-files.md#live-file-access).

## HTTP chat

Human sessions and service API keys with exact-Agent `operate` can submit turns
through `POST /agents/:agentId/chat` on Kubernetes Compute. See the
[HTTP chat contract](agent-http-chat.md) for native JSON/SSE responses,
conversation scope, availability and execution limits.

## Native admin UI

Authorized users can open the selected Agent gateway's native browser UI
when the Installation enables [Agent native admin UI access](agent-native-admin.md).
The availability route requires exact Agent `operate` for chat or `administer`
for administration. `read` alone is insufficient. The Agent must be desired running, have a selected version,
and expose a private gateway endpoint through the selected Compute Driver.

A derived per-Agent browser host proxies to the private gateway route using the
OCE session cookie under the shared cookie parent domain; OCC still authorizes
the exact Agent ([session boundary](agent-native-admin.md#shared-session-boundary)).
Native edits do not become Configuration changes or AgentRevision snapshots,
and redeploy does not erase all gateway-local state
([drift](agent-native-admin.md#native-authority-and-drift)).

## Namespace ownership

An Agent belongs to the Namespace in its creation URL; request bodies cannot
select a different Namespace or Installation. Names are unique within each
Namespace, and cross-Namespace access requires separate scoped permissions.
A failed or deleting Namespace rejects new Agents.

## Identity and deployment

Each Agent has one stable service principal. Choose a
[supported execution mode](harness-execution.md#supported-topology).
The [deploy request](api.md#post-namespacesnamespaceidagentsagentiddeploy)
accepts an optional body with `development`, `harnessOverrides` and
`expectedRepositoryPolicyVersion`. Check [when to enable development mode](agents/deployment.md#development-mode)
on each deployment. OCC saves a revision from the draft and queues startup.
See [deployment permissions and activation](agents/deployment.md#versions-and-deployment).

<a id="revision-guarded-stop"></a>

A bodyless `POST /namespaces/:namespaceId/agents/:agentId/stop` requires
`operate` on that Agent. Check `data.status` in the original `202` response.
For `active`, OCC sets the desired state to `stopped` and queues Stop.
For `deleting`, deletion already requested shutdown. Unguarded Stop queues
no work. Guarded Stop returns `409` during deletion.

After execution and routing stop, the Worker clears a matching `activeRevisionId`
if the desired state remains `stopped`. Stop retains version history, saved Agent
credentials and persistent state. Cleanup includes failed candidate resources
and interrupted predecessor retirement owned by the current Compute.
An unguarded retry can stop a newer deployment. To resume the Agent, deploy
a new version. Old versions cannot be restarted. The new deployment may
[continue eligible interrupted work](agents/interrupted-turns.md). See
[stop and resume](agents/deployment.md#stop-and-resume).

To avoid stopping a successor, guard the request with the revision you intend to stop.

```sh
occ --namespace NAMESPACE_ID agent stop AGENT_ID --if-active-revision REVISION_ID
```

The optional `expectedActiveRevisionId` query requires running intent and the
exact active, newest, successfully deployed revision under lock. Mismatch: `409`;
unsupported query: `400`; admitted, not yet stopped: `202`. Never retry unguarded.

With Agent `read`, use `occ --namespace NAMESPACE_ID agent get AGENT_ID --output json`
to check for `desiredRuntimeState: stopped` and a cleared `activeRevisionId`.
With AgentRevision `read`, use
`occ --namespace NAMESPACE_ID agent deployment-status AGENT_ID REVISION_ID`
to inspect that revision.
These reads cannot identify which request caused the change.

## Deletion

A bodyless `DELETE /namespaces/:namespaceId/agents/:agentId` requires exact-Agent
`delete`, sets `status: deleting` and desired state `stopped`, queues teardown,
and returns `202`. Reads remain available; updates, deployment, credential
provisioning, and workspace writes return `409`. Repeated DELETE leaves queued
or running work unchanged.

The worker reauthorizes the caller, binds the saved identity to
Compute, retires every version, and removes runtime credentials. It
atomically deletes the Agent, its Agent revisions, service principal, API keys, and
exact IAM bindings and restrictions. Kubernetes retirement waits for owned Pods
and removes owned artifacts, including workspace data. Namespace Configurations
and Credential Sources survive. See [Credential Source implementation status](credential-sources.md#implementation-status) for managed credential retirement. Deletion releases its name;
[repository cleanup](repository-credentials.md#repo-driver-contract) continues independently.

Permanent failure or exhausted attempts leave the Agent `deleting`.
After a fix, the initiating caller can repeat DELETE to
reset attempts; OCC and the worker recheck permission. Another
permitted actor gets `403`, audited with the `initiatingActorId`, until the
initiator loses permission, then takes over. Prior failure audits remain and
each retry is audited, as in [Namespace recovery](namespaces.md#failure-semantics-and-limitations).

## Editable configuration

An Agent's `configurationId` selects exactly one native OpenClaw Configuration
document with `kind: "agent"` in its own Namespace. A PATCH requires
`configurationId`, exact-Agent `update`, and exact-Configuration `read`.
This replaces the reference, preserving execution mode, harness binding, and Backend:

```json
{
  "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000"
}
```

Edit the Configuration's native document through its own exact-resource PATCH
endpoint ([Configuration CRUD](configuration.md#create-read-update-and-delete)). Changing
the Agent reference or Configuration values does not queue Compute work,
change the selected version, or mutate earlier versions. Create/update
reject inline configuration and competing gateway settings. Agents can share a Configuration;
deployed Agents keep separate gateways and stable service principals.

## Current limitations

The public API has no Agent revision mutation/deletion or explicit rollback endpoint.
Controller API authentication for Agent service principals remains unavailable.
The [OpenShell SandboxDriver](drivers/openshell-sandbox.md) requires Kubernetes
Compute with dedicated Codex or worker-capable native OpenClaw. The paired
Credential Proxy delivers managed model credentials. Direct model delivery into that Sandbox is unsupported.

## Failure semantics

- `400 INVALID_REQUEST`: The Backend ID is malformed or empty, the plugin map is
  structurally invalid, or a runtime `modelApiKey` selector is supplied (use
  `harnessAuth`). Also when the Namespace does not approve the repository
  selections or `harnessAuth` refers to a credential outside the Agent's
  Namespace. The message names the rule.
- `404 NOT_FOUND`: The nonempty Backend ID does not name a configured Backend.
- `401`: The session cookie is missing, invalid, expired, or revoked.
- `403`: Your principal lacks the exact permission for the Agent or Namespace.
- `404`: The Namespace or Agent does not exist under the requested parent,
  or the selected Configuration does not exist in the Agent's Namespace.
- `409 RESOURCE_CONFLICT`: Harness authentication is missing or incompatible
  with the selected topology, or the request binds a ServiceAccount directly.
- `409 RESOURCE_CONFLICT`: Another Agent already uses that name in the same
  Namespace, the Namespace cannot accept new Agents, or a stopping Agent cannot
  accept the requested mutation. Also for a standing repository approval that
  blocks the change, and for repository bindings on a Compute Driver that cannot
  deliver repository credentials; the message names the fix. Deploy and the
  repository approval scope read answer it when the saved repository selections
  are no longer approved, and deploy when the Credential Proxy cannot start the
  Agent.
- `409 AGENT_DELETING`: The Agent is [deleting](#deletion) and rejects the
  mutation.
- `409 NAMESPACE_NOT_READY`: The backing Namespace infrastructure is not ready
  for deployment.
- `503 DEPENDENCY_UNAVAILABLE`: A selected Harness descriptor, Compute
  implementation, or other required dependency is unavailable.
- `503 RUNTIME_CREDENTIALS_CLUSTER_RBAC`: The cluster denied the API
  ServiceAccount access to the Agent's runtime credential Secrets or Deployment
  preflight. An operator must [grant the tenant RoleBindings](../guides/deploy/production-agents.md#grant-tenant-rolebindings).

## Related

- [Set up an OpenShell Codex Agent](../guides/deploy/local-setup.md)
- [Agent Revisions](../guides/topics/agent-revisions.md)
- [Workspace files](../guides/topics/workspace-files.md)
- [Troubleshoot Agents](../guides/topics/agent-troubleshoot.md)
- [Development and production deployment](../guides/deploy.md)
- [Harness execution](harness-execution.md)
- [Namespaces](namespaces.md)
- [Controller worker](controller.md)
- [Namespace Configuration and immutable snapshots](configuration.md)
- [Service accounts](service-accounts.md)
- [Agent plugins](agent-plugins.md)
- [Kubernetes Compute Driver](drivers/kubernetes-compute.md)
- [IAM](authorization.md)
- [Controller configuration](settings.md)
- [Platform architecture](../design.md)
- [Agent controller methods](../../packages/occ/src/controller.ts)
- [HTTP resource schemas](../../packages/contracts/src/api/resources.ts)
- [Local testing](../testing/local.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-11-18: On Kubernetes, a turn cut by stop, replacement or deletion does not resume; see [interrupted turns](agents/interrupted-turns.md). (finding 3347)

- 2026-10-25: Moved workspace file request details to [Agent workspace files](agents/workspace-files.md).

- 2026-09-23: Removed top-level `Agent.serviceAccountId` checks; use `harnessAuth`. (NOT_IN_SPEC)

[Agents reference documentation history](agents/history.md) preserves the older dated entries.
