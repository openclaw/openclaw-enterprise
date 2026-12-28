# Plugin releases

Open **Plugins** to browse bundled, Installation and Namespace releases or [import a plugin](../guides/topics/plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent).

Search the directory and Agent picker by name or source. OCC derives `sourceLabel` (GitHub repository, MCP hostname, **Uploaded** or **Bundled**) without changing the manifest, digest or selection.

**Used by** lists readable Agents in the selected Namespace with the plugin enabled in saved settings, including stopped Agents. This applies to Installation plugins too. Select a count to see all names or a name to open the Agent’s draft **Plugins** tab.

## Publication scopes

- **Installation** uses `/plugin-releases`. Installation `administer` permits publication to every Namespace.
- **Namespace** uses `/namespaces/{namespaceId}/plugin-releases`. Namespace `publish_plugins` permits publication in that Namespace.

`GET` requires `read` on the scope and returns `plugins`, `canPublish` and `canUnpublish`. Namespace responses include shared plugins and permissions under `installation`. Administrators can unpublish even with the Plugin Driver disabled.

## Inspect a plugin

Open a plugin to review its publisher, description and components. **View source** opens the reviewed GitHub commit. **Example prompts** displays `interface.defaultPrompt` suggestions without running them.

- Select a **skill** for its description and formatted `SKILL.md`. The Console ignores embedded HTML and external images.
- Select a **remote MCP server** to inspect its endpoint. **Discover public tools** requests its tool list without credentials. For authenticated access, select a Credential Source in the Agent’s plugin picker.

Append `/details` to either path and `GET` with the directory’s `pluginId` and `scope=installation` or `scope=namespace`. Namespace readers can inspect shared publications here. Only `POST` to `/tools` contacts the server. Supply the same fields plus the server name in `slot`. The Driver resolves the published endpoint.

Imports retain up to 3 MiB of declared local images. The directory shows the logo or first initial. Opening details loads screenshots and skill icons locally. Agent discovery and deployment omit images. Republishing older releases preserves their metadata.

## Choose an import source

Use `POST` with the chosen base path. OCC checks publication permission before reading the source.

| Source                    | Preview input                                                 | What the publisher reviews                                                                        |
| ------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Uploaded archive          | `archiveBase64` and optional `marketplaceEntry`               | One package or a local entry in the archive.                                                      |
| Public GitHub marketplace | `repositoryUrl`, `marketplaceEntry` and the selected `commit` | A local or linked package from a pinned marketplace.                                              |
| Remote MCP server         | `mcpUrl`                                                      | A single fixed HTTPS endpoint. The Driver generates a stable server name from the normalized URL. |

All sources accept optional `displayName` (up to 128 characters) and `description` (up to 4,096). Both affect the reviewed digest. Neither changes the manifest name, catalog ID, skill names or MCP endpoints. Direct MCP imports default to the hostname for display.

1. Send the repository URL and optional `ref` to `/marketplace`. A GitHub tree or `marketplace.json` link can supply the ref. File links select a single index. Choose entries and save the returned commit. For a root package, skip listing and omit `marketplaceEntry`.
2. Send the selection to `/preview`. Review skills, endpoints and omissions. Save the returned `id`, `digest`, `archiveSha256` and GitHub `commit` when present. Direct MCP IDs combine the hostname and an endpoint hash. Their archive hash covers the normalized URL and display name. Preview neither contacts MCP servers nor configures authentication.
3. Publish at the base path with the reviewed input and both hashes. For GitHub, send the commit instead of a branch or tag. OCC retrieves the pinned archive again and verifies the reviewed bytes and content. A mismatch requires a new preview. Deployment reads the retained release without contacting GitHub.

A marketplace can reference a local directory, public GitHub repository (`url` or `github`) or subdirectory (`git-subdir`). Only preview and publication fetch linked packages. OCC follows one hop using `sha`, then `ref`, then the default branch. Both commits enter the archive hash. The marketplace remains the displayed source. Uploads resolve only local directories. Commands never run.

Linked repositories in a batch share a 128 MiB expanded download allowance and the original 45-second request deadline. Select smaller batches if either limit is reached.

### Choose release contents

Expand a marketplace row to inspect its skills and remote MCP servers. All supported items start checked. A standalone package shows the same controls after its first preview. Changing a selection or editing a checked entry requires a fresh preview.

On an archive or GitHub request, provide `components` with both arrays of exact names from the preview. For a batch, set it on each entry you want to customize. Omit `components` to include all supported items. The following selection publishes only one skill and no MCP servers.

```json
{ "components": { "skills": ["stripe-best-practices"], "mcpServers": [] } }
```

OCC checks that each name exists and that at least one item is selected. It preserves package order, filters the skill files, icons and servers, and hashes the resulting release. The archive hash still identifies the source. Only the selected contents reach the directory and Agent deployments.

### Import multiple plugins

