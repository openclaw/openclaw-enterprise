# How OpenShell stores credentials

The [OpenShell TokenService Driver](openshell.ts) uses two resources in each
Namespace's Workspace. A confidential OAuth Client or GitHub App Client has
one **Workspace Secret** that its Sources can share. Each Credential Source
has its own **Provider**.

| OpenClaw Control Plane (OCC) resource             | OpenShell storage                                                                          | What changes on rotation                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| Confidential OAuth Client                         | One Workspace Secret per Client                                                            | OCC replaces the value and keeps the Secret ID and allowed token URLs.      |
| Public OAuth Client                               | No Workspace Secret                                                                        | There is no client secret to rotate.                                        |
| Static Source, such as an API key                 | One Provider and profile per Source                                                        | OCC replaces the credential in that Provider.                               |
| [OAuth account Source](openshell-oauth.ts)        | One Provider per account, with a refresh grant and a reference to the shared Client Secret | The Gateway renews the account token.                                       |
| Built-in Codex device login                       | One Provider and refresh grant per account, with no registered Client                      | The Gateway renews the account token.                                       |
| GitHub App Client                                 | One Workspace Secret for the signing key                                                   | OCC verifies a replacement key with GitHub. The next mint uses the new key. |
| [GitHub installation Source](openshell-github.ts) | One Provider per Source for a short-lived installation token                               | OCC uses the signing key to mint a new token and updates the Provider.      |

Template consent in this preview requires a manual Template and a confidential
Namespace Client. Use OCC TokenService for public Clients and MCP-discovered Templates.

The Credential Proxy attaches the Source's Provider to the Sandbox. The
workload gets a placeholder in its environment. The Proxy substitutes the
credential on permitted requests. OCC keeps the shared OAuth secret and
GitHub signing key out of the Sandbox.

Detaching a Sandbox keeps the stored credentials. When OCC deletes a Source,
the Driver removes its [Provider and profile](openshell-provider.ts). When OCC deletes
a Client with a secret, the [Client code](openshell-clients.ts) removes its
[Workspace Secret](openshell-workspace-secret.ts). See the
[preview setup guide](../../../../../docs/reference/credential-sources/openshell.md)
for access requirements.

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
