---
created: 2026-08-24
updated: "2026-12-08 10:19"
last_updated_session: "authoring-run/b2dc7963-e292-4224-b6fb-f450f8d51e2a"
---

# Bootstrap and human authentication flow

## Overview

Native IAM bootstrap commits Installation administrators and protects credentials.
Human sign-in requires exact IAM authorization.

## Entry Points

- Trigger: `node scripts/bootstrap-installation.mjs` with `NODE_ENV=development`
  or `production`, `POST /api/auth/sign-in/email`, `POST /api/auth/providers/oidc/start`,
  `GET /api/auth/providers/oidc/callback`, the matching `google` routes, or a protected
  controller request.
- Source: [`scripts/bootstrap-installation.mjs`](../../scripts/bootstrap-installation.mjs),
  [`apps/controller/src/auth/index.ts:createControllerAuth`](../../apps/controller/src/auth/index.ts),
  and [`apps/controller/src/index.ts:createFastifyApp`](../../apps/controller/src/index.ts).
- Assumptions: Migrated PostgreSQL, configured Better Auth, native IAM bootstrap,
  protected credential input files, disabled public signup, and exact IAM authorization.
  Fresh development and production initialization require both input paths.

## Flow

```mermaid
graph TD
  subgraph Bootstrap["Shared installation initializer: one attempt"]
    A["Load Installation"] -->|Existing| B["Verify persisted identity; retain credentials"]
    A -->|Fresh| I["Read and validate both supplied credential files"]
    I --> C["Create human and native IAM seed with service administrator"]
    C --> D["Better Auth registers supplied service-key hash"]
    D --> F["Commit Installation, grants, Namespace, work and bootstrap receipt"]
  end
  F --> G["Complete startup"]
  B --> G
  Bootstrap -->|Any error| H["Exit unsuccessfully; preserve tracked artifacts for manual repair"]
  subgraph Request["Human controller request"]
    G --> P["Verify password or external identity"]
    P -->|SCIM enabled| S["Check admission and directory identity"]
    S --> Q
    P -->|Other OIDC enrollment| T["Check admission and enroll"]
    T --> Q
    P -->|Other guarded login| Q["Recheck account, method and recovery eligibility before committing the session"]
    Q --> J["Release session cookie"]
    P -->|Password-only PostgreSQL| V["Commit session"]
    V --> J
    V -->|Commit failure| R
    Q -->|Disabled, stale proof, or commit failure| R["Reject login; no cookie"]
    J --> N{"Unsafe session request?"}
    N -->|Yes| O["Check console origin and Fetch Metadata"]
    N -->|No| K["Resolve current IAM identity and exact authority"]
    O -->|Trusted| K
    O -->|Rejected| M
    K -->|Other allowed| L["Run and audit OCC operation"]
    K -->|Create account| U["Hold session; recheck selected IAM; commit account"]
    K -->|Invalid session or denied authority| M["Return 401 or 403"]
  end
```

## Execution Trace

### 1. Load state and create the fresh administrator identities

[`scripts/bootstrap-installation.mjs`](../../scripts/bootstrap-installation.mjs)
loads the singleton Installation. Existing Installations, including those predating
service administrators, verify immutable account/IAM identity without reading
inputs, issuing keys or repairing grants. Both paths first check the base URL.
`verifiedWithoutAuth` checks the administrator's `occ."user"` row and IAM Principal
before Better Auth. Success logs `installation.already-bootstrapped` with
`step: "fast-path"`; misses or errors use the full check.

