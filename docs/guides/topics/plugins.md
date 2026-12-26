# Agent plugins

Plugins give an Agent extra tools or access to an integration. Select them per
Agent: two Agents can share a Configuration without sharing plugins. New Agents
start with no user-selected plugins. An Installation operator must select a
compatible Plugin Driver before an Agent can save nonempty plugin selections.

## Choose a supported plugin

- **Embedded OpenClaw** supports the bundled Diffs plugin on Kubernetes. Diffs
  lets an Agent show the difference between two pieces of text. Start with
  [Configure Agent plugins](plugins-configure.md).
- **Dedicated OpenClaw and Codex** on Kubernetes can use [Google Workspace](../../../apps/controller/plugins/oce-google-workspace/README.md),
  Slack and [Namespace plugins](plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent)
  with skills or hosted MCP servers. Dedicated OpenClaw also supports
  [Microsoft Graph](openclaw-plugins.md#connect-an-outlook-inbox).
- **Dedicated Codex** needs a Codex account Source to browse and use hosted
  apps. Check that the runtime supports the selected approval policy.
  With an API key, best-effort deployment disables selected apps and reports
  `PLUGIN_AUTH_REQUIRED`. See
  [supported plugins and approval policies](../../reference/agent-plugins.md#current-support).
- **SSH Compute** supports Agents without user-selected plugins or an Agent
  default plugin approver policy only.

## Know when a change takes effect

Saving a selection does not change the running Agent. Deploy a new version to
apply it. A deployment can succeed with a plugin disabled if installation fails
or, for Codex, the app still needs authentication.
[Check the deployment warnings](plugins-configure.md#check-the-result), then
ask the deployed Agent to use the plugin and inspect its tool result. The
documented TUI tool check needs the optional gateway loopback password; the
HTTP model check shows only the assistant's reply. Disabling or removing a plugin
also requires a new deployment and does not interrupt an active turn.

Plugin approval does not grant filesystem access or override the Agent's
authorization, network, or sandbox restrictions. See the
[Agent plugin reference](../../reference/agent-plugins.md) for approval modes,
request fields, and failure behavior.
