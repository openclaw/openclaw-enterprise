# OCE managed plugin packages

The [OCE marketplace index](./marketplace.json) lists packages by name and relative directory.
Each package has a [plugin.json](./oce-google-workspace/plugin.json) at its root. The
`ai.openclaw.oce` extension points to the release that OCE deploys.

- **CLI packages** pin skills and worker executables, such as [Google Workspace](./oce-google-workspace/ai.openclaw.oce/release.json) with Linux `gog` binaries and [Jira Cloud](./oce-jira/ai.openclaw.oce/release.json) with Linux `jira` binaries. The release declares the executable’s `runtimeDirectory` and artifact hashes.
- **Hosted MCP packages** declare a remote server, such as [Slack](./oce-slack/mcp.json) with its [Slack MCP endpoint](https://docs.slack.dev/ai/slack-mcp-server/).

To bundle another managed MCP server, add its package to the marketplace index. Its `mcp.json` declares one Streamable HTTP server with a fixed HTTPS endpoint. Its [release](./oce-slack/ai.openclaw.oce/release.json) pins the descriptor hash and declares the credential slot, bearer placeholder, and MCP protocol versions. The controller and runtime images ship the reviewed package together. OCE discovers tools with the selected account, and the operator selects tools in the Agent configuration. The Sandbox translates those names into request policy; the bundled OpenShell implementation enforces them before credential injection. Newly discovered tools require selection and deployment before calls are allowed.

The Plugin Driver registers each package by version. Publish changed release bytes under a new version so existing Agent selections continue to identify the reviewed release.

The package’s OCE extension declares `policyScope: "enablement_only"`. The Plugin Driver advertises this scope for the versioned plugin ID so the Console can render the same enable switch as a Codex plugin before catalog discovery completes. OCC refuses tool approvals, reviewers, and per-tool overrides for these packages.

Google Workspace’s optional `account` slot refers to a credential attached to the Agent.
OpenShell supplies the worker with a placeholder. The request guard checks the
[pinned operation map](./oce-google-workspace/ai.openclaw.oce/operations.json) and the source’s host, path and scope limits before
OpenShell substitutes the bearer. The Agent can also attach credentials for use
outside the plugin. The [operator guide](../../../docs/guides/credential-proxy.md#enable-google-workspace-requests-from-a-dedicated-worker)
describes registration and verification. See the [operation map generator](../../../scripts/google-operation-map/README.md) for coverage and regeneration.

Jira Cloud's `account` slot uses a static Source under a `static` Connection Template. The Jira release declares Basic authorization for its placeholder. The selected site, CLI environment settings, and reviewed CLI routes must agree. The Template can narrow the read and write methods available to the Agent. See the [Jira setup guide](../../../docs/guides/integrations/jira-cli.md).

The package follows the Agent Plugins JSON schema and keeps skills beside the manifest.
For the packaging conventions, see the [OpenAI plugin structure](https://developers.openai.com/plugins/build/plugins#plugin-structure)
and [Anthropic plugin layout](https://code.claude.com/docs/en/plugins-reference#standard-layout).
