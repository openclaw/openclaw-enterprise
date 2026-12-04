# OpenShell credential custody

Select OpenShell TokenService when you want the Gateway to hold credentials
and deliver them to Sandboxes. OpenShell keeps each Source in a Workspace
Provider. OCC stores the Source metadata and the identities of the objects it owns.

You can select this Driver in development or production, including with the
standard Helm chart. **OCC must control each managed Workspace exclusively.**
The paired Sandbox still needs [production isolation work](../drivers/openshell-sandbox.md#remaining-qualification-work).
Keep Agent traffic separate from Gateway management RPCs and review the
[verification limits](#verification-limits) before rollout.

| Credential                            | Supported configuration                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| [Static Source](#static-sources)      | A generic key, an OpenAI API key or a Codex PAT                                |
| [Template OAuth](#oauth-accounts)     | A manual Template and a confidential Namespace Client with a controlled issuer |
| [Codex device login](#oauth-accounts) | Enrollment and renewal with the built-in preset                                |
| [GitHub App](#github-app-custody)     | A Namespace Client and short-lived repository tokens that OpenShell renews     |

To connect accounts with public OAuth Clients or MCP-discovered Templates,
use OCC TokenService. OCC checks that an MCP-discovered token endpoint
resolves only to public addresses on each token request. The Gateway resolves the
host independently during renewal and cannot apply that check.

For [Gateway startup bindings](../drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access),
use a ready static Source and [configure operator access](#supply-the-gateway-credentials).
See [current support](../credential-sources.md#implementation-status) for Agent
and Plugin limits.

## Configure the Installation

Start with Kubernetes Compute and the bundled OpenShell Sandbox. OCC registers
the paired Credential Proxy automatically. Startup rejects the retired
`drivers.credential_proxy` setting. Give the API and Worker the same Installation
configuration.

If you already have credentials, plan the switch first. Changing the selection
does not move them. Existing registrations can prevent activation of another
TokenService or store. Keep access to the original store for retirement.

1. Set Installation `drivers.token_service` to `{ id: openshell, configuration: {} }`.
2. In the [OpenShell Backend](../backends.md#openshell-gateway), keep
   `drivers.sandbox` set to the selected Sandbox ID and add `drivers.token_service: openshell`.
   Use a fixed HTTPS `endpoint` with management mTLS or a bearer token file.
3. Give the management identity permission to read Gateway information and the
   active built-in `default` Workspace. OCC uses that Workspace's UUID to identify
   the store. The Gateway must advertise exactly one credential driver,
   `openshell-driver-db-credstore` of type `openshell/openshell-driver-db-credstore`.

### Protect each Namespace's Workspace

Keep other writers out and never reuse managed names. OCC checks object IDs,
but some Gateway writes still address objects by name. A concurrent or delayed
write can modify or delete a replacement after the check.
[OpenShell #5931](https://github.com/ai-openshell/openshell/issues/5931) tracks
this risk for Providers. Do not deliver credentials through a Workspace that
other writers can change, even when OCC stores the originals.

Leave each Workspace's member list empty. Do not add OCC as a member.
Before accessing a Client Secret or setting up renewal, TokenService checks
[`ListWorkspaceMembers`](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/workspace.rs#L616-L657)
and refuses the operation if it finds any explicit Workspace User or Workspace
Admin. That check cannot prevent someone from adding a member later.

Use a dedicated Platform Admin identity for management.
[Platform Admins and authenticated operators](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/auth/workspace_authz.rs#L125-L205)
can administer the Workspace without a membership record. Restrict both forms
of access separately. If the Gateway’s admin role is empty, it treats every
authenticated user as a Platform Admin for Workspace access.

### Supply the Gateway credentials

Use one operator certificate for the OCC API and Worker. Keep it separate
from the management identity. Operator access lets OCC register Namespace
Clients and read Provider credentials, including tokens for Gateway startup,
PAT discovery and hosted Apps. For Sandbox attachment alone, keep management
access and omit both `operatorSecretName` and `operatorTls`.

**Review access before upgrading.** Earlier charts mounted
`backend.openshell.operatorSecretName` only in the API. Keeping it gives the
Worker and its upgrade preflight Job administrative access across Workspaces,
even with reveal disabled. OpenShell sees one identity. If you cannot grant this access,
[remove both settings](../../guides/deploy/production-installation-changes.md)
before upgrading. This disables operator reads.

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
```

Both processes mount the management Secret (`ca.crt`, `tls.crt`, `tls.key`)
at `/etc/openclaw/openshell` as in the [Backend example](../backends.md#openshell-gateway).
Helm mounts the operator Secret (`tls.crt`, `tls.key`) read-only in both processes.
Set these paths in the Backend. Restart both processes after key rotation.

```yaml
operatorTls:
  certificatePath: /etc/openclaw/openshell-operator/tls.crt
  privateKeyPath: /etc/openclaw/openshell-operator/tls.key
```

For Namespace Clients, set `--enable-workspace-secrets true` on the Gateway.
The OCE chart leaves Gateway settings unchanged.

**Configured GitHub Apps can leave Secret reveal disabled.** OCC verifies
the key you supply at registration or rotation. OpenShell uses the stored key
inside the Gateway to issue and renew installation tokens.

**Confidential Template OAuth** requires `--enable-secret-reveal true` for
the authorization code exchange. OCC reads the Client secret over operator mTLS
to complete that exchange. With reveal disabled, the exchange fails. OpenShell
can still renew existing Providers without revealing their Secrets to OCC.

Secret reveal applies across the Gateway. Enabling it lets authorized operators
read the values of all Workspace Secrets they can access, including long-lived
GitHub App keys. Restrict access to operator credentials accordingly.

## Static Sources

[Register a static Source](managed-static.md#register-a-source) with a nonempty
credential of at most 8,192 UTF-8 bytes. Omit NUL, CR and LF characters.

For Sandbox delivery, each approved request must use the Provider's
`Authorization` header. The client chooses the prefix. A Sandbox can bind the
Source only once because the Provider supplies one placeholder. The Sandbox
maps it to the binding's environment at launch.

For [dedicated Gateway delivery](../drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access),
bind a ready static Source in the same Namespace. The API uses operator mTLS for
Slack validation and directory lookup. The Worker uses it to read the credential
for Compute. Both read the Provider without Secret reveal. Redeploy after rotation.

For an [upstream channel proxy](../agents/network-proxy.md), the Worker uses
the same operator connection. Compute supplies the Basic header to Envoy.
Deploy a new revision after you replace it.

If a Source still uses an earlier preview profile, withdraw it, delete it and
enroll a replacement. OCC can remove those profiles but cannot use or update them.

## Direct bindings

A [direct Template binding](../credential-sources.md#bind-a-source-to-an-agent)
to a static or OAuth Source attaches the Source's own Provider. The Gateway
delivers each rotation and renewal itself. OCC does not recheck the Agent's
permissions then, so removing its `operate` grant does not end access.
[Withdraw the binding](withdrawal.md) to stop it.

## Namespace Clients

For signing keys, see [GitHub App custody](#github-app-custody).

Register a [confidential OAuth Client](../connection-templates.md#register-a-client)
in a ready Namespace with a generated placement. OCC stores one Workspace Secret
per Client. Several accounts can share it. The secret can contain up to 8,192
UTF-8 bytes. Supply 1–16 exact, canonical HTTPS token URLs without queries, each
at most 2,048 UTF-8 bytes. Rotation preserves the Secret identity and allowed URLs.

Use OAuth client secrets and refresh tokens without leading or trailing whitespace.
OpenShell 0.1.11 trims these values when it sends a renewal request.

If registration fails, follow [Client recovery](../connection-templates.md#recover-an-interrupted-client-registration).
The Worker records the original Secret ID before deleting an orphan. A missing
Secret can still indicate a pending write. Never remove a replacement by name.

## OAuth accounts

Use a controlled issuer that guarantees **the same account and the same granted
scopes on every refresh**. OCC shows the original consent. The Gateway renews
directly, so that record cannot establish which account or scopes a later token
represents. If the issuer can change either, do not use this Driver for the account.

Configure trusted TLS roots and direct outbound access from the Gateway. Remove
HTTP, HTTPS and all-proxy settings from its environment.

- For [Template consent](../connection-templates.md#connect-an-account), use a
  manual Template and a Namespace Client with `client_secret_basic` or
  `client_secret_post`. OCC offers only Clients eligible for renewal. Each account
  has its own Provider and grant. The Gateway uses the original allowed token URL and
  reads the shared Client Secret when renewing.
- Built-in Codex device login uses its own preset and needs no Template or
  registered Client. Limit testing to controlled accounts. Use a token
  endpoint that responds directly without redirects.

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
finish. Removing the Provider stops local renewal and preserves the shared Client
Secret for other accounts. Revoke the upstream grant separately at the issuer.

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

If Workspace deletion started early, retire the Sources and Clients in OCC.
Then retry Workspace deletion. OCC can withdraw and remove credentials while
the Workspace terminates. New delivery requires an active Workspace.

If a deletion response was lost, retry retirement. OCC can confirm removal
when the original Gateway reports the saved Workspace name as absent. A
replacement with the same name blocks cleanup. Earlier static Sources that
recorded only the Workspace ID still require the original Workspace.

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
