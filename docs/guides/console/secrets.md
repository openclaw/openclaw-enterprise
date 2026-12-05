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

## Replace or remove a credential

- **Replace value** updates a static Source and keeps its ID. You need Source
  `update`. Redeploy Agents that receive a copy at startup.
- **Delete Source** requires Source `delete`. If a binding blocks deletion,
  remove the reference first. See [Delete a Source](../../reference/credential-sources/managed-static.md#delete-a-source).
- **Disconnect** requests removal of an OAuth credential. The account owner
  needs Source `read` and `operate`. Other callers need Source `delete`.

## Register a Google OAuth client

As an Installation administrator, open **Credentials → Connection templates**.
On the **Google OAuth** row, choose **Register client**. You can register an
existing Google client even when the template shows **Setup required**.

Check the issuer and **Template token URL**. Enter the client ID and secret
from Google, then choose **Register client**. Add another token URL only if
you trust it to receive this client’s credentials. You cannot edit the URL
list after registration. Compatible templates can reuse the client.

Before anyone signs in, configure the callback. You can also do this first
if you need the URL to create your Google client.

1. Choose **Edit** on the Google OAuth row.
2. Review the issuer and OAuth URLs. Leave **Use shared callback URL** off
   unless the provider returns the exact issuer in `iss` on every authorization
   response, including errors. Expand **API destinations** and include only
   hosts you trust to receive existing accounts’ access tokens. Save the settings.
3. Reopen **Edit** and copy the **Callback URL**.
   If you see **Public origin required**, have the Installation operator
   [configure the public origin](../../reference/connection-templates.md#register-the-callback) first.
   Register the exact URL as an authorized redirect URI for your application
   in Google Cloud.

See [Connection templates](../../reference/connection-templates.md) for setup
and account sign-in.
