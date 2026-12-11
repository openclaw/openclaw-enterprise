# Plugin releases

Open **Plugins** to browse built-in plugins, Installation releases and releases in the selected Namespace. See [Import a plugin](../guides/topics/plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent).

Search by name or source in the directory and Agent picker. OCC derives `sourceLabel` when listing plugins. It shows the GitHub repository, MCP hostname, **Uploaded** or **Bundled**. This label never changes the manifest, release digest or Agent selection.

## Publication scopes

- **Installation** uses `/plugin-releases`. Installation `administer` permits publication to every Namespace.
- **Namespace** uses `/namespaces/{namespaceId}/plugin-releases`. Namespace `publish_plugins` permits publication in that Namespace.

Use `GET` on either path with `read` on that scope. Each response includes `plugins`, `canPublish` and `canUnpublish`. An administrator can unpublish an existing release even when the Plugin Driver is disabled. The Namespace response also includes an `installation` object with the shared plugins and their separate publication permission.

## Inspect a plugin

Open a plugin to review its publisher, description, skills and remote MCP servers. For a GitHub import, **View source** opens the repository at the reviewed commit. When the manifest supplies `interface.defaultPrompt`, expand **Example prompts** below the components. OCC displays the publisher’s suggestions without running them.

- Select a **skill** to read its description and formatted `SKILL.md`. The Console renders Markdown without executing embedded HTML or requesting external images.
- Select a **remote MCP server** to inspect the endpoint. **Discover public tools** asks the published server for its tool list without sending credentials. A server can still require a connection. For authenticated access, select a Credential Source in the Agent’s plugin picker.

Use `GET` on either base path with `/details` appended. Pass `pluginId` from the directory and `scope=installation` or `scope=namespace`. A Namespace reader can view a shared publication through the Namespace route. To discover public tools, use `POST` on `/tools` with the same fields and the server name in `slot`. The Driver resolves the endpoint from the selected publication. Viewing details alone sends no requests to the server.

New package imports keep declared local logos, screenshots and skill icons within a shared 3 MiB image budget. The directory shows the plugin logo beside its name, falling back to the first letter. Screenshots and skill icons load when you open the plugin. The Console displays these assets without contacting the publisher. They stay out of Agent discovery and deployment payloads. Older releases keep their original metadata, including when republished.

## Choose an import source

Use `POST` with the chosen base path. OCC checks publication permission before reading the source.

| Source                    | Preview input                                                 | What the publisher reviews                                                                        |
| ------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Uploaded archive          | `archiveBase64` and optional `marketplaceEntry`               | One package or a local entry in the archive.                                                      |
| Public GitHub marketplace | `repositoryUrl`, `marketplaceEntry` and the selected `commit` | A local or linked package from a pinned marketplace.                                              |
| Remote MCP server         | `mcpUrl`                                                      | A single fixed HTTPS endpoint. The Driver generates a stable server name from the normalized URL. |

All sources accept optional `displayName` (up to 128 characters) and `description` (up to 4,096). Both affect the reviewed digest. Neither changes the manifest name, catalog ID, skill names or MCP endpoints. Direct MCP imports default to the hostname for display.

1. For GitHub, append `/marketplace` to the base path and send a public repository URL and optional `ref`. A GitHub tree URL or a link to a supported `marketplace.json` file can supply the ref, and a file link selects only that index file. OCC resolves the branch or tag once. Choose entries and retain the returned commit. OCC fetches a linked public GitHub repository only when you preview or publish its entry. To preview a single root package directly, omit the entry and supply a repository URL with an optional ref.
2. Append `/preview` and send the selected input. Check the skill names, server URLs and omissions. The response includes the catalog `id`, `digest`, `archiveSha256` and, for GitHub, `commit`. Direct MCP IDs use the hostname and a short hash of the endpoint so two paths on one host have distinct IDs. The display name does not affect the ID. For an MCP URL, `archiveSha256` identifies the normalized URL and display name. The preview does not contact the MCP server, infer an authentication method or create a Connection Template.
3. Publish at the base path with the reviewed input and both hashes. For GitHub, send the commit instead of a branch or tag. OCC retrieves the pinned archive again and verifies the reviewed bytes and content. A mismatch requires a new preview. Deployment reads the retained release without contacting GitHub.

A GitHub marketplace entry can use a local directory, a public GitHub repository (`url` or `github`) or its subdirectory (`git-subdir`). OCC resolves one repository hop. It uses the entry’s `sha` when present, then `ref` or the default branch. The archive hash covers both resolved commits. If the linked repository moves before publication, preview again. The directory shows the marketplace as the source. Uploaded archives resolve only local directories. Command sources never run.

