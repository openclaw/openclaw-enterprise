# Namespace plugin releases

A Namespace or Installation administrator with `namespace:publish_plugins` can inspect and publish a package in that Namespace. OCC retains the reviewed content under an immutable digest. An Agent owner needs `namespace:read` to select a published release. See [Import a plugin](../guides/topics/plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent).

## Package contents

Upload an Agent Plugins, Claude or Codex package, or select one named marketplace entry whose files are in the archive. The preview lists skill names, fixed HTTPS Streamable HTTP MCP servers and excluded declarations. OCC excludes hooks, commands, provider-specific agents and local MCP launch commands. Import never runs package code. Unsafe archive paths and package size limits apply to the entire upload. Publication requires at least one supported declaration.

For Codex, include `.codex-plugin/plugin.json`. A selected entry in `.agents/plugins/marketplace.json` must use a local source. Its name must match the Codex manifest. If the package has a portable `plugin.json`, OCC reads only the Agent Plugins declarations.

Codex packages use `skills/` and `.mcp.json` by default. The manifest can specify other package-relative paths in `skills` and `mcpServers`. Each skill needs a `SKILL.md` with a description. OCC rejects executable files, invalid UTF-8 and NUL bytes in Codex skills. Each supporting file can contain up to 256 KiB. OCC preserves its path relative to `SKILL.md`. The preview excludes servers with unsupported settings, including `oauth` or `oauth_resource`.

A published release retains `SKILL.md`, supporting files, and executable modes. The release also retains the exact manifest name and endpoint of each supported hosted MCP server. A name and version identify one release in a Namespace. Repeating the same upload reuses that release. A different archive needs a new version. Bundled names and versions are reserved. When Namespace deletion reaches its terminal transaction after every Agent is gone, OCC removes retained release archives before marking the Namespace deleted.

## Release selection

This workflow requires a published Namespace package. Direct URL entry and
Agent-owned MCP instances are a [separate proposal](../../specs/rfcs/20261125-agent-owned-mcp.md).

Use the OpenClaw Plugin Driver on a dedicated OpenClaw Agent with Kubernetes
Compute. Select the plugin by name. API clients use the catalog ID, such as `occ-plugin:weekly-reports@1.0.0`. A package without a version uses `@unversioned`. OCC resolves the ID in the Agent’s Namespace and pins the content digest on deployment. A new publication does not change a running
Agent. Select the new release and deploy a new Agent revision to change the files or
server descriptors. Removing a release takes effect on the next deployment.

## Skill selection

Compute supplies the selected skill files to the Gateway as read-only content.
The release digest identifies those files. The Gateway still uses native skill
precedence. A same-name skill in the writable workspace can replace the imported
skill for a turn. Managed mode does not block native skill installs. Restrict
workspace and native administration access if the skill source matters. Avoid
same-name workspace skills. Do not use this feature where only an approved
source may execute.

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

**OpenClaw** uses its worker Sandbox. The Gateway policy checks exact server and tool names for public connections. To request approval for each native call to an enabled tool, add `"tools": {"publish_report": {"approval": "all_actions"}}` alongside `toolNames`. This applies to public and managed servers.

The Gateway can become ready even if the policy fails to register. In that case, a tool can run without approval. If a selected public tool disappears, its name can also match another tool's alias. Direct scripts can bypass [Gateway approval](drivers/openclaw-plugin.md#limits).

Changing a release or removing a server from the draft leaves the running
revision in place. For managed access, you can [withdraw the Source binding](credential-sources/withdrawal.md).

## Request limits

Each API replica permits 20 preview or publication requests in a burst. The shared budget replenishes one request every three seconds. On HTTP 429, wait for `Retry-After`.
