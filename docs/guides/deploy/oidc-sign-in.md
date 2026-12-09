# Enable OIDC sign-in

Generic OpenID Connect (OIDC) lets people sign in through one or more configured
identity providers (IdPs). For a locally managed OCE account, attach the person's exact IdP
identity explicitly. To create new accounts at first login, configure
[OIDC enrollment](../../reference/authentication/team-enrollment.md) with an
admission rule and initial access. For directory-provisioned users,
[SCIM](scim-users.md#select-the-source-and-identity-mode) binds the initial
directory identity to a signed claim. Email cannot establish identity.
For existing direct GitHub installations, follow the [upgrade procedure](oidc-upgrade.md).

You can enable OIDC alone or together with Google. Both use the same
[session and recovery controls](../../reference/authentication/external-sign-in.md#session-and-recovery-controls).

Use flat settings for one unnamed provider or
[named settings](#multiple-oidc-providers) for up to eight. Before upgrading,
check the [startup rules](../../reference/settings/oidc.md#startup-checks-for-both-configurations)
and [chart values](oidc-upgrade.md#preserve-oidc-values-during-a-chart-upgrade).

## Requirements

- Everything the [external sign-in profile](../../reference/authentication/external-sign-in.md#external-sign-in-profile)
  requires: one serving controller, PostgreSQL State, native IAM, one canonical HTTPS
  Console origin, and an Agent DNS suffix under the same non-public domain.
  OIDC can enable [native chat and administration](native-admin.md); the existing
  `operate` and `administer` permissions select access.
- A controller image that supports the selected OIDC settings.
  [Build a compatible image](production-installation.md#build-and-publish-production-images).
- An IdP that serves its issuer, authorization, token and JWKS URLs over HTTPS on port
  443 with DNS host names, and signs ID tokens with RS256 keys of at least 2,048 bits.
- API Pod HTTPS egress to the token and JWKS hosts. Browsers visit the authorization URL.
- A certificate the API and users' browsers trust. Publicly trusted certificates need
  no extra chart configuration. For a private IdP CA, use the
  [CA Secret settings](#trust-a-private-idp-ca) below; browser trust is managed separately.

## Register the client

Create a confidential web client for each provider. Use the authorization code
flow and disable the implicit grant. Append the correct callback path to
`OCC_AUTH_BASE_URL` and register that exact redirect URI.

- For flat configuration, use `/api/auth/providers/oidc/callback`. At most one
  named provider can keep this path with [`legacyCallback: true`](../../reference/settings/oidc.md#multiple-oidc-providers).
- For each other named provider, use
  `/api/auth/providers/oidc/<key>/callback`. For example, register
  `https://occ.example.com/api/auth/providers/oidc/staff/callback` for `staff`.

The controller uses PKCE (`S256`) and a nonce. See [OIDC controller settings](../../reference/settings/oidc.md) for scope defaults and overrides.
Save the client ID and secret to protected files.

For first-login account creation, configure the IdP to include a standard `email`
and the admission group claim in its signed ID token. A single group may be a
string. For multiple groups, use an array of strings. In that provider's
`enrollment` settings, set `createAccount.requireVerifiedEmail: false` only when
your policy permits accounts with unverified email. The default is `true`.
See the [enrollment policy](../../reference/authentication/team-enrollment.md) for claim
validation, initial access and collision handling.

Copy four values from the IdP's discovery document
(`<issuer>/.well-known/openid-configuration`): `issuer`, `authorization_endpoint`,
`token_endpoint` and `jwks_uri`. The controller never fetches the discovery document, so
these values are reviewed configuration. Each must be `https:` on port 443 with a DNS
host name and no user name, query or fragment. The endpoint hosts can differ. Review the
token URL carefully: the controller sends the confidential client secret to that exact URL. It
does not accept token endpoints from responses or follow redirects.
Copy the issuer exactly, without a port: the controller compares it byte for byte with the
token's `iss`.

| IdP      | Values that fit                                                                                                                                                                                    |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Google   | [Public metadata](https://accounts.google.com/.well-known/openid-configuration) uses issuer `https://accounts.google.com`, token host `oauth2.googleapis.com`, and JWKS host `www.googleapis.com`. |
| Keycloak | Issuer `https://<host>/realms/<realm>`; endpoints `…/protocol/openid-connect/{auth,token,certs}`; a confidential client. See [Keycloak](oidc-keycloak.md) for the single-provider CI checks.       |
| Okta     | Org server `https://<org>.okta.com` with `/oauth2/v1/…`, or a custom server `https://<org>.okta.com/oauth2/<id>` with `/oauth2/<id>/v1/…`.                                                         |
| Auth0    | Issuer `https://<tenant>.auth0.com/` (with the trailing slash) or the custom domain for all four values; the application must sign with RS256.                                                     |
| Entra ID | Tenant **v2** only: `https://login.microsoftonline.com/<tenant>/v2.0`, `/oauth2/v2.0/{authorize,token}`, `/discovery/v2.0/keys`. The v1 issuer `sts.windows.net` does not match.                   |

The `issuer` value must equal the ID token's `iss` exactly, trailing slash included.

## Configure the chart

Create a dedicated Secret for each provider. Use separate protected files and
Secret names. The example uses the flat defaults.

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

OIDC supports [native browser access](native-admin.md); enable it separately
when users need Agent chat or administration.

Rendering fails on the URL rules above, a shared Secret, an HTTP base URL,
an unknown `tokenAuth`, or a label over 40 characters. The API also checks
its settings at startup. It uses the chart's unrestricted
[control-plane egress](../../reference/settings/production.md#required-production-controller-environment).
Check DNS, routing, TLS trust, and destination-side ingress if the provider is unreachable.

## Multiple OIDC providers

Use the [Helm example and profile settings](../../reference/settings/oidc.md#multiple-oidc-providers).
Install a Console that reads `oidcProviders` before enabling named providers.
A Console that reads only `oidcSignIn` cannot offer keyed routes. For an existing
installation, [switch provisioning to named requests](oidc-upgrade.md#upgrade-from-single-provider-to-multiple-oidc-providers).

## Enable and check sign-in

Follow the [stopped activation procedure](production-installation.md#enable-external-browser-sign-in).
For a direct API configuration, use the
[controller variables](../../reference/settings/oidc.md) in place of the chart
settings. Keep the same recovery, writer shutdown and access checks.
Before reopening access, check `GET /api/auth/providers`. Anyone who can reach
this endpoint can read the labels, provider keys and authorization URLs.
Keep secrets out of these values.

With flat settings, expect `oidc: true` and `oidcSignIn` with the
label (default `single sign-on`) and authorization URL. For named providers,
check every key and [sign-in route](../../reference/authentication/external-sign-in.md#browser-callback-and-audit)
in `oidcProviders`. Verify a fresh sign-in to the intended account through each
route and check the recovery password before restricting password access.

## Trust a private IdP CA

Create a Secret in the OCE namespace, distinct from the OIDC client credential
Secret, containing only approved CA certificates in PEM format. Do not
include private keys or leaf certificates:

```bash
kubectl -n openclaw-system create secret generic occ-oidc-ca-v1 \
  --from-file=ca.pem=/secure/occ/idp-ca-bundle.pem
```

First select the database's existing approved CA roots through
`database.caSecretName`. The application database URL must name the database by
DNS hostname, not an IP address, and use
`sslmode=verify-full&sslrootcert=/etc/openclaw/database-ca/ca.pem` (adjust the path
to `database.caMountPath` and `database.caKey`). A mounted CA without this URL
selection, or an IP database host, is refused before the API starts. See the
[database trust prerequisite](../../reference/settings/oidc.md) for accepted configuration.

Add these values alongside the enabled OIDC configuration:

```yaml
auth:
  oidc:
    caSecretName: occ-oidc-ca-v1
    caSecretKey: ca.pem
```

Set both values or neither. Clear both when disabling OIDC. The IdP CA Secret may
be the public trust bundle Secret named by `gatewayRouting.private.caSecretName` (with its
own key), never a credential Secret or `database.caSecretName`. The API's
`assemble-api-ca` init container validates this bundle and any selected Gateway
CA bundle, then combines them. Each input must contain only PEM CA certificates
and be no larger than 1 MiB. Before enabling this setting, check that any
existing Gateway bundle also meets these requirements. On the protected host,
every certificate in the file should show `CA:TRUE`:

```bash
openssl storeutl -noout -text -certs /secure/occ/idp-ca-bundle.pem | grep -E '^ +Subject:|CA:'
```

A trust-only change, where the upgrade changes nothing but these values, needs no
writer stop and no ingress closure, like
[rotating the client secret](oidc-operations.md#rotate-the-client-secret). The API
Deployment uses `Recreate`, so it answers `503` while its single Pod is replaced; the
worker keeps running. If the same upgrade also changes the image or other sign-in
settings, follow that change's procedure. Run `helm upgrade`, then wait for the API:

```bash
kubectl -n openclaw-system rollout status deployment/openclaw-enterprise-api --timeout=5m
```

`helm upgrade` prints `STATUS: deployed` even when the bundle is bad. The rollout then
times out with the Pod in `Init:Error` or `Init:CrashLoopBackOff` and ingress answering
`503`. Read the init container's error:

```bash
kubectl -n openclaw-system logs deployment/openclaw-enterprise-api -c assemble-api-ca
```

It is one line that names the value, Secret and key you set and the problem, for example:

```text
assemble-api-ca: auth.oidc.caSecretName Secret "occ-oidc-ca-v1" key "ca.pem": certificate 1 of 1 (CN=sso.example.com) is not a CA certificate; use the issuing root or intermediate CA, not the server certificate
```

A Gateway bundle problem names `gatewayRouting.private.caSecretName` (or the chart-managed
Gateway root) the same way. A database CA problem stops the `api` container instead,
with a `check-api-database-ca:` line naming `database.caSecretName` and its key. A
missing Secret or key leaves the Pod at `Init:0/1`; its events
(`kubectl -n openclaw-system describe pod -l app.kubernetes.io/component=api`) show
`FailedMount`. To recover, restore the previous values and run `helm upgrade`, or fix the
input as described under [Rotate the IdP CA](#rotate-the-idp-ca).

After rollout, list the additional CA certificates assembled for the API.

```bash
kubectl -n openclaw-system exec deployment/openclaw-enterprise-api -c api -- node -e '
const { X509Certificate } = require("node:crypto");
const pem = require("node:fs").readFileSync(process.env.NODE_EXTRA_CA_CERTS, "utf8");
for (const block of pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g)) {
  const certificate = new X509Certificate(block);
  console.log(certificate.subject.replace(/\n/g, ", "), "|", certificate.fingerprint256);
}'
```

Compare the fingerprints with the expected IdP and Gateway certificates. The list
can include intermediates and omits Node's default roots. Check recovery password
sign-in, fresh IdP sign-in and Gateway access.

The bundle extends Node's default trust process-wide in the API. Keep the chart's
`NODE_EXTRA_CA_CERTS` and the separate database CA configuration. An IdP whose
certificate already chains to a trusted Gateway root needs no additional CA.
Keep IdP-only CAs out of the Gateway bundle because workers and dedicated
Agents can receive it too. See the [trust contract](../../reference/settings/oidc.md).

### Rotate the IdP CA

Plan for an API interruption. The init container assembles the bundle at Pod
startup. Restarting the API container alone keeps the old snapshot.

1. Create a Secret with an unused name in the release namespace. Include both
   old and new CAs. Set `auth.oidc.caSecretName` and `auth.oidc.caSecretKey`
   to its name and bundle key. Run `helm upgrade`, wait for the API rollout
   and verify both fingerprints as above.
2. Switch the IdP to a certificate from the new CA. Verify a fresh IdP sign-in.
3. Upgrade again with a new Secret containing only the new CA. Wait for rollout,
   verify the fingerprints and repeat the access checks. The API still trusts the old CA
   if the Gateway bundle or Node's default roots supply it.
4. Have the owner retire superseded Secrets only after checking that no consumer
   or rollback needs them.

If you must update a mutable Secret in place, check the API Deployment's
`oidc-ca` volume for `secret.secretName` and `secret.items[].key`. Have the owner
check all consumers and update only that key. Use a new Secret for immutable inputs.
Stop if the update fails or is uncertain. After confirming the update, replace
the Pod and repeat the checks above. Substitute your namespace and Deployment.

```bash
kubectl -n openclaw-system rollout restart deployment/openclaw-enterprise-api
kubectl -n openclaw-system rollout status deployment/openclaw-enterprise-api --timeout=5m
```

Replacing the single API replica interrupts Console requests and closes open Agent
connections. After the API is ready, reload the named Agent page. With the same
authentication settings, a live Console session and an unexpired host-only handle
can reopen the same Agent revision. If the handle expired or the revision changed,
open the Agent again from the Console. Ordinary leaf renewal under the same CA
needs no restart.

## Find a person's subject

Ask the IdP administrator to verify the exact ID token `sub` for this person,
issuer and application. Use the app's subject mapping or a signed ID token
for this person after verifying its signature, issuer, audience and validity.
Keep tokens private. OCE attaches the supplied subject without contacting the IdP.

Use the [Keycloak user ID](oidc-keycloak.md#find-a-persons-subject), Okta ID
(profile URL or Users API) or Auth0 `user_id` (user page) only if the app
emits it as `sub`. Pairwise subjects can differ by app. Entra ID uses
pairwise subjects and remains unverified with OCE.
Stop if you cannot establish `sub`. Never substitute a username or email.

## Attach and detach

These operations apply to locally managed accounts. A directory account can only use the identity bound during [SCIM provisioning](scim-users.md#user-provisioning-and-sign-in), including the optional Entra `oid` anchor. Existing SCIM sources cannot switch provider instances.

[Sign in as a human Installation administrator](../../reference/authentication/service-api-keys.md#sign-in-as-a-human-administrator)
to set `OCC_URL`, `OCC_ORIGIN` and `OCC_SESSION_COOKIE_JAR`. You must hold
every grant of the target Principal. Attach only someone you trust with those
grants. A new method ends all sessions for that account.

Set `USER_ID` to the OCE user ID and `SUBJECT` to the [verified subject](#find-a-persons-subject)
(1–255 printable ASCII characters without spaces). Choose one request below.
Keep the provider configuration fixed until you confirm the outcome. Never
include the client secret in an attachment.

For a **named provider**, replace `partner` with its key, even for the legacy
callback. Set `ISSUER` and `CLIENT_ID` from the intended configuration.
In Helm, find `auth.oidc.providers.partner`. Use its `issuer` and read the client ID
from the key selected by `clientIdKey` (default `client-id`) in the Secret named
by `secretName`. For direct API settings, use
`OCC_AUTH_OIDC_PARTNER_ISSUER` and `OCC_AUTH_OIDC_PARTNER_CLIENT_ID`.
Check the issuer against IdP discovery and the client ID against the app
registration. Keep these verified values with the request. Use the exact
configured values after trimming, including any trailing slash in the issuer.

```bash
PROVIDER=oidc/partner
IDENTITY="$(jq -n --arg subject "$SUBJECT" --arg issuer "$ISSUER" \
  --arg client "$CLIENT_ID" \
  '{subject: $subject, expectedIssuer: $issuer, expectedClientId: $client}')"
```

For **flat configuration**, check `OCC_AUTH_OIDC_ISSUER` and
`OCC_AUTH_OIDC_CLIENT_ID` the same way. In Helm, use `auth.oidc.issuer` and
the client ID that `auth.oidc.clientIdKey` selects in the provider Secret.
The account version cannot detect a provider change. In named mode this
request returns `409 RESOURCE_CONFLICT` after authorization.

```bash
PROVIDER=oidc
IDENTITY="$(jq -n --arg subject "$SUBJECT" '{subject: $subject}')"
```

Pause other changes to this account. Read it and keep the result private.

```bash
ACCOUNT_URL="$OCC_URL/api/auth/accounts/$USER_ID"
BEFORE="$(curl --fail-with-body --silent --show-error \
  --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" "$ACCOUNT_URL")" &&
  jq -e .data <<<"$BEFORE"
```

Check `PROVIDER`, `IDENTITY`, the user, Principal, enabled state and methods.
Stop if a command failed or anything differs. Send the version you checked.

```bash
BODY="$(jq -e --argjson identity "$IDENTITY" \
  '$identity + {expectedVersion: .data.version}' <<<"$BEFORE")" &&
  curl --fail-with-body --silent --show-error \
    --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" \
    -H 'Content-Type: application/json' --data-binary @- \
    "$ACCOUNT_URL/providers/$PROVIDER" <<<"$BODY"
```

Success returns `data.userId`. Sign in again if you changed your own account.
Repeat the read with `AFTER` in place of `BEFORE`. Compare both results to
[identify the exact method](oidc-operations.md#identify-an-attached-method).

For `409`, check configuration, version, disabled state and whether another
account holds the identity. Never replay an uncertain write. Resolve its
outcome and verify the subject and provider before preparing a new request.

Before detaching, verify a fresh sign-in to the same account with a method
that will remain available under the planned password and provider settings.
Stop if either method is uncertain. Read the account again. Send
`POST /api/auth/accounts/:userId/methods/:methodId/detach` with the verified
method ID in the path and current version in the body, for example `{"expectedVersion":7}`.
Detachment ends every account session, including password sessions. Verify
the retained sign-in again.

When OCE creates an account at first OIDC sign-in, it generates a password and
discards it. For accounts you create manually, see
[Add a person](../topics/iam.md#add-a-person).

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