Linked repositories in a batch share a 128 MiB expanded download allowance and the original 45-second request deadline. Select smaller batches if either limit is reached.

### Choose release contents

Expand a marketplace row to inspect its skills and remote MCP servers. All supported items start checked. A standalone package shows the same controls after its first preview. Changing a selection requires a fresh preview.

On an archive or GitHub request, provide `components` with both arrays of exact names from the preview. For a batch, set it on each entry you want to customize. Omit `components` to include all supported items. The following selection publishes only one skill and no MCP servers.

```json
{ "components": { "skills": ["stripe-best-practices"], "mcpServers": [] } }
```

OCC checks that each name exists and that at least one item is selected. It preserves package order, filters the skill files, icons and servers, and hashes the resulting release. The archive hash still identifies the source. Only the selected contents reach the directory and Agent deployments.

### Import multiple plugins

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

OCC streams public GitHub archives from `codeload.github.com` without credentials or redirects. Each download is limited to 64 MiB compressed, 128 MiB expanded and 16,384 entries. Listing reads the index and package metadata. For a selected entry, OCC builds a deterministic archive from the index and the selected package. Its `archiveSha256` covers that archive. The usual package limits still apply, including 16 MiB compressed and 32 MiB expanded. For private or larger repositories, upload the resolved plugin as an archive. Keep credentials out of URLs.

## Package contents

Upload an Agent Plugins, Claude or Codex package, or select marketplace entries whose files are in the archive. The preview lists skill names, fixed HTTPS Streamable HTTP MCP servers and excluded declarations. A skill that exceeds its file limits or fails the Codex text requirements is excluded as a whole. Other supported skills and servers stay selectable. OCC excludes hooks, commands, provider-specific agents and local MCP launch commands. Import never runs package code. Unsafe archive paths and package size limits apply to the entire upload. A package can declare up to 4,096 MCP servers across its descriptors. Publication requires at least one supported declaration.

