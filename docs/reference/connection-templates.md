# Connection templates and OAuth clients

Installation administrators can create a Connection Template for the Installation or one Namespace. A template defines allowed destinations for a static credential or settings for OAuth authentication. Open **Credentials → Connection templates** to create, view, edit, or delete either kind.

For OAuth, create a Template and register a compatible OAuth client. The account
owner selects both when starting consent. A Namespace can use an Installation
client or a client registered for that Namespace with OCC TokenService.
If you selected the [OpenShell custody preview](credential-sources/openshell.md#oauth-accounts),
check its Namespace registration and consent limits first.

## Register a client

In **Credentials → Credential clients → Register client**, select **OAuth 2.0**.
Enter the availability, issuer, provider-issued client ID, authentication method
and at least one allowed HTTPS token URL (`allowedTokenUrls` in the API). Check
these URLs against the provider's instructions. OCC sends codes and refresh
tokens only to an exact entry, including the path and query. Use the URL as the
HTTP client sends it, with a lowercase host, no default port and no dot segments.
Each entry permits one URL. To change the list, retire dependent grants, remove
the Client and register it again. Secret rotation keeps the list.

For an MCP Template, use a method the issuer advertises. If metadata omits
that list, use `client_secret_basic`.

A public client uses `none`. For `client_secret_basic` or `client_secret_post`,
enter the write-only secret. The selected TokenService keeps the private value.
With OCC TokenService, an Installation administrator can register either Client kind for the Installation
or one Namespace. In the Console, choose **Availability**. With
`POST /credential-clients`, supply `kind: "oauth2"` or `kind: "github-app"` and the
fields for that kind. Include `allowedTokenUrls` for OAuth. Include `namespaceId` for a Namespace Client. Omit it for
Installation-wide use. The registration keeps that scope through rotation.
`GET /credential-clients` lists registered Clients.

Use **Rotate OAuth client secret** or
`POST /credential-clients/{credentialClientId}/rotate` to replace the secret for the
same client ID. Include `kind: "oauth2"` and the write-only `clientSecret` in the API
request. Later code exchanges and renewals use the new value. Before
retrying an operation with an unknown outcome, refresh the list. A pending
consent attempt or a Source that uses the client blocks its removal.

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

In **Credentials → Connection templates → Create connection template**, **Template availability** starts with the current readable Namespace. If there is none, choose availability before registering a client or saving the template. Choose **Installation-wide** to share the template across Namespaces. The authentication method (**Static Template** or **OAuth**) and availability are fixed after creation. Create a new template to change either.

Select **Static Template** under **Authentication method** to approve destinations for a credential that an operator supplies and replaces. Enter the **Template name**, choose availability, and add each allowed HTTP **Method**, **Host**, **Port**, and **Path** under **API destinations**. A terminal `/**` includes the path subtree. Choose **Create template**. The catalog shows the authentication method and current version. Choose **Edit** to rename the template or change destinations, then choose **Save changes**. A rename keeps the current version; changing destinations creates a new version. Static Templates do not use OAuth clients.

Each Installation starts with a **Google OAuth** starter and no registered client. Open **Edit**, review the endpoints and save the full configuration to approve it before consent. Bootstrap does not contact Google. Choose **Edit Google OAuth** and expand **API destinations** to review the Google Workspace plugin’s default hosts, ports and paths. For example, Calendar and Drive both use `www.googleapis.com:443`, with paths `/calendar/**` and `/drive/**`. Save edits to change these destinations or set a scope limit. Google connections request offline access for refresh after consent.

A new OAuth template starts with **No template limit** (`scopes: []`). Select **Limit to approved scopes** to restrict which scopes callers may request. The issuer can grant additional scopes; the Source records the actual grant. Refresh cannot add scopes. There is no scope-count limit. Required MCP scopes still apply at consent.

Use `POST /connection-templates` with one of these setup methods.

- With `mode: static`, supply 1 to 128 allowed HTTP destinations. Each row must contain an exact DNS host or private IPv4 address, port, path and uppercase HTTP method, for example `{"host":"service.example.test","port":443,"path":"/reports/**","method":"GET"}`. Use an absolute exact path or a terminal `/**` subtree. Dot segments and other wildcard forms are rejected. The Template stores no credential material and needs no OAuth client. API callers must use `static`. OCC rejects the former `static_bearer` spelling.
- With `mode: manual`, supply the issuer, OAuth URLs, scopes and a nonempty `destinations` array. Verify the issuer and authorization and token URLs against the provider's instructions before saving. OCC trusts the administrator's settings, including private HTTPS endpoints, and skips discovery. Each object has a host, port and path, for example `{"host":"mail.example.test","port":443,"path":"/inbox/**"}`. Each row describes an allowed destination. Eligible saved OAuth Sources can be selected for named Plugin accounts.
- With `mode: mcp_discovery`, preview metadata with `POST /connection-templates/discover`. Send the MCP server URL. When the resource advertises several issuers, select one and repeat discovery. The response includes the protected resource, advertised capabilities and scopes. Choose the scopes allowed for this template. OCC repeats discovery when saving, verifies the issuer's exact endpoints, and pins the selected issuer, resource and exact MCP server URL. Discovery can report a registration endpoint. Register the client separately.

Use `GET /connection-templates` to list templates and `GET /connection-templates/{connectionTemplateId}` to read one. Use `PATCH /connection-templates/{connectionTemplateId}` with the full configuration to change settings. A change creates an immutable version; changing only `displayName` renames the template without creating a version. Use `DELETE /connection-templates/{connectionTemplateId}` to remove it. These operations require Installation administration.

To remove a template in Console, select its trash icon, check the name and availability, then choose **Delete connection template**. An OAuth template may be saved before a client exists. Deleting an OAuth template leaves its clients registered.

An OAuth Source keeps the Template version and client selected at consent. Updating a Template does not change that grant or deliver it to an Agent. To use a different issuer or switch between manual and MCP setup, connect again. An MCP grant remains tied to its consented server and protected resource.

See the [API reference](api.md#connections) for request and response fields.

If a Client has an empty `allowedTokenUrls` list or the saved version is
unapproved, OCC cannot renew its grants. Saving a new version leaves existing
grants bound to the old settings. Retire those Sources. To reuse the same
Client ID, remove the old registration before registering its allowed URLs.
Review and save the Template, register the displayed callback and start consent
again. Previously issued access tokens may remain valid at the provider.

## Register the callback

Copy `current.redirectUri` from each approved OAuth Template and register that
exact URL with the provider. OCC needs its public origin configured to show the
URL. Register every callback the Client uses. If the provider permits only one,
use separate Clients. Each authorization server must accept only its own exact
callbacks across all registrations.

MCP Templates use `/oauth/callback` when verified metadata advertises the
`iss` response parameter. OCC requires the exact issuer on that path. All other
Templates use a path derived from the issuer, authorization URL and token URL.
On these paths, the provider may omit `iss`. OCC checks any returned issuer.
Changes to scopes alone preserve the path.

OCC checks the saved MCP issuer, authorization and token URLs, authentication method and issuer reporting against fresh metadata before code exchange. Renewal uses the
original approved token URL without discovery, even if the provider stops
advertising it. Retire affected grants promptly if you stop trusting that URL.
Reconnect accounts to use a new URL. For requests it sends, OCC verifies HTTPS,
pins resolved addresses and rejects redirects. MCP requires every address to be
public. In the [OpenShell preview](credential-sources/openshell.md#oauth-accounts),
the Gateway sends renewal requests directly.

## Connect an account

In the Console, open **Credentials → Create Credential Source**, select an approved OAuth Connection Template, choose a compatible Credential Client, and complete sign-in in the new tab. OCC lists Clients whose issuer matches exactly, whose allowed URLs include the Template's token URL, and whose availability and method are compatible with the Template and selected TokenService. OCC generates the Source name. If setup stops before the Source is ready, check for an [interrupted OpenShell enrollment](credential-sources/openshell.md#if-enrollment-stops).

OCC handles browser consent and the callback. After the code exchange, the selected TokenService creates an OAuth CredentialSource and takes custody of the grant. It renews the grant with the original client registration. Eligible Plugin selections can use the OAuth Source at Agent admission without a separate attachment. Live delivery has been verified for Slack OAuth MCP; see the [current support limits](credential-sources.md#implementation-status).

1. Use a signed-in browser session. List available templates at
   `GET /namespaces/{namespaceId}/connection-templates`. OCC requires
   `credential_source:create` for that Namespace. The list can include Static
   Templates. For OAuth consent, select a template whose `current.mode`
   is `manual` or `mcp_discovery` and whose `current.approved` is true.
2. List compatible clients with `GET /namespaces/{namespaceId}/connections/oauth-clients`
   and the `connectionTemplateId` query parameter. Send the chosen template and
   `oauthClientId` to `POST /namespaces/{namespaceId}/connections`. For a template with no configured scope list, supply optional `selectedScopes` or omit them to use provider defaults. A manual template with configured scopes uses the full list. For MCP, include every scope required by the resource and stay within any configured list. Open the returned
   `authorizationUrl` in the same browser and approve the request. The initial
   response has no Source ID. OCC begins enrollment during the callback.
3. After the redirect, find the OAuth Source with
   `GET /namespaces/{namespaceId}/credential-sources`. The list requires Namespace read and includes only Sources the caller can read. Use its ID with `GET /namespaces/{namespaceId}/credential-sources/{credentialSourceId}` to inspect all nonsecret OAuth metadata with exact Source read. The Source records the original consent version, client, principal, and requested and granted scopes. TokenService keeps the tokens private and uses the original consent settings for renewal.

The native Namespace role API currently rejects `create` permissions. Installation
administrators can connect with the built-in administrator role. See
[Namespace role limits](../guides/topics/iam.md#let-a-person-run-an-existing-agent).

A pending request expires after ten minutes. Restart consent if it expires,
the provider denies it, or the browser session changes. The server handles each
code once. If the provider rejects the client secret, an administrator can correct it and
the Token Service retries the same grant. If the provider rejects the user’s
refresh grant, the user reconnects.

Disconnect the OAuth Source with the [Source DELETE operation](credential-sources.md#delete-a-source).
With OCC custody, OCC records the request and retires Proxy delivery copies
before TokenService removes the grant. With OpenShell custody, follow the
[account retirement steps](credential-sources/openshell.md#retire-an-account)
to stop local renewal and revoke the grant at the issuer.
