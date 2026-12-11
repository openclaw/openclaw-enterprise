---
tags: [human_verified]
last_verified: "2026-11-06"
---

# Get started with managed OpenClaw plugins

Add a reviewed Plugin to a dedicated OpenClaw Agent, select its account and tools, then deploy a new Agent revision.

For your own skills or hosted servers, [import a Namespace release](plugins-configure.md#import-a-plugin-for-a-dedicated-openclaw-agent).

<a id="use-a-pre-cutover-release"></a>
<a id="evaluate-plugin-credentials-in-the-cutover-candidate"></a>

## Before you start

- Use dedicated OpenClaw with Kubernetes Compute and the `occ-plugin` Plugin Driver. See [Driver selection](../../reference/drivers/plugin-bundled.md#selection-and-catalogs).
- Have Agent `read`, `update`, and `deploy` permission. To select an account, you also need `credential_source:operate` on its Source. Source `read` controls which accounts appear in the picker.
- To connect a new OAuth account, have Namespace `credential_source:create`. To create an Agent, have Namespace `agent:create`.
- Configure the selected Credential Proxy and Sandbox for native HTTP or MCP delivery. The OCE API must also reach the MCP server for tool discovery.
- Prepare a configured OAuth Connection Template and compatible Client, or a ready static Source associated with a Static Template. See [credential sources](../../reference/credential-sources.md) and [register a static Source](../../reference/credential-sources/managed-static.md#register-a-source).
- For Google Workspace, the Installation's [Sandbox network ceiling](../../reference/sandbox-policies.md) must allow `/usr/local/lib/oce/plugins/google/bin/gog` to reach `*.googleapis.com:443`. Otherwise deployment returns HTTP 409. For a complete local procedure, see [Connect Gmail to a dedicated OpenClaw Agent](../integrations/gmail.md).

<a id="2-add-a-hosted-mcp-plugin-slack"></a>
<a id="installation-prerequisites"></a>

## Set up a static Slack credential source

For static Slack MCP access, ask an Installation administrator to create a
**Static Template** available in the Agent's Namespace. Allow
only `POST mcp.slack.com:443/mcp`. Obtain a valid Slack MCP OAuth user token
for an eligible registered Slack app with the
[scopes required by the selected tools](https://docs.slack.dev/ai/slack-mcp-server/#oauth-scopes-needed-on-user-token-for-different-tools).
With Namespace `credential_source:create`, open **Credentials** → **Create Source**.
Enter a Source name, select the approved Slack Static Template under
**Credential purpose**, enter the token as **Credential value**, and select
**Create Source**. For API or CLI enrollment, see [register a static Source](../../reference/credential-sources/managed-static.md#register-a-source).

Give the selecting operator exact Source `read` and `operate`. The deployer
and Agent service principal need exact Source `operate`; Native IAM can grant
the Agent access transactionally when saving an eligible selection.

## Connect an Outlook inbox

This example limits **Microsoft Graph** to inbox reads. For other resources,
[choose the Graph paths and delegated scopes](../../../apps/controller/plugins/oce-microsoft-graph/README.md#choose-the-access-for-this-account)
for the Agent's task.

Use dedicated OpenClaw on OpenShell. Allow `graph.microsoft.com` on port
`443` for `/**` in the Installation network ceiling. Any process in the
Sandbox can use the [approved mail routes](../../reference/drivers/openclaw-plugin.md#microsoft-graph-requests).

1. As an Installation administrator, [open Microsoft Graph in the Agent editor](#select-a-plugin-and-account).
   In the plugin details, choose **Create connection template**.
   Under **Start from**, choose the Microsoft Graph example that matches your
   [Entra registration](../../../apps/controller/plugins/oce-microsoft-graph/README.md#choose-the-account-type-in-microsoft-entra).
   For a single tenant, choose **Microsoft Graph — Work or school** and
   replace `organizations` in the issuer, authorization and token URLs with
   the Directory (tenant) ID.
2. Check that **Use fixed scopes** requests
   `https://graph.microsoft.com/Mail.Read offline_access` at each sign-in.
3. Under **API destinations**, allow only `GET` to `graph.microsoft.com` on port
   `443` at `/v1.0/me/mailFolders/inbox/messages/**`. The suffix allows reads
   by ID and access to descendants, including attachments. For the collection
   alone, omit `/**`. Leave **Use shared callback URL** off and save the Template.
4. In **Credentials → Connection templates**, copy the saved
   [Callback URL](../../reference/connection-templates.md#register-the-callback)
   into the Entra app as a **Web** redirect URI. Check that the app supports
   the account type and has delegated Microsoft Graph `Mail.Read` permission.
   In the Template's **Actions** column, choose [Register client](../../reference/connection-templates.md#register-a-client).
   Keep the issuer and token URL, select `client_secret_post` and enter the client ID and secret.
5. Return to Microsoft Graph in the Agent editor and [connect the account](#select-a-plugin-and-account).
   After deployment, ask for the subjects of the five most recent inbox messages.
   To check reads by ID, ask the Agent to summarize one of them.

<a id="1-add-a-cli-plugin-google-workspace"></a>
<a id="account-and-request-guard-prerequisites"></a>
<a id="configure-the-plugin-in-the-console"></a>
<a id="configure-via-cli"></a>

## Select a Plugin and account

1. Open the Agent in Console and choose **Open draft** → **Plugins** → **Configure plugins**. The same picker is available when creating an Agent.
2. Add **Microsoft Graph** for mail, calendar and other Graph operations, **Google Workspace** for the worker's pinned `gog` CLI, or **Slack** for a hosted MCP server.
3. Select a compatible Source in the Plugin's credential slot. For OAuth, choose **Connect account**, select the Connection Template and OAuth client, and complete sign-in. For a static bearer, select an existing Source.
4. For an unchanged, saved Plugin, **Connect and attach** can grant the Agent access immediately. For a new or edited Plugin, save the selection or create the Agent to grant access. The selected Source is included in deployment admission. You do not need a separate Agent credential attachment.

An Installation administrator can also choose **Create connection template**
in the plugin details or choose an option under **Create from plugin** in
the **Connect account** picker. Both paths work even if a compatible Template exists.
For an MCP server, choose **Discover from MCP**, check the server URL and
select **Discover OAuth settings**. Review and save the Template, then
[register a compatible Client](../../reference/connection-templates.md#register-a-client)
if needed.

On a saved Agent, **Try again**, changing the account, or saving the selection stops an earlier attachment if Console hasn't sent the update yet. The account itself may already be in the list. If Console couldn't confirm an update it sent, check the Agent's saved selection before trying again.

For Gmail list access only, start from the [Google OAuth example](../console/secrets.md#register-a-google-oauth-client).
Select **Use fixed scopes** and enter
`https://www.googleapis.com/auth/gmail.readonly`. Restrict the destination to
`gmail.googleapis.com`, port `443`, method `GET` and exact path
`/gmail/v1/users/me/messages`. To also read messages by ID, use
`/gmail/v1/users/me/messages/**`. This permits all GET descendants, including
attachments. Set the method to `GET` explicitly. Omitting methods can also
admit writes such as sending a message. For a confidential Client with OpenShell
TokenService, configure [operator access](../../reference/credential-sources/openshell.md#supply-the-gateway-credentials)
before registration and enable Secret reveal for code exchange.
Review [what the proxy enforces](../../reference/drivers/openclaw-plugin.md#google-workspace-requests)
before granting access.

Google Workspace executes `gog` on the dedicated worker. Slack connects to its reviewed MCP endpoint. Neither Plugin needs its account's real token in Gateway configuration.

## Select MCP tools

With OpenShell TokenService, [configure operator access](../../reference/credential-sources/openshell.md#supply-the-gateway-credentials)
so OCC can read the Provider token to list tools. This applies even to public
Clients. Listing tools needs no Workspace Secret reveal.

1. In the Slack Plugin, select **Load tools**. OCE authenticates to the reviewed MCP server using the selected Source.
2. Select the upstream tools the Agent may use. The picker omits names that the reviewed Plugin cannot deploy. Tools are not selected automatically.
3. Save the Plugin selection. An empty selection leaves the hosted MCP server disabled.

The worker advertises the selected names. With a compatible Credential Proxy and Sandbox, the deployed MCP policy also rejects unselected direct requests from scripts. See [managed MCP support](../../reference/agent-plugins.md#current-support) for implementation limits.

<a id="update-a-plugin-after-a-package-refresh"></a>

## Update a Plugin after a package refresh

Saved Agent selections keep their versioned IDs. When a package changes,
replace superseded selections with the current versions, such as
`occ-plugin:google@1.1.2` and `occ-plugin:microsoft-graph@1.0.1`.

1. Open the Agent in Console and choose **Open draft** → **Plugins** → **Configure plugins**.
2. Under **Configured plugins**, open the superseded entry, such as `occ-plugin:google@1.1.1` or `occ-plugin:microsoft-graph@1.0.0`, and choose **More actions** → **Remove**. Save rejects superseded selections even when disabled.
3. Add the current Google Workspace or Microsoft Graph package.
4. Select the eligible Source in the account slot again. The saved release digest does not carry over to the new package version.
5. Save the selection and deploy the draft. The Source, its grants and the Connection Template stay valid.

## Deploy and verify

If an active revision exists and either it or the saved draft uses managed credential delivery, Stop the Agent and wait until it has no active revision. Deploy the draft to apply the account and tool selection. Edits to the draft do not change the running Agent. Follow
[verify an Agent with the OpenClaw TUI](../deploy/production-tui.md) to start a real model turn.

<a id="attach-to-the-agent"></a>
<a id="verify-google-workspace-cli"></a>

For Google Workspace, ask the Agent to run `gog --version`, then request only the size estimate from Gmail:

```sh
gog --json --no-input api call gmail v1 gmail.users.messages.list --params '{"userId":"me","maxResults":1,"fields":"resultSizeEstimate"}'
```

Check the tool result for a successful list response. An empty mailbox is valid. The version check alone only verifies installation. If you granted the subtree, verify a separate read with `gmail.users.messages.get` on a test message. Request only the fields you need. See the [Gmail checks for both TokenService Drivers](../../testing/plugins.md#verify-google-workspace-delivery).

<a id="verify-slack-mcp"></a>

For Slack, ask the Agent to search a harmless term using a selected search tool.
Check the actual MCP tool result. To verify enforcement, attempt an unselected
tool through a direct script and inspect the Sandbox or Credential Proxy denial.
Live [Slack OAuth qualification](https://github.com/openclaw/openclaw-enterprise/pull/4673)
covered a successful selected search and an OpenShell denial for an unselected
tool. The check had no upstream request counter. Static Slack MCP remains
unverified.

## Related documentation

- [Configure Agent plugins](plugins-configure.md)
- [Agent plugin reference](../../reference/agent-plugins.md)
- [Credential Proxy](../credential-proxy.md)
- [Add Codex plugins](../integrations/codex-plugins.md)
