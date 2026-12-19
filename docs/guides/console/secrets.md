# Manage credentials in the Console

Open **Credentials** and select a Namespace. The inventory lists the Credential
Sources you can read. You can see metadata such as the name, ID and status.
You cannot read back a stored value.

## Create a credential

You need Source `create` in a ready Namespace.

1. Select **Create Credential Source**.
2. Choose the matching model preset, **Static credential** for a general value,
   or an available [Connection Template](../../reference/connection-templates.md).
3. For a static Source, enter a name and value and select **Create Source**.
   For [Google workload identity](google-workload-identity.md), an Installation
   administrator enters the target service account email instead of a key.
   For [JWT Bearer](../../reference/credential-sources/jwt-bearer.md#enroll-a-namespace-source),
   an Installation administrator selects a registered signing Client.
   For browser OAuth, follow the [consent steps](../../reference/connection-templates.md#connect-an-account).

If the result is uncertain, select **Refresh** before trying again. If you
cannot see the Source, ask an operator to check whether the owner stored the
value. You might have permission to create the Source without permission to
read it.

Creating a Source does not give an Agent access. Select the Source where the
Agent needs the credential. This requires `operate` on that Source.

For direct API access, open **Direct API credentials** on the Agent. Select
the Source and name its placeholder, for example `REPORTS_TOKEN`. Check
[approved requests](../../reference/credential-sources.md#bind-a-source-to-an-agent)
before you deploy. A service account needs no Model Provider for direct or
[Plugin access](../topics/openclaw-plugins.md#select-a-plugin-and-account).

For [saved Model Providers](../../reference/drivers/kubernetes-compute/model-provider.md#saved-model-providers),
select a Source under **Model credential** in Create Agent. To enter a key or
sign in, select **Add new credential…**. Choose a Template if prompted. Another Agent in the same Namespace can
reuse the Source with permission.

## Replace or remove a credential

- **Replace value** updates a static Source and keeps its ID. You need Source
  `update`. Redeploy Agents that receive a copy at startup.
- **Delete Source** requires Source `delete`. If a binding blocks deletion,
  remove the reference first. See [Delete a Source](../../reference/credential-sources/managed-static.md#delete-a-source).
- **Disconnect** requests removal of an OAuth credential. The account owner
  needs Source `read` and `operate`. Other callers need Source `delete`.

## Start from an example or JSON

Installation administrators can open the same editor in two places.

- For a plugin example, [open the plugin in the Agent editor](../topics/openclaw-plugins.md#select-a-plugin-and-account).
  If the plugin lists several **MCP servers**, check a server. Choose
  **Create connection template**. Google Workspace fills in its example.
  Microsoft Graph offers account types under **Start from**.
  You can also select an example under **Connect account → Create from plugin**.
- For a blank template, open **Credentials → Connection templates → Create connection template**.
  To load settings, choose **Import JSON**, paste one object or choose a file,
  then select **Use JSON**. Follow the [`POST /connection-templates` request format](../../reference/api.md#post-connectiontemplates)
  and omit `namespaceId`. Keep client secrets and tokens out of the JSON.
  See [Microsoft Graph for work or school accounts](../../../apps/controller/plugins/oce-microsoft-graph/ai.openclaw.oce/connection-templates/organizations.json).

Choose **Template availability** in the editor. Verify the provider URLs,
requested scopes, destinations and HTTP methods, then choose **Create template**.
Plugin updates leave saved Templates unchanged.

## Share one sign-in across MCP servers

Sharing a sign-in requires OCC TokenService. Group only servers that accept
the same OAuth token and that you trust with **all granted scopes**. A server
can reuse the token at another service. Use separate Templates and sign-ins
to isolate access.

1. In **Credentials → Connection templates**, choose **Create connection template**
   and **Import JSON**. Replace the issuer, server URLs and scopes in this example
   with values from your servers.

   ```json
   {
     "displayName": "Team operations",
     "mode": "oauth",
     "oauthMetadata": {
       "grantType": "authorization_code",
       "setup": "mcp_discovery",
       "issuer": "https://identity.example.com",
       "mcpServers": [
         { "serverUrl": "https://reports.example.com/mcp", "scopes": ["read", "reports.write"] },
         { "serverUrl": "https://tickets.example.com/mcp", "scopes": ["read", "tickets.write"] }
       ]
     }
   }
   ```

2. Choose **Use JSON**. Under **MCP servers and scopes**, clear both write
   scopes for read-only access. Check the issuer under **OAuth settings**.
   Choose **Create template**. OCC checks each server's metadata.
3. [Register one OAuth client](../../reference/connection-templates.md#register-a-client)
   and create a Credential Source. At sign-in, `read` appears once and lists
   both servers. If you also allow and request `reports.write`, the tickets
   server can receive a token that can change reports.
4. Select the account and tools separately for each MCP server on the Agent.
   Active MCP servers that use credentials must have distinct host and port pairs.
   Adding a server to the Template requires a new sign-in to grant it access.

## Register a Google OAuth client

Start with a saved [Google Workspace Template](#share-one-sign-in-across-google-mcp-servers).

1. In [Clients](https://console.cloud.google.com/auth/clients), open or create a **Web application**
   client in the project where you enabled the APIs. Select **Use this client for an AI-powered agent**.
   If the client also serves non-agent applications, create a separate client.
2. In **Credentials → Connection templates**, choose **Edit** on the saved
   Template and copy the **Callback URL**. If you see **Public origin
   required**, ask the Installation operator to
   [configure the public origin](../../reference/connection-templates.md#register-the-callback).
   Register the exact URL as an authorized redirect URI in Google Cloud.
3. On the Template row, choose **Register client**. Check the issuer and
   **Template token URL**. Add another token URL only if you trust it to
   receive this client's credentials. You cannot edit this list after
   registration.
4. Select `client_secret_post`. Enter the client ID and secret from Google, then choose **Register client**.
   Compatible Templates can reuse the client.

See [Connection templates](../../reference/connection-templates.md) for setup
and account sign-in.

## Share one sign-in across Google MCP servers

Use OCC TokenService to connect Gmail, Drive and Calendar MCP servers
with one Credential Source. Each connected server can receive the same token
with all granted scopes. Use separate connections to keep permissions apart.
Native OpenShell TokenService requires a separate connection per server.

1. As an Installation administrator, add **Google Workspace** in **Configure plugins**
   and check **Gmail** under **MCP servers**. Select **Create connection template**.
   To start from **Credentials** instead, open **Connection templates → Create connection template → Import JSON**.
   Choose the [Google MCP example](../../../apps/controller/plugins/oce-google-workspace/ai.openclaw.oce/connection-templates/google-workspace.json)
   and select **Use JSON**. Both paths use the same issuer, server URLs and
   offline access setting for renewal. You can add sign-in parameters such as `hd` in the JSON.
2. Choose **Template availability**. Under **MCP servers and scopes**, all
   three servers and their read and write scopes start checked. To read Gmail
   and Calendar events, clear Drive. Keep only
   `https://www.googleapis.com/auth/gmail.messages.readonly` for Gmail and
   `https://www.googleapis.com/auth/calendar.events.readonly` for Calendar.
   To allow event changes, choose `https://www.googleapis.com/auth/calendar.events`
   for Calendar instead. **Additional scopes** accepts scopes the server advertises.
3. Select **Enable required Google APIs**. In the OAuth client’s project, enable the listed APIs and MCP services.
   Under **Configure OAuth scopes**, copy **Selected scopes** into
   [Data Access](https://console.cloud.google.com/auth/scopes) as shown in the
   [Google Workspace setup](../../../apps/controller/plugins/oce-google-workspace/README.md#read-gmail).
   Select **Create template** in OCE. [Register the callback and Client](#register-a-google-oauth-client)
   or reuse a compatible Client.
4. In **Credentials → Create Credential Source**, select the saved Template and
   Client. **Permissions for this connection** starts with every allowed scope
   checked. Review the list and clear any permissions you do not need. A scope
   shared by several servers appears once and includes every URL shown beside it.
   To omit a server, clear every scope that includes it. Sign in once.
5. Under **Configure plugins → MCP servers**, make sure **Gmail** and
   **Google Calendar** are checked. Use **Configure** to switch services.
   For each service, choose the same Source, select **Load tools** and choose its tools.
   [Imported servers](../../reference/namespace-plugin-releases.md#hosted-mcp-servers)
   with matching endpoints can use this Source too.

To add Drive later, open **Credentials → Connection templates**. Choose **Edit**
on a shared Template or **Add MCP servers** on a compatible single-server Template. Select Drive and its scopes. If the
original server had no scope limit, choose the scopes to allow for it too.
Enable the new APIs, save the new version, sign in again and select the new Source.
The original Source cannot access Drive.
