# Enable OIDC sign-in

Generic OpenID Connect (OIDC) lets people sign in through one or more configured
identity providers (IdPs). For an existing OCE account, attach the person's exact IdP
identity explicitly. To create new accounts at first login, configure
[OIDC enrollment](../../reference/authentication/team-enrollment.md) with an
admission rule and initial access. Neither path links accounts by email.
For existing direct GitHub installations, follow the [upgrade procedure](oidc-upgrade.md).

It uses the same guarded
[single-controller profile](../../reference/authentication/external-sign-in.md#external-sign-in-profile)
as Google: exact `Origin` checks, PKCE (`S256`), one-use state, the
`__Host-` browser-binding cookie, the shared admission limits, eight-hour sessions, and
the `attemptId`, login receipt and one-use result exchange. You can enable OIDC alone or
together with Google, using either one top-level provider or up to eight named providers
under `auth.oidc.providers.<key>`.

## Requirements

- Everything the [external sign-in profile](../../reference/authentication/external-sign-in.md#external-sign-in-profile)
  requires: one serving controller, PostgreSQL State, native IAM, one canonical HTTPS
  Console origin, and an Agent DNS suffix under the same non-public domain.
  OIDC can enable [native chat and administration](native-admin.md); the existing
  `operate` and `administer` permissions select access.
- A controller image that includes OIDC sign-in.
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

- For a single provider under `auth.oidc`, use `/api/auth/providers/oidc/callback`.
  At most one named provider can keep this path with `legacyCallback: true`.
- For each other [named provider](#multiple-oidc-providers), use
  `/api/auth/providers/oidc/<key>/callback`. For example, register
  `https://occ.example.com/api/auth/providers/oidc/staff/callback` for `staff`.

The controller sends PKCE and a nonce. It requests `openid`, adding `email`, `profile` and
configured additional scopes when enrollment is enabled. Save the client ID and secret to protected files.

For first-login account creation, configure the IdP to include a standard `email`
and the admission group claim in its signed ID token. A single group may be a
string; multiple groups use an array of strings. In that provider's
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
| Keycloak | Issuer `https://<host>/realms/<realm>`; endpoints `…/protocol/openid-connect/{auth,token,certs}`; a confidential client. Verified in CI; see [Keycloak](oidc-keycloak.md).                         |
| Okta     | Org server `https://<org>.okta.com` with `/oauth2/v1/…`, or a custom server `https://<org>.okta.com/oauth2/<id>` with `/oauth2/<id>/v1/…`.                                                         |
| Auth0    | Issuer `https://<tenant>.auth0.com/` (with the trailing slash) or the custom domain for all four values; the application must sign with RS256.                                                     |
| Entra ID | Tenant **v2** only: `https://login.microsoftonline.com/<tenant>/v2.0`, `/oauth2/v2.0/{authorize,token}`, `/discovery/v2.0/keys`. The v1 issuer `sts.windows.net` does not match.                   |

The `issuer` value must equal the ID token's `iss` exactly, trailing slash included.

## Configure the chart

The example configures one provider. For [named providers](#multiple-oidc-providers),
repeat the Secret command with each provider's name, keys and files. Use a
dedicated Secret distinct from every other Secret the chart reads, including
the Google Secret.

```bash
kubectl -n openclaw-system create secret generic occ-oidc-login \
  --from-file=client-id=/secure/occ/oidc-client-id \
  --from-file=client-secret=/secure/occ/oidc-client-secret
```

For the single provider, set these values:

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
an unknown `tokenAuth`, or a label over 40 characters. The API refuses the same
values at startup. The API uses the chart's unrestricted
[control-plane egress](../../reference/settings/production.md#required-production-controller-environment).
Check DNS, routing, TLS trust, and destination-side ingress if the provider is unreachable.

The API reads these variables; see
[production settings](../../reference/settings/oidc.md):

| Variable                                                     | Source                                                    |
| ------------------------------------------------------------ | --------------------------------------------------------- |
| `OCC_AUTH_OIDC_ISSUER`                                       | `auth.oidc.issuer`                                        |
| `OCC_AUTH_OIDC_AUTHORIZATION_URL`, `_TOKEN_URL`, `_JWKS_URL` | `auth.oidc.authorizationUrl`, `tokenUrl`, `jwksUrl`       |
| `OCC_AUTH_OIDC_CLIENT_ID`, `OCC_AUTH_OIDC_CLIENT_SECRET`     | `auth.oidc` Secret keys                                   |
| `OCC_AUTH_OIDC_TOKEN_AUTH`                                   | `auth.oidc.tokenAuth`, rendered only when not the default |
| `OCC_AUTH_OIDC_DISPLAY_NAME`                                 | `auth.oidc.displayName`, rendered only when set           |
| `OCC_AUTH_RECOVERY_USER_ID`                                  | `auth.recoveryUserId`                                     |

Enable it with the same stopped maintenance as
[Google](google-sign-in.md#enable-it). `GET /api/auth/providers` then returns
`oidc: true` and `oidcSignIn: {label, authorizationUrl}`, and the Console shows
**Continue with** the label (default "single sign-on"). That route needs no session, so
anyone who can reach the Console can read the label and the IdP's authorization URL, as
they could by starting a sign-in; neither is secret, but choose a label you are content to
publish.

## Multiple OIDC providers

To offer up to eight IdPs, configure `auth.oidc.providers.<key>` instead of the
top-level single-provider fields (`auth.oidc.enabled: true` and any shared
`caSecretName`/`caSecretKey` stay under `auth.oidc`). Quote every provider key in
Helm YAML files (for example, `"staff":` or `"on":`) because YAML 1.1 resolves
unquoted `on`, `yes`, `off`, and `no` to booleans before validation. Each provider requires its own
dedicated `secretName`, a distinct `(issuer, clientId)` pair, and a distinct
label after ignoring case and collapsing repeated spaces (including “Google” when enabled).
[Register each client](#register-the-client) with its exact callback.
Attach subjects to a named provider with
`POST /api/auth/accounts/:userId/providers/oidc/:providerKey`. See
[OIDC controller settings](../../reference/settings/oidc.md#multiple-oidc-providers)
and [single-to-multi-provider upgrade](oidc-upgrade.md#upgrade-from-single-provider-to-multiple-oidc-providers).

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

OCE identifies an IdP account only by the ID token's `sub` claim for this issuer.

- **Keycloak:** the user's ID on the user's **Details** page in the admin console; see
  [Keycloak](oidc-keycloak.md#find-a-persons-subject).
- **Okta:** the user ID (`00u…`) in the user's profile URL or the Users API.
- **Auth0:** the `user_id` (for example `auth0|…`) on the user's page.
- **Entra ID:** `sub` is pairwise per application and is not shown in the portal; OCE
  does not yet offer another claim. Entra ID is not verified with OCE.

## Attach and detach

As a human Installation administrator, [sign in as a human administrator](../../reference/authentication/service-api-keys.md#sign-in-as-a-human-administrator)
so `OCC_URL`, `OCC_ORIGIN` and `OCC_SESSION_COOKIE_JAR` are set, and set `USER_ID` to the
account's `id`. Set `SUBJECT` to the person's exact `sub`.

For a **named provider**, use its key even if it keeps the legacy callback. Verify
the subject, issuer and client ID together in the IdP. Set `ISSUER` and
`CLIENT_ID` to those exact values, including any trailing slash in the issuer.
Never send the client secret. This example uses the key `partner`.

```bash
PROVIDER=oidc/partner
IDENTITY="$(jq -n --arg subject "$SUBJECT" --arg issuer "$ISSUER" \
  --arg client "$CLIENT_ID" \
  '{subject: $subject, expectedIssuer: $issuer, expectedClientId: $client}')"
```

For **flat single-provider configuration**, use the following settings instead.
Keep configuration stable until attachment completes. This route targets the
current legacy provider, including a named provider with `legacyCallback: true`,
without checking issuer or client ID.

```bash
PROVIDER=oidc
IDENTITY="$(jq -n --arg subject "$SUBJECT" '{subject: $subject}')"
```

Read the account version and attach the identity.

```bash
VERSION="$(curl --fail-with-body --silent --show-error \
  --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" \
  "$OCC_URL/api/auth/accounts/$USER_ID" | jq -er .data.version)" &&
jq --argjson version "$VERSION" '. + {expectedVersion: $version}' <<<"$IDENTITY" |
  curl --fail-with-body --silent --show-error \
    --cookie "$OCC_SESSION_COOKIE_JAR" -H "Origin: $OCC_ORIGIN" \
    -H 'Content-Type: application/json' --data-binary @- \
    "$OCC_URL/api/auth/accounts/$USER_ID/providers/$PROVIDER"
```

The subject is 1–255 printable ASCII characters without spaces. The call returns `409`
when the named provider no longer matches, OIDC is off, the version is stale,
the account is disabled, or another account
holds the subject ("The external identity is already assigned."). Attachment advances
the account version and ends the account's sessions. The method's `providerId` starts
with `oidc:`. If the provider changed, verify the subject again under the intended
issuer and client before preparing a new request.

Before detaching an identity, have the person start a new session on the same
account with a sign-in method they will keep. If they cannot sign in, stop.
If you plan to disable a provider or change the password policy, verify that the
method will still work.

Use `POST /api/auth/accounts/:userId/methods/:methodId/detach` with the current
account version. Detaching removes the identity and ends all sessions for that
account, including password sessions.

When OCE creates an account at first OIDC sign-in, it generates a password and
discards it. For accounts you create manually, see
[Add a person](../topics/iam.md#add-a-person).

## Changes, rotation and outages

- The provider instance is derived from the issuer and client ID. Changing either is a
  new instance: attach every identity again, then detach the old methods. Sessions
  signed in through the old instance, or through OIDC once it is removed, end on their
  next request. Detaching an old method ends every session of that account.
- Rotating only the client secret needs one API restart and keeps attachments; signing-key
  rotation needs none. See [Rotate the client secret](oidc-operations.md#rotate-the-client-secret).
- An IdP outage fails sign-in closed while sessions and the recovery password keep
  working. When the IdP is down before the person reaches it, OCE sees nothing; when it
  fails after, the Console says sign-in is unavailable. OIDC shares the external sign-in
  budgets with Google. See [Read an outage](oidc-operations.md#read-an-outage).
- OCE does not learn when the IdP disables someone, and sign-out is local. For
  offboarding, see [Offboard a person](oidc-operations.md#offboard-a-person).

## Related

- [External sign-in reference](../../reference/authentication/external-sign-in.md)
- [Google sign-in](google-sign-in.md)
- [Operate OIDC sign-in](oidc-operations.md)
- [Keycloak for OIDC sign-in](oidc-keycloak.md)
- [Sign-in maintenance](auth-maintenance.md)
- [Production settings](../../reference/settings/oidc.md)
