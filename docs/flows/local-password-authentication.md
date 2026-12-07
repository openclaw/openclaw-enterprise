---
created: 2026-08-24
updated: "2026-12-07 08:46"
last_updated_session: "authoring-run/74602a16-44e4-40dc-a9f4-d684c4315ddc"
---

# Bootstrap and human authentication flow

## Overview

Native IAM bootstrap commits Installation administrators and protects credentials.
Human sign-in requires exact IAM authorization.

## Entry Points

- Trigger: `node scripts/bootstrap-installation.mjs` with `NODE_ENV=development`
  or `production`, `POST /api/auth/sign-in/email`, external sign-in under
  `/api/auth/providers`, or a protected controller request.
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
    D --> F["Commit Installation, IAM seed, and audit"]
  end
  F --> G["Complete startup"]
  B --> G
  Bootstrap -->|Any error| H["Exit unsuccessfully; preserve tracked artifacts for manual repair"]
  subgraph Request["Human controller request"]
    G --> P["Verify password or external identity"]
    P -->|OIDC enrollment configured| T["Check signed admission; enroll account and grants"]
    T --> Q
    P -->|External profile enabled| Q["State rechecks account, method and recovery eligibility; commits session and audit"]
    Q --> J["Release session cookie"]
    P -->|Password-only PostgreSQL| V["Commit session and audit"]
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
The plugin hashes and persists the supplied `bootstrap-admin` key with a 30-day
expiry and this Installation's service principal. The database's unique key
constraint rejects duplicate ownership. Auth writes remain outside the OCC
transaction. Uncommitted IAM cannot authorize OCC operations; startup waits for
bootstrap success.

The initializer writes no credential output. Helm projects the precreated Secret
only during install, read-only at `/run/openclaw-bootstrap`; Compose mounts input
files as secrets. Migration, API and worker containers receive neither input.
No plaintext reaches logs, audit or the bootstrap result.

Singleton constraints reject competing Installation/IAM/audit commits. API startup
verifies committed state without `POST /installation/bootstrap`.

Errors record `installation.bootstrap-failed` with available non-secret IDs and
then exit nonzero. Helm sets `backoffLimit: 0`. Tracked accounts and keys
remain for inspection. If password `linkAccount` fails before
`createAccount` returns, the helper attempts to delete the new user and rethrows.
The initializer never automatically revokes, retries, repairs or resets uncertain
or committed state.

