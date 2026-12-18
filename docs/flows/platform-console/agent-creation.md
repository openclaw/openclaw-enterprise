---
created: 2026-10-20
updated: 2026-12-18
last_updated_session: authoring-run/42647bb7-cede-48d2-b1c8-60817adda464
---

# Console Agent creation

## Overview

The [Console](../platform-console.md) checks model, Plugins and repositories
before [saving or provisioning](../../reference/console/create-and-deploy.md) an Agent.

## Entry Points

- `apps/controller/src/console/agents/create.mts:renderCreateAgent` renders the
  form (`renderAgentForm`) and submits it.
- `apps/controller/src/console/agents/plugin-fields.mts:createPluginFields` and
  `agents/repositories.mts:createRepositoryFields` supply the plugin and repository fields.
- A signed-in caller with Namespace Agent `create`; each write is authorized again.

## Flow

```mermaid
graph TD
  Form["<b>Create Agent</b><br/>Model, Plugins, Git"] --> Gate{"<b>Check selections</b>"}
  Gate -->|Required Git missing| Refused["<b>Explain missing access</b>"]
  Form --> Provider["<b>Add model provider</b><br/>Save endpoint, format and models"]
  Provider -->|Reload Namespace catalog| Form
  Form --> Source["<b>Add new credential</b><br/>TokenService saves the Source"]
  Gate -->|Save draft| Config["<b>Save Configuration</b>"]
  Gate -->|Eligible guided setup| Queue["<b>Queue provisioning</b><br/>Inline Configuration"]
  Source -->|Select saved Source| Form
  Source -->|Unknown| Check["<b>Check Credentials</b><br/>before creating another"]
  Locked["<b>Creation locked</b><br/>Check original save"]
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
  class Gate,Refused,Locked,Recover,Check gate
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

`credential-source-picker.mts:createCredentialSourcePicker` lists readable Namespace Sources.
Selection retains the canonical ID. Failed discovery does not invalidate known IDs.
Credential or Harness changes clear incompatible choices and pending discovery.

### 2. Choose a model and starter Configuration

Create Agent and the credential editor require `savedModelProviders` for saved providers.
Installation administrators can add one. `applyVertexPreset` previews the
[Vertex AI endpoint](../../reference/drivers/kubernetes-compute/model-provider.md#vertex-ai-with-openai-chat-completions)
and matching Templates. After save, `namedProviderChoices` selects compatible providers
from the refreshed Namespace catalog. `model-provider-operations.ts:listModelProviders`
returns only eligible Templates and omits providers without one. Unpublishing clears
the links but retains the Installation record. On Agent reads and updates,
OCC reports `modelProviderUnpublished` without exposing the Template list.
`detail.mts` warns the editor and disables deployment. In
[`prepareUpdateAgent`](../../../packages/occ/src/agent-drafts.ts), unrelated edits
retain the binding and still require access to its Sources. Explicit selections
and deployment must pass the current Template checks.
`agent-credential-access.ts:selectedModelProvider` checks scope even before key enrollment.

`create.mts:updateModelConfiguration` preserves `plugins.allow` and
`plugins.deny`. Missing or empty allowlists remain unrestricted. Dedicated
Codex enables its plugin at startup after admission. Switching back through
Harness or JSON restores explicit `plugins.entries.codex.enabled: false`
unless edited or deleted. Server preflight and provisioning refusals leave
Configuration unchanged. See [runtime admission](../../reference/harness-execution.md#native-runtime-selection).

[Changing Sources](../../../apps/controller/src/console/agents/named-provider-choices.mts) cancels pending lookups.
[`SetupDiscovery.discoverAgentModels`](../../../packages/occ/src/setup-discovery.ts)
checks access and destination before and after TokenService resolves the credential.
OCC filters [models](../../../apps/controller/src/connections/model-discovery.ts)
by [provider mode](../../reference/drivers/kubernetes-compute/model-provider.md#saved-model-providers).
If `applyDiscoveredModels` fails, JSON and Undo survive. Fix the draft and **Retry model discovery**.

Saved providers show checklists; built-ins offer **Choose multiple models**.
`applyModelChoices` updates catalog and policies. Default selection sets
`agents.defaults.model`, preserving fallbacks. Saved Configurations and pending requests lock choices.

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

`canMergeModelCatalog` rejects malformed `models.providers.<provider>.models` before merging selections.
`readModelConfiguration` rejects infinite values like `1e400` before serialization replaces them with `null`.
Both preserve the draft, focus **Configuration JSON** and prevent writes.
[Correct the indicated field and retry](../../reference/console/create-and-deploy.md#create-an-agent).

On submit, `applyDiscoveredContextWindows` fills missing OpenClaw context windows by endpoint model ID.
The Console checks the primary against the selected provider and model. Server validation still applies.

`configurationTemplate` enables Control UI with loopback origins on port 18789.
Compute supplies gateway authentication; Presets replace the starter unchanged.
[Native admin access](../agent-native-admin.md) owns HTTPS isolation.

### 3. Load repository options

`agents/repositories.mts:createRepositoryFields` loads `GET /namespaces/:namespaceId/agents/repository-options`
after Agent create permission is confirmed or Installation read succeeds without an answer.
A known refusal blocks discovery and retry. Requests can include visible-ref descriptions.
[Repository admission](../agent-repository-credentials.md) resolves `repositoryAccess`.
Discovery failure retains selections; retry rechecks policy. Only `503 REPOSITORY_OPTIONS_UNAVAILABLE`
or `meta.notConfigured`, with no selections, allows creation without bindings.
Other failures block submission.

`create.mts:captureDraft` retains the shared Git choice separately from removed
repositories' Read history. Refresh restores both.

Native Git uses its GitHub App Client and repository grants independently of
[model Source admission](../credential-source-lifecycle.md).

### 4. Submit provisioning or an ordinary draft

`apps/controller/src/console/agents/create.mts:renderAgentForm`

[Per-repository access](../../guides/topics/agent-sandbox-policy.md#set-github-access-before-the-first-deployment)
defaults to delegated limits. Add a repository to **Save Agent draft**.
**Create Agent** warns when you skip available repositories. Select them
in the draft before deployment to request access. The Console saves these choices in
`repositoryAccess`.

Guided provisioning requires Dedicated support and a ready Namespace. It accepts
a selected or fixed Preset model Source and Configuration bindings. Binding a Plugin
account, setting other `agent.credentialSources` directly or adding scoped Git saves a draft.
Guided creation sends **Development mode** to `/agents/provision`. It starts
unchecked and applies to that deployment. **Retry provisioning request** calls
`/retry` or resends the request with the original ID and development choice.
Retrying after a failed job returns `409` uses a new ID.

Preflight and save send `modelProviderId`. [OCC resolves models and endpoint](../harness-execution-topology.md#1-freeze-gateway-and-harness-settings).
Provider limits [override saved windows](../../../packages/occ/src/configured-harness.ts).

**Model credential** lists readable, ready Namespace Sources from approved
Templates. Only **Add new credential…** loads matching Templates for selection. For manual OAuth,
[`harness-auth.mts`](../../../apps/controller/src/console/agents/harness-auth.mts)
offers browser consent and selects the returned Source. Other Sources follow
[delivery profile rules](../../reference/credential-sources/managed-static.md#console).

`create.mts:openModelCredentialDialog` checks placement before
[creating a static Source](credential-sources.md#3-register-a-static-source).
Cancel retains the selection. Save selects the new Source. The Agent records
its ID in `harnessAuth.sourceId` and `credentialSources`. Known bindings
require Source `operate`, not discovery `read`.

For a Preset's fixed `runtime`, `checkRuntimeBinding` checks Compute support. A
`harnessAuth.method` refusal disables **Create Agent** and explains the remedy.

Before the Agent save, `presets.mts:refuseUnused` and `repositories.mts:blocksCreate` reject
invalid selections. `renderAgentForm` checks names and workspace files. File errors
select their tab. Source enrollment and selection remain separate from OAuth login.

`POST /namespaces/:namespaceId/agents/validate` checks name, unsaved values, staged channel
`secretBindings`, plugins, and planned `harnessAuth` for a draft.
The earlier placement check supplies the method before the Source exists. OCC authorizes Agent create, rejects cross-Namespace bindings, and
checks Configuration size, content, Driver admission, plugins, topology, and name conflicts
(`409`). Unbound channels return `400`. Validation writes nothing; saves check credential
existence and exact `operate`. A timeout retains entries; retry **Create Agent**.
`list.mts:channelBindingRefusal` shows channel refusals only under Configuration JSON.

Slack derives native credential names through `createSlackCredentialBindingFields`; directory lookup uses the bot `sourceId`. The Configuration editor stages non-Slack static Gateway Source bindings by explicit environment name. Console submits canonical `secretBindings` with values; admission checks exact Source `operate` and delivery support.

Console posts `{kind: "agent", values, secretBindings}` to `.../configurations`,
confirms the response, then submits its ID, repository intent, plugins,
`initialWorkspaceFiles` and `workspaceDefaultsId` to `.../agents`. It checks the
returned Source name and Namespace, Configuration values and bindings, and Agent
name, Namespace, Configuration and principal. An uncertain Configuration save locks
creation before Agent POST. Ask a [platform operator](../../guides/topics/audit-log.md#access-and-limitations)
to trace `openclaw.configurations.create` by Namespace, time and any request ID,
then [read the Configuration](../../reference/configuration.md#create-read-update-and-delete).
Follow [creation recovery](../../reference/console/create-and-deploy.md#create-an-agent) before another attempt.
An unrecognized success or uncertain Agent POST also locks creation.

Without repository bindings, Agent POST `403` uses `create.mts:agentSaveAccessReason`
to match Namespace Agent create, Configuration read/browser setup update, ServiceAccount read, or exact Credential Source operate. Unmatched denials stay generic. The alert retains the request ID. Check
grants and Restrictions with an Installation administrator. With repository bindings, a
known rejection instead requires reloading current repository choices before retrying, or
starting a new draft; the Configuration remains saved and may be duplicated. An offered same-draft retry reuses
it. **Cancel** also leaves it saved. An uncertain Source write clears the key and blocks repeat creation. Check Credentials. Confirmed Sources survive failures. Success opens
`revision=draft`. OCC stages all four workspace textareas, including unchanged or empty values, outside Agent/Configuration for
[workspace setup](../workspace-files.md).

### 5. Delegate credential access and edit authentication

Deployment admission checks the caller's exact Source `operate` and, with transactional native IAM, delegates that exact access to the Agent principal. Direct model and Configuration bindings use this owner; the Console sends no direct Source grant mutation. Preserve the existing managed Proxy grant and retry workflow where the profile requires explicit Agent access. An administrator verifies the freshly read Agent principal before that grant. A denied Restriction can still prevent use.

After a refused Installation read, **Your access** shows whether Agent `create`
is allowed, refused, or unchecked. When allowed,
`create.mts:loadNamespaceCapabilities` reads `GET /namespaces/:namespaceId/agent-capabilities`.
`packages/occ/src/installation-capabilities.ts:getNamespaceAgentCapabilities` checks
[Agent `create` on the requested collection](../../reference/authorization.md#authorization-decisions)
before resolving that Namespace by ID. The API returns `403` on denial and `404`
if an authorized request names a missing Namespace. The lookup needs no
Namespace `read` grant.

The form applies these capabilities as it applies the Installation's. The
Namespace response retains the selected model delivery hint, `modelCredentialSourcePresets` and device authorization, but
omits `agentProvisioning`, so the form saves a draft. When browser access is enabled,
the response includes `nativeAdmin` and the form offers **Enable browser chat**.
[Agent browser access](../../reference/agent-native-admin.md) owns the later
access checks. A failed permission read adds **Retry permission check**, which
rereads only that answer. A retry that refuses create shows the refusal a fresh load shows,
without the form. Failed Agent writes retain Configuration ID
and lock JSON/Harness for explicit reuse. Writes never retry automatically; drafts save no version and start no runtime.

`agents/harness-auth.mjs` edits bindings and shows
[Credential Source identities](credential-sources.md),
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

- 2026-12-18 22:44: Trace draft edits after unpublishing. (authoring-run/d31eded1-074b-4d45-acb7-320a6ee01d4f - 72adc96964ec494875f0e9fa0882c1cc81f48da1)
- 2026-12-18 19:36: Trace Namespace Templates, preflight and unpublishing. (authoring-run/42647bb7-cede-48d2-b1c8-60817adda464 - 4aa53620347a06f21b361243c7f980b55b63a559)
- 2026-12-18 19:07: Trace discovered context windows. (authoring-run/c96d95a6-ef87-4bc9-9b1a-6cab6cce10d7 - 06c49030fdd42d2549ff092d72e1b504aa42d230)
- 2026-12-18 18:19: Trace the Vertex AI preset. (authoring-run/51ab5de0-be2b-4c0c-ad50-16dae15a0847 - bf76f022b3232e8466f68cae2fb2b82603a7cf05)
- 2026-12-18 07:21: Choose a Template only for enrollment. (authoring-run/7e913446-3610-477f-aff5-98deffc6bc52 - 6a093985fca32cfebd22da37421e32d89dfde66d)
- 2026-12-18 02:10: Check saved provider support before account enrollment. (authoring-run/a802a331-c31b-4b98-9497-096865ff9f2e - 667ecd6141a776f297e9cd083e2a487f124cb0ce)
- 2026-12-17 23:40: Remove the separate repository policy review before deployment. (authoring-run/4211d8eb-45c9-4ae9-b086-2aba8668a6c3 - f20897d66e18902b7a3c40992f2158f769be7ea7)
- 2026-12-17 22:28: Trace account selection for a saved Model Provider. (authoring-run/25cfba32-f5c4-4473-90c2-6b331e3bdb26 - 0086c25c9a736f3f147373cc498689c2171b68d3)
- 2026-12-17 19:31: Trace model lookup in OCC. (authoring-run/75931e4d-87bc-4be2-a0f7-f0fe3d50ea07 - 211ac0b8321dea31c0534ef95c3d87302aad26fb)
- 2026-12-16 11:23: Trace adding a provider before choosing its models and default. (authoring-run/2d546e68-2ce6-4639-91fc-91997c9781c5 - 296f1f205e)
- 2026-12-16 00:59: Trace model discovery after Source selection. (authoring-run/46423dec-5bd5-493a-afd7-0d630b9364d5 - 623c10cd610c076886fc5076b44753ed5d72a080)
- 2026-12-15 21:12: Trace the model checklist and the default for new sessions. (authoring-run/f1c0b9e3-4b04-4f71-8a2e-4640aa8f010f - 45711434f13cbd676c99b4026f9410bd8fc03915)
- 2026-12-15 03:39: Preserve shared Git access on refresh. (authoring-run/b7028b67-e384-43d0-adc7-a716ecfe3588 - 340b293db24f370cce5732247fb51db954f1971c)
- 2026-12-14 19:00: Trace saved provider selection and Source matching. (authoring-run/998545ab-3c6e-40d5-99e7-2a7fac0b2de5 - 882dc0f3c3739aa85b0fe4a8c5d93caa84bc5c13)
- 2026-12-14 14:48: Clarify repository selection and the first deployment warning. (authoring-run/f647b437-7471-4106-b2f0-5e33b8823187 - e924021564)
- 2026-12-10 16:38: Trace separate Source creation and selection before the Agent save. (authoring-run/60329860-9d80-4706-9de8-dcbf76b589c3 - 066513055089a6f5f3123afedfd881fd00e3934d)
- 2026-12-07 22:26: Trace development opt-in during guided creation and recovery. (authoring-run/18e3f57f-f405-4556-99ad-9fe40049c439 - cf05ac70fe37e165ddec22b873720724e2b373c3)
- 2026-12-04 16:47: Trace Configuration Source selection and preserve guided Preset provisioning. (authoring-run/b14a8318-a87d-44a4-a956-c51e4a48ce82 - 30f02fe5be7b2bd8c4220b0b4a4ea361c926c695)
- 2026-12-04 16:47: Explain Embedded model Source selection and keep guided Preset eligibility. (authoring-run/b14a8318-a87d-44a4-a956-c51e4a48ce82 - 30f02fe5be7b2bd8c4220b0b4a4ea361c926c695)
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
