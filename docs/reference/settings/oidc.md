# OIDC controller settings

Generic OpenID Connect sign-in requires the
[single-controller external sign-in profile](../authentication/external-sign-in.md#external-sign-in-profile)
and `OCC_AUTH_RECOVERY_USER_ID`. Configure one unnamed provider with the flat
variables below, or set [named providers](#multiple-oidc-providers) in the API
environment. The Helm chart and installation profile configure only the unnamed
provider. For setup, see [Enable OIDC sign-in](../../guides/deploy/oidc-sign-in.md).

## Single OIDC provider

In Helm, set `auth.oidc.enabled` to `true` and supply these values.

| Variable                                                     | Helm value                                          | Behavior                                                                                                               |
| ------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `OCC_AUTH_OIDC_ISSUER`                                       | `auth.oidc.issuer`                                  | The exact `iss`. The issuer, client ID and identity claim determine the provider instance.                             |
| `OCC_AUTH_OIDC_AUTHORIZATION_URL`, `_TOKEN_URL`, `_JWKS_URL` | `auth.oidc.authorizationUrl`, `tokenUrl`, `jwksUrl` | Each URL uses `https:` on 443 and a DNS host, with no userinfo, query or fragment. Hosts can differ. Never discovered. |
| `OCC_AUTH_OIDC_CLIENT_ID`, `OCC_AUTH_OIDC_CLIENT_SECRET`     | `auth.oidc` Secret keys                             | Read from the dedicated `auth.oidc.secretName` Secret. All required values or none.                                    |
| `OCC_AUTH_OIDC_TOKEN_AUTH`                                   | `auth.oidc.tokenAuth`                               | `client_secret_post` (default, not rendered) or `client_secret_basic`.                                                 |
| `OCC_AUTH_OIDC_DISPLAY_NAME`                                 | `auth.oidc.displayName`                             | Optional Console label, 1–40 printable characters.                                                                     |
| `OCC_AUTH_OIDC_SCOPES`                                       | `auth.oidc.scopes`                                  | Optional space-delimited OAuth scopes. Include `openid`.                                                               |

With enrollment configured, the default scopes are `openid email profile`
plus `additionalScopes`. Otherwise the default is `openid`, or `openid profile`
for the [Entra object ID](../../guides/deploy/scim-users.md#select-the-source-and-identity-mode).
An override replaces the full list. Include `profile` for Entra `oid`.
To use the defaults, omit the environment variable or leave the Helm value empty.
The API rejects an empty environment value. Changing the scopes invalidates
pending OIDC attempts when the API restarts.

`OCC_AUTH_OIDC_ENROLLMENT` (Helm `auth.oidc.enrollment`) accepts the JSON
[OIDC enrollment policy](../authentication/team-enrollment.md). The installation
profile uses `controlPlane.oidc.enrollment`. Without it, each identity needs
an existing attachment or SCIM binding. Enabling SCIM blocks account creation
and group enrollment at sign-in. Any configured admission claim still applies.

## Startup checks for both configurations

For `OIDC_PROVIDER_SETTINGS_INVALID`, follow the startup log's `reason`.
Check each configured provider. The log omits configured names and values.

Check existing installations before upgrading. Flat settings keep their routes.
Startup now rejects unknown `OCC_AUTH_OIDC_*` variables. Remove unused names,
including empty settings for unlisted providers. Check the issuer, endpoints,
client ID and client secret for control characters. The API trims these values
and rejects any remaining characters in Unicode category `C`.

Startup also rejects duplicate Console button labels. Reserve “Google” when
Google sign-in is enabled. The comparison collapses repeated ASCII spaces and
uses Unicode simple case folding. A missing or blank flat label defaults to
`single sign-on`.

If startup fails without a specific reason, check these settings privately.
Avoid logging the environment. If you use Google with flat OIDC, also review
the lower [callback limits per provider](../authentication/external-sign-in.md#session-and-recovery-controls).

Write the issuer without a port. It must match the signed `iss` exactly,
including any trailing slash. The browser visits the configured authorization URL.
The API sends the client secret only to the configured token URL, fetches keys
only from the configured JWKS URL, and refuses HTTP redirects.

## Multiple OIDC providers

SCIM requires flat OIDC settings. A named provider cannot select the directory identity, even if it keeps the legacy callback.

Set `OCC_AUTH_OIDC_PROVIDERS` to one to eight distinct keys in display order,
for example `corp,partner-team`. Separate keys with commas and no spaces.
Each key must match `^[a-z][a-z0-9-]{0,31}$`. Startup rejects a mix of flat
and named provider variables, or two providers with the same issuer and client ID.

Use the prefix `OCC_AUTH_OIDC_<KEY>_` for each provider. Uppercase the key and
replace `-` with `_`. For example, `partner-team` uses
`OCC_AUTH_OIDC_PARTNER_TEAM_ISSUER`. Apply the single-provider rules above
with these suffixes.

- Set `ISSUER`, `AUTHORIZATION_URL`, `TOKEN_URL`, `JWKS_URL`, `CLIENT_ID` and
  `CLIENT_SECRET`. Supply the credentials through protected settings.
- Optionally set `TOKEN_AUTH`, `SCOPES` and the `ENROLLMENT` JSON policy for this provider.
  `DISPLAY_NAME` defaults to the key. An explicit blank label fails startup.
- `LEGACY_CALLBACK` accepts `true` or `false` (default). At most one provider
  can set `true`. This selects `oidc` in place of `oidc/<key>` for all three
  [browser routes](../authentication/external-sign-in.md#browser-callback-and-audit).
  Still use the key when [attaching identities](../../guides/deploy/oidc-sign-in.md#attach-and-detach).

## Helm egress and CA trust

The API uses the chart's unrestricted [control-plane egress](production.md#required-production-controller-environment).
Rendering rejects invalid endpoint settings,
a Secret shared with Google or another chart credential Secret, or an HTTP base URL.
OIDC supports native Agent access.

`auth.oidc.caSecretName` and `auth.oidc.caSecretKey` optionally select a public PEM
CA bundle from a Secret in the release namespace. Both default to empty; set both
or neither, and only while OIDC is enabled. The CA Secret must not be a credential
Secret the chart reads or `database.caSecretName`; it may share a public trust bundle
Secret with `gatewayRouting.private.caSecretName` or `repositoryCredentials.publicCaSecretName`.
Helm rejects invalid names, keys, shared credential Secrets and partial
configuration. Required Secret projection and the `assemble-api-ca` init container
gate API startup. Each input must contain only parseable PEM CA certificates, at
most 1 MiB, without private keys or leaf certificates. This also applies to a
selected Gateway CA bundle when OIDC CA trust is configured.

This opt-in also requires a separately selected `database.caSecretName`, distinct
from the IdP CA Secret. The application URL must name the database by DNS hostname
and use `sslmode=verify-full` and
`sslrootcert=<database.caMountPath>/<database.caKey>`; mounting the Secret alone
is insufficient. IP literal and Unix socket hosts are refused: the PostgreSQL client
sends no TLS server name for an IP host, so Node would check the certificate against
`localhost` instead of the address. Preserve the database's approved roots in that certificate-only
PEM bundle (at most 1 MiB), including public roots if needed. Do not add IdP roots
unless they were independently approved for the database.

Before loading the server, the API checks its actual `OCC_DATABASE_URL` with the
installed PostgreSQL client parser and refuses absent, unreadable, empty or invalid
CA material, ineffective TLS settings, IP or socket hosts (including a `host`
parameter), duplicate URL parameters and nested connection strings. Errors omit the URL and credentials. Password and workload-identity
pools retain this explicit CA; database TLS does not inherit the added IdP roots or
Node's default roots. This checks local configuration at each API process start,
not database reachability.
Change database CA material only during stopped maintenance, then replace the Pod.

The init container combines the IdP bundle with the Gateway CA, when selected, in a
memory volume with a 4 MiB size limit. The API reads it through `NODE_EXTRA_CA_CERTS`, extending
Node's public roots process-wide for API clients using default trust, including
token/JWKS requests. Clients with an explicit CA store keep that store.
The API startup preflight Job also uses the combined bundle. Workers, migration
Jobs and Agents keep their own trust settings. Harness node enrollment reads
the Gateway-only bundle at `OCC_GATEWAY_CA_PATH` (empty without a Gateway CA). An external Gateway issuer without a
custom CA contributes no extra roots. With no OIDC CA values, existing chart trust
wiring is unchanged. TLS verification and OIDC URL restrictions are unchanged.

Secret name/key changes replace the API Pod. Secret content changes require explicit
API Pod replacement, including changes to a combined Gateway CA: assembly and Node
trust loading happen at startup, without hot reload. Restarting only the API
container keeps the init snapshot. The single API replica is interrupted during
replacement. See [private CA setup and rotation](../../guides/deploy/oidc-sign-in.md#trust-a-private-idp-ca).
