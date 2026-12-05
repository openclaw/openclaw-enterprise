# Bundled Teams Channel Driver

## Overview

The bundled `teams-channel` Driver serves the `msteams` provider. It reads
standard channels and members from one selected Team for the console name
picker and declares the Microsoft destinations of Teams Gateways. Message
delivery remains the native `msteams` plugin's responsibility.

## Configuration

Select it in [`drivers.channel`](channel.md#installation-selection). Its optional
`fileHosts` list adds exact attachment storage hosts to the Envoy listener of
each Gateway with Teams enabled. OCC directory requests never use these hosts.

`fileHosts` defaults to empty. The Driver's configuration schema accepts up to
32 unique, exact lowercase subdomains of `sharepoint.com`, `sharepoint-df.com`,
`1drv.com`, `onedrive.com` or `blob.core.windows.net`; startup refuses other
values. OCC loads the list at startup, and a new revision applies it. Envoy admits only these exact names and, without an upstream proxy,
checks the address that it connects to on each tunnel. Native media and
credential checks still apply. See
[attachment setup](../../guides/integrations/teams.md#prepare-attachment-downloads).

## Interface

Lookup uses the [ChannelDriver contract](channel.md). The Driver's
`directoryContextSchema()` requires exactly the `appId`, `tenantId` and `teamId`
UUIDs in `context`. OCC refuses other or missing keys with `400 INVALID_REQUEST`
before TokenService resolves the Credential Source. The Driver refuses a cursor
from another app, tenant, Team, kind or query with the same error, before any
Microsoft request. `teamId` is the Entra group ID that Graph uses; the Driver
uses it in lowercase. If Graph does not find the Team, lookup returns
`400 INVALID_REQUEST` with `/context/teamId` and `INVALID_VALUE`. The returned
`workspaceId` is the native Team ID that bot routing uses.
`kind` selects `channels` or `users`. Searches match names, IDs and available
member email addresses. An entry whose display name is empty, longer than 200
characters or contains control characters is not returned. Hydration resolves up to twenty selected IDs from the
same bounded pages; an ID that those pages do not contain, such as a person
outside the Team, stays an exact ID without a name. Lookups and the deploy check
trim the app password, as the native Teams plugin does.

## Authentication and authorization

Before provisioning or deploying an Agent with Teams enabled, OCC resolves the
bound app-password Credential Source through TokenService. Microsoft checks the app ID, tenant ID, and
password for the Bot Connector scope. A rejected credential or unavailable
OAuth service stops the request before OCC queues work. This check requires
neither Graph consent nor a Teams message.

OCC requires the exact edit permission and `operate` on the same-Namespace
ready static app-password Credential Source, rechecking both after TokenService
resolves it. The adapter exchanges
that password through the tenant-specific OAuth client-credentials endpoint
for a Graph token with `https://graph.microsoft.com/.default`. Both credentials
remain in process and are not returned to the console.

The app needs application resource-specific consent (RSC) for
`ChannelSettings.Read.Group` and `TeamMember.Read.Group` in the selected Team.
These grants are part of Teams app installation, not an OCE access binding.
See [directory setup](../../guides/integrations/teams.md#enable-team-scoped-name-lookup).
Directory consent is optional for bot deployment and does not read messages.

## Provider calls

The adapter calls Graph `GET /teams/{group-id}/primaryChannel` to obtain the
native Team ID, then [`/channels`](https://learn.microsoft.com/en-us/graph/api/channel-list?view=graph-rest-1.0)
or [`/members`](https://learn.microsoft.com/en-us/graph/api/team-list-members?view=graph-rest-1.0).
People use the member's `userId`, not its opaque membership-entry ID. The
adapter does not enumerate tenant-wide Teams or users.

A lookup sends at most five requests: the token exchange, `primaryChannel` and
up to three directory pages. It returns at most 100 candidates. Member pages
request 100 entries and channel responses permit up to 1,000. The
[shared provider transport](channel.md#implementations) sets the timeout, body
limit and redirect refusal of each request. An opaque cursor binds continuation
to the app, tenant, Team, kind and query. Only a checked Graph skip token and
local page offset can continue lookup; provider-supplied URLs are never
followed.

## Lifecycle

Lookup does not change Configuration or Microsoft permissions. Search text and
names remain transient. The regular console save writes native Team/channel IDs
and Entra user IDs to native Teams access settings. A Team link contains the
Graph group UUID and native Team ID; a bare group UUID requires successful
lookup before saving channel access. Only native IDs persist: paste a Team link
again when reopening the editor to browse names. Changed lookup context discards
obsolete browser results.

## Limits

OCE supports Teams on Microsoft Public cloud with an app password. The Driver's
[callback declaration](channel.md#public-callbacks) checks these settings at
Configuration save, deployment admission and preparation:

- `channels.msteams.accounts` and `defaultAccount` must not be set. OCE serves
  one bot, configured on `channels.msteams`. The native runtime applies an
  account's settings over the channel's, which would change the access policy
  or callback path that OCE checks.
- `channels.msteams.webhook.path`, when set, must be `/api/messages`.
- `channels.msteams.legacyWebhook`, when set, must be `false`.
- `channels.msteams.cloud`, when set, must be `Public`.
- `channels.msteams.appId` and `tenantId` must be literal GUIDs, not `${VAR}`
  references, because the Driver uses them as written. Deployment requires both.
- `channels.msteams.authType`, when set, must be `secret`. `certificatePath`,
  `useManagedIdentity` and `managedIdentityClientId` must not be set, because
  OCC checks only the app password.
- `channels.msteams.serviceUrl`, when set, must be on `smba.trafficmanager.net`.
- `allowFrom`, `groupAllowFrom` and the Team and channel IDs under `teams` must
  be literal IDs.
- The Configuration's `env` must not set `MSTEAMS_AUTH_TYPE`, `MSTEAMS_APP_ID`,
  `MSTEAMS_TENANT_ID` or the federated `MSTEAMS_*` names, which the native
  plugin reads when a setting is absent.

Kubernetes Compute also requires a Dedicated Agent, Gateway managed mode and a
`channels` public domain, and refuses an overlapping native hook; see
[public callbacks](channel.md#public-callbacks).

Channel file downloads from the Team's SharePoint site are qualified with a
site-scoped `Sites.Selected` read grant. OneDrive chat attachments, outgoing
channel files, SSO, federated credentials and Teams approval workflows are not
qualified; [Teams verification](../../testing/teams.md) lists the live checks.

The directory adapter lists
standard channels and the selected Team's roster; private/shared channel
discovery and organization-wide directory search are outside this scope.
Known IDs outside the roster remain available through exact-ID entry. A label
does not prove bot installation, message visibility, consent in another Team,
or successful posting. Incomplete search requires continuation. Hydration reads
at most three member or channel pages and does not fail when an ID is outside
them.

## Troubleshooting

Credential rejection, missing consent, rate limiting, malformed responses and
unavailable providers return sanitized `CHANNEL_DIRECTORY_*` errors. For missing
consent, follow [directory setup](../../guides/integrations/teams.md#enable-team-scoped-name-lookup);
broader tenant permissions are unnecessary. Production lookup uses the [managed OCC listener](kubernetes-compute/channel-egress.md)
for `login.microsoftonline.com:443` and `graph.microsoft.com:443`.
Exact-ID entry remains available during lookup failures.

## Related

- [Teams operator setup](../../guides/integrations/teams.md)
- [Channel directory execution flow](../../flows/agent-channel-directory.md)
- [Verification and live-consent limits](../../testing/teams.md)
