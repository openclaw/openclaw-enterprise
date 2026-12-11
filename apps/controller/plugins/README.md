# OCE managed plugin packages

The [OCE marketplace index](./marketplace.json) lists packages by name and relative directory.
Each package has a [plugin.json](./oce-google-workspace/plugin.json) at its root. The
`ai.openclaw.oce` extension points to the release that OCE deploys.

OCE reads the release to decide what to install and which processes can use an account.

- [Google Workspace](./oce-google-workspace/README.md) declares [Gmail, Drive and Calendar MCP servers](./oce-google-workspace/mcp.json). Choose an account and tools for each service.
- [Slack](./oce-slack/ai.openclaw.oce/release.json) pins the [MCP server declaration](./oce-slack/mcp.json). The worker exposes only the selected tools.
- [Microsoft Graph](./oce-microsoft-graph/ai.openclaw.oce/release.json) pins a skill and declares one request per supported HTTP method on Graph. See [Microsoft Graph setup](./oce-microsoft-graph/README.md).

For example, Microsoft Graph includes the following entry in `requests`.

```json
{
  "binary": "/**",
  "method": "GET",
  "host": "graph.microsoft.com",
  "path": "/**"
}
```

`binary: "/**"` (`ANY_EXECUTABLE`) lets every process in the Sandbox use the approved route.
The separate `path: "/**"` covers every path on the specified host.
OCE rejects direct requests that omit `binary`. The Connection Template can narrow the route.

For Microsoft Graph, the Plugin Driver declares `recipient: { mode: "manual" }`.
OCC offers manual Connection Templates whose API destinations permit at
least one request for the slot.

The [Google Workspace](./oce-google-workspace/ai.openclaw.oce/connection-templates/google-workspace.json)
and [Microsoft Graph](./oce-microsoft-graph/ai.openclaw.oce/connection-templates/)
examples prefill the [Connection Template editor](../../../docs/guides/console/secrets.md#start-from-an-example-or-json).
Administrators can also import the JSON in Credentials. Examples use the
create request format without `namespaceId`. They leave existing Templates unchanged.

To bundle MCP servers, add the package to the marketplace index. Declare fixed
HTTPS endpoints in `mcp.json`. Pin its hash in the [release](./oce-google-workspace/ai.openclaw.oce/release.json)
and declare one credential slot, bearer placeholder and set of MCP protocol versions
per server. Ship the package in both controller and runtime images.
OCE discovers tools with the selected account. OpenShell enforces the selected
tool names before injecting credentials. Newly discovered tools require selection
and deployment.

The Plugin Driver registers each package by version. Publish changed release bytes under a new version so existing Agent selections continue to identify the reviewed release.

Microsoft Graph declares `policyScope: "enablement_only"`. Google Workspace and
Slack support per-tool approval on dedicated OpenClaw. Codex supports tool
selection without approval overrides. See [managed package settings](../../../docs/reference/drivers/openclaw-plugin.md#configuration).

The package follows the Agent Plugins JSON schema and keeps skills beside the manifest.
For the packaging conventions, see the [OpenAI plugin structure](https://developers.openai.com/plugins/build/plugins#plugin-structure)
and [Anthropic plugin layout](https://code.claude.com/docs/en/plugins-reference#standard-layout).
