---
created: 2026-09-21
updated: "2026-12-07"
last_updated_session: "authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667"
---

# Agent Presets flow

## Overview

The Console renders a Namespace Preset into an independent Configuration and Agent draft
through existing APIs. Deployment follows
[version admission](configuration-driver/persistence-and-revisions.md).

## Entry Points

- [Preset file loader](../../apps/controller/src/composition/installation-presets.ts):
  `loadInstallationPresets` reads `presets.includeDefaults` and `presets.files` before Driver composition.
  Bundled defaults are `default-codex`, **Standard Codex**, and **Standard OpenClaw**; the custom SWE Agent
  file is loaded only when explicitly listed.

- Source: `packages/contracts/src/api/routes.ts:occApiRoutes`.
- [Preset routes](../../packages/contracts/src/api/routes.ts): authenticated
  collection and exact-resource operations in a Namespace.
- [OCC Preset methods](../../packages/occ/src/preset-operations.ts): `createPreset`,
  `updatePreset`, `listPresets`, `getPreset`, and `deletePreset` own lifecycle.
- [CLI](../../internal/occcli/cli.go): `presetCommand` provides `occ preset list`,
  `get`, and `delete` over the same routes; create and update stay HTTP-only.
- [Console selector](../../apps/controller/src/console/agents/presets.mts):
  `createPresetFields` requires a selected Namespace and an authenticated user.
  Saving also needs the existing Configuration, Agent, and credential grants.

## Flow

```mermaid
graph TD
  S0["API startup with defaults enabled"] --> S1["Authorize and lock eligible Namespaces"]
  S1 --> S2["Create missing defaults and refresh eligible copies"]
  S2 --> C
  N["Authorized Namespace creation"] --> S2
  A["Operator creates or updates a Preset"] --> B["OCC checks the grant"]
  B --> W["OCC locks the Namespace and checks the grant again"]
  W -->|Allowed| V["OCC validates any submitted template"]
  W -->|Denied| P["Return 403"]
  V --> C["Store Namespace-owned Preset"]
  C --> D["Console reads selected Preset once"]
  D --> E["User supplies variables and selects Use Preset"]
  E --> F["Renderer copies launch settings"]
  F --> G["Form fills; user edits and saves ordinary draft"]
  U["New form opens with No Preset"] --> G
  G --> S["Resolve credential binding or storage"]
  S --> H["Configuration API admits and saves"]
  S -->|Unknown write| X["Lock creation; check affected resource"]
  H -->|Unknown| X
  H --> I["Agent API admits and saves"]
  I -->|Credential grant needed| O["Create or reuse exact AccessBinding"]
  I -->|No grant needed| J
  O --> J["Independent Agent draft"]
  O -->|Grant fails| R["Keep Agent and show recovery options"]
  F -->|Invalid variable| E
  I -->|Confirmed refusal| K["Keep Configuration ID for safe retry"]
  I -->|Unknown| X
  J -->|Legacy review required| GHR["Review saved GitHub access"]
  GHR -->|Confirmed| L["Credential preparation and version admission"]
  GHR -->|Failed or unconfirmed| Blocked["Block deployment"]
  J -->|Review not required| L
```

## Execution Trace

