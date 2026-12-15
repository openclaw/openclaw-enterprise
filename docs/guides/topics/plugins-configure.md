# Configure Agent plugins

Choose plugins in the Console or OpenClaw Control Plane (OCC) CLI, then deploy
a new Agent version. Check [plugin support](../../reference/agent-plugins.md#current-support)
for catalog and approval options. The CLI example uses Diffs on embedded
OpenClaw with Kubernetes.

To switch Plugin Drivers or clear selections from an unknown Driver, save
an empty plugin map before adding plugins.

## Use the console

Open **Agents**, select the Agent, then open **Create new version** → **Plugins**.
Use **Configure plugins** to edit accounts and tools. On dedicated OpenClaw
or Codex, choose **Bundled and imported plugins** if prompted.

For plugins with several **MCP servers**, check each one you want to set up.
For example, [Google Workspace](../../../apps/controller/plugins/oce-google-workspace/README.md)
lists **Gmail**, **Google Drive** and **Google Calendar**. Choose **Configure**
to switch servers without losing your selections. **Editing** marks the current server.

Checking a server grants no access. Choose an account or **Public (no credentials)**
when available, then [select tools](#configure-a-hosted-mcp-plugin). For an account,
the operator and Agent need Source `operate`. Unchecking a server removes only
its access settings and tools from the draft. Deploy to apply the change.
To end credential access sooner, [withdraw the binding](../../reference/credential-sources/withdrawal.md).

On dedicated Codex, choose a ready [Codex account Source](../integrations/codex-plugins.md)
to search the hosted catalog and use its apps. A model API key cannot authorize
these requests. If browsing is unavailable,
use **Plugin selections JSON** to enter a known plugin ID.

Select **Save plugin selections**, [deploy the change](#deploy-the-change)
and check [deployment status](../../reference/agents.md#deployment-status).
The previous version's [Plugins tab](../console/configuration-plugins-and-files.md#plugins-tab)
keeps its original selections. Hosted discovery uses the draft credential,
which can differ from the running version's. Browsing a plugin does not install it.

If **Add** is disabled, select the plugin or its information button to see
why and find any setup link. Press Escape or click outside to close the popover.

The default approval menu follows the selected Driver's capabilities. Codex
offers all four choices for hosted apps. Embedded OpenClaw disables `all_actions` and
`write_actions`. The API rejects those unsupported values as well.

For a selected Codex app, choose `write_actions` as its default approval and
`human` as its default reviewer to request operator approval for actions Codex
does not mark read-only. New app actions inherit that default. Deploy, then
check the effective policy and a normal Agent turn; a saved selection alone does
not prove approval routing. See the [approval policy](../../reference/agent-plugins.md#approval-policy)
and [runtime proof limits](../../reference/drivers/plugin-bundled.md#native-mappings-and-limits).

<a id="import-a-plugin-for-a-dedicated-openclaw-agent" class="anchor-alias"></a>

## Import a plugin for a dedicated Agent

Use Kubernetes Compute and enable `occ-plugin` for imports. The Agent catalog includes releases from both scopes.
Review the package before publication. On OpenClaw, scripts can run with the Agent’s permissions.

1. Open **Plugins** → **Import plugin**. If both scopes are available, choose **Installation** (Installation `administer`) to share across Namespaces or your Namespace (`publish_plugins`) for local use. Under **Import from**, choose a source.

   - **Package archive** — Upload a `.tar`, `.tgz` or `.tar.gz` up to 16 MiB. Select **Preview package**.
   - **GitHub marketplace** — Paste a public repository or marketplace file URL. Select **Load marketplace** and check the commit.
   - **MCP server URL** — Enter a fixed HTTPS endpoint without credentials.

2. Check individual plugins or **Select all available**. Search to select matching plugins. Expand a row to edit **Display name** and **Description** and choose skills and MCP servers. Preview the selection before publishing. Open a release to **Discover public tools** or **Create connection template** for OAuth.
3. With Namespace `read` and Agent `read` and `update`, open the dedicated
   Agent's **Plugins** tab. When creating an Agent, open **Plugins** and
   choose **Bundled and imported plugins** if prompted. Clear existing
   selections to switch catalogs.
   On a saved Agent, **Configure plugins** shows one catalog. If it shows
   hosted apps, clear and save any existing selections. Then save a selection
   using the [published release ID](../../reference/namespace-plugin-releases.md#release-selection)
   in **Plugin selections JSON**, such as `{"occ-plugin:weekly-reports@1.0.0":{"enabled":true}}`.
   Otherwise, add the release in **Configure plugins**. Skills work without a
   connected server. If the plugin lists several **MCP servers**, check the ones you need.
   Choose an account or **Public (no credentials)** when offered. Select
   **Load tools**. For an MCP-only release, enable at least one tool across
   its servers before deployment.
   If the server rejects public access, choose an account and load tools again.
   OpenClaw supports per-tool human approval for either access choice.
   See [MCP access and tools](../../reference/namespace-plugin-releases.md#hosted-mcp-servers).
4. Save the selections. With Agent `deploy`, select **Deploy new version**.
   On a fresh turn, verify the skill's expected result or a harmless tool call.
   For a mixed release, check both. On Codex, look for the skill under its
   native plugin name. For [OpenShell delivery](../../reference/drivers/openshell-sandbox/harness-providers.md#codex-plugin-installation),
   wait for the Harness to verify the archive. On OpenClaw, check for a same-name workspace skill.

**Unpublish** removes a release from one scope. Existing deployments keep their pins.

See [Plugin releases](../../reference/namespace-plugin-releases.md)
for release identity, credential checks, and native skill precedence.

<a id="configure-slack-search"></a>

## Configure a hosted MCP plugin

For public access, the Agent needs network access to the published endpoint.

On dedicated Codex, [connect an account](../../reference/drivers/openclaw-plugin.md#configuration)
for each bundled server you need. Select **Load tools** and enable the tools
you need. An MCP-only plugin needs at least one tool to deploy. Codex cannot apply
per-tool approvals to bundled or imported MCP tools.

For managed access on OpenClaw, choose a compatible TokenService Source and select **Load tools**. The Sandbox enforces your selection for worker and script calls. See
[Get started with managed OpenClaw plugins](openclaw-plugins.md) for a complete
walkthrough.

For a static bearer, register a Source through a compatible static Connection
Template. See [Register a static Source](../../reference/credential-sources/managed-static.md#register-a-source).

For **Load tools**, verify that the OCC API can resolve and reach the MCP
endpoint. Runtime tool calls use the Agent's Sandbox policy. The picker omits
upstream tool names that the reviewed Plugin cannot deploy.

Open **Plugins** and add the plugin. Choose a compatible account directly in the
plugin or use **Connect account** to authorize one from an approved Connection
Template. Switching accounts clears that server’s tool inventory, tool selection,
and per-tool approval overrides. Select **Load tools**, choose the tools to
enable, and set their approvals again before you save and deploy. Loading tools
again refreshes the inventory and preserves your selection. On OpenClaw, an empty
selection leaves that server disabled.
On OpenClaw, open **Tool policy** for an enabled tool and set **Require approval for** to
**Every action** to require human approval for each native call. Select
**No additional approval** to run without a prompt. The request names the server and tool;
it does not show arguments. Save and [deploy the change](#deploy-the-change). A direct
script using the same credential can call that enabled tool without Gateway approval.
If the Slack channel is enabled, remove native Slack per-plugin approver overrides before deploying a managed MCP approval policy.
Removing the Plugin does not delete its Source or change an independent Agent credential attachment. [Withdraw the Source](../../reference/credential-sources/withdrawal.md) to revoke a running version's credential access.

For example, the reviewed Slack MCP server is `https://mcp.slack.com/mcp`; the
worker receives a credential placeholder in `SLACK_MCP_TOKEN`. Select `slack_search_public` if
the account advertises it. Inspect its worker server and tool filter:

```sh
OPENCLAW_CONFIG_PATH="$OPENCLAW_NODE_STATE_DIR/openclaw.json" openclaw config get nodeHost.mcp.servers.oce_mcp_slack --json
```

These checks verify configuration and admission. Live Slack OAuth search and
an unselected-tool denial were qualified in [#4673](https://github.com/openclaw/openclaw-enterprise/pull/4673).
A real Slack MCP call using a static Source remains separately unverified.

## Before you start

- [Connect the OCC CLI](../cli.md#connect-to-your-installation) to your
  Installation. The examples also use Node.js and a protected service-key file.
- Choose an Agent configured for embedded OpenClaw on Kubernetes and an
  Installation that explicitly selects the bundled OpenClaw Plugin Driver
  (an `occ-plugin` entry under `drivers.plugin`); no Plugin Driver is selected by default.
  See [Driver selection](../../reference/drivers/plugin-bundled.md#selection-and-catalogs).
  SSH Compute rejects Agents with plugin selections or an Agent default plugin
  approver policy.
- You need permission to read, update, and deploy the Agent, read its
  Configuration, and read the new Agent revision. Every Agent update, including
  a plugin-only change, also needs `operate` on each Credential Source bound to the Agent or
  its Configuration. Otherwise, the update returns `403`. Agent revision `read` is
  [bound per AgentRevision](../../reference/authorization.md#manage-namespace-policy), so a member with
  only exact grants cannot read the status of an Agent revision that did not exist
  when the grants were made; an administrator can check it or grant `read` on
  that Agent revision. Existing
  [model credential requirements](../../reference/agents.md#harness-authentication)
  still apply when deploying.
- Check the Agent Configuration's tool policy. Selecting Diffs adds it to the
  [tool allowlist](../../reference/drivers/plugin-bundled.md#native-mappings-and-limits).
  If the Configuration's `tools.deny` blocks every Diffs tool, for example with
  `"*"`, `"diffs"` or `"group:plugins"`, Agent create, update, provisioning
  and deployment return `400` naming `tools.deny` and the plugin. A deny-all list
  would leave no callable tool, so every turn would fail. Remove the matching
  deny item before selecting Diffs. Create Agent checks the pair before it saves
  anything, so after this refusal every field stays editable, the Configuration
  included. If Agent create refuses after the console saved the Configuration,
  the console names the fix it allows: deselect the plugin and create the Agent, then fix the setting
  on the Agent's Configuration tab and select the plugin again. With one Agent under `agents.entries`, its
  own `tools.deny` counts too, and the error names it. With several, the error
  names an Agent whose `tools.deny` denies all tools with `"*"`, because all of
  its turns would fail once a plugin is selected. To keep a tool-less Agent,
  move it to a Configuration without plugins. Denying only Diffs to some
  Agents is allowed. The `deny` list under `tools.byProvider.<provider>` for
  the primary model's provider counts the same way, at the top level and under
  an Agent entry. A `tools.byProvider` object that also has a
  `<provider>/<model>` key for that provider is not checked, because OpenClaw
  may rewrite the model ID it matches.
- Check the Configuration's plugin settings. With Diffs enabled, the Gateway
  does not start when `plugins.enabled` is `false`, `plugins.deny` lists
  `diffs`, or a non-empty `plugins.allow` leaves it out. Configuration save
  refuses an item in either list that is not text, such as `1`. OCE writes the
  `plugins.entries.diffs` entry from the selection. The Configuration can hold
  only an exact copy: `{"enabled": true}` with Diffs enabled, or
  `{"enabled": false}` with it disabled. With an HTTPS `gateway.publicOrigin` listed in
  `gateway.controlUi.allowedOrigins` and Diffs enabled, it must not hold one.
  Agent create, update, provisioning and deployment return `400` naming the
  setting.
- With one Agent under `agents.entries` and a `minimal`, `coding` or
  `messaging` tool profile, the Agent's own `tools.alsoAllow` replaces the
  top-level list that grants Diffs, so the request returns `400` unless that
  list names Diffs, for example `"diffs"`.

Set the Namespace and Agent IDs from your Installation:

```bash
export OCC_NAMESPACE='<namespace-id>'
export AGENT_ID='<agent-id>'
```

## Select Diffs

Read the Agent's current selections and create an update that keeps them.
This update requires the Agent’s current `configurationId` and replaces the whole
plugin map. A `configurationReadError` hides saved selections. Resolve it and
read the Agent again before updating.

```bash
occ agent get "$AGENT_ID" --output json > agent-before-plugins.json &&
node --input-type=module <<'JS' &&
import { readFileSync, writeFileSync } from "node:fs";
const agent = JSON.parse(readFileSync("agent-before-plugins.json", "utf8"));
if (Object.hasOwn(agent, "configurationReadError")) {
  throw new Error("Resolve configurationReadError and read the Agent again.");
}
const plugins = {
  ...agent.plugins,
  "occ-plugin:diffs": { enabled: true, toolDefaults: { approval: "provider_default" } },
};
writeFileSync("agent-plugin-update.json",
  JSON.stringify({ configurationId: agent.configurationId, plugins }, null, 2) + "\n");
JS
occ agent update "$AGENT_ID" --file agent-plugin-update.json --output json
```

The returned `plugins` map should contain `occ-plugin:diffs` with `enabled: true`.
The `provider_default` policy uses Diffs' existing execution behavior without an
added approval step. Agent authorization and sandbox restrictions still apply.
The running Agent has not changed yet.

If other people are updating the same Agent, coordinate before submitting:
a newer plugin map can be overwritten by the one you read.

## Deploy the change

If the Agent is running and either its active revision or its draft uses managed
credential delivery, stop it and wait until its desired runtime state is
`stopped` and `activeRevisionId` is empty. OCC rejects replacement from
or to managed delivery over an active revision with `409`.

Deploy the Agent and keep the returned version ID:

```bash
occ agent deploy "$AGENT_ID" --output json > agent-plugin-revision.json
DEPLOYMENT_ID="$(node -p "require('./agent-plugin-revision.json').id")"
export DEPLOYMENT_ID
```

## Check the result

Use the same protected CLI connection to read the durable deployment result:

```bash
occ agent deployment-status "$AGENT_ID" "$DEPLOYMENT_ID" --output json
```

Repeat the status lookup while the result is `queued` or `running`. A
`succeeded` deployment with no warning for Diffs means startup did not report
disabling it. It does not prove the plugin is still healthy or that an Agent
has used it. A `PLUGIN_INSTALL_FAILED` warning means that selection was disabled
for this startup even if the Agent deployed. Dedicated Codex can also report
`PLUGIN_AUTH_REQUIRED` when a hosted app needs authentication. Hosted plugins
need a Codex account. Namespace imports work with a model API key.

To verify that Diffs actually ran, use an Agent client that displays native
tool results. An operator can [attach with the OpenClaw TUI](../deploy/production-tui.md)
using the gateway's optional loopback password. Ask the deployed Agent to compare two
harmless lines:

```text
Call the Diffs tool with before: "old line", after: "new line",
path: "example.txt", and mode: "view".
```

In the client's tool activity, check the actual `diffs` call and a successful
result for the requested file and view mode. Runtime versions may return a
structured result rather than `Diff viewer ready.` A model reply alone does
not prove it called the tool.
In `view` mode, Diffs returns a viewer link. It opens in a browser only when the
Agent uses [native admin access](../deploy/native-admin.md) with
`gateway.publicOrigin` set to the Agent's native admin origin; otherwise the link
points at the Gateway's private loopback address. Use `mode: "file"` when you
need the rendered diff without a link.
The [Chat Completions check](../operate/model-verification.md) reads only
assistant text; it cannot verify that Diffs ran. Use the TUI's tool activity
for this verification.

For `failed`, use the returned error and the
[deployment status reference](../../reference/agents.md#deployment-status). Check
the plugin ID and supported [approval policies](../../reference/agent-plugins.md#approval-policy)
before deploying a corrected update.

## Verify Linear and approval behavior

For dedicated Codex with the hosted Linear app enabled, verify a direct issue
read and a separate search/list call through the Agent's actual plugin tools.
Use an authorized issue and do not modify it. Record the discovered tool name,
arguments, native result and any error code for each call. A successful direct
lookup or `linear_list_issues` call does not establish that an advertised
`linear_search` tool works.

Distinguish missing authentication, missing tool discovery, invalid arguments
and backend dispatch errors. For example, `Tool search not found` with
`INVALID_ARGUMENT` and JSON-RPC `-32602` is a failed search dispatch; do not
summarize it as no Linear access when another authenticated Linear call succeeds.
Do not substitute another API and label the advertised tool successful.

To check write approval, use a uniquely named disposable issue with
`toolDefaults.approval: write_actions` and `reviewer: human`. Confirm the native
UI presents the request, select **Deny**, and verify the native result records
that denial. Do not retry the mutation through another tool. In contrast,
`toolDefaults.enabled: false` disables the plugin's tools; it blocks the write
without offering an approval prompt. These are distinct policies, as defined
in [Agent plugin approval](../../reference/agent-plugins.md#approval-policy).

## Disable or remove a plugin

Read the Agent again before editing its map. Set Diffs to `enabled: false` to
keep the selection but block it, or remove its key to clear the selection.
To clear every selection, set `plugins` to `{}`. Save and deploy as above.
These changes do not interrupt an active turn or immediately revoke a tool;
they apply on the next successful deployment.
