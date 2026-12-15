# Operate OIDC sign-in

Use the namespace and API Deployment from your [OIDC setup](oidc-sign-in.md#configure-the-chart).
The examples use `openclaw-system` and `openclaw-enterprise-api`.

## Check settings before an image upgrade

[Run preflight](production-upgrade.md#rehearse-before-the-maintenance-window)
with the candidate image (Helm rendering alone cannot check Secret values, and
resume skips this check). The chart disables Kubernetes Service links on
control-plane Pods, matching the preflight Job. Still check any
`OCC_AUTH_OIDC_*` names injected only into the serving API by custom admission
policies or local overrides—unknown names fail startup even when OIDC is off.

On `API sign-in check failed`, confirm cleanup, verify the image includes the
parser, and review chart values and Secrets privately against the
[startup rules](../../reference/settings/oidc.md#startup-checks-for-both-configurations).
Fix auth settings outside the image upgrade via
[provider change](#change-or-restore-providers) or
[secret rotation](#rotate-the-client-secret), then repeat preflight with fresh
evidence.

## Retire a Group mapping

When you remove the last rule for a Group or remove its provider, you must withdraw the Group's bindings in the same stopped change. Otherwise, open sessions and other sign-in methods can still use those grants. Use a dedicated Group for each set of grants you plan to retire together.

1. Identify every binding for the Group. Move any grants you must keep to a separate Group and verify access first. For each binding you plan to withdraw, choose an operation and scope that a member can access only through that binding. Confirm the operation succeeds. With the same account, confirm that an independently granted operation also succeeds.
2. During the [stopped change](production-installation.md#enable-external-browser-sign-in), remove the rule or provider and the Group's entries in `iam.roleBindings` together. For provider changes, follow [Change or restore providers](#change-or-restore-providers). Apply the same IAM configuration to the API and worker.
3. Restart both. When the configuration no longer declares the Group, OCC deletes its memberships and the Group. Check for `openclaw.iam.access_bindings.delete` and `openclaw.iam.groups.delete` in the audit log. If another binding prevents startup, follow [IAM configuration recovery](../../reference/authorization/default-users.md#how-occ-applies-the-configuration).
4. Before reopening ingress, repeat the checks with the same account and a valid session or retained sign-in method. Verify that IAM denies each operation at the scope where you withdrew its binding and that the independently granted operation still succeeds. For example, if you withdrew `namespace:read`, expect `GET /namespaces/<id>` to change from `200` to `403` for that Namespace. If either result is unexpected, check the bindings before you resume service.

## Change or restore providers

If you retire a provider that maps Groups, [retire its mapped grants](#retire-a-group-mapping) during the same change.

Key or callback changes preserve attachments while issuer and client ID stay
fixed; changing either creates a new instance. Removing settings leaves old
methods attached, so restoring the same pair re-enables sign-in and
[unexpired cookies](../../reference/authentication/external-sign-in.md#session-and-recovery-controls).
See [Multiple OIDC providers](../../reference/settings/oidc.md#multiple-oidc-providers)
for `OCC_AUTH_OIDC_<KEY>_*` prefixing, `DISPLAY_NAME`, and `LEGACY_CALLBACK`
rules.

1. Verify recovery password access, save current settings/mappings privately,
   [identify existing methods](#identify-an-attached-method), register new
   callbacks, and plan a working sign-in per user (stage two trusted instances
   as named providers with a [compatible Console](oidc-sign-in.md) if needed;
   for Helm, [prepare the complete values](#manage-multiple-oidc-providers) now).
2. Restrict ingress, pause provisioning, settle in-flight writes (discard
   queued ones), and drain/stop the old controller per the
   [stopped change procedure](production-installation.md#enable-external-browser-sign-in).
3. Start one controller, inspect `GET /api/auth/providers`, update scripts to
   [attach by key, issuer and client ID](oidc-sign-in.md#attach-and-detach)
   for named providers, and attach verified subjects for new instances.
4. Have affected users verify fresh sign-in with a retained method, detach
   retired methods, and remove obsolete settings/callbacks (removing the last
   external provider requires [stopped deactivation](auth-maintenance.md#deactivate-external-sign-in)).
5. Recheck recovery, access, disabled accounts, admission refusals and
   enrollment rules before reopening ingress and provisioning.

For **rollback**, repeat these steps after detaching methods that must stay
retired (to end sessions only,
[revoke account sessions](../../reference/authentication/external-sign-in.md#session-and-recovery-controls)).
To rule out earlier unconsumed attempts, keep callbacks closed for 5 minutes
after the last old start. Before any **switch to flat settings**, verify the
sole issuer and client ID before rebuilding provisioning requests.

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

[Withdraw mapped Group bindings](#retire-a-group-mapping) as part of the removal. If this is the last external provider, use [stopped deactivation](auth-maintenance.md#deactivate-external-sign-in).
Otherwise, follow [Change or restore providers](#change-or-restore-providers).
Prepare these values for the removal step.

- With other OIDC providers, delete the retired entry. Preserve the remaining
  [quoted keys and settings](../../reference/settings/oidc.md#multiple-oidc-providers).
- With Google alone, preserve its Secret and domain restrictions. Replace
  `auth.oidc` with `{enabled: false}`. Expect no `OCC_AUTH_OIDC_*` variables
  or OIDC CA mount. In a profile, omit `controlPlane.oidc`.

## Identify an attached method

Diff `data.methods` from `GET /api/auth/accounts/:userId` before and after a
single [confirmed attachment](oidc-sign-in.md#attach-and-detach) (expect one
added method and version `+1`), and record `methodId`, full `providerId`,
`subject`, issuer, client ID and user ID privately. If already attached, match
your record, trace `authentication.method.attach` (`details.userId`,
`details.methodId` and `details.providerId`—issuer, client and subject are
omitted), or
[trace a successful sign-in](../topics/audit-log.md#investigate-an-external-sign-in).
Stop if evidence conflicts; a label, provider ID prefix or subject alone is
ambiguous.

## Rotate the client secret

Restart the API once to load the new client secret (workers and ingress keep
running). Existing sessions and attachments survive; pending attempts for the
rotated provider must restart while other providers' attempts continue.

1. Create the new secret in the IdP (use a grace period if supported, or run
   steps 2–3 together; a rejected secret reports `PROVIDER_UNAVAILABLE` and logs
   `client_rejected`).
2. Save the new secret to the protected file without a trailing newline (for a
   named provider, use its `secretName` and `clientSecretKey` under
   `auth.oidc.providers.<key>`) and patch the mutable Secret in place (for an
   immutable Secret, create a replacement with the same client ID and update
   `secretName` through the [stopped change procedure](#change-or-restore-providers),
   skipping step 3):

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

3. Restart the API and wait for rollout (brief `503` during `Recreate`):

   ```bash
   kubectl -n openclaw-system rollout restart deployment/openclaw-enterprise-api
   kubectl -n openclaw-system rollout status deployment/openclaw-enterprise-api --timeout=5m
   ```

4. Verify fresh IdP sign-in and recovery password sign-in, then retire the old
   secret in the IdP.

On the production qualification install, sign-in was unavailable for ~14s end to
end (~7s of API `503`s). Changing the issuer or client ID creates a new provider
instance; see [Changes, rotation and outages](oidc-sign-in.md#changes-rotation-and-outages).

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

For stable private IdP endpoints, point
[`tokenUrl` and `jwksUrl`](../../reference/settings/oidc.md) for that provider
to them while keeping the authorization URL, issuer and client ID fixed, then
apply the change through the [stopped change procedure](#change-or-restore-providers).
After either repair, verify fresh browser sign-in and recovery password sign-in.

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

Account changes have their own actions, such as `authentication.method.attach`,
`authentication.account.disable`, and, for
[Group mappings](../../reference/authentication/team-enrollment.md#map-claim-values-to-groups),
`authentication.group.enrol` and `authentication.group.unenrol`.

## Related

- [Enable OIDC sign-in](oidc-sign-in.md)
- [Keycloak for OIDC sign-in](oidc-keycloak.md)
- [Sign-in maintenance](auth-maintenance.md)
- [External sign-in reference](../../reference/authentication/external-sign-in.md)
