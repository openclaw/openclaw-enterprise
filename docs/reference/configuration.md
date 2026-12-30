# Configuration

OpenClaw Control Plane (OCC) keeps Agent settings and platform settings in
separate places. Agent settings live in a reusable Configuration in the Agent's
Namespace. Saving a change does not affect a running Agent; deploy each Agent
that should use it. Platform operators set Installation and Driver options in
trusted startup YAML, not in Agent Configurations.

- To reuse launch settings when creating Agents, use [Presets](presets.md).
- To change a model or other Agent settings and put them into use, follow
  [Agent revisions](../guides/topics/agent-revisions.md).
- To choose Agent credentials or enable a channel, see
  [Configuration secrets and channels](configuration/secrets.md).
- To set platform options, see [Installation startup configuration](#installation-startup-configuration)
  and [controller and PostgreSQL settings](settings.md).

Every Agent Configuration has the required, immutable `kind: "agent"`. Its
`values` holds the native OpenClaw document, including `env`, `file`, and `exec`
SecretRefs. The optional `secretBindings` field maps Gateway environment variables to
ready static Credential Sources in the same Namespace. The selected TokenService
stores the values separately. A reviewed Configuration Driver, bundled or installed, stores
the native document in development and production. Kubernetes stores `values`
in one `openclaw.json` ConfigMap entry. Saves of 1 MiB or more of UTF-8 JSON
return `400 INVALID_REQUEST`. Shorten the settings and retry. Deployment checks
the [rendered Gateway ConfigMap](drivers/compute-admission.md#gateway-configmap-size) separately.

The default Configuration POST/PATCH limit is 6,488,064 bytes,
6 × (1 MiB + 32 KiB), allowing six-byte JSON escapes throughout.
Oversized bodies return `413 PAYLOAD_TOO_LARGE`. OCC checks the
create or update grant before reading the body.

Console presentation uses a separate API-only [theme bundle](console/theming.md),
selected with `OCC_CONSOLE_THEME_DIR`. It does not change persisted Installation
or Agent configuration.

## Installation startup configuration

Production requires `OCC_CONFIG_PATH`, an absolute path to the same trusted YAML
for API and worker. Optional `OCC_INSTALLATION_CHECKSUM` must match the lowercase
SHA-256 hex digest of the exact bytes, including any final newline.
Helm passes `controlPlane.installationChecksum` when set. A mismatch stops startup
before parsing.

See the [production example](../guides/deploy/production-installation.md#configure-the-installation)
for immutable images, workload isolation and projected ServiceAccount credentials,
[Driver selection](drivers/selection.md#select-the-installed-driver)
for IAM, Compute and Configuration, and [Backends](backends.md) for the optional
`backend` array and required Driver membership. Backend settings stay outside
native Agent Configurations.

`presets.includeDefaults` adds bundled Agent Presets to Namespaces (default
`false`). A matching `presets.files` name replaces a default with a startup
warning. See [Preset initialization](presets.md#installation-defaults) for
permissions, restarts and existing copies.

OCC resolves its persisted singleton Installation internally; Configuration and
Secret Driver operations do not include Installation management. Installed
Drivers remain trusted, unsandboxed controller code. Invalid production YAML,
unsupported settings, and unavailable Drivers stop startup before requests run.

[`sandboxNetworkPolicyDefaults`](repository-credentials/public-git-reads.md#select-the-default)
selects optional Driver rules (`[]` disables them; omission uses Driver defaults).

`sandboxNetworkPolicyCeiling` seeds the persistent network ceiling once. Later
starts preserve saved rules; administrators change them through the API or
Console. `sandboxNetworkPolicyCeilingOverwriteOnStartup` is rejected.
See [Installation ceiling](sandbox-policies.md#installation-ceiling)
for ownership, grant limits, and authorization.
See [repository delegation](sandbox-policies.md#repository-network-policy).

The optional `iam` block declares the
[Default users](authorization/default-users.md#installation-iam-configuration)
Roles, Groups, and bindings.

The optional `observability` block sets one external console destination:

```yaml
observability:
  url: https://grafana.example.com/d/occ-observability
```

`url` must be an absolute HTTP or HTTPS URL without embedded credentials or a
fragment. An IPv4 host must be four decimal octets from 0 to 255 with no
leading zeros; shorthand, hex, a single integer, a leading zero, or any `@`
before the host stops API and worker startup with log code
`OBSERVABILITY_URL_INVALID` until you correct the URL and restart. A tab, newline,
or a backslash before the query is refused the same way; a backslash in the query
stays. A DNS name is unchanged. Unknown fields
fail startup. The API exposes the URL only after an
Installation `administer` check; the console hides the link when unset or
unauthorized. The destination handles authentication. In Compose development,
mount the same YAML into API and worker containers to use the link with default
Drivers. Use [`observability.tracing`](../guides/observability/agent-tracing.md)
to enable Gateway export on Kubernetes.

The optional `runtime` block declares a custom runtime image with dedicated
native OpenClaw support:

```yaml
runtime:
  nativeWorkerSupport: custom-image
```

`custom-image` is the only declaration value; no API or Agent Configuration
field can set it. OCC reports native-worker support for the pinned runtime, so
its Dedicated OpenClaw flow needs no declaration. The pinned runtime
[cannot start a Dedicated OpenClaw turn](harness-execution.md#native-worker-support).
Use this optional block
only for a separately selected custom image with automatic required worker
placement and node-local inference. It does not add runtime features or waive
the required provisioning SandboxDriver and its containment facets. See
[Native worker support](harness-execution.md#native-worker-support).

## Create, read, update, and delete

`POST /namespaces/:namespaceId/configurations` creates one reusable native
Agent Configuration. A representative request body is:

```json
{
  "kind": "agent",
  "values": {
    "agents": { "defaults": { "skipBootstrap": true } }
  }
}
```

Successful creation returns HTTP `201`. The response's `data` contains its
server-generated `id`, owning `namespaceId`, `kind: "agent"`, initial
`generation: 1`, unchanged `values`, optional `secretBindings`, and
`createdAt`; `meta.requestId` identifies the request. Add `secretBindings` only
after the referenced Namespace-owned Secrets exist.

OCC generates the `cfg_` identifier and derives ownership from the exact route
Namespace; callers cannot select either field. GET, PATCH, and DELETE operate
on `/namespaces/:namespaceId/configurations/:configurationId`. A PATCH body
requires the replacement `values` and may also set `secretBindings` and
`expectedGeneration`. For a Configuration last read at generation `1`, send:

```json
{
  "values": {
    "agents": { "defaults": { "skipBootstrap": false } }
  },
  "expectedGeneration": 1
}
```

GET and PATCH return HTTP `200`. PATCH replaces the whole `values` document, so
omitted `models` and `secrets` sections disappear. Omitting `secretBindings`
preserves the existing bindings; send `{}` to clear them. Use the `generation` OCC
returns: it normally advances by one, but recovery from an interrupted write can
skip a number. Do not send `kind`, `generation`, or ownership fields in a PATCH.
Successful DELETE returns HTTP `204` with no body.

`expectedGeneration` is an optional positive safe integer from the caller's last
GET. OCC checks it against the current generation under the Configuration lock.
A mismatch returns `409 RESOURCE_CONFLICT` without changing values, Secret
bindings, or generation. Read again, merge intended edits with current values,
and submit that generation; do not retry the stale body with a newer number or
omit `expectedGeneration`, which replaces the current generation without checking
freshness. If reload fails, see [Driver troubleshooting](drivers/configuration.md#troubleshooting).
The console includes it in Configuration and channel saves.

Creation requires `kind: "agent"`; missing or unsupported kinds are rejected.
`values` must be a JSON object. It can contain the nested objects,
arrays, strings, finite numbers, booleans, and nulls used by native OpenClaw
configuration. OCC preserves the native document without interpreting its
fields or resolving SecretRefs, except that Configuration create and update,
Agent provisioning and Preset saves check each model provider's `baseUrl` and
`api`, and those of its `models` entries: `baseUrl` must be an absolute `http`
or `https` URL, and `api` must be a model API the pinned OpenClaw runtime supports, such as
`openai-responses`, `openai-completions`, `anthropic-messages`, or `ollama`.
A blank provider `baseUrl` and values with `${VAR}` references are left to the
runtime (a `$${VAR}` escape is no reference), and a Preset `baseUrl` or `api`
that waits on a variable without a default is checked once filled. At save, such
a `baseUrl` needs a literal `http` or `https` scheme, or one a variable
completes, and each variable stands for one host, port, IPv6 address or path
token. The `400` names the field as a JSON pointer within `values`, and says
when the host's numeric or `0x` last label makes the URL parser refuse it as
IPv4. They also refuse a `models` that is not a list and a `headers`
or `request.headers` name that is not a valid HTTP field name, naming the
setting and the header; a Preset header name that waits on such a variable
is checked once filled, on every Compute.

Create and update also refuse, with the `400` Kubernetes Compute deployment
gives, an `agents` roster the pinned OpenClaw Gateway rejects on every topology:
a non-object `agents`, `agents.defaults`, `agents.entries` or entry; any
`agents.list` except an empty one beside an empty roster; an Agent ID OpenClaw
rejects, or two it normalizes to one; an entry's `default`; `agents.ownership`
other than `explicit`; more than one entry without it; or `explicit` with no
entry. The message names the setting and the rule. Preset saves refuse them
too; an Agent ID or `agents.ownership` that waits on a variable is checked as
far as its written text goes, and in full once filled. A Configuration saved before
this check still reads, and Kubernetes deployment still refuses it; only a write
that keeps the roster is refused. SSH Compute deployment does not check rosters.
Topology rules, such as dedicated execution's `main` Agent rules, stay at
deployment: a Configuration does not fix a topology.
Every write and Preset save also refuses, with the `400` every deployment gives,
an `agents.defaults.model` or `agents.entries.<id>.model` primary or fallback
that is not `<provider>/<model>` (OpenClaw's `openrouter:auto` included),
fallbacks that are not a list, a non-boolean `agents.defaults.skipBootstrap`,
`agents.defaults.skipOptionalBootstrapFiles` names outside OpenClaw's
optional file list, an `agents.defaults.sandbox.mode` or
`agents.entries.<id>.sandbox.mode` other than `off`, a `tools.exec.host` or
`agents.entries.<id>.tools.exec.host` other than `auto`, `gateway` or `node`,
a `plugins.allow` or `plugins.deny` that is not a list of text items,
and a `$include` key at any depth, naming the setting. A
Preset value that waits on a variable
is checked as far as its written text goes, and in full once filled. A
Configuration saved before these checks still reads; deployment refuses it, and
only a write that keeps the value is refused.

OCC also refuses `security.preset`. Remove it and [set the controls you need](../guides/console/configuration-plugins-and-files.md#configuration-tab).
OpenClaw's `doctor --fix` removes the field without translating its restrictions.
See [OpenClaw's repair behavior](https://github.com/openclaw/openclaw/blob/554f0b886bde6c089578c49967227f8b50d1cf16/docs/gateway/doctor/config-migrations.md#removed-security-presets).

Creation requires `create` permission for Configurations in the
exact parent Namespace. Reads, updates, and deletes require the corresponding
permission for the exact Configuration. Unauthenticated requests return `401`.

## Credentials and channels

Never put plaintext credentials in Configuration values. Bind Gateway environment variables to ready static Credential Sources in the same Namespace. Reference those variables with native SecretRefs. Select model credentials through Agent `harnessAuth`. See [Configuration secrets and channels](configuration/secrets.md) for binding permissions, complete examples, runtime delivery, and supported Slack/Teams settings.

<a id="agent-references-and-immutable-revisions" class="anchor-alias"></a>

## Agent references and immutable versions

An Agent references one Configuration in its own Namespace:

```json
{
  "name": "support-agent",
  "configurationId": "cfg_123e4567-e89b-42d3-a456-426614174000"
}
```

Updating the Agent can replace its `configurationId`; OCC rejects references
outside the Agent's Namespace or to a Configuration whose `kind` is not
`"agent"`. Agent creation, update, and deployment separately require `read`
permission for the exact referenced Configuration. Deployment deeply
snapshots its admitted native document, including unresolved inline SecretRefs,
into the `AgentRevision.configuration` field and records
`configurationId`, `configurationKind`, and `configurationGeneration` beside
it. A selected [SandboxDriver](drivers/sandbox.md) may
transform a copy through `configureAgent` before admission; the reusable
Configuration and its generation remain unchanged. The snapshot adds the
[Agent display name](agents/deployment.md#versions-and-deployment) to that document;
its metadata names the source generation. Where unset, OCC sets
`tools.exec.applyPatch.workspaceOnly: true` and `agents.defaults.sandbox.mode: "off"`.
OCE isolates the Agent and has no Gateway approval screen. Unless `tools.exec`
sets `security` or `ask`, OCC defaults `tools.exec.mode` to `"full"` and, in that
mode, `tools.exec.strictInlineEval` to `false`. With a channel enabled, OCC
also sets an unset [`session.dmScope`](configuration/secrets.md#direct-message-sessions)
to `"per-account-channel-peer"`.
Later Configuration updates change no running gateway or existing version
until the next deployment. Deleting a Configuration still referenced by an Agent
returns `409`.

Database constraints require the supported Configuration kind, a positive
generation, matching Agent ownership, and a valid immutable saved version
snapshot. The native configuration document keeps its existing root-object
shape without a wrapper, reserved persistence key, or reconstruction from
environment-variable names. `secretBindings` remain separate from `values` so
OCC can authorize, validate, and freeze delivery references without rewriting
the native OpenClaw document.

AgentRevisions also keep the selected Compute Driver identity. Compute runtime
settings come from Installation startup YAML and are not in the snapshot; see the
[Agent revision contract](agents/deployment.md#versions-and-deployment) for the fields
admission freezes.

## Kubernetes storage

The Kubernetes Configuration Driver stores live native documents in tenant ConfigMaps. Compute creates separate immutable version snapshots. See [Kubernetes Configuration storage](configuration/kubernetes.md) for placement, readiness, ownership, and exact RBAC requirements.

## Failure semantics and limitations

- **Startup rejects `OCC_CONFIG_PATH`:** Use an absolute path to a readable,
  valid YAML file shared by the API and worker. Remove unknown Driver settings;
  verify every selected implementation is available.
- **Configuration create or update returns `400`:** Create with
  `kind: "agent"` and provide a JSON object in `values`. Do not send `kind`,
  `generation`, or ownership fields in an update. When the message names a
  `baseUrl` or `api` field, correct that model provider setting; when it names
  an `agents` setting, fix the roster as it says.
- **Configuration operation returns `403`:** Verify exact-Namespace `create`
  or exact-Configuration `read`, `update`, or `delete` permission; check the
  selected Kubernetes identity's namespaced ConfigMap Role separately.
- **Configuration operation returns `404`:** Confirm the Configuration ID
  belongs to the Namespace in the request path.
- **Configuration update returns `409 RESOURCE_CONFLICT`:** A detail at
  `/expectedGeneration` means your copy is stale. Read again, merge your changes,
  and send that generation. In the console, choose **Reload draft**, review it,
  and save only changes you still intend. If reload fails, see
  [Driver troubleshooting](drivers/configuration.md#troubleshooting). Rereading
  cannot clear a provisioning reservation, which also returns `409` without that detail.
- **Configuration deletion returns `409`:** An Agent still references that
  Configuration. Reassign every referencing Agent, or
  [delete the Agents](agents.md#deletion) and wait for teardown before retrying.
  A Configuration created by guided Agent provisioning stays referenced until
  that provisioning succeeds and its Agent selects another Configuration.
- **Configuration operation returns `503`:** Confirm the selected Driver and
  IAM service are available, Kubernetes authentication and TLS are valid,
  tenant placement is ready, exact namespaced ConfigMap access exists, and the
  tenant-owned ConfigMap contains one valid `openclaw.json` document.

## Gateway tool policy

Dedicated OpenClaw (Kubernetes) and Codex (Kubernetes or Docker) apply your policy
or the [baseline](../../apps/controller/src/drivers/compute/gateway-tool-policy.ts)
after plugin grants. Embedded OpenClaw applies only explicit policies.
Name tools in `tools.gatewayPolicy.allow`. Plugin grants and `tools.alsoAllow` cannot extend it.

```json
{
  "tools": {
    "gatewayPolicy": {
      "allow": ["sessions", "read", "diffs"],
      "actions": { "sessions": ["patch"] }
    }
  }
}
```

Enable the Diffs plugin. List actions for tools like `dashboard`.
Save and deployment reject administrative tools and enforce baseline action limits.
Profiles, denies and Codex dynamic-tool exclusions apply.

The baseline lets `automations.plan` reserve names before `automations.add` in one turn.
Planning schedules nothing.
Dedicated Gateways set `tools.gatewayPolicy.automations.scope: "caller"`,
`tools.gatewayPolicy.automations.allowCommandJobs: false`, `agents.defaults.modelSelectionScope: "session"`
and `cron.triggers.enabled: false`.

`allow: []` denies Gateway task tools. Native Codex subagents may run.
On supported Harnesses, goals you start in the OpenClaw Control UI can trigger
follow-up turns. Send `/goal pause` or `/goal complete` in that session.

The baseline permits `get_goal` (read) and `update_goal` (complete or block).
For model access, append missing names to an explicit `allow` list.
For `[]`, use `["get_goal", "update_goal"]`. Preserve other settings.
[Deploy a new revision](../flows/agent-plugins.md#4-prepare-native-runtime-state-and-hand-off-readiness)
after work ends. [Managed mode](agents/gateway-managed-mode.md) governs local edits.

## Related

- [Quickstart](../guides/quickstart.md)
- [Development and production deployment](../guides/deploy.md)
- [Controller and PostgreSQL configuration](settings.md)
- [Controller worker lifecycle](controller.md)
- [Update and deploy Agent revisions](../guides/topics/agent-revisions.md)
- [Agent Configuration, versions, and deployment](agents.md)
- [Agent configuration schema](configuration/runtime-schema.md)
- [Kubernetes Compute Driver](drivers/kubernetes-compute.md)
- [Identity and access management](authorization.md)
- [Configuration lifecycle implementation](../../packages/occ/src/configuration-operations.ts)
- [Local testing](../testing/local.md)
- [Kubernetes testing](../testing/kubernetes.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-10-09 19:20: Dedicated Codex deployment applies the `main` Agent rules too. (fix-969, finding 969)
- 2026-10-09 19:00: Configuration create and update refuse an `agents` roster every deployment refuses, with deployment's message; topology-dependent rules stay at deployment. (q35-roster-save, finding 874)

- 2026-09-01 08:47: Link Installation Provider definitions separately from native Agent Configuration. (01a05d97-f2b0-71d0-bfc3-01ee7d6d58f9 - b079c4b755ef336a9c65bb4eb737e3aedbfdaa7d)

- [2026-08-28 13:56]: Consolidated Secret binding guidance and deferred Secret CRUD details to the driver reference. (01a04995-4a11-7c61-ab52-0b43f49524dc - 64e19bb)

- [2026-08-28 17:55]: Recast Configuration as current feature reference and clarify admitted SandboxDriver transforms and scoped Secret permissions. (01a036f4-cf1d-7cc1-bbc1-000879038ac8 - 4270aa29b7015562049f46c6027962fd85b584a9)
