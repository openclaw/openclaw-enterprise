# Connect Microsoft Graph

To connect Microsoft Graph to an OpenClaw Enterprise (OCE) Agent, choose
the account type and the tasks the Agent needs to perform. For example, a
personal account and a work account can both use `Mail.Read` to summarize
inbox messages. They can use different sign-in URLs for the same scope.

Use a dedicated OpenClaw Agent on Kubernetes with OpenShell. The Installation
network ceiling must allow all Sandbox processes (`/**`) to reach
`graph.microsoft.com:443`. Every process in that Sandbox can use the approved
routes. Give the account only the permissions and paths the Agent needs.

## Choose the account type in Microsoft Entra

In the [Microsoft Entra admin center](https://entra.microsoft.com/), open
**Entra ID → App registrations**. Select an existing app or choose
[New registration](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app).
Match **Supported account types** to the people who will connect accounts.

| Who will sign in | Entra app registration | OAuth authority |
| --- | --- | --- |
| Personal Microsoft accounts, such as Outlook.com | Personal accounts only | `consumers` |
| Work or school accounts across organizations | Multiple Entra ID tenants | `organizations` |
| Both personal and work or school accounts | Any Entra ID tenant and personal Microsoft accounts | `common` |

The [plugin release](./ai.openclaw.oce/release.json) accepts only these three
authorities. It cannot use a single-tenant URL with a tenant ID or domain.
Choose `organizations` only if your app supports multiple organizations.

Copy the **Application (client) ID** from **Overview**. You will add the
redirect URI after OCE generates it.

## Choose the access for this account

In the Entra app, choose **API permissions → Add a permission**.
Choose **Microsoft Graph → Delegated permissions**. Select the permissions
for the Agent's tasks and choose **Add permissions**. If your organization
requires administrator approval, obtain it before connecting.

Use the short name in Entra (for example, `Contacts.Read`) and the full scope
URL in OCE. For a `common` Template, choose permissions that work with both
account types. The Teams example requires a work or school account.

For the following read tasks, select **GET** on each destination.

| Task | Requested scope | GET path in API destinations |
| --- | --- | --- |
| [List inbox subjects and senders](https://learn.microsoft.com/en-us/graph/api/user-list-messages?view=graph-rest-1.0) | `https://graph.microsoft.com/Mail.ReadBasic` | `/v1.0/me/mailFolders/inbox/messages` |
| Read and summarize individual inbox messages | `https://graph.microsoft.com/Mail.Read` | `/v1.0/me/mailFolders/inbox/messages/**` |
| [List basic calendar events](https://learn.microsoft.com/en-us/graph/api/user-list-events?view=graph-rest-1.0) | `https://graph.microsoft.com/Calendars.ReadBasic` | `/v1.0/me/events` |
| Read calendar events with their descriptions | `https://graph.microsoft.com/Calendars.Read` | `/v1.0/me/events/**` |
| [List Outlook contacts](https://learn.microsoft.com/en-us/graph/api/user-list-contacts?view=graph-rest-1.0) | `https://graph.microsoft.com/Contacts.Read` | `/v1.0/me/contacts` |
| [List files and folders in the OneDrive root](https://learn.microsoft.com/en-us/graph/api/driveitem-list-children?view=graph-rest-1.0) | `https://graph.microsoft.com/Files.Read` | `/v1.0/me/drive/root/children` |
| [List joined teams (work or school only)](https://learn.microsoft.com/en-us/graph/api/user-list-joinedteams?view=graph-rest-1.0) | `https://graph.microsoft.com/Team.ReadBasic.All` | `/v1.0/me/joinedTeams` |

OCE sends the credential only on approved routes. Microsoft checks the granted
permissions and the signed-in user's access. An exact path allows all query
parameters. For example, the inbox collection
can return message bodies with `Mail.Read`. Use
[`Mail.ReadBasic`](https://learn.microsoft.com/en-us/graph/permissions-reference#mailreadbasic)
to exclude bodies, previews and attachments. The `/**` suffix includes the
base path and descendants, including individual messages and attachments
for the inbox example.

### Allow specific changes

The plugin declares `GET`, `POST`, `PUT`, `PATCH`, `DELETE` and `HEAD` for
`graph.microsoft.com:443`. **Leaving every method unchecked on a destination
allows all six methods on that path**, subject to Microsoft permissions.
Select the methods for each task. For example, a single Template can allow
inbox reads and event creation without allowing mail delivery.

| Task | Requested scope | Method | Path |
| --- | --- | --- | --- |
| [Create a calendar event](https://learn.microsoft.com/en-us/graph/api/user-post-events?view=graph-rest-1.0) | `https://graph.microsoft.com/Calendars.ReadWrite` | `POST` | `/v1.0/me/events` |
| [Send mail](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0) | `https://graph.microsoft.com/Mail.Send` | `POST` | `/v1.0/me/sendMail` |

To allow both listing and creating events, select **GET** and **POST** on
the same `/v1.0/me/events` row and request `Calendars.ReadWrite`.

Use narrow paths. `/v1.0/**` covers the stable API and `/**` includes
[preview APIs](https://learn.microsoft.com/en-us/graph/use-the-api).
Both include [Graph batches](https://learn.microsoft.com/en-us/graph/json-batching)
if POST is allowed. OCE checks the outer request to `/$batch` under the API
version. It cannot restrict individual operations inside the batch.
Prefer read permissions for read tasks. With broader permissions, even a GET
can [grant lasting access to a shared file](https://learn.microsoft.com/en-us/graph/api/shares-get?view=graph-rest-1.0#prefer-header-values).

## Create the Connection Template

As an Installation administrator, open **Credentials → Connection templates**
and choose **Create connection template**. Name the Template and set
**Template availability** to the Agent's Namespace. Select **OAuth** and
choose **Enter OAuth details manually**.

### Enter the three URLs for one account type

Copy all three values from the same table. OCE checks the complete set.
Mixing authorities or adding a trailing slash prevents a match.

#### Personal accounts

| Field | Value |
| --- | --- |
| Issuer URL | `https://login.microsoftonline.com/consumers/v2.0` |
| Authorization URL | `https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize` |
| Token URL | `https://login.microsoftonline.com/consumers/oauth2/v2.0/token` |

#### Work or school accounts

| Field | Value |
| --- | --- |
| Issuer URL | `https://login.microsoftonline.com/organizations/v2.0` |
| Authorization URL | `https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize` |
| Token URL | `https://login.microsoftonline.com/organizations/oauth2/v2.0/token` |

#### Both personal and work or school accounts

| Field | Value |
| --- | --- |
| Issuer URL | `https://login.microsoftonline.com/common/v2.0` |
| Authorization URL | `https://login.microsoftonline.com/common/oauth2/v2.0/authorize` |
| Token URL | `https://login.microsoftonline.com/common/oauth2/v2.0/token` |

### Set the scopes and destinations

1. Under **Scope selection**, choose **Use fixed scopes**. Enter the scopes
   separated by spaces in **Requested scopes**. OCE requests every entry for
   each new connection. Include
   [`offline_access`](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc#the-offline_access-scope)
   so Microsoft can issue a refresh token.

   **Inbox summaries for a personal or work account**

   ```text
   https://graph.microsoft.com/Mail.Read offline_access
   ```

   **Inbox summaries and basic calendar events for either account type**

   ```text
   https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Calendars.ReadBasic offline_access
   ```

   **Joined teams for a work or school account**

   ```text
   https://graph.microsoft.com/Team.ReadBasic.All offline_access
   ```

2. Under **API destinations**, add one row per path. Enter host
   `graph.microsoft.com` and port `443`. Select the methods for that path.
   For the read examples above, select only **GET** on each row. For mail
   and calendar, add both `/v1.0/me/mailFolders/inbox/messages/**` and
   `/v1.0/me/events`. For Teams, add `/v1.0/me/joinedTeams` instead.
3. Leave **Use shared callback URL** off and choose **Create template**.

With **Choose when connecting**, the account owner enters the scopes
in **Additional scopes** for each new connection. A blank field uses
provider defaults. The Template's destinations still apply.

## Register the client and connect

If you use OpenShell TokenService, check the
[confidential client prerequisites](../../../../docs/reference/credential-sources/openshell.md#supply-the-gateway-credentials)
before registration.

1. Copy the saved Template's **Callback URL**. In the Entra app, open
   **Authentication** and add the exact URL as a [Web redirect URI](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri).
   If you create Templates for different authorities, register each
   [callback URL](../../../../docs/reference/connection-templates.md#register-the-callback).
2. In Entra, open **Certificates & secrets → Client secrets**. If you need a
   secret, choose [New client secret](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-credentials#add-a-client-secret).
   Copy its **Value** while it is visible.
   The secret ID cannot authenticate the client.
3. In the Template's **Actions** column, choose **Register client**. Keep the
   issuer and token URL. Choose the Agent's Namespace for **Availability**.
   Enter a name and the Application (client) ID. Select `client_secret_post`,
   enter the secret value and choose **Register client**.
4. [Add Microsoft Graph to the Agent](../../../../docs/guides/topics/openclaw-plugins.md#select-a-plugin-and-account).
   Choose **Connect account**, select the Template and Client, and sign in
   with the intended Microsoft account. Review the permissions, then save
   and deploy the Agent.

## Verify access

Ask the Agent to perform a task you enabled. For example, ask it to list
the five newest inbox messages and summarize the newest one, or to list
calendar event subjects and start times.

If the Template is missing from the picker, check its availability and all
three URLs. If the Client is missing, check its availability, issuer and
allowed token URL. For a denied request, check the method, path and
permissions Microsoft granted. To request new scopes, update the Template
and reconnect the account. Existing grants keep the scopes from the original
consent. Save and deploy the Agent with the new connection.
