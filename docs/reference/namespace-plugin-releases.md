# Namespace plugin releases

A Namespace or Installation administrator with `namespace:publish_plugins` can inspect and publish a package in that Namespace. OCC retains the reviewed content under an immutable digest. An Agent owner needs `namespace:read` to select a published release. See [Import a plugin](../guides/topics/plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent).

## Package contents

The importer accepts an Agent Plugins package, a Claude plugin directory, or one named marketplace entry whose source is present in the archive. It previews skill names, fixed HTTPS Streamable HTTP MCP servers, and excluded declarations. Hooks, commands, provider-specific agents, and local MCP launch commands are excluded. Import never runs package code. Unsafe archive paths and package size limits apply to the entire upload. Publication requires at least one supported declaration.

A published release retains `SKILL.md`, supporting files, and executable modes. The release also retains the exact manifest name and endpoint of each supported hosted MCP server. An Agent draft selects the release by digest. Repacked archives with the same release digest cannot replace the original published archive. When Namespace deletion reaches its terminal transaction after every Agent is gone, OCC removes retained release archives before marking the Namespace deleted.

## Release selection

This workflow requires a published Namespace package. Direct URL entry and
Agent-owned MCP instances are a [separate proposal](../../specs/rfcs/20261125-agent-owned-mcp.md).

Use the OpenClaw Plugin Driver on a dedicated OpenClaw Agent with Kubernetes
Compute. Select `occ-import:<digest>` in the Agent draft. OCC resolves the
release in the Agent's Namespace. A new publication does not change a running
Agent. Select its digest and deploy a new Agent revision to change the files or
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

Each server in a release has a fixed HTTPS URL. Register an approved
[Connection Template](connection-templates.md) and select a compatible
[Credential Source](credential-sources.md) in the Agent's Namespace.
A static bearer Template must permit POST to the server path. An OAuth Template
uses MCP discovery. Its server URL must match the published endpoint exactly.
The protected resource must have the same HTTPS origin as the server. Its path
can be the server path or any parent path, including `/`. For example, a
resource at `/team` covers `/team/mcp` but does not cover `/teammate/mcp`.
The resource URL cannot contain credentials or a fragment. OAuth discovery and
authenticated tool discovery require DNS names that resolve only to public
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
            "toolNames": ["read_report", "publish_report"],
            "tools": { "publish_report": { "approval": "all_actions" } }
          }
        }
      }
    }
  }
}
```

Omit a server to leave it disconnected. Use separate server entries to bind
different accounts and tool lists. A tool override applies only to a selected
name. The example asks for human approval on each native `publish_report` call.

OCC checks the selected account and permitted tools at deployment. OpenShell
enforces the selected upstream names when it supplies the credential. Native
calls can require human approval. A script using the same credential can still
call an enabled tool without a Gateway review. For prompt limits, see
[managed MCP approval](drivers/openclaw-plugin.md#limits).

Changing a release or removing a server from the draft leaves the running
revision in place. To end access immediately, [withdraw the Source binding](credential-sources/withdrawal.md).

## Request limits

Each API replica permits 20 preview or publication requests in a burst. The shared budget replenishes one request every three seconds. On HTTP 429, wait for `Retry-After`.
