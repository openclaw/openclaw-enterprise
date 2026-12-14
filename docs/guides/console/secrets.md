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
   For OAuth, follow the sign-in or [consent steps](../../reference/connection-templates.md#connect-an-account).

If the result is uncertain, select **Refresh** before trying again. If you
cannot see the Source, ask an operator to check whether the owner stored the
value. You might have permission to create the Source without permission to
read it.

Creating a Source does not give an Agent access. Select the Source where the
Agent needs the credential. This requires `operate` on that Source.

For [saved Model Providers](../../reference/drivers/kubernetes-compute/model-provider.md#saved-model-providers),
choose **Add new credential…** under **Model credential** in Create Agent.
The Console selects the provider’s static Template. A second Agent in the same
Namespace can reuse the Source with permission.

## Replace or remove a credential

- **Replace value** updates a static Source and keeps its ID. You need Source
  `update`. Redeploy Agents that receive a copy at startup.
- **Delete Source** requires Source `delete`. If a binding blocks deletion,
  remove the reference first. See [Delete a Source](../../reference/credential-sources/managed-static.md#delete-a-source).
- **Disconnect** requests removal of an OAuth credential. The account owner
  needs Source `read` and `operate`. Other callers need Source `delete`.

## Start from an example or JSON

Installation administrators can open the same editor in two places.

- For a plugin example, [open the plugin in the Agent editor](../topics/openclaw-plugins.md#select-a-plugin-and-account)
  and choose **Create connection template**. Google Workspace fills in its
  example. Microsoft Graph offers account types under **Start from**.
  You can also select an example under **Connect account → Create from plugin**.
- For a blank template, open **Credentials → Connection templates → Create connection template**.
  To load settings, choose **Import JSON**, paste one object or choose a file,
  then select **Use JSON**. Follow the [`POST /connection-templates` request format](../../reference/api.md#post-connectiontemplates)
  and omit `namespaceId`. Keep client secrets and tokens out of the JSON.
  See [Microsoft Graph for work or school accounts](../../../apps/controller/plugins/oce-microsoft-graph/ai.openclaw.oce/connection-templates/organizations.json).

Choose **Template availability** in the editor. Verify the provider URLs,
requested scopes, destinations and HTTP methods, then choose **Create template**.
Plugin updates leave saved Templates unchanged.

## Register a Google OAuth client

Use these steps for the bundled Google Workspace plugin, which runs `gog`.
For imported MCP servers, [set up a shared sign-in](#share-one-sign-in-across-google-mcp-servers).

1. Use an existing Google Template or [start from the Google OAuth example](#start-from-an-example-or-json).
   The example requests offline access to refresh the grant. It includes
   destinations for multiple services. Under **API destinations**, keep only
   the routes the Agent needs. For example, you can
   [limit Gmail access to listing messages](../topics/openclaw-plugins.md#select-a-plugin-and-account).
   Leave **Use shared callback URL** off unless Google returns the exact
   issuer in `iss` on every authorization response, including errors.
   Save the Template. For an existing Template marked **Setup required**,
   choose **Edit**, review all settings and save.
2. In **Credentials → Connection templates**, choose **Edit** on the saved
   Template and copy the **Callback URL**. If you see **Public origin
   required**, ask the Installation operator to
   [configure the public origin](../../reference/connection-templates.md#register-the-callback).
   Register the exact URL as an authorized redirect URI in Google Cloud.
3. On the Template row, choose **Register client**. Check the issuer and
   **Template token URL**. Add another token URL only if you trust it to
   receive this client's credentials. You cannot edit this list after
   registration.
4. Enter the client ID and secret from Google, then choose **Register client**.
   Compatible Templates can reuse the client.

See [Connection templates](../../reference/connection-templates.md) for setup
and account sign-in.

## Share one sign-in across Google MCP servers

Use OCC TokenService to connect imported Gmail, Drive and Calendar MCP servers
with one Credential Source. Each connected server can receive the same token
with all granted scopes. Use separate connections to keep permissions apart.
Native OpenShell TokenService requires a separate connection per server.
The bundled Google Workspace plugin uses its own [Google OAuth example](#register-a-google-oauth-client).

1. As an Installation administrator, open **Credentials → Connection templates →
   Create connection template → Import JSON**. Paste the
   [Google MCP example](../../../apps/controller/plugins/oce-google-workspace/ai.openclaw.oce/connection-templates/google-workspace.json)
   into **Template JSON** and select **Use JSON**. Keep the approved issuer and
   server URLs. The example requests offline access for renewal. You can add
   other sign-in parameters, such as `hd`, in the JSON.
2. Choose **Template availability**. Under **MCP servers and scopes**, all
   three servers and their read and write scopes start checked. To read Gmail
   and Calendar events, clear Drive. Keep only
   `https://www.googleapis.com/auth/gmail.messages.readonly` for Gmail and
   `https://www.googleapis.com/auth/calendar.events.readonly` for Calendar.
   To allow event changes, choose `https://www.googleapis.com/auth/calendar.events`
   for Calendar instead. **Additional scopes** accepts scopes the server advertises.
3. Select **Create template**. In Google Cloud, enable the selected APIs and MCP
   services in the project that owns your OAuth client. [Register the callback](../../reference/connection-templates.md#register-the-callback)
   and [register a compatible Client](../../reference/connection-templates.md#register-a-client)
   or reuse one that already permits the token URL.
4. In **Credentials → Create Credential Source**, select the saved Template and
   Client. **Permissions for this connection** starts with every allowed scope
   checked. Review the list and clear any permissions you do not need. A scope
   shared by several servers appears once and includes every URL shown beside it.
   To omit a server, clear every scope that includes it. Sign in once.
5. In the [imported plugin settings](../../reference/namespace-plugin-releases.md#hosted-mcp-servers),
   select the same Source for each server the Agent needs. Choose tools separately
   for each server.

To add Drive later, choose **Edit** on a shared Template or **Add MCP servers**
on a compatible single-server Template. Select Drive and its scopes. If the
original server had no scope limit, choose the scopes to allow for it too.
Save the new version, reconnect and select the new Source where needed.
The original Source cannot access Drive.
