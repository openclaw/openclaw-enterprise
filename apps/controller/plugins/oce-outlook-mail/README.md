# Connect Outlook Mail

Use a dedicated OpenClaw Agent on Kubernetes with OpenShell. The Installation
network ceiling must allow all Sandbox processes (`/**`) to reach `graph.microsoft.com:443`.
Your Microsoft Entra app must support the account type and have delegated
Microsoft Graph `Mail.Read` permission.

## Create the Connection Template

As an Installation administrator, open **Credentials → Connection templates**
and choose **Create connection template**.
Name the Template and set **Template availability** to the Agent's Namespace.
Select **OAuth** and choose **Enter OAuth details manually**.

For a personal account, use the following URLs. For work or school accounts,
replace `consumers` with `organizations` in all three URLs. Use `common` in all
three if the app accepts both account types.

| Field             | Personal Microsoft account                                          |
| ----------------- | ------------------------------------------------------------------- |
| Issuer URL        | `https://login.microsoftonline.com/consumers/v2.0`                  |
| Authorization URL | `https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize` |
| Token URL         | `https://login.microsoftonline.com/consumers/oauth2/v2.0/token`     |

1. Under **Scope selection**, choose **Use fixed scopes**. Paste this line
   into **Requested scopes**. OCE requests both scopes for each new connection.

   ```text
   https://graph.microsoft.com/Mail.Read offline_access
   ```

   `Mail.Read` allows inbox reads. Microsoft requires
   [`offline_access`](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc#the-offline_access-scope)
   to issue a refresh token.

2. Under **API destinations**, select only `GET`. Enter host `graph.microsoft.com`,
   port `443` and path `/v1.0/me/mailFolders/inbox/messages/**`. This allows
   every Sandbox process to list and read inbox messages, including attachments.
3. Leave **Use shared callback URL** off and choose **Create template**.

If you select **Choose when connecting**, enter both scopes in **Additional scopes**
each time you connect an account. Leaving the field blank uses provider defaults.

## Register the client and connect

If you use OpenShell TokenService, check the
[confidential client prerequisites](../../../../docs/reference/credential-sources/openshell.md#supply-the-gateway-credentials)
before registration.

1. Copy the saved Template's **Callback URL** into your Entra app as a **Web**
   redirect URI. Use the exact URL, including the path.
2. In the Template's **Actions** column, choose **Register client**. Keep the
   issuer and token URL. Choose the Agent's Namespace for **Availability**.
   Enter a name and the Entra application (client) ID. Select `client_secret_post`,
   enter the client secret **value** and choose **Register client**.
3. [Add Outlook Mail to the Agent](../../../../docs/guides/topics/openclaw-plugins.md#select-a-plugin-and-account).
   Choose **Connect account**, select the Template and Client, and sign in.
   Save and deploy the Agent. Ask it to list the five newest inbox messages
   and summarize the newest one.
