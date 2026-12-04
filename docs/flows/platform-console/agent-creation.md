---
created: 2026-10-20
updated: 2026-12-04
last_updated_session: authoring-run/1e6a74c3-3a5f-4c42-90aa-77cbec6d6150
---

# Console Agent creation

## Overview

Trace how the Console saves an Agent draft or queues guided provisioning after
checking the selected model, Plugins, and repositories. The
[parent flow](../platform-console.md) authorizes the page. The
[creation reference](../../reference/console/create-and-deploy.md) owns the
operator procedure.

## Entry Points

- `apps/controller/src/console/agents/create.mts:renderCreateAgent` renders the
  form (`renderAgentForm`) and submits it.
- `apps/controller/src/console/agents/plugin-fields.mts:createPluginFields` and
  `agents/repositories.mts:createRepositoryFields` supply the plugin and repository fields.
- A signed-in caller with Namespace Agent `create`; each write is authorized again.

## Flow

The Console saves a draft for managed credentials and per-repository Git access.

```mermaid
---
config:
  htmlLabels: true
  theme: base
  themeVariables:
    fontSize: 15px
    lineColor: "#747e89"
  flowchart:
    nodeSpacing: 24
    rankSpacing: 32
---
flowchart TB
  Form["<b>Create Agent</b><br/>Model, Plugins, Git"] --> Gate{"<b>Check selections</b>"}
  Gate -->|Required Git missing| Refused["<b>Explain missing access</b>"]
  Gate -->|Enroll a model Source| Source["<b>TokenService</b><br/>Enroll credential"]
  Gate -->|Pick model Source,<br/>scoped Git, or other draft| Config["<b>Save Configuration</b>"]
  Gate -->|Eligible guided setup| Queue["<b>Queue provisioning</b><br/>Inline Configuration"]
  Source --> Config
  Source -->|Unknown| Locked["<b>Creation locked</b><br/>Check original save"]
  Config -->|Confirmed| Draft["<b>Save Agent draft</b><br/>Bindings"]
  Config -->|Unknown| Locked
  Draft -->|Unknown| Locked
  Queue -->|Accepted| Worker["<b>Worker</b><br/>Create and deploy"]
  Queue -->|Unknown| Recover["<b>Retry provisioning request</b><br/>Resume job or reuse request ID"]
  Recover --> Queue
  Draft --> Grants["<b>Grant credential access</b><br/>After save, if needed"]

  classDef stored fill:#e4eff8,stroke:#547995,color:#17344a
  classDef action fill:#e2f1ed,stroke:#4c7b6d,color:#143a30
  classDef gate fill:#fbefdc,stroke:#9d733b,color:#52370e
  class Form,Config,Draft,Queue stored
  class Source,Worker,Grants action
  class Gate,Refused,Locked,Recover gate
```

## Execution Trace

### 1. Edit plugin selections and discover plugins

`agents/plugin-fields.mjs:createPluginFields` edits Agent `plugins` separately from
Configuration. Invalid JSON and untouched fields survive; clearing overrides restores
inheritance. Submission, uncertainty, or invalid JSON locks editing. Harness
`capabilities.pluginCatalogs` defines policy controls. **Access and credential setup**
has a credential/access reminder. Dialog contents scroll while search and pagination stay
reachable. Available and Configured retain separate selections, queries, filters, and
expanded rows without fetching or changing drafts. Removing selections clears details;
discovery resets both tabs.

