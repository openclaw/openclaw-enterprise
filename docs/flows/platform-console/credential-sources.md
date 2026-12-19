---
created: 2026-11-25
updated: "2026-12-19"
last_updated_session: "authoring-run/c3d1cf4f-36a7-42ff-8489-d9f93bdd4c0f"
---

# Console Credential Source discovery and creation

## Overview

Credentials lists readable Credential Sources in the selected Namespace. A user selects a built-in preset or available Connection Template to create a Source. Browser OAuth requires sign-in. Service accounts use a signing Client or Google workload identity. This flow ends at a confirmed Source, refusal, or uncertain result; Agent binding and deployment remain separate.

## Entry Points

- A signed-in user opens **Credentials** and selects a readable Namespace.
- `apps/controller/src/console/console.mts:loadPage` reads the selected Source collection.
- `apps/controller/src/console/credential-sources.mts:renderCredentialSources` renders the inventory and creation dialog.
- `apps/controller/src/console/credential-consent.mts:authorizeInNewTab` opens browser consent for an authorization code Template.

## Flow

```mermaid
graph TD
  A["Credentials: list readable Sources"] --> B["Create Credential Source: discover available Templates"]
  B -->|403| C["Creation denied: show required grant"]
  B -->|static preset or Template| D["Send write-only value to TokenService"]
  B -->|Google workload identity| W["OCC TokenService: impersonate the selected account"]
  W -->|token issued| J
  B -->|Codex OAuth| E["Start and poll device login"]
  B -->|JWT Bearer| S["Select a signing Client"]
  S -->|Source ready| J
  B -->|Authorization code| F["Select compatible Credential Client and scopes"]
  F --> G["Open provider consent in a new tab"]
  G --> H["Callback verifies session and exchanges code"]
  H --> I["TokenService creates OAuth Source"]
  D -->|confirmed| J["Refresh filtered Source inventory"]
  E -->|completed| J
  I --> J
  D -->|uncertain| K["Block another submission; inspect inventory and owner"]
```

## Execution Trace

### 1. List public Source metadata

`apps/controller/src/console/console.mts:loadPage`; `apps/controller/src/console/credential-sources.mts:readInventorySource`

At `/console/credentials`, Console requests `GET /namespaces/:namespaceId/credential-sources`. OpenClaw
Control Plane (OCC) requires Namespace `read` and returns managed TokenService
Sources for which the caller has exact Source `read`. Console checks each
Source's Namespace and reference before listing public metadata such as its name,
ID, type, state, and exact Namespace reference. A Namespace access refusal clears the page.

### 2. Discover creation choices

`apps/controller/src/console/credential-sources.mts:openCreate`, `usableTemplates`, `selectionChanged`

The dialog lists built-in OpenAI API key, Codex PAT, Codex OAuth, and plain static choices. It requests the Namespace's usable Connection Templates, which requires Source `create`. A 403 disables creation and names the grant. Another discovery failure leaves built-in choices available, with the API authoritative on submission. The selected choice controls which fields appear.

<a id="3-register-a-static-source"></a>

<a id="3-register-a-static-or-google-workload-identity-source"></a>

### 3. Register a static or service account Source

`apps/controller/src/console/credential-source-dialog.mts:createSourceForm`, `createSource`

For a saved Model Provider, `agents/harness-auth.mts:addProviderCredential`
intersects the Namespace enrollment choices with the provider’s Templates
and approved inference request. Browser OAuth starts consent. For a key or
service account, `openCredentialSourceDialog` fixes the selected Template.
The Console checks the response against the Namespace, type, Template and
target account or signing Client before selecting the new Source. Cancel
keeps the previous selection.

