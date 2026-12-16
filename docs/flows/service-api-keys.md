---
created: 2026-08-28
updated: "2026-12-16"
last_updated_session: "authoring-run/9ef8fafc-59b4-4fcb-ba4d-869881be4ba6"
---

# Service API Keys Flow

## Overview

An Installation administrator, authenticated by human session or service API
key, issues a Better Auth key for an existing non-Agent IAM ServicePrincipal.
Automation uses that key to request an exact resource, and an authorized
administrator can later revoke it. This flow follows a
Namespace reader from issuance through `GET /namespaces/:namespaceId` to
revocation. It stops at the OCC resource response or the credential's deletion
and audit result; provisioning IAM identities and Agent workload credentials
remain separate lifecycles. Fresh native-IAM bootstrap provisions the initial
service administrator and registers an operator-supplied key through
`apps/controller/src/auth/index.ts:registerBootstrapServiceKey`. A separate auth
instance uses the plugin's supported generation extension; normal issuance
continues to generate keys. Bootstrap emits only non-secret attempt IDs. That separate entry and
commit boundary is traced in the [bootstrap flow](local-password-authentication.md).

Better Auth owns key material and persistence. The selected IAM Driver owns
identity lookup and authorization. A key fixes the identity's Installation and
optional Namespace at issuance, but it does not snapshot or grant permissions.

## Entry Points

- **Settings → Service API keys** uses the signed-in session. The Console checks
  feature availability and requests keys for the selected principal.

- `occ service-key create` validates an explicitly supplied `--expires-in-days`
  as 1–365 before opening the output file or requesting issuance. Omission keeps
  the API’s 30-day default. It exclusively creates the output and sets mode
  `0600` before issuance, so a restrictive umask cannot leave the saved key
  unreadable. A permission-setting failure removes the empty file without
  requesting a key. The existing owner is
  [`serviceKeyCommand`](../../internal/occcli/iam.go).

- `POST /api/auth/service-keys`: a human session or Installation-scoped service
  key with current IAM `administer` on the bootstrapped Installation names an
  existing principal in its exact scope.
  [Installation authorization](../../apps/controller/src/index.ts) and
  [HTTP schema](../../apps/controller/src/http/auth-schemas.ts).
- `GET /namespaces/:namespaceId` with `x-api-key`: a stored, unexpired key
  authenticates the service identity before IAM evaluates the resource request.
  [apps/controller/src/auth/index.ts:ControllerAdmissionVerifier.verify](../../apps/controller/src/auth/index.ts).
- `DELETE /api/auth/service-keys/:keyId`: an administrator with the same
  credential and authority requirements supplies the non-secret ID returned
  at issuance.
  [apps/controller/src/auth/index.ts:revokeServiceKey](../../apps/controller/src/auth/index.ts).

