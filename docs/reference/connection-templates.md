# Connection templates and OAuth clients

Installation administrators manage Templates under **Credentials → Connection templates**.

[Saved Model Providers](drivers/kubernetes-compute/model-provider.md#saved-model-providers)
can offer multiple Installation-wide Templates: Static, manual OAuth, JWT Bearer or
[Google workload identity](../guides/console/google-workload-identity.md).
Each must approve the inference `POST`, not discovery’s `GET`.

For browser OAuth, [save the Template](#create-a-template), [register the callback](#register-the-callback)
and register a compatible Client. At sign-in, select an Installation or Namespace Client.

Choose [JWT Bearer](credential-sources/jwt-bearer.md) to exchange a signed JWT for an access token without browser sign-in.

## Register a client

**JWT Bearer.** [Register a signing Client](credential-sources/jwt-bearer.md#register-a-signing-client) against the saved Template version.

**Browser OAuth.** **Register client** copies the saved issuer and token URL, even for **Setup
required**. Complete setup and register the callback before sign-in.

Compatible browser Templates can share a Client. Registration does not edit the Template.

Under **Credentials → Credential clients → Register client → OAuth 2.0**, enter
availability, issuer, client ID, authentication method (`tokenEndpointAuthMethod`) and at least one allowed HTTPS token URL
(`allowedTokenUrls` in the API). Check
these URLs against the provider's instructions. OCC requires an exact match
for exchange and renewal setup, including the path and query. Use the URL as the
HTTP client sends it, with a lowercase host, no default port and no dot segments.
Each entry permits one URL. To change the list, retire dependent grants, remove
the Client and register it again. Secret rotation keeps the list.

For an MCP Template, use a method the issuer advertises. If metadata omits
that list, use `client_secret_basic`.

A public Client uses `none`. Both TokenService Drivers allow it at Installation
or Namespace scope. For `client_secret_basic` or `client_secret_post`, enter the
write-only secret. OCC TokenService supports both scopes for confidential Clients.
[OpenShell custody](credential-sources/openshell.md#oauth-clients) requires a
Namespace and operator access for confidential Clients.

Use `POST /credential-clients` with `kind: "oauth2"` and `allowedTokenUrls`.
Set `namespaceId` for Namespace use or omit it for Installation-wide use. Rotation preserves scope.
`GET /credential-clients` lists registered Clients.

Use **Rotate OAuth client secret** or
`POST /credential-clients/{credentialClientId}/rotate` to replace the secret for the
same client ID. Include `kind: "oauth2"` and the write-only `clientSecret` in the API
request. Later code exchanges and renewals use the new value. Before
retrying an operation with an unknown outcome, refresh the list. A pending
consent attempt or a Source that uses the client blocks its removal. After deletion, the worker removes the private value and [records cleanup or a retry](../flows/connection-templates.md#2-register-and-maintain-a-credential-client).

For GitHub App registration, see the [repository access guide](../guides/repository-credentials.md#select-a-github-source-for-an-openshell-agent).

### Recover an interrupted Client registration

Check the Client list after a lost response. If the Client appears, registration
succeeded. Otherwise, a hidden reservation can still prevent a second registration.
The Worker first checks an interrupted registration after five minutes. For a
Driver that returns a private receipt, OCC keeps the reservation while a write
could still complete.

For a blocked cleanup, look for `worker.credential-client-cleanup.warning`.
Use `credentialClientId`, `namespaceId` (if present) and `reasonCode` to identify
the operation. Restore access to the original store if it is unavailable. If
ownership conflicts, ask the authorized store operator to stop competing writes
and verify the original records. Leave unrelated objects untouched. The Worker
retries cleanup. If the Driver cannot rule out a late write, the reservation
can remain until an authorized [Namespace teardown](drivers/namespace-lifecycle.md)
removes the original store. Register again only after the reservation clears.

## Create a template

Open **Credentials → Connection templates → Create connection template**.
The editor opens blank. Enter settings or [import JSON](../guides/console/secrets.md#start-from-an-example-or-json).
Plugin examples are available only from
[plugin details or **Connect account**](../guides/topics/openclaw-plugins.md#select-a-plugin-and-account).

**Template availability** defaults to the current readable Namespace, if any.
Choose **Installation-wide** to share across Namespaces.
**Authentication method** sets `mode`: **Static Template** (`static`),
**Google workload identity** (`gcp-workload-identity`) or **OAuth** (`oauth`).
You cannot change availability or `mode` after creation.

Select **Static Template** for a key or **Google workload identity** for
service account impersonation. Neither requires a Client.
Under **API destinations**, enter each host, port and path once. Select the
allowed HTTP methods. Enter other uppercase methods separated by commas.
A terminal `/**` includes the subtree.

New Installations have no Google Template. The
[Google Workspace example](../guides/console/secrets.md#share-one-sign-in-across-google-mcp-servers)
provides setup links and a copyable scope list without changing existing Templates or connections.

For manual OAuth, including JWT Bearer, select methods under **API destinations**.
Unchecked rows allow only Plugin-declared HTTP requests, including writes.
Direct attachment requires methods on every row. The catalog
shows **Plugin-only** if all rows omit methods or **Not direct** for mixed rows. For `github.com` or
`api.github.com`, the editor recommends GitHub App Repository Access.

For manual browser OAuth, **Scope selection** controls each new connection.

- **Use fixed scopes** requests every entry in **Requested scopes**.
  The account owner cannot change the list at sign-in.
- **Choose when connecting** (default, `scopes: []`) lets the account owner enter
  **Additional scopes**. A blank field omits `scope` and uses provider defaults.

For one MCP server, **OAuth scope limit** can restrict choices to **Allowed
OAuth scopes**. For a [shared Template](../guides/console/secrets.md#share-one-sign-in-across-mcp-servers),
select scopes per URL under **MCP servers and scopes**. Include required scopes
even with **No template limit**.

There is no scope-count limit. The Source records the actual grant. Shared
Templates require an exact scope match at sign-in. Refresh cannot add scopes.

Send `POST /connection-templates` with `displayName` and `mode`. Include
`destinations` for static keys, Google workload identity and manual OAuth. OCC derives them for MCP.
For example:

```json
{
  "displayName": "Reports",
  "mode": "static",
  "destinations": [
    { "host": "reports.example.com", "port": 443, "path": "/reports", "methods": ["GET", "POST"] }
  ]
}
```

Choose `mode`:

- `static` or `gcp-workload-identity`: Specify 1–128 requests across all destinations. Each destination
  needs a DNS host or private IPv4 address, port, absolute path and nonempty
  `methods` list. Each method counts as one request. OCC rejects dot segments,
  query strings and wildcards other than a terminal `/**`. Approved paths allow
  any query string.
- `oauth`: Set `oauthMetadata.grantType` to `authorization_code` for browser sign-in.
  **OAuth configuration** sets `oauthMetadata.setup` to `manual` or
  `mcp_discovery`.

For manual browser OAuth, set the issuer, authorization and token URLs, optional revocation URL
and scopes under `oauthMetadata`. Verify these HTTPS endpoints, which can
be private. Supply at least one destination. Port defaults to 443 and path
to `/**`. Select from `GET`, `POST`, `PUT`, `PATCH`, `DELETE` and `HEAD`.
Omitting `methods` permits only Plugin-declared requests. [Direct attachment](credential-sources.md#bind-a-source-to-an-agent)
requires explicit methods, a DNS host, port 443 and a canonical path on every row.
Only manual browser OAuth accepts `useSharedCallback`. It defaults to `false`.
Check [the provider requirements](#register-the-callback) before enabling it.

For `mcp_discovery`, send the server URL to `POST /connection-templates/discover`.
For multiple issuers, select one and repeat discovery. Review the resource,
capabilities and scopes. Discovery treats `https://id.example.org` and
`https://id.example.org/` alike. Tenant paths must match exactly.
The issuer cannot contain a query. OCC preserves queries on the MCP server URL,
OAuth resource identifier and provider endpoints. Keep credentials out of URLs.
Each destination permits every query on its approved path.
Save `serverUrl`, `issuer` and `scopes` under `oauthMetadata`. OCC repeats
discovery, checks the issuer and endpoints, and derives `destinations`.
Register the Client separately.

To share a grant, use `oauthMetadata.mcpServers` instead of `serverUrl` and `scopes`.
Supply 2–16 `{ serverUrl, scopes }` entries with distinct host, port and path
combinations. Select at least one scope per server. Each scope must appear in
that server's challenge or resource metadata. The Installation administrator approves the recipients.
OCC verifies each resource and requires matching issuer, OAuth endpoints,
client authentication methods and callback behavior. Each recipient can use
the token with all granted scopes.

OpenShell normally includes HEAD in a GET rule. For a GET-only Plugin credential
route, OCC adds an explicit HEAD denial and checks the effective policy. You can
limit the Template to GET. A Template cannot add a method to the Plugin's
reviewed requests.

List Templates with `GET /connection-templates`. Use `GET` or `PATCH` on
`/connection-templates/{connectionTemplateId}` to read or replace settings.
Changes create immutable versions. When adding, updating or removing
`oauthMetadata.mcpServers`, send `current.version` as `expectedVersion`. A stale version
returns `409`. Repeat `oauthMetadata.useSharedCallback: true` to keep sharing on manual
updates. Sending only `displayName` preserves the version.

To remove a Template, select its trash icon, verify the name and availability,
then choose **Delete connection template**. The API equivalent is
`DELETE /connection-templates/{connectionTemplateId}`. Clients stay registered.

Browser accounts keep their original Template version, Client and MCP resources.
New Agent deployments check current destinations. Reconnect to change issuers,
switch between manual and MCP setup or add a server.

See the [API reference](api.md#connections) for request and response fields.

## Register the callback

Open the saved OAuth Template and copy its **Callback URL** (`current.oauthMetadata.redirectUri`).
Register that exact URL as an authorized redirect URI with the provider. Register
each URL the Client uses. If the provider allows only one, use separate Clients.

If the URL is missing, check the Template catalog.

- **Setup required** means the current version needs provider settings
  (`current.oauthMetadata.configured: false`). Review and save the full settings. A rename
  alone leaves setup incomplete.
- **Public origin required** means `current.oauthMetadata.configured` is true. Ask the
  Installation operator to set the [public origin](settings/production.md#required-production-controller-environment)
  (`OCC_AUTH_BASE_URL` in production), then reopen the Template.

For manual OAuth, leave **Use shared callback URL** off unless the provider
returns the exact **Issuer URL** in the `iss` parameter on **every** authorization
response, including errors and denied requests. For MCP, OCC chooses automatically
when saving. It uses the shared URL only when verified issuer metadata reports
`authorization_response_iss_parameter_supported: true`.

| Saved OAuth setting                              | Callback path          | What OCC accepts                                                           |
| ------------------------------------------------ | ---------------------- | -------------------------------------------------------------------------- |
| `current.oauthMetadata.useSharedCallback: false` | `/oauth/callback/<id>` | The provider can omit `iss`. If present, it must match the issuer exactly. |
| `current.oauthMetadata.useSharedCallback: true`  | `/oauth/callback`      | Every response must include the exact issuer in `iss`.                     |

OCC checks the callback origin and path against the URL used to start consent.
It rejects a missing required issuer or any mismatch before code exchange.
Even a trailing slash matters. If a manual provider sometimes omits `iss`, turn
off the shared option, save, register the displayed URL and start consent again.

OCC derives `<id>` from the issuer, authorization URL and token URL. Templates
that use this format and have the same three values share a path. Register
each derived URL only with its own authorization server, across all Clients.
Changing scopes alone preserves the path. If a settings change produces a new
URL, keep the previous one registered while pending attempts finish.

Before code exchange, OCC checks the saved MCP issuer, authorization and token
URLs, authentication method and issuer reporting against fresh metadata.
Renewal uses the original allowed token URL even if metadata becomes unavailable
or the provider stops advertising it. Retire affected grants promptly if you stop trusting that URL.
Reconnect accounts to use a new URL. For requests it sends, OCC verifies
HTTPS, pins resolved addresses and rejects redirects. For MCP, OCC requires public
addresses for discovery, code exchange, its own renewals and authenticated tool listing.
With [OpenShell custody](credential-sources/openshell.md#oauth-accounts), the Gateway
sends renewals independently. Use trusted, direct endpoints that never redirect.
Select OCC custody if each renewal must enforce these transport checks.

## Connect an account

Open **Credentials → Create Credential Source**. Select a configured OAuth
Template, choose a compatible Client and sign in on the new tab. OCC lists
Clients that match the issuer exactly, allow the Template's token URL and meet
the availability, authentication and TokenService requirements.

For shared MCP Templates, review the selected servers. Each can receive the
same token with all granted scopes. A shared scope includes every server listing
it. OCC requests each scope once and sends one `resource` per server at
authorization, exchange and renewal. Multiple resources require OCC TokenService.
If renewal removes a server's original scope, OCC blocks discovery for that
server. Other servers with their original scopes remain available.

During the callback, TokenService creates the OAuth Source and stores the grant.
OCC generates the Source name. If setup stops, check for an [interrupted OpenShell enrollment](credential-sources/openshell.md#if-enrollment-stops).
Eligible Plugin selections can use a ready Source at Agent admission. See
[current support limits](credential-sources.md#implementation-status) for verified delivery paths.

Connect through the API in three steps.

1. In a signed-in browser, call `GET /namespaces/{namespaceId}/connection-templates`
   with Namespace `credential_source:create` permission. For manual OAuth plugin slots,
   supply `pluginId` and `slotId` to list manual Templates permitting at least one slot request.
   Unknown or ambiguous slots return no matches. A single parameter returns `400`.
   The selected TokenService Driver lists the Source types it can register in
   `sourceRegistrationTypes`. Without a TokenService, enrollment returns no choices.
   Unfiltered results can include static Templates. Only Installation administrators
   see JWT Bearer or Google workload identity Templates. The latter requires OCC TokenService.
   For browser OAuth, choose a Template with `current.oauthMetadata.redirectUri`.
2. List compatible clients with `GET /namespaces/{namespaceId}/connections/oauth-clients`
   and the `connectionTemplateId` query parameter. Send the chosen template and
   `oauthClientId` to `POST /namespaces/{namespaceId}/connections`. Send `current.version` as
   `expectedTemplateVersion` to use the settings you reviewed. OCC returns `409`
   if the version changed or you omit it for a shared MCP Template.
   Refresh the list and review the new settings. A manual
   Template with configured scopes uses the full list, so omit `selectedScopes`.
   For MCP, include each selected server's required scopes in `selectedScopes`.
   With no required or configured scopes, omit `selectedScopes` for provider
   defaults or specify your own. Open the returned
   `authorizationUrl` in the same browser and approve the request. Enrollment
   begins during the callback.
3. After the redirect, find the OAuth Source with
   `GET /namespaces/{namespaceId}/credential-sources`. Namespace read lists only
   Sources you can read. With exact Source read,
   `GET /namespaces/{namespaceId}/credential-sources/{credentialSourceId}`
   returns the consent version, Client, principal, requested and granted scopes
   and, for shared Templates, `consent.mcpServers`. TokenService renews with
   the original settings.

The native Namespace role API currently rejects `create` permissions. Installation
administrators can connect with the built-in administrator role. See
[Namespace role limits](../guides/topics/iam.md#let-a-person-run-an-existing-agent).

Restart consent after ten minutes, provider denial or a browser session change.
OCC consumes each code once.

With OCC custody, renewal retries failures before dispatch, including DNS and
TLS failures. If the provider rejects the Client secret, an administrator can
correct it to resume renewal.

Reconnect if the provider rejects the grant or OCC reports `refresh_outcome_unknown`.
An unknown outcome means the provider may have rotated the token. OCC stops
renewal because reusing the old token can invalidate the grant.

Disconnect the OAuth Source with the [Source DELETE operation](credential-sources.md#delete-a-source).
With OCC custody, OCC records the request and retires Proxy delivery copies
before TokenService removes the grant. With OpenShell custody, follow the
[account retirement steps](credential-sources/openshell.md#retire-an-account)
to stop local renewal and revoke the grant at the issuer.

## Reconnect an incompatible grant

The Sources list shows **Reconnect required** when `status.refresh.recoveryAction`
is `reauthorize`. You can still remove the Source. Check `status.refresh.failureCode`
for the reason.

One reason is `consent_upgrade_required`. This happens when the grant's original Template
version lacks callback configuration. Saving a new version leaves the original
grant unchanged.

When upgrading to explicit Client URL lists, restart pending Template consent
attempts. A Client with an empty `allowedTokenUrls` list needs a new registration.
OCC never infers permitted URLs from existing grants or newer Template settings.
Built-in Codex device login is unaffected.

OCC stops scheduling renewal for incompatible grants. It refuses forced renewal,
token access even before expiry and new Plugin selections. Already delivered
tokens can remain valid at the provider. Revoke them there if necessary.

1. Clear blocking references and [retire the affected Sources](credential-sources.md#delete-a-source).
2. Have an Installation administrator review and save the Template, register
   its callback and verify the Client's allowed URLs. To reuse the same Client
   ID with a new list, remove the old registration and register it again.
3. [Connect the account](#connect-an-account) and select the new Source wherever
   it is needed.