For [JWT Bearer](../../reference/credential-sources/jwt-bearer.md), an Installation
administrator selects a signing Client. `loadSigningClients` filters by Template
ID and Namespace and displays the approved version. The Console submits
`clientId`, not the signing key. OCC checks the Client before
[Source publication](../credential-source-lifecycle.md#1-register-a-source).

OCC offers [Google workload identity](../../guides/console/google-workload-identity.md)
only to Installation administrators using OCC TokenService.
`packages/occ/src/oauth-consent.ts:listUsableConnectionTemplates` reads the
selected Driver’s `sourceRegistrationTypes`, not the Proxy name. The Console sends
the Template ID, Source name and service account email.
OCC rechecks Installation administration before the API exchanges its workload
identity through the Google SDK. The Console never receives a token.
For both service account types, OCC TokenService calls
`RenewableAccessTokens.registerServiceAccount` to obtain the initial token
before `publishSource`. If issuance fails, OCC returns
`503 CREDENTIAL_ISSUANCE_FAILED` and the form stays open for another attempt.
Other `503` responses can follow a successful write, so the form blocks
resubmission until the user checks the inventory and reloads.

For a static choice, Console sends the name and write-only value to the Source POST route, then clears the value field. OpenAI and Codex PAT include their approved model preset; a static Template includes its Template ID; plain static includes neither. The API checks Source `create`, Template availability when selected, and TokenService support. Console verifies the returned public identity, state, preset, and Template association, then selects the new Source in the calling picker. On the Credentials page, `credential-sources.mts:refreshCreated` refreshes the inventory instead. A confirmed Source may still be unreadable. A denied or uncertain result blocks resubmission; a `409` can occur after custody begins. Refresh checks the inventory, and an absent Source requires operator inspection before retry.

### 4. Complete Template OAuth consent

`apps/controller/src/console/credential-sources.mts:selectionChanged`; `apps/controller/src/console/credential-consent.mts:authorizeInNewTab`, `scopeChoices`; `apps/controller/src/http/connections.ts:createConnectionCallback`

For browser OAuth, Console requests eligible Clients. OCC checks Template configuration,
the exact issuer, the allowed token URL, availability, TokenService ownership
and the authentication method. If setup or the public origin is missing, follow
[Template setup](../connection-templates.md#1-save-the-template-version).

The user chooses a Client and allowed scopes. Console starts consent and opens
the provider in a new tab. OCC checks the initiating browser session, Source
`create`, Template and Client availability, and the original callback URL. The
shared path requires `iss` even on errors. Either path rejects a different issuer.
After exchange, TokenService stores the grant and creates the Source. Only the
verified callback confirms its ID to the original tab, which refreshes the list.

### 5. Complete built-in Codex OAuth

`apps/controller/src/console/credential-sources.mts:selectionChanged`; `apps/controller/src/console/agents/device-login.mts:createDeviceLogin`

The built-in Codex choice uses the existing Agent device-authorization route. Starting requires Agent `create` and Source `create` in the Namespace, plus a selected TokenService that supports device authorization. The user completes sign-in and Console polls; a completed response identifies the saved built-in Codex OAuth Source. Polling an already linked Source checks exact Source `operate`.

For [Agent creation](agent-creation.md), select a compatible Source for a model, a direct binding or a Plugin. Saving requires exact Source `operate`. Template-backed and plain static Sources are not model presets. GitHub App Sources remain resolved through Agent deployment.

## Debugging and Verification

- Run the focused Source scenarios in `tests/browser/console-create-agent-provisioning-400.test.ts` and the relevant Console inventory/consent browser scenarios. They exercise the real Console and API with controlled external transport.
- PostgreSQL integration covers separate custody and binding contracts. Storybook previews simulate responses; they do not prove persistence, consent with a real provider, delivery, deployment, or a model turn.

## Related docs

- [Console request flow](../platform-console.md)
- [Managed static credential sources](../../reference/credential-sources/managed-static.md#console)
- [Connect an account](../../reference/connection-templates.md#connect-an-account)
- [Credential Source lifecycle](../credential-source-lifecycle.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-19 01:25: Distinguish signing Clients from browser consent. (authoring-run/c3d1cf4f-36a7-42ff-8489-d9f93bdd4c0f - 2978bb78e044bee039c0245f3c77196169ac428d)
- 2026-12-19 00:12: Distinguish failed initial issuance from an uncertain Source save. (authoring-run/d90b2a60-687e-4282-a145-47e9da4c5632 - 0c8abc3058de474f172f2247fe54992556cbda9a)
- 2026-12-18 23:55: Trace inline enrollment from a saved provider. (authoring-run/8d033e16-0d95-4034-ab57-aea6b5316e60 - 43a072be13bf2ed74fe1d1570324d43d26083000)
- 2026-12-18 22:48: Trace Google workload identity registration through the shared Source form. (authoring-run/caa935ab-d702-49a4-b00e-0fbe8b0dc7b4 - e8697cb92a6973e535dd6bb9cf9f3caad671cd3e)

- 2026-12-18 21:31: Check TokenService before offering Google enrollment. (authoring-run/2768f8c9-f725-4023-b5e5-9bd69e05655b - 900bf34bbff5d8f6fd5f5a8dd29dd2b87d53baa5)
- 2026-12-18 02:19: Document Google account enrollment. (authoring-run/0b0de614-2088-433a-8731-0a7050f7d94d - 51700596c318f4ecd76ff0578a4e30d0a95a909a)
- 2026-12-10 16:38: Document the shared create dialog and caller-specific result. (authoring-run/60329860-9d80-4706-9de8-dcbf76b589c3 - 066513055089a6f5f3123afedfd881fd00e3934d)
- 2026-12-04 23:33: Describe the Source collection as the Credentials inventory. (authoring-run/bb321b99-dc14-445a-b6d1-6f09838da4ba - aaf482fc9c7fca05a96a50d53f22b18891680724)

- 2026-12-02 20:11: Distinguish available Templates from eligible Clients and trace callback validation. (authoring-run/ecafa18f-a2df-4c9d-aa4b-9563056aed3f - dfa0303238612a9caf9003967edafe0e67b8758c)

- 2026-11-26 14:02: Trace unified static choices and OAuth consent in the accompanying Console changes. (authoring-run/ad4d58ec-acf7-489c-9bd4-41ba84682a13 - aaba0649e4cdb56f2653826410547cde6c2a9e8f)

- 2026-11-25 17:14: Trace fixed-destination handling for saved Codex OAuth Sources in the accompanying Console changes. (authoring-run/8b9726b9-2263-4930-b132-f170f536f67e - 3f9d71609ae39e4841355c5a4bf60409f39a609d)
- 2026-11-25 11:47: Trace Console Source discovery and registration. (authoring-run/b55a110d-b732-438a-9cbf-aa5480016db9 - 105ffee9962176cf42fc7cfe013b8b94831435db)
- 2026-11-25 08:41: Trace the unified Credentials tab and readable OAuth and Proxy Source inventory in the accompanying changes. (authoring-run/94d8a178-9510-4094-9563-77b4d2369ac1 - 6e4615ac5539e0ca0ae1773c0b469c9d84689ecf)
