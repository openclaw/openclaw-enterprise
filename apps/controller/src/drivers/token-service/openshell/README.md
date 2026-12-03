# How OpenShell stores credentials

The [OpenShell TokenService Driver](driver.ts) uses two resources in each
Namespace's Workspace. Each confidential OAuth Client or GitHub App Client has
one [Workspace Secret](workspace-secret.ts) that several Sources can share.
Each Source has its own **Provider**. For the implementation, see
[where to change the Driver](#where-to-change-the-driver).

| OpenClaw Control Plane (OCC) resource | OpenShell storage                                                                          | What changes on rotation                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Confidential OAuth Client             | One Workspace Secret per Client                                                            | OCC replaces the value and keeps the Secret ID and allowed token URLs.                    |
| Public OAuth Client                   | No Workspace Secret                                                                        | There is no client secret to rotate.                                                      |
| Static Source, such as an API key     | One Provider and profile per Source                                                        | OCC replaces the credential in that Provider.                                             |
| OAuth account Source                  | One Provider per account, with a refresh grant and a reference to the shared Client Secret | The Gateway renews the account token.                                                     |
| Built-in Codex device login           | One Provider and refresh grant per account, with no registered Client                      | The Gateway renews the account token.                                                     |
| GitHub App Client                     | One Workspace Secret for the App signing key                                               | OCC verifies the new key with GitHub and uses it for subsequent tokens.                   |
| GitHub installation Source            | One Provider per Source for the short-lived installation token                             | OCC checks each attached Agent, obtains a new token from GitHub and updates the Provider. |

Template consent in this preview requires a manual Template and a confidential
Namespace Client. Use OCC TokenService for public Clients and MCP-discovered
Templates. OCC currently checks that an MCP-discovered token endpoint resolves
only to public addresses on each token request. The Gateway resolves the host
independently during renewal, so it cannot apply that check.

The [Provider profile](../../../backends/openshell.ts) leaves endpoints and binaries
empty. Each Agent deployment specifies which executables may use the credential
and where they may send it. The Credential Proxy attaches the Provider to the
Sandbox. The workload receives a placeholder in its environment. The Proxy
replaces it with the credential on permitted requests.
OCC keeps the OAuth client secret and GitHub App signing key out of the Sandbox.

The workload keeps the same placeholder when the credential value changes.
OCC sets `stable_placeholder: true` for static credentials and GitHub tokens.
[Gateway renewal](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/docs/how-it-works/providers/profiles.mdx#L1000-L1014)
preserves the placeholder automatically. OpenShell rejects the flag when enabled
on a credential it renews.

Detaching a Sandbox keeps the stored credentials. Deleting a Source removes
its [Provider and profile](provider.ts). Deleting the Client removes its
[Workspace Secret](workspace-secret.ts).
The [preview guide](../../../../../../docs/reference/credential-sources/openshell.md)
covers access requirements and interrupted deletion.

## Where to change the Driver

The Driver coordinates OCC transactions. All three Source types share the
Provider module. The Gateway renews OAuth tokens. OCC renews GitHub tokens
because it must recheck each Agent’s repository access on every renewal.

| File                                         | Responsibility                                                                                                                                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`driver.ts`](driver.ts)                     | Implements the [TokenService Driver contract](../../../../../../packages/contracts/src/drivers/token-service/index.ts). Locks OCC records, coordinates enrollment, saves Source identities and notifies the Credential Proxy after rotation. Start here to trace a Driver call. |
| [`provider.ts`](provider.ts)                 | Manages each Source's Provider and profile in the Gateway. Checks ownership, creates and updates credentials, configures renewal, reads status, checks readiness for delivery and removes the Provider and profile together.                                                    |
| [`workspace-secret.ts`](workspace-secret.ts) | Manages OAuth client secrets and GitHub signing keys. Checks Secret identity and OAuth token URLs, rotates and removes secrets, and recovers interrupted writes.                                                                                                                |
| [`refresh.ts`](refresh.ts)                   | Translates between OCC and OpenShell. Checks which registrations the Gateway can renew, builds refresh inputs, validates the profile declaration and translates Gateway status. These helpers make no Gateway calls.                                                            |
| [`github-app.ts`](github-app.ts)             | Enrolls GitHub installation Sources, renews tokens after checking attached Agents and retires the current token.                                                                                                                                                                |

See the [TokenService file map](../README.md) for the code both Drivers share,
including device login and Source metadata.

## How an OAuth account becomes ready

1. In `createSource`, the Driver resolves the Client registration.
   The Provider profile declares the renewal strategy and the inputs it needs.
   The Driver saves the Provider identity on a `registering` Source and commits.
2. In a second transaction, the Driver checks the saved identities again,
   including the shared Secret when the account uses one. The Provider store
   calls `ConfigureProviderRefresh` with the refresh token and any Secret
   reference. The Gateway can now renew independently. If enrollment stops
   here, OCC already knows which Provider to retire.
3. [OCC publishes consent](../../../../../../packages/occ/src/oauth-consent.ts) and
   marks the Source `ready` together. A static Source skips renewal and consent
   and starts in `ready`.

Delivery also checks that the current credential is usable. Even when a failed
refresh blocks delivery, an operator can inspect status, detach the Provider
or retire the Source. Each operation still checks ownership.

## What the Gateway reads and writes on renewal

The profile describes a credential. Its refresh strategy tells the Gateway
how to obtain the next value. For a confidential OAuth Client, the
[Gateway request](../../sandbox/openshell-gateway-client.ts) has three groups of
inputs and one output key.

| Field                         | Example                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| `inputs.parameters`           | The public `client_id` and the token endpoint authentication method.                              |
| `inputs.inlineSecrets`        | The account's `refresh_token`.                                                                    |
| `inputs.workspaceSecretNames` | The name of the shared Workspace Secret that supplies `client_secret`.                            |
| `credentialKey`               | The field in this Provider where the Gateway writes the new access token, such as `OCE_SOURCE_…`. |

For device login, Codex reads `CODEX_ACCESS_TOKEN`. At startup the
[Sandbox launcher](../../sandbox/openshell-staged-harness.ts) puts the placeholder
there and passes the expected Provider key to the
[Codex bootstrap](../../sandbox/openshell.ts). The bootstrap checks that the
placeholder names that key before starting Codex.

## Why the Driver has two IDs

The Installation selects a Driver by `driverId` (currently `openshell`). OCC
uses that ID in resource labels. Two Gateways can use the same Driver and
hold different credentials. OCC therefore persists a separate
`tokenServiceInstanceId` for the Driver and its backing store. OCC checks this ID before
using a stored credential. Public Clients have no secret and need no store identity.

## Two accounts sharing a Client

Suppose Alice and Bob connect through the same confidential OAuth Client.
They share **one Workspace Secret** and have **two Providers**. Each Provider
holds that account's access token. The Gateway renews each account with its
own refresh token and a reference to the shared Secret. Rotating the Client
secret once covers both accounts. Removing Alice's Source removes her Provider
and leaves Bob's Provider and the Client Secret in place.

## How OCC renews a GitHub installation token

Suppose two Agents use the same GitHub Source. They share one Provider. An
update to that Provider can reach both Sandboxes. The App's Workspace Secret
has no allowed token URLs. Only OCC uses it to sign GitHub requests.

1. The [API](../../../composition/token-service.ts) schedules renewal.
   The [GitHub App code](github-app.ts) checks the Source's repository grant,
   the original Workspace and the registered Client.
2. The [recipient checks](../../../composition/openshell-repository-recipients.ts)
   must pass for **both** Agents. OCC checks the original Workspace and Secret
   IDs and rejects a replacement under the same name. It reads the key and
   requests a token for the saved repository IDs. The
   [issuer](../github-app-issuer.ts) verifies the returned scope.
3. OCC checks both recipients again before replacing `GITHUB_TOKEN` in the
   same Provider. The write requires the expected Provider version. If either
   Agent has lost access, OCC blocks the shared update.
4. The Credential Proxy checks the serving receipt from each attached
   Sandbox. Later scans repeat the check, so a lost acknowledgment can
   recover without issuing another token.

See the [operator guide](../../../../../../docs/reference/credential-sources/openshell.md#github-app-custody)
for setup, rotation and retirement.
