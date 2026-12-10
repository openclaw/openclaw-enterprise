# Namespace plugin releases

A Namespace or Installation administrator with `namespace:publish_plugins` can inspect and publish a package in that Namespace. OCC retains the reviewed content under an immutable digest. An Agent owner needs `namespace:read` to select a published release. See [Import a plugin](../guides/topics/plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent).

## Package contents

Upload an Agent Plugins, Claude or Codex package, or select one named marketplace entry whose files are in the archive. The preview lists skill names, fixed HTTPS Streamable HTTP MCP servers and excluded declarations. OCC excludes hooks, commands, provider-specific agents and local MCP launch commands. Import never runs package code. Unsafe archive paths and package size limits apply to the entire upload. Publication requires at least one supported declaration.

For Codex, include `.codex-plugin/plugin.json`. A selected entry in `.agents/plugins/marketplace.json` must use a local source. Its name must match the Codex manifest. If the package has a portable `plugin.json`, OCC reads only the Agent Plugins declarations.

Codex packages use `skills/` and `.mcp.json` by default. The manifest can specify other package-relative paths in `skills` and `mcpServers`. Each skill needs a `SKILL.md` with a description. OCC rejects executable files, invalid UTF-8 and NUL bytes in Codex skills. Each supporting file can contain up to 256 KiB. OCC preserves its path relative to `SKILL.md`. The preview excludes servers with unsupported settings, including `oauth` or `oauth_resource`.

A published release retains `SKILL.md`, supporting files, and executable modes. The release also retains the exact manifest name and endpoint of each supported hosted MCP server. An Agent draft selects the release by digest. Repacked archives with the same release digest cannot replace the original published archive. When Namespace deletion reaches its terminal transaction after every Agent is gone, OCC removes retained release archives before marking the Namespace deleted.

## Release selection

This workflow requires a published Namespace package. Direct URL entry and
Agent-owned MCP instances are a [separate proposal](../../specs/rfcs/20261125-agent-owned-mcp.md).

Use Kubernetes Compute with a dedicated OpenClaw or Codex Agent and
the `occ-plugin` Driver. Select `occ-import:<digest>` in the Agent draft. OCC resolves the
release in the Agent's Namespace. A new publication does not change a running
Agent. Select its digest and deploy a new Agent revision to change the files or
server descriptors. Removing a release takes effect on the next deployment.

## Skill selection

### Dedicated Codex

