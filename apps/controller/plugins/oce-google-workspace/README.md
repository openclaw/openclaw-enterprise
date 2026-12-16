# Connect Google Workspace over MCP

Use one Google account for Gmail, Google Drive and Google Calendar, or connect them separately. Each service has its own [Google MCP server](https://developers.google.com/workspace/guides/configure-mcp-servers). Select the tools for each server independently.

## Before you start

- Use Kubernetes Compute and a dedicated OpenClaw or Codex Agent with the OCC plugin catalog. Use OCC TokenService for a shared connection. Native OpenShell TokenService requires a separate connection for each server.
- Allow the Agent's MCP client to reach the selected hosts on port `443` in the Installation network ceiling. OpenClaw uses `/usr/local/bin/node`. Codex uses the Codex executable in the worker image. The hosts are `gmailmcp.googleapis.com`, `drivemcp.googleapis.com` and `calendarmcp.googleapis.com`.
- An Installation administrator can create the Connection Template and register the OAuth client. Have access to the client’s Google Cloud project.

## Read Gmail

1. Open **Plugins → Configure plugins** on the Agent and add **Google Workspace**. Under **MCP servers**, check **Gmail** and select **Create connection template**.
2. The example starts with all three servers and their six scopes checked. For Gmail only, clear Drive and Calendar. Under Gmail, keep only `https://www.googleapis.com/auth/gmail.messages.readonly` checked.
3. Use the same Google Cloud project for the next three steps. Choose **Enable required Google APIs** to enable the Gmail API and Gmail MCP API. This does not grant access to your mail.
4. Under **Configure OAuth scopes**, copy **Selected scopes**. In [Data Access](https://console.cloud.google.com/auth/scopes), choose **Add or remove scopes**. Paste the list into **Manually add scopes**, then choose **Add to table**, **Update** and **Save**. For this example, the list contains only `https://www.googleapis.com/auth/gmail.messages.readonly`.
5. Choose **Configure OAuth client**. In [Clients](https://console.cloud.google.com/auth/clients), open or create a **Web application** client. Select **Use this client for an AI-powered agent** and save. [Create a separate client](https://developers.google.com/workspace/guides/configure-mcp-servers) if you cannot change this setting or the client also serves non-agent applications.
6. Return to OCE and choose **Create template**. Copy the saved template’s **Callback URL** into the web client's **Authorized redirect URIs** in Google Cloud and save.
7. If the account dialog shows no eligible client, choose **Open connection templates**. On the new row, select **Register client**. Verify `https://accounts.google.com` and `https://oauth2.googleapis.com/token`, select `client_secret_post`, and enter the client ID and secret. Return to the account dialog and refresh its client list.
8. Review the requested scopes and sign in. Google asks you to grant access. Choose **Load tools**. Select `search_threads`, `get_thread` and `get_message`. Save and deploy the Agent. Ask it to search Gmail for `in:inbox` and summarize the newest conversation.

The inbox filter is a search instruction. The grant can read messages outside the inbox.

## Connect more services

To share one sign-in, check a service under **MCP servers** and select **Create connection template**. You can also go to **Credentials → Connection templates → Create connection template → Import JSON**, choose the [Google Workspace example](ai.openclaw.oce/connection-templates/google-workspace.json) and select **Use JSON**.

1. Keep the servers and scopes you want. For example, to read Gmail and edit Calendar events, clear Drive. Keep only `gmail.messages.readonly` under Gmail and `calendar.events` under Calendar.
2. Follow the [Google Cloud setup steps](#read-gmail) for your selection. The API link includes both APIs for each selected server. **Selected scopes** lists each scope once, one per line. Create the template, select a client and sign in once.
3. Under **MCP servers**, make sure **Gmail** and **Google Calendar** are checked. Choose **Configure** to switch between checked services. **Editing** marks the service shown below. For each service, select the same account, choose **Load tools** and select the tools the Agent needs.

Checking a service opens setup. Unchecking it removes only that service’s account and tools from the Agent draft. This does not revoke your Google grant.

To expand a single-server template, choose **Add MCP servers** on its row in **Connection templates**. For a template with several servers, choose **Edit**. Save the new version and sign in again to grant new permissions. Existing connections keep their original grants.

Each selected server can receive the token with all granted scopes. For separate grants, create one template per service. You can reuse a compatible client.

### Choose what the Agent can do

The Template limits which scopes you can request. To allow another scope, open **Additional scopes** under the server URL. Enter a scope that the server advertises. OCE checks the scopes when you save.

**Permissions for this connection** starts with every allowed scope checked. OCE requests the checked scopes and offline access for refresh. Review the list before you sign in. Google must grant the requested set.

- For read-only access, keep the read-only scope and clear the read/write scope. Clearing only the read-only scope still allows writes.
- To omit a service, clear all its scopes. When you connect from an Agent, keep at least one scope for the service you opened.

The Console shows the full scope names. Each name below starts with `https://www.googleapis.com/auth/`.

| Service | Read only | Read/write | What read/write adds |
| --- | --- | --- | --- |
| Gmail | `gmail.messages.readonly` | `gmail.modify` | Change messages and send mail |
| Drive | `drive.readonly` | `drive` | Manage files, including deletion |
| Calendar | `calendar.events.readonly` | `calendar.events` | Create, change and delete events |

**Load tools** can show write tools for a read-only account. Select only the tools the Agent needs. For example, select `list_events` and `get_event` for meeting lookups. OpenClaw can require approval for calls through the Gateway. Scripts can call enabled tools directly. Codex supports tool selection only. Leave a tool unchecked to block its use.

Google enforces the account's permissions. The Sandbox checks the server and tool name. It cannot enforce filters such as a folder or calendar ID.