The controller already has configured Better Auth storage and its selected IAM
Driver. Native IAM requires an existing ServicePrincipal, Role, and
AccessBinding; issuance creates none of them. For Namespace automation, an
administrator creates the ServicePrincipal through `POST
/namespaces/:namespaceId/iam/service-principals`
([`createIAMServicePrincipal`](../../packages/occ/src/iam-policy-operations.ts)), which writes a
non-Agent `iam_identities` row under the Namespace lock with no grant and stages
`openclaw.iam.service_principals.create`. Request fields and lifetime
limits are defined in the [authentication reference](../reference/authentication/service-api-keys.md#issuance)
and [API reference](../reference/api.md).

## Flow

```mermaid
graph TD
  subgraph Issue["Administrator issues a key"]
    UI["Open Settings"] -->|Installation administer| LIST["Authorize principal and list key metadata"]
    LIST -->|Load succeeds| A
    A["POST service-keys with session or Installation key"] --> B["requireInstallationAdmin and IAM lookup"]
    B -->|Unauthorized or invalid principal| C["Reject issuance"]
    B -->|Exact non-Agent ServicePrincipal| D["createServiceKey persists hashed key and scope"]
    D --> E["Stage issuance observation"]
    E -->|Key commit confirmed| F["Return plaintext key once"]
  end
  subgraph Request["Automation requests an exact Namespace"]
    F --> H["GET Namespace with x-api-key"]
    H --> I["ControllerAdmissionVerifier verifies stored key"]
    I -->|Invalid, expired, or deleted| J["Return 401 without cookie fallback"]
    I -->|Key-store operation fails| R["Return 503 dependency unavailable"]
    I -->|Valid| K["resolveIdentity checks current IAM identity and fixed scope"]
    K -->|Scope matches| L["getNamespace asks IAM to authorize exact read"]
    K -->|Missing identity or scope mismatch| M["Audit denial and return 403"]
    L -->|Denied by current policy| M
    L -->|Allowed| N["Return Namespace resource"]
  end
  subgraph Revoke["Administrator revokes the key"]
    N --> O["DELETE service-keys with session or Installation key"]
    O --> P["revokeServiceKey deletes the Better Auth record"]
    P --> Q["Stage revocation observation and return revoked ID"]
    P -->|Subsequent key use| J
  end
```

## Execution Trace

### 1. Authorize the issuer and resolve the target principal

The Console mounts the key card after it confirms Installation administration
and `GET /api/auth/service-keys` confirms the selected IAM Driver supports
coverage checks. In a readable Namespace, the Console uses the existing
Namespace IAM lists to suggest ServicePrincipals and show their directly bound
role names. It selects the only identity when the list has one result. Manual
entry covers Installation principals and unavailable Namespace lists. The
subsequent key request uses the same scope and coverage checks as issuance.
[`apps/controller/src/auth/index.ts:listServiceKeys`](../../apps/controller/src/auth/index.ts)
reads one page through the Better Auth adapter. It selects metadata fields and
checks each stored Installation and Namespace. When more rows remain, the
response cursor is the last scanned key ID, even if the row was excluded by
the scope check. The next request reads IDs after that cursor, so revocation
of an earlier key does not shift the page. The Console offers mutations after
a successful scoped read. Each write checks permissions again.

[apps/controller/src/index.ts:requireInstallationAdmin](../../apps/controller/src/index.ts),
called after `admit` and `resolveIdentity` in `createFastifyApp`.

The issuance route admits a human session or Installation-scoped service key,
resolves its current IAM Principal or non-Agent ServicePrincipal, then requires
`administer` on the server-owned Installation. Invalid credentials return
`401` without falling back to an accompanying cookie. A valid caller without
the exact authority, or a Namespace-scoped key, receives `403`. Account
creation and bootstrap retain their human-session boundary.

The handler asks the selected IAM Driver for the requested ServicePrincipal and
checks that its ID and optional Namespace match exactly. Unknown identities,
human Principals, Agent-owned ServicePrincipals, and mismatched scope return
`400`. Successful lookup grants no new permission and passes the existing
principal to Better Auth.

### 2. Persist the key and freeze its scope

[apps/controller/src/auth/index.ts:createServiceKey](../../apps/controller/src/auth/index.ts),
configured by `createControllerAuth`;
[packages/occ/src/state/postgres-schema.ts:apikey](../../packages/occ/src/state/postgres-schema.ts).

The server calls Better Auth's supported `createApiKey` API. The plugin hashes
the key and stores the principal reference with the Installation and optional
Namespace metadata. These metadata values are the credential's fixed scope;
changing IAM scope later does not widen an existing credential. PostgreSQL
uses the official Drizzle adapter and the `occ.apikey` table. Key-based sessions
and public plugin management routes are not enabled.

The controller appends an issuance audit containing the resolved issuer, the
principal ID, and the key's ID (`serviceKeyId`) and name (`serviceKeyName`), then
returns `201` with the plaintext key once.
The Console keeps the credential in the success dialog's download action. It
builds the CLI's `data.key` JSON file in the browser. Closing the dialog removes
that action. If the issuance response is lost, the administrator can read the
metadata again and revoke any key whose file they did not receive. PostgreSQL queues the observation
after confirming issuance. Failure of [audit delivery](audit-ledger.md) cannot undo the key.

### 3. Verify the credential and enforce its fixed identity scope

[apps/controller/src/auth/index.ts:ControllerAdmissionVerifier.verify](../../apps/controller/src/auth/index.ts);
[apps/controller/src/auth/service-key-verification.ts:createServiceKeyVerification](../../apps/controller/src/auth/service-key-verification.ts);
[apps/controller/src/index.ts:resolveIdentity](../../apps/controller/src/index.ts).

For the resource request, an explicitly supplied `x-api-key` selects Better
Auth's `verifyApiKey` before cookie handling. Blank, forged, expired, or revoked
keys return `401` without falling back to a session. A mismatched Installation
or malformed stored key also fails authentication. Without the key header,
the existing session path remains unchanged; bearer authentication remains
unsupported.

The controller records storage exceptions from the composed Better Auth adapter
for the active key verification. A failed key read, usage update, or expiry
deletion returns `503 DEPENDENCY_UNAVAILABLE`, even if Better Auth reports an
invalid key. Each concurrent verification retains its own failure state. Better
Auth still owns key hashing, validity, expiry, and revocation decisions. Its log
calls go to the structured log: a refused key is one INFO
`authentication.request-refused` line with its `reasonCode`, `requestId`, method
and route, never the key; other library errors log `authentication.library-error`
at ERROR with the failed `operation` and a code or class name, never the library's
message. A revoked key is deleted, so it logs `INVALID_API_KEY` like an unknown one.

`resolveIdentity` looks up the verified service-principal ID through the selected
IAM Driver. The controller returns `403` for a missing identity, Agent ownership,
changed scope, or a request outside the key's stored scope. A Namespace key
cannot enter an Installation-level resource operation. Better Auth verifies
the key without creating a human session or authorizing the resource request.

If a Namespace key calls `GET /namespaces/:namespaceId/agent-capabilities`
in another Namespace, the controller returns `403` before OCC authorization.
The audit records `create` on the requested Agent collection with
`details.actorServiceKeyId`.

### 4. Authorize the exact read with current IAM policy

[apps/controller/src/index.ts:perform](../../apps/controller/src/index.ts);
[packages/occ/src/namespace-operations.ts:getNamespace](../../packages/occ/src/namespace-operations.ts);
[packages/iam/src/index.ts:NativeIAMDriver.authorize](../../packages/iam/src/index.ts).

`perform` passes the resolved service-principal ID and requested Namespace to
OCC. Before reading the resource, `getNamespace` requires `read` on that exact
Namespace through the selected IAM Driver. Native IAM loads current policy
separately for identity lookup and authorization. Removed bindings or Roles,
and matching Restrictions, affect subsequent decisions without key reissuance.
Installation-scoped keys still need their own explicit grants; the issuer's
permissions are never inherited.

A denied decision records authorization evidence and returns `403`. Unavailable
required dependencies fail closed with `503`. An allowed read returns the
Namespace response through the existing OCC API envelope. Other resource
operations retain their own OCC authorization and mutation-audit behavior;
key admission does not bypass them. Admission keeps the verified key's ID, and
every route audit event built for the request (change, audited read, or denial)
records it as `details.actorServiceKeyId`. Events OCC appends for the work
itself, such as `openclaw.agents.provision`, carry only the principal.

### 5. Delete the credential and record revocation

[apps/controller/src/index.ts:requireInstallationAdmin](../../apps/controller/src/index.ts),
used by the service-key DELETE handler;
[apps/controller/src/auth/index.ts:revokeServiceKey](../../apps/controller/src/auth/index.ts),
called after `getServiceKey`.

The administrator repeats credential admission and current IAM
Installation-authority checks. Either a human session or an Installation-scoped
service key can authorize this request.
The handler looks up the non-secret key ID in this Installation; a missing or
already removed key returns `404`. It deletes the Better Auth record through
the adapter, appends the revocation audit, and returns the ID with
`revoked: true`. The IAM principal and its policy remain unchanged.

Deletion prevents ordinary concurrent verification updates from recreating the
row. Subsequent verification fails across controller instances, although a
request already authorized may finish. A missing observation cannot establish whether deletion committed. Rotation
uses the same lifecycle: issue a replacement, switch the client, then revoke
the old key. An authorized service administrator can perform these calls for
itself or another eligible principal in the same Installation; OCC does not
schedule rotation.

## Debugging and Verification

- [HTTP integration](../../tests/integration/service-api-keys.test.ts):
  `node --test tests/integration/service-api-keys.test.ts` exercises real
  Fastify, Better Auth memory storage, and native IAM. It covers valid,
  invalid, expired, revoked, unauthorized, and cross-Namespace requests;
  IAM-authorized service-key management; session preservation; Agent exclusion;
  and audit attribution without keys.
- [PostgreSQL integration](../../tests/integration/postgres-service-api-keys.test.ts):
  with `OCC_TEST_DATABASE_URL` selecting a disposable application-role database,
  run `node --test tests/integration/postgres-service-api-keys.test.ts`.
  This separately checks stored hashing, foreign-Installation rejection,
  cross-instance revocation, and deletion during concurrent verification.
  Use the existing [test environment instructions](../testing/postgresql.md#postgresql-test-environment).
- [PostgreSQL dependency regression](../../tests/integration/postgres-service-key-dependency.test.ts):
  run `node --test tests/integration/postgres-service-key-dependency.test.ts` in
  the prepared `postgres-auth` lane. It checks a closed authentication pool, a
  failed key-use update, and isolation from a concurrent successful verification.
  Invalid, expired, and revoked keys retain `401`; State and IAM remain healthy.
- [IAM conformance](../../tests/conformance/iam.test.ts) verifies identity lookup.
  Run `pnpm openapi:check` to check that the OpenAPI contract, HTTP API reference,
  and API cheat sheet remain current with the controller routes.
- Investigate `401` as credential rejection and `403` as identity, scope, or
  policy denial. Check `openclaw.auth.service-keys.create` and
  `openclaw.auth.service-keys.revoke` audit actions using the request and
  non-secret key IDs. Never log the header or plaintext key. A `503` requires
  checking authentication, IAM and the current key state. Revocation may
  already have deleted the credential.

These commands describe the proof hooks, not a new runtime execution record.

## Related docs

- [Authentication reference](../reference/authentication/service-api-keys.md#service-api-keys)
- [Deployment procedure](../guides/deploy/service-keys.md#service-api-keys-for-automation)
- [Human password/session flow](local-password-authentication.md)
- [Authorization reference](../reference/authorization.md)
- [Platform identity and authority](../design/access.md#iam-and-authority)
- [Service API key implementation spec](../../specs/.archive/13-service-api-keys.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-16 13:55: Trace key listing with a storage cursor that survives revocation. (authoring-run/9ef8fafc-59b4-4fcb-ba4d-869881be4ba6 - 96b189a2a900077d53631babdac0cbc143b9d452)

- 2026-12-16 13:42: Trace Namespace IAM discovery and manual entry in Console Settings. (authoring-run/271a5163-e38a-4113-ab51-d7fc1c75ab54 - 4ec61c033edc4ed12565b03ee6bbc345464290ec)

- 2026-12-16 10:33: Trace scoped key discovery and management from Console Settings. (authoring-run/09aaf12c-d7c1-443a-8cbb-400debe0885a - 9eecb8bf56161032e052935e40ce1f2815f71595)

- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)

- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
- 2026-11-18 04:25: Trace the request, method, route pattern and operation on auth library refusal and error lines. (authoring-run/427e95c2-8e34-4624-8497-52493b5980f5 - 0fe12954321242e9c0a0619b9f39f7e6d5431328)

- 2026-11-16 09:39: Distinguish bootstrap key registration from ordinary generated issuance. (pi/01a1e4f4-3138-71b5-b224-7ecf7ed57406 - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

- 2026-11-12 16:13: Trace the audit target for a cross-Namespace Agent capability denial. (authoring-run/2aa6ee22-af84-4f68-8186-9da30e578f98 - a7d3cf24896836c7e1d05c5850749f4bfd042fe3)

- 2026-11-10 15:43: Preserve key-store operation failures through verification and trace concurrent-request isolation. (authoring-run/edc4984b-d876-4ddc-af2b-42f3d3b0a4c4 - a8742611463ea306e85a543b11887ea038d9cfb0)

- 2026-10-17 17:30: Trace explicit owner access on the CLI key output before issuance, including restrictive umask and permission failure. (authoring-run/d3c892f5-7e68-41ed-bef2-6b8e0f1e1968 - 4c15e69650b440b8b4bbd995bb61669f69d1d049)

- 2026-10-10 03:27: Trace explicit CLI lifetime validation before key-file creation and issuance in the accompanying change. (authoring-run/b1416b0a-a6de-4fea-8edb-8ba8239a7003 - f92cf60b2ae4740a93bdd41e94e8f1c7fc92218f)

- 2026-10-07: Namespace ServicePrincipals are created through the Namespace IAM policy API; `occ service-key` issues and revokes keys.

- 2026-08-31 17:43: Document fresh human/service administrator bootstrap, private key delivery, and operator recovery. (codex/01a05a69-3fbe-7441-9e6d-20394758cf94 - 0797098646028ac00cb26cd4afcbc9b2cf8bcb24)

- 2026-08-28 20:17: Allow human or service administrators with current Installation authority to issue and revoke keys. (codex/01a04927-11d8-7083-a4b7-9f3124559d82 - d4b5b01d02cf68a89965f7c00a0fc7d0dcec18d8)

- 2026-08-28 16:57: Documented service-key issuance, current-policy resource authentication and authorization, revocation, and proof boundaries. (codex/01a04927-11d8-7083-a4b7-9f3124559d82 - ab560806dbd945436835ab092ebd10bf3e50d942)