`scripts/lib/bootstrap-credentials.ts:bootstrapCredentials` validates both inputs
before authentication writes, following Secret symlinks under the
[input contract](../reference/authentication.md#installation-and-account-ownership).
Both modes use the supplied password.
`packages/iam/src/index.ts:createBootstrapAdministratorSeed` adds a non-Agent
`spn_<uuid>` without a Namespace, with a separate unrestricted binding to the human's
administrator Role ([exact actions](../reference/authorization.md#supported-policy-surface)).
Additional accounts create no service administrator.

### 2. Register the supplied key, then commit the Installation

[`apps/controller/src/auth/index.ts:registerBootstrapServiceKey`](../../apps/controller/src/auth/index.ts)
uses initializer-only auth and the API-key plugin's supported `customKeyGenerator`.
The plugin saves a unique `bootstrap-admin` key hash for the service
principal with a 30-day expiry. Auth commits separately. Startup requires committed IAM.

Helm mounts the Secret read-only at `/run/openclaw-bootstrap` during install.
Compose mounts the files as secrets. Migration, API and worker containers
receive neither input. Logs, audit and results omit plaintext.

Singleton constraints reject competing seeds. `PostgresPlatformState.appendAuditReceipt`
caps receipt waits at one second per lock and three seconds per statement,
preserving tighter limits. Rejection rolls back grants and Namespace
work. Other [observations](audit-ledger.md) await commit. API startup verifies
state without `POST /installation/bootstrap`.

Errors record `installation.bootstrap-failed` with available non-secret IDs and
then exit nonzero. Helm sets `backoffLimit: 0`. Tracked accounts and keys
remain for inspection. If password `linkAccount` fails before
`createAccount` returns, the helper attempts to delete the new user and rethrows.
The initializer never retries, revokes or repairs uncertain or committed state.
For [recovery](../guides/deploy/service-keys.md#recover-an-incomplete-bootstrap),
confirm commit and retain the exact attempt IDs. Input files cannot confirm
commit or rotate credentials. Identify disposable storage before reset.
[Service-key management](service-api-keys.md) covers replacement and revocation.

### 3. Construct session authentication

`apps/controller/src/auth/index.ts:createPostgresControllerAuth` connects
Better Auth to PostgreSQL through the [public binding](../reference/postgres-auth-binding.md#composition).
The session token stays in an HttpOnly cookie. The
[Console](platform-console.md#2-resolve-the-session-before-private-reads)
clears retained views and drafts when the session key changes.
`apps/controller/src/auth/password-sign-out.ts:createPasswordSignOut` clears the
cookie after it confirms session deletion. State stages `authentication.logout` during
deletion. If deletion fails, OCC returns `503` and leaves the cookie intact.
`auth/admission.ts:passwordFailureAdmission` counts failures and reports
`authentication.sign-in-limited` once per lane and window. Fast success clears
the selected identity's count. The email-bound MAC selects the
[known-device lane](../reference/authentication.md#known-devices) after bounded
State reads. Other attempts use the shared lane. Signed keys still constrain
email and address if the read fails.
Password-only admission captures issuance state before credentials so resets
invalidate stale state. Success may reissue it. With password-only PostgreSQL
State, `apps/controller/src/auth/password-sessions.ts` passes the session
insert to `packages/occ/src/state/human-authentication.ts:issuePasswordSession`.
State stages `authentication.login` when saving the session. The API
returns `503` without a cookie if it cannot confirm the commit.
`DenialAuditUnavailable` counts as a credential failure, as does
`PASSWORD_DENIAL_AUDIT_UNAVAILABLE` from guarded `/oce/password`. See
[audit fields, statuses, and unconfirmed outcomes](../reference/authentication.md#session-lifecycle).
Better Auth logs only errors, so wrong passwords produce no unstructured console warning.

`requireSessionKey` checks optional `x-occ-session-key` after cookie resolution in
`ControllerAdmissionVerifier.verify`, `session`, `resolveSession`, and `signOut`.
Malformed, duplicated or foreign keys return `401` without revoking the session
or clearing its cookie. The header only narrows the cookie-selected session.
The native admin proxy strips it upstream.

For `GET /api/auth/session`, `apps/controller/src/auth/index.ts:session` omits
Better Auth's cookie headers. A late invalid-session response preserves a newer
sign-in cookie.

When external sign-in is configured, `apps/controller/src/auth/human-login.ts:createHumanLogin`
provides password, provider, and logout endpoints through a guarded Better Auth adapter.
`packages/occ/src/state/human-authentication.ts:PostgresHumanAuthentication` owns
account and method checks and the State transaction. With `recovery-only`,
`snapshotPassword` reads a credential only for the durable recovery holder.
Password verification finishes before `issueSession` starts its `READ COMMITTED`
transaction. That transaction takes the Installation recovery advisory lock before
user locks, compares the proof's user, Principal and method with the current
designation, then rechecks account and credential versions. It holds the lock
through the session and binding commit. If replacement commits first,
the former holder receives `401` for bad credentials. If session
creation commits first, that session survives the move. Lock failure or uncertain
`COMMIT` returns `503` without a cookie or session key. Admission reads the durable
holder for the reserved password lane. Session reads still
check account, method, version and Principal; sessions expire after eight hours
without refresh. HTTPS uses the [shared session cookie](../reference/authentication.md#native-admin-shared-sessions);
session reads and logout reject duplicates.

`apps/controller/src/auth/human-login.ts:oidcProvider` binds each five-minute
attempt to the provider, client-secret digest, resolved enrollment policy, SCIM
source, identity claim and scope override. It stores state and browser-secret
digests, callback and PKCE verifier. A host-only HttpOnly cookie binds the browser.
Consumption commits before exchange, preventing replay.

`auth/oidc.ts:oidcLoginConfiguration` pins the selected HTTPS endpoints.
`exchangeOidcSubject` sends client authentication only to the token URL, fetches
the selected JWKS, and checks the issuer exactly;
`auth/provider-transport.ts:providerJSON` refuses redirects.

`apps/controller/src/auth/oidc.ts:exchangeOidcSubject` verifies the ID token and,
when configured, its admission claim. One string is one group. Arrays require
strings only. Matching is exact and case-sensitive, with no trimming or comma
splitting. Missing, malformed or unmatched claims fail before account lookup.
Signed `sub` or validated Entra `oid` selects the identity.
[SCIM](scim-provisioning.md#5-associate-a-directory-identity) checks directory membership.
No provider token enters State.

The signed login receipt binds provider, session and attempt. The Console
[consumes it once](../reference/authentication/external-sign-in.md) with the
matching origin and session cookie.

Google reuses `auth/human-login.ts:externalProviderEndpoints`.
`apps/controller/src/auth/google.ts:exchangeGoogleSubject` verifies its ID token,
including `hd` and `email_verified` for allowed domains, and returns `sub` without
applying OIDC enrollment policy.

`apps/controller/src/auth/client-address.ts:clientAddressConfiguration` canonicalizes
IPv4-mapped addresses before prefix validation, refusing entries covering every
IPv4 or IPv6 address. `resolveClientAddress` uses dotted IPv4 for mapped peers and
header hops.

Password admission validates email before known-device or State reads.
Each profile owns its refusal audit. See [errors and failure accounting](../reference/authentication.md#session-lifecycle).
Google and OIDC share process-local rate and concurrency limits for start,
callback and result admission (`keyedAdmission`). The key is the client address
behind trusted proxies or the browser cookie otherwise. Provider HTTP shares a
deadline and response-byte cap. State limits pending attempts and expired cleanup,
and stores attempt and session deadlines. Cookie Max-Age subtracts monotonic
elapsed time. Expired completion releases no cookie.

`scripts/auth-maintain.ts` calls
`scripts/lib/auth-maintain-arguments.ts:parseAuthMaintainArguments` before
configuration or database access. Undeclared commands, including inherited object
properties, exit `64` with usage. See [maintenance commands and exit codes](../guides/deploy/auth-maintenance.md).

Stop admission, drain or terminate requests, and stop old controllers before
activation. Startup leaves live readers unfenced. Both PostgreSQL compositions
reject Google with native administration. OIDC permits shared-cookie or host-only exchange.
`apps/controller/src/auth/index.ts:createPostgresControllerAuth` checks the secret,
canonical origin and profile before activation. Invalid configuration leaves
sessions, enrollment and recovery designation unchanged.
On first activation, `PostgresHumanAuthentication.activateRecovery` enrolls
qualifying password users with their Principals and reports skipped users, who
cannot sign in until repaired. It requires a usable selected recovery
administrator, then designates that account and removes unbound historical
sessions in one State transaction before serving. See the
[deployment procedure](../guides/deploy/production-installation.md#enable-external-browser-sign-in).

`apps/controller/src/index.ts:humanAccountActor` requires a current human session,
Native IAM Installation `administer`, and the configured `Origin`. For a GET without
`Origin`, it requires the configured Console `Host` and same-origin browser Fetch
Metadata. Reads return current state, not prior-operation receipts. The [session and recovery controls](../reference/authentication/external-sign-in.md#session-and-recovery-controls)
define the headers. Authorized calls without an external provider return `409 RESOURCE_CONFLICT`.

State locks actor and target to check `expectedVersion`. After method or recovery
locks, `human-authentication.ts:guardAuthority` holds six IAM tables through commit
(`0073_account_administration_policy.sql`), rechecks IAM through the actor
callback, then rechecks the session. `READ COMMITTED` sees grant changes during
waits. `NOWAIT` contention returns retryable `503`. HTTP audits after denial rollback.
Attaching, disabling or revoking advances the account version and ends target sessions
and proofs. IAM grants persist. Unknown outcomes return a dependency failure.
Resolve them before another action, without replay or compensation.
Logout commits session deletion before clearing the cookie.

### 4. Admit and authorize protected API calls

`ControllerAdmissionVerifier.verifyControllerRequest` checks
[browser origin](../reference/authentication.md#browser-request-origin) before
admitting unsafe session requests, including before sign-out revokes the session
and before the external admission lane reads a result for exchange. Explicit service
API keys skip the check and never fall back to a cookie.

`apps/controller/src/index.ts:createFastifyApp` validates the session. The selected
IAM Driver resolves its Installation-owned issuer/user ID and authorizes the exact
resource. Lookup and authorization read current policy separately, exposing
account and permission changes across controllers. Missing or invalid sessions
return `401`. Permission denials return `403`. Dependency failures fail closed.
The controller rejects bearer credentials and caller-supplied identity headers.

### 5. Provision additional accounts

After [admission and throttling](../reference/authentication.md#account-provisioning)
and password hashing, `apps/controller/src/auth/index.ts:createPostgresAuthAccountProvisioner`
holds the original session, shared IAM configuration, and Native IAM
account-administration policy, in order, through the original State
`READ COMMITTED` commit. The originally selected IAM Driver rechecks
`administer` on the same Installation. State revalidates the requested Role and atomically writes the
account, password method, Principal, grants and enrollment.
Earlier session revocation, expiry by `COMMIT`, or a denied final IAM decision
rolls back creation. With Native IAM, a policy withdrawal that commits first is
visible to that decision.
Sign-out waits for the session lock. Lost `COMMIT` replies return `503` with
unknown outcome. Never compensate or replay.

### 6. Enroll an OIDC identity

`auth/oidc-enrollment.ts:oidcEnrollmentPolicy` validates and canonicalizes policy.
`resolveOidcEnrollmentPolicy` fills default Groups and
fingerprints the policy once, including resolved `createAccount.requireVerifiedEmail`.
Composition applies configured IAM before checking Role, Namespace and Group references.
`auth/oidc.ts:oidcEnrollmentProfile` validates email and enforces the verification
policy. It refuses non-boolean verification claims. With `requireVerifiedEmail: false`,
absent or false verification yields `emailVerified: false`. The callback uses
the profile only for creation. Existing identities keep their saved profile.

`snapshotExternal` distinguishes missing identities from refused ones.
For a missing identity with a valid profile, the callback hashes a random
password and requests the configured initial grant.

`packages/occ/src/state/human-authentication.ts:PostgresHumanAuthentication.enrollExternal`
locks SCIM configuration and serializes by provider and subject.
[SCIM](scim-provisioning.md) blocks enrollment and membership changes until
explicit restoration. Directory accounts remain excluded.

Otherwise, State rechecks references, disabled status and identity under the
shared IAM lock. Only the inserting transaction accepts new methods for an
older attempt. Account, `email_verified`, Principal, method and grants commit
together. Existing accounts receive only missing memberships. Session issuance
rechecks the proof.

## Debugging and Verification

- `tests/integration/postgres-auth-account-session.test.ts` covers provisioning
  races and uncertain commits in the `postgres-auth` lane.
- `node --test tests/integration/postgres-oidc-enrollment.test.ts` exercises
  production authentication, PostgreSQL and IAM through the Agent API.
  OIDC and Compute fixtures leave provider registration and model execution unverified. `oidc-agent-chat` uses real Keycloak, a deployed
  Agent and a model reply.
- `node --test tests/integration/native-admin-access.test.mjs` covers trusted and
  untrusted origins on session mutations and sign-out, plus service-key admission.
- `postgres-production-wireup.test.ts` with `OCC_PRODUCTION_WIREUP_DATABASE_URL`
  covers bootstrap, human/service access and no reissue.
- `postgres-auth-accounts.test.ts` with `OCC_TEST_DATABASE_URL` covers provisioning,
  rollback, lost COMMIT replies and password-only logout under contention. Its
  fresh-bootstrap case verifies service identity and access, skipping existing Installations.
- `tests/integration/bootstrap-credentials.test.ts` covers local parsing,
  symlinks, spaces and invalid inputs, not Kubernetes or persistence. Database
  cases require [disposable PostgreSQL](../testing/postgresql.md#postgresql-test-environment);
  skipped suites provide no runtime proof.
- `postgres-bootstrap-failures.test.ts` with `OCC_BOOTSTRAP_FAILURE_DATABASE_URL`
  uses a dedicated loopback database for concurrent production bootstrap,
  credential preservation after lost COMMIT acknowledgement in both modes, and
  fast/full-path selection.
- Verify retained host credentials are private without printing them; use a key-authenticated
  `GET /installation` and Namespace create/read to check current authority.
  A `401` indicates credential rejection; `403` indicates identity/scope/policy
  denial. For a failed bootstrap, follow
  [operator recovery](../guides/deploy/service-keys.md#recover-an-incomplete-bootstrap).
- `postgres-oidc-recovery-replacement.test.ts` uses real routes to exercise
  recovery-only sign-in, both session/replacement lock orders, retained sessions
  and lost COMMIT replies. The two-controller fixture checks the State invariant
  only. Production multi-controller qualification is separate.
- `pnpm typecheck`, `pnpm format:check`, and `pnpm check:workspace` check source/workspace
  structure. Only real Compose/Kubernetes execution proves input access; chart rendering does not.

## Related docs

- [Authentication](../reference/authentication.md)
- [Configuration reference](../reference/settings.md)
- [IAM](../reference/authorization.md)
- [Platform startup flow](platform-startup.md)
- [Docker Compose development](docker-compose-development.md) and [production startup](production-startup.md)
- [Service API keys](service-api-keys.md)
- [Bootstrap specification](../../specs/plans/16-bootstrap-admin-service-account/index.md)
- [Feature spec](../../specs/.archive/10-local-password-authentication.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-08 10:19: Preserve the SCIM enrollment checks with the updated bootstrap flow. (authoring-run/b2dc7963-e292-4224-b6fb-f450f8d51e2a - 05d11db76c6584d3ea3a91fdd23f23c7e1b15b14)

- 2026-12-07 09:20: Limit database waits for the bootstrap receipt. (authoring-run/f737d204-1254-48a8-97df-7c2560da9728 - dfbf02a135b84d685eac53f857b4b02d5d07066c)

- 2026-12-07 07:03: Trace the bootstrap receipt and grant rollback. (authoring-run/3a1ac95d-0041-4805-abc3-325badbab34b - d735ffa5f945dc2ce6e5c049e30437c483746ee5)

- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)

- 2026-12-02 19:09: Trace the accompanying SCIM sign-in and enrollment checks. (authoring-run/24bb9076-be5a-4d90-b8de-b691d7eed0bb - b7a55a9acefbcd515f2ea3ede84f06bb24b3218b)

- 2026-11-18 20:21: Trace the PostgreSQL password session and audit commit. (authoring-run/b1e7eb2d-074c-4160-95df-a704f3d29ce9 - 86265b4ed8e8b22ae3882889d4febccdef1b5f65)

- 2026-11-18 14:31: Compose recovery, OIDC transport and account-read traces. (authoring-run/71818c11-eeb5-4a34-8231-ea32f513c574 - 0cdebc5eda71caeb08b5036d15655a1f23f23903)
- 2026-11-18 09:44: Trace same-origin browser reads of account and recovery state. (authoring-run/05059b24-93d6-4c07-b659-2d0b084a3070 - 43194d2b141b43d5da490c21661c85a91662ec83)

- 2026-11-18 06:03: Trace OIDC endpoint routing. (authoring-run/9be587a9-79fa-49ca-9b7c-c0a743b5a058 - d8d985bc57d5d6861f244bac8b3f18d070658ca2)

- 2026-11-18 07:50: Condense the bootstrap and authentication trace. (authoring-run/ecdff9cc-850a-496d-a883-2485233e72ab - 4657570be473fd721dc059021d0f6dda1f9451eb)
- 2026-11-18 03:10: Order recovery-only password-session creation with online replacement. (authoring-run/99c6c84d-1684-4d25-9675-3414cb6273cf - 4657570be473fd721dc059021d0f6dda1f9451eb)

- 2026-11-16 09:42: Align verification pointers with supplied-input parsing; no runtime suites run for this documentation pass. (authoring-run/e8039d10-1e3b-41aa-82f2-0d2c709b421f - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

- 2026-11-16 09:39: Trace supplied bootstrap inputs and server-only key registration in the accompanying changes. (pi/01a1e4f4-3138-71b5-b224-7ecf7ed57406 - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

- 2026-11-12 09:36: Clarify the Native IAM account-creation guarantee. (authoring-run/a948a3cb-f16f-4bfd-bcb8-6dcebafc7e37 - affc6f39cf54a1da65b7f1121c83fb74f55c433e)
- 2026-11-12 09:25: Retain account authority through commit. (authoring-run/276118f6-2838-4088-8f68-2deba06ca89d - affc6f39cf54a1da65b7f1121c83fb74f55c433e)

- 2026-11-11 10:23: Document exact scalar group admission and creation-only email verification policy. (authoring-run/4ed1deac-0365-4912-90fb-946108b6abaa - 1fefb0644)

- 2026-11-11 09:25: Document how a session check preserves a newer browser cookie. (authoring-run/020599f2-46fb-4eca-94b0-53f51af3deca - f0b9c002c0577bcc8854913b0eafa5449bd5fbe3)

- 2026-11-09 16:10: Trace startup policy resolution and the single external identity lookup. (authoring-run/17c43ed1-f4cd-439d-adb5-d2532f4e7755 - 65aa5bd78)

- 2026-11-09 15:02: Trace OIDC admission, initial grants and native GitHub retirement in the accompanying changes. (authoring-run/fa345547-f102-4631-804e-25fc90a46621 - daecab29c452af39945f5526257288771a77bdfc)

- 2026-11-06 19:16: Preserve team enrollment and host-only browser access; trace configured account memberships. (authoring-run/58e06c73-4f86-4a03-b654-b9af9a6429d1 - 491908448534fbcee539aac386180fbf9268d59b)

- 2026-11-06 08:56: Document host-only GitHub native administration. (authoring-run/2205da1f-3410-4bcb-9697-f2bbb5ebc49a - 4d7abb4a7f48c9dddf19afe87bbedfa1807a5749)

- 2026-11-06 02:07: Trace opt-in GitHub team enrollment and transactional identity creation. (authoring-run/8d231212-5a96-46b9-8dee-2eac79700e32 - 201eed939abe18e2d522f2b2ead5047626ade755)

- 2026-11-04 11:22: Record durable password-only session revocation and storage failure handling. (authoring-run/d3b76aba-07fb-422b-b0fd-f5957926b7b8 - 0c7126dc16df1a01e2242e9bd35f9e742d6cee56)

- 2026-10-15 18:55: Record verified GitHub identity and correlate matched sign-in attempts in audit. (authoring-run/b841a0a4-490b-486f-ab3c-2074d75f0ee6 - aad21c63837ef24f9f9bae152877812abe9b1abd)

- 2026-10-10 20:56: Reject unstorable email before State reads while preserving denial audits and admission. (authoring-run/6a102658-a68a-460f-bb67-be99a2490d8d - f6526eed518b689cc99e70f2c8ad349c500e936d)

[Bootstrap and human authentication documentation history](local-password-authentication/history.md) preserves older entries.
