# External sign-in and account controls

Google and generic OIDC sign-in for existing OpenClaw Control Plane (OCC)
accounts share these session, recovery and account controls. The
[authentication reference](../authentication.md) covers bootstrap, password sessions,
request origin, provisioning and failures.

## Console sign-in destinations

Sign-in restores the validated page, Namespace, and Agent tab or version after
expiry, then rechecks access. It clears private views and drafts and never
replays writes. Logout or failed external sign-in clears the destination. Agent
recovery ends at its console page; opening native UI remains a separate action.

## External sign-in profile

Google and generic OIDC sign-in require one serving controller, one Installation,
PostgreSQL with its restricted application role, native IAM, a canonical HTTPS
Console origin, and an Agent DNS suffix for
[shared browser sessions](../authentication.md#native-admin-shared-sessions).
Rolling or mixed-version serving and external identity or policy writers are
unsupported. Keep bootstrap, seeding and recovery-affecting changes stopped during
activation. Loopback development does not qualify deployed HTTPS.

[OIDC](../../guides/deploy/oidc-sign-in.md) supports native Agent access.
[Google](../../guides/deploy/google-sign-in.md) requires native administration to be
disabled. Both use the generic `OCC_AUTH_RECOVERY_USER_ID` setting, rendered from
Helm `auth.recoveryUserId`, to seed the first local recovery administrator.
Activation enrolls qualifying existing accounts and reports accounts that cannot
sign in. Account creation remains available after activation.

A human administrator [attaches the immutable subject](../../guides/deploy/oidc-sign-in.md#attach-and-detach)
to a locally managed OCE account. OIDC identifies a person by issuer, client ID and
subject. The same subject can identify different people across clients or
issuers. Anyone who signs in to the account can use all its Principal's grants,
including Group access that OCE assigned during sign-in with another provider.

- For a [named provider](../settings/oidc.md#multiple-oidc-providers), use
  `POST /api/auth/accounts/:userId/providers/oidc/:providerKey`, even if it keeps
  the legacy callback. Send `subject`, `expectedVersion`, `expectedIssuer` and
  `expectedClientId`. After authorization, a missing provider or a mismatch
  returns `409 RESOURCE_CONFLICT` without changing the account.
- For flat configuration, use `POST /api/auth/accounts/:userId/providers/oidc`
  with `subject` and `expectedVersion`. This route uses the sole unnamed
  provider without checking an expected issuer or client ID. In named mode,
  a valid request to this route returns `409 RESOURCE_CONFLICT` after authorization.

A new attachment keeps the account's user ID, Principal and grants, advances
its account version, and invalidates sessions and pending proofs. An identity
already held by another account returns `409 RESOURCE_CONFLICT`. Email association,
identity transfer and self-service linking are unsupported. Opt-in
[OIDC enrollment](team-enrollment.md) can create unknown identities and assign
initial access. [SCIM](../../guides/deploy/scim-users.md#select-the-source-and-identity-mode)
uses the exact signed identity to take over an eligible existing account.
The recovery administrator stays outside SCIM. OCC does not support email
association, identity transfer or self-service linking.

Changing only the provider key or label preserves the instance and its
attachments. If the callback URL changes, register it and start sign-in again.
Rotating the client secret preserves attachments and sessions. Pending attempts
cannot finish with the new secret. An unconsumed attempt can match again if
you restore its settings before it expires. See
[provider rollback](../../guides/deploy/oidc-operations.md#change-or-restore-providers).
A different issuer, client ID or SCIM identity claim creates a new instance. A SCIM source cannot rebind to another provider. Attach identities
under that instance explicitly.
See [session and recovery controls](#session-and-recovery-controls) for removal.
Direct GitHub browser sign-in is retired. Follow the
[upgrade procedure](../../guides/deploy/oidc-upgrade.md) before installing this release.
Repository GitHub credentials remain separate.

## Browser callback and audit

`GET /api/auth/providers` reports `google`, `password` and `sessionBinding`.
It has no fields for issuer, client ID or the account method's `providerId`.
Read the OIDC fields together.

- With named providers, `oidcProviders` lists each `key`, `route`, `label` and
  `authorizationUrl` in configuration order. Use each returned `route`.
- `oidc: true` and `oidcSignIn` (`label` and `authorizationUrl`) describe only
  the unkeyed `oidc` route. Flat configuration returns these without a list.
  A named provider that keeps this route appears in both places. Offer it once.
- With only keyed OIDC routes, `oidc` is `false` and `oidcSignIn` is absent.
  `sessionBinding` remains `true`.

Use the same route for `POST /api/auth/providers/<route>/start`,
`GET /api/auth/providers/<route>/callback` and `POST /api/auth/providers/<route>/result`.
The route is `google`, `oidc` or `oidc/<key>`. A named provider that keeps
`oidc` has no second browser route at `oidc/<key>`. A same-origin start returns
`data.url` and a public `data.attemptId`, and sets a browser-binding cookie.
Callers cannot select callback or return destinations.

The callback consumes a five-minute, browser-bound attempt before exchanging its
code. Signature, issuer, audience, expiry and nonce checks precede identity lookup.
Success returns to `/console/` with a two-minute HttpOnly, `SameSite=Strict` receipt.
The starting tab posts `attemptId` to the provider's `/result` route and receives
the callback session's `sessionKey` once, only while that session cookie is current.
The exchange does not issue or extend a session.

On failure, the callback redirects to `/console/?authError=<route>` without
automatic retry. For example, `/console/?authError=oidc/staff` identifies the
`staff` route. A named provider that keeps the unkeyed route uses `authError=oidc`.
An authenticated identity attached to a disabled account gets
`authReason=account-disabled`, audited as `ACCOUNT_DISABLED`. Provider unavailability
gets `authReason=provider-unavailable`, audited as `PROVIDER_UNAVAILABLE`.
Other identity and admission refusals remain generic. An internal dependency
failure or uncertain commit gets `authReason=unavailable`; it is not an identity
denial and is not retried automatically.

With API metrics enabled, a configured callback handler increments
[`occ_sign_in_unmatched_callbacks_total`](../metrics.md#application-families)
when it rejects malformed input or finds no matching live attempt. These
refusals have no login audit. The counter groups all OIDC providers under
`oidc`. It excludes unknown routes and requests refused before that check,
such as requests over the admission limit.

Successful external login audits include the verified subject, user, method
and attempt IDs. For named OIDC, matched success and denial records include
[`details.providerId`](../../guides/topics/audit-log.md#investigate-an-external-sign-in),
even on the unkeyed route. Flat OIDC login records omit this field.

Provider failures log `authentication.provider-unavailable-warning` with the
provider, instance, step (`authorization`, `token` or `jwks`), and a bounded cause.
Causes include network errors, timeout, redirect, HTTP failure, oversized or malformed
response, provider error, and rejected client configuration. Logs omit tokens,
client secrets and response bodies. Check the endpoint, client credentials, TLS
trust and API egress. Each response body has a 64 KiB limit. Requests for one
exchange share a 10-second deadline.

## Recovery-only password sign-in

By default, enabled, enrolled users who know their password can still use it
after you enable a provider. Strangers who know an email address can spend
that account's password sign-in budget. `OCC_AUTH_PASSWORD_SIGN_IN=recovery-only` (Helm
`auth.passwordSignIn: recovery-only`; default `all`) removes that surface:
only the recovery account signs in with a password, and every other account uses
its attached Google or OIDC identity. It requires a configured provider;
startup and Helm refuse it otherwise, and any other value.

State uses the current stored designation before reading a password credential.
Every other email, existing or not, receives the ordinary `401` bad-credential
answer after the same password hashing, audited as `INVALID_CREDENTIALS`; no
other account's credential is read, so the answer reveals nothing. `GET /api/auth/providers`
reports `password: false`. The Console keeps the password form behind
**Recovery sign-in** while discovering sign-in methods, then adds the provider
buttons it supports. If all configured providers are unavailable, only the
recovery account can complete a new sign-in in this mode.

For locally managed accounts, keep `all` until you verify access for each enabled, enrolled user.

1. Obtain a complete, current roster of user IDs, including other
   administrators and accounts created at first OIDC sign-in. No API lists
   all accounts. Maintenance `status` counts cannot establish coverage.
2. As a human Installation administrator, check `GET /api/auth/recovery`
   and [read each account by ID](#session-and-recovery-controls) with
   `GET /api/auth/accounts/:userId`. Check `disabled` and `methods`. For each
   enabled, enrolled account except recovery, ensure at least one attached
   [Google](../../guides/deploy/google-sign-in.md#attach-and-detach) or
   [OIDC](../../guides/deploy/oidc-sign-in.md#attach-and-detach) identity belongs to a
   configured provider instance. Attach one if needed.
3. Have each of those users verify a fresh provider sign-in to the intended
   OCE account. Verify a fresh password sign-in for the recovery account.
   If the roster is incomplete or a check fails, keep `all`. Otherwise
   set `recovery-only` and upgrade.
4. Check the API startup logs. When logging is configured,
   `authentication.password-sign-in-warning` reports `EXTERNAL_IDENTITY_MISSING`
   for missing attachments. `skippedUserCount` counts the affected accounts.
   `skippedUserIds` contains at most 100 IDs and can omit filtered IDs even
   when `skippedUserIdsTruncated` is false. Reconcile against the full roster.
   A quiet log cannot prove access.

If you find gaps after the upgrade and no SCIM source is configured, restore
`all` and upgrade again. This
allows password sign-in for users who know their local password. First-login
OIDC enrollment gives users no usable password. Attaching a missing identity
takes effect without a restart.

State orders password-session creation with online recovery replacement. If the
move commits first, the former holder's login receives the same audited `401`,
even if its password was already verified. If session creation commits first,
that session remains valid after the move. Lock failure or an uncertain session
commit returns `503 DEPENDENCY_UNAVAILABLE` without a cookie or session key.

For SCIM, set `recovery-only`, upgrade, and verify the recovery administrator's
password sign-in. Then [enable SCIM and provision directory users](../../guides/deploy/scim-users.md#enable-directory-provisioning).

Without SCIM enabled, the setting gates new password sign-ins only. Password sessions that already
exist keep working until they expire (at most 8 hours): those of ordinary
accounts after the switch to `recovery-only`, and the former holder's after
`POST /api/auth/recovery` moves the designation. To end them at once, call
`POST /api/auth/accounts/:userId/revoke` for each account, which ends all of its
sessions, or run `purge-sessions` with
[stopped maintenance](../../guides/deploy/auth-maintenance.md).

An enabled SCIM source also excludes non-recovery password sessions and
unprovisioned identities on its OIDC provider. Directory accounts can use only
their original bound method, including while SCIM is disabled.

## Session and recovery controls

Password, Google and OIDC sessions share admission rules: an eight-hour lifetime without refresh, current account and
method checks, and required audit before a cookie is released or, on logout,
cleared. Older sessions without account/method binding are rejected; users sign in again.

Removing a provider instance leaves its methods intact. When OCC checks an
otherwise valid session while the instance is absent, it deletes that session
and audits `authentication.session.end` once with reason `PROVIDER_NOT_CONFIGURED`.
If you restore the instance before the check, an unexpired session can still
work. Removal alone leaves password sessions unchanged. Follow the
[provider change and rollback procedure](../../guides/deploy/oidc-operations.md#change-or-restore-providers).

After activation, startup fails if you remove every provider. The database
refuses sessions from older binaries. Returning to password-only sign-in needs
[stopped maintenance](../../guides/deploy/auth-maintenance.md#deactivate-external-sign-in).

The recovery user needs one local password, its Installation Principal, and
native IAM Installation `administer`; disabling it returns `409`. Keep its password
in protected custody; out-of-band database or policy changes can remove
it. Password login never depends on an external provider.

`POST /api/auth/recovery` (`userId`, `expectedCurrentUserId`, target
`expectedVersion`) moves the designation (`GET` reads it) to another qualifying
user. The caller needs every IAM grant of the current holder's Principal (else
`403`). The variable, like `auth:maintain activate --recovery-user`, then only
seeds first activation; a differing value warns, and each start re-checks the holder.
Disable SCIM before transferring recovery. The successor must be outside the
directory and have a working local password.

Account and recovery routes require a current human session and Native IAM
Installation `administer`. For `GET /api/auth/accounts/:userId` and
`GET /api/auth/recovery`, send the exact configured `Origin` or use a browser
fetch from the Console origin. When a GET has no `Origin`, the controller
requires the configured Console `Host`, `Sec-Fetch-Site: same-origin`,
`Sec-Fetch-Mode: cors` or `same-origin`, and `Sec-Fetch-Dest: empty`.

Account and recovery mutations require the exact configured `Origin`. For a
mutation that takes `expectedVersion`, the caller must also hold every IAM grant
of the target account's Principal. For a recovery move, this check applies to the
current holder. A refusal returns `403` and records
`ACCOUNT_PRINCIPAL_GRANTS_NOT_COVERED` with the affected `userId` and `principalId`.
Agent `administer` counts for a delegated Agent `read_logs` grant, as for
[service keys](service-api-keys.md#issuance).
After locking, State rechecks caller authority, target coverage and the
recovery successor, then the session. Policy stays stable through commit.
Lock contention returns retryable `503`; lost caller authority or target coverage
returns `403` without mutation. Stale `expectedVersion`, disabled targets or
successors lacking Installation `administer` return `409 RESOURCE_CONFLICT`.

Send the version just read, such as `{"expectedVersion":1}`:

| Operation                                                  | Effect                                                                                              |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `POST /api/auth/accounts/:userId/disable`                  | Disables a local account and invalidates sessions and pending proofs. Refuses the recovery account. |
| `POST /api/auth/accounts/:userId/enable`                   | Re-enables a locally managed account. Users sign in again.                                          |
| `POST /api/auth/accounts/:userId/revoke`                   | Revokes sessions and pending proofs without changing activation.                                    |
| `POST /api/auth/accounts/:userId/methods/:methodId/detach` | Removes a locally managed external identity and ends sessions. Password methods return `409`.       |

`POST /api/auth/accounts/:userId/enrol` (no body) enrolls a skipped account holding
its Principal and one password. These operations serialize with session issuance
and leave IAM grants unchanged.

Directory accounts reject local activation and method changes. A
[SCIM User deletion](../../guides/deploy/scim-users.md) permanently retires
the account. Reprovisioning the same identity creates a new Principal.

An unknown administrative COMMIT returns `503 DEPENDENCY_UNAVAILABLE` with an
unknown-outcome message, never success, automatic replay, or compensation. An
account read shows present state, **not a receipt**: the original transaction may
still be running. Resolve uncertainty before choosing a new action and version.
Password reset and deletion remain deferred.

These account and recovery routes need Google or OIDC sign-in. In the
password-only profile an authorized administrator receives
`409 RESOURCE_CONFLICT` naming that requirement; the profile has no account
version, disabled state, or session binding, so it cannot disable an account or
revoke its sessions online. Enable an external provider to use these controls.

Password sign-in has the password-only profile's
[failure-counting limit](../authentication.md#session-lifecycle). Only failed
sign-ins spend the budget. Once it runs out, the API delays the response.
The recovery account and Installation administrators eligible for password
sign-in can still sign in on that attempt with the correct password. Under
`recovery-only`, only the recovery account can do so. If the limit blocks
sign-in, the API returns `429` with `Retry-After`. A browser with a valid
[known-device cookie](../authentication.md#known-devices) for the email spends its own
budget instead.

The controller limits start, callback and result requests separately. Each
step allows 30 requests per minute per key across Google and OIDC. Start and
result each allow four active requests per key and eight in total. With one
provider, callback has the same limits. With two or more providers, each provider
can handle up to two active callbacks per key and four in total. Across all providers,
multiply those limits by the number of configured providers, including Google
if enabled. With Google and flat OIDC, the combined limits stay at four per
key and eight in total. Each provider can now use only half, even when the
other is idle.

With [trusted proxies](../cheatsheets/environment-variables.md#controller-and-authentication),
the key is the client address. Without them, callback and result use the browser's
attempt and receipt cookies, respectively. Start has no per-key limit in this case.
The active request cap and the 1,000 pending attempts (oldest evicted) still apply.
Startup and Helm's install notes warn
([trusted proxies](../settings/production.md#external-sign-in-and-trusted-proxies)).
Each admission table holds up to 4,096 keys. Limits are per controller.
