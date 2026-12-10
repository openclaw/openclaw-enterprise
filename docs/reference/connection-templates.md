# Connection templates and OAuth clients

Installation administrators can create a Connection Template for the Installation or one Namespace. A template defines allowed destinations for a static credential or settings for OAuth authentication. Open **Credentials → Connection templates** to create, view, edit, or delete either kind.

For OAuth, [save the Template](#create-a-template) to get the [callback URL](#register-the-callback).
Register it with the provider, then register a compatible Client in OCC. The
account owner selects both at consent. A Namespace can use an Installation
Client or one registered for that Namespace.

## Register a client

Choose **Register client** in an OAuth template’s **Actions** column to use
its saved issuer and token URL. This works even when the template shows
**Setup required**. Before anyone signs in, finish the template setup and
[register the callback URL](#register-the-callback) with the provider.
Registration leaves the template unchanged. Other compatible templates can
use the same client.

To enter the settings yourself, open **Credentials → Credential clients →
Register client** and select **OAuth 2.0**.
Enter the availability, issuer, provider-issued client ID, authentication method
and at least one allowed HTTPS token URL (`allowedTokenUrls` in the API). Check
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

Choose **Availability** in the Console. For `POST /credential-clients`,
set `kind` to `oauth2` or `github-app`. OAuth requires `allowedTokenUrls`.
Include `namespaceId` for a Namespace Client or omit it for Installation
scope. Rotation preserves scope. List Clients with `GET /credential-clients`.

Use **Rotate OAuth client secret** or
`POST /credential-clients/{credentialClientId}/rotate` to replace the secret for the
same client ID. Include `kind: "oauth2"` and the write-only `clientSecret` in the API
request. Later code exchanges and renewals use the new value. Before
retrying an operation with an unknown outcome, refresh the list. A pending
consent attempt or a Source that uses the client blocks its removal. After deletion, the worker removes the private value and [records cleanup or a retry](../flows/connection-templates.md#2-register-and-maintain-a-credential-client).

Register [inference-only Entra Clients](credential-sources/openshell.md#inference-only-entra-clients) by API. They cannot rotate or authorize browser connections.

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
**Template availability** starts with the current readable Namespace. If there
is none, choose availability. Choose **Installation-wide** to share across
Namespaces. The authentication method (**Static Template** or **OAuth**) and
availability are fixed after creation.

Select **Static Template** for a credential an operator supplies and replaces.
Enter the **Template name** and add each allowed **Method**, **Host**, **Port**
and **Path** under **API destinations**. A terminal `/**` includes the path
subtree. Choose **Create template**. Use **Edit** and **Save changes** to
rename the Template or change destinations. Static Templates need no Client.

Each Installation starts with a **Google OAuth** starter and no registered Client.
OCC does not contact Google during setup. Choose **Edit Google OAuth**, review the
provider settings and expand **API destinations**. For example, Calendar and
Drive both use `www.googleapis.com:443`, with paths `/calendar/**` and
`/drive/**`. Save the full settings before connecting an account. Google
connections request offline access for refresh after consent.

In the Console editor for a manual OAuth template, each **API destinations** row includes HTTP method checkboxes (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`). Leaving all methods unchecked on a row allows every method the plugin declares for that destination, including writes. Attaching a credential without a plugin requires explicit methods on every row. The catalog summarizes configured methods, **Plugin-only**, or **Not direct** when only some destinations have methods. Entering `github.com` or `api.github.com` shows a non-blocking hint recommending GitHub App Repository Access for repository workflows.

For manual OAuth, **Scope selection** controls each new connection.

- **Use fixed scopes** requests every entry in **Requested scopes**.
  The account owner cannot change the list at sign-in.
- **Choose when connecting** (default, `scopes: []`) lets the account owner enter
  **Additional scopes**. A blank field omits `scope` and uses provider defaults.

For MCP, **OAuth scope limit** lets you restrict the account owner's choices
to **Allowed OAuth scopes**. Every request must include the scopes the server
requires, even with **No template limit**.

There is no scope-count limit. The issuer can grant additional scopes.
The Source records the actual grant. Refresh cannot add scopes.

Create a Template with `POST /connection-templates`. Choose a setup method.

- With `mode: static`, supply 1 to 128 allowed HTTP destinations. Each row needs
  an exact DNS host or private IPv4 address, port, absolute path and uppercase
  method, such as `{"host":"service.example.test","port":443,"path":"/reports/**","method":"GET"}`.
  A path cannot contain a query; each destination allows its method and path with
  any query string, so approve a path only if every query on it is acceptable.
  OCC rejects dot segments and wildcards other than a terminal `/**`. API callers must
  use `static`; OCC rejects `static_bearer`.
- With `mode: manual`, enter the **Issuer URL**, **Authorization URL**, **Token URL**
  and optional **Revocation URL** from the provider. Verify each URL before
  saving. OCC uses the URLs you supply, which can include private HTTPS endpoints.
  Supply scopes and a nonempty `destinations` array. Each entry needs a host, port and path,
  such as `{"host":"mail.example.test","port":443,"path":"/inbox/**"}`.
  An optional `methods` list limits each destination to `GET`, `POST`, `PUT`,
  `PATCH`, `DELETE` and `HEAD`; omitting `methods` keeps all methods allowed, and
  an update replaces the full list. For [direct Agent attachment](credential-sources.md#bind-a-source-to-an-agent),
  every destination needs a DNS hostname, port `443`, a canonical path and an
  explicit method list; Templates without `methods` remain Plugin-only.
  Only manual settings accept `useSharedCallback`. It defaults to `false`.
  Check [the provider requirements](#register-the-callback) before enabling it.
- With `mode: mcp_discovery`, preview metadata with
  `POST /connection-templates/discover`. Send the MCP server URL. When the
  resource advertises several issuers, select one and repeat discovery. Review
  the protected resource, capabilities and scopes. Save the server URL,
  selected issuer and allowed scopes. OCC repeats discovery, verifies the
  issuer's endpoints and records the issuer, resource and exact server URL.
  Register the Client separately even if discovery reports a registration endpoint.

OpenShell normally includes HEAD in a GET rule. For a GET-only Plugin credential
route, OCC adds an explicit HEAD denial and checks the effective policy. You can
limit the Template to GET. A Template cannot add a method to the Plugin's
reviewed requests.

Use `GET /connection-templates` to list Templates and
`GET /connection-templates/{connectionTemplateId}` to read one. Use
`PATCH /connection-templates/{connectionTemplateId}` with the full settings
to change them. A settings change creates an immutable version. Include
`useSharedCallback: true` on each full manual update if you want to keep
sharing. Sending only `displayName` renames the Template and preserves the
version.

To remove a Template, select its trash icon, check the name and availability,
then choose **Delete connection template**. The API equivalent is
`DELETE /connection-templates/{connectionTemplateId}`. Deleting a Template
leaves its Clients registered. Template administration requires Installation
administrator access.

An OAuth Source keeps the Template version and Client selected at consent.
New Agent deployments check the current destinations. To use a different issuer
or switch between manual and MCP setup, connect again. An MCP grant remains tied
to its consented server and protected resource.

See the [API reference](api.md#connections) for request and response fields.

## Register the callback

Open the saved OAuth Template and copy its **Callback URL** (`current.redirectUri`).
Register that exact URL as an authorized redirect URI with the provider. Register
each URL the Client uses. If the provider allows only one, use separate Clients.

If the URL is missing, check the Template catalog.

- **Setup required** means the current version needs provider settings
  (`current.configured: false`). Review and save the full settings. This
  applies to starters and Templates that predate callback configuration. A
  rename alone leaves setup incomplete.
- **Public origin required** means `current.configured` is true. Ask the
  Installation operator to set the [public origin](settings/production.md#required-production-controller-environment)
  (`OCC_AUTH_BASE_URL` in production), then reopen the Template.

For manual OAuth, leave **Use shared callback URL** off unless the provider
returns the exact **Issuer URL** in the `iss` parameter on **every** authorization
response, including errors and denied requests. For MCP, OCC chooses automatically
when saving. It uses the shared URL only when verified issuer metadata reports
`authorization_response_iss_parameter_supported: true`.

| Saved OAuth setting                | Callback path          | What OCC accepts                                                           |
| ---------------------------------- | ---------------------- | -------------------------------------------------------------------------- |
| `current.useSharedCallback: false` | `/oauth/callback/<id>` | The provider can omit `iss`. If present, it must match the issuer exactly. |
| `current.useSharedCallback: true`  | `/oauth/callback`      | Every response must include the exact issuer in `iss`.                     |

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

During the callback, TokenService creates the OAuth Source and stores the grant.
OCC generates the Source name. If setup stops, check for an [interrupted OpenShell enrollment](credential-sources/openshell.md#if-enrollment-stops).
Eligible Plugin selections can use a ready Source at Agent admission. See
[current support limits](credential-sources.md#implementation-status) for verified delivery paths.

Connect through the API in three steps.

1. In a signed-in browser, call `GET /namespaces/{namespaceId}/connection-templates`
   with Namespace `credential_source:create` permission. For manual OAuth plugin slots,
   supply `pluginId` and `slotId` to list manual Templates permitting at least one slot request.
   Unknown or ambiguous slots return no matches. A single parameter returns `400`.
   Unfiltered results can include Static Templates. For OAuth, choose a configured
   `manual` or `mcp_discovery` Template with `current.redirectUri`.
2. List compatible clients with `GET /namespaces/{namespaceId}/connections/oauth-clients`
   and the `connectionTemplateId` query parameter. Send the chosen template and
   `oauthClientId` to `POST /namespaces/{namespaceId}/connections`. To start
   consent only with the settings you reviewed, send `current.version` as
   `expectedTemplateVersion`. If the version changed, OCC returns `409`.
   Refresh the list and review the new settings. A manual
   Template with configured scopes uses the full list, so omit `selectedScopes`.
   For MCP, send `selectedScopes` with every required scope and stay within
   any configured list. If there are no required or configured scopes, omit
   `selectedScopes` for provider defaults or specify your own. Open the returned
   `authorizationUrl` in the same browser and approve the request. The initial
   response has no Source ID. OCC begins enrollment during the callback.
3. After the redirect, find the OAuth Source with
   `GET /namespaces/{namespaceId}/credential-sources`. The list requires Namespace read and includes only Sources the caller can read. Use its ID with `GET /namespaces/{namespaceId}/credential-sources/{credentialSourceId}` to inspect all nonsecret OAuth metadata with exact Source read. The Source records the original consent version, client, principal, and requested and granted scopes. TokenService keeps the tokens private and uses the original consent settings for renewal.

The native Namespace role API currently rejects `create` permissions. Installation
administrators can connect with the built-in administrator role. See
[Namespace role limits](../guides/topics/iam.md#let-a-person-run-an-existing-agent).

A pending request expires after ten minutes. Restart consent if it expires,
the provider denies it, or the browser session changes. The server handles each
code once.

When OCC stores the grant, it automatically retries failures that occur before
it can send the refresh token, such as DNS or TLS connection failures. If the
provider rejects the Client secret, an administrator can correct it so renewal
can resume.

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
