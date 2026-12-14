# OCE managed plugin packages

The [OCE marketplace index](./marketplace.json) lists packages by name and relative directory.
Each package has a [plugin.json](./oce-google-workspace/plugin.json) at its root. The
`ai.openclaw.oce` extension points to the release that OCE deploys.

OCE reads the release to decide what to install and which processes can use an account.

- [Google Workspace](./oce-google-workspace/ai.openclaw.oce/release.json) pins a skill and the `gog` executable. Its operation map restricts credentialed requests to the installed binary.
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

For Google Workspace and Microsoft Graph, the Plugin Driver declares
`recipient: { mode: "manual" }`. The Connection Template specifies the OAuth endpoints.
OCC offers manual Templates whose API destinations permit at least one request for the slot.

The [Google Workspace](./oce-google-workspace/ai.openclaw.oce/connection-templates/google.json)
and [Microsoft Graph](./oce-microsoft-graph/ai.openclaw.oce/connection-templates/)
examples appear only when an administrator opens the [Connection Template editor](../../../docs/guides/console/secrets.md#start-from-an-example-or-json)
from the corresponding plugin in the Agent editor.
They use the create request format without `namespaceId`. The administrator
chooses availability and reviews the settings before saving. The examples
have no effect on account eligibility or existing Templates.

To bundle another managed MCP server, add its package to the marketplace index. Its `mcp.json` declares one Streamable HTTP server with a fixed HTTPS endpoint. Its [release](./oce-slack/ai.openclaw.oce/release.json) pins the descriptor hash and declares the credential slot, bearer placeholder, and MCP protocol versions. The controller and runtime images ship the reviewed package together. OCE discovers tools with the selected account, and the operator selects tools in the Agent configuration. The Sandbox translates those names into request policy; the bundled OpenShell implementation enforces them before credential injection. Newly discovered tools require selection and deployment before calls are allowed.

The Plugin Driver registers each package by version. Publish changed release bytes under a new version so existing Agent selections continue to identify the reviewed release.

Google Workspace and Microsoft Graph declare `policyScope: "enablement_only"`. The Plugin Driver advertises this scope for the versioned plugin ID so the Console can render the same enable switch as a Codex plugin before catalog discovery completes. OCC refuses tool approvals, reviewers, and per-tool overrides for these packages.

Select an OAuth Source in the optional Google Workspace `account` slot.
OCC intersects the [reviewed operations](./oce-google-workspace/ai.openclaw.oce/operations.json)
with that Source's Template. The Credential Proxy supplies the bearer on admitted requests.
See the [operator guide](../../../docs/guides/topics/openclaw-plugins.md#deploy-and-verify)
and [operation map generator](../../../scripts/google-operation-map/README.md).

The package follows the Agent Plugins JSON schema and keeps skills beside the manifest.
For the packaging conventions, see the [OpenAI plugin structure](https://developers.openai.com/plugins/build/plugins#plugin-structure)
and [Anthropic plugin layout](https://code.claude.com/docs/en/plugins-reference#standard-layout).
