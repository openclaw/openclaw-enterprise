# Agent Presets

A Preset stores reusable Agent launch settings and variables in a Namespace.
Select it during Agent creation, fill its variables, and edit copied settings before
saving. Later Preset edits or deletion cannot change the Agent, Configuration, or
deployed versions.
See [Create an Agent from a Preset](../guides/topics/agent-presets.md).

The checked-in [standard Codex Preset](../guides/topics/standard-codex-preset.md)
uses this same API and chooser. Install it manually or enable the
[Installation defaults](#installation-defaults); its native sandbox settings do not establish Pod-wide egress isolation.

## Installation defaults

The trusted Installation YAML can include bundled Presets and JSON files:

```yaml
presets:
  includeDefaults: true
  files:
    - /app/deploy/presets/swe-preset.json
```

`includeDefaults: true` seeds `default-codex`, **Standard Codex**, and **Standard OpenClaw**.
Omitting or disabling it stops bundled seeding; explicit `files` still load. Each JSON
file contains one `{ "name": "...", "template": { ... } }` object. Relative paths resolve
beside the Installation YAML. Helm mounts only that YAML; use absolute paths to files
shipped in the controller image. Missing, malformed, invalid, or duplicate-name files
prevent startup (`PRESET_FILE_INVALID`), as do names violating the API Name rule (edge
whitespace, control characters, line/paragraph separators, or over 200 characters).
A file named like a bundled default replaces it; the API logs
`presets.bundled-default-shadowed`. The worker never applies defaults. API startup adds
missing defaults to ready or provisioning Namespaces, including bootstrap; new Namespaces
receive them atomically.

Each copy is a Namespace-owned Preset with its own ID and read/update/delete permissions.
Startup can restore deleted or renamed defaults while enabled. Remove the files and disable
`includeDefaults` to stop seeding; saved Presets and Agents remain. Restart the API after
YAML changes and keep worker configuration in sync.

### Bundled default upgrades

Bundled versions are archived in `deploy/presets/archive/`. When refresh is enabled,
the configured name and template must equal the current bundled definition. This includes
an identical `presets.files` entry, but excludes a customized template. Startup updates
only a stored copy matching a superseded version of the same bundled file and name
(normalized JSON). It keeps the ID and AccessBindings and audits `openclaw.presets.update`
with `source: installation-defaults-refresh`. Other copies and retired names such as
`standard-codex` stay unchanged. Rename or edit a copy to retain it. A refused refresh
keeps it and logs `presets.default-refresh-skipped`.

Namespace deletion removes copies that equal, by name and template, a configured
default or any shipped bundled version, even with `includeDefaults` disabled.
Other Presets block it with `409 NAMESPACE_NOT_EMPTY`. The request also needs
[`preset:delete` on each matching copy](namespaces.md#deletion-and-tombstones).

Startup uses a persisted Installation administrator and requires `preset:create` for missing
defaults and `preset:update` for refreshed copies. A deny Restriction on create skips the
default and logs `presets.default-create-skipped`. Creating a Namespace requires
`preset:create` when it seeds configured defaults. Other authorization or validation failures roll back initialization and
prevent startup or Namespace creation. The Configuration Driver validates native values;
seeding creates no workloads or credentials.

## Configuration inventory

These are the four shipped JSON definitions in `deploy/presets/`. Installed
same-name copies can differ; read the Namespace Preset and the Agent's saved
Configuration to inspect actual settings. Presets contain OpenClaw configuration,
including the Codex plugin's app-server options; none supplies a standalone
Codex `config.toml` or a reasoning-effort override.

| Preset / file                                                           | Agent and credential                                                            | OpenClaw gateway and tools                                                                                                                                 | Codex app-server policy                                                                               |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| [`default-codex`](../../deploy/presets/default-codex.json)              | Dedicated; choose name, model, and API key or service account token in the form | Local/LAN; Control UI enabled for loopback origins; Chat Completions enabled; `OPENCLAW_GATEWAY_PASSWORD` reference; browser/web/elevated settings omitted | Guardian WebSocket; `on-request`; `read-only`; reviewer and network proxy omitted                     |
| [**Standard Codex**](../../deploy/presets/standard-codex.json)          | Dedicated; name/model variables and masked API key                              | Standard gateway/tool policy below; cached Codex search                                                                                                    | Guardian WebSocket; `on-request`; `workspace-write`; reviewer `user`; limited workspace network proxy |
| [**Standard OpenClaw**](../../deploy/presets/standard-openclaw.json)    | Embedded; name/model variables and masked API key                               | Standard gateway/tool policy; web search enabled without the Codex override                                                                                | None: native OpenClaw, no Codex plugin                                                                |
| [`SWE Agent` / `swe-preset.json`](../../deploy/presets/swe-preset.json) | Dedicated; name/model variables; model defaults to `gpt-6-astra`; `codex_pat`   | Standard Codex settings plus Slack and workspace instructions                                                                                              | Same as Standard Codex, except `approvalPolicy: never`                                                |

### Plain console default

A new Create Agent form opens with **No Preset**. Under **Preset**,
**Start with default Preset** reads the authorized `default-codex` copy in the
selected Namespace and fills the form from it. Its shipped template has no
variables, model, name, or credential; the form collects them. An
operator-customized copy with variables shows them first and waits for
**Use Preset**. Without a readable default, the shortcut does not show; other
readable Presets remain selectable. Install the file through `includeDefaults`,
`presets.files`, or Preset POST to enable it. **No Preset** uses the console's
shared configuration base and ordinary creation permissions.

The shipped default file also supplies the console's shared configuration base
for empty templates, **Reset template**, and provider/Harness switches. The
installed copy supplies initial draft settings, and field edits preserve unrelated
settings. **Reset template** returns to the shipped base with the selected model.
The public shared-default asset exposes no installed credential or private template.

### Standard harness presets

The standard gateway policy is local mode, LAN binding, Control UI enabled, and
an environment reference to `OPENCLAW_GATEWAY_PASSWORD`. Browser, elevated tools,
and web fetch are explicitly disabled; web search is enabled. Neither standard
file explicitly enables Chat Completions.

All Codex presets route `codex/<model>` through `agentRuntime.id: codex`, a
fail-closed `openai-responses` provider at `http://127.0.0.1:9`, and the Codex
plugin. The plain form adds this routing after model selection. Guardian
WebSocket transport uses `${APP_SERVER_URL}` and `${APP_SERVER_TOKEN}` at runtime.
OpenClaw instead routes `openai/<model>` through `agentRuntime.id: openclaw` and
`https://api.openai.com/v1` with `openai-responses`.

The standard Codex network proxy enables the `workspace` base profile in
`limited` mode. Its build domains and disabled escape options are listed in the
[standard Codex guide](../guides/topics/standard-codex-preset.md#build-network-allowlist).
The OpenShell SandboxDriver drops it ([details](drivers/openshell-sandbox.md#configuration)).

Omitted fields inherit the selected native runtime's defaults; omission does
not establish a particular reviewer, network policy, or tool permission. Compute
adds managed identity, authentication, transport, and placement settings, while
selected Plugin and Sandbox Drivers can supply additional runtime configuration.
The [Harness contract](harness-execution.md) and
[standard policy boundary](../guides/topics/standard-codex-preset.md) explain those
limits. A saved template does not prove live Codex policy enforcement.

## SWE Agent preset

[`SWE Agent`](../../deploy/presets/swe-preset.json) copies **Standard Codex**
and adds Slack Socket Mode and workspace instructions for software engineering.
It uses the Codex harness with **Service Accounts** authentication (`codex_pat`).
The `model` variable defaults to `gpt-6-astra` and remains editable; its rendered
model reference is `codex/gpt-6-astra`. The preset exposes only `name` and `model`
variables. After **Use Preset**, choose a ready service account Credential Source,
add one through TokenService, or choose a Secret in **Service account token Secret** when shown.

List the shipped container file as above; `includeDefaults` alone does not add it.

In the Console, choose **SWE Agent**, fill its variables, then use **Edit Slack**
to configure channels, allowed senders, and Slack app/bot Credential Sources. No channels or
credentials are stored in the preset.

The preset includes the supplied instructions in
`template.agent.initialWorkspaceFiles.AGENTS.md`, including their draft decisions.
It uses `{{vars.name}}` in the heading, opening sentence, and other self-references,
filled from the entered `name` when applying the Preset. Later name edits do not
re-render the copied file. To revise the instructions, update that content and the
existing Namespace Preset through the API. Restarting with a changed JSON file
preserves already-installed same-name copies.

## Contents

OCC assigns `id`, `namespaceId`, and `createdAt`. Each Preset has a
Namespace-unique `name` and a `template`, which may be empty.

| Field                          | Purpose                                                                           |
| ------------------------------ | --------------------------------------------------------------------------------- |
| `variables`                    | Scalar inputs with types, descriptions, and optional defaults.                    |
| `agent.name`                   | Suggested name; the saved Agent still needs a unique name.                        |
| `agent.executionMode`          | Embedded or dedicated.                                                            |
| `agent.backendId`              | Installation Backend ID, or null.                                                 |
| `agent.harnessAuth`            | Auth method, credential binding, password token, or null; never credential bytes. |
| `agent.credentialSources`      | Bound Credential Sources, including direct `{ sourceId, environment }` entries.   |
| `agent.initialWorkspaceFiles`  | Optional supported-file contents at creation.                                     |
| `agent.plugins`                | Plugin selections and policies.                                                   |
| `agent.pluginApprovers`        | Default plugin approvers for the editable draft.                                  |
| `configuration.values`         | Native Configuration JSON for models, Harness, channels, and sandbox settings.    |
| `configuration.secretBindings` | Ready static Credential Sources for Gateway environment variables.                |

Templates follow [Agent](agents.md) and [Configuration](configuration.md)
contracts. Installation Driver selection, generated identities, runtime state,
and revision IDs belong outside templates. `configuration.values` replaces
starter JSON. Omitted settings use form defaults.

[Plugin approver identities](agent-plugins.md#slack-approver-users) support
variables. Omit `agent.pluginApprovers` to inherit the form default; use `[]`
for no Slack approvers. Agent creation validates rendered approvers with the
Plugin Driver.

`agent.credentialSources` accepts `{ sourceId }` and direct Template `{ sourceId, environment }` entries. Preset saves check shape only (at most 64 entries, non-empty `sourceId`, string `environment`); [Agent credential rules](credential-sources.md#bind-a-source-to-an-agent) apply at Agent create. Presets with `agent.credentialSources` save a draft via `POST /agents` instead of guided provisioning.

### TypeScript consumers

`validatePresetTemplate` checks syntax and returns `PresetDraftTemplate`.
Draft bindings and approvers are `unknown`. Normalize binding templates for the
Namespace, then render variables before checking approvers.

```ts
import {
  normalizePresetTemplate,
  renderPresetTemplate,
  validPluginApprovers,
} from "@openclaw-enterprise/contracts";

export function readPreset(
  input: unknown,
  namespaceId: string,
  inputs: Parameters<typeof renderPresetTemplate>[1],
) {
  const preset = normalizePresetTemplate(input, namespaceId);
  const approvers = renderPresetTemplate(preset, inputs).agent?.pluginApprovers;
  if (!validPluginApprovers(approvers)) {
    throw new TypeError("Invalid Preset plugin approvers");
  }
  return { bindingTemplates: preset.configuration?.secretBindings, approvers };
}
```

Binding templates may contain placeholders. `PresetValidationError`
takes a string message.

## Workspace files

`template.agent.initialWorkspaceFiles` is a partial map for `AGENTS.md`, `SOUL.md`,
`IDENTITY.md`, and `USER.md` (valid Unicode without NUL, at most 16 KiB UTF-8
per file, before and after expansion). Omitted files keep Console defaults;
an empty string creates an empty file. Review and edit rendered contents on
**Workspace files** before creation. Password variables are forbidden in files.

For example, add this within `template.agent`:

```json
{
  "initialWorkspaceFiles": {
    "IDENTITY.md": "# Identity\nName: {{ vars.name }}\n",
    "USER.md": ""
  }
}
```

The ordinary Agent/provisioning APIs stage these contents for first deployment.
Preset files embed workspace contents; they do not read arbitrary workspace paths.

## Variables

Declare variables inside `template.variables`, then refer to them with
`{{ vars.name }}` in a launch-setting string. For example:

```json
{
  "variables": {
    "name": { "type": "string", "description": "Agent name" },
    "model": { "type": "string", "default": "openai/gpt-5.1" }
  },
  "agent": { "name": "{{ vars.name }}", "executionMode": "embedded" },
  "configuration": {
    "values": { "agents": { "defaults": { "model": "{{ vars.model }}" } } }
  }
}
```

This partial template needs your Installation's native settings and credentials
before deployment.

- Names match `[A-Za-z_][A-Za-z0-9_]*`; types are `string`, `number`, `boolean`, or
  `password`. Numbers are finite; optional `description` labels inputs.
- String controls accept multiple lines. Unedited defaults and restored drafts
  retain exact line endings, including CRLF; edits use browser LF.
- Defaults must match their type; omission uses them. Explicit `false`, `0`, and
  empty strings override defaults. Referenced variables without defaults require
  input. Unknown names or wrong types fail with `400`, naming the path and accepted
  shape (e.g. `Preset variables.model:`), without values.
- Whole-string tokens retain scalar type; embedded tokens require strings.
  `"{{ vars.count }}"` can become a JSON number; `"worker-{{ vars.name }}"` stays a string.
- `configuration.values` keys, including model catalog keys, can use string
  variables. Duplicate rendered keys fail; other schema field names cannot vary.
- Rendering makes one JSON pass: quotes remain data and inputs are not re-evaluated.
  Expressions, filters, loops, environment lookups, and Secret reads are unsupported;
  malformed `vars.` expressions fail.
- Other placeholders, including `${NAME}` and unrelated `{{ ... }}` text, remain
  literal. Prefix a Preset token with a backslash to preserve it: JSON
  `"\\{{ vars.name }}"` renders as literal `{{ vars.name }}`.

Password variables are masked string inputs with no stored default. They may
appear only as a whole token in `agent.harnessAuth.secret`, with method
`api_key` or `codex_pat`, for example:

```json
{
  "variables": { "modelSecret": { "type": "password" } },
  "agent": {
    "harnessAuth": { "method": "api_key", "secret": "{{ vars.modelSecret }}" }
  }
}
```

Method-only `agent.harnessAuth`, such as `{ "method": "codex_pat" }`, preselects
authentication without a binding.

For a [model profile that supports Credential Sources](credential-sources/managed-static.md),
set `agent.harnessAuth` to `{ "method": "credential_source", "sourceId": "..." }`.
Use an existing Source ID in the Agent's Namespace or a whole string variable
such as `"{{ vars.modelSourceId }}"`. The Console saves the reference on the
Agent draft. The caller needs `credential_source:operate` on that Source.

**Use existing Secret** lists readable same-Namespace
metadata, requires exact `operate`, and never fetches the value. An unbound password
enrolls a static Credential Source through TokenService for supported Embedded models
and managed Dedicated credentials. Direct Harness Secret profiles still create a Namespace Secret.
Rendering creates nothing. Values never enter Preset storage, Agent JSON or Configuration
JSON; ordinary creation requires a complete binding and handles grants.

API clients must replace `secret` with a supported binding, for example
`source: <SecretRef>` after creating a Secret. Reuse confirmed credentials; after
an unknown write, check Secrets or Credential Sources before acting again. Follow
[creation recovery](../flows/platform-console/agent-creation.md#4-submit-provisioning-or-an-ordinary-draft);
grant retries retain the Agent.

String variables can still supply existing credential reference IDs.
[SecretRefs](configuration/secrets.md) remain structured, unresolved references;
ordinary Namespace and credential permissions still apply. In Preset write requests,
`agent.harnessAuth.source` and `configuration.secretBindings.*.source` may omit
`namespaceId`. OCC fills it from the request's Namespace before validating and
storing the template. A supplied Namespace is still validated; an explicit
cross-Namespace reference is rejected. This shorthand applies only to Preset
writes; ordinary Agent and Configuration APIs require complete references.

The template and
rendered JSON each have a 1 MiB size limit and a maximum depth of 64.
POST/PATCH bodies allow 6 MiB plus 8 KiB for JSON escapes and the envelope;
template admission retains the 1 MiB limit.

## CRUD and permissions

The collection path is `/namespaces/:namespaceId/presets`; an exact Preset adds
`/:presetId`. Use the [generated API reference](api.md#presets) for full schemas
and response envelopes.

| Request                                            | Result                           | Required permission                                             |
| -------------------------------------------------- | -------------------------------- | --------------------------------------------------------------- |
| `POST` collection with `{name, template}`          | `201`, created Preset            | `preset:create` on the Namespace collection.                    |
| `GET` collection                                   | `200`, readable Preset summaries | Namespace `read`, then `preset:read` checked on each candidate. |
| `GET` exact Preset                                 | `200`, Preset                    | `preset:read` on that Preset.                                   |
| `PATCH` exact Preset with `name` and/or `template` | `200`, updated Preset            | `preset:update` on that Preset.                                 |
| `DELETE` exact Preset                              | `204`                            | `preset:delete` on that Preset.                                 |

An included `template` replaces it entirely, including variables; omitted fields
stay unchanged. Writes validate structure, variable syntax, defaults, credential
bindings, cross-Namespace references, and native credential literals. Literal
`agent.name`, `executionMode`, `backendId`, and `pluginApprovers` follow
Agent-create rules. Unescaped variable tokens and plugin
selections wait for launch; escaped tokens stay literal.
`configuration.values.gateway.auth.password` accepts a whole-string `string`
variable whose supplied value or default is a credential reference. Templates with
`configuration.values` require a [Configuration Driver](drivers/configuration.md#optional-validation)
with value validation.

Fresh native-IAM bootstrap includes Preset CRUD grants. Upgrades add those four
grants only to an unchanged built-in `Installation administrator` Role (`role_admin_`
UUID, no Namespace, exact 26 original grants).

Custom or modified Roles keep their grants; their IAM policy owner must grant Preset
access explicitly. Rerunning bootstrap does not alter stored Roles. The Namespace
policy API supports exact-Preset access, not Installation Roles or collection `create`.

Preset access grants no permission to create Agents or use referenced Secrets.
After rendering, Configuration and Agent creation enforce their existing schemas,
credential rules, and authorization before saving. Deployment rechecks admission.
Console checks do not replace server validation. Audit records omit templates and
variable values.

DELETE removes the Preset and its exact AccessBindings. Agents, Configurations
and credential sources remain intact. With Native IAM on PostgreSQL, if
removing a binding withdraws `preset:delete` first, DELETE returns `403`
and preserves the Preset and remaining bindings. A session-authenticated DELETE
holds the admitted session until the transaction ends. This ordering does not
cover every session invalidation path, API-key revocation, grant expiry, or
external IAM changes.

Invalid inputs return `400`, denied access `403`, missing targets `404`, and
duplicate names or lifecycle conflicts `409`. Unavailable IAM, persistence,
or required Driver capabilities return `503`.

## Limits and recovery

Create and update Presets via HTTP; list, read and delete them with the
[CLI](cli.md#resource-commands). The Console selects and applies them. Presets
lack inheritance, version history and Agent attribution. Configuration and Agent
saves are separate; trace an [uncertain Configuration save](../flows/platform-console/agent-creation.md#4-submit-provisioning-or-an-ordinary-draft)
or follow [partial-save recovery](console/create-and-deploy.md#create-an-agent) after an Agent failure.

The Console reads each Preset once; **Use Preset** creates an independent draft
requiring Agent validation. **Start over** discards it and opens a new form. It and
**Preset** are disabled once a Configuration was saved or a save is uncertain.