Before serving requests, [migration 0024](../../migrations/0024_agent_presets.sql)
creates Preset storage and adds Preset CRUD grants to the unchanged built-in
administrator Role. Its guarded update preserves customized Roles; the exact
[eligibility rules](../reference/presets.md#crud-and-permissions) belong to the Preset contract.

### 1. Include configured defaults

`apps/controller/src/composition/installation-presets.ts:loadInstallationPresets`

The loader validates the opt-in boolean, file list, names and templates; reads bundled
JSON; and resolves explicit paths beside startup YAML. It rejects missing, malformed,
invalid or duplicate-name files. A file matching a bundled name replaces that default
and triggers `presets.bundled-default-shadowed` . API and worker share the unwatched
startup snapshot and source path; only the API applies defaults and logs warnings.
[Production composition](../../apps/controller/src/composition/production.ts) and
[development composition](../../apps/controller/src/composition/development-postgres.ts)
pass definitions to `ControllerOptions.defaultPresets` , select Configuration and IAM
Drivers, then try persisted Installation administrators in turn. Startup fails only if
none can seed Namespace Presets. Native templates remain bundled; OCC owns lifecycle.
Seeding and rendering copy the
[standard Codex artifact](../../deploy/presets/standard-codex.json) policy
([build hosts](../guides/topics/standard-codex-preset.md#build-network-allowlist)); the
deployed Codex plugin enforces it. Regardless of defaults, `loadBundledPresetVersions`
loads every version in `deploy/presets/archive/versions.json` into
`ControllerOptions.bundledPresetVersions` . `tests/conformance/presets.test.ts` requires
archiving previous versions when bundled files change.

`packages/occ/src/preset-operations.ts:initializeDefaultPresets`

Initialization authorizes Installation administration, locks Namespaces in ID order
in one transaction, and skips failed/deleting Namespaces. Missing names require
Preset create permission and template/Driver validation; creation is stored and audited. A deny Restriction leaves
the name missing and logs `presets.default-create-skipped`; a missing grant needs
another administrator. With refresh enabled, the configured name and template must
equal the current bundled definition, and the stored copy must match a superseded
version of that same bundled file and name. An identical configured file qualifies;
a customized one does not. Refresh requires `preset:update`, keeps the ID, and audits
`source: installation-defaults-refresh`. A refused refresh keeps the copy and logs
`presets.default-refresh-skipped`. Startup first skips deny-Restriction refusals;
if no administrator can initialize, it skips all refused refreshes. Fixing access
allows a later refresh. Other copies stay unchanged; other failures roll back and
prevent API startup. Namespace creation uses the same
helper before queuing provisioning, so denied or invalid defaults also roll back
the new Namespace. Disabling defaults leaves persisted copies alone.

### 2. Admit and store a template

`apps/controller/src/index.ts:createFastifyApp` gives Preset POST/PATCH a
transport budget for 1 MiB templates, JSON escapes and the envelope; overflow
returns 413. Their `onRequest` hook runs `authorizePresetWrite`: callers without
the grant get 403 before any body is read.

`packages/occ/src/preset-operations.ts:createPreset`

[OCC](../../packages/occ/src/preset-operations.ts) checks the collection grant,
locks the Namespace, rechecks permission and requires a ready Namespace.
[`normalizePresetTemplate`](../../packages/contracts/src/presets.ts) copies the
template and fills omitted `namespaceId` fields in Harness authentication and
Configuration Secret binding sources. Explicit IDs must match the Namespace.
Validation checks structure, declarations, default types and credential references.
It rejects literal credentials. Password variables cannot have defaults and must
occupy the entire `agent.harnessAuth.secret` field.
`validatePresetLaunchFields` uses the shared tokenizer to distinguish declared,
unescaped variable tokens from literal launch fields. Tokens wait for launch,
including tokens with defaults; other text receives Agent create's rules.
When native values exist, OCC and the selected Configuration Driver's
`validateValues` check their credential rules. They defer a Gateway password only
when the partial renderer identifies an unresolved whole-string variable at that
exact field. The completed Configuration must contain an accepted credential
reference. A missing Driver validation capability fails closed.

`packages/occ/src/preset-operations.ts:updatePreset`

PATCH checks `preset:update` on the target before and after locking the Namespace.
It then locks the Preset and atomically replaces any submitted template in
[`occ.presets`](../../packages/occ/src/state/postgres-state.ts).

`packages/occ/src/preset-operations.ts:deletePreset`

The [DELETE handler](../../apps/controller/src/http/presets.ts) and OCC's
`deletePreset` request `READ COMMITTED`. An enclosing transaction must
explicitly request this isolation level. On PostgreSQL, `holdAuthority`
locks the request session when present, then takes the shared IAM configuration
lock. OCC checks `preset:delete` before lookup and locks the Namespace.
`deletePresetInState` rechecks permission, locks the target and deletes its
AccessBindings and the Preset. The handler stages an observation for [delivery after commit](audit-ledger.md). Locks last until the transaction ends.

AccessBinding deletion takes the same Namespace lock. With Native IAM on
PostgreSQL at `READ COMMITTED`, the recheck sees withdrawals committed during
the wait. PATCH and DELETE return 403 if permission was lost. Mutation and
denial audits omit templates and variable values. Namespace deletion can
remove [unmodified defaults](../reference/presets.md#bundled-default-upgrades)
in its own transaction.

### 3. Read and render the selected copy

`apps/controller/src/console/agents/presets.mts:createPresetFields`

`agents/create.mts:renderCreateAgent` opens **Basics** with **No Preset**.
[The chooser](../../apps/controller/src/console/agents/presets.mts) lists visible
Presets with Namespace `read` and reads each selection once. **Start with default
Preset** applies `default-codex` after any variables. **No Preset** clears an
applied draft unless declined.

`console-assets.ts:readConsoleAsset` serves the public
[`default-codex`](../../deploy/presets/default-codex.json) as
`/console/default-codex-preset.mjs`. `configurationTemplate` uses this base for
empty templates, reset and Harness transitions, adding model routing. Installed
Namespace templates are never exposed by that module.

The chooser prefills typed defaults. Multiline strings preserve exact line endings in
untouched defaults and restored drafts; edits use browser LF. Empty strings override
defaults. Only referenced variables without defaults are required. Passwords use a
masked new token or existing same-Namespace Secret. The chooser reads Secret metadata,
validates the original template and substitutes the reference in a temporary copy. Mode
changes discard tokens; stale catalog responses cannot replace later selections.
**Use Preset** calls the shared
[`renderPresetTemplate`](../../packages/contracts/src/preset-variables.mts), which walks
JSON once, rejects missing or mistyped inputs and duplicate rendered native keys, and
preserves runtime placeholders and unresolved SecretRefs.

For an older Preset with a non-null, non-text primary model that current Controller
admission refuses, `agents/create.mts:renderAgentForm` rejects the selected primary
and leaves the form unchanged. The chooser requires text and retains entered variables;
select another Preset or ask a Preset editor to fix the template. Null primaries remain
unset so users can choose a model; partial Presets and valid roster-only selections
still open.

Rendering makes no requests. **Use Preset** copies settings and temporary grant
metadata, moves passwords to the masked input and clears detached controls.
Later template edits leave the draft intact. Replacement and restart confirm discard.

Before creation or `create.mts:savePatSource`, `refuseUnused` focuses an unused
choice and blocks writes. Even during list reload or failure, users can dismiss
a restored choice and keep their draft. Late results respect dismissal. A failed
list otherwise disables selection. Saved credentials and uncertain writes lock
selection and restart.

The form retains chooser state and each variable's `configuration.values` path. If a
Create refusal starts `Configuration setting <path>`, names a setting filled by a Preset
variable, and the submitted value still matches the rendered value, the form names those
variables and offers **Change** with their labels. While restart is enabled, **Change**
opens an unfilled form whose chooser restores the kept state, marks those fields with
the server's sentence and focuses the first. Feedback names variables, never values. A
quoted segment such as `models["openai/gpt 5"]` is one key. A failed Preset load focuses
the **Preset** select.

`apps/controller/src/console/console.mts:loadPage`

`loadPage` captures JSON, model controls, workspace files, repositories, staged Secret
references and the chooser's state per user/Namespace before resetting views.
Preset-filled and unfilled forms restore that copy with fresh capability and repository
discovery. Confirmed **Cancel** removes creation/channel snapshots and the retained
view; re-entry opens a new form and preserves saved resources. `beforeunload` asks while
any capture has changes. Invalid JSON remains text; passwords and discovery results are
excluded. Start over, session loss, logout, user change and page exit clear captures; a
failed `/namespaces` read does not. Known Create refusals retain captures and saved
resources unless repository policy refused creation or an Agent, provisioning job or
credential registration exists.

`agents/create.mts:updateModelConfiguration` synchronizes qualified shared primaries
and existing local policies. Empty maps and inherited selections remain. Invalid
rosters stay for admission validation. JSON selection edits update controls and clear pending
state. Clearing/navigation retain policies, fallbacks and referenced metadata.

### 4. Save an independent draft

`apps/controller/src/console/agents/create.mts:renderCreateAgent`

[The creation form](../../apps/controller/src/console/agents/create.mts) copies
rendered settings into editable fields and checks their representation.
A method-only Preset default selects API key or Service Accounts without binding a
credential. Secrets must belong to the same Namespace. **Create new Secret...** saves
and stages its reference without reading bytes. Admission requires a complete binding.
The Console binds the model Source for drafts. The Worker binds it for
[guided provisioning](agent-provisioning.md).
Drafts retain `agent.pluginApprovers` and `agent.credentialSources`. Direct `{ sourceId, environment }` entries populate the API credentials editor and require `POST /agents`. The Agent API and Plugin Driver validate approvers and bindings at creation.
The approver finder uses the selected Slack bot Source; OCC authorizes
Agent create and exact Source `operate` per lookup, returning workspace-qualified IDs.
Preset `agent.initialWorkspaceFiles` override workspace defaults,
including empty strings. The Preset validator checks supported
filenames, Unicode, NUL, and byte limits before and after expansion; password
variables stay confined to the credential field. Edited workspace bytes
follow private workspace setup in both regular and provisioning
creation. The form keeps bindings internally and shows channel credential controls
instead of a raw bindings editor.
Model Secret references survive navigation, Agent conflicts and grant retries; passwords
do not. Changing provider or authentication clears the selection. Existing bindings are
reused. An unbound password enrolls a static Credential Source through TokenService when
Dedicated OpenAI API-key or Codex-token capabilities require it; otherwise it creates
a same-Namespace Secret. Confirmed credentials survive failures. Unknown writes clear the
input and lock creation; check the relevant store before acting. Values never enter Agent
or Configuration JSON. See
[Agent creation](platform-console/agent-creation.md#4-submit-provisioning-or-an-ordinary-draft).

Console IAM grants require grant-management permission. Console verifies the saved Agent
and creates or reuses eligible exact `operate` AccessBindings. Copied Configuration
bindings alone trigger no grant; deployment rechecks authorization, and deny
Restrictions can block use. See [credential access](platform-console/agent-creation.md#5-grant-secret-access-and-edit-authentication).
Model Secrets use `harnessAuth.source`.

After a Secret-name conflict, pick an existing Secret or choose a new name;
other fields stay. Picking clears the key without reading or deleting the Secret.
Other known refusals retain input; Agent-name conflicts do not enable Secret recovery.
The focused notice names the attempted Secret. Changing credential context clears recovery;
returning to password input cannot restore it. Renaming or resubmitting clears feedback
but preserves alternate-name edits; submit trims and validates the name. Credential-scoped
plugin discovery needs a ready model Credential Source. A Dedicated catalog declaring no
credential can proceed without one, unless unavailable or Codex uses an API key. An uncertain Configuration save prevents Agent POST.
Known Agent refusal locks Configuration controls; refresh repository choices if required and
retry with the saved Configuration. An uncertain Agent POST locks creation; check Agents before acting. Follow the [creation trace](platform-console/agent-creation.md#4-submit-provisioning-or-an-ordinary-draft)
and [creation recovery](../reference/console/create-and-deploy.md#create-an-agent).

### 5. Hand off to deployment

`packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`

The Agent has its own ID and no Preset reference or variable map. Console opens
the saved draft after any required grant checks. A first legacy GitHub draft with
saved grants requires **Review saved GitHub access** before deployment. Failed or
unconfirmed review blocks deployment until review succeeds or the saved draft is
reloaded and checked. Automatic GitHub App access skips only this legacy review.
See [Agent creation](platform-console/agent-creation.md#5-grant-secret-access-and-edit-authentication).
[Version admission](configuration-driver/persistence-and-revisions.md) reads the
Agent and Configuration. Preset edits leave drafts and saved versions unchanged.

## Debugging and Verification

- A missing selector entry can mean missing exact Preset `read` permission;
  compare the Namespace and the authenticated list response.
- Chooser errors identify variable or form-field problems before any save.
- For a save error, identify the failed request and which resources were saved.
  Keep any available request ID and saved resource IDs. See [step 4](#4-save-an-independent-draft)
  for recovery.
- [Controller integration coverage](../../tests/integration/presets-controller.test.ts)
  exercises the HTTP workflow, admission, isolation, and copy independence.
  [PostgreSQL coverage](../../tests/integration/postgres-presets.test.ts) exercises
  persistence. The [concurrency test](../../tests/integration/postgres-preset-update-authority.test.ts)
  orders competing lock requests. [Browser coverage](../../tests/browser/console-agent-presets.test.ts)
  exercises the selection form.
- The standard Preset's [clean-build network trace](../guides/topics/standard-codex-preset.md#build-network-allowlist)
  covers source builds with cold dependency caches behind an enforcing HTTPS
  proxy. It establishes required destinations for those targets, not native
  Codex enforcement or cached-search model behavior.
- The local cluster attempt for this implementation stopped at a cgroup v2
  startup failure. A Kubernetes deployment and real model response remain
  unverified; use the [Kubernetes testing guide](../testing/kubernetes.md) on a
  supported host for that proof.

## Related docs

- [Preset contract](../reference/presets.md) and [usage guide](../guides/topics/agent-presets.md)
- [Configuration Driver](../reference/drivers/configuration.md)
- [Console creation and recovery](../reference/console/create-and-deploy.md)

## Manual Notes

## Changelog

- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)

- 2026-12-06 15:10: Trace Preset choice before token storage. (authoring-run/39c43220-0259-4a69-a4dc-46ebca196479 - e55715e7642463a2a4016b53477c81640d4d34f4)
- 2026-12-04 08:00: Trace fixed model Sources. (authoring-run/1e6a74c3-3a5f-4c42-90aa-77cbec6d6150 - 204c08269b31b4e90eacaea8c68c4ba249dc6910)
- 2026-11-25 06:43: Trace authorization and locking for direct Preset deletion. (authoring-run/45279767-5ec8-49ae-a32f-464aab2a86dc - 738d973508be39f8c8f426d7e4688d209d094404)
- 2026-11-22 12:08: Explain how Preset PATCH rechecks the update grant under the Namespace lock. (authoring-run/fa04a724-f976-4d2d-8880-441c38f9f34d - ec37f064957a64fb8b8f4185ae17de6ca86f0b7a)
- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)

- 2026-11-20 19:01: Open a new form with No Preset; keep Start with default Preset on Basics. (authoring-run/92964f65-2664-42de-8b3b-583bfc1329da - 0d17af4253f1f80e0044f2097e4c2f1f0eaffb19)

- 2026-11-20 14:31: Trace the Preset chooser on the Create Agent Basics tab and the default-filled new form, with uncommitted Console changes. (authoring-run/60c984e8-fa98-4112-8f46-3faf0cf1bdac - 5bf2ae7fd703197701f311098d734a10ed4ab593)

- 2026-11-10 23:35: Explain real-token Preset launch validation and deferred Gateway password references. (authoring-run/1321c9af-ae4c-4a8f-bf46-69a02bbb2a8d - 60cf8f904c39918ddd5b23a42fa2d7591c2eb193)

- 2026-11-05 21:30: Explain the non-text primary refusal and retained chooser recovery. (authoring-run/1a621287-125a-41d1-baae-06e4b9f829f7 - 516f7563fffa2e2d3f626cbe21a81367281ba1a1)

- 2026-10-29 11:06: Clear Secret recovery when credential context changes and group its notice with choices. (authoring-run/1839d93c-8cde-4ebb-b994-4b1333cc7ada - 6e83f6e7409fb4fa238cd4230f1136d278794926)

- 2026-10-29 10:28: Add deliberate model Secret conflict recovery in the current draft. (authoring-run/daf33de1-41b3-4148-86b6-62eade385b72 - bd67c46d5e5340e95d5e80bc850ebe41bc80f6ed)

- 2026-10-24 14:11: Align Console roster model selections and local policies. (authoring-run/f070add2-5557-42f3-a399-1af757d219cd - de058b77e4f996c848520d8bee2e9c6122d3e2e1)

- 2026-10-15 18:50: Allow search-only Slack Secret selection during Agent creation. (authoring-run/23d60562-6525-4593-ad0c-29ce57483c38 - aad21c63837ef24f9f9bae152877812abe9b1abd)

- 2026-10-14: The Preset list returns summaries. (fix-1323-lists)

- 2026-10-10 07:02: Integrate main without changing the model-selection repair; retain both flow histories. (authoring-run/93ddce15-e08f-4d84-9e30-6c2cb0f1e838 - 500ca364793d117e7996ef568ac144df877e5b8b)

- 2026-10-10 06:42: Preserve referenced fallback model metadata and retire obsolete primary catalog entries during Console selection. (authoring-run/d6d98411-224c-4a17-8bb9-5bd060b1dd59 - f27f55ce2bfb3d54b8e95c8c3f0f670425717a52)

[Agent Presets documentation history](agent-presets/history.md) preserves the older dated entries.