Browse the [Namespace catalog](drivers/plugin.md#package-import) with `occ-plugin`.
Select one digest for the skills and remote MCP servers you want from a release.
A model API key works without a hosted plugin account. Each Agent uses one Plugin
Driver. Clear existing selections, including disabled entries, before switching
between Namespace releases and the hosted `codex-plugin` catalog.

- For skills alone, set `{"enabled": true}`. Each skill needs `SKILL.md` and
  non-executable UTF-8 text files without NUL bytes. The 256 KiB upload limit applies
  to Codex-format companion files. Conflicting skill names prevent deployment.
- To connect a server, choose its [access and tools](#hosted-mcp-servers).
  A release with only MCP servers needs at least one connection. A mixed
  release can run with all servers disconnected.

Compute verifies the published digest and builds a local `oce-imports` marketplace.
Each plugin gets a generated manifest, its skill directories and a `.mcp.json`
for connected servers. For Claude skills, Compute writes the inspected name and
a description into the generated `SKILL.md`, supplying a description if missing.
Compute omits `agents/openai.yaml` from each skill because
it can declare additional dependencies. This also omits its display and invocation
settings. Managed servers reference credential environment names. Public servers have no credential field.

A Deployment-backed Harness reads the compressed package from read-only ConfigMaps.
OpenShell receives the package inside `runtime.json`. Each OpenShell runtime file,
including `config.toml`, must fit within 64 KiB. The uncompressed file map must
fit within 16 MiB. Strands Box cannot deliver these local plugins.

Before serving, Codex installs each plugin locally and checks its version,
enabled skills and selected MCP tools. A mismatch keeps the replacement unready.
The installed skills use the native plugin namespace. Codex reads their supporting
files from its plugin cache. Hosted apps and remote marketplace loading stay off.

### Dedicated OpenClaw

The Gateway registers the reconstructed directory in `skills.load.extraDirs`.
Companion reads use `skills_read` with the skill name and relative path, subject
to the Gateway tool policy and the Harness’s result limits. The Harness Pod
receives no additional skill mount.

Compute supplies the selected skill files to the Gateway as read-only content.
The release digest identifies those files. The Gateway still uses native skill
precedence. A same-name skill in the writable workspace can replace the imported
skill for a turn. Managed mode does not block native skill installs. Restrict
workspace and native administration access if the skill source matters. Avoid
same-name workspace skills. Do not use this feature where only an approved
source may execute.

## Hosted MCP servers

Dedicated OpenClaw and Codex Agents can enable servers from an imported release. Each server has a fixed HTTPS URL. For managed access, register an approved
[Connection Template](connection-templates.md) and select a compatible
[Credential Source](credential-sources.md) in the Agent's Namespace.
A Static Template must permit POST to the server path. An OAuth Template
uses MCP discovery. Its server URL must match the published endpoint exactly.
The protected resource must have the same HTTPS origin as the server. Its path
can be the server path or any parent path, including `/`. For example, a
resource at `/team` covers `/team/mcp` but does not cover `/teammate/mcp`.
The resource URL cannot contain credentials or a fragment. OAuth discovery and
all tool discovery require DNS names that resolve only to public
addresses.
Publication neither creates credentials nor grants access to them.

For API clients, use the digest from the preview and the server name from the
manifest. Replace the example digest, Source ID and tool names with the actual
values. A release with only skills needs only `enabled: true`.

```json
{
  "plugins": {
    "occ-import:<digest>": {
      "enabled": true,
      "driverPolicy": {
        "releaseSha256": "<digest>",
        "servers": {
          "reports": {
            "sourceId": "<source-id>",
            "toolNames": ["read_report"]
          }
        }
      }
    }
  }
}
```

Omit a server to leave it disconnected. Use separate server entries to bind
different accounts and tool lists. OCC checks each Source and tool selection at
deployment.

On dedicated OpenClaw and Codex Agents, choose access independently for
each server. Use distinct server names. A model API key grants no MCP access.

If a server lists both public and private tools when signed in, choose one
Credential Source and enable both kinds of tools in that session. All calls
in that session use the Source. A separate anonymous connection to the same
host and port would share its network policy, so OCC refuses that combination.

- **Public.** When the catalog slot has `publicAccess: true`, use
  `{"public": true, "toolNames": ["search_docs"]}` as the server entry.
  To list available tools, send `"managedConnection": {"slot": "docs", "sourceId": null}`
  with the plugin ID to the [details endpoint](drivers/plugin.md#selection-and-catalogs).
  Use the published server name for `slot`. Save only the tool IDs you choose.
  Select at least one tool. A server may still require authentication.
  Public access needs no Source or credential proxy. The Agent's network
  policy must allow the endpoint. Use a different host or port from any
  credential route.
- **Managed.** Use the `sourceId` example above. The Sandbox and Credential
  Proxy must support credential delivery for the Harness executables, endpoint,
  MCP methods and selected tools. OpenShell provides this capability today.
  If credentials are unavailable, deployment fails without switching to public access.

**Codex** requires at least one tool per connected server and supports
enablement only. Public servers work without a Sandbox. Codex can probe
OAuth metadata anonymously. For public servers, startup isolates the MCP OAuth
store and refuses an existing MCP credentials file. The model login is separate.

**OpenClaw** uses its regular worker Sandbox. For public servers the Gateway
checks the exact server and tool names even when no approval is required.
For public and managed servers it accepts a `tools` map alongside `toolNames`. For example,
`"tools": {"publish_report": {"approval": "all_actions"}}` requests human
approval for an enabled native `publish_report` call. Gateway approval covers native calls.
Scripts with direct network access can bypass Gateway review. See
[managed MCP approval](drivers/openclaw-plugin.md#limits).

Changing a release or removing a server from the draft leaves the running
revision in place. To end access immediately, [withdraw the Source binding](credential-sources/withdrawal.md).

## Request limits

Each API replica permits 20 preview or publication requests in a burst. The shared budget replenishes one request every three seconds. On HTTP 429, wait for `Retry-After`.
