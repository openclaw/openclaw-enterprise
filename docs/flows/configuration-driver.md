---
created: 2026-08-19
updated: 2026-12-25
last_updated_session: authoring-run/f02c7b52-2b14-4406-b85c-34cc4e3cd8db
---

# Configuration Driver and Agent Revision Flow

## Overview

OCC manages Namespace-owned OpenClaw documents through the selected
Configuration Driver. Kubernetes stores each in a tenant-owned ConfigMap.
Configurations have immutable `kind: "agent"` and a server-managed generation.
The Driver preserves unresolved inline SecretRefs. Deployment authorizes
Credential Source bindings, applies any Sandbox transformation and checks
Compute admission. OCC saves the version with its identity, generation and
credential references. This flow ends at the handoff to reconciliation.

## Entry Points

- [Controller server](../../apps/controller/src/server.mjs) and
  [worker](../../apps/controller/src/worker.mjs) read absolute `OCC_CONFIG_PATH`.
  Production requires the file. Development allows defaults.
- Source: `apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`
  and `packages/occ/src/configuration-operations.ts:createConfiguration`.
- Requests: [Configuration routes](../../packages/contracts/src/api/routes.ts)
  accept `POST /namespaces/:namespaceId/configurations` and
  `GET`, `PATCH`, or `DELETE` of
  `/namespaces/:namespaceId/configurations/:configurationId`.
- First deployment: `apps/controller/src/http/agents.ts:createAgentHandlers` dispatches
  `deployAgentFirst` and `recoverAgentFirstDeployment` to OCC. Both require exact
  Agent `deploy` and reviewed Configuration `read`; fresh admission also runs
  ordinary deployment checks.
- Assumptions: one persisted Installation, a selected IAM Driver, exact
  Namespace placement, an authorized principal, available PostgreSQL state,
  and the permissions required by the selected Configuration Driver. The
  bundled Kubernetes Driver requires namespaced ConfigMap CRUD permission.

## Flow

```mermaid
graph TD
  A["API or worker startup"] -->|reads absolute path| B["Trusted Installation YAML"]
  B --> C{"Closed Driver schemas valid?"}
  C -->|no| X["Reject startup"]
  C -->|yes| D["Construct selected Compute and Configuration Drivers"]
  D --> E["Resolve singleton Installation and construct IAM"]
  E --> G["Accept exact Namespace Configuration request"]
  G --> H{"IAM authorizes exact resource?"}
  H -->|no| Y["Reject without cross-Namespace access"]
  H -->|yes| I["Lock PostgreSQL ownership metadata"]
  I --> J["Validate agent kind and generation; invoke the selected Configuration Driver"]
  J --> K{"Agent deployment references Configuration?"}
  K -->|no| L["Return authorized Configuration response"]
  K -->|yes| M["Authorize and lock exact Configuration"]
  M --> P["Authorize Source bindings and verify the owner"]
  P --> Q["Apply optional Sandbox transform; validate configuration and Harness"]
  Q --> N["Freeze admitted values, Configuration metadata, and Source references"]
  N --> T["Provision required runtime credentials"]
  T --> R{"Does Compute admit the revision?"}
  R -->|no| S["Refuse deployment before replacement"]
  R -->|yes| O["Save revision and queue reconciliation"]
```

## Execution Trace

### 1. Construct the selected Installation Configuration Driver

`apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`

The API and worker validate trusted Installation settings against the chosen
Configuration Driver's schema and rules before constructing it. OCC binds its
exact capability and identity. Invalid settings or a mismatched factory stop
startup. See the [Driver loading flow](driver-plugin-loading.md) for package
identity, validation, trust boundaries, and IAM construction.

### 2. Resolve singleton state and select Drivers

`apps/controller/src/composition/production.ts:composeProduction`

The API and worker use the same startup document and load the sole persisted
Installation from [PostgreSQL](../../packages/occ/src/state/postgres-state.ts).
The [Driver loading flow](driver-plugin-loading.md) traces their Secret,
Sandbox, and ServiceAccount selections. Existing Agent revisions retain their
selected Compute identity and immutable configuration. Later Configuration
edits apply to subsequent deployments.

Provisioning's `KubernetesConfigurationDriver.createExact` and `inspectExact`
use the same verified CP namespace as ordinary Configuration CRUD. Recovery checks
the exact identity and document there; an adopted data-plane namespace does not
change canonical Configuration ownership. When a create's outcome is unknown and
`inspectExact` still finds nothing 90 seconds after the provisioning effect began
(database clock), the worker fences again and sends the same create under the
same effect; earlier attempts wait without spending a retry, and a Namespace
deletion keeps waiting meanwhile. The Driver's write deadline is 10 seconds and
the API server's default request timeout 60 seconds, so a late original then
fails `AlreadyExists`. The window covers the first send only: later attempts
resend at once. A failed resend settles the effect only if `inspectExact` finds
the exact Configuration.

