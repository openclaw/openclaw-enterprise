# Connect Microsoft Graph

Use a dedicated OpenClaw Agent on Kubernetes with OpenShell. The Installation
network ceiling must allow all Sandbox processes (`/**`) to reach `graph.microsoft.com:443`.
Register a Microsoft Entra app that supports the account type and the delegated
permissions for the Graph operations you need.

## Choose the access for this account

The plugin supports HTTPS GET requests to any path on `graph.microsoft.com`.
Every Sandbox process can use the approved routes. Set **API destinations**
on the Connection Template to restrict paths. Set **Requested scopes** to
choose the permissions OCE asks for at sign-in. Microsoft checks the
permissions it grants and the signed-in user's access on each request.

| Task | GET path | Delegated scope |
| --- | --- | --- |
| List and read Outlook inbox messages | `/v1.0/me/mailFolders/inbox/messages/**` | `https://graph.microsoft.com/Mail.Read` |
| [List basic calendar events](https://learn.microsoft.com/en-us/graph/api/user-list-events?view=graph-rest-1.0) | `/v1.0/me/events` | `https://graph.microsoft.com/Calendars.ReadBasic` |

Use one destination per path. An exact path allows all query parameters.
The `/**` suffix adds descendants, including attachments for the inbox example.
For broader access, `/v1.0/**` covers the stable API. Use `/**` only if you
also want to allow [preview APIs](https://learn.microsoft.com/en-us/graph/use-the-api).

Prefer narrow paths and read permissions. GET limits the HTTP method.
With broader permissions, even a GET can have side effects. For example,
[redeeming a sharing link](https://learn.microsoft.com/en-us/graph/api/shares-get?view=graph-rest-1.0#prefer-header-values)
can grant lasting access to a file.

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

For example, to connect an Outlook inbox, give the app delegated `Mail.Read` permission.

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
3. [Add Microsoft Graph to the Agent](../../../../docs/guides/topics/openclaw-plugins.md#select-a-plugin-and-account).
   Choose **Connect account**, select the Template and Client, and sign in.
   Save and deploy the Agent. For the inbox example, ask it to list the five
   newest inbox messages and summarize the newest one.