[Recovery](../guides/deploy/service-keys.md#recover-an-incomplete-bootstrap)
requires confirming transaction completion and exact attempt IDs; source files
cannot prove commit or rotate credentials. Identify the disposable Installation
and storage before reset. Retain confirmed attempt IDs.
[Service-key management](service-api-keys.md) covers replacement and revocation.

### 3. Construct session authentication

`apps/controller/src/auth/index.ts:createPostgresControllerAuth` connects
Better Auth to PostgreSQL through the [public binding](../reference/postgres-auth-binding.md#composition).
The session token stays in an HttpOnly cookie. The
[Console](platform-console.md#2-resolve-the-session-before-private-reads)
clears retained views and drafts when the session key changes.
`apps/controller/src/auth/password-sign-out.ts:createPasswordSignOut` clears the
cookie after it confirms session deletion. In PostgreSQL, State commits the
deletion and the `authentication.logout` record together. Storage failure
returns `503` and leaves the cookie intact for retry.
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
State commits the session and `authentication.login` together. The API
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
through session, binding and success-audit commit. If replacement commits first,
the former holder receives an audited `401` for bad credentials. If session
creation commits first, that session survives the move. Lock failure or uncertain
`COMMIT` returns `503` without a cookie or session key. Admission reads the durable
holder for the reserved password lane. Session reads still
check account, method, version and Principal; sessions expire after eight hours
without refresh. HTTPS uses the [shared session cookie](../reference/authentication.md#native-admin-shared-sessions);
session reads and logout reject duplicates.

`auth/oidc.ts:oidcLoginConfigurations` reads flat settings or up to eight
[named providers](../reference/settings/oidc.md#multiple-oidc-providers) in
`OCC_AUTH_OIDC_PROVIDERS` order. `createPostgresControllerAuth` resolves default
Groups. `GET /api/auth/providers` publishes routes. `auth/index.ts:resolveOidcRoutes`
selects `oidc/<key>` or the single `oidc` route for start, callback and result.

`auth/human-login.ts:oidcProvider` binds the five-minute attempt to the provider
instance, client-secret and policy digests, and callback URL. State stores the
PKCE verifier and digests of state and the host-only HttpOnly browser cookie.
State commits attempt consumption before exchange. Unmatched callbacks cannot
exchange codes and produce no login audit. For named providers, success and
denial audits include `providerId`, derived from issuer and client ID, even
on the unkeyed route.

`auth/oidc.ts:exchangeOidcSubject` uses pinned token and JWKS endpoints.
`auth/provider-transport.ts:providerJSON` refuses redirects. The exchange verifies
the ID token, exact issuer and any required admission claim before lookup by
instance and `sub`. Only a string or string array can match. Matching is exact
and case-sensitive, without trimming or comma splitting. Eligible unknown
identities reach [enrollment](#6-enroll-an-oidc-identity). State receives no provider token.

The signed login receipt binds provider, session and attempt. The starting tab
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
`auth/human-login.ts:externalProviderEndpoints` admits four active callbacks
per admission key and eight per controller with one external provider. With
multiple providers (including Google), each gets two per key and four per
controller. The combined callback caps scale with the provider count. The
rate limit for each step stays shared. See [shared limits](../reference/authentication/external-sign-in.md#session-and-recovery-controls).
State limits pending attempts and expired cleanup, and stores deadlines.
Cookie Max-Age subtracts monotonic elapsed time. Expired completion releases no cookie.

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

After `humanAccountActor` checks target grants, `auth/index.ts:attachOidc`
selects the provider by key. A request without a key can select only an
unnamed provider. For a named provider, OCC checks `expectedIssuer` and
`expectedClientId` even when the browser uses `oidc`. A missing provider
or a mismatch returns `409` before State can change the account.

State locks actor and target to check `expectedVersion`. After method or recovery
locks, `human-authentication.ts:guardAuthority` holds six IAM tables through commit
(`0073_account_administration_policy.sql`), rechecks IAM through the actor
callback, then rechecks the session. `READ COMMITTED` sees grant changes during
waits. `NOWAIT` contention returns retryable `503`. HTTP audits after denial rollback.
Adding a method, disabling or revoking advances the account version and ends target sessions
and proofs. IAM grants persist. Unknown outcomes return a dependency failure.
Resolve them before another action, without replay or compensation.
Logout commits deletion and audit before clearing the cookie.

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
account, password method, Principal, grants, enrollment, and final success audit.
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

`snapshotExternal` distinguishes missing identities from refused existing ones.
Creation requires a missing identity and valid profile. The callback hashes a random
password and asks native IAM for the configured initial binding or no direct grant.

`packages/occ/src/state/human-authentication.ts:PostgresHumanAuthentication.enrollExternal`
serializes by provider and subject, holds the shared IAM configuration lock,
validates references and resolves the identity again. Existing identities retain
attempt-currentness and disabled-status checks; new identities reuse
`insertPasswordAccount`. Only the inserting transaction can snapshot new methods
without an older attempt timestamp. State writes the actual verification boolean
to `email_verified`. Account, Principal, external method, initial Role binding,
Group memberships and audits commit together. Existing accounts receive only
missing Group memberships. The session transaction rechecks the proof before
issuing its cookie.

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
- `tests/integration/postgres-oidc-multi-provider.test.ts` checks discovery,
  route isolation and audit with fixture providers. `postgres-oidc-admin-attach.test.ts`
  checks attachment conflicts. `oidc-login-transport.test.ts` checks admission limits.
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

- 2026-12-07 08:46: Require keys for named OIDC attachments. (authoring-run/74602a16-44e4-40dc-a9f4-d684c4315ddc - 23ae001b2ab0a6735104359d5baac68eeeb10725)

- 2026-12-07 08:02: Trace named OIDC routes, callback limits, audit and attachment checks. (authoring-run/75910159-ed2c-49ff-bdfc-2388ae191231 - 23ae001b2ab0a6735104359d5baac68eeeb10725)

- 2026-11-18 20:21: Trace the PostgreSQL password session and audit commit. (authoring-run/b1e7eb2d-074c-4160-95df-a704f3d29ce9 - 86265b4ed8e8b22ae3882889d4febccdef1b5f65)

- 2026-11-18 14:31: Compose recovery, OIDC transport and account-read traces. (authoring-run/71818c11-eeb5-4a34-8231-ea32f513c574 - 0cdebc5eda71caeb08b5036d15655a1f23f23903)
- 2026-11-18 09:44: Trace same-origin browser reads of account and recovery state. (authoring-run/05059b24-93d6-4c07-b659-2d0b084a3070 - 43194d2b141b43d5da490c21661c85a91662ec83)

- 2026-11-18 06:03: Trace OIDC endpoint routing. (authoring-run/9be587a9-79fa-49ca-9b7c-c0a743b5a058 - d8d985bc57d5d6861f244bac8b3f18d070658ca2)

- 2026-11-18 07:50: Condense the bootstrap and authentication trace. (authoring-run/ecdff9cc-850a-496d-a883-2485233e72ab - 4657570be473fd721dc059021d0f6dda1f9451eb)
- 2026-11-18 03:10: Order recovery-only password-session creation with online replacement. (authoring-run/99c6c84d-1684-4d25-9675-3414cb6273cf - 4657570be473fd721dc059021d0f6dda1f9451eb)

- 2026-11-16 09:42: Align verification pointers with supplied-input parsing; no runtime suites run for this documentation pass. (authoring-run/e8039d10-1e3b-41aa-82f2-0d2c709b421f - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

- 2026-11-16 09:39: Trace supplied bootstrap inputs and server-only key registration in the accompanying changes. (pi/01a1e4f4-3138-71b5-b224-7ecf7ed57406 - 81ab0a9fbe38cd2eea88f599a5e0ac9aad9c4f92)

[Bootstrap and human authentication documentation history](local-password-authentication/history.md) preserves older entries.
