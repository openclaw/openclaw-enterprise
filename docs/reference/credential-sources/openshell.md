# OpenShell credential custody preview

Use this preview only in a disposable development Installation. OpenShell keeps
each Source in a Workspace Provider and attaches that Provider to the Sandbox.
OCC stores the Source metadata and the identities of the Gateway objects it owns.

| Credential                            | What the preview supports                                                      |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| [Static Source](#static-sources)      | A generic key, an OpenAI API key or a Codex PAT                                |
| [Template OAuth](#oauth-accounts)     | A manual Template and a confidential Namespace Client with a controlled issuer |
| [Codex device login](#oauth-accounts) | Enrollment with the built-in preset. Live renewal remains unverified.          |
| [GitHub App](#github-app-custody)     | A Namespace Client and finite repository grants with API-scheduled renewal     |

Use OCC TokenService for consent with public OAuth Clients or MCP-discovered
Templates. See [current support](../credential-sources.md#implementation-status)
for Agent and Plugin limits.

## Configure the Installation

1. Select the bundled Kubernetes Compute, OpenShell Sandbox and OpenShell
   Credential Proxy. Set `drivers.token_service` to
   `{ id: openshell, configuration: {} }`. Add `token_service: openshell`
   to `drivers` on the selected [OpenShell Backend](../backends.md#openshell-gateway).
2. Use one fixed HTTPS Gateway endpoint with authenticated management access.
   The management identity needs permission to read Gateway information and the
   active built-in `default` Workspace. OCC checks that Workspace's UUID and
   requires exactly one advertised credential driver, `openshell-driver-db-credstore`
   of type `openshell/openshell-driver-db-credstore`.
3. Never reuse a managed Workspace name. Some Gateway operations select by
   name and a pending write can outlive the original object. See
   [OpenShell #5931](https://github.com/ai-openshell/openshell/issues/5931).

Give OCC exclusive control of the Workspace. Leave its member list empty. Do
not add OCC itself as a member. Before accessing a Client Secret or setting up
renewal, TokenService checks
[`ListWorkspaceMembers`](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/workspace.rs#L616-L657)
and refuses the operation if it finds any explicit Workspace User or Workspace
Admin. That check cannot prevent someone from adding a member later.

Use a dedicated Platform Admin identity for management.
[Platform Admins and authenticated operators](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/auth/workspace_authz.rs#L125-L205)
can administer the Workspace without a membership record. Restrict both forms
of access separately. If the Gateway’s admin role is empty, it treats every
authenticated user as a Platform Admin for Workspace access.

Direct Provider attachment uses the management connection. Configure a separate
`operatorTls` identity for Namespace Client registration and for callers that
need to read credentials, including PAT discovery in the Console and hosted Apps.
Enable operator authentication on the Gateway. For confidential OAuth and GitHub App Clients, also
enable Workspace Secrets and Secret reveal.

```text
--enable-operator-auth true --enable-workspace-secrets true --enable-secret-reveal true
```

## Static Sources

[Register a static Source](managed-static.md#register-a-source) with a nonempty
credential of at most 8,192 UTF-8 bytes. Omit NUL, CR and LF characters.
Each approved request must use the Provider's `Authorization` header. The client
chooses the prefix. A Sandbox can bind the Source only once because the Provider
supplies one placeholder. The Sandbox maps it to the binding's environment at
launch.

If a Source still uses an earlier preview profile, withdraw it, delete it and
enroll a replacement. OCC can remove those profiles but cannot use or update them.

## Namespace Clients

Register a [confidential OAuth Client](../connection-templates.md#register-a-client)
in a ready Namespace with a generated placement. OCC stores one Workspace Secret
per Client. Several accounts can share it. The secret can contain up to 8,192
UTF-8 bytes. Supply 1–16 exact, canonical HTTPS token URLs without queries, each
at most 2,048 UTF-8 bytes. Rotation preserves the Secret identity and allowed URLs.

If registration fails, follow [Client recovery](../connection-templates.md#recover-an-interrupted-client-registration).
The Worker records the original Secret ID before deleting an orphan. A missing
Secret can still indicate a pending write. Never remove a replacement by name.

## OAuth accounts

Use a controlled issuer that guarantees **the same account and the same granted
scopes on every refresh**. OCC shows the original consent. The Gateway renews
directly, so that record cannot establish which account or scopes a later token
represents. If the issuer can change either, leave the account out of this preview.

Configure trusted TLS roots and direct outbound access from the Gateway. Remove
HTTP, HTTPS and all-proxy settings from its environment.

- For [Template consent](../connection-templates.md#connect-an-account), use a
  manual Template and a Namespace Client with `client_secret_basic` or
  `client_secret_post`. OCC offers only Clients eligible for renewal. Each account
  has its own Provider and grant. The Gateway uses the original allowed token URL and
  reads the shared Client Secret when renewing.
- Built-in Codex device login uses its own preset and needs no Template or
  registered Client. Limit testing to controlled accounts.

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
If the first database write failed, the original Workspace may retain a Provider
with a short-lived access token. Verify ownership before cleanup.

### Retire an account

Clear blocking references and [delete the Source](../credential-sources.md#delete-a-source).
If deletion stays pending, restore access to the original Gateway so cleanup can
finish. Removing the Provider stops local renewal and preserves the shared Client
Secret for other accounts. Revoke the upstream grant separately at the issuer.

## GitHub App custody

[Register the GitHub App Client](../../guides/repository-credentials/openshell-git-push.md#1-configure-source-backed-repository-access)
in the Agent’s ready Namespace with a generated placement. Configure the Gateway as
above, the repository registry and the Installation ceiling. Supply the API and
Worker with the operator identity. Supply a PEM signing key of at most 8,192 UTF-8
bytes. TokenService verifies the key with GitHub before registration or rotation.
A single Workspace Secret holds the key. It
grants no Gateway renewal access. Only the verified, short-lived installation token
goes into the directly attached Provider.

Keep the API running. Its maintenance loop starts renewal 45 seconds before the
Gateway’s five-minute minimum remaining lifetime. The selected owner checks each
attached Agent’s current authorization and loaded policy before minting and again
before updating the Provider. One stale recipient blocks the shared update. After
the write, Proxy verifies serving receipts. Later scans repeat that check. See
[renewal checks](../../guides/repository-credentials/openshell-git-renewal.md) and
[withdrawal](withdrawal.md).

Key rotation affects the next mint. Source retirement revokes the current token or
waits through expiry and clock skew before removing the Provider. Retry retirement
if revocation is unconfirmed. Superseded tokens and tokens issued during interrupted
requests may remain valid until issuer expiry.

If enrollment fails, ask a Namespace administrator to check whether the Source
exists. A lost response can follow a successful commit. If enrollment fails before
commit, TokenService tries to revoke the grant and remove the objects it can verify. A process
interruption or an unconfirmed Gateway response can leave an unreferenced Profile or
Provider. It cannot renew by itself. Remove it only after verifying Workspace and
object ownership, or retire the disposable Namespace.

## Verification limits

The [Gateway tests](../../testing/manual-tests.md) use PostgreSQL, OpenShell
0.1.11 and controlled credentials. They cover Client recovery, Template consent,
shared Client rotation, renewal and interrupted account setup. The device login
test uses a synthetic issuer. It does not establish renewal with a live Codex account.
The GitHub test uses a controlled issuer to check scope, key rotation, scheduled
renewal and retirement.

A [live Dedicated OpenClaw run](https://github.com/openclaw/openclaw-enterprise/pull/7349)
at `5c41b32aa` completed an OpenAI model turn, observed a synthetic replacement,
withdrew delivery and deleted the static Source. Live Codex PAT authentication and
Plugin execution with this custody option remain unverified. After a manual
credential push, verify delivery in the running Sandbox. The API checks Provider
metadata and, for Git, attached Sandbox serving receipts.
