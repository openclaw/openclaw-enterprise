# Upgrade from direct GitHub sign-in to OIDC

Follow this procedure before installing a release that replaces direct GitHub
sign-in with [OIDC enrollment](../../reference/authentication/team-enrollment.md).
Qualify the selected broker before reopening access.

The outcome is one OCE account per existing person, with the same user ID,
Principal, resource ownership, and grants. OIDC sign-in must work before removing
the old sign-in path. New users then receive the configured initial Role and
Group memberships through OIDC enrollment.

## Prepare recovery and identity mapping

1. Follow the [upgrade checklist](upgrade-checklist.md) for backups, image
   selection, and a maintenance window. Verify the local recovery administrator's
   password sign-in before changing external authentication. Keep its credentials
   protected and available throughout the upgrade.
2. Configure the selected IdP using the [OIDC sign-in guide](oidc-sign-in.md).
   Verify its issuer, client ID, callback, TLS trust, and API egress.
   [Check values that contain dollar signs](#preserve-oidc-values-during-a-chart-upgrade).
   If an OIDC
   provider is already configured, use that instance; a different issuer or
   client ID changes identity links and needs a separate reviewed change.
3. Record the existing OCE user ID, Principal, external methods, and intended
   OIDC subject for each person. Obtain the subject from the trusted IdP. Never
   derive it from a GitHub numeric ID, login name, or email address. There is no
   public account-list API; use existing account records and the account detail
   operation for known user IDs.
4. [Qualify the IdP's membership mapping](#qualify-membership-mapping-and-freshness)
   and verify the standard `email` and `email_verified` claims needed for new
   accounts.

## Qualify membership mapping and freshness

Configure the IdP to emit custom admission values in the ID token's `groups`
array. For example, this enrollment rule admits members of one team:

```yaml
admission:
  groupsClaim: groups
  anyOf: ["github:team:example/platform"]
```

The IdP must emit `github:team:example/platform` only for an active member of
both the `example` organization and its `platform` team. This preserves the
current GitHub admission check. For organization-wide admission, it can emit
`github:org:example` for active organization members. Listing both values in
`anyOf` admits either match; it does not restrict organization members to that
team. These strings are operator-defined claim values, not GitHub-specific OCE
settings. `groupIds` separately selects local OCE Groups.

Before retiring live GitHub checks, document the maximum acceptable delay from
loss of eligibility to refusal of a new OCE sign-in. For the team rule above,
verify removal from the team and from the organization against that limit,
including sign-ins that reuse an existing IdP or broker session. Record the group
source, refresh behavior, chosen limit, and observed results. If the replacement
exceeds the limit, do not cut over. A newly issued ID token or fresh OCE account
proof does not establish that the IdP's membership data is current.

## Prove OIDC access for existing users

Close general ingress and use
[restricted access](auth-maintenance.md#close-ingress-and-use-restricted-access)
throughout attachment, target installation, and verification. Keep it restricted
until the reopening step below, even if a linked procedure says to reopen it.
The old release's OIDC path does not enforce admission claims.

On a release supporting both providers, enable OIDC alongside GitHub during
[stopped maintenance](auth-maintenance.md#stop-every-writer). If the previous
chart requires GitHub alone for `agentNativeAdmin.sessionMode: host-only-exchange`,
set `agentNativeAdmin.enabled: false` and remove the session-mode override for
this step. Disabling native admin alone leaves that chart guard active. Agent
browser access is unavailable while native admin is disabled. Run the checks through the
restricted Console on one serving controller of the previous release.

For each eligible account, use the administrator
[OIDC attachment procedure](oidc-sign-in.md#attach-and-detach). Read the current
account version immediately before attachment. Attachment invalidates the
account's sessions, so the person must sign in again. Disabled accounts stay
disabled; conflicting identities require administrator resolution.

Have the person sign in through OIDC. Verify that the session's user ID matches
the recorded account, and exercise an existing permitted resource operation and
an operation outside its grants. Confirm that resource ownership did not change.
Keep a list of verified accounts and unresolved conflicts. Do not proceed while
an active user depends only on the path being removed.

Existing accounts require explicit attachment; automatic email-based linking is
outside scope. Resolve identity conflicts before proceeding. The recovery
password remains available separately.

## Configure and verify target enrollment

In the target release, select the existing enrollment Group's exact ID in
`groupIds` to preserve its current authority. Use `createAccount.role: null` when
that Group supplies all required grants. Otherwise select an existing Role and
its explicit scope. Initial Roles apply only to newly created accounts; they do
not replace existing users' grants. Review direct and Group grants together.

Apply the changes below during stopped maintenance after existing users prove
OIDC access. If you use `scripts/upgrade-production-images`, prepare one OIDC-only
values file for both charts. Remove the entire `auth.github` block, including
`enabled: false`. Keep the selected password policy and, for the transition
above, leave native admin disabled. Render both charts with these values and the
target enrollment rule. Apply the values on the previous release during stopped
maintenance and verify restricted OIDC access. Use those same values for the
image upgrade. The image helper protects auth and native admin settings even
with `--candidate-values`.

| Existing input or behavior                                                                                | Target release                                                                                                       |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Helm `auth.github` and profile `controlPlane.github`                                                      | Remove these blocks; use the qualified `oidc` configuration.                                                         |
| `OCC_AUTH_GITHUB_CLIENT_ID`, `_CLIENT_SECRET`, `_ALLOWED_ORGS`, `_ALLOWED_TEAMS`, `_AUTO_ENROLL_GROUP_ID` | Remove direct-GitHub sign-in variables.                                                                              |
| `OCC_AUTH_GITHUB_RECOVERY_USER_ID`                                                                        | Rename to `OCC_AUTH_RECOVERY_USER_ID` for direct environment configuration. Helm `auth.recoveryUserId` is unchanged. |
| `github.subject` on account creation and GitHub attachment routes                                         | Use OIDC enrollment or explicit OIDC attachment.                                                                     |
| GitHub sign-in button and `/api/auth/providers/github/*`                                                  | Use the generic OIDC button and callback. Old-provider sessions cannot authenticate.                                 |

Retired inputs are rejected; the target release does not translate them. Keep
the old recovery variable until running the target image, which uses the new one.
Remove only credentials dedicated to retired sign-in consumers.
A GitHub App also used for repository access remains in service; do not uninstall
it or revoke its repository credentials as authentication cleanup.

Start the target release with general ingress still restricted. Verify:

- An admitted new identity creates one account with the selected Role and Groups.
- An existing linked identity returns to its original account without duplicate
  creation or an additional initial Role grant.
- A user outside the admission rule is refused. A duplicate email or external
  identity is refused without transferring account ownership.
- Loss of eligibility causes new sign-in refusal within the documented delay.
- Local recovery sign-in works when the IdP is unavailable.

After OIDC access is verified, detach old GitHub methods by `methodId` through
the existing account controls. Read a fresh account version for each mutation;
detachment ends the account's sessions again. Verify a fresh OIDC login afterward.
Disabled accounts must remain disabled throughout preparation and cutover.
If the installation uses Agent browser access, restore the target chart's supported
native-admin settings in separate stopped maintenance, then verify a fresh
Agent launch through restricted ingress.
Reopen general ingress only after these checks pass.

Retain the identity mapping and audit evidence. IdP group removal does not end an
existing OCE session or remove local grants. Use
[account disablement](../../reference/authentication/external-sign-in.md#session-and-recovery-controls)
for immediate offboarding, and revoke separately issued service keys independently.

## Recover from a failed verification

Keep general ingress closed and use the verified recovery account to correct
provider configuration or identity attachment. Preserve the original OCE account
and grants; do not create a replacement account or rewrite subjects to make a
sign-in pass. Follow [upgrade recovery](production-upgrade-recovery.md) for release
or database failures. An older image is not assumed safe against a changed database.

### Before reopening on the previous release

Record which writes completed before choosing a recovery point. A provider
attachment on the previous release changes the account and revokes its sessions,
even if the target never started. If the target accepted writes or their outcome
is uncertain, keep writers stopped, reconcile those operations, and
[restore the retained candidate database to a separate destination](upgrade-baseline.md#restore-the-retained-candidate-database).
Verify that the previous release can use the selected data with the expected
accounts, identity links, resource ownership and grants. If it cannot, keep
ingress restricted and fix the target release.

With ingress still restricted, check which sign-in methods the previous release
actually serves. Its OIDC callback accepts attached subjects without checking
the target's group rule. If you restore direct GitHub sign-in, verify its
organization or team restriction and the accounts' retained GitHub links.
For each provider that must enforce membership, verify that an eligible member
reaches the original account and permitted resource. Then verify that a formerly
eligible linked member is refused on a fresh sign-in within the required
removal window. Keep a provider disabled if it cannot enforce its admission rule.
Check other enabled methods against the installation's configured policy,
including ordinary password sign-in if enabled. Verify recovery administrator
access separately.

Reconcile account disablements, session revocations and service-key revocations
that occurred after the selected recovery point. Check existing sessions
separately from new sign-ins.

## Preserve OIDC values during a chart upgrade

Check for dollar signs before upgrading, even if you keep the single provider
under `auth.oidc`. In Helm values or the installation profile, enter the exact
issuer, endpoint URLs, button label and enrollment values the API should use.
The chart now preserves dollar signs for both single and named providers.

If you wrote `team$$ops` for an older chart to get `team$ops`, enter `team$ops`.
Keep `$$` where you intend two dollar signs. If you used `$(NAME)` for a variable,
enter the intended public value. Keep credentials in their Secret unchanged.

Keep the old values for rollback. The image upgrade helper refuses changes to
authentication settings. If the charts need different values, stop the image
upgrade. Plan the chart and values change together during
[stopped maintenance](auth-maintenance.md#stop-every-writer). Before reopening
access, verify a fresh sign-in to the same account. Check that any admission
rule accepts an eligible user and refuses an ineligible one.

## Upgrade from single-provider to multiple OIDC providers

[Check the literal values](#preserve-oidc-values-during-a-chart-upgrade) first.
To keep existing attachments and the registered redirect URI, follow these steps.

1. Move `issuer`, `authorizationUrl`, `tokenUrl`, `jwksUrl`, and any
   `enrollment` rule from `auth.oidc` to `auth.oidc.providers.<key>` (for
   example, `"primary":` in YAML). Quote every provider key in Helm YAML files
   so Helm's YAML 1.1 parser does not convert bare boolean spellings (`on`,
   `yes`, `off`, `no`) to `true` or `false` before validation. Keep the same `tokenAuth` method.
   If it was empty or unset, omit it to use `client_secret_post`.
   In the new entry, set `legacyCallback: true` and
   set `secretName` to the existing Secret (by default, `occ-oidc-login`). Move
   any `clientIdKey` and `clientSecretKey` overrides too. Otherwise the new entry
   looks for `client-id` and `client-secret`.

   Move `displayName` if it is nonblank. If it is blank or unset, set
   `displayName: single sign-on` to keep the old button label, or omit
   `displayName` to use the provider key. A named provider rejects a blank label.
   Remove the old provider fields from `auth.oidc`, and do not leave
   `legacyCallback` directly under `auth.oidc` (Helm rejects flat
   `auth.oidc.legacyCallback`). Keep `enabled: true` and any
   shared `caSecretName` and `caSecretKey` there.

   ```yaml
   auth:
     oidc:
       enabled: true
       providers:
         "primary":
           issuer: https://sso.example.com/realms/acme
           authorizationUrl: https://sso.example.com/realms/acme/protocol/openid-connect/auth
           tokenUrl: https://sso.example.com/realms/acme/protocol/openid-connect/token
           jwksUrl: https://sso.example.com/realms/acme/protocol/openid-connect/certs
           secretName: occ-oidc-login
           displayName: single sign-on
           legacyCallback: true
   ```

2. Run `helm upgrade`. The same issuer and client ID preserve the provider ID
   and attached identities. When the replacement API Pod is ready, verify that
   an existing valid session still works and that a fresh sign-in reaches the
   same account. With `legacyCallback: true`, the redirect URI still ends in
   `/api/auth/providers/oidc/callback`.
3. **Add additional providers:** Configure up to seven more entries under
   `auth.oidc.providers.<otherKey>` in the same or a later upgrade, each with its
   own dedicated Secret, distinct case-insensitive display label, and registered IdP
   redirect URI `<OCC_AUTH_BASE_URL>/api/auth/providers/oidc/<otherKey>/callback`.
4. **Optional redirect-URI cutover:** To retire the legacy callback path, add
   `<OCC_AUTH_BASE_URL>/api/auth/providers/oidc/<key>/callback` alongside the
   existing URI in the original IdP client, remove `legacyCallback: true`, run
   `helm upgrade`, verify a fresh sign-in on the keyed callback, and then remove
   `/api/auth/providers/oidc/callback` from the IdP client.