The Console searches entry names, display names and summaries. **Select all matching** changes only enabled matches. If an edit removes a match, the action skips that row immediately. The row stays visible while it has focus. Use Tab and Shift+Tab to move between the plugin checkbox, details, metadata and components. The row disappears when focus leaves and any pointer press ends.

Preview includes every checked plugin. Search then covers the reviewed entries until you choose **Show all**.

Use `/marketplace` with `archiveBase64` to list entries in an upload. For either marketplace, send the same source to `/preview` with a `selections` array in place of `marketplaceEntry`. For GitHub use the resolved commit. Each selection names one entry and can override its display name and description.

```json
{
  "repositoryUrl": "https://github.com/openai/plugins",
  "commit": "31d70cc1dabdeb08f4e12e9b2209de4d262e7f96",
  "selections": [
    { "marketplaceEntry": "stripe" },
    { "marketplaceEntry": "linear", "displayName": "Team issues" }
  ]
}
```

Replace the example commit with the SHA returned by `/marketplace`. Match each item in `results` by `marketplaceEntry`. Inspect its `preview` or `error`. To publish, keep the selections with supported components, add each preview's `digest` and `archiveSha256` to its selection and send the request to the base path. Each release is authorized, saved and audited independently. Check the returned results before retrying failed entries. If the request is interrupted, check the catalog for saved releases.

OCC downloads from `codeload.github.com` without credentials or redirects (64 MiB compressed, 128 MiB expanded, 16,384 entries). The reviewed archive contains the index and selected package (16 MiB compressed, 32 MiB expanded). For private or larger repositories, upload the resolved package. Keep credentials out of URLs.

## Package contents

Preview an Agent Plugins, Claude or Codex package or archived marketplace entry. Select at least one skill or fixed HTTPS Streamable HTTP MCP server to publish. Packages can declare up to 4,096 servers.

Preview lists exclusions. File limit or Codex text violations exclude only the affected skill. Unsafe paths or oversized archives block the entire upload. OCC never runs package code and excludes hooks, commands, provider-specific agents and local MCP launchers.

