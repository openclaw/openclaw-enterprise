---
created: "2026-11-04"
updated: "2026-12-19"
last_updated_session: "authoring-run/35fe3122-6830-408c-9eb9-d9a545308359"
---

# How OCC saves a connection template

## Overview

OCC saves Templates and handles OAuth consent. TokenService stores and renews OAuth grants.

## Entry Points

- Installation administrators manage templates under **Credentials → Connection templates** or through the API. `apps/controller/src/console/connection-templates.mts:renderConnectionTemplates` and `apps/controller/src/http/connection-templates.ts:connectionTemplateHandlers`
- Users with Namespace `credential_source:create` start OAuth consent. The provider redirects to the saved callback. `packages/occ/src/oauth-consent.ts:startNamespaceConnection`

## Flow

### Template and client setup

```mermaid
graph TD
  Admin["Administrator"] -->|Static or Google workload identity destinations| Version["OCC saves the template version"]
  Admin -->|Manual OAuth settings| Version
  Admin -->|MCP server URLs| Discovery["OCC verifies each server"]
  Discovery --> Version
  Version --> Saved["OCC returns the saved version"]
  Admin -->|Confidential or signing client| Reserve["OCC reserves the Client and its store"]
  Reserve --> Secret["TokenService stores its secret"]
  Admin -->|Public client| Publish["OCC publishes the client registration"]
  Secret -->|Commit receipt| Publish
  Secret -->|Publication fails| Recover["Worker checks the hidden reservation"]
  Recover -->|Failed registration in a deleting Namespace| Teardown["Confirm removal of the original store"]
  Publish -->|Delete unused public client| Removed["OCC removes the registration and audits success"]
  Publish -->|Retire client with a secret| Cleanup["Worker removes its private value"]
  Cleanup -->|Removal fails| Retry["OCC schedules and audits a retry"]
  Cleanup -->|Removal succeeds| Removed
```

### Consent and token custody

```mermaid
graph TD
  Start["Person selects template, client and scopes"] --> Attempt["OCC records template version and scopes"]
  Attempt --> Provider["Provider asks for consent"]
  Provider -->|Authorization code| Callback["OCC consumes the attempt and exchanges the code"]
  Callback --> Custody["TokenService creates the OAuth Source and stores the grant"]
  Custody --> IAM["OCC grants creator access and audits completion"]
  IAM -->|Renewal due| Renew["TokenService refreshes with original consent"]
```

## Execution Trace

### 1. Save the template version

`apps/controller/src/console/connection-templates.mts:openConnectionTemplateEditor`, `packages/occ/src/connection-administration.ts:createConnectionTemplate`, `packages/occ/src/connection-administration.ts:updateConnectionTemplate`, `packages/occ/src/state/postgres-connection-templates.ts:postgresConnectionTemplates`, and `apps/controller/src/connections/mcp-discovery.ts:discoverMcpAuthorization`

Administrators can import JSON in Credentials or the Agent editor.
`apps/controller/src/console/agents/plugin-connection.mts:pluginConnectionControl`
offers examples. For matching issuers and server URLs,
`apps/controller/src/console/mcp-template-editor.mts:appendSetupSteps` shows links from
the bundled plugin, not imported JSON. For [Google Workspace](../../apps/controller/plugins/oce-google-workspace/README.md),
it builds the API link from selected servers and lists distinct scopes for Data Access.
OCC checks Installation administration and Namespace access on save.

OCC fixes the Template's `mode` and OAuth grant type at creation.
Versions store destinations and OAuth settings. JWT Bearer saves the token URL,
audience, subject mode, scope placement and scopes without a callback or consent.

For static keys and Google workload identity,
`packages/occ/src/state/postgres-connection-templates.ts:insertVersion` stores
one request per method. `explicitVersionFromRow` groups methods by host, port
and path. Renaming or reordering preserves the version. [Audit delivery](audit-ledger.md) follows commit.

Manual browser OAuth uses administrator-supplied HTTPS endpoints.
**Use shared callback URL** defaults off and requires the exact `iss` on every response, including errors.
The editor omits `methods` for unchecked destinations and recommends
GitHub App Repository Access for `github.com` and `api.github.com`.

MCP discovery pins HTTPS requests to public addresses. `issuerDiscoveryUrl`
ignores a trailing slash on the root URL. OCC verifies the exact issuer on save.
A shared callback requires verified `authorization_response_iss_parameter_supported: true`.

