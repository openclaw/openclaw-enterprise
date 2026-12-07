# OIDC controller settings

`auth.oidc.enabled` enables generic OpenID Connect sign-in for the API. It requires
the [single-controller external sign-in profile](../authentication/external-sign-in.md#external-sign-in-profile)
and a recovery account. Use [Enable OIDC sign-in](../../guides/deploy/oidc-sign-in.md)
for setup.

| Variable                                                     | Helm value                                          | Behavior                                                                                                               |
| ------------------------------------------------------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `OCC_AUTH_OIDC_ISSUER`                                       | `auth.oidc.issuer`                                  | The exact `iss`; with the client ID it determines the provider instance.                                               |
| `OCC_AUTH_OIDC_AUTHORIZATION_URL`, `_TOKEN_URL`, `_JWKS_URL` | `auth.oidc.authorizationUrl`, `tokenUrl`, `jwksUrl` | Each URL uses `https:` on 443 and a DNS host, with no userinfo, query or fragment. Hosts can differ. Never discovered. |
| `OCC_AUTH_OIDC_CLIENT_ID`, `OCC_AUTH_OIDC_CLIENT_SECRET`     | `auth.oidc` Secret keys                             | Read from the dedicated `auth.oidc.secretName` Secret. All required values or none.                                    |
| `OCC_AUTH_OIDC_TOKEN_AUTH`                                   | `auth.oidc.tokenAuth`                               | `client_secret_post` (default, not rendered) or `client_secret_basic`.                                                 |
| `OCC_AUTH_OIDC_DISPLAY_NAME`                                 | `auth.oidc.displayName`                             | Optional Console label, 1–40 printable characters.                                                                     |

`OCC_AUTH_OIDC_ENROLLMENT` (Helm `auth.oidc.enrollment`) accepts the JSON
[OIDC enrollment policy](../authentication/team-enrollment.md). The installation
profile uses `controlPlane.oidc.enrollment`. Absence requires explicit identity
attachment and disables automatic account creation.

For single and named providers, enter literal values in Helm. Before upgrading an older chart,
[check settings that contain dollar signs](../../guides/deploy/oidc-upgrade.md#preserve-oidc-values-during-a-chart-upgrade).

## Multiple OIDC providers

Configure up to eight named OIDC providers under `auth.oidc.providers.<key>`
(installation profile `controlPlane.oidc.providers.<key>`), where each `<key>`
matches `^[a-z][a-z0-9-]{0,31}$`. In Helm values YAML files, **quote every
provider key** (for example, `"corp":`, `"partner":`, `"on":`): Helm's YAML 1.1
parser resolves unquoted boolean spellings (`on`, `yes`, `off`, `no`, `y`, `n`,
`true`, `false`) to `true` or `false` before chart validation, which can alter
the callback route or collapse two bare keys (such as `on` and `yes`) into one
provider. The JSON installation profile renderer quotes those keys automatically.

Named providers require `auth.oidc.enabled: true`
and are mutually exclusive with the top-level single-provider fields above
(`issuer`, `authorizationUrl`, `tokenUrl`, `jwksUrl`, non-default `secretName`,
`clientIdKey`, `clientSecretKey`, `tokenAuth`, `displayName`, and `enrollment`).
`auth.oidc.legacyCallback` is rejected at the flat scope; set `legacyCallback`
only under `auth.oidc.providers.<key>`.
`auth.oidc.caSecretName` and `auth.oidc.caSecretKey` remain shared API-wide under
`auth.oidc`.

```yaml
auth:
  recoveryUserId: "<recovery administrator user ID>"
  oidc:
    enabled: true
    providers:
      "corp":
        issuer: https://corp.idp.example.com/
        authorizationUrl: https://corp.idp.example.com/authorize
        tokenUrl: https://corp.idp.example.com/oauth/token
        jwksUrl: https://corp.idp.example.com/.well-known/jwks.json
        secretName: occ-oidc-corp
        displayName: Corp SSO
        legacyCallback: true
      "partner":
        issuer: https://partner.idp.example.com
        authorizationUrl: https://partner.idp.example.com/authorize
        tokenUrl: https://partner.idp.example.com/token
        jwksUrl: https://partner.idp.example.com/jwks
        secretName: occ-oidc-partner
```

Each provider entry accepts:

| Helm value (`auth.oidc.providers.<key>.*`)          | Behavior                                                                                                               |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `issuer`, `authorizationUrl`, `tokenUrl`, `jwksUrl` | Required. Same `https:` port 443 DNS-host rules as single-provider OIDC; each URL's host can differ.                   |
| `secretName`                                        | Required (no chart default). Dedicated Secret distinct from every other provider, Google, CA, and chart Secret.        |
| `clientIdKey`, `clientSecretKey`                    | Optional Secret keys; default to `client-id` and `client-secret` and must differ.                                      |
| `tokenAuth`                                         | Optional: `client_secret_post` (default, not rendered) or `client_secret_basic`. Explicit empty values are rejected.   |
| `displayName`                                       | Optional Console label, 1–40 printable characters (blank or whitespace-only values are rejected); defaults to `<key>`. |
| `enrollment`                                        | Optional per-provider [OIDC enrollment policy](../authentication/team-enrollment.md).                                  |
| `legacyCallback`                                    | Optional boolean; at most one provider may set `true` to keep `/api/auth/providers/oidc/callback` during migration.    |

Choose distinct Console button labels, including “Google” when Google sign-in is
enabled. The comparison collapses repeated ASCII spaces and uses Unicode simple
case folding. Each provider also needs a distinct `(issuer, clientId)` pair.

In multi-provider mode, the chart renders `OCC_AUTH_OIDC_PROVIDERS` with the sorted
comma-separated provider keys, plus per-provider variables prefixed with
`OCC_AUTH_OIDC_<KEY>_` (where `<KEY>` uppercases the key and replaces `-` with `_`):
`ISSUER`, `AUTHORIZATION_URL`, `TOKEN_URL`, `JWKS_URL`, `CLIENT_ID`, `CLIENT_SECRET`,
and optional `TOKEN_AUTH`, `DISPLAY_NAME`, `ENROLLMENT`, and `LEGACY_CALLBACK`
(`"true"`). Flat `OCC_AUTH_OIDC_*` provider variables cannot be combined with
`OCC_AUTH_OIDC_PROVIDERS`.

The operator selects each endpoint independently. The API sends the client secret only to the
configured token URL, fetches keys only from the configured JWKS URL, and refuses HTTP redirects.
The browser visits the configured authorization URL; the API does not fetch it. The issuer still
must match the signed ID token exactly.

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
token/JWKS requests. Clients with an explicit CA store keep that store. IdP roots
are not added to workers, Jobs or Agents: the chart also sets `OCC_GATEWAY_CA_PATH`
to the Gateway-only bundle (empty without one), and Harness node enrollment reads
that instead of the combined bundle. An external Gateway issuer without a
custom CA contributes no extra roots. With no OIDC CA values, existing chart trust
wiring is unchanged. TLS verification and OIDC URL restrictions are unchanged.

Secret name/key changes replace the API Pod. Secret content changes require explicit
API Pod replacement, including changes to a combined Gateway CA: assembly and Node
trust loading happen at startup, without hot reload. Restarting only the API
container keeps the init snapshot. The single API replica is interrupted during
replacement. See [private CA setup and rotation](../../guides/deploy/oidc-sign-in.md#trust-a-private-idp-ca).
