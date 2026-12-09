# Operate OIDC sign-in

Use the namespace and API Deployment from your [OIDC setup](oidc-sign-in.md#configure-the-chart).
The examples use `openclaw-system` and `openclaw-enterprise-api`.

## Check settings before an image upgrade

[Run preflight](production-upgrade.md#rehearse-before-the-maintenance-window)
with the selected controller image. Rendering alone cannot check Secret values.
The API Job parses its own environment and disables Kubernetes Service links.
Before stopping writers, check variable names added only to the serving API
by Service links, admission policies or local overrides. For example, a Service
named `occ-auth-oidc-proxy` can add `OCC_AUTH_OIDC_PROXY_SERVICE_HOST`.
The API rejects that unknown name even if OIDC is off. Resolve collisions
before upgrading. Keep inputs unchanged through recovery. Resume skips this check.

For `API sign-in check failed`, confirm cleanup and check that the image
includes the sign-in parser. Review chart settings and referenced Secrets
privately against the [startup rules](../../reference/settings/oidc.md#startup-checks-for-both-configurations).
For example, rename an OIDC button labeled Google if Google sign-in is enabled.

Correct authentication settings outside the image upgrade. Follow the
[provider change](#change-or-restore-providers) or [secret rotation](#rotate-the-client-secret)
procedure. Repeat preflight with fresh evidence. After rollout, verify sign-in
and account access.

## Change or restore providers

A provider key or callback change preserves attachments if the issuer and client ID
stay the same. Changing the issuer or client ID creates a new instance.
Removing settings leaves old methods in place. Restoring the same pair can
allow fresh sign-in and [restore access with an unexpired cookie](../../reference/authentication/external-sign-in.md#session-and-recovery-controls).

For example, to name your existing provider `primary`, move its settings to
the `OCC_AUTH_OIDC_PRIMARY_` prefix and set `OCC_AUTH_OIDC_PROVIDERS=primary`
during the stopped change below. Keep the issuer and client ID. Omit a blank
label or set `OCC_AUTH_OIDC_PRIMARY_DISPLAY_NAME` to `single sign-on` to keep
the old default. To keep the browser URL, set `OCC_AUTH_OIDC_PRIMARY_LEGACY_CALLBACK=true`.
Either way, update provisioning to use `providers/oidc/primary` with
`expectedIssuer` and `expectedClientId`.

1. Verify recovery password access. Save the settings and account mappings
   privately. [Identify the old methods](#identify-an-attached-method) while
   you can verify them. Register new callbacks first. Plan a working sign-in
   for each user. To keep both trusted instances available, you can stage
   them as named providers with a [compatible Console](oidc-sign-in.md).
   For Helm, [check the complete values](#manage-multiple-oidc-providers) now.
2. Restrict ingress and pause provisioning. Resolve writes already sent and
   discard queued requests. A current account read alone cannot settle an
   uncertain write. At each switch, follow the [stopped change procedure](production-installation.md#enable-external-browser-sign-in).
   Drain and stop the old controller. It can accept a named request that
   matches its old settings. Keep ingress restricted throughout.
   Apply the prepared settings while writers are stopped.
3. Start one controller. Check the routes in `GET /api/auth/providers`.
   Update scripts to [attach by key, issuer and client ID](oidc-sign-in.md#attach-and-detach)
   for every named provider. Attach verified subjects for new instances.
4. Have each affected active user verify a fresh sign-in to the original
   account with a method they will keep. Stop if that fails. Detach retired
   methods and repeat sign-in. Use the same stopped procedure to remove
   obsolete settings. Remove unused callbacks from the IdP.
   Removing the last external provider requires [stopped deactivation](auth-maintenance.md#deactivate-external-sign-in).
5. Check recovery, expected access and admission refusals before reopening.
   Keep disabled accounts disabled. Review enrollment because a detached
   identity can still qualify for a new account. Resume provisioning with new requests.

For **rollback**, repeat these steps with the previous settings. Before
restoring a provider, detach methods that must stay retired. If only sessions
must end, [revoke account sessions](../../reference/authentication/external-sign-in.md#session-and-recovery-controls).
Revocation permits fresh sign-in. Restoring settings cannot undo account
changes. Verify identity and access again before reattaching any method.

An unconsumed sign-in attempt can match again if you restore its issuer,
client ID, secret, enrollment policy and callback URL within five minutes
of starting it. To rule out earlier attempts, keep callbacks closed until
five minutes after the last old start.

For **any switch to flat settings**, including replacement of one flat
provider with another, verify the sole issuer and client before rebuilding
requests. An old request can attach the same subject under the wrong client.
Keep ingress restricted if you cannot verify access.

## Manage multiple OIDC providers

For each change or rollback, prepare one complete protected Helm values file.
If you use a profile, update its source and preserve any Helm overrides.
Keep the recovery ID, password policy, required CA trust and unrelated settings.

Helm merges maps. Even `providers: {}` can retain entries from earlier files
or reused release values. Run `helm template --is-upgrade` offline with the
intended chart, release name, namespace and this file alone. Keep the output
private. Check the API Deployment for the expected keys, callback settings, Secret
references and recovery ID. Stop on any difference.

During the [stopped change](#change-or-restore-providers), run
`helm upgrade --reset-values` with that chart and complete file. Wait for the
API rollout. Verify every remaining route and recovery access before reopening.

### Remove an OIDC provider

If this is the last external provider, use [stopped deactivation](auth-maintenance.md#deactivate-external-sign-in).
Otherwise, follow [Change or restore providers](#change-or-restore-providers).
Prepare these values for the removal step.

- With other OIDC providers, delete the retired entry. Preserve the remaining
  [quoted keys and settings](../../reference/settings/oidc.md#multiple-oidc-providers).
- With Google alone, preserve its Secret and domain restrictions. Replace
  `auth.oidc` with `{enabled: false}`. Expect no `OCC_AUTH_OIDC_*` variables
  or OIDC CA mount. In a profile, omit `controlPlane.oidc`.

## Identify an attached method

Compare `data.methods` from `GET /api/auth/accounts/:userId` before and after
one [confirmed attachment](oidc-sign-in.md#attach-and-detach) with no other
changes. For a new attachment, expect one added method with the exact subject
and an account version increase of one. Record its `methodId`, full `providerId`
and `subject` privately with the verified issuer, client ID and user ID.

If the identity is already attached, success adds no method or attachment
audit. Identify the existing method in one of these ways.

- Match the full provider ID, subject, user ID and method ID to your verified record.
- With approved database access, use `authentication.method.attach` only if
  you can trace it to the verified request. Match `details.userId` and `details.methodId`
  to the current account and check the subject. The event omits the issuer,
  client, provider ID and subject.
- [Trace a successful sign-in](../topics/audit-log.md#investigate-an-external-sign-in)
  through a verified route while its mapping is stable.

Stop if you cannot identify exactly one method or the evidence conflicts.
A label, provider ID prefix or subject alone can match multiple methods.

## Rotate the client secret

For an in-place Secret update, restart the API once. Workers and ingress can keep
running. Existing sessions and attachments survive because the issuer and client ID
stay the same. PostgreSQL retains pending attempts across the restart. Each attempt
is bound to the secret used at sign-in start, so users of the rotated provider must
start again. Unexpired attempts for unchanged providers can finish as usual.

1. Create the new secret in the IdP. If the IdP can keep the previous secret valid for a
   grace period, as Keycloak's client-secret rotation policy can, sign-in keeps working
   until step 3. Otherwise, do steps 2 and 3 together. If the IdP rejects the
   old secret, the API reports `PROVIDER_UNAVAILABLE` and logs `client_rejected`
   for that provider.
2. Save the new secret as UTF-8 in a protected file without an extra newline.
   Find the provider under `auth.oidc` or `auth.oidc.providers.<key>`. Replace
   `name` and `key` below with its `secretName` and `clientSecretKey`. Set
   `file` to the protected file for that provider. The example shows the defaults
   for flat settings.

   If a tool manages the Secret, update its source and wait for confirmation.
   For a mutable Secret you manage directly, use a private terminal and
   replace only the client secret.
   This leaves the client ID under `clientIdKey` (default `client-id`) and other
   keys intact. Stop if the update fails or its outcome is uncertain.

   ```bash
   set -o pipefail
   name=occ-oidc-login
   key=client-secret
   file=/secure/occ/oidc-client-secret
   jq -en --arg key "$key" --rawfile value "$file" '
     select($value != "") |
     [{op: "replace", path: ("/data/" + $key), value: ($value | @base64)}]
   ' | kubectl -n openclaw-system patch secret "$name" \
         --type=json --patch-file=/dev/stdin
   ```

   For an immutable Secret, create a replacement with the same client ID.
   Update `secretName` through the [stopped change procedure](#change-or-restore-providers).
   Skip step 3 after that rollout. Keep the old Secret while
   another consumer or rollback needs it.

3. After confirming an in-place update, restart the API and wait for it.

   ```bash
   kubectl -n openclaw-system rollout restart deployment/openclaw-enterprise-api
   kubectl -n openclaw-system rollout status deployment/openclaw-enterprise-api --timeout=5m
   ```

   The API Deployment uses `Recreate`, so it answers `503` while the old Pod stops and
   the new one starts. The worker keeps running.

4. Verify fresh sign-in through the rotated provider and check the recovery
   password. Retire the previous client secret at the IdP when rollback no
   longer needs it.

On the production qualification install, sign-in was unavailable for about 14 seconds
end to end, about 7 of them as API `503`s.

## Rotate the IdP signing key

For a planned rotation, publish the new public key under a distinct `kid` in
the IdP's JSON Web Key Set (JWKS) before switching signers. Verify a fresh
sign-in. Keep the old public key published until callbacks using it finish.
The API fetches the JWKS after token exchange. No API restart is needed, and
existing OCE sessions survive rotation.

## Read an outage

- **The browser cannot reach the IdP.** Check the IdP and the browser's
  connection. If no callback reaches OCE, there is no callback failure for
  OCE to log or audit.
- **The API cannot complete token exchange or fetch the JWKS.** Both requests
  share a 10-second deadline. For example, an outage on the keyed `staff` route
  redirects the browser to `/console/?authError=oidc/staff&authReason=provider-unavailable`.
  The unkeyed callback uses `/console/?authError=oidc&authReason=provider-unavailable`,
  including when a named provider keeps that callback.
  Try later or use the recovery password. Check the `PROVIDER_UNAVAILABLE`
  audit reason and the `step` and `cause` in the
  [`authentication.provider-unavailable-warning` log](../../reference/authentication/external-sign-in.md#browser-callback-and-audit).

For `timeout` or `connect_refused`, check IdP health. From the API Pod's network,
resolve the token and JWKS hostnames. Compare each address with the egress rules
that apply to the Pod. If a load balancer changed addresses, a fixed allowlist
may still permit only the old ones. Verify the new destinations before updating
the allowlist in your deployment configuration. Check TLS to each address with
the configured hostname and the API's trusted CAs. With valid settings, restored
connectivity needs no API restart.

If the IdP offers stable private HTTPS endpoints, you can set
[`tokenUrl` and `jwksUrl` for that provider](../../reference/settings/oidc.md)
to those URLs. Verify both endpoints before switching. The API sends the client
secret to the token URL. Keep the browser's authorization URL, issuer and client
ID unchanged. The signed `iss` must match the issuer exactly. Use the
[stopped change procedure](#change-or-restore-providers).

After either repair, verify a fresh browser sign-in to the expected account and
check the recovery administrator's password sign-in.

For `client_rejected`, check the client ID, secret, authentication method and
authorization-code grant. If only the secret changed,
[update the Secret and restart the API](#rotate-the-client-secret).

Existing sessions remain valid during an IdP outage. The recovery account
can sign in with its password. Under `passwordSignIn: all`, other enabled,
enrolled users can also use a known password. OIDC enrollment provides none.

For `EXTERNAL_IDENTITY_REJECTED`, the Console can suggest attaching an identity.
Token verification can fail with the same redirect.
Check ID token verification, including signature, issuer, audience, expiry
and nonce. Confirm the provider instance before changing attachments.
A disabled account returns `authReason=account-disabled`. A callback failure
in OCE's database or audit store returns `authReason=unavailable`.

### First GitHub sign-in fails through Keycloak

If returning users can sign in but new users see a 404, check where the browser
goes after GitHub returns to Keycloak. In Keycloak 26.7.5, a path-filtering proxy
can block `GET /realms/<realm>/broker/after-first-broker-login` after Keycloak
creates the user but before it links GitHub. A retry can then fail with HTTP 409
and “User with email … already exists.”

Allow that exact GET under the issuer’s context path. Forward the query string
and cookies without logging them. Keep administration routes private. Test first
and repeat sign-in through the proxy with a fresh eligible account. Confirm both
sign-ins return the same subject and the expected group claim if required.

Fixing the route leaves existing account conflicts unresolved. Check the
[Keycloak subject](oidc-keycloak.md#find-a-persons-subject), linked GitHub ID and
OCE account before recovery. An email match alone is insufficient to link or
delete an account.

## Offboard a person

For a [SCIM account](scim-users.md#user-provisioning-and-sign-in), deactivate the
user in the directory and confirm the change reached OCE. Revoke service keys separately.

For a locally managed account, disabling the user in the IdP stops
new sign-ins at the IdP, before OCE sees them, so OCE writes no audit row. The person's
OCE sessions continue until they expire (at most 8 hours, and a person may hold
several), and their service keys work until revoked.

To end access, follow [Remove a person](../topics/iam.md#remove-a-person): disable the
OCE account, which ends every session at once, then find and revoke the person's service
keys. Disable the user in the IdP as well. Sign-out in OCE is local: while the IdP
session lives, one click signs the person in again.

## Check the audit record

Use approved database access to read sign-in records in `occ.audit_events`.
To find a specific attempt, see [Investigate an external sign-in](../topics/audit-log.md#investigate-an-external-sign-in).

Sign-in rows have the action `authentication.login` and an `outcome` of `success`
or `denied`. For external sign-ins, `details.provider` identifies the family
(`oidc` or `google`). Use `details.providerId` to distinguish named OIDC
instances, including one that keeps the legacy callback.
Flat OIDC login records omit `providerId`. A denial records its reason in
`details.__occAuditMetadata.reasonCode`.

```sql
SELECT occurred_at, outcome,
       details -> '__occAuditMetadata' ->> 'reasonCode' AS reason_code,
       details ->> 'provider' AS provider,
       details ->> 'providerId' AS provider_id
FROM occ.audit_events
WHERE action = 'authentication.login'
  AND occurred_at > now() - interval '1 hour'
ORDER BY occurred_at;
```

Account changes have their own actions, such as `authentication.method.attach` and
`authentication.account.disable`.

## Related

- [Enable OIDC sign-in](oidc-sign-in.md)
- [Keycloak for OIDC sign-in](oidc-keycloak.md)
- [Sign-in maintenance](auth-maintenance.md)
- [External sign-in reference](../../reference/authentication/external-sign-in.md)