Administrators approve the servers that can receive one token.
`packages/occ/src/connection-administration.ts:sharedMcpTemplate` discovers
each server, checks its advertised scopes and requires matching OAuth settings.
OCC records each URL, resource, allowed and required scopes, then combines
the allowed scopes without duplicates.

`packages/occ/src/oauth-template.ts:connectionCallbackPath` uses
`/oauth/callback` when the version's effective `useSharedCallback` is true.
Otherwise it hashes the exact issuer, authorization URL and token URL into a
distinct path. OCC rejects collisions between different endpoint combinations.

`apps/controller/src/http/connection-templates.ts:withConnectionCallback`
returns `current.oauthMetadata.redirectUri` for configured browser OAuth versions with a public
origin. For **Setup required**, review and save the Template. For
**Public origin required**, configure the origin. Check uncertain saves in the catalog.

<a id="2-register-and-maintain-the-oauth-client"></a>

### 2. Register and maintain a credential client

For JWT Bearer, OCC locks the Template and checks the version and subject
before reserving the key. PostgreSQL saves that version with the signing Client.
Edits cannot expand access. The Worker can still locate orphaned keys after Template deletion.

For browser OAuth, **Register client** copies the issuer and token URL, even before setup.
**Credential clients** accepts both directly. Registration omits the Template ID.

`packages/occ/src/credential-client-administration.ts:createCredentialClient` and `packages/occ/src/state/postgres-credential-clients.ts:postgresCredentialClients`

HTTP handlers call `createCredentialClient` and `rotateCredentialClient` with audit events.
Both reject calls inside `OpenClawController.transact`, including inherited transactions, before private writes.
A rotation request event does not prove success. `deleteCredentialClient` can run
in a transaction because the Worker handles cleanup.

OCC saves the Client scope and approved HTTPS token URLs. Public OAuth Clients
need only metadata. For secrets, OCC reserves the Client ID, TokenService instance
and external store ID if applicable. OCC locks the reservation, requests one write and
publishes the Client with the receipt. Listings omit private references.
Rotation and retirement use the original object.

The OCC Driver derives the address. OpenShell verifies each write response
and records the Secret ID at registration.

Confidential OAuth code exchange and refresh use the current secret. The GitHub issuer
checks the Client's scope against the Source's Namespace before it reads the
current signing key.

`packages/occ/src/credential-client-cleanup.ts:createCredentialClientCleanup`
distinguishes failed registrations from retirements. Pending consent, an Agent
repository selection or a Source can block retirement.

After registration fails, OCC can release the reservation if no write started.
Otherwise the Worker retries cleanup at the reserved address. OCC records
each orphan's immutable ID before deletion so the Worker can verify removal
after a lost reply. With receipts, OCC retains reservations for possible late writes.

During authorized Namespace deletion,
`packages/occ/src/namespace-operations.ts:checkNamespaceDeletion` can transfer
unreferenced failed registrations with known stores to teardown, blocking
publication and normal cleanup.
`packages/occ/src/namespace-lifecycle.ts:reconcileNamespaceLifecycle` checks
for orphans before participant cleanup. OCC waits for confirmed store removal
before releasing the reservation.

OCC records `openclaw.credential_clients.cleanup` with `credentialClientId`:
`failure` schedules another attempt in 60 seconds; `success` confirms deletion.
Hidden registrations lack requester identity, so the actor remains unresolved.

### 3. Authorize the account in the browser

`packages/occ/src/oauth-consent.ts:listUsableConnectionTemplates`, `packages/occ/src/oauth-consent.ts:startNamespaceConnection`, and `packages/occ/src/browser-authorization.ts:startBrowserAuthorization`

OCC checks `credential_source:create` before listing Templates. A missing Namespace
returns `404` to authorized callers. Consent requires a public origin. Client
listing and consent require a configured Template, matching issuer and Client
approval for the token URL. OCC checks availability, authentication method and
TokenService ownership. Before consent and exchange, OCC verifies that IAM
can grant the creator read and operate access to the new Source.

`packages/occ/src/credential-client-administration.ts:supportsClientRegistration`
checks the scope for the Client's authentication method. Both Drivers accept
public Clients from the Installation or the destination Namespace. OpenShell
accepts confidential Clients only in that Namespace with operator credentials.

`apps/controller/src/console/credential-consent.mts:scopeChoices` lists shared
scopes once and updates recipients on selection. OCC locks shared Templates
and returns `409` for stale or missing `expectedTemplateVersion`.
`packages/occ/src/oauth-template.ts:selectedMcpServers` includes every server
listing a selected scope. OCC enforces required scopes and rejects multiple
recipients with native OpenShell custody.