`agents/plugin-discovery.mts:createPluginDiscovery` (`loadCatalog`, `loadTools`) uses
a ready model CredentialSource reference for [credential-scoped Codex discovery](../agent-plugins.md#credential-scoped-discovery).
Console does not send a Secret or raw token for discovery. Pagination is upstream;
filtering is local. Credential, provider, and Harness changes invalidate pending reads.
Catalog `403` clears cached choices, details, setup, and pagination but retains the draft and query. The refusal shows the request ID and **Load plugins**.
Check Namespace Agent `create` or hosted Credential Source `operate`. Submission checks still apply.

Model Secrets use the shared [Secret picker](agent-editing.md#4-render-draft-revision-or-channels).
On first opening, `renderCreateAgent` reads `GET /namespaces/:namespaceId/permissions/secrets`,
which reports readable Secrets denied `operate` to callers with Namespace read and Agent
`create`. Agent and Configuration creation refuse them. Fields and **Use existing Secret**
disable them with reasons; **Use Preset** refuses them. Permission rereads, refused creates,
and inline Secret creation refresh the answer. A failed read retains the last answer, or
marks none if no answer exists.

`secret-picker.mts:bindSecret` waits for permission and blocks submission during selection.
Provider or authentication changes clear the choice and hint; late answers cannot restore
or replace it. Accepting a choice marks the draft edited.

### 2. Choose a model and starter Configuration

`create.mts:updateModelConfiguration` preserves authored `plugins.allow` and
`plugins.deny` while changing Codex runtime wiring. Missing or empty allowlists
remain unrestricted. An explicit `plugins.entries.codex.enabled` set to `false`
survives a round trip. Dedicated Codex enables the plugin at startup after admission.
Returning to OpenClaw through the Harness selector or model JSON restores the
disabled entry if its Dedicated projection is unchanged. Operator edits and
deletions persist. Server preflight and provisioning
admission still apply. A refusal leaves the editable Configuration unchanged.
See [runtime admission](../../reference/harness-execution.md#native-runtime-selection).

`create.mts:MODEL_CHOICES` supplies unauthenticated static lists and manual entry.
`renderAgentForm` toggles `manualModel`, updates Configuration and controls, and moves
focus. Manual mode preserves `model.value` and clears the dropdown. `resetModelChoices`
restores the provider list after JSON changes, retaining listed models or clearing both
inputs. Provider and authentication changes normally reset the model. Returning preserves
credentials and unrelated Configuration; a saved Configuration or pending request locks
the toggle. `updateControls` sets the label, visibility, and required input.

When `setModelFieldValue` replaces edited Model ID or Configuration JSON, it
clears that field’s Undo and Redo history, including unrelated edits. This
applies to **Reset template**, plugin restoration and **Apply channel settings**.
Canceled or unchanged resets preserve history. Undo can still cross between
these editors. After a discard, focus other fields directly to undo their edits.

If Codex model, provider, or Harness controls encounter malformed `plugins.allow`,
the form keeps the typed JSON and focuses **Configuration JSON**. Use an array of
strings or remove the field. A refusal preserves the last applied model, provider,
Harness, and execution mode. Authentication can still change, clearing the prior
credential and showing the new method's fields without changing the model or JSON.

`canMergeModelCatalog` checks the provider model list before merging a selection.
If malformed, the form keeps the typed JSON, opens **Configuration**,
focuses **Configuration JSON**, and names `models.providers.<provider>.models` in
the warning. It sends no write request. [Correct the list and retry](../../reference/console/create-and-deploy.md#create-an-agent).

Before a model rewrite, `readModelConfiguration` rejects infinite values, including
nested numbers such as `1e400`, which serialization would replace with `null`.
The form retains the raw draft and focuses **Configuration JSON** with an inline
error. The check also stops **Create Agent** before writes. Replace the number with one
closer to zero and retry.

Submission still matches the primary Configuration model to `model.value` and
uses the normal server validation.

`configurationTemplate` enables Control UI with loopback origins on port 18789.
Compute supplies gateway authentication; Presets replace the starter unchanged.
[Native admin access](../agent-native-admin.md) owns HTTPS isolation.

### 3. Load repository options

`agents/repositories.mts:createRepositoryFields` loads `GET /namespaces/:namespaceId/agents/repository-options`,
authorized by Agent create, after permission allows create or Installation read succeeds
without an answer. A known refusal prevents the read and retry. Discovery requests optional
visible-ref descriptions. [Repository admission](../agent-repository-credentials.md) resolves
`repositoryAccess`. Failed discovery retains selections; retry rechecks policy. Only `503
REPOSITORY_OPTIONS_UNAVAILABLE` or `meta.notConfigured` (no `repository` settings), with no
retained selections, allows creation without bindings. Other failures block submission.

Repository access is optional and independent of model authentication. Native
Git uses its selected GitHub App Client and repository grants. Managed model Sources
follow [Source admission and delivery](../credential-source-lifecycle.md); legacy protected Git
follows [Git egress](../credential-source-egress.md).

### 4. Submit provisioning or an ordinary draft

`apps/controller/src/console/agents/create.mts:renderAgentForm`

[Per-repository access](../../guides/topics/agent-sandbox-policy.md#set-github-access-before-the-first-deployment)
defaults selected repositories to their delegated limits. Console confirms the saved
Agent before granting credential access. Deployment refuses stale policy versions with `409`.

With eligible scoped choices but none selected, **Create Agent** warns before deployment
without repository policy: adding per-repository access later can require a new Agent.
Selecting a repository changes the action to **Save Agent draft**.

Dedicated provisioning requires a ready Namespace. The Console sends inline Configuration
and credential references, including fixed Preset model Sources. Interactive model Source selection,
explicit `agent.credentialSources` and scoped Git require drafts.

**Retry provisioning request** uses `/retry` for a known job or resends the saved request
and ID. On recovery `409`, **Create Agent** reuses that ID. A `409` when retrying a
failed job triggers a new ID.

The **Model credential** picker (`createCredentialSourcePicker`) lists readable, ready
Namespace Sources for API-key/PAT presets or built-in Codex OAuth (`builtin_codex`, no
Template). **Add new credential…** enrolls through TokenService
and clears input. **Sign in with OAuth** starts device login. Save checks exact Source
`operate` and records the ID in `harnessAuth.sourceId` and `credentialSources`.

Capabilities do not report whether Compute supplies a Preset's fixed `runtime` binding. `checkRuntimeBinding` preflights it; a `harnessAuth.method` refusal disables **Create Agent** and names the required administrator action.

Before writes, `presets.mts:refuseUnused` or `repositories.mts:blocksCreate` blocks submit.
`renderAgentForm` checks the Agent name (`namespaces.mts:namespaceNameProblem`)
and workspace files (`agents/workspace.mts:workspaceFileProblem`); file errors select
their tab. If a readable Secret is denied `operate`, the form disables **Create
new Secret** and refuses a typed key that would create one. Managed Source
enrollment, existing Sources, OAuth, and already-saved Secrets are exempt.

`POST /namespaces/:namespaceId/agents/validate` checks name, unsaved values, staged channel
`secretBindings`, plugins, and planned `harnessAuth` (method only before enrollment; omitted
for ChatGPT sign-in). OCC authorizes Agent create, rejects cross-Namespace bindings, and
checks Configuration size, content, Driver admission, plugins, topology, and name conflicts
(`409`). Unbound channels return `400`. Validation writes nothing; actual writes check Secret
existence and `operate`. A timeout retains entries; retry **Create Agent**.
`list.mts:channelBindingRefusal` shows channel refusals only under Configuration JSON.

Slack requires ready static app and bot Sources. `createSlackCredentialBindingFields`
derives additional native names from unsaved Configuration and stages bindings before
validation. Console submits values and canonical bindings together. Directory/approver
discovery uses the bot `sourceId`; saves and lookups check exact Source `operate`.

Console posts `{kind: "agent", values, secretBindings}` to `.../configurations`,
confirms the response, then submits its ID, repository intent, plugins,
`initialWorkspaceFiles` and `workspaceDefaultsId` to `.../agents`. It checks the
returned Secret name and Namespace, Configuration values and bindings, and Agent
name, Namespace, Configuration and principal. An uncertain Configuration save locks
creation before Agent POST. Ask a [platform operator](../../guides/topics/audit-log.md#access-and-limitations)
to trace `openclaw.configurations.create` by Namespace, time and any request ID,
then [read the Configuration](../../reference/configuration.md#create-read-update-and-delete).
Follow [creation recovery](../../reference/console/create-and-deploy.md#create-an-agent) before another attempt.
An unrecognized success or uncertain Agent POST also locks creation.

Without repository bindings, Agent POST `403` uses `create.mts:agentSaveAccessReason`
to match Namespace Agent create, Configuration read/browser setup update, Harness Secret
operate, ServiceAccount read, or CredentialSource operate. Unnamed Secrets expose only
the permission; unmatched denials stay generic. The alert retains the request ID. Check
grants and Restrictions with an Installation administrator. With repository bindings, a
known rejection instead requires reloading current repository choices before retrying, or
starting a new draft; the Configuration remains saved and may be duplicated. An offered same-draft retry reuses
it. **Cancel** also leaves it saved. Unknown Source creation clears the key and stops the
save; check Credential Sources. Confirmed Sources survive failures. Success opens
`revision=draft`. OCC stages all four workspace textareas, including unchanged or empty values, outside Agent/Configuration for
[workspace setup](../workspace-files.md).

### 5. Grant Secret access and edit authentication

Known non-administrators skip IAM. Console rereads the Agent before grants, verifies its
principal against Agent POST on creation, and uses the fresh principal on retry. For a
model Secret or Source, it creates or reuses an exact `operate` AccessBinding. Deployment
checks effective access; a deny Restriction can still block use.

`create.mts:grantConfigurationSecretAccess` grants only staged channel Secrets matching
final same-Namespace `env` bindings. [Transactional native IAM can grant at deployment](../namespace-iam-policy.md#6-default-users-owners-and-deploy-time-grants)
if the caller has `operate`. Failure retains the Agent. **Retry credential access**
repeats verification when offered. With unreadable capabilities, a `403` hides retry
and directs deployment from the Agent page.

After a refused Installation read, **Your access** shows whether Agent `create`
is allowed, refused, or unchecked. When allowed,
`create.mts:loadNamespaceCapabilities` reads `GET /namespaces/:namespaceId/agent-capabilities`.
`packages/occ/src/installation-capabilities.ts:getNamespaceAgentCapabilities` checks
[Agent `create` on the requested collection](../../reference/authorization.md#authorization-decisions)
before resolving that Namespace by ID. The API returns `403` on denial and `404`
if an authorized request names a missing Namespace. The lookup needs no
Namespace `read` grant.

The form applies these capabilities as it applies the Installation's. The
Namespace response retains `modelCredentialSourcePresets` and device authorization, but
omits `agentProvisioning`, so the form saves a draft. When browser access is enabled,
the response includes `nativeAdmin` and the form offers **Enable browser chat**.
[Agent browser access](../../reference/agent-native-admin.md) owns the later
access checks. A failed permission read adds **Retry permission check**, which
rereads only that answer. A retry that refuses create shows the refusal a fresh load shows,
without the form. Failed Agent writes retain Configuration ID
and lock JSON/Harness for explicit reuse. First legacy GitHub drafts with saved grants
require **Review saved GitHub access**; failed or unconfirmed review blocks deployment
until review succeeds or the draft is reloaded and checked. Automatic GitHub App access
skips this legacy review. Writes never retry automatically; drafts save no version and start no runtime.

`agents/harness-auth.mjs` edits bindings and shows
[Secret identities](agent-editing.md#4-render-draft-revision-or-channels),
never values. Authentication source uses the shared form-field presentation;
issued-account lookup feedback stays inside its conditionally visible account field.
Switching methods hides that feedback without changing the lookup or saved choice.

## Debugging and Verification

- `tests/browser/console-agents.test.ts`, `console-agent-presets.test.ts`,
  `console-agent-repositories.test.ts`, and `console-create-agent-member.test.ts`
  exercise the form against the real controller.
- A refused write shows the API's reason and a request ID; inspect saved
  Configuration and Agent IDs before retrying.

## Related docs

- [Return to the parent flow](../platform-console.md)
- [Agent provisioning](../agent-provisioning.md)
- [Agent editing](agent-editing.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 08:00: Trace fixed model Sources. (authoring-run/1e6a74c3-3a5f-4c42-90aa-77cbec6d6150 - 204c08269b31b4e90eacaea8c68c4ba249dc6910)
- 2026-12-03 12:46: Trace catalog refusal and reload. (authoring-run/acadd204-2bb5-4e95-b510-6a14e3d7fbac - 0f7b19331790b5e487fb1b1917283b555a5603f1)
- 2026-11-25 18:02: Trace the Model credential picker. (authoring-run/8e16452d-53c6-4819-8002-1f5cbb5601bc - e80a503b866e06351b5557ef874183d96ab1f6b8)
- 2026-11-25 17:02: Trace reuse of a saved built-in Codex OAuth Source in the accompanying Console changes. (authoring-run/8b9726b9-2263-4930-b132-f170f536f67e - 3b195612619556d60097c9fbd0fbfbbd3ba9b0e7)
- 2026-11-25 11:30: Trace reuse and replacement of an existing managed model Source. (authoring-run/b55a110d-b732-438a-9cbf-aa5480016db9 - 105ffee9962176cf42fc7cfe013b8b94831435db)

- 2026-11-24 05:45: Reconcile Source enrollment with first-deployment repository warning. (authoring-run/816f6bc5-1b99-4a82-8903-be3d98e6dd07 - d6403c2401e338964f5486f8db2fcb40a3758448)
- 2026-11-24 04:58: Trace the first-deployment repository warning and draft action. (authoring-run/02daa2dc-277c-444c-bb4d-5589ee0579e9 - 840798ada6c310271e26b3004c25bd7b253d042c)
- 2026-11-23 07:52: Trace direct static Source creation and draft save in Console. (authoring-run/cc0bf76f-7449-4eac-b151-d064ddc9580e - e4a24549373e8e111a15ec6da6b753eca4449646)
- 2026-11-22 12:45:07 UTC: Trace matched Agent-save permission refusals, conditional same-draft retry, unknown outcomes, and the saved Configuration warning on Cancel. (authoring-run/0af8b944-e54e-4170-939f-bc90ca8b2967 - e46d3a6401a2b9040ac6001555baad26356c70a3)
- 2026-11-22 10:40: Trace pending and canceled model Secret choices. (authoring-run/cb3a3926-c616-4777-9f78-5da17d6d53bc - 0706f806d51c60465533b087ae9d0db5c87bc896)
- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)

- 2026-11-20 14:31: Trace tabs. (authoring-run/2a00b231-82dc-480a-a3af-9dd8215aefe0 - 5bf2ae7fd703197701f311098d734a10ed4ab593)

- 2026-11-18 10:15: Preserve authored `plugins.allow`, `plugins.deny` and an explicitly disabled native Codex entry across Harness switches, including unfinished JSON recovery. (authoring-run/658e4f7a-f9c1-4bea-8723-f9dfe9053b2f - 27aa612d2bafd819c734942d59125084a6c658eb)

- 2026-11-13 05:52: Trace Configuration Driver admission and cross-Namespace Secret binding checks before Agent creation saves resources. (authoring-run/09e9dfc6-0460-4492-905d-33d9fe7b60d4 - 4ecf71da20e0606cb4f78fc90551462af11b4981)

- 2026-11-12 19:08: Limit the Proxy bypass to Agents with ordinary Gateway sources. (authoring-run/9928fd4c-05a8-4ce6-b0d6-5322a30b0fe8 - 988124f27)

- 2026-11-12 18:36: Preserve credential registration refusals across empty status checks. (authoring-run/e0dff858-3588-44ee-9ffa-b67c8dd4dfe5 - 4478a18a7)

- 2026-11-12 16:13: Trace Agent create authorization, Namespace lookup, and browser-access capability discovery. (authoring-run/2aa6ee22-af84-4f68-8186-9da30e578f98 - a7d3cf24896836c7e1d05c5850749f4bfd042fe3)

- 2026-11-11 19:04: Keep ordinary Gateway model delivery independent of Git Proxy selection. (authoring-run/1e8e6ab1-7c1b-4d49-a362-2dc060e32bbb - aea0cb511)

- 2026-11-10 13:36: Show a confirmed repository-only Credential Proxy requirement before provisioning. (authoring-run/f0decdaf-c71f-47f9-b2e5-c5bd6b1dfee1 - 07c2a00c82e8a10635533eb1a27b110b52b90f14)
- 2026-11-05: A member reads the Namespace's Agent capabilities after a refused Installation read, registers a model Secret with a Credential Gateway, and opens the draft without an IAM request. (claude/session_01HzmRt1DGB79VEnEWHt7PRy)
- 2026-11-05 18:37: Explain the Configuration number range refusal on Create. (authoring-run/d006a89e-c176-48cc-8710-16d38835bbb9 - 5fd3fde4911e1640c354d69bb09f6f3d72445a05)
- 2026-11-04 22:06: Explain which Create Agent settings stay in place when an invalid plugin list blocks a Codex change. (authoring-run/386aa943-15cf-49cd-b53e-05831b4a7da0 - e109eba64ea0e81c02513f81f9c892a832dc1b69)
- 2026-10-25: The per-Secret `operate` remedy names an exact-Secret grant; the Agents list gives Create Agent's next step when Agent create is denied. (findings 2507, 2508)
- 2026-10-25: Refuse a typed model key, and disable the Preset's **Create new Secret**, where `operate` is denied on a readable Secret. (fix-2492, finding 2492)
- 2026-10-25: An inline Secret create rereads the `operate` answer before staging. (finding 2486)
- 2026-10-25: Secret fields and the Preset's existing Secret refuse readable Secrets the caller may not `operate`. (fix-2469, findings 2469, 2479)
- 2026-10-25: Send the Agent name to the preflight; mark and focus the name field when the preflight, provisioning or Agent create refuses it as taken. (fix-dogfood-r36, finding 2420)
- 2026-10-25 08:00: Refuse an operator-managed Preset when it opens where the Compute Driver refuses its binding (finding 2427). (fix-mutant-1025c)
- 2026-10-25 04:30: Run the preflight before a Credential Gateway registration too (finding 2406). (fix-postland-1025c - 44eebaad38)
- 2026-10-25 03:30: Run the preflight before provisioning saves the model Secret; trim placement advice the form cannot follow. (fix-postland-1025b - 2b1f510594)
- 2026-10-25 00:55: Name "no Sandbox Driver selected" as the reason Dedicated OpenClaw is disabled when the Installation lists Embedded. (finding 2384)
- 2026-10-25 00:30: Treat repository options with `meta.notConfigured` like the fixed-composition 503. (finding 2387)
- 2026-10-24 19:00: Check the Agent name and initial workspace files with the API's rules before any write. (fix-2339-2341)
- 2026-10-22 10:56: Confirm creation responses before granting access or continuing provisioning. (console-create-delivery-20261022 - eef3442ff)
- 2026-10-20 05:00: Split from the platform console flow's step 3. (docs-split-1020)