### 3. Authorize the exact Namespace Configuration operation

`packages/occ/src/configuration-operations.ts:createConfiguration`

The [controller handler](../../apps/controller/src/index.ts) dispatches
[Configuration routes](../../packages/contracts/src/api/routes.ts) to
[OCC](../../packages/occ/src/configuration-operations.ts). OCC resolves the
server-owned Namespace and checks the selected IAM Driver before data access.
Create checks Namespace-scoped permission. Read, update, and delete target
the exact Configuration.

POST and PATCH accept 6 × (1 MiB + 32 KiB) for 1 MiB of Kubernetes Driver
values and the envelope in six-byte JSON escapes. `onRequest` runs
`authorizeConfigurationWrite` before reading the body, so denied callers get
`403` first. OCC repeats the check in the transaction.

`createFastifyApp` uses `apps/controller/src/http/json-depth.ts:tooDeepJsonPath`
to check the 24-level limit before parsing JSON. Within its 448 KiB body limit,
Agent create preflight skips the `configuration` wrapper when counting depth
under `/configuration/values`. Values beyond their limit return
`400 INVALID_REQUEST` with `TOO_DEEP`.

Text validation checks keys before values. The first NUL (`INVALID_FORMAT`)
or unpaired UTF-16 surrogate (`INVALID_VALUE`) returns `400 INVALID_REQUEST`
with a capped JSON Pointer. To identify caller-supplied IDs in a denial, the
controller checks up to 4,096 path, query, and body entries, including
reference-list items.

Create requires `kind: "agent"` and a native JSON object. Missing or unknown
kinds and malformed requests return `400`. Update replaces `values` and
accepts optional `secretBindings` and `expectedGeneration`. A stale generation
returns `409` with an `/expectedGeneration` detail under the row lock.
On Kubernetes Compute, `requireChannelSecretBindings` rejects unbound
credentials for enabled channels and Slack token SecretRefs the Slack Channel
Driver cannot read. `kind`, `generation`, and ownership remain server-owned.
[Preset admission](agent-presets.md) defers renderer-located whole-string
Gateway-password variables. Configuration writes and deployment require concrete
references. Malformed, generation-mismatched, or ownership-invalid ConfigMaps
return `503`.