OCC saves the Client, Template version, state hash, callback URL, browser session,
principal, scopes and Proof Key for Code Exchange (PKCE) verifier in an
`oauth_connection` row in `occ.authentication_states`. The provider receives
state, the PKCE challenge and each selected MCP resource. OCC omits `scope` for provider defaults. The Worker
removes expired attempts. Device login uses a separate lifecycle in the same store.

### 4. Exchange the code and save the account

`packages/occ/src/oauth-consent.ts:completeNamespaceConnection` and `apps/controller/src/drivers/token-service/occ/driver.ts:createSource`

OCC consumes the attempt once, verifies the person's session and authority,
and checks the saved callback origin and path. A returned `iss` must match the saved
issuer exactly. The shared callback requires it even for errors.

Before reading the current secret, OCC rechecks the Client against the original
Template version and verifies MCP issuer metadata, including issuer reporting.
It sends the code, verifier, saved redirect URI and selected MCP resources
only to the allowed token URL. A timeout requires a new attempt.

OCC records requested and granted scopes separately. If the provider omits
`scope`, OCC uses the requested set. For shared grants, a different set fails
with `grant_scope_mismatch` before Source creation. Refresh cannot add scopes.

After exchange, OCC sends the grant and consent details to the selected
TokenService. A Driver may create a ready Source or return one in `registering`.
In `packages/occ/src/oauth-consent.ts:publishOAuthSource`, OCC publishes a
registering Source in the transaction that grants creator access and records
completion. A Source left in `registering` cannot supply credentials. See
[Source recovery](../reference/credential-sources.md#read-and-list-sources).

### 5. Renew the grant

`apps/controller/src/composition/token-service.ts:scheduleTokenServiceMaintenance` and `apps/controller/src/backends/token-service/oauth-connection.ts:renew`

With [OpenShell custody](../reference/credential-sources/openshell.md#oauth-accounts),
the Gateway resolves the host and renews Providers using the saved token URL,
Client and MCP resource when applicable. Use a trusted endpoint that preserves
the account and scopes without redirects. On `reauthorize`, OCC stops deployment
and requests reconnection.

With OCC custody, the API checks due Sources every five seconds and on authorized
reads. The Worker uses a current token or retries deployment after renewal.
`packages/occ/src/oauth-consent.ts:resolveConnectionClient` uses the original
Template version and requested scopes to restore the resources. The original
Client must still allow the saved token URL. OCC pins HTTPS addresses, requires
public MCP addresses and rejects redirects. A separate five-minute deadline
lets Vault save a rotated grant even if the caller disconnects.

TokenService saves the next renewal and any narrower scopes. Maintenance can
retry a current access token without another exchange.

During delivery, `RenewableAccessTokens.resolve` records narrower MCP scopes
before returning the token for use. The retry schedule stays unchanged.
`packages/occ/src/plugin-discovery.ts:validateCurrent` rechecks the selected
server before each request and before returning tools. Other servers can lose
access independently.

- **Failed delivery.** For [Box](strands-box-companion.md#renewal-after-release),
  TokenService schedules retry before dispatch. A missed copy survives restart
  without delaying renewal. For shared Providers, a failed notification can
  make an unacknowledged schedule due. If the scheduled version changed,
  TokenService first verifies the failure still applies.
- **Concurrent renewal.** TokenService rereads the grant under lock. For a
  different ready version it preserves the scheduled version.
  Pending delivery can advance a later check to renewal time. Stopped, due
  and earlier checks stay unchanged.
- **Codex refresh token rotation.** When only the refresh token changes, a read
  skips notification. Under lock, TokenService preserves outstanding retries
  or advances the schedule after acknowledgment.

If rotation leaves no usable access token, TokenService schedules another
attempt. The old timer can remain if that write fails and nobody reads the grant.

The upgrade to explicit Client URLs expires older Template consent attempts.
It leaves prior versions unconfigured and prior Client lists empty. In
`apps/controller/src/backends/token-service/oauth-connection.ts:activeCustody`,
a grant tied to an unconfigured version requires new consent. The upgrade
clears its renewal schedule. OCC refuses resolution even before expiry.
[Retire the Source and reconnect](../reference/connection-templates.md#reconnect-an-incompatible-grant)
if refresh reports `consent_upgrade_required`.

Built-in Codex device login uses no Connection Template. See the [Credential source lifecycle](credential-source-lifecycle.md#1-register-a-source).

## Debugging and Verification

- For a hidden Client, follow [registration recovery](../reference/connection-templates.md#recover-an-interrupted-client-registration). The PostgreSQL cases in `tests/integration/postgres-connection-templates.test.ts` exercise publication, concurrent deletion and a blocked handoff. They do not verify a remote Gateway.

- For `cannot run in a controller transaction`, run registration or rotation outside the transaction.
- For `unknown_session`, restart consent in the original signed-in browser. OCC rejects expired and consumed attempts.
- For `issuer_required` or `issuer_mismatch`, check the issuer on success and error responses. If a manual provider omits `iss`, disable sharing, register the displayed URL and restart consent.
- For `callback_mismatch`, compare the returned origin and path with the original callback. Edits can change `current.oauthMetadata.redirectUri`.
- For `client_refused`, check the Client registration and secret. [Reconnect](../reference/connection-templates.md) if the provider refused the refresh grant.

## Related docs

- [Manage credentials in the Console](../guides/console/secrets.md)
- [Connection templates and OAuth clients](../reference/connection-templates.md)
- [Secret storage and delivery](secret-storage-and-delivery.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-19 01:10: Trace signing Client registration. (authoring-run/35fe3122-6830-408c-9eb9-d9a545308359 - 76083256688e852bcd9614bce41937b81fa4b0eb)
- 2026-12-19 01:10: Distinguish service accounts from browser consent. (authoring-run/3b6b9e1d-db42-46ee-ad6b-bf59bc59c0a3 - 44ff54c46712b3cc24c8433443273515e0aa49f0)
- 2026-12-18 23:26: Store mode on the Template. (authoring-run/f8ccd666-2056-46cb-aa2c-6f9b7f68eaed - 210a6aace3a652e305bf7525f329b547b9c99521)
- 2026-12-18 22:48: Share explicit methods between static and Google workload identity Templates. (authoring-run/caa935ab-d702-49a4-b00e-0fbe8b0dc7b4 - e8697cb92a6973e535dd6bb9cf9f3caad671cd3e)

- 2026-12-18 21:34: Group methods per destination and separate authentication. (authoring-run/fa5d79c0-56ca-4b4f-98bb-c9d3f9105bf0 - 3ddcd2cebb899f4b640fde06ec3395951ff617d4)

- 2026-12-15 17:58: Trace plugin setup links and the selected scopes in the editor. (authoring-run/df3cac5a-25b8-44d3-9cea-a76c5f7dc454 - 0bc2963ac36ec8847225e4e50ec69555c5ad2e25)
- 2026-12-15 01:58: Trace administrator approval of shared MCP recipients. (authoring-run/77f9e691-cdd6-441f-8d33-af795435c9dc - 2afc4f3ee134c051a1d7fbcc2811b40749b65bfd)
- 2026-12-11 18:41: Trace the API setup link for selected servers. (authoring-run/23c6d837-60b1-4ade-a84d-dc89feef4eb5 - 9950f18a514183f86f12e1792258f0ce08e661f4)
- 2026-12-11 04:28: Trace consent recipients and discovery during a scope reduction. (authoring-run/dac6ee46-06c9-46e9-b7e0-f8965744bcac - 89a1ae66a284cf3346f02087f4c2feddc2176097)
- 2026-12-11 01:44: Use OpenShell write responses for Client registration and rotation. (authoring-run/ec034774-297a-408d-afc7-f574ad81d74a - 3db1e6e04ed8b4e1f3d4792da295e3f191b3504e)
- 2026-12-11 01:01: Trace shared MCP scopes and resources through consent and renewal. (authoring-run/f8750648-02c7-4135-b84b-00fdd1f617b4 - 3db1e6e04ed8b4e1f3d4792da295e3f191b3504e)
- 2026-12-10 18:29: Trace MCP issuer selection with a root slash. (authoring-run/21581619-eae0-4cc0-9734-97d4deb150a1 - 5a7de3d4a73941fc5d4f25bc48d250735fd1c230)
- 2026-12-10 08:01: Trace imported and bundled settings. (authoring-run/e28e48ab-583c-41ce-9204-96b10b5e38a1 - bdfe8652cc0d0063b8ab9026ea6829c671d3a5ee)
- 2026-12-09 18:34: Check the selected Template version before consent. (authoring-run/a02ece65-fb84-45f6-94ab-fc3875e572f4 - 2c527f8dfbe7a318c16b8a031f32342ed48ed23c)
- 2026-12-08 17:45: Explain renewal through the Vault Driver. (authoring-run/86d44b1e-e8eb-4c0c-806f-0b5e801ad8a0 - 77476ac691a0059d03f5fec824488fc5c2903ba1)

- 2026-12-08 07:21: Distinguish retry after a missed Box copy from shared Provider delivery. (authoring-run/c68d22f9-b64d-4dbc-bf14-56511feb3960 - 37e6be8bc12ee7a0f2747a643ba5dfb2253ac401)
- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)

- 2026-12-04 20:20: Trace public registration scopes and native MCP renewal. (authoring-run/83ecb358-e9fb-4d87-b74e-8aec66c87579 - c9faf773b2bb8e5e0cf24782d68a3a600fc34725)
- 2026-12-03 23:10: Explain how an OAuth template can supply client settings before its callback is available. (authoring-run/d415ceae-cc0d-4b2f-b61d-4264b8983719 - ebbe548d4d22620251cc2ed45d4e88c20ab607df)

- 2026-12-03 20:43: Move OAuth client registration to the saved template row. (authoring-run/d415ceae-cc0d-4b2f-b61d-4264b8983719 - b206e5f876e875be91186b0f9afd6b0134dcb260)

- 2026-12-03 05:08: Shorten the template and client setup trace. (authoring-run/d2fa93b2-ea46-4229-a35b-9e2937bedc9f - 7059d4f6eb5f5099bcab798e863b2bbb54b1fd0d)

- 2026-12-03 05:03: Clarify OAuth reconnection and delivery retries. (authoring-run/3c595752-54df-4ae2-8828-c40466c44d11 - 21a8d38bf0cf0df23bfad1b2b396065d18fb9e0c)

- 2026-12-03 02:03: Preserve an outstanding delivery retry when a partial Codex refresh keeps the access version. (authoring-run/9ef41e15-9fb8-4c21-a0c9-3771d825aa89 - 1a4bf83ed2bee237793fbfb3d05605b07b5f2177)

- 2026-12-02 22:13: Keep notification retry timing in the flow for pinned OAuth endpoints. (authoring-run/c66b80f9-a0a6-4d09-ae75-e572429c5efc - 84dfc8dd848e39632467ca71434b1c2e8df61fe4)

- 2026-12-02 20:17: Distinguish OCC renewal from delegated Gateway renewal. (authoring-run/10348763-bd20-43ed-ac7e-d8ff4c10794e - 24a00d77e7b6e77d7da2dfe4e9ba7b58c8e66a39)

- 2026-12-02 20:17: Explain when consent publishes an OAuth Source and how to recover an interrupted enrollment. (authoring-run/10348763-bd20-43ed-ac7e-d8ff4c10794e - 3d5ebad2b1888b941421eb4d0d415f5d300dc75d)

- 2026-12-02 10:01: Check renewal eligibility before offering a Client for consent. (authoring-run/1779993d-46f4-4d7f-bd0c-b44114a21016 - 2061d9d86fcebc07a56e31a4e4073f6de1c69764)

- 2026-12-02 20:11: Trace the saved manual or MCP callback choice, issuer checks and recovery for incompatible grants. (authoring-run/ecafa18f-a2df-4c9d-aa4b-9563056aed3f - dfa0303238612a9caf9003967edafe0e67b8758c)

- 2026-12-02 19:48: Keep a stopped renewal timer unchanged when an older delivery fails. (authoring-run/22904710-f87c-4cb8-a329-53f9642d5191 - e25bf9d72cf39f6b17b46c7bcc07db55cefb5f63)

- 2026-12-02 10:49: Explain OAuth delivery retries and when an older renewal can bring the next check forward. (authoring-run/0672e1f6-c872-4c01-a124-da91a1614577 - 0e805602e35c34c48b092dd3b08e42e9667ca0ac)

- 2026-12-02 09:51: Trace Client token URLs, version-specific callbacks and renewal. (authoring-run/1e4fdc68-d10b-4842-821e-f7d6bcbed327 - 9ce4275d1a98855b34aa73e288adbf80b8f3fa3a)

- 2026-12-02 09:50: Trace private Client receipts, Worker retries and Namespace teardown. (authoring-run/a6dbdebd-0031-42ac-9f47-54dc40162d1d - 81550dd77eb887931d09ffeef4ba81d0965b437c)

- 2026-12-02 09:27: Use Static Template and `mode: static` for credentials that an operator supplies. (authoring-run/ebdb9166-ab24-4ed8-985c-14955ce8f653 - 0817674ef5fb62ca19731f4908a84bf5d394abef)
- 2026-12-01 20:11: Preserve the independent OAuth renewal lifetime through private Vault custody. (authoring-run/23d3a0b4-8420-4888-81da-1f9856a75266 - 1a2fb2002e499d676499fc70734660b225f93896)

- 2026-11-26 07:39: Trace cleanup evidence in the Credential Client module. (authoring-run/c14b7752-dc1d-449e-9cee-f248859972e8 - c539b52fcf87521d5d18b5bf7ae513c330a1d07c)

- 2026-11-25 14:46: Point Credential Client administration to its own module. (authoring-run/2ae72e91-8611-461a-b01f-65bf8fc3e7a1 - 407247469c435c400c2bf7af763ec69cfebb6b53)

- 2026-11-24 19:38: Record credential client cleanup and retry outcomes. (authoring-run/12bc1c8a-eaac-4de8-a731-f7638d71ab6b - 0865cc4ce1d9308ad66fbb5877dfb57186457e2e)

- 2026-11-24 11:56: Record the OAuth maintenance interval and on-demand renewal. (authoring-run/12723449-2a3d-4726-9b6e-1901a7a00090 - b49a9c6cface9c77134d4e83674c003138169c68)

- 2026-11-24 05:38: Explain initial issuer-granted scopes and the refresh ceiling. (authoring-run/7f8ae4d2-1a92-4690-b4a9-d6e3f0ceb3d8 - 1b597e9758cee83e2a084d5a54d81c6a5be088d3)

- 2026-11-24 10:41: Link built-in Codex device login to its Source lifecycle owner. (authoring-run/327102e0-6dec-42cc-b735-3c5cfe2874d3 - 219356409a900924f407bb247b6bc064710a218a)

- 2026-11-24 08:50: Check the Namespace and IAM grant support, and write the initial OAuth grant directly. (authoring-run/92d52f30-0721-45fb-aa04-3c474de214cf - 0829d4c18d640e890dd3b17e6cf9a3156a1c217b)

- 2026-11-23 13:30: Replace provisional and saved connections with consent state followed by TokenService-owned OAuth Source registration. (authoring-run/447bea0a-5c7e-477e-9924-ad4cdb7ab35a - d00c725c9c752dee95ffb33bd0395fa5d49e6929)

- 2026-11-22 22:35: Trace static Bearer template management through the generic Console and distinguish OAuth-only client registration. (authoring-run/f81c2ba5-1907-4d22-af81-7eafc3d4e151 - 307773df82de054c2ef7a72be3ede9aaab4080d9)

- 2026-11-21 11:44: Preserve static template validation and OAuth execution pointers after the OCC source split. (authoring-run/34c4b97f-1b59-4420-b3ea-c99b21a248e6 - 39556366f21c4825cdf38ad5b53c03d2ad03eb3a)

- 2026-11-20 16:39: Update saved OAuth connection source pointers. (authoring-run/92b9e71c-fcf2-4b55-a170-1245c26d4e28 - 23055316abb1c680cb1f72ca8a09109db373519e)

- 2026-11-20 16:11: Update source pointers for template and OAuth client administration. (authoring-run/135d41a4-0e5d-46a5-afef-5acb8bab4332 - 492a10a2cd415407677f9abca62da3d415f41fae)

- 2026-11-20 07:01: Trace static Bearer template validation and shared version persistence in the accompanying change. (authoring-run/ff867cfa-69cc-468f-b5a3-e306c1377db2 - 0ac6f863218c79c2c4143d552a0207a24d20f604)

- 2026-11-18 16:20: Trace browser consent and expiry through shared OCC authentication state in the accompanying change. (authoring-run/0e501248-a309-4913-b4df-122e4c3783c2 - 5dfbd6c1db67024917c79790ee7b6155e6f753e1)

- 2026-11-12 05:05: Record the callback audit authorization from the consumed Namespace. (authoring-run/4ce62d56-3932-48c4-8c2e-df863a7979cd - 31a99b1bc02340887cc875094b85ce5fa369cdf5)

- 2026-11-05 23:59: Document independent client mutations and structure the existing flow. (authoring-run/12b5a135-b3b1-4d2e-bd32-259e373e9abe - e9cce241a2776521b745c22cd336cdb112444afb)

- 2026-11-05 21:47: Traced administrator setup, OCC browser consent and Token Service custody with the accompanying ownership change. (codex/01a1aad6-adec-7fa0-802a-50b5e0486319 - d32f76579)
