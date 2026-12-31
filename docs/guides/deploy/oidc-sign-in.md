# Enable OIDC sign-in

Generic OpenID Connect (OIDC) lets people sign in through one or more configured
identity providers (IdPs). Attach each locally managed OCE account explicitly,
configure [OIDC enrollment](../../reference/authentication/team-enrollment.md)
for first-login creation, or use [SCIM](scim-users.md#select-the-source-and-identity-mode)
for directory users. Email cannot establish identity. For direct GitHub upgrades,
see [oidc-upgrade.md](oidc-upgrade.md).

OIDC works alone or alongside Google under the same
[session and recovery controls](../../reference/authentication/external-sign-in.md#session-and-recovery-controls).
Use flat settings for one unnamed provider or
[named settings](#multiple-oidc-providers) for up to eight. Before upgrading,
check the [startup rules](../../reference/settings/oidc.md#startup-checks-for-both-configurations)
and [chart values](oidc-upgrade.md#preserve-oidc-values-during-a-chart-upgrade).

## Requirements

- The [external sign-in profile](../../reference/authentication/external-sign-in.md#external-sign-in-profile)
  (single controller, PostgreSQL State, native IAM, canonical HTTPS origin, and
  Agent DNS suffix). OIDC supports [native chat and administration](native-admin.md).
- A controller image with OIDC support ([build and publish](production-installation.md#build-and-publish-production-images)).
- An IdP signing ID tokens with RS256 (>= 2,048 bits) and serving its issuer and
  endpoints per [OIDC controller settings](../../reference/settings/oidc.md#single-oidc-provider).
- API Pod HTTPS egress to the token and JWKS hosts, and browser access to the
  authorization URL. Use [CA Secret settings](#trust-a-private-idp-ca) for a
  private IdP CA (manage browser trust separately).

## Register the client

Create a confidential web client per provider (authorization code flow, no
implicit grant, PKCE `S256` and nonce) and register the exact redirect URI on
`OCC_AUTH_BASE_URL`:

- Flat configuration (or one named provider with [`legacyCallback: true`](../../reference/settings/oidc.md#multiple-oidc-providers) / `LEGACY_CALLBACK=true`):
  `/api/auth/providers/oidc/callback`.
- Other named providers: `/api/auth/providers/oidc/<key>/callback` (for example
  `https://occ.example.com/api/auth/providers/oidc/staff/callback`).

See [OIDC controller settings](../../reference/settings/oidc.md) for scope
defaults, overrides, and URL/issuer rules. Save the client ID and secret to
protected files. For first-login creation, include `email` and the admission
group claim (string or string array) in signed ID tokens; see the
[enrollment policy](../../reference/authentication/team-enrollment.md).

Copy `issuer`, `authorization_endpoint`, `token_endpoint` and `jwks_uri` from
`<issuer>/.well-known/openid-configuration`. The controller never fetches
discovery, follows redirects, or accepts dynamic endpoints; copy `issuer` byte
for byte (without a port, trailing slash included) and review `token_endpoint`
carefully because the client secret is sent there.

| IdP      | Values that fit                                                                                                                                                                                    |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Google   | [Public metadata](https://accounts.google.com/.well-known/openid-configuration) uses issuer `https://accounts.google.com`, token host `oauth2.googleapis.com`, and JWKS host `www.googleapis.com`. |
| Keycloak | Issuer `https://<host>/realms/<realm>`; endpoints `…/protocol/openid-connect/{auth,token,certs}`; a confidential client. See [Keycloak](oidc-keycloak.md) for the single-provider CI checks.       |
| Okta     | Org server `https://<org>.okta.com` with `/oauth2/v1/…`, or a custom server `https://<org>.okta.com/oauth2/<id>` with `/oauth2/<id>/v1/…`.                                                         |
| Auth0    | Issuer `https://<tenant>.auth0.com/` (with the trailing slash) or the custom domain for all four values; the application must sign with RS256.                                                     |
| Entra ID | Tenant **v2** only: `https://login.microsoftonline.com/<tenant>/v2.0`, `/oauth2/v2.0/{authorize,token}`, `/discovery/v2.0/keys`. The v1 issuer `sts.windows.net` does not match.                   |

## Configure the chart

Create a dedicated Secret for each provider, distinct from every other Secret
the chart reads. The example uses the flat defaults:

```bash
kubectl -n openclaw-system create secret generic occ-oidc-login \
  --from-file=client-id=/secure/occ/oidc-client-id \
  --from-file=client-secret=/secure/occ/oidc-client-secret
```

For flat settings, use these values. For [named providers](#multiple-oidc-providers),
skip this example.

```yaml
auth:
  recoveryUserId: "<recovery administrator user ID>"
  oidc:
    enabled: true
    issuer: https://sso.example.com/realms/acme
    authorizationUrl: https://sso.example.com/realms/acme/protocol/openid-connect/auth
    tokenUrl: https://sso.example.com/realms/acme/protocol/openid-connect/token
    jwksUrl: https://sso.example.com/realms/acme/protocol/openid-connect/certs
    secretName: occ-oidc-login
    clientIdKey: client-id
    clientSecretKey: client-secret
    tokenAuth: client_secret_post # or client_secret_basic
    displayName: Acme SSO # optional button label, up to 40 characters
```

Enable [native browser access](native-admin.md) separately if needed. See
[OIDC controller settings](../../reference/settings/oidc.md#helm-egress-and-ca-trust)
for chart validation rules and egress; check DNS, routing, TLS trust and
destination ingress if the provider is unreachable.

## Multiple OIDC providers

Use the [Helm example and profile settings](../../reference/settings/oidc.md#multiple-oidc-providers).
Install a Console that reads `oidcProviders` before enabling named providers.
A Console that reads only `oidcSignIn` cannot offer keyed routes. For an existing
installation, [switch provisioning to named requests](oidc-upgrade.md#upgrade-from-single-provider-to-multiple-oidc-providers).

## Enable and check sign-in

Follow the [stopped activation procedure](production-installation.md#enable-external-browser-sign-in),
substituting [controller variables](../../reference/settings/oidc.md) for direct
API configuration. Before reopening access, inspect `GET /api/auth/providers`
(publicly readable—keep secrets out of labels, keys and authorization URLs):
expect `oidc: true` and `oidcSignIn` for flat settings, or every key and
[sign-in route](../../reference/authentication/external-sign-in.md#browser-callback-and-audit)
in `oidcProviders` for named providers. Verify a fresh sign-in through each
route and test the recovery password before restricting password access.

## Import Git co-author details

Deploy the Agent with [Gateway managed mode](../../reference/agents/gateway-managed-mode.md)
and an OpenClaw runtime that verifies account claims from
[Enterprise browser delegation](https://docs.openclaw.ai/gateway/trusted-proxy-auth#enterprise-browser-delegation).
For a production Helm deployment, set `agentNativeAdmin.gitCoauthor` to `true`
before creating the Agent. OCE then adds the mapping below to every new Agent
created with browser access. To update an existing Agent, merge this object into
the Agent Configuration at `gateway.auth.trustedProxy`, then deploy the Agent.
This mapping opts the Agent into verified OCE account details.

```json
{
  "gitCoauthor": {
    "nameHeader": "x-occ-git-coauthor-name",
    "emailHeader": "x-occ-git-coauthor-email",
    "emailVerifiedHeader": "x-occ-git-coauthor-email-verified"
  }
}
```

On an authorized Agent browser request, OCC signs the account's name and
verified email for that user and Gateway revision. When enrollment creates the
account, these values come from the identity provider's signed claims. Profile
can show a verified email on its own. Git co-author credit needs a usable name
distinct from the address.

In the Agent UI, open **Settings → Profile** to see the verified full name and
read-only SSO email. Existing custom display names are preserved. The SSO email
is visible to the signed-in user. Each user enables **Git co-author credit** to
allow the address in commit history. Importing the first organization pair
requires fresh consent.

## Trust a private IdP CA

First ensure the database uses its own approved CA Secret and DNS-based
`sslmode=verify-full` URL per the
[Helm egress and CA trust contract](../../reference/settings/oidc.md#helm-egress-and-ca-trust).
Then create a dedicated CA-only PEM Secret (no private keys or leaf certs,
`<= 1 MiB`) in the OCE namespace:

```bash
kubectl -n openclaw-system create secret generic occ-oidc-ca-v1 \
  --from-file=ca.pem=/secure/occ/idp-ca-bundle.pem
```

Verify every certificate in the file (and any existing Gateway CA bundle) shows
`CA:TRUE`:

```bash
openssl storeutl -noout -text -certs /secure/occ/idp-ca-bundle.pem | grep -E '^ +Subject:|CA:'
```

Add these values alongside enabled OIDC (set both or neither; clear both when
disabling OIDC):

```yaml
auth:
  oidc:
    caSecretName: occ-oidc-ca-v1
    caSecretKey: ca.pem
```

A trust-only upgrade needs no writer stop or ingress closure (the single
`Recreate` API Pod briefly answers `503`; the worker keeps running). If other
settings or images change too, follow that change's procedure. Run `helm upgrade`
and wait for the API:

```bash
kubectl -n openclaw-system rollout status deployment/openclaw-enterprise-api --timeout=5m
```

If a bundle is invalid, `helm upgrade` still prints `STATUS: deployed` while the
Pod stalls in `Init:Error` or `Init:CrashLoopBackOff`. Read the one-line error:

```bash
kubectl -n openclaw-system logs deployment/openclaw-enterprise-api -c assemble-api-ca
```

```text
assemble-api-ca: auth.oidc.caSecretName Secret "occ-oidc-ca-v1" key "ca.pem": certificate 1 of 1 (CN=sso.example.com) is not a CA certificate; use the issuing root or intermediate CA, not the server certificate
```

Database CA problems stop the `api` container with `check-api-database-ca:`;
missing Secrets or keys show `FailedMount` in
`kubectl -n openclaw-system describe pod -l app.kubernetes.io/component=api`.
Recover by restoring previous values or fixing the input per
[Rotate the IdP CA](#rotate-the-idp-ca).

After rollout, inspect the assembled `NODE_EXTRA_CA_CERTS` bundle and verify
fingerprints, recovery password sign-in, fresh IdP sign-in and Gateway access:

```bash
kubectl -n openclaw-system exec deployment/openclaw-enterprise-api -c api -- node -e '
const { X509Certificate } = require("node:crypto");
const pem = require("node:fs").readFileSync(process.env.NODE_EXTRA_CA_CERTS, "utf8");
for (const block of pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g)) {
  const certificate = new X509Certificate(block);
  console.log(certificate.subject.replace(/\n/g, ", "), "|", certificate.fingerprint256);
}'
```

Keep IdP-only CAs out of the Gateway bundle (which workers and Agents can read);
see the [trust contract](../../reference/settings/oidc.md#helm-egress-and-ca-trust).

### Rotate the IdP CA

Plan for an API interruption—`assemble-api-ca` runs at Pod startup only.

1. Create a new Secret containing both old and new CAs, update
   `auth.oidc.caSecretName`/`caSecretKey`, run `helm upgrade`, wait for rollout
   and verify both fingerprints.
2. Switch the IdP to a certificate from the new CA and verify a fresh sign-in.
3. Upgrade again to a Secret with only the new CA, verify fingerprints and
   recheck access (the old CA stays trusted if supplied by the Gateway bundle or
   Node defaults).
4. Retire superseded Secrets only after confirming no consumer or rollback needs them.

For an in-place mutable Secret update, confirm `secretName` and `items[].key` on
the API Deployment's `oidc-ca` volume, verify all consumers, update only that
key, and replace the Pod:

```bash
kubectl -n openclaw-system rollout restart deployment/openclaw-enterprise-api
kubectl -n openclaw-system rollout status deployment/openclaw-enterprise-api --timeout=5m
```

Reload open Agent pages after the API is ready (reopen from the Console if the
handle expired or revision changed). Leaf renewal under the same CA needs no
restart.

## Give each team its own Group from IdP groups

Use this task when one OIDC provider must give different people different
Groups from the signed groups claim. It needs one configured Installation Group for each team, for example `group_config_ui`
and `group_config_backend`. Define the Groups and their bindings in the
[Installation `iam` configuration](../../reference/authorization/default-users.md#installation-iam-configuration).

1. Add one rule for each IdP group to the provider's enrollment policy. Admit
   people on a separate IdP group, such as `staff`, that they keep when they change
   teams. The IdP must emit the groups in its signed ID token.

   ```yaml
   auth:
     oidc:
       enrollment:
         admission:
           groupsClaim: groups
           anyOf: [staff]
         createAccount:
           enabled: true
           role: null
         groupIds: []
         groupMappings:
           - claimValue: team-ui
             groupIds: [group_config_ui]
           - claimValue: team-backend
             groupIds: [group_config_backend]
   ```

2. Keep each mapped Group out of `iam.defaultUserGroups`, the `groupIds` of every
   provider and the rules of other providers. Use new Groups: startup does not
   remove members that a Group already has. Restart the API and worker. Startup
   fails and names the problem if a Group is unknown, shared or not prefixed
   `group_config_`.
3. Ask Alice, who is in both team groups, and Bob, who is in `team-backend` only, to
   sign in. Both are in `staff`.

Expected result: Alice joins both Groups and Bob joins `group_config_backend`.
When Bob leaves `team-backend` in the IdP, he loses `group_config_backend` at his
next admitted sign-in with a newer token that reflects the change. His existing sessions lose that access at their next request.
A person who leaves `staff` is refused and keeps mapped memberships. Disable the
account to stop that access.

To verify, read the `authentication.group.enrol` and `authentication.group.unenrol`
rows in `occ.audit_events`. Check that `details.groupId` and `details.subject` name
the Group and the person. Then check that the person can, or cannot, read the Namespace
that the Group's binding grants. See the
[rules and limits](../../reference/authentication/team-enrollment.md#map-claim-values-to-groups)
for token ordering, admission and SCIM. Before you remove a Group's last rule or its provider, [retire its bindings](oidc-operations.md#retire-a-group-mapping).

## Find a person's subject

Verify the exact ID token `sub` for the person, issuer and application with the
IdP administrator (or from a verified signed ID token; keep tokens private).
OCE attaches the supplied subject without contacting the IdP. Use the
[Keycloak user ID](oidc-keycloak.md#find-a-persons-subject), Okta ID or Auth0
`user_id` only if emitted as `sub` (pairwise subjects like Entra ID differ per
app and remain unverified). Stop if `sub` is uncertain; never use a username or
email.

## Attach and detach

These steps apply to locally managed accounts (directory accounts use their
[SCIM binding](scim-users.md#user-provisioning-and-sign-in) and cannot switch
provider instances).

[Sign in as a human Installation administrator](../../reference/authentication/service-api-keys.md#sign-in-as-a-human-administrator)
with `OCC_URL`, `OCC_ORIGIN` and `OCC_SESSION_COOKIE_JAR`. You must hold every
grant of the target Principal; adding or detaching a method ends all target
sessions. Set `USER_ID` and the verified `SUBJECT` (1–255 printable ASCII
characters without spaces), keep provider config fixed until confirmed, and
never send the client secret.

For a **named provider**, use its key (even with the legacy callback) and the
exact trimmed `ISSUER` and `CLIENT_ID` from its
[settings](../../reference/settings/oidc.md#multiple-oidc-providers) (in Helm,
`auth.oidc.providers.<key>.issuer` and the `clientIdKey` in its `secretName`;
for direct API settings, `OCC_AUTH_OIDC_<KEY>_ISSUER` and `_CLIENT_ID`):

```bash
PROVIDER=oidc/partner
IDENTITY="$(jq -n --arg subject "$SUBJECT" --arg issuer "$ISSUER" \
  --arg client "$CLIENT_ID" \
  '{subject: $subject, expectedIssuer: $issuer, expectedClientId: $client}')"
```

For **flat configuration**, verify the sole configured issuer and client ID
first (in named mode this unkeyed route returns `409 RESOURCE_CONFLICT` after
authorization):

```bash
PROVIDER=oidc
IDENTITY="$(jq -n --arg subject "$SUBJECT" '{subject: $subject}')"
```

Pause other changes to the account, read its current state, verify `PROVIDER`,
`IDENTITY`, user, Principal, enabled state and methods, then attach using the
observed `version`:

```bash
ACCOUNT_URL="$OCC_URL/api/auth/accounts/$USER_ID"
BEFORE="$(curl --fail-with-body --silent --show-error \
  --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" "$ACCOUNT_URL")" &&
  jq -e .data <<<"$BEFORE"

BODY="$(jq -e --argjson identity "$IDENTITY" \
  '$identity + {expectedVersion: .data.version}' <<<"$BEFORE")" &&
  curl --fail-with-body --silent --show-error \
    --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" \
    -H 'Content-Type: application/json' --data-binary @- \
    "$ACCOUNT_URL/providers/$PROVIDER" <<<"$BODY"
```

Success returns `data.userId` (sign in again if modifying your own account).
Re-read the account and diff against `BEFORE` to
[identify the exact method](oidc-operations.md#identify-an-attached-method). On
`409`, check config, version, disabled state and duplicate assignments; never
replay an uncertain write before resolving its outcome.

Before detaching, verify a fresh sign-in with a retained method, re-read the
account, then call `POST /api/auth/accounts/:userId/methods/:methodId/detach`
with `{"expectedVersion": <version>}` and re-verify the retained sign-in.

First-login enrolled accounts discard their generated password; for manual
accounts, see [Add a person](../topics/iam.md#add-a-person).

## Changes, rotation and outages

- When [changing or restoring providers](oidc-operations.md#change-or-restore-providers),
  verify replacement access and detach retired methods. Removing settings alone
  can leave those methods usable when you restore the provider. Removing the
  last external provider requires [stopped maintenance](auth-maintenance.md#deactivate-external-sign-in).
- Rotating only the client secret needs one API restart and keeps attachments; signing-key
  rotation needs none. See [Rotate the client secret](oidc-operations.md#rotate-the-client-secret).
- During an IdP outage, existing sessions and the recovery password still work.
  See [Read an outage](oidc-operations.md#read-an-outage).
- OIDC sign-out is local. For [locally managed accounts](oidc-operations.md#offboard-a-person), disabling the IdP account alone leaves OCE sessions active. For directory accounts, verify OCE received the [SCIM deactivation](scim-users.md#user-provisioning-and-sign-in).

## Related

- [External sign-in reference](../../reference/authentication/external-sign-in.md)
- [Google sign-in](google-sign-in.md)
- [Operate OIDC sign-in](oidc-operations.md)
- [Keycloak for OIDC sign-in](oidc-keycloak.md)
- [Sign-in maintenance](auth-maintenance.md)
- [Production settings](../../reference/settings/oidc.md)
