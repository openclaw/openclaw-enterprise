# Backends (experimental)

> **Experimental / work in progress.** Backends are an unfinished Installation
> integration abstraction. The contracts and workflows below describe the current
> implemented subset; they are not a general model-provider catalog.

A Backend is Installation-owned configuration that gives related Drivers an
authenticated client. The bundled ChatGPT client manages upstream service
accounts. Its nullable Agent `backendId` association neither grants permissions
nor changes model or Harness selection. The GitHub Backend owns repository
credential configuration for the built-in GitHub policy and uses the separate
Agent `repositoryAccess` selection. The OpenShell Backend owns the gateway
connection and Workspace used by the Sandbox, TokenService or both.
Backends have no OCC resource or write API. Installation administrators can
discover nonsecret configured IDs and types through `GET /backends`.

[Configure the ChatGPT Backend](../guides/integrations/chatgpt.md) for the
operator workflow. The bundled Backend types are ChatGPT, GitHub, and OpenShell.

A **model provider** identifies the service used by a model (for example, OpenAI).
The **Provider → Model** choice in Agent setup selects model configuration; a
Backend supplies clients to Installation Drivers. These are independent choices.
An Agent using an existing OpenAI API key does not need a Backend.

## Read configured Backends

`GET /backends` returns `{data:[{id,type}],meta:{requestId}}` after the selected
IAM Driver authorizes `administer` on the singleton Installation. Namespace
access alone does not grant discovery. The [console](console.md) route
`/console/backends` uses this Installation-wide inventory regardless of the
selected Namespace. Its sidebar tab is hidden while the concept is experimental;
the Create Agent model-provider selector does not query this inventory.

The API projects the validated definitions loaded at startup. It returns no
credentials, paths, workspace identifiers, Driver settings, or full configuration,
and makes no upstream request. A configured Backend is not a health or activation
claim. Authorized empty configuration returns `200` with `data:[]`; unavailable
discovery wiring or IAM is an error, never an empty inventory. Changes take effect
through the existing startup configuration lifecycle below.

## Installation configuration

Add this fragment to the required `occ` and ordinary Driver settings:

```yaml
backend:
  - id: openai
    type: chatgpt
    configuration:
      workspaceId: "11111111-1111-4111-8111-111111111111"
      apiKeyPath: /etc/openclaw/chatgpt/admin-key
      credentialTtlSeconds: 2592000
    drivers:
      service_account: chatgpt-service-accounts
drivers:
  service_account:
    id: chatgpt-service-accounts
    configuration: {}
```

The singular `backend` key is an array; omission or `[]` means none. IDs are
unique strings of 1–200 characters, counted as Unicode code points, with no
leading or trailing whitespace and no control characters (C0, DEL or C1) or
line (U+2028) or paragraph (U+2029) separators. An Agent's `backendId` follows
the same rule, so any configured ChatGPT Backend ID can be selected. A GitHub
Backend ID must also fit in 200 UTF-16 code units (for example, 100 characters
outside the Basic Multilingual Plane), because repository bindings store it
under that bound. `openai` is an operator-chosen ID. The bundled types are
`chatgpt`, `github`, and `openshell`; each has its own closed configuration and
required member Drivers. A ChatGPT workspace UUID identifies the upstream workspace, not a Namespace.

`apiKeyPath` must be an absolute mounted file path. The key needs
`chatgpt.enterprise.service_account.write` and authority for that workspace.
Inline keys and configurable upstream URLs are unsupported. Credential TTL
accepts 1–2,592,000 seconds and defaults to 2,592,000 (30 days); changing it does
not renew issued credentials. Retired `integrations` and `adminKeyPath` keys fail.
The production chart's `backend.chatgpt.secretName` must be a lowercase
DNS-subdomain Kubernetes resource name of at most 253 characters. Its
`backend.chatgpt.key` accepts letters, digits, `-`, `_` and `.`, up to 253
characters, but cannot be `.` or start with `..`; the unchanged default is
`admin-key`.

`backend[].drivers` declares required membership. The ChatGPT Backend and its
selected `service_account` Driver must be configured together with matching IDs.
OCC selects one Driver per capability, so only one ChatGPT Backend is supported.
Missing, conflicting, or unselected members reject configuration.

### GitHub repository credentials

To manage GitHub Apps in the Console, select the built-in GitHub Backend on
the API and Worker. Keep the TokenService, Sandbox, Credential Proxy and
Sandbox network ceiling for your deployment.

```yaml
backend:
  - id: github-primary
    type: github
    configuration: {}
    drivers:
      repo: repository-credentials
repository:
  id: repository-credentials
  configuration:
    sessionDurationSeconds: 600
```

