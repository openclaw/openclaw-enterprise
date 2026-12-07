# Operate OIDC sign-in

Use the namespace and API Deployment from your [OIDC setup](oidc-sign-in.md#configure-the-chart).
The examples use `openclaw-system` and `openclaw-enterprise-api`.

## Rotate the client secret

Restart the API once to load the new client secret. Workers and ingress can keep
running. Existing sessions and attachments survive because the issuer and client ID
stay the same. PostgreSQL retains pending attempts across the restart. Each attempt
is bound to the secret used at sign-in start, so users of the rotated provider must
start again. Unexpired attempts for unchanged providers can finish as usual.

1. Create the new secret in the IdP. If the IdP can keep the previous secret valid for a
   grace period, as Keycloak's client-secret rotation policy can, sign-in keeps working
   until step 3. Otherwise the IdP refuses the running API from this moment: each new token
   exchange for that provider fails as `PROVIDER_UNAVAILABLE` with `cause: client_rejected` until the API
   restarts, so do steps 2 and 3 at once.
2. Save the new secret as UTF-8 in a protected file without an extra newline.
   Find the provider under `auth.oidc` or `auth.oidc.providers.<key>`. Replace
   `name` and `key` below with its `secretName` and `clientSecretKey`. Set
   `file` to the protected file for that provider. The example shows the defaults
   for a single provider.

   If a tool manages the Secret, update its source and wait for the change.
   Otherwise, use `jq` and `kubectl` to replace only the client secret.
   This leaves the client ID under `clientIdKey` (default `client-id`) and other
   keys intact. Confirm the update before restarting the API.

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

3. Restart the API and wait for it:

   ```bash
   kubectl -n openclaw-system rollout restart deployment/openclaw-enterprise-api
   kubectl -n openclaw-system rollout status deployment/openclaw-enterprise-api --timeout=5m
   ```

   The API Deployment uses `Recreate`, so it answers `503` while the old Pod stops and
   the new one starts. The worker keeps running.

4. Sign in through the IdP in a browser at the Console, and check the recovery
   administrator's password sign-in. Then retire the old secret in the IdP if it kept one.

On the production qualification install, sign-in was unavailable for about 14 seconds
end to end, about 7 of them as API `503`s.

Changing the issuer or client ID creates a new provider instance; see
[Changes, rotation and outages](oidc-sign-in.md#changes-rotation-and-outages).

## Rotate the IdP signing key

For a planned rotation, publish the new public key under a distinct `kid` in
the IdP's JSON Web Key Set (JWKS) before switching signers. Verify a fresh
sign-in. Keep the old public key published until callbacks using it finish.
The API fetches the JWKS after token exchange. No API restart is needed, and
existing OCE sessions survive rotation.

## Manage multiple OIDC providers

When `auth.oidc.providers.<key>` configures multiple IdPs, lifecycle changes remain
isolated to the affected provider instance:

- To [rotate one client secret](#rotate-the-client-secret), update that provider's
  dedicated Secret and restart the API.
- **Change one provider's issuer or client ID:** Changing either creates a new
  provider instance for that provider only. Sessions issued under the old
  `(issuer, clientId)` instance end lazily on their next request with
  `PROVIDER_NOT_CONFIGURED`, while sessions for unchanged providers keep working.
  Attach identities under the updated provider before detaching old methods.

### Remove an OIDC provider

If no external provider will remain, follow
[stopped deactivation](auth-maintenance.md#deactivate-external-sign-in).
The API requires an external provider while the recovery designation exists.

Otherwise, verify that users can sign in another way. Prepare a complete
protected values file. Keep `auth.recoveryUserId`, the password policy and
unrelated settings.

- **Another OIDC provider remains.** Delete only the retiring entry from
  `auth.oidc.providers`. Keep OIDC enabled. Preserve the remaining quoted
  provider keys (for example, `"corp":`, `"on":` — Helm's YAML 1.1 parser
  rewrites unquoted `on`/`yes`/`off`/`no` to booleans), callbacks, enrollment
  and required CA trust.
- **Only Google remains.** Keep Google enabled with its Secret and domain
  restrictions. Replace `auth.oidc` with `{enabled: false}`. Remove all
  provider entries, single-provider settings, enrollment, `caSecretName`
  and `caSecretKey` from that section. With OIDC enabled, an empty provider
  map selects single-provider sign-in.

Helm merges maps. Earlier files or reused release values can restore deleted
entries even with `providers: {}`. Run `helm template --is-upgrade` offline
with the installed chart version, release name, namespace and this file alone.
Keep the output private. Check the API Deployment for the intended providers
and recovery ID. If only Google remains, expect no `OCC_AUTH_OIDC_*` variables.

Run `helm upgrade --reset-values` with the same chart and complete file.
Wait for the API rollout. Verify fresh sign-in through each remaining provider
and with the recovery password.

Sessions from the removed provider end on their next request. OCE records
`authentication.session.end` with `PROVIDER_NOT_CONFIGURED`. Sessions from
other providers and password sessions stay active. If you detach an obsolete
method, that action ends all sessions for its account.

## Read an outage

- **The browser cannot reach the IdP.** Check the IdP and the browser's
  connection. If no callback reaches OCE, there is no callback failure for
  OCE to log or audit.
- **The API cannot complete token exchange or fetch the JWKS.** Both requests
  share a 10-second deadline. For example, an outage on the keyed `staff` route
  redirects the browser to `/console/?authError=oidc/staff&authReason=provider-unavailable`.
  The unkeyed callback uses `/console/?authError=oidc&authReason=provider-unavailable`,
  including when a named provider keeps that callback.
  The Console suggests trying later or using **Recovery sign-in** in
  `recovery-only` mode. Check the `PROVIDER_UNAVAILABLE` audit reason and
  the `step` and `cause` in the
  [`authentication.provider-unavailable-warning` log](../../reference/authentication/external-sign-in.md#external-sign-in-profile).

For `timeout` or `connect_refused`, check IdP health. From the API Pod's network,
resolve the token and JWKS hostnames. Compare each address with the egress rules
that apply to the Pod. If a load balancer changed addresses, a fixed allowlist
may still permit only the old ones. Verify the new destinations before updating
the allowlist in your deployment configuration. Check TLS to each address with
the configured hostname and the API's trusted CAs. With valid settings, restored
connectivity needs no API restart.

If the IdP offers stable private HTTPS endpoints, you can set
[`auth.oidc.tokenUrl` and `auth.oidc.jwksUrl`](../../reference/settings/oidc.md)
to those URLs. Verify both endpoints before switching. The API sends the client
secret to the token URL. Keep the browser's authorization URL, issuer and client
ID unchanged. The signed `iss` must match the issuer exactly. During maintenance,
apply the [chart values](oidc-sign-in.md#configure-the-chart) with `helm upgrade`
and wait for the API rollout. Replacing the API Pod briefly interrupts service.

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

OCE does not learn when the IdP disables someone. Disabling the user in the IdP stops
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
(`oidc` or `google`). Named OIDC sign-ins also record `details.providerId`,
the issuer and client instance, even on the legacy callback. Older rows can
lack this field. A subject alone can refer to different people across providers.
A denial records its reason in `details.__occAuditMetadata.reasonCode`.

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
