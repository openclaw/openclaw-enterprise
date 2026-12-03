# How OpenShell stores credentials

The [OpenShell TokenService Driver](openshell.ts) uses two resources in each
Namespace's Workspace. A confidential Client has one
[Workspace Secret](openshell-workspace-secret.ts) that its accounts can share.
Each Credential Source has its own **Provider**.

| OpenClaw Control Plane (OCC) resource      | OpenShell storage                                                                          | What changes on rotation                                               |
| ------------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Confidential OAuth Client                  | One Workspace Secret per Client                                                            | OCC replaces the value and keeps the Secret ID and allowed token URLs. |
| Public OAuth Client                        | No Workspace Secret                                                                        | There is no client secret to rotate.                                   |
| Static Source, such as an API key          | One Provider and profile per Source                                                        | OCC replaces the credential in that Provider.                          |
| [OAuth account Source](openshell-oauth.ts) | One Provider per account, with a refresh grant and a reference to the shared Client Secret | The Gateway renews the account token.                                  |
| Built-in Codex device login                | One Provider and refresh grant per account, with no registered Client                      | The Gateway renews the account token.                                  |

Template consent in this preview requires a manual Template and a confidential
Namespace Client. Use OCC TokenService for public Clients and MCP-discovered Templates.

The [Provider profile](../../backends/openshell.ts) leaves endpoints and binaries
empty. Each Agent deployment specifies which executables may use the credential
and where they may send it. The Credential Proxy attaches the Provider to the
Sandbox. The workload receives a placeholder in its environment. The Proxy
replaces it with the credential on permitted requests.
OCC never attaches the shared Client Secret to a Sandbox.

The workload keeps the same placeholder when the credential value changes.
OCC sets `stable_placeholder: true` for static credentials.
[Gateway renewal](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/docs/how-it-works/providers/profiles.mdx#L1000-L1014)
preserves the placeholder automatically. OpenShell rejects the flag when enabled
on a credential it renews.

Detaching a Sandbox keeps the stored credentials. Deleting a Source removes
its [Provider and profile](openshell-provider.ts). Deleting a confidential
Client removes its [Workspace Secret](openshell-workspace-secret.ts).
The [preview guide](../../../../../docs/reference/credential-sources/openshell.md)
covers access requirements and interrupted deletion.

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

## Planned GitHub App support

A Client's Workspace Secret would hold the signing key. OCC would use that key
to mint a short-lived installation token for each Source's Provider.
