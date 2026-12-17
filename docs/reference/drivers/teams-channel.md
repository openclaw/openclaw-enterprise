---
kind: reference/driver/impl
---

# Bundled Teams Channel Driver

**Contents**

- [Overview](#overview)
- [Lifecycle](#lifecycle)
- [Configuration](#configuration)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)

## Overview

The bundled [`TeamsChannelDriver`](../../../apps/controller/src/drivers/channel/teams.ts)
checks the Teams app password, declares the Teams callback and the Microsoft
destinations of Teams Gateways, and lets Console users find the channels and
members of one Team by name. It implements the
[Channel Driver contract](channel.md) for provider `msteams`. The native
`msteams` plugin delivers messages. The operator owns the Azure Bot, the Teams
app and its password. See [Teams setup](../../guides/integrations/teams.md).

## Lifecycle

### Credential validation

Before provisioning or deployment, OpenClaw Control Plane (OCC) resolves the
bound app-password Credential Source. The Driver requires literal GUID app and
tenant IDs, trims the password as the native plugin does, and requests a Bot
Connector token from Microsoft. A rejected credential or an unavailable OAuth
service stops the request before OCC queues work. This check needs neither
Graph consent nor a Teams message.

### Public callback

The Driver's [`publicCallbackPath()`](channel.md#public-callbacks) returns
`/api/messages`, the native plugin's handler on the main Gateway port.
Kubernetes Compute publishes the [callback route](channel.md#callback-ingress)
for each Dedicated Agent that serves Teams. The Teams SDK validates Microsoft's
bearer token. The Driver refuses the settings listed under [Limits](#limits),
because each one moves the handler or changes how it authenticates.

### Directory lookup

The Driver's `directoryContextSchema()` requires exactly the `appId`,
`tenantId` and `teamId` UUIDs in `context`. `teamId` is the Entra group ID that
Graph uses. OCC refuses other or missing keys with `400 INVALID_REQUEST` before
it reads the credential. OCC requires the edit permission and `operate` on the
same-Namespace app-password Source.

The Driver exchanges the password for a Graph token, reads
`/teams/{group-id}/primaryChannel` for the native Team ID, and then reads
[`/channels`](https://learn.microsoft.com/en-us/graph/api/channel-list?view=graph-rest-1.0)
or [`/members`](https://learn.microsoft.com/en-us/graph/api/team-list-members?view=graph-rest-1.0).
The returned `workspaceId` is the native Team ID that bot routing uses. People
use the member's `userId`. The Driver does not list tenant-wide Teams or users.
If Graph does not find the Team, lookup returns `400 INVALID_REQUEST` with
`/context/teamId`.

The app needs resource-specific consent for `ChannelSettings.Read.Group` and
`TeamMember.Read.Group` in the selected Team. Consent is optional for bot
deployment and does not read messages. See
[directory setup](../../guides/integrations/teams.md#enable-team-scoped-name-lookup).

Lookup does not change Configuration or Microsoft permissions. The Console
saves native IDs for new Teams and channels and Entra IDs for people. For an
existing Team, the editor preserves its group UUID or prefixed native ID.
Reselecting a channel keeps its saved ID and tool rules. See the
[directory flow](../../flows/agent-channel-directory.md).

## Configuration

### Installation selection

Select the Driver in [`drivers.channel`](channel.md#installation-selection) and
restart OCC. A new revision applies a changed `fileHosts` list.

| Setting                                     | Type   | Requirement | Value, default, and constraints                                                                                                                                                          |
| ------------------------------------------- | ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drivers.channel[].id`                      | String | Required    | Use `teams-channel`. Its implementation ID is `occ/teams-channel`.                                                                                                                       |
| `drivers.channel[].configuration`           | Object | Required    | Use `{}` or set `fileHosts`.                                                                                                                                                             |
| `drivers.channel[].configuration.fileHosts` | Array  | Optional    | Up to 32 unique, exact lowercase subdomains of `sharepoint.com`, `sharepoint-df.com`, `1drv.com`, `onedrive.com` or `blob.core.windows.net`. Default `[]`. Startup refuses other values. |

```yaml
drivers:
  channel:
    - id: slack-channel
      configuration: {}
    - id: teams-channel
      configuration:
        fileHosts:
          - tenant.sharepoint.com
```

`fileHosts` adds attachment storage hosts to the Envoy listener of each Gateway
with Teams enabled. OCC directory requests never use them. Envoy admits only
these exact names and, without an upstream proxy, checks the address of each
tunnel. See
[attachment setup](../../guides/integrations/teams.md#prepare-attachment-downloads).

For Agent traffic, `enableRouting()` declares TCP port 443 for the exact
Microsoft authentication, Graph and Bot Connector hosts and the `fileHosts`.
Production lookup uses the
[managed OCC listener](kubernetes-compute/channel-egress.md).

### Agent settings

Set these fields under `channels.msteams` in the native Gateway Configuration.

| Setting       | Type                 | Requirement | Value, default, and constraints                                                                |
| ------------- | -------------------- | ----------- | ---------------------------------------------------------------------------------------------- |
| `appId`       | String               | Required    | The bot's Entra application ID, as a literal GUID.                                             |
| `tenantId`    | String               | Required    | The Entra tenant ID, as a literal GUID.                                                        |
| `appPassword` | Credential reference | Required    | An environment reference to `MSTEAMS_APP_PASSWORD`, bound to a ready static Credential Source. |
| `authType`    | String               | Required    | Use `secret`. The Console writes it.                                                           |
| `enabled`     | Boolean              | Optional    | Set to `false` to skip Teams. Otherwise the Driver checks the settings.                        |

## Limits

OCE supports Teams on Microsoft Public cloud with an app password. The Driver's
callback declaration checks these settings at Configuration save, deployment
admission and preparation:

- `accounts` and `defaultAccount` must not be set. OCE serves one bot,
  configured on `channels.msteams`. The native runtime applies an account's
  settings over the channel's, which would change the access policy or callback
  path that OCE checks.
- `webhook.path`, when set, must be `/api/messages`, and `legacyWebhook`, when
  set, must be `false`.
- `cloud`, when set, must be `Public`, and `serviceUrl`, when set, must be on
  `smba.trafficmanager.net`.
- `authType` must be `secret`. Without it the native plugin reads
  `MSTEAMS_AUTH_TYPE` from the Gateway's environment. `certificatePath`,
  `useManagedIdentity` and `managedIdentityClientId` must not be set, because
  OCC checks only the app password.
- `appId` and `tenantId` must be literal GUIDs, not `${VAR}` references,
  because the Driver uses them as written.
- Use Entra object IDs for people in `allowFrom` and `groupAllowFrom`.
  `groupAllowFrom` also accepts channel and group chat conversation IDs.
  Under `teams`, use the Team's primary channel ID or group GUID as the Team
  key and native channel IDs as channel keys. Each list and map accepts the
  explicit wildcard `*`. Save and deployment reject display names, email
  addresses, references and Bot Framework sender IDs (`29:…`). Leave
  `dangerouslyAllowNameMatching` unset or set it to `false`.

Kubernetes Compute also requires a Dedicated Agent, Gateway managed mode and a
`channels` public domain, and refuses an overlapping native hook. See
[public callbacks](channel.md#public-callbacks).

Directory lookup has these limits:

- It lists standard channels and the roster of the selected Team. It does not
  discover private or shared channels or search the organization.
- A lookup sends at most five requests: the token exchange, `primaryChannel`
  and up to three directory pages. It returns at most 100 candidates. The
  [shared limits](channel.md#limits) set the timeout, body limit and redirect
  refusal of each request.
- A cursor binds continuation to the app, tenant, Team, kind and query. The
  Driver refuses a cursor from another scope and never follows a URL that
  Microsoft returns.
- An entry whose display name is empty, longer than 200 characters or contains
  control characters is not returned. A selected ID outside the pages that the
  Driver reads, such as a person outside the Team, stays an exact ID without a
  name.
- A name does not prove bot installation, message visibility or successful
  posting.

The supported setup gives the app [read access only](../../guides/integrations/teams.md#keep-channel-files-read-only)
on the Team's SharePoint site. SharePoint enforces this grant. The Driver
does not revoke existing permissions. Channel document uploads are outside
the supported scope. OneDrive chat attachments, document sends into group
chats, SSO and Teams approval workflows are not qualified.
[Teams verification](../../testing/teams.md) lists the live checks.

## Troubleshooting

Errors omit the password and raw Microsoft responses. Exact-ID entry stays
available when lookup fails.

| Symptom                                                              | Check                                                              | Recovery and expected result                                                                                                                        |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployment reports a rejected credential.                            | Check the app ID, tenant ID and the selected app-password Source.  | Correct the IDs or select a valid Source and deploy again. Microsoft issues a Bot Connector token.                                                  |
| Save or deployment names a `channels.msteams` setting.               | Compare the setting with [Limits](#limits).                        | Remove or correct the setting. The save succeeds.                                                                                                   |
| Lookup reports missing consent.                                      | Check the app's resource-specific consent in the selected Team.    | Follow [directory setup](../../guides/integrations/teams.md#enable-team-scoped-name-lookup). Lookup returns the Team's channels and members.        |
| Lookup or validation reports a conflict before contacting Microsoft. | Check the reserved OCC listener.                                   | Enable [managed channel egress](kubernetes-compute/channel-egress.md) and retry. OCC reaches `login.microsoftonline.com` and `graph.microsoft.com`. |
| Microsoft limits requests or is unavailable.                         | Check the Microsoft service status.                                | Wait and retry. A successful lookup returns one page of results.                                                                                    |
| Microsoft does not reach the Agent.                                  | Check the `channels` public domain and the Agent's callback route. | See [diagnose a missing reply](../../guides/integrations/teams.md#diagnose-a-missing-reply). An unsigned `POST` to the callback URL returns `401`.  |
