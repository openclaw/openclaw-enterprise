# How OpenShell stores credentials

The [OpenShell TokenService Driver](openshell.ts) uses two resources in each
Namespace's Workspace. A confidential Client has one **Workspace Secret** that its accounts can share.
Each Credential Source has its own **Provider**.

| OpenClaw Control Plane (OCC) resource | OpenShell storage                   | What changes on rotation                                               |
| ------------------------------------- | ----------------------------------- | ---------------------------------------------------------------------- |
| Confidential OAuth Client             | One Workspace Secret per Client     | OCC replaces the value and keeps the Secret ID and allowed token URLs. |
| Public OAuth Client                   | No Workspace Secret                 | There is no client secret to rotate.                                   |
| Static Source, such as an API key     | One Provider and profile per Source | OCC replaces the credential in that Provider.                          |

The preview supports static Sources and Namespace OAuth Client registration.
OCC leaves these Clients out of the consent picker until the Driver can renew grants.

The Credential Proxy attaches the Source's Provider to the Sandbox. The
workload gets a placeholder in its environment. The Proxy substitutes the
credential on permitted requests. OCC never attaches the shared Client Secret
to a Sandbox.

Detaching a Sandbox keeps the stored credentials. When OCC deletes a Source,
the [Driver](openshell.ts) removes its Provider and profile. When OCC deletes
a confidential Client, the [Client code](openshell-clients.ts) removes its
[Workspace Secret](openshell-workspace-secret.ts). See the
[preview setup guide](../../../../../docs/reference/credential-sources/managed-static.md#preview-openshell-custody)
for access requirements.

## Why the Driver has two IDs

The Installation selects a Driver by `driverId` (currently `openshell`). OCC
uses that ID in resource labels. Two Gateways can use the same Driver and
hold different credentials. OCC therefore persists a separate
`tokenServiceInstanceId` for the Driver and its backing store. OCC checks this ID before
using a stored credential. Public Clients have no secret and need no store identity.

## Planned support for renewable Sources

Suppose Alice and Bob connect through the same confidential OAuth Client.
They would share **one Workspace Secret** and have **two Providers**. Each Provider
holds that account's access token. The Gateway renews each account with its
own refresh token and a reference to the shared Secret. Rotating the Client
secret once covers both accounts. Removing Alice's Source removes her Provider
and leaves Bob's Provider and the Client Secret in place.

Built-in Codex device login would use one Provider per account without a
registered Client. For a GitHub App, the Client's Workspace Secret would hold
the signing key. OCC would use that key to mint a short-lived installation
token for each Source's Provider. Refresh tokens and signing keys would stay
out of the workload environment.
