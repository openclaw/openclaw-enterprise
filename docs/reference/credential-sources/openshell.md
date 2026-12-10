# OpenShell credential custody

Select OpenShell TokenService to keep each Source in a Workspace Provider.

- For direct model delivery, select [Development mode](../agents/deployment.md#development-mode)
  on each deployment. The Worker needs [operator access](../drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access)
  to read the static Source. With Embedded OpenClaw, the Gateway and Harness
  share the copy. With [plain Kubernetes Codex](../harness-execution.md#harness-authentication),
  only the Dedicated Harness gets the model key.
- For native Dedicated delivery, the matching OpenShell Sandbox and Credential
  Proxy attach the Provider. Without that pair, OCC refuses native delivery.

**OCC must control each managed Workspace exclusively.** Both development
and production Installations support this Driver.
The paired Sandbox still needs [production isolation work](../drivers/openshell-sandbox.md#remaining-qualification-work).
Keep Agent traffic separate from Gateway management RPCs and review the
[verification limits](#verification-limits) before rollout.

| Credential                            | Supported configuration                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| [Static Source](#static-sources)      | A generic key, an OpenAI API key or a Codex PAT                                |
| [Template OAuth](#oauth-accounts)     | Manual or MCP Template and a public or confidential Client at a trusted issuer |
| [Codex device login](#oauth-accounts) | Enrollment and renewal with the built-in preset                                |
| [GitHub App](#github-app-custody)     | A Namespace Client and short-lived repository tokens that OpenShell renews     |

See [Agent and Plugin limits](../credential-sources.md#implementation-status).

## Configure the Installation

Use Kubernetes Compute. Configure the API and Worker identically before creating
Namespaces. The Sandbox manages each Namespace's Workspace when selected.
Otherwise TokenService manages it. Changing TokenService cannot move credentials.
Existing registrations can block the change.

1. Set Installation `drivers.token_service` to `{ id: openshell, configuration: {} }`.
   You can omit `drivers.secret` and [skip the private Kubernetes store](../drivers/kubernetes-secret.md#tokenservice-private-custody).
   If you keep the Driver, OpenShell still owns the values. OCC never falls back to that Driver.
2. In the [OpenShell Backend](../backends.md#openshell-gateway), set
   `drivers.token_service: openshell`. Use a fixed HTTPS `endpoint` with
   management mTLS or a bearer token file.
3. Give the management identity permission to read Gateway information and the
   active built-in `default` Workspace. OCC uses that Workspace's UUID to identify
   the store. The Gateway must advertise exactly one credential driver,
   `openshell-driver-db-credstore` of type `openshell/openshell-driver-db-credstore`.

For native attachment, add the selected OpenShell Sandbox ID to the Backend's
`drivers.sandbox`. Also [select its Proxy](../drivers/selection.md#select-a-credential-proxy)
in the Installation's `drivers.credential_proxy`.

### Protect each Namespace's Workspace

Exclude other writers, even for OCC custody. Never reuse managed names.
OCC checks IDs, but delayed or concurrent writes by name can affect a replacement.
[OpenShell #5931](https://github.com/ai-openshell/openshell/issues/5931) tracks
this risk for Providers.

Leave the Workspace member list empty. Do not add OCC.
Before accessing a Client Secret or setting up renewal, TokenService checks
[`ListWorkspaceMembers`](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/workspace.rs#L616-L657)
and refuses the operation if it finds any explicit Workspace User or Admin.
Membership can change afterward.

Use a dedicated Platform Admin identity for management.
[Platform Admins and authenticated operators](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/auth/workspace_authz.rs#L125-L205)
can administer Workspaces without membership. Restrict both separately.
If the Gateway admin role is empty, every authenticated user has Platform Admin
access to Workspaces.

### Supply the Gateway credentials

For public Client registration and Sandbox attachment alone, use management
access. Omit `operatorSecretName` and `operatorTls`.

**Limit operator access.** With `operatorSecretName`, the Worker can read
Providers across the Gateway even with Workspace Secret reveal off. If you
cannot grant this access, [remove the operator settings](../../guides/deploy/production-installation-changes.md).
Clear `operatorSecretName` and `operatorWorkerOnly` in Helm and remove
`operatorTls` from the Backend.

If only the Worker reads model keys, set `backend.openshell.operatorWorkerOnly: true`.
This works for Embedded OpenClaw and Dedicated Codex without a Sandbox.
The API then lacks operator mTLS for Provider reads, Slack validation,
authenticated MCP tool listing and confidential Client or GitHub App registration.

For [OpenShell 0.1.11](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/cli.rs#L264-L266),
set `--enable-operator-auth true` and use `--tls-client-ca` to trust the issuer.
For the OpenShell chart, see the [mTLS settings](../drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access).
Issue a client authentication certificate with `OU=operator`. Keep this OU
off the management certificate. Helm checks that the Secret names
differ. It cannot verify the certificate subjects.

In the OCE chart, name two existing Secrets in the release namespace.

```yaml
backend:
  openshell:
    clientSecretName: gateway-management
    operatorSecretName: gateway-operator
    operatorWorkerOnly: true # Omit when the API also needs operator access.
```

Both processes mount the management Secret (`ca.crt`, `tls.crt`, `tls.key`)
at `/etc/openclaw/openshell` as in the [Backend example](../backends.md#openshell-gateway).
By default, setting `operatorSecretName` mounts the operator Secret
(`tls.crt`, `tls.key`) read-only in the API and Worker. Upgrade preflight Jobs
omit it. Keep these Backend paths identical even with a Worker-only mount.
Restart the processes that use the key after rotation.

```yaml
operatorTls:
  certificatePath: /etc/openclaw/openshell-operator/tls.crt
  privateKeyPath: /etc/openclaw/openshell-operator/tls.key
```

For confidential Clients and GitHub Apps, set `--enable-workspace-secrets true`.
The OCE chart leaves Gateway settings unchanged.

**Configured GitHub Apps can leave Secret reveal disabled.** OCC verifies
the key you supply at registration or rotation. OpenShell uses the stored key
inside the Gateway to issue and renew installation tokens.

**Confidential Template OAuth** requires `--enable-secret-reveal true`.
OCC reads the Client secret for code exchange. OpenShell can renew existing
Providers with reveal disabled. Enabling reveal lets authorized operators
read all accessible Workspace Secrets, including long-lived GitHub App keys.

## Static Sources

[Register a static Source](managed-static.md#register-a-source) with a nonempty
credential of at most 8,192 UTF-8 bytes. Omit NUL, CR and LF characters.

For Sandbox delivery, each approved request must use the Provider's
`Authorization` header. The client chooses the prefix. A Sandbox can bind the
Source only once because the Provider supplies one placeholder. The Sandbox
maps it to the binding's environment at launch.

For [Gateway startup](../drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access)
or an [upstream channel proxy](../agents/network-proxy.md), select a ready static
Source in the Agent's Namespace. Compute delivers the value to the Gateway
or Envoy. Redeploy after rotation.

Withdraw, delete and replace earlier preview profiles. OCC can remove them
but cannot use or update them.

## Direct bindings

A [direct Template binding](../credential-sources.md#bind-a-source-to-an-agent)
to a static or OAuth Source attaches the Source's own Provider. The Gateway
delivers each rotation and renewal itself. OCC does not recheck the Agent's
permissions then, so removing its `operate` grant does not end access.
[Withdraw the binding](withdrawal.md) to stop it.

<a id="namespace-clients"></a>

## OAuth Clients

[Public Clients](../connection-templates.md#register-a-client) (`none`) store only metadata
at Installation or Namespace scope. Each account gets its own Namespace Source and Provider.

Confidential Clients require a ready Namespace with generated placement.
Accounts can share a Workspace Secret (8,192 UTF-8 bytes maximum).
Allow 1–16 exact, canonical HTTPS token URLs without queries, each up to
2,048 UTF-8 bytes. Rotation preserves Secret identity and URLs.

Avoid surrounding whitespace in OAuth secrets and refresh tokens.
OpenShell 0.1.11 trims them during renewal.

During [Client recovery](../connection-templates.md#recover-an-interrupted-client-registration),
the Worker records the original Secret ID before deletion. Absence can mean
a pending write. Never remove a replacement by name.

## Inference-only Clients

**Synthetic registration only.** Use a ready OCE-managed Namespace without
`existingNamespace`. Configure [Workspace Secrets and API operator access](#supply-the-gateway-credentials).

Installation administrators call `POST /credential-clients` with `kind: "oauth2-client-credentials"`,
`displayName`, `namespaceId`, `clientId` and write-only `clientSecret`. Set
`issuerProfile.kind` to `entra-public-cloud` and `issuerProfile.tenantId` to the directory UUID.

This profile fixes `client_secret_post` and `https://login.microsoftonline.com/{tenantId}/oauth2/v2.0/token`.
Use a separate application per team. Rotation returns `409`. Register a replacement.
No exchange or Agent delivery yet.

## OAuth accounts

Use only an issuer that guarantees **the same account and granted scopes on every
refresh**. OCC shows the original consent. The Gateway renews directly, so OCC
cannot confirm the account or scopes of a later token.

For [Template consent](../connection-templates.md#connect-an-account), select a
manual or MCP Template and a compatible Client. The Gateway renews each account
with the original Client and allowed token URL. MCP renewal includes the saved resource.

Built-in Codex device login uses its own preset. Limit testing to controlled accounts.

**Use trusted, direct HTTPS token endpoints that never redirect.** Configure
trusted TLS roots and remove HTTP, HTTPS and all-proxy settings from the Gateway.
On OpenShell 0.1.11, public Clients have no Workspace Secret endpoint restriction.
Assume their renewals can follow redirects. For both Client types, the Gateway
resolves addresses independently and cannot enforce OCC's public-address check
for MCP. Restrict Gateway egress to trusted destinations.
[OpenShell #6248](https://github.com/ai-openshell/openshell/issues/6248) tracks
optional IP policy.

Use OCC custody if you require redirect refusal or public addresses for MCP
on every renewal.

If deployment reports **Reconnect required**, OpenShell has stopped renewing
the grant. Connect the account again, select the new Source for the Agent, and
deploy again. You can [retire the old Source](#retire-an-account) once nothing
uses it.

### If enrollment stops

Check the [Source list](../credential-sources.md#read-and-list-sources) before
repeating consent. You need read access to see the Source.

| State         | What it means                                                                              | Next step                                                                         |
| ------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `registering` | OCC recorded the Provider. The Gateway may already renew the grant. Agents cannot use it.  | If setup failed, ask an administrator to retire the Source before starting again. |
| `ready`       | OCC confirmed enrollment and committed the audit record and any configured access binding. | Reuse the Source. Deployment still checks permissions and availability.           |
| `deleting`    | Retirement is pending. Renewal may continue until the Gateway removes the grant.           | [Finish retirement](#retire-an-account).                                          |

Browser consent grants the person read and operate access on that exact Source
through the **Connected account owner** role. For device login, the IAM
configuration determines whether OCC grants access to the creator.

If you cannot see a Source, ask an administrator to check the Namespace.
If OCC could not save the Source, the Workspace can still contain a profile
and a Provider with a short-lived access token. OCC sends the refresh grant
only after it saves the Source. Confirm that enrollment has stopped. Verify
the Namespace and Source IDs on the Provider labels and profile annotations.
If you can confirm ownership, remove the Provider first, then its profile.

### Retire an account

Clear blocking references and [delete the Source](../credential-sources.md#delete-a-source).
If deletion stays pending, restore access to the original Gateway so cleanup can
finish. Removing the Provider stops local renewal and preserves the Client.
Revoke the upstream grant separately at the issuer.

## GitHub App custody

Configure [operator access](#supply-the-gateway-credentials) through `operatorTls`.
Use a generated placement for the Agent's ready Namespace.

### Manage repositories in the Console

[Register the App](../../guides/repository-credentials.md#register-the-app) with the numeric
App ID and key. OCC verifies the supplied key and the accounts you select before
saving it. OpenShell accepts 1–16 exact mint URLs. Removing approval blocks use
in OCC and leaves the Secret's URLs unchanged. Rotation keeps the URLs.
Register another Client for a new URL. [OpenShell #6141](https://github.com/ai-openshell/openshell/issues/6141)
concerns editing them in place.

**Only enable discovery if you trust both the API and Worker as Gateway operators.**
Set `--enable-secret-reveal true` on the Gateway. This lets authorized operators
read all accessible Workspace Secrets. OCC never enables it. For discovery
with a saved key, TokenService checks the Client, placement
and Secret ownership and calls `RevealSecret` over operator mTLS. The long-lived
key enters OCC memory to sign a short-lived App JWT. OCC keeps no second copy.
The JWT carries App-wide authority beyond the approved Provider URLs. OCC uses
it to check installations and requests a temporary metadata-read token to list
repositories. It revokes that token after use.

The Worker checks GitHub again before activation. It uses the same operator
identity to read the saved key. Missing access or an outage alone leaves
grants intact.

With reveal disabled you can verify a supplied key, register or rotate it and
remove saved access. Checks that require the saved key fail. File-based Git and
existing Provider renewal work without reveal. [OpenShell #6188](https://github.com/ai-openshell/openshell/issues/6188)
could keep the key in OpenShell during discovery. It is optional and does not
block Credential Design 1.0.

### Use a configured registry

1. [Configure repository access](../../guides/repository-credentials/openshell-git-push.md#1-configure-source-backed-repository-access).
   Set `appId` and `githubInstallationId` in the registry. To register the key
   before choosing repositories, set `"repositories": []` and omit
   `installationAccess`. This grants no repository access.
2. Register the Client in that Namespace. Check the App ID and installation
   token URL shown in the Console, then supply the PEM signing key (at most
   8,192 UTF-8 bytes including line breaks). OCC verifies the App and stores
   the key in a Workspace Secret restricted to that URL.
3. Before deploying, add each full `owner/repository`, numeric `repositoryId`
   and Namespace permissions. Get the ID with `gh api repos/OWNER/REPO --jq .id`.
   Check the pair carefully. OpenShell trusts GitHub to honor the requested IDs
   and permissions. Update the Installation policy ceiling and restart the API
   and Worker to load the settings. You can keep the same Client.

Rotating the key preserves the approved URL. Register a new Client if the App
or installation changes, or if an existing Client has no approved URL.

### Deployment and renewal

At deployment OCC checks the selected policy, Installation limits and Agent grants.
It reuses an authorized Source in the same Namespace and TokenService instance
only for the same Client, App, installation, repository set and token permissions.
Two readers can share. A writer needs a separate token. For a mixed selection,
GitHub applies one permission map across all repositories. Each Sandbox still
enforces its own read, write and pull request routes.

OCC records the Provider before enabling renewal. OpenShell signs the App JWT,
requests the initial token and renews it in that Provider using the current key.
The key stays out of the Sandbox. Renewal continues while the OCC API is down.
[Verify renewal](../../guides/repository-credentials/openshell-git-renewal.md)
from the running Agent.

**Changing access.** Console-managed reductions [trigger withdrawal](withdrawal.md).
Changing the registry alone cannot revoke a running grant. OCC leaves a shared
Provider's scope intact and selects or creates the matching Source.

**Retirement.** The OCC API periodically checks deployment-created Sources after
a five-minute admission window. It waits for the last reference and outstanding
work to clear, then removes the Provider, renewal state and profile. It retries
failed removals and recovers interrupted registrations. The shared Client remains.
[Delete manually enrolled Sources](../credential-sources.md#delete-a-source)
explicitly. Issued tokens may remain valid at GitHub until expiry.

## Workspace cleanup

Keep the Backend, Sandbox and TokenService selections and Kubernetes placement
until you verify Workspace removal. Replacing the
[Gateway or store](../backends.md#openshell-gateway) is unsupported.
You can [remove just the Proxy](../drivers/selection.md#select-a-credential-proxy)
after retiring affected revisions. The Sandbox still owns cleanup.

OCC checks the [recorded cleanup owner](../drivers/namespace-lifecycle.md#remember-the-cleanup-owner)
even after the last credential retires. If the owner is missing or differs,
OCC keeps Namespace deletion pending. Retry with the same owner and placement.

If Workspace deletion started early, retire Sources and Clients in OCC, then
retry deletion. OCC can withdraw credentials during termination. New delivery
requires an active Workspace.

After a lost reply, retry retirement. The original Gateway can confirm absence
by saved Workspace name. A same-name replacement blocks cleanup. A Source
that records only a Workspace ID still needs the original Workspace.

## Verification limits

Helm validates the Installation in production mode. Verify Gateway permissions,
delivery, rotation and withdrawal from a running Agent separately. Review the
[native transport limits](../credential-sources.md#implementation-status).
In particular, OpenShell 0.1.11 can substitute a credential on a matching
plaintext request. Restrict outbound access accordingly.

The [Gateway tests](../../testing/manual-tests.md) use PostgreSQL, OpenShell
0.1.11 and controlled credentials. They cover Client recovery, Template consent,
shared Client rotation, renewal and interrupted account setup. The device login
test uses a synthetic issuer. The GitHub App test checks scope, key rotation,
renewal and retirement with a controlled issuer.

The [installed Agent test](../../guides/repository-credentials/openshell-git-renewal.md)
checks Git reads from the same Sandbox after the original token expires,
then withdraws Git access. It can use controlled GitHub and model endpoints.
On [`d4407396b`](https://github.com/openclaw/openclaw-enterprise/commit/d4407396b2f271cb44c15038b565f95e3d990cfc),
the same Agent read from GitHub after the original token expired. After Git
withdrawal, Git stayed blocked and Codex continued to work through scheduled
OAuth renewal.

A [live Dedicated OpenClaw run](https://github.com/openclaw/openclaw-enterprise/pull/7349)
at `5c41b32aa` completed an OpenAI model turn, observed a synthetic replacement,
withdrew delivery and deleted the static Source. Live Codex PAT authentication and
Plugin execution with this custody option remain unverified.

After a manual credential push, verify delivery with a request from the running
Sandbox. The API checks Provider metadata and, for renewable Sources, readiness.
