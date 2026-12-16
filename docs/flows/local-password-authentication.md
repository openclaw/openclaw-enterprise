---
created: 2026-08-24
updated: "2026-12-15 09:03"
last_updated_session: "authoring-run/33136796-ecf1-41e8-962c-732412c2f291"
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
    D --> F["Commit Installation, grants, Namespace, work and bootstrap receipt"]
  end
  F --> G["Complete startup"]
  B --> G
  Bootstrap -->|Any error| H["Exit unsuccessfully; preserve tracked artifacts for manual repair"]
  subgraph Request["Human controller request"]
    G --> P["Verify password or external identity"]
    P -->|SCIM enabled| S["Check admission and directory identity"]
    S --> Q
    P -->|Other OIDC enrollment| T["Check admission, enroll and set mapped Group memberships"]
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
loads the singleton Installation. Existing Installations (including those
predating service administrators) verify immutable account/IAM identity without
reading inputs, issuing keys or repairing grants. Both paths check the base URL
first. `verifiedWithoutAuth` checks the administrator's `occ."user"` row and IAM
Principal before Better Auth, logging `installation.already-bootstrapped`
(`step: "fast-path"`); misses or errors fall back to the full check.

`scripts/lib/bootstrap-credentials.ts:bootstrapCredentials` validates both inputs
before auth writes, following Secret symlinks under the
[input contract](../reference/authentication.md#installation-and-account-ownership).
Both modes use the supplied password.
`packages/iam/src/index.ts:createBootstrapAdministratorSeed` adds a non-Agent
`spn_<uuid>` without a Namespace and binds it to the human's administrator Role
([exact actions](../reference/authorization.md#supported-policy-surface)).
Additional accounts create no service administrator.

### 2. Register the supplied key, then commit the Installation

[`apps/controller/src/auth/index.ts:registerBootstrapServiceKey`](../../apps/controller/src/auth/index.ts)
uses initializer-only auth and `customKeyGenerator` to save a unique
`bootstrap-admin` key hash (30-day expiry) for the service principal. Auth
commits separately; startup requires committed IAM.

Helm mounts the Secret read-only at `/run/openclaw-bootstrap` during install;
Compose mounts secret files. Migration, API and worker containers receive
neither input, and logs/audit/results omit plaintext.

Singleton constraints reject competing seeds. `PostgresPlatformState.appendAuditReceipt`
caps receipt waits (1s lock, 3s statement, preserving tighter limits). Rejection
rolls back grants and Namespace work; other [observations](audit-ledger.md)
await commit. API startup verifies state without `POST /installation/bootstrap`.

Errors log `installation.bootstrap-failed` with non-secret IDs and exit nonzero
(Helm `backoffLimit: 0`). Tracked accounts/keys stay for inspection. If
`linkAccount` fails before `createAccount` returns, the helper tries to delete
the new user and rethrows. The initializer never retries, revokes or repairs
uncertain/committed state. For [recovery](../guides/deploy/service-keys.md#recover-an-incomplete-bootstrap),
confirm commit, retain attempt IDs, and identify disposable storage before reset
(inputs cannot confirm commit or rotate credentials). See
[service-key management](service-api-keys.md).

### 3. Construct session authentication

`apps/controller/src/auth/index.ts:createPostgresControllerAuth` connects
Better Auth to PostgreSQL via the [public binding](../reference/postgres-auth-binding.md#composition).
Sessions stay in an HttpOnly cookie; the
[Console](platform-console.md#2-resolve-the-session-before-private-reads)
clears retained views and drafts on session-key changes.
`apps/controller/src/auth/password-sign-out.ts:createPasswordSignOut` clears the
cookie only after confirmed deletion (staging `authentication.logout`); failure
returns `503` with the cookie intact.
`auth/admission.ts:passwordFailureAdmission` counts failures and reports
`authentication.sign-in-limited` once per lane/window; fast success clears the
identity's count. The email-bound MAC selects the
[known-device lane](../reference/authentication.md#known-devices) after bounded
State reads (other attempts use the shared lane; signed keys still constrain
email/address on read failure).
Password-only admission captures issuance state before credentials so resets
invalidate stale state. With password-only PostgreSQL,
`apps/controller/src/auth/password-sessions.ts` delegates session insert to
`packages/occ/src/state/human-authentication.ts:issuePasswordSession`, staging
`authentication.login` and returning `503` without a cookie on unconfirmed commit.
`DenialAuditUnavailable` and `PASSWORD_DENIAL_AUDIT_UNAVAILABLE` (guarded
`/oce/password`) count as credential failures; see
[audit fields and unconfirmed outcomes](../reference/authentication.md#session-lifecycle).
Better Auth logs errors only.

`requireSessionKey` checks optional `x-occ-session-key` after cookie resolution in
`ControllerAdmissionVerifier.verify`, `session`, `resolveSession`, and `signOut`.
Malformed, duplicate or foreign keys return `401` without revoking the session or
cookie; the native admin proxy strips it upstream.

For `GET /api/auth/session`, `apps/controller/src/auth/index.ts:session` omits
Better Auth cookie headers so a late invalid-session reply preserves a newer cookie.

With external sign-in, `apps/controller/src/auth/human-login.ts:createHumanLogin`
exposes password, provider and logout endpoints via a guarded adapter.
`packages/occ/src/state/human-authentication.ts:PostgresHumanAuthentication` owns
account/method checks and the State transaction. In `recovery-only`,
`snapshotPassword` reads credentials only for the durable recovery holder.
Password verification completes before `issueSession`'s `READ COMMITTED`
transaction takes the Installation recovery advisory lock before user locks,
verifies user/Principal/method and account/credential versions, and holds the
lock through commit. If replacement commits first, the former holder gets `401`;
if session creation commits first, that session survives. Lock failure or
uncertain `COMMIT` returns `503` without a cookie or session key. Admission
reads the durable holder for the reserved password lane. Session reads check
account, method, version and Principal; sessions expire after 8h without refresh.
HTTPS uses the [shared session cookie](../reference/authentication.md#native-admin-shared-sessions);
reads and logout reject duplicates.

For Helm installs, `deploy/helm/openclaw-enterprise/templates/deployments.yaml`
sorts named keys, selects each client's Secret and doubles dollar signs in
literal OIDC fields so Kubernetes preserves them. The [profile renderer](installation-profile-rendering.md)
can supply the chart values. Neither step attaches an identity.

`auth/oidc.ts:oidcLoginConfigurations` reads flat settings or up to eight
[named providers](../reference/settings/oidc.md#multiple-oidc-providers) in
`OCC_AUTH_OIDC_PROVIDERS` order. `createPostgresControllerAuth` resolves default
Groups; `GET /api/auth/providers` publishes routes; `auth/index.ts:resolveOidcRoutes`
maps `oidc/<key>` or single `oidc` start/callback/result routes.

`auth/human-login.ts:oidcProvider` binds each 5-minute attempt to provider
instance, client-secret/policy digests, SCIM source, identity claim, scope
override and callback URL, storing the PKCE verifier and state/host-only HttpOnly
browser-cookie digests. State commits attempt consumption before exchange;
unmatched callbacks cannot exchange codes or emit login audits. Named-provider
success/denial audits include issuer/client-ID-derived `providerId`, even on the
unkeyed route.

`auth/oidc.ts:exchangeOidcSubject` uses pinned token/JWKS URLs (`auth/provider-transport.ts:providerJSON`
refuses redirects), verifies the ID token, exact issuer and any admission claim
(exact, case-sensitive string or string-array match, no trimming/comma splitting)
before lookup by instance and `sub` or validated Entra `oid`.
[SCIM](scim-provisioning.md#5-associate-a-directory-identity) checks directory
membership. Eligible unknown identities reach [enrollment](#6-enroll-an-oidc-identity).
No provider token enters State.

The signed login receipt binds provider, session and attempt; the starting tab
[consumes it once](../reference/authentication/external-sign-in.md) with matching
origin and session cookie.

Google reuses `auth/human-login.ts:externalProviderEndpoints`.
`apps/controller/src/auth/google.ts:exchangeGoogleSubject` verifies the ID token
(`hd` and `email_verified` for allowed domains) and returns `sub` without OIDC
enrollment policy.

`apps/controller/src/auth/client-address.ts:clientAddressConfiguration` canonicalizes
IPv4-mapped addresses before prefix validation (refusing all-IPv4/IPv6 prefixes);
`resolveClientAddress` emits dotted IPv4 for mapped peers and hops.

Password admission validates email before known-device/State reads; each profile
owns its refusal audit ([errors and accounting](../reference/authentication.md#session-lifecycle)).
`auth/human-login.ts:externalProviderEndpoints` admits 4 active callbacks per key
and 8 per controller with one external provider, or 2 per key and 4 per controller
per provider when multiple (including Google) are configured (combined caps scale
with provider count; step rate limits stay shared; see
[shared limits](../reference/authentication/external-sign-in.md#session-and-recovery-controls)).
State bounds pending attempts/cleanup and stores deadlines. Cookie Max-Age
subtracts monotonic elapsed time; expired completion sets no cookie.

`scripts/auth-maintain.ts` calls `scripts/lib/auth-maintain-arguments.ts:parseAuthMaintainArguments`
before config/DB access; undeclared commands (including inherited properties)
exit `64` ([maintenance commands](../guides/deploy/auth-maintenance.md)).

Stop admission, drain requests and stop old controllers before activation (live
readers stay unfenced). PostgreSQL compositions reject Google with native admin;
OIDC allows shared-cookie or host-only exchange.
`apps/controller/src/auth/index.ts:createPostgresControllerAuth` validates secret,
canonical origin and profile before activation so invalid config leaves state
unchanged. First activation via `PostgresHumanAuthentication.activateRecovery`
enrolls qualifying password users, reports skipped users, validates the recovery
administrator, and designates it while clearing unbound sessions in one
transaction ([deployment procedure](../guides/deploy/production-installation.md#enable-external-browser-sign-in)).

`apps/controller/src/index.ts:humanAccountActor` requires a human session, Native
IAM Installation `administer`, and configured `Origin` (or Console `Host` plus
same-origin Fetch Metadata for GETs without `Origin`). Reads return current
state; see [session and recovery controls](../reference/authentication/external-sign-in.md#session-and-recovery-controls).
Calls without an external provider return `409 RESOURCE_CONFLICT`.

After target-grant checks, `auth/index.ts:attachOidc` selects the provider by key
(unkeyed selects only an unnamed provider). Named providers require matching
`expectedIssuer` and `expectedClientId` even on the unkeyed `oidc` route; missing
providers or mismatches return `409` before State mutations.

State locks actor and target (`expectedVersion`), then `human-authentication.ts:guardAuthority`
holds six IAM tables through commit (`0073_account_administration_policy.sql`),
rechecks IAM and the session (`READ COMMITTED` sees concurrent grant changes;
`NOWAIT` contention returns retryable `503`; HTTP audits after denial rollback).
Adding a method, disabling or revoking bumps account version and ends target
sessions/proofs while IAM grants persist. Unknown outcomes fail with dependency
error (resolve without replay/compensation). Logout deletes the session before
clearing the cookie.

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
together. Failed admission or enrollment checks prevent membership writes.

[`oidcEnrollmentPolicy`](../../apps/controller/src/auth/oidc-enrollment.ts) sorts rules. [`createPostgresControllerAuth`](../../apps/controller/src/auth/index.ts) checks exclusive Group ownership. State requires existing configured Groups.
[`exchangeOidcSubject`](../../apps/controller/src/auth/oidc.ts) passes verified `iat`, matched and managed Groups through [`createHumanLogin`](../../apps/controller/src/auth/human-login.ts).

After `lockUser`, `enrollExternal` reads `oidc_group_mapping_times.issued_at` per account and provider across subjects. Newer tokens advance it even without membership changes. Older tokens skip mapped changes. Ties permit only removals. Fixed assignments still apply.
`addLocalGroupMemberships` adds grants. [`removeLocalGroupMemberships`](../../packages/occ/src/state/postgres-native-iam.ts) deletes unmatched mapped memberships and skips SCIM-linked Groups.
Each change writes `authentication.group.enrol` or `authentication.group.unenrol`. Session issuance rechecks the proof after commit. Failure leaves memberships and audit events intact. See the
[rules and limits](../reference/authentication/team-enrollment.md#map-claim-values-to-groups).

## Debugging and Verification

- `tests/integration/postgres-auth-account-session.test.ts` covers provisioning
  races and uncertain commits in the `postgres-auth` lane.
- `node --test tests/integration/postgres-oidc-group-mappings.test.ts` checks grants, removals, delayed callbacks and refusals through production sign-in and PostgreSQL with a fixture IdP.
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

- 2026-12-15 09:03: Trace ordering across attached subjects. (authoring-run/33136796-ecf1-41e8-962c-732412c2f291 - b8068c020d802fb50cca0254cf3d40aafcc594b8)

- 2026-12-14 23:54: Order mapped claims and distinguish session failure. (authoring-run/bbb8067e-727f-4e2e-85d7-1677c8c9b733 - 606e0e4a7be0f0dc16c2e7a41b3742383c66458b)

- 2026-12-14 22:12: Trace OIDC group mapping at enrollment. (authoring-run/5770d02c-7033-4f24-8025-420e2e661671 - a11c7868583645006fdb0479cde3f31d4771136c)

- 2026-12-09 23:15: Trace Helm multi-provider OIDC settings and literal dollar-sign escaping. (oidc-cleanup-20261209 - 1d89f589403)

- 2026-12-09 22:47: Trace named OIDC routes, callback limits, audit and keyed attachment checks. (oidc-cleanup-20261209 - 12718f0be67)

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

[Bootstrap and human authentication documentation history](local-password-authentication/history.md) preserves older entries.
