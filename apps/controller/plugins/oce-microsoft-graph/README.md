# Connect Microsoft Graph

Start with [Inbox summaries](#inbox-summaries) to let an OpenClaw Enterprise
(OCE) Agent read Outlook inbox messages while blocking access to Sent Items.
For other tasks, [choose a Connection Template example](#choose-the-access-for-this-account)
and copy its scopes and destination rows into the Console.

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

Choose one example below. In the Entra app, open **API permissions → Add a
permission → Microsoft Graph → Delegated permissions**. Select the permissions
for your example and choose **Add permissions**. Obtain administrator approval
if your organization requires it.

| Connection Template | Delegated permissions in Entra |
| --- | --- |
| [Inbox summaries](#inbox-summaries) | `Mail.Read` |
| [Inbox subjects and senders](#inbox-subjects-and-senders) | `Mail.ReadBasic` |
| [Inbox summaries and calendar overview](#inbox-summaries-and-calendar-overview) | `Mail.Read`, `Calendars.ReadBasic` |
| [Joined teams](#joined-teams) (work or school only) | `Team.ReadBasic.All` |
| [Inbox summaries and event creation](#inbox-summaries-and-event-creation) | `Mail.Read`, `Calendars.ReadWrite` |
| [Send mail only](#send-mail-only) | `Mail.Send` |

For a `common` Template, choose permissions that work with both account types.
You can also [adapt a Template for other reads](#other-read-examples).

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

Use the scope list and destination rows from the same example.
In **Requested scopes**, specify the permissions OCE asks Microsoft to grant
at sign-in. In **API destinations**, specify which requests can use the
credential. For example, Microsoft can grant `Mail.Read` for the mailbox
while OCE allows only the inbox path.

1. Under **Scope selection**, choose **Use fixed scopes**. Paste the example's
   full line into **Requested scopes**. OCE requests every scope on that line
   for each new connection. [`offline_access`](https://learn.microsoft.com/en-us/entra/identity-platform/scopes-oidc#the-offline_access-scope)
   lets Microsoft issue a refresh token.
2. Under **API destinations**, fill in the first row. Replace the default
   `/**` in **Path**. Keep the host and port in their own fields.
   Under **HTTP methods**, check only the methods listed for that row.
   **Leaving all boxes unchecked allows all six methods on that path**,
   including writes.
3. Choose **Add destination** for each additional row. To allow two methods
   on the same path, select both boxes in one row. Remove any unused rows.
   Adding an inbox row leaves an existing `/**` row in effect.
4. Leave **Use shared callback URL** off. Choose **Create template**, then
   [register the client](#register-the-client-and-connect).

With **Choose when connecting**, the account owner enters the scopes in
**Additional scopes** at sign-in. A blank field uses provider defaults.
The same destination rules apply.

### Inbox summaries

The Agent can list the newest inbox messages and read one by ID to
summarize it. OCE blocks requests to list Sent Items or calendar events.

**Requested scopes**

```text
https://graph.microsoft.com/Mail.Read offline_access
```

| Host | Port | Path | HTTP methods |
| --- | --- | --- | --- |
| `graph.microsoft.com` | `443` | `/v1.0/me/mailFolders/inbox/messages/**` | GET |

The `/**` suffix covers the inbox message collection and everything under
it, including individual messages and attachments.

### Inbox subjects and senders

The Agent can [list messages](https://learn.microsoft.com/en-us/graph/api/user-list-messages?view=graph-rest-1.0).
The exact path blocks reads by ID. [`Mail.ReadBasic`](https://learn.microsoft.com/en-us/graph/permissions-reference#mailreadbasic)
excludes bodies, previews and attachments, so the Agent cannot summarize the
message text.

**Requested scopes**

```text
https://graph.microsoft.com/Mail.ReadBasic offline_access
```

| Host | Port | Path | HTTP methods |
| --- | --- | --- | --- |
| `graph.microsoft.com` | `443` | `/v1.0/me/mailFolders/inbox/messages` | GET |

Use both restrictions. An exact path allows any query parameters. With
`Mail.Read`, the same collection can return message bodies via `$select=body`.

### Inbox summaries and calendar overview

The Agent can summarize inbox messages and [list event subjects and times](https://learn.microsoft.com/en-us/graph/api/user-list-events?view=graph-rest-1.0).
[`Calendars.ReadBasic`](https://learn.microsoft.com/en-us/graph/permissions-reference#calendarsreadbasic) excludes event descriptions. OCE blocks event creation.

**Requested scopes**

```text
https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Calendars.ReadBasic offline_access
```

| Host | Port | Path | HTTP methods |
| --- | --- | --- | --- |
| `graph.microsoft.com` | `443` | `/v1.0/me/mailFolders/inbox/messages/**` | GET |
| `graph.microsoft.com` | `443` | `/v1.0/me/events` | GET |

### Joined teams

Use a work or school account. The Agent can [list teams the user has joined](https://learn.microsoft.com/en-us/graph/api/user-list-joinedteams?view=graph-rest-1.0).
OCE blocks calls to read channel messages or mail.

**Requested scopes**

```text
https://graph.microsoft.com/Team.ReadBasic.All offline_access
```

| Host | Port | Path | HTTP methods |
| --- | --- | --- | --- |
| `graph.microsoft.com` | `443` | `/v1.0/me/joinedTeams` | GET |

### Allow specific changes

The plugin declares `GET`, `POST`, `PUT`, `PATCH`, `DELETE` and `HEAD` on
`graph.microsoft.com:443`. Allow writes on the exact path the task needs.
Microsoft checks the granted permissions and the signed-in user's access.

Avoid allowing POST on `/v1.0/**` or `/**`. Both include `/v1.0/$batch`.
OCE checks the outer [batch request](https://learn.microsoft.com/en-us/graph/json-batching)
and cannot restrict the operations inside it. `/v1.0/**` covers the stable API.
`/**` also includes [preview APIs](https://learn.microsoft.com/en-us/graph/use-the-api).

#### Inbox summaries and event creation

The Agent can summarize inbox messages, list events and [create events](https://learn.microsoft.com/en-us/graph/api/user-post-events?view=graph-rest-1.0).
OCE blocks event edits, deletions and calls to `/v1.0/me/sendMail`.
**Microsoft sends meeting invitations if the Agent includes attendees.**

**Requested scopes**

```text
https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Calendars.ReadWrite offline_access
```

| Host | Port | Path | HTTP methods |
| --- | --- | --- | --- |
| `graph.microsoft.com` | `443` | `/v1.0/me/mailFolders/inbox/messages/**` | GET |
| `graph.microsoft.com` | `443` | `/v1.0/me/events` | GET and POST |

#### Send mail only

The Agent can [send mail](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0)
as the signed-in user. OCE blocks requests to list or read messages.

**Requested scopes**

```text
https://graph.microsoft.com/Mail.Send offline_access
```

| Host | Port | Path | HTTP methods |
| --- | --- | --- | --- |
| `graph.microsoft.com` | `443` | `/v1.0/me/sendMail` | POST |

### Other read examples

For each task, select the permission in Entra, add the full scope URL to
**Requested scopes** and add a GET row for `graph.microsoft.com` on port `443`.
Keep `offline_access` in the scope list.

| Task | Entra permission | Requested scope | Path |
| --- | --- | --- | --- |
| Read calendar events by ID with descriptions | `Calendars.Read` | `https://graph.microsoft.com/Calendars.Read` | `/v1.0/me/events/**` |
| [List Outlook contacts](https://learn.microsoft.com/en-us/graph/api/user-list-contacts?view=graph-rest-1.0) | `Contacts.Read` | `https://graph.microsoft.com/Contacts.Read` | `/v1.0/me/contacts` |
| [List files and folders in the OneDrive root](https://learn.microsoft.com/en-us/graph/api/driveitem-list-children?view=graph-rest-1.0) | `Files.Read` | `https://graph.microsoft.com/Files.Read` | `/v1.0/me/drive/root/children` |

Prefer read permissions for read tasks. With broader permissions, even a GET
can [grant lasting access to a shared file](https://learn.microsoft.com/en-us/graph/api/shares-get?view=graph-rest-1.0#prefer-header-values).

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

For **Inbox summaries**, ask the Agent to list the five newest inbox
messages and summarize the newest one. Then ask it to list Sent Items.
OpenShell should allow both inbox reads and deny the Sent Items request.

For **Inbox summaries and calendar overview**, ask for event subjects and
start times. If you enabled event creation, use a test account and omit
attendees to avoid sending invitations.

If the Template is missing from the picker, check its availability and all
three URLs. If the Client is missing, check its availability, issuer and
allowed token URL. For a denied request, check the method, path and
permissions Microsoft granted. To request new scopes, update the Template
and reconnect the account. Existing grants keep the scopes from the original
consent. Save and deploy the Agent with the new connection.