The API returns `403` for denied access, `404` for a missing resource, `409`
for an Agent dependency conflict, and `503` for unavailable IAM or storage.
OCC checks `operate` on each bound Source, including bindings retained when
PATCH omits `secretBindings`. `{}` clears bindings. Invalid destinations and
cross-Namespace Source references return `400 INVALID_REQUEST` naming the rule.
The API names a reserved destination with a `/secretBindings/<key>` detail
and omits a malformed destination. An absent Source returns `404`. The
[Configuration reference](../reference/configuration/secrets.md#secret-bindings)
defines the binding contract. The [Secret flow](secret-storage-and-delivery.md)
traces storage and delivery. Secret Broker substitution remains unimplemented.

<a id="45-persist-configuration-and-freeze-its-revision" class="anchor-alias"></a>

### 4–5. Persist Configuration and freeze its version

`apps/controller/src/drivers/configuration/filesystem/index.ts:FilesystemConfigurationDriver.write`

Default Compose development uses the filesystem Driver. Each write exclusively
creates a private temporary file under the exact Namespace directory. It sets the
open file to `0600` before writing so umask cannot make a successful replacement
unreadable. It then writes the approved document, closes the file, and atomically
renames it to the Configuration path. A finally block removes only that write's temporary file, including after
partial writes such as `ENOSPC` or a failed rename. The prior destination stays
intact until rename succeeds, and other writers' temporary files remain untouched. Storage
and cleanup failures propagate to the caller; this does not add automatic retries
or alter OCC's metadata transaction and compensation boundary.

[Configuration persistence and version snapshots](configuration-driver/persistence-and-revisions.md) covers metadata locks, Driver effects, Agent references and snapshot validation after authorization.

Ordinary deployment retains validated Configuration and Driver identities.
Admission rejects changed Agent bindings, Configuration content or generation,
or selected Drivers before recording revisions and work. Provider calls remain
outside the transaction.
Kubernetes Compute checks the [required tool and skill settings](../reference/drivers/compute-admission.md#gateway-tools-and-skills)
and the [rendered Gateway ConfigMap size](../reference/drivers/compute-admission.md#gateway-configmap-size).

## Debugging and Verification

`tests/integration/occ-api.test.mjs` checks Slack validation, one revision/work/success
audit, receipt recovery without extra calls, ordinary and disabled-Slack deployment,
Secret authority, Configuration/Driver drift and late dependency failures on loopback.

`tests/integration/postgres-platform-state.test.ts` checks recovery after reopening the adapter,
reconcile counts and one successful deploy audit. Both use synthetic senders.

```bash
node --test tests/conformance/configuration-occ.test.ts tests/conformance/kubernetes-configuration.test.ts tests/conformance/filesystem-configuration.test.ts
node --test tests/integration/configuration-controller.test.mjs tests/integration/postgres-platform-state.test.ts
node --test tests/integration/postgres-platform-state-kubernetes.test.ts
```

PostgreSQL tests need database URLs. Skipped tests cannot prove persistence.
ConfigMap and least-privilege RBAC checks require a disposable Kubernetes cluster and
tenant credentials. Client fixtures cannot prove either. Startup emits structured
`startup-error` or `worker.startup-error` events for invalid YAML and
unavailable dependencies. Verify missing or unknown kinds are rejected,
creation starts at generation `1`, updates advance it once without permitting a
kind change, requests preserve the exact native document and inline references,
and ConfigMaps store exactly one `openclaw.json` entry. Verify denials against
exact Namespace and Configuration identity. Prove snapshot safety by changing
a nested Configuration value after deployment and confirming the prior
Agent revision's native document, Configuration identity, kind, and generation
remain unchanged while a later deployment observes the new generation. Verify
same-Namespace Agents receive separate gateways only when an eligible
development worker prepares their versions. Kubernetes conformance verifies
immutable Agent-owned configuration projection without a live cluster;
dedicated-cluster coverage of the changed projection remains unverified when
its optional integration is skipped.

## Related docs

- [Installation Driver package loading flow](driver-plugin-loading.md)
- [Configuration Driver guide](../reference/configuration.md)
- [Controller and startup configuration](../reference/settings.md)
- [Controller lifecycle](../reference/controller.md)
- [Agent lifecycle](../reference/agents.md)
- [Kubernetes Compute Driver](../reference/drivers/kubernetes-compute.md)
- [Configuration Driver implementation specification](../../specs/.archive/03-configuration-driver.md)
- [OpenClaw-native Configuration specification](../../specs/.archive/05-openclaw-native-configuration.md)
- [Configuration kind and Agent-owned gateway specification](../../specs/.archive/06-configuration-kind.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-25 08:03: Preserve delays on invalid receipts. (authoring-run/f02c7b52-2b14-4406-b85c-34cc4e3cd8db - 7c08432b9f5172e2a2b553485edf089b37b11f4c)

- 2026-12-25 02:10: Cover unreadable admission responses. (authoring-run/583b6bf2-c500-4101-bdb3-c4b2578712d1 - d862635ec1c1ad9a298fe53614818bc5bcd83287)

- 2026-12-16 19:05: Trace unreadable `deploy-first` responses. (authoring-run/7adf458e-df22-43f0-b282-18faae15dd1f - 6888942ec998ee2d36a9a07c50f3cf9685403d28)

- 2026-12-16 18:51: Clarify `deploy-first` recovery. (authoring-run/19109c61-856d-4482-bf44-80d2c9bb903f - 44c75db49efb0e5e53662bcee8289cd18d3ae354)

- 2026-12-15 13:12: Trace Gateway tool and skill checks alongside the ConfigMap size check. (authoring-run/8d6a24d5-3f80-4f2e-ae0f-3c1d20c92bbb - dfbe49060e45028d003b3bb3c64d1045cbb5637f)
- 2026-12-05 05:42: Record the model Source owner in the revision trace. (authoring-run/1f50850f-8048-4393-8600-3deb7a52a3b5 - 4ee79c7f25f88d07c9a93c39a3d19b718457c843)
- 2026-12-04 17:06: Trace exact Source checks for Configuration bindings. (authoring-run/9575b5ce-92c6-4aa2-abd6-de71eaefd16e - 39442ded1cc6aeb0495730da99d50700e0c527f4)

- 2026-12-04 09:29: Trace Channel validation through the selected TokenService. (authoring-run/7da68317-7aca-421d-850a-0f9a8927ba74 - 6b23b4d707aa0edaa953687c801e49700b2755f5)

- 2026-12-03 07:52: Condense Configuration admission wording. (authoring-run/c3fc7a42-b93f-4576-b78e-f624d66701cc - 5bcad2cf)

- 2026-12-03 07:44: Clarify the depth limit for inline Configuration values on Agent create preflight. (authoring-run/5691efe0-8ef0-4d59-85b0-e8001e4eb970 - b7c3c3ef)

- 2026-11-26 00:44: Include Gateway Source references and selected owner in Configuration admission. (authoring-run/a081fbd2-5a18-464b-a8e2-3c90fbbda8ce - b120ae9c861223e56109dd28f477efa28866ad4d)

- 2026-11-20 16:35: Update OCC Configuration operation source pointers. (authoring-run/a6c7283a-ee8f-4603-ad88-67df4c2f9eea - 81cdb33c3d2d2ba64dfd783b0216b5dbcfebe395)
- 2026-11-13 12:50: Retain validated Configuration and Driver identities. (authoring-run/01a1d4f7-afbf-7f20-8109-a5f81d8b7d5b - a056cbd25)

- 2026-11-11 21:03: Trace text validation and denial ID lookup. (authoring-run/f2efc59c-e63d-4f5b-a392-e38ad865f04d - dfbdd7bfa6ccfba7d3d2e6b28f2770988c0cfc0d)

- 2026-11-10 23:35: Trace Preset Gateway-password placeholder admission and final concrete validation. (authoring-run/1321c9af-ae4c-4a8f-bf46-69a02bbb2a8d - 60cf8f904c39918ddd5b23a42fa2d7591c2eb193)

- 2026-11-04 08:08: Distinguish network dial failures and invalid receipts in CLI recovery hints. (authoring-run/8886e590-0aa5-4c8a-8665-2e58d1c639cc - 8c2a1e4a)

- 2026-11-04 08:00: Trace deployment grant rechecks at credential use and refuse deleting Agents before fresh preparation while preserving receipt recovery; document uncertain-response CLI hints. (authoring-run/8886e590-0aa5-4c8a-8665-2e58d1c639cc - e3fe8b8f)

- 2026-11-04 07:41: Trace guarded first admission and receipt recovery in the persistence chapter, including locked rechecks and verification boundaries. (authoring-run/06bc63c9-f110-4607-a058-a816a61dd579 - 6371064e)

- 2026-11-01 07:20: Configuration and Secret writes send no Kubernetes call after 12 seconds; slow clusters fail them with `503` or a read's error. (fix-3106, finding 3106)
- 2026-10-31: Writes, Agent save and deployment refuse a `gateway.auth.password` object OpenClaw cannot read on every Compute (no provider, other keys, a provider or allowlist that cannot serve it); Docker and Kubernetes Compute use the same reader, and a stored row still reads and deletes. (fix-3061, findings 3061-3063)
- 2026-10-31: Writes, Agent save and deployment also refuse a `secrets.defaults` alias OpenClaw's configuration check refuses, before the password rule; SSH Compute reads the password with the same reader and renders a readable custom-provider reference as written. (fix-3064, findings 3064, 3065)
- 2026-10-31: With no model selected, the provider catalog refusal names the model setting instead of the row rule. (fix-3023)

- 2026-10-31: Writes also refuse model and runtime settings that conflict (entry primary, selectable models, runtime policies and IDs, Codex provider), with deployment's text and order; drafts without a model or runtime still save. (fix-3020, finding 3020)

- 2026-10-31: Writes refuse a provider model entry that no primary or fallback selects, with deployment's text; a stored row that keeps one is refused on its next write. (fix-3019, finding 3019)

- 2026-10-29: Establish the temporary file mode before replacing a filesystem Configuration. (authoring-run/74db2351-f5c1-4733-a3dc-a1ca653b29cf)

- 2026-10-25: Writes refuse a Slack token SecretRef the Slack Channel Driver cannot read. (finding 2514)
- 2026-10-25 13:00: Writes, provisioning and the Create Agent preflight refuse an enabled channel's unbound credential reference. (fix-2319, finding 2319)
- 2026-10-23 13:40: Writes and Preset saves refuse an `agents` model without its provider, with deployment's text. (fix-1828, finding 1828)
- 2026-10-14 10:30: Writes refuse literals in the other slots OpenClaw marks sensitive ([rules](configuration-driver/persistence-and-revisions.md)). (fix-1309, finding 1309)
- 2026-10-14 09:30: Writes and deployment require references in the other key and header slots the Gateway sends ([list](../reference/configuration/secrets.md#secret-boundaries)); those header slots and MCP headers refuse invalid header names. Stored documents still read. (fix-1307, finding 1307)
- 2026-10-14 09:00: The Kubernetes model provider rule also checks `agents.*.modelPolicy.allow` entries, which the Dedicated Codex projection qualifies like `models` keys; Dedicated Codex refuses `mediaModels.*` and `voiceModel`. Preset saves run the `agents` shape and roster rules Configuration save runs, checking a templated Agent ID or ownership as far as its written text goes. (fix-1306-1308, findings 1306, 1308)
- 2026-10-14 07:00: Preset saves run the model fallback, model selection and provider `apiKey` rules Configuration save runs, except where the provider waits on a variable, which the launch checks once filled. (fix-1305, finding 1305)
- 2026-10-14 06:00: Configuration and Agent saves on every Compute refuse a model fallback on another provider than its primary's, naming the setting, as deployment now does; Kubernetes Configuration save also runs the model provider and `apiKey` rules deployment applies, and accepts OpenClaw's built-in `default` env provider in an `apiKey` reference. (fix-1298-1299, findings 1298-1299)
- 2026-10-13 23:00: Configuration and Preset saves require references in MCP server credential headers, and read a `GIT_CONFIG_VALUE_<n>` or `GIT_CONFIG_PARAMETERS` value whose key names a git proxy as a proxy URL. (findings 1276, 1278)
- 2026-10-13 18:00: Kubernetes credential header refusals quote the header name, not a word list; a Preset header name waiting on a variable saves on Kubernetes too. (findings 1207-1208)
- 2026-10-13 16:00: The credential header rule matches more credential words and separators and exempts partition, shard, sort and dedup keys; saves refuse a header name that is not an HTTP field name. (findings 1189-1191)
- 2026-10-13 14:00: The credential header rule matches names ending in `key` or `keys` (not idempotency or cache keys) and more credential words; writes refuse a model provider `models` that is not a list. (findings 1185-1186)
- 2026-10-13 10:00: Kubernetes Compute refuses credential headers and non-default `request.auth` on every model provider, and the Configuration Driver requires references in the request credential slots; a stored document that predates these rules still reads and an edit replaces it, while save and deployment refuse it with the Compute message. (#2265, findings 1142-1143)
- 2026-10-11 15:00: Kubernetes deployment admission names the caller's Configuration setting for channel, credential and dedicated OpenClaw catalog refusals; Configuration save, provisioning and Preset save run the topology-independent ones through `validateConfiguration`; Agent create and update run deployment's Agent checks. (fix-1116-1117, findings 1116-1117)
- 2026-10-11 14:30: Every JSON request body nested more than 24 levels deep is refused with `400 TOO_DEEP` before it is parsed, instead of a `500` and hundreds of megabytes of heap on Configuration and Preset writes. (fix-1124, finding 1124)
- 2026-10-11 13:00: Configuration save refuses a Codex approval policy the Gateway refuses and a literal `gateway.auth.password`; Kubernetes deployment admission and provisioning refuse the gateway password, channel topology and workspace-node plugin settings that preparation or the Gateway refused only after predecessors stopped. (fix-1112-1115, findings 1112-1115)
- 2026-10-11 12:00: Configuration POST/PATCH admit every Configuration the Kubernetes Driver stores (6 x (1 MiB + 32 KiB) body) and check the create or update grant before reading the body. (fix-1118, finding 1118)
- 2026-10-10 08:00: Kubernetes renders `gateway.bind: lan` for an omitted or `auto` bind; Kubernetes and Docker Compute refuse other unreachable listeners (other binds, non-`0.0.0.0` custom hosts, Tailscale exposure) before version creation. (fix-996-999, findings 996-998)
- 2026-10-10 11:29: Refuse Kubernetes native listeners that pass local readiness but cannot serve Pod-IP routes before version creation. (authoring-run/f29e292f-76cb-44a1-88b5-e0244f9164fc - f8a837e33b5c03bc0c92065e979485ee06960150)
- 2026-10-09 19:00: Configuration create and update refuse an `agents` roster every deployment refuses, with deployment's text, through the shared `requireDeployableRoster`; an existing row still reads and deploys as before. (q35-roster-save, finding 874)
- 2026-10-09 15:00: OCC rechecks metadata after the failed Configuration delete or update transaction releases its row locks. OCC skips compensation if the recheck detects a changed or deleted row. Compensation proceeds if the recheck fails. (fix-944-945)

[Configuration Driver flow documentation history](configuration-driver/history.md) preserves the older dated entries.