The [Agent Plugins 1.0 specification](https://agent-plugins.org/specification) defines the fields for a portable `mcp.json` server. Claude and Codex packages can also use `http`, `streamable_http` or omit the transport for a remote URL. OCC ignores client metadata such as inline OAuth registrations. It excludes local commands and server policies or headers it cannot enforce. Publishers can keep names such as `CRM v2.1`. The runtime uses an alias when needed.

Use query options only for public values such as `?client=desktop`. The full URL appears in the preview and the published release. OCC keeps the query for discovery, Connection Template matching and MCP requests. A credential route covers all queries on the approved path. Keep secrets in Credential Sources and omit URL fragments.

A Claude or Codex server can declare an `oauth_resource` that covers its HTTPS endpoint, including a parent path on the same origin. OCC checks this hint during import. When you create a Connection Template, OAuth discovery reads the resource from the server’s protected resource metadata. ChatGPT apps stay out of the release. Skills that rely on a local server or app may need other tools to work.

For Codex, include `.codex-plugin/plugin.json`. A selected entry in `.agents/plugins/marketplace.json` must match the Codex manifest name. When a package includes both Claude and Codex manifests, OCC uses the selected marketplace’s format. If the package has a portable `plugin.json`, OCC reads only the Agent Plugins declarations.

Codex packages use `skills/` and `.mcp.json` by default. The manifest can specify other package-relative paths in `skills` and `mcpServers`. Each skill needs a `SKILL.md` with a description. OCC rejects executable files, invalid UTF-8 and NUL bytes in Codex skills. Each supporting file can contain up to 256 KiB. OCC preserves its path relative to `SKILL.md`.

A release retains the selected skills with their files and modes, plus server names and endpoints. Deleting a Namespace removes only its retained archives after all its Agents are gone.

## Release selection

Use `occ-plugin` with a dedicated OpenClaw or Codex Agent on Kubernetes Compute. Direct URLs create MCP-only releases.
Agent-owned MCP instances remain a [separate proposal](../../specs/rfcs/20261125-agent-owned-mcp.md).

The directory lists each publication. The Agent picker combines Installation and Namespace releases by catalog ID, such as `occ-plugin:weekly-reports@1.0.0`. Missing versions use `@unversioned`. Enable each release with its catalog ID and `releaseSha256`. OCC verifies the pin on save and deployment.

Bundled IDs are reserved. Overlapping publications must agree on the digest for each ID. Within a scope, declared versions remain immutable after unpublishing. For changed content, publish a new version or replace an unversioned package after removal. Select and deploy the new release.

Publishers can send `DELETE` to `{base}/{digest}` to unpublish in one scope. Other scopes, deployed files, credentials and drafts stay unchanged.

## Skill selection

### Dedicated Codex

With a model API key or Codex account, [combine](drivers/plugin.md#package-import) [Google Workspace and Slack](drivers/openclaw-plugin.md#configuration) with imported skills and MCP servers. Clear all selections, including disabled entries, before switching Drivers.

- For skills alone, set `{"enabled": true, "releaseSha256": "<digest>"}`. Use unique names and non-executable UTF-8 text without NUL bytes. Codex uploads allow 256 KiB per companion file.
- For MCP, [select access and tools](#hosted-mcp-servers) per server. An MCP-only release needs at least one selected tool.

Compute verifies the digest and builds `oce-imports` locally with manifests, skills and `.mcp.json` for connected servers. Claude skills get their inspected name and any missing description. Compute omits `agents/openai.yaml` display and invocation settings because that file can declare dependencies.

Kubernetes mounts read-only ConfigMaps. OpenShell receives the compressed package in `runtime.json` (64 KiB per runtime file). Uncompressed files must fit within 16 MiB. Strands Box cannot deliver local plugins.

Readiness requires matching policy, active skills and selected tools. Codex reads supporting files from its native cache or through the Gateway’s read-only `skills_read` tool using `plugin:skill` and a path relative to `SKILL.md`. Hosted apps and remote marketplace loading stay off.

### Dedicated OpenClaw

The Gateway registers the read-only skills directory in `skills.load.extraDirs`. `skills_read` accepts a skill name and relative path, subject to Gateway policy and Harness result limits. A same-name workspace skill can override the imported skill. Restrict workspace and native installation access if the source matters. Avoid this path when only approved skills may run.

## Hosted MCP servers

Choose one access method per server. Each has a fixed HTTPS URL. Omit disconnected servers. When you clear the last tool, the account stays in the draft. The revision omits that server and credential, so the account does not reserve the host and port. Skills deploy independently. OCE requires at least one tool when deploying an MCP-only plugin.

- **Public.** If the slot reports `publicAccess: true`, call the [details endpoint](drivers/plugin.md#selection-and-catalogs) with the plugin ID and `"managedConnection": {"slot": "docs", "sourceId": null}`. Replace `docs` with the published server name. Save a server entry such as `{"sourceId": null, "tools": {"search_docs": {}}}`. A server can still require authentication.
- **Managed.** Select a compatible Source and the tools to enable. All calls in that session use the Source, including calls to public tools. A managed connection never falls back to anonymous access.

Public servers use existing network permissions without a credential proxy. To prevent credential leakage, OCC rejects host and port overlaps with credential routes. Model keys grant no MCP access.

For managed access, register an approved
[Connection Template](connection-templates.md) and select a compatible
[Credential Source](credential-sources.md) in the Agent's Namespace.
A Static Template must permit POST to the server path. An OAuth Template
uses MCP discovery. Its server URL must match the published endpoint exactly.
The protected resource must have the same HTTPS origin as the server. Its path
can be the server path or any parent path, including `/`. For example, a
resource at `/team` covers `/team/mcp` but does not cover `/teammate/mcp`.
The resource URL cannot contain credentials or a fragment. OAuth discovery and
all tool discovery require DNS names that resolve only to public addresses.
Publication neither creates credentials nor grants access to them.

For API clients, copy the plugin ID from the catalog and use the server name from the manifest. Replace the example digest, Source ID and tool names with the actual
values. For skills alone, set `enabled: true` and `releaseSha256`. Omit `driverPolicy`.

```json
{
  "plugins": {
    "occ-plugin:weekly-reports@1.0.0": {
      "enabled": true,
      "releaseSha256": "<digest>",
      "driverPolicy": {
        "servers": {
          "reports": {
            "sourceId": "<source-id>",
            "tools": { "read_report": {}, "publish_report": {} }
          }
        }
      }
    }
  }
}
```

Use exact, case-sensitive MCP names as keys in `tools`. OpenClaw and Codex assign their own [model-facing aliases](drivers/openclaw-plugin.md#limits). OCC checks each Source at deployment. OpenShell enforces the original names when supplying credentials.

**Codex** receives your selected tools in `enabled_tools`. OCE rejects per-tool approval overrides for Codex because it does not map Codex approval settings to OCE approvers. Public servers need no Sandbox. Startup isolates the MCP OAuth store and rejects an existing MCP credentials file. Model authentication is separate. A public server can advertise OAuth. Codex can report `notLoggedIn` and still start if it lists the selected tools anonymously. Managed access requires a Sandbox and Credential Proxy that support delivery to the Harness, such as OpenShell.

**OpenClaw** uses its worker Sandbox. The Gateway policy checks exact server and tool names for public connections. To request approval for each native call to an enabled tool, set `"publish_report": {"approval": "all_actions"}` inside `tools`. This applies to public and managed servers.

The Gateway can become ready even if the policy fails to register. In that case, a tool can run without approval. If a selected public tool disappears, its name can also match another tool's alias. Direct scripts can bypass [Gateway approval](drivers/openclaw-plugin.md#limits).

Changing a release or removing a server from the draft leaves the running
revision in place. For managed access, you can [withdraw the Source binding](credential-sources/withdrawal.md).

## Request limits

Each API replica permits 20 preview or publication requests in a burst. The shared budget replenishes one request every three seconds. On HTTP 429, wait for `Retry-After`.
