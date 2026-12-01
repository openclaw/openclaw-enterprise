---
created: 2026-10-20
updated: 2026-11-26
last_updated_session: authoring-run/d31dceff-ccfa-45ce-87c9-dd7496e7e787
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
  flowchart:
    nodeSpacing: 24
    rankSpacing: 32
---
flowchart TB
  Form["<b>Create Agent</b><br/>Model, Plugins, Git"] --> Gate{"<b>Check selections</b>"}
  Gate -->|Required Git missing| Refused["<b>Explain missing access</b>"]
  Gate -->|Enroll a model Source| Source["<b>TokenService</b><br/>Enroll credential"]
  Gate -->|Source already saved,<br/>scoped Git, or other draft| Draft["<b>Save Agent draft</b><br/>Configuration and bindings"]
  Gate -->|Eligible guided setup| Queue["<b>Queue provisioning</b><br/>Inline Configuration"]
  Source --> Draft
  Queue --> Worker["<b>Worker</b><br/>Create and deploy"]
  Draft -->|When needed| Grants["<b>Confirm grants</b><br/>Repository and credential"]

  classDef stored fill:#e4eff8,stroke:#547995,color:#17344a
  classDef action fill:#e2f1ed,stroke:#4c7b6d,color:#143a30
  classDef gate fill:#fbefdc,stroke:#9d733b,color:#52370e
  class Form,Draft,Queue stored
  class Source,Worker,Grants action
  class Gate,Refused gate