The [Agent Plugins 1.0 specification](https://agent-plugins.org/specification) defines the fields for a portable `mcp.json` server. Claude and Codex packages can also use `http`, `streamable_http` or omit the transport for a remote URL. OCC ignores client metadata such as inline OAuth registrations. It excludes local commands and server policies or headers it cannot enforce. Publishers can keep names such as `CRM v2.1`. The runtime uses an alias when needed.

Use query options only for public values such as `?client=desktop`. The full URL appears in the preview and the published release. OCC keeps the query for discovery, Connection Template matching and MCP requests. A credential route covers all queries on the approved path. Keep secrets in Credential Sources and omit URL fragments.

A Claude or Codex server can declare an `oauth_resource` that covers its HTTPS endpoint, including a parent path on the same origin. OCC checks this hint during import. When you create a Connection Template, OAuth discovery reads the resource from the server’s protected resource metadata. ChatGPT apps stay out of the release. Skills that rely on a local server or app may need other tools to work.

For Codex, include `.codex-plugin/plugin.json`. A selected entry in `.agents/plugins/marketplace.json` must match the Codex manifest name. When a package includes both Claude and Codex manifests, OCC uses the selected marketplace’s format. If the package has a portable `plugin.json`, OCC reads only the Agent Plugins declarations.

Codex packages use `skills/` and `.mcp.json` by default. The manifest can specify other package-relative paths in `skills` and `mcpServers`. Each skill needs a `SKILL.md` with a description. OCC rejects executable files, invalid UTF-8 and NUL bytes in Codex skills. Each supporting file can contain up to 256 KiB. OCC preserves its path relative to `SKILL.md`.

A release retains the selected skills with their files and modes, plus server names and endpoints. Deleting a Namespace removes only its retained archives after all its Agents are gone.

## Release selection

Direct URL import creates an MCP-only release through `occ-plugin`.
Agent-owned MCP instances remain a [separate proposal](../../specs/rfcs/20261125-agent-owned-mcp.md).

Use Kubernetes Compute with a dedicated OpenClaw or Codex Agent and `occ-plugin`. The directory lists each publication separately. The Agent picker combines Installation and Namespace releases by catalog ID, such as `occ-plugin:weekly-reports@1.0.0`. Unversioned packages use `@unversioned`. API clients select the returned ID. Deployment pins the content digest.

Bundled IDs are reserved. A Namespace and the Installation can publish the same ID with the same digest. A different digest for that ID conflicts wherever the scopes overlap. For an upgrade, publish a new version, select it and deploy a new revision.

To unpublish, send `DELETE` to the chosen base path with `/{digest}` appended. This requires publication permission. The release stays available if published in the other scope. Unpublishing preserves deployed files and leaves credentials and drafts unchanged.

## Skill selection

### Dedicated Codex

Use the [combined catalog](drivers/plugin.md#package-import) to select [bundled Slack](drivers/openclaw-plugin.md#configuration) alongside imports. You can use a model API key or Codex account. To switch Drivers, clear all selections, including disabled entries. A release can supply skills, remote MCP servers or both.

- For skills alone, set `{"enabled": true}`. Skills must contain non-executable UTF-8 text without NUL bytes. Duplicate skill names block deployment. The 256 KiB companion file limit applies to Codex-format uploads.
- For MCP, [select access and tools](#hosted-mcp-servers) per server. An MCP-only release needs at least one selected tool.

Compute verifies the digest and generates a local `oce-imports` marketplace. Each plugin includes its manifest, skill tree and a `.mcp.json` for connected servers. For Claude skills, Compute writes the inspected name and fills in a missing description. It omits `agents/openai.yaml` and its display and invocation settings because this file can declare dependencies.

A Kubernetes Deployment mounts read-only ConfigMaps. OpenShell receives the compressed package in `runtime.json` and limits each runtime file to 64 KiB. The uncompressed file map must fit within 16 MiB. Strands Box cannot deliver local plugins.

Before serving, Codex checks the effective policy, active skills and selected MCP tools. A mismatch blocks readiness. Codex reads supporting files from its native plugin cache. Hosted apps and remote marketplace loading stay off.

### Dedicated OpenClaw

The Gateway registers the read-only skills directory in `skills.load.extraDirs`. `skills_read` accepts a skill name and relative path, subject to Gateway policy and Harness result limits. A same-name workspace skill can override the imported skill. Restrict workspace and native installation access if the source matters. Avoid this path when only approved skills may run.

## Hosted MCP servers

Each server has a fixed HTTPS URL. Omit it to leave it disconnected. Choose one access method per server. You can save a draft before selecting tools. To deploy an enabled MCP-only plugin, select at least one tool across its servers. A plugin with skills can deploy with its skills alone.

- **Public.** If the slot reports `publicAccess: true`, call the [details endpoint](drivers/plugin.md#selection-and-catalogs) with the plugin ID and `"managedConnection": {"slot": "docs", "sourceId": null}`. Replace `docs` with the published server name. Save a server entry such as `{"public": true, "toolNames": ["search_docs"]}`. A server can still require authentication.
- **Managed.** Select a compatible Source and the tools to enable. All calls in that session use the Source, including calls to public tools. A managed connection never falls back to anonymous access.

Public access uses existing network permissions and needs no credential proxy. OCC rejects a public server that shares a host and port with a credential route because it could receive that credential. A model API key grants no MCP access.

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
values. A release with only skills needs only `enabled: true`.

```json
{
  "plugins": {
    "occ-plugin:weekly-reports@1.0.0": {
      "enabled": true,
      "driverPolicy": {
        "releaseSha256": "<digest>",
        "servers": {
          "reports": {
            "sourceId": "<source-id>",
            "toolNames": ["read_report", "publish_report"]
          }
        }
      }
    }
  }
}
```

OCC checks each selected Source at deployment. OpenShell enforces the selected upstream tool names when it supplies the credential.

**Codex** supports tool enablement without approval overrides. Public servers need no Sandbox. Startup isolates the MCP OAuth store and rejects an existing MCP credentials file. Model authentication is separate. Codex can probe OAuth metadata anonymously. Managed access requires a Sandbox and Credential Proxy that support delivery to the Harness, such as OpenShell.

**OpenClaw** uses its worker Sandbox. The Gateway policy checks exact server and tool names for public connections. To request approval for each native call to an enabled tool, add `"tools": {"publish_report": {"approval": "all_actions"}}` alongside `toolNames`. This applies to public and managed servers.

The Gateway can become ready even if the policy fails to register. In that case, a tool can run without approval. If a selected public tool disappears, its name can also match another tool's alias. Direct scripts can bypass [Gateway approval](drivers/openclaw-plugin.md#limits).

Changing a release or removing a server from the draft leaves the running
revision in place. For managed access, you can [withdraw the Source binding](credential-sources/withdrawal.md).

## Request limits

Each API replica permits 20 preview or publication requests in a burst. The shared budget replenishes one request every three seconds. On HTTP 429, wait for `Retry-After`.
