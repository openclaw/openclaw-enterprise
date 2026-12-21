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

Set `platformDrivers` to select [Platform Drivers](drivers/platform.md) by ID. PATCH accepts this field alone.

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
affected `field`. Authorization and validation for changes and execution still
apply. Query failures still fail requests.

The upgrade removes settings from retired `protected` revisions. It preserves
revision IDs, version numbers, admission timestamps, Harness identity,
audit records and IAM bindings. OCC cannot run a retired revision. Deploy a
new version from the same Agent's draft.

Revision summaries have no error field. They retain the recorded Harness
identity, version and mode. They omit Harness overrides and resolved settings
for retired execution or when the settings were never recorded. In both
cases, the detail response contains only metadata and the error. See the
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

Bodyless `POST /namespaces/:namespaceId/agents/:agentId/deployments/:deploymentId/diagnostics`
requires Agent `read` and `operate` plus AgentRevision `read`. It returns the requested
revision ID, observation time and up to 32 fresh checks without changing stored state
or proving a model response. Unavailable Compute diagnostics return `503`.

Kubernetes reports held startup failures and checks Slack configuration, authentication
and connectivity without sending. Missing Pods can yield `unknown`. For OpenShell-provisioned
Harnesses, Compute reports `unknown` for `agent` / `runtime-status`. Check `agent` / `sandbox`
if present. See deployment status, [Harness logs](../guides/topics/agent-troubleshoot.md#read-openshell-sandbox-and-supervisor-logs)
and the [diagnostics flow](../flows/agent-deployment-diagnostics.md).

## Backend association

Agent and AgentRevision responses include nullable `backendId`. To associate an
[experimental Backend](backends.md), select the Installation’s ChatGPT Backend.
This choice is independent of model names and Harness selection. No default applies.
See [association rules](backends.md#agent-association-and-immutable-deployment)
for omission, `null` and ID validation.

OpenAI or Anthropic API keys and directly supplied service account tokens need
no Backend. Agent creation neither creates provider accounts nor issues PATs.
For a PAT from the ChatGPT Backend and ServiceAccount Driver, select the Source
issued through [the ServiceAccount lifecycle](service-accounts.md#account-and-credential-lifecycle).

## Harness authentication

Deployment requires `harnessAuth` for model access. Omission stores `null` on
creation and preserves the binding on PATCH. PATCH with `null` clears it.
For `credential_source`, replace both IDs with a ready Source ID from the Agent's Namespace.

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

**Development upgrade limitation** — Any `chatgpt_service_account` binding in an
Agent draft, saved revision or provisioning plan blocks migration `0049`,
which rolls back without conversion. Authorized operators can clear bindings held
only in editable drafts if the installed Controller supports that update before upgrade.
For drafts and requests that never created an Agent, see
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
Compute, retires each executable version, and removes runtime credentials. It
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

- `400 INVALID_REQUEST` — Malformed or empty Backend ID, malformed plugin map,
  runtime `modelApiKey` (use `harnessAuth`), unapproved repository selections
  or unsupported authentication method. Guided provisioning rejects a
  ServiceAccount from another Namespace. Read the error message.
- `404 NOT_FOUND` — Well-formed Backend ID without a matching ChatGPT Backend, or
  selected model Source missing or unready in this Namespace.
- `401` — Missing, invalid, expired or revoked session cookie.
- `403` — Missing exact Agent or Namespace permission.
- `404` — Missing Namespace or Agent under the requested parent, or missing
  Configuration in the Agent's Namespace.
- `409 RESOURCE_CONFLICT` — Missing or incompatible Harness authentication
  or direct ServiceAccount binding.
- `409 RESOURCE_CONFLICT` — Duplicate name in this Namespace, Namespace closed
  to new Agents or mutation refused during Stop. If standing approval blocks a change
  or Compute cannot deliver repository credentials, follow the reported fix.
  Deploy and approval scope reads reject repository selections that lost approval.
  Deploy also fails if the Credential Proxy cannot start the Agent.
- `409 AGENT_DELETING` — A [deleting](#deletion) Agent rejects the mutation.
- `409 NAMESPACE_NOT_READY` — Namespace infrastructure is not ready for deployment.
- `503 DEPENDENCY_UNAVAILABLE` — Selected Harness descriptor, Compute implementation
  or other required dependency unavailable.
- `503 RUNTIME_CREDENTIALS_CLUSTER_RBAC` — Cluster denied the API ServiceAccount
  access to Agent runtime credential Secrets or Deployment preflight. An operator
  must [grant the tenant RoleBindings](../guides/deploy/production-agents.md#grant-tenant-rolebindings).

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

- 2026-12-15 01:41 — Clarify diagnostics, authentication and errors. (authoring-run/9fa71d2d-4647-4dd0-ad94-a5a46985466c - ecdb4771d23a97ee84e79c05270293f472569c1b)

- 2026-12-14: Removed access to settings saved under the retired `protected` mode. (NOT_IN_SPEC)

- 2026-11-18: On Kubernetes, a turn cut by stop, replacement or deletion does not resume; see [interrupted turns](agents/interrupted-turns.md). (finding 3347)

- 2026-10-25: Moved workspace file request details to [Agent workspace files](agents/workspace-files.md).

- 2026-09-23: Removed top-level `Agent.serviceAccountId` checks; use `harnessAuth`. (NOT_IN_SPEC)

[Agents reference documentation history](agents/history.md) preserves the older dated entries.