```

## Execution Trace

### 1. Edit plugin selections and discover plugins

`agents/plugin-fields.mjs:createPluginFields` edits Agent `plugins` separately
from Configuration. Invalid JSON and untouched fields survive; clearing overrides
restores inheritance. Submission, uncertain outcomes, or invalid JSON lock editing.
The selected Harness's entry in `capabilities.pluginCatalogs` defines the policy controls.
A credential/access reminder sits beside the expandable
**Access and credential setup** disclosure. Instructions, list, and details
scroll within the dialog; search and pagination remain reachable.
While mounted, Available and Configured retain separate selected plugins, queries,
tool filters, and expanded rows without fetching pages or changing drafts.
Removed selections clear their details; discovery resets clear both tabs.

`agents/plugin-discovery.mts:createPluginDiscovery` (`loadCatalog`, `loadTools`) uses
a ready model CredentialSource reference for [credential-scoped Codex discovery](../agent-plugins.md#credential-scoped-discovery).
Console does not send a Secret or raw token for discovery. Pagination is upstream;
filtering is local. Credential, provider, and Harness changes invalidate pending reads.

Fields for model Namespace Secrets use the shared
[Secret picker](agent-editing.md#4-render-draft-revision-or-channels). When a field first opens,
`renderCreateAgent` reads `GET /namespaces/:namespaceId/permissions/secrets`: the readable
Secrets the caller may not `operate`, reported only to a caller with Namespace read and Agent
`create`. Agent create and Configuration create refuse such a Secret, so each
field lists it disabled with its reason and never stages it; the Preset's **Use existing Secret**
list does the same, and **Use Preset** refuses it. A permission reread, a refused create or an
inline Secret create reads the answer again. A failed read keeps the last answer, or marks
none before any answer.

`secret-picker.mts:bindSecret` waits for the permission answer. During a model Secret
choice, `renderAgentForm` blocks submission. A provider or authentication method change
calls `clearModelCredential`, which clears the choice and its hint. A late answer cannot
restore that choice or replace a newer one. Accepting a choice marks the draft as edited.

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
`renderAgentForm` toggles `manualModel`, calls `updateModelConfiguration` and
`updateControls`, and moves focus. Manual mode preserves `model.value` and clears
the dropdown. `resetModelChoices` restores the current provider's list after
Configuration JSON changes too. It retains listed models and otherwise clears both
inputs. Provider and authentication changes normally reset the model.
`updateControls` sets the button label, visibility, and required input. Returning
preserves credentials and unrelated Configuration. A saved Configuration or pending
request locks the toggle.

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
If malformed, the form keeps the typed JSON, opens **Advanced settings**,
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
which authorizes Agent create. The form waits for permission to allow Agent create,
or a successful Installation read without an answer. A known refusal prevents the read
and offers no retry. Discovery requests optional descriptions for visible refs.
[Repository admission](../agent-repository-credentials.md) resolves submitted
`repositoryAccess`. Failed discovery retains draft selections; retries recheck current
policy. Only `503 REPOSITORY_OPTIONS_UNAVAILABLE` or `meta.notConfigured` (no
`repository` settings), with no retained selections, permits creation without bindings.
Other failures block submission.

Repository access is optional and independent of model authentication. Native
Git uses its selected GitHub App Client and repository grants.
[Source admission and delivery](../credential-source-lifecycle.md)

### 4. Submit provisioning or an ordinary draft

`apps/controller/src/console/agents/create.mts:renderAgentForm`

[Per-repository access](../../guides/topics/agent-sandbox-policy.md#set-github-access-before-the-first-deployment)
defaults selected repositories to their delegated limits. The API saves the Agent
draft and grants in one transaction. Console confirms the grants before granting
credential access. Deployment refuses stale policy versions with HTTP 409.

With eligible scoped repository choices but none selected, **Create Agent** warns before requesting deployment without a repository policy. Selecting a repository changes the action to **Save Agent draft**.

Eligible guided provisioning uses inline Configuration and Secret references. The
**Model credential** picker (`harness-auth.mts:createModelCredentialSourceField`)
lists readable, ready Namespace Sources compatible with the selected API-key/PAT
preset or built-in Codex OAuth consent (`builtin_codex`, no Template). Reuse
skips enrollment and login. Save checks exact Source `operate` and records its ID
in `harnessAuth.sourceId` and `credentialSources`. **Add new credential…** enrolls
a key or PAT through TokenService and clears the input; **Sign in with OAuth**
starts device login. Both bind the resulting Source.

Capabilities do not report whether Compute supplies a Preset's fixed `runtime` binding. `checkRuntimeBinding` preflights it; a `harnessAuth.method` refusal disables **Create Agent** and names the required administrator action.

Before writing, `create.mts:renderAgentForm` checks the Agent name (`namespaces.mts:namespaceNameProblem`) and workspace files (`agents/workspace.mts:workspaceFileProblem`); a file error opens Advanced settings. If the permission answer denies any readable Secret, the form disables **Create new Secret** and refuses a typed key because a new Secret has no `operate` grant. It then checks the name, draft values with staged channel
`secretBindings`, plugins and the planned `harnessAuth`
(only the planned method for a credential it saves next; none for
ChatGPT sign-in) with
`POST /namespaces/:namespaceId/agents/validate`. After Agent create authorization,
OCC rejects Configuration Secret bindings that name another Namespace, then applies
Configuration create's size, content, and required Configuration Driver admission checks
to the unsaved Configuration. It next checks the Agent's plugins and topology, then refuses
a name another Agent has with Agent create's `409`. A channel token reference without a
binding receives Configuration create's `400`. Preflight writes nothing; Secret existence
and `operate` checks stay with the actual writes. `list.mts:channelBindingRefusal` shows
the channel refusal, and the same one from
provisioning, only under the Configuration JSON;
the Slack drawer requires ready static app and bot Credential Sources while Slack is enabled. For additional native Slack references, `createSlackCredentialBindingFields` derives names from the unsaved Configuration and stages their Source bindings before validation. Console submits values and canonical bindings together. Directory and approver discovery use the selected bot `sourceId`; save and lookup check exact Source `operate`. It then posts
`{kind: "agent", values, secretBindings}` to `.../configurations` and submits its ID,
plugins, `initialWorkspaceFiles`, and `workspaceDefaultsId` to `.../agents`.
Console checks the returned Secret name and Namespace, the Configuration values and bindings
it sent, and the Agent name, Namespace and Configuration. Before granting credential access it
reads that Agent and confirms its service principal matches the create response. A mismatch
stops the grant; **Retry credential access** reads the saved Agent again without recreating it.
An unrecognized success leaves the outcome unknown and blocks another create.
On an ordinary Agent POST `403`, `create.mts:agentSaveAccessReason` compares
the complete API denial with the request. It checks Agent create in this Namespace,
Configuration read on the saved ID, and Configuration update for browser setup.
It names Secret operate or ServiceAccount read for the selected Harness reference,
or CredentialSource operate for a submitted source. An unnamed Secret refusal
identifies the permission alone. Other denials stay generic. Members can ask an
Installation administrator to check access. Administrators can review grants and
IAM Restrictions. The alert keeps the request ID. Once access changes, a manual
**Create Agent** retry in this draft reuses the Configuration.
**Cancel** warns that the saved Configuration remains and a fresh draft can save
another. An uncertain Agent write stays locked.
If Source creation has an unknown outcome, Console clears the key, stops the save,
and asks the caller to check Credential Sources before another action. A confirmed
Source is reused if a later step fails.
If the Console times out waiting for validation, it stops before the save step,
keeps the form entries, and lets the caller select **Create Agent** to try again.
Success opens `revision=draft`.
OCC stages all four workspace textareas, including unchanged/empty values, outside
Agent/Configuration for [workspace setup](../workspace-files.md).

### 5. Grant Secret access and edit authentication

`create.mts:grantConfigurationSecretAccess` grants exact Secret `operate` for final
same-Namespace `env` bindings. Failure retains the Agent; **Retry credential access**
rereads grants without duplication. A session known not to administer the Installation sends
no IAM request and opens the saved draft: the member's
[deploy writes these grants](../namespace-iam-policy.md#6-default-users-owners-and-deploy-time-grants).
After a refused Installation read, **Your access** shows whether Agent `create`
is allowed, refused, or unchecked. When allowed,
`create.mts:loadNamespaceCapabilities` reads `GET /namespaces/:namespaceId/agent-capabilities`.
`packages/occ/src/installation-capabilities.ts:getNamespaceAgentCapabilities` checks
[Agent `create` on the requested collection](../../reference/authorization.md#authorization-decisions)
before resolving that Namespace by ID. The API returns `403` on denial and `404`
if an authorized request names a missing Namespace. The lookup needs no
Namespace `read` grant.

The form applies these capabilities as it applies the Installation's. The
Namespace response omits
`agentProvisioning`, so the form saves a draft. When browser access is enabled,
the response includes `nativeAdmin` and the form offers **Enable browser chat**.
[Agent browser access](../../reference/agent-native-admin.md) owns the later
access checks. A failed permission read adds **Retry permission check**, which
rereads only that answer. A retry that refuses create shows the refusal a fresh load shows,
without the form. Failed Agent writes retain Configuration ID
and lock JSON/Harness for explicit reuse. Writes never retry automatically; drafts
save no version and start no runtime.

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

- 2026-11-25 18:02: Trace the Model credential picker. (authoring-run/8e16452d-53c6-4819-8002-1f5cbb5601bc - e80a503b866e06351b5557ef874183d96ab1f6b8)
- 2026-11-25 17:02: Trace reuse of a saved built-in Codex OAuth Source in the accompanying Console changes. (authoring-run/8b9726b9-2263-4930-b132-f170f536f67e - 3b195612619556d60097c9fbd0fbfbbd3ba9b0e7)
- 2026-11-25 11:30: Trace reuse and replacement of an existing managed model Source. (authoring-run/b55a110d-b732-438a-9cbf-aa5480016db9 - 105ffee9962176cf42fc7cfe013b8b94831435db)

- 2026-11-24 05:45: Reconcile Source enrollment with first-deployment repository warning. (authoring-run/816f6bc5-1b99-4a82-8903-be3d98e6dd07 - d6403c2401e338964f5486f8db2fcb40a3758448)
- 2026-11-24 04:58: Trace the first-deployment repository warning and draft action. (authoring-run/02daa2dc-277c-444c-bb4d-5589ee0579e9 - 840798ada6c310271e26b3004c25bd7b253d042c)
- 2026-11-23 07:52: Trace direct static Source creation and draft save in Console. (authoring-run/cc0bf76f-7449-4eac-b151-d064ddc9580e - e4a24549373e8e111a15ec6da6b753eca4449646)
- 2026-11-22 12:45:07 UTC: Trace matched Agent-save permission refusals, conditional same-draft retry, unknown outcomes, and the saved Configuration warning on Cancel. (authoring-run/0af8b944-e54e-4170-939f-bc90ca8b2967 - e46d3a6401a2b9040ac6001555baad26356c70a3)
- 2026-11-22 10:40: Trace pending and canceled model Secret choices. (authoring-run/cb3a3926-c616-4777-9f78-5da17d6d53bc - 0706f806d51c60465533b087ae9d0db5c87bc896)
- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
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