Omit `registryPath`, `repositoryNetworkPolicyCeiling` (even an empty list)
and prepared sender settings. In Helm, leave
`repositoryCredentials.registryConfigMapName` empty. Start both processes
with the same settings. An Installation administrator can now
[register Apps and assign repositories](../guides/repository-credentials.md#register-the-app)
without restarting either process. OCC starts with no grants. It does not
import an existing registry. Retire its revisions before switching.

#### Configured Git and the prepared sender

To keep repository policy in a file, supply `registryPath` and the Installation
repository ceiling. The following example also enables the prepared sender.

```yaml
backend:
  - id: github-primary
    type: github
    configuration:
      registryPath: /etc/openclaw/repository-registry/registry.json
    drivers:
      repo: repository-credentials
repository:
  id: repository-credentials
  configuration:
    sessionDurationSeconds: 86400
  nativeSender:
    controlSocket: /run/openclaw/repository-control/private/control.sock
    publicCaPath: /etc/openclaw/repository-ca/ca.crt
  preparedGitHub:
    custodyKeyPath: /etc/openclaw/prepared-repository/custody.key
    privateKeyPath: /etc/openclaw/prepared-repository/private-key.pem
```

Keep the ordinary required Driver settings alongside this fragment. One GitHub
Backend is supported and may coexist with one ChatGPT Backend. Its member ID
must match `repository.id`. With this configuration, the API and worker use the
built-in GitHub registry policy. They require no public Repo Driver registration.
Omit both the GitHub Backend and `repository` to leave Git unconfigured.
Existing configurations may keep or omit `repository.policyMode: built-in` with
the same policy. Startup rejects other values and
the retired `drivers.repo` selection. Drain admitted work on its original owner
before changing senders. The registry's Backend ID must match the definition,
and the session duration must fit the registry's maximum.
See [prepared native Git](repository-credentials/prepared-native-git.md#install-and-check)
for delivery settings.

The API, worker, and credential service consume the same immutable, versioned
registry ConfigMap. Its exact Namespace, repository, and profile policies own
admission; no repository list is stored in Helm values. Follow the
[repository credential reference](repository-credentials.md) for registry fields
and the [operator guide](../guides/repository-credentials.md) for service setup.
The capability requires the bundled Kubernetes Compute Driver without a Sandbox
Driver; admitted Agents must use a supported
[runtime and authentication combination](repository-credentials.md).

### OpenShell gateway

The OpenShell Backend connects to one Gateway. For the mTLS connection shown
below, set the Helm value `backend.openshell.clientSecretName` to an existing
Secret. The chart mounts `ca.crt`, `tls.crt` and `tls.key` under
`/etc/openclaw/openshell`. If you use a bearer token, mount its file separately.

The installation check, API and worker require the exact projected paths for
a certificate, private key or CA in the client mount. Even `./tls.key` in place
of `tls.key` fails the check. Custom packaging can supply the matching certificate
or key outside the chart mounts. Mount the OIDC client secret separately. Keep
all management files outside the operator mount. The Gateway client checks the
files when it connects.

For [operator reads](credential-sources/openshell.md#supply-the-gateway-credentials),
set `backend.openshell.operatorSecretName` to a separate Secret in the release
namespace. Set `backend.openshell.operatorWorkerOnly: true` for Worker access
alone. This example uses management access only.

```yaml
backend:
  - id: openshell
    type: openshell
    configuration:
      endpoint: https://openshell-gateway.openshell-system.svc:8080
      auth:
        mode: mtls
        certificatePath: /etc/openclaw/openshell/tls.crt
        privateKeyPath: /etc/openclaw/openshell/tls.key
      rootCertificatePath: /etc/openclaw/openshell/ca.crt
    drivers:
      sandbox: openshell-sandbox
```

Its closed `configuration` accepts:

- `endpoint`: `host:port` (bracket IPv6 literals, such as `[2001:db8::1]:8080`),
  or an `http`/`https` origin (case-insensitive scheme) without credentials,
  path, query, or fragment. HTTP uses port 80 when omitted; an explicit `:80`
  also remains 80 in the gRPC target. HTTPS retains its default 443.
  Either form refuses an IPv6 zone ID and IPv4 shorthand, hex, or leading
  zeros. The port must be 1 to 65535, and a bare value must also parse as
  `http://<value>`, as both gateway clients read it.
- `serviceName`, `scheme`, and `port`: used when `endpoint` is omitted. A dotted
  name is used as-is; a bare name resolves in each tenant namespace. `port`
  defaults to `8080`, and `scheme` to `https` only when `rootCertificatePath`
  is set. OAuth2 credential sources refuse `token_url` hosts in the gateway's
  namespace when OCE knows it from a `serviceName` or `endpoint` host
  `<service>.<namespace>.svc[.<cluster domain>]`.
- `auth`: `{ mode: unauthenticated }`, `{ mode: bearerTokenFile, path }`,
  `{ mode: mtls, certificatePath, privateKeyPath }`, or
  `{ mode: oidcClientCredentials, ... }`. File paths must be absolute.
  mTLS requires HTTPS and supplies the client certificate and key to gRPC only;
  Service HTTP/WebSocket requests retain their separate scoped bearer identity.
  OIDC client-credentials takes `tokenUrl` (absolute `https`; `http` only
  to loopback), `clientId`, `clientSecretPath` (absolute), and optional
  `tokenAuth`, `audience`, `scope`; the client exchanges credentials, caches
  until a refresh margin, re-reads the secret, and presents it as the
  gRPC `authorization` bearer.
- `requestTimeoutMs`: the per-call deadline, from 1000 to 30000 ms. The bound
  limits how late a timed-out credential registration can land. Sandbox
  deletion has its own 120-second bound: OpenShell answers only after the
  Sandbox Pod terminates, and OCE waits until the Sandbox is gone.
- `rootCertificatePath`: an absolute path to the gateway CA. An `https`
  `endpoint` at an IP address sends no TLS server name, so the gateway
  certificate must carry that IP address.
- `operatorTls`: optional `{ certificatePath, privateKeyPath }`, both absolute
  paths. Use HTTPS and enable operator authentication on the Gateway. Authorized
  OpenShell TokenService callers use this separate mTLS identity to read Provider
  credentials, including for authenticated MCP tool listing. Registering
  confidential OAuth Clients and GitHub Apps requires this identity and
  Workspace Secrets. Confidential Template OAuth also needs
  [Secret reveal](credential-sources/openshell.md#configure-the-installation)
  for code exchange. [Console-managed Git](credential-sources/openshell.md#manage-repositories-in-the-console)
  needs reveal so the API and Worker can check access with a stored App key.
  Configured GitHub Apps can leave reveal disabled.
  Other RPCs use the configured `auth` identity.
- `insecureTransport: network-policy`: required when the connection lacks TLS or
  bearer/mTLS authentication, and rejected otherwise. It cannot enable plaintext
  mTLS. It declares that
  NetworkPolicy restricts the gateway to the OCE API, worker, and OpenShell
  supervisors. Credential registration sends resolved values over this
  connection, and OCC cannot verify the NetworkPolicy itself.

Set either `endpoint` or `serviceName`. Configure one OpenShell Backend.
List at least one member in its `drivers`. Each Driver ID must match the
Installation selection.

| OpenShell use | Backend members            |
| ------------- | -------------------------- |
| Storage alone | `token_service: openshell` |
| Sandbox alone | `sandbox` as above         |
| Both          | Both members               |

[OpenShell custody](credential-sources/openshell.md) requires a fixed HTTPS
`endpoint` with authenticated management access. For Embedded model delivery,
add `operatorTls` to `configuration`.

For native delivery, select the [OpenShell Sandbox](drivers/openshell-sandbox.md)
and set [`drivers.credential_proxy`](drivers/selection.md#select-a-credential-proxy)
on the Installation. The Proxy uses the Sandbox connection. Omit it from the
Backend member list.

Mount management credentials in the API and Worker. Restart affected processes
after certificate rotation.

Keep the original Gateway and backing store. Restarting with that store
preserves ownership. Switching Gateway or store is unsupported, even with the
same Backend ID or endpoint. If you switched, identify and retire the Installation's
Workspaces, Sandboxes, Providers and profiles on the original system. Revoke
affected credentials at their issuer if you cannot confirm retirement.

For native OpenShell mTLS, a verified client certificate's CN becomes the User
subject and OU values become roles. Without an OIDC administrator role configured,
an authenticated User has platform administrator authority. Treat the dedicated
client CA and every certificate it signs as administrator credentials. Keep the
client key in the trusted control plane, never an Agent or Sandbox. With OIDC
configured, its administrator-role check still applies; mTLS does not bypass it.

## Driver and client contract

The [Backend contract](../../packages/contracts/src/index.ts) groups an ID,
concrete client, and declared member IDs. Composition constructs
`Backend<ChatGPTClient>` and injects it into `ChatGPTServiceAccountDriver`.
Membership is established there; the ordinary Driver registry retains its
`(capability, id)` identities and has no generic Backend ownership field.

Only the API reads the ChatGPT admin key and constructs its client and
ServiceAccount Driver. The worker receives nonsecret ChatGPT definitions for reconciliation.
Existing Driver lifecycle, controller/state injection, Compute credential
storage, installed factory signatures, and package trust rules remain unchanged.

For GitHub, the API and worker bind `GitHubRepositoryPolicy` to the configured
Backend and selected duration. With Console management, OCC builds the
policy for each request from approved assignments and checks GitHub. For native delivery, the worker invokes session operations through the
selected native sender and its private control socket.
Only the separate service owns the App key, private TLS material, token
acquisition, and forwarding engine.

## Agent association and immutable deployment

[Agent create and PATCH](agents.md#backend-association) use these rules:

| Input                   | Create       | PATCH                        |
| ----------------------- | ------------ | ---------------------------- |
| Omitted                 | Save `null`. | Preserve current value.      |
| `null`                  | Save `null`. | Clear the draft reference.   |
| Known ChatGPT ID        | Save the ID. | Replace the draft reference. |
| Malformed or unknown ID | Reject.      | Reject.                      |

PATCH still requires `configurationId`. Malformed/empty IDs return
`400 INVALID_REQUEST`; unknown nonempty IDs return `404 NOT_FOUND`.
No Backend is inferred from model configuration or an account, and saving an
Agent makes no upstream call. At deployment, OCC writes the chosen Backend ID to the Agent revision.
PostgreSQL stores it in the `backend_id` column. Later draft edits leave that value unchanged.

A GitHub Backend ID is invalid in this field; the general `/backends` inventory
includes both types. Configure this association through the Agent API or a Preset.
The Create Agent model-provider selector does not configure it. Repository access
uses the separate admitted binding policy.

An Agent can select a model Credential Source without a Backend. For managed
ChatGPT issuance, the [ServiceAccount](service-accounts.md) records the
Backend and workspace. TokenService stores the issued PAT as a static
Source in the same Namespace. Bind that Source to Dedicated Codex.
Deployment and dispatch check the Source and its grants separately from
the Backend permissions used for issuance.

The ChatGPT client cancels unused HTTP error bodies and responses declared
larger than its 4 MiB allowance before reporting a sanitized failure. Cancelling
releases occupied transport capacity without reading the discarded body. This cleanup adds
no automatic retries or provider-effect guarantees.

## Startup identity and safe Backend changes

Startup validates configuration and required dependencies, without scanning
saved Agent references or managed bindings. A stale reference therefore does
not prevent the API from starting so an authorized operator can repair it.
Create/PATCH/deploy and reconciliation still require configured Backend IDs;
issuance, deletion, admission, and reconciliation reject mismatched bindings.

Removing or retargeting a Backend does not reassign its existing accounts or
revoke their credentials. Affected operations fail closed until the original
configuration is restored or their references are repaired. Retain the original
configuration for exact upstream cleanup. To replace a managed deployment,
detach its account, clear/change `backendId`, supply valid independent
credentials, deploy, and wait for predecessor retirement before deleting the
unused account. Failed cleanup retains state for retry. Key/TTL changes preserve
ownership and do not rewrite existing credentials.

Unsupported state predating Backend composition requires explicit cleanup and recreation of the
selected disposable state, as recorded in the
[implementation specification](../../specs/plans/17-provider-driver-abstraction/contract.md#migration-and-implementation-boundaries).
Ownership is never inferred or backfilled. Draft edits and API shutdown do not
stop workloads; exact upstream cleanup still needs the original configuration.

## Production packaging and verification

Helm uses this packaging object separately from the Installation array:

```yaml
backend:
  chatgpt:
    enabled: true
    secretName: occ-chatgpt-admin
    key: admin-key
```

Enable it with the Installation Backend. The dedicated Secret mounts only in
the API Pod at `/etc/openclaw/chatgpt/admin-key`; `apiKeyPath` must match.
The API uses unrestricted control-plane egress. The bundled client sends HTTPS
directly to the fixed `api.chatgpt.com` origin. Verify DNS, routing, and TLS trust
before enabling the Backend; the chart does not configure an HTTP CONNECT or
`HTTPS_PROXY` transport. See the [deployment guide](../guides/deploy.md) and
[security boundary](security.md).

To verify the admin key and route, [issue a service-account credential](../guides/integrations/chatgpt.md#verify-backend-access).
`GET /backends` only reads Installation configuration and makes no upstream
request. Successful issuance does not prove that an Agent can reach its model.

The [lifecycle flow](../flows/service-account-driver-credential-delivery.md) names code and proof
boundaries. Local API, PostgreSQL, Driver, and packaging tests do not prove live
provider calls or model execution. See
[service-account testing](../testing/slack.md#service-account-coverage) for the remaining coverage and its limits.

## Deferred behavior

Optional member Drivers, per-Agent Driver selection, automatic account creation,
clientless Backends, installed Backend loading/injection, Backend detail,
creation, and management UI, OAuth/refresh, renewal, and a common inference API
remain out of scope.

## Related

- [Agents](agents.md)
- [Service accounts](service-accounts.md)
- [Driver selection](drivers/selection.md)
- [Platform design](../design/drivers.md#drivers-and-backends)
