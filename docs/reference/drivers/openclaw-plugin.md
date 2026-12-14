---
kind: reference/driver/impl
---

# OpenClaw Plugin Driver

**Contents**

- [Overview](#overview)
- [Lifecycle](#lifecycle)
- [Configuration](#configuration)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)

## Overview

Select the OpenClaw Plugin Driver (`occ-plugin`, implementation
`occ/openclaw-plugin`) to offer plugins for OpenClaw and dedicated Codex. It follows the
[PluginDriver contract](plugin.md). OpenClaw Control Plane (OCC) saves Agent
selections and checks supported policy. Compute prepares the selected packages
and runtime configuration when an Agent revision starts.

| Agent                            | Catalog selection                  | Runtime capability                                                                      |
| -------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------- |
| Embedded OpenClaw                | `occ-plugin:diffs`                 | Native `diffs` tool from `@openclaw/diffs@2026.8.2`.                                    |
| Dedicated OpenClaw on Kubernetes | `occ-plugin:google@1.1.2`          | Google Workspace skill in the Gateway and `gog` CLI on the worker.                      |
| Dedicated OpenClaw on Kubernetes | `occ-plugin:microsoft-graph@1.0.1` | Graph requests through a skill and a Microsoft OAuth account.                           |
| Dedicated OpenClaw or Codex      | `occ-plugin:slack@1.0.1`           | Hosted Slack MCP server at `https://mcp.slack.com/mcp`.                                 |
| Dedicated OpenClaw or Codex      | `occ-plugin:<name>@<version>`      | [Published release](../namespace-plugin-releases.md) with skills or hosted MCP servers. |

Bundled dedicated entries come from the reviewed [managed package index](../../../apps/controller/plugins/marketplace.json). On Kubernetes, an Agent can combine compatible bundled packages and imported releases. The complete Agent policy vocabulary belongs to the [Agent plugin reference](../agent-plugins.md).

Changed release bytes are published under a new package version, so the versioned
ID moves with them. A saved selection that names a superseded version is refused
until it moves to the current package. See
[update a Plugin after a package refresh](../../guides/topics/openclaw-plugins.md#update-a-plugin-after-a-package-refresh).

## Lifecycle

Listing the bundled catalog does not install a plugin, grant access, or read a
credential. Loading Slack tool details uses the authorized account credential
to query the MCP server.
For a credentialed managed package, OCC lists compatible, ready Sources in the
Agent's Namespace that the caller can read. The Driver checks the release digest, credential
slot, Harness mode, Compute implementation, and requested policy before save
and again at deployment admission.

The next deployment saves the requested selections and Driver identity in an
Agent revision. Embedded OpenClaw installs the integrity-pinned Diffs package.
Compute uses `plugins install --no-enable`, refreshes the native registry, and
checks the plugin ID, package name, version, integrity, and resolved source path
before applying the selected policy. A runtime without `--no-enable` cannot
prepare the package. Identity or integrity failure prevents Gateway startup.
Deploy matching controller and runtime images for Dedicated OpenClaw. If a
retained Sandbox has a different worker startup command, stop the Agent and
deploy a new revision. This also applies to Agents without Google.

Dedicated OpenClaw reads bundled material from the controller and runtime images.
It resolves an import by name and version across the Installation and the Agent’s Namespace and pins its digest on the revision. Compute prepares the Microsoft Graph skill, Google skill and worker CLI, or the Slack
worker MCP server and selected tool filter. TokenService resolves each admitted
Source and the selected Proxy supplies its credential under the Sandbox policy.
See [Credential Sources](../credential-sources.md) and the
[Dedicated Agent Gmail checks](../../testing/plugins.md#verify-google-workspace-delivery).

Dedicated Codex installs Slack and [imported releases](../namespace-plugin-releases.md#dedicated-codex) in one local marketplace. To deploy Slack, connect an account and select at least one tool. Codex checks the installed skills and tools before it serves requests.

Kubernetes stores the native OpenClaw installation registry in the Agent-owned
state database and serializes Gateway replacement. A confirmed embedded native
install rejection can disable that selection and report `PLUGIN_INSTALL_FAILED`;
other preparation failures can keep the candidate unready. Check deployment
warnings and execute a real tool call before treating installation as verified.
A saved `activeRevisionId` is not readiness evidence.

Disabling or removing a selection affects the next successful deployment. It
does not interrupt a running turn, immediately revoke a running revision, remove
an attached credential source, or uninstall account-wide state. Ordinary
retirement removes old workload state but retains the Agent-owned database. For
immediate credential withdrawal, use the [source withdrawal procedure](../credential-sources/withdrawal.md).

## Configuration

Declare the Driver in trusted Installation YAML. No Plugin Driver is selected by
default. Restart the controller with the updated Installation configuration.

| Setting                          | Type   | Requirement | Value, default, and constraints                       |
| -------------------------------- | ------ | ----------- | ----------------------------------------------------- |
| `drivers.plugin[].id`            | string | Required    | `occ-plugin`.                                         |
| `drivers.plugin[].configuration` | object | Required    | `{}`; the Driver accepts no configuration properties. |

```yaml
drivers:
  plugin:
    - id: occ-plugin
      configuration: {}
```

Save selections on the Agent draft, then deploy a new revision. The minimum
embedded selection is:

```json
{
  "plugins": {
    "occ-plugin:diffs": { "enabled": true }
  }
}
```

An Agent update also requires its current `configurationId` and replaces the
supplied plugin map. Preserve other selections. See [HTTP operations](../agent-plugins.md#http-operations).

Managed package settings use a separate scope:

| Setting                                             | Type    | Requirement | Value, default, and constraints                                                                                               |
| --------------------------------------------------- | ------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `plugins.<id>.enabled`                              | boolean | Required    | Enables or disables the selected package.                                                                                     |
| `driverPolicy.servers.<slot>.tools`                 | object  | Required    | Include an exact upstream name to enable a tool. Use `{}` for its default policy. Omit the name to disable it.                |
| `plugins.<id>.releaseSha256`                        | string  | Optional    | Required for an enabled release. Copy its digest from the catalog.                                                            |
| `plugins.<id>.driverPolicy`                         | object  | Optional    | Omit to install without an account or MCP connection.                                                                         |
| `driverPolicy.credentials.account`                  | string  | Optional    | The Source ID for a skill that calls an API directly or through a CLI.                                                        |
| `driverPolicy.servers.<slot>`                       | object  | Optional    | Each connected MCP server requires `sourceId`. Use null for public access where supported. Slack uses the `account` slot.     |
| `driverPolicy.servers.<slot>.tools.<name>.approval` | string  | Optional    | On OpenClaw, `all_actions` requests approval on each Gateway call. Use `none` or omit it to skip approval.                    |
| `pluginApprovers`                                   | array   | Optional    | Agent-wide Slack reviewers for plugin approval prompts; see [Slack approver users](../agent-plugins.md#slack-approver-users). |

See an [example of per-server selection](../namespace-plugin-releases.md#hosted-mcp-servers).
Select the release digest and eligible Source from Agent plugin capabilities.
Google Workspace uses an OAuth Source with a matching Google Template. Slack
accepts a static bearer or OAuth Source whose Template permits the MCP request
to `https://mcp.slack.com/mcp`. Loading tools requires Source authorization
and API connectivity to the MCP server. See [Connection Templates](../connection-templates.md)
and [Agent Source grants](../credential-sources.md#bind-a-source-to-an-agent).

### Microsoft Graph requests

Choose a manual Template for the Microsoft Entra authority your app uses.
The Template defines the OAuth endpoints, including any tenant ID. OCC checks
that its destinations permit at least one [Graph request](../../../apps/controller/plugins/oce-microsoft-graph/ai.openclaw.oce/release.json).

The [release](../../../apps/controller/plugins/README.md) declares `GET`, `POST`,
`PUT`, `PATCH`, `DELETE` and `HEAD` on `graph.microsoft.com:443/**`. Each request
specifies `binary: "/**"` (`ANY_EXECUTABLE`). Every Sandbox process can use
the approved routes. The skill cannot restrict other callers.

OCC intersects these requests with the current Template and checks the
Installation network ceiling. Leaving methods unchecked permits all six on
that destination. Selecting only `GET` excludes `HEAD` and writes. OpenShell
injects the bearer only on approved requests. [Graph batches](../../../apps/controller/plugins/oce-microsoft-graph/README.md#allow-specific-changes)
can carry multiple operations in a single POST.

The Template can allow several paths, all stable paths (`/v1.0/**`), or
all Graph paths including previews (`/**`). Microsoft checks the delegated
permissions for each request. For example, a Template can limit `Mail.Read`
to `GET /v1.0/me/mailFolders/inbox/messages`. This allows any query, including
`$select=body`. Adding `/**` also permits individual messages, attachments and
other GET descendants. Use a dedicated account if the Agent should see only
a subset of mail. [Connect an Outlook inbox](../../guides/topics/openclaw-plugins.md#connect-an-outlook-inbox).

### Google Workspace requests

Select a Google OAuth Source in the Plugin account slot. Either OCC or OpenShell
TokenService can hold the grant. OCC admits the intersection of reviewed Plugin
requests and the current Connection Template, subject to the deployment policy.
The Dedicated OpenClaw worker passes the selected account's placeholder to
`gog`. The OpenShell Credential Proxy supplies the bearer. Public API discovery
has separate network access without credential injection.

OpenShell checks the executable, host, port, HTTP method and canonical path.
An executable rule also covers descendants. Equivalent path spellings can
normalize to the same request. A GET-only credential route explicitly denies
HEAD.

For Gmail, the Plugin requests GET on
`gmail.googleapis.com:443/gmail/v1/users/me/messages/**`. The Template
determines how much of that request OCC admits.

| Template GET path                                            | Credentialed reads                                               |
| ------------------------------------------------------------ | ---------------------------------------------------------------- |
| `/gmail/v1/users/me/messages`                                | List only                                                        |
| `/gmail/v1/users/me/messages/<id>` with a literal message ID | That message only                                                |
| `/gmail/v1/users/me/messages/**` or a covering subtree       | List, messages by ID, attachments and any future GET descendants |

An existing broad Template can enable these reads on the next deployment.
Running revisions keep their saved requests. Other methods still need their own
reviewed and authorized routes. Other Google operations require a literal path
after the Plugin substitutes Gmail user `me`.

Authorize the **whole operation**. Google enforces the token's permissions.
OpenShell does not check Google query parameters, headers or bodies against
the operation map. A CLI flag cannot restrict what another call can request.
For example, a full Gmail message can contain MIME attachments. A write
endpoint could accept different payloads or a method override. Port 443 alone
cannot require TLS on OpenShell 0.1.11. Use verified HTTPS clients. Leave the
account disconnected if you need stricter controls. See
[setup and verification](../../guides/topics/openclaw-plugins.md#deploy-and-verify).

## Limits

- Managed packages require dedicated execution on Kubernetes. Google Workspace and Graph require OpenClaw. Diffs requires embedded OpenClaw.
- Agent plugin selections cannot add arbitrary MCP URLs, package versions,
  external catalogs, or external Plugin Driver packages. Publish a plugin
  release to add a fixed hosted MCP endpoint without changing an image.
- Diffs supports enablement and `provider_default` or `none` approval; neither
  adds a review step. It rejects `all_actions`, `write_actions`, and explicit
  reviewers. Native deny rules remain effective.
- A selected native plugin cannot conflict with `plugins.enabled`,
  `plugins.allow`, `plugins.deny`, or its managed `plugins.entries` value in the
  Agent Configuration. Omit `plugins.entries.diffs` when possible. An exact
  `{"enabled":true}` or `{"enabled":false}` copy is accepted unless an enabled
  Diffs selection uses an HTTPS `gateway.publicOrigin` listed in
  `gateway.controlUi.allowedOrigins`; then the entry must be absent. See the
  [configuration checks](../../guides/topics/plugins-configure.md#before-you-start).
- Google Workspace uses a CLI, not MCP, and supports package enablement and an
  optional credential slot. It has no per-operation approval policy.
- You can save a Slack account before selecting tools. To deploy, select at least one tool or disable Slack.
  OCE applies your tool selection on both Harnesses. Only the OpenClaw integration
  routes per-tool approval requests to OCE approvers. The prompt names the server
  and tool but omits arguments. Scripts with the credential can call enabled tools
  directly without Gateway approval. The Sandbox denies unselected tools.
- Select tools by their exact MCP names (1–128 letters, digits, dots, underscores or hyphens).
  `Read`, `read` and `read.note` are independent selections. Codex receives these names in
  `enabled_tools`. OpenClaw shortens its model-facing aliases to 64 characters and adds
  suffixes to resolve collisions. Approval rules and credential routes use the original names.
- On OpenClaw, managed MCP accepts `pluginApprovers` at Agent level only. With the Slack channel enabled, native
  `approvals.plugin.slack.plugins` overrides conflict with managed MCP approval
  and prevent startup. Plugin-wide approval defaults, write-only review, and
  explicit reviewer selection are unsupported.
- Gateway readiness does not attest that mandatory managed MCP policy
  registration succeeded. The [current proof notes](../../testing/plugins.md#current-proof-notes)
  describe the remaining real Agent acceptance requirements.

## Troubleshooting

| Symptom                                                   | First check                                                                                             | Corrective action and expected result                                                                                             |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Package is missing from the catalog                       | Check the selected Harness mode and Driver registration.                                                | Check the [Agent table](#overview). Select a compatible Harness and reload the catalog.                                           |
| Account slot is empty or save rejects the source          | Check Source grants, release digest, and slot compatibility.                                            | Grant access to an eligible Source and select the account again; save accepts the current release.                                |
| Saved Google or Graph selection fails after a new release | Check the saved plugin ID against the offered catalog.                                                  | Select the current versioned package, attach the eligible Source again, and save; the selection deploys with the current release. |
| Slack **Load tools** fails                                | Check API egress, source authorization, token validity, and Slack scopes.                               | Repair the failing prerequisite and reload; the server's tool list appears.                                                       |
| Slack tool is absent                                      | Check `driverPolicy.servers.account.tools` and the deployed revision.                                   | Select the exact upstream name and deploy; the worker advertises it.                                                              |
| An approval-required deployment fails                     | Check native Slack plugin overrides and the packaged managed MCP policy.                                | Remove conflicting overrides or use a matching runtime image; startup can prepare the policy.                                     |
| Diffs save or startup fails                               | Check `plugins.enabled`, `plugins.allow`, `plugins.deny`, `plugins.entries.diffs`, and tool deny rules. | Remove the conflicting setting or deselect Diffs; admission and startup accept the configuration.                                 |

For longer recovery procedures, see [Configure Agent plugins](../../guides/topics/plugins-configure.md) and [deployment status](../agents.md#deployment-status).
