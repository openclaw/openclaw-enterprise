---
kind: reference/driver
---

# SecretDriver contract

## Overview

OpenClaw Control Plane (OCC) uses one `SecretDriver` for two kinds of storage.

- **Credential Sources and Clients.** OCC TokenService stores each value at an
  internal address. The Source or Client owns the value. This creates no
  Namespace Secret that users can list or bind.
- **Namespace Secrets.** OCC also manages these as separate API resources.
  It assigns each Secret an ID, checks permissions and returns only metadata.
  Compute can deliver the value to an authorized workload.

OpenShell TokenService keeps its own credentials in OpenShell Providers.
Compute manages any copies it makes for an Agent revision separately.

Trusted Installation YAML requires the bundled Kubernetes implementation,
including when Compute is SSH; delivery to SSH hosts is unsupported. Default
Compose without Installation YAML selects no Secret Driver. See
[Driver selection](selection.md) and the [Kubernetes implementation](kubernetes-secret.md).

## Interface

The [Driver](../../../packages/contracts/src/drivers/secret/index.ts)
checks the exact owner on every operation.

| Method           | Contract                                                                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `create`         | Store a new value without overwriting another one. For a Namespace Secret, also return the backend reference.                                |
| `withValue`      | Read an internal TokenService address and pass its value to a trusted server callback.                                                       |
| `update`         | Replace the value at its existing address.                                                                                                   |
| `compareAndSwap` | Replace a TokenService value only if it still matches the expected value. This prevents a late OAuth refresh from overwriting a newer grant. |
| `delete`         | Delete the owned value and confirm its absence. A retry succeeds if the value is already gone.                                               |
| `resolve`        | Verify a Namespace Secret and return the reference that Compute needs for delivery. The reference contains no credential.                    |

### Source and Client storage

OCC TokenService supplies a `PrivateSecretRef`. It contains the Installation ID
and an address that identifies the TokenService instance and the exact
[Source](../credential-sources.md) or [Client](../connection-templates.md).
The address includes the owner's Namespace when it has one. For Clients, it
also identifies the purpose and the OAuth issuer or GitHub App ID.

The API creates or reads the store identity marker. The Worker reads it at
startup. Keep this marker and the existing addresses when updating the Driver.
Kubernetes stores these values in the
[Installation storage namespace](kubernetes-secret.md#tokenservice-private-custody).

### Namespace Secret storage

OCC records the `SecretBackendRef` returned by `create`. It contains
`namespaceName`, `name`, `key` and `uid`. Users cannot select a backend address.
The public `SecretMetadata` contains only `id`, `namespaceId`, `name` and
a platform `ref`. OCC rejects empty values, NUL, invalid text and values
above 65,536 UTF-8 bytes.

## IAM

OCC authorizes creation on the Namespace's Secret collection.
`GET /namespaces/:namespaceId/secrets` requires Namespace `read` and returns
only Secrets on which the caller also has exact-resource `read`. An empty list
means no readable Secrets. Exact Secret reads, updates, and deletion require
`read`, `update`, and `delete`, respectively. Reads return metadata from OCC;
they do not call the Driver or return a value. Binding or assigning a Secret
also requires the caller to have `operate` on it. Deployment requires both the
deploying actor and the consuming Agent's ServicePrincipal to have `operate` on
each Secret. The worker rechecks access before delivery. Namespace membership,
possession of a reference, and backend permissions grant no OCC authority.
Secret references must belong to the target Namespace. Keep values out of
responses, Configuration, audit, and logs. A running version can still use an
older projected value.
For Slack directory lookup, the request names `sourceId` for a ready static
Credential Source in the same Namespace. OCC checks the target create or update
permission and exact Source `operate`, then rechecks permissions and Source
readiness before giving the token to the Channel Driver. The result never
contains the token. See [Agent channel directory lookup](../../flows/agent-channel-directory.md).
Backend permissions and encryption remain the operator's responsibility. See
[Secret binding permissions](../configuration/secrets.md) and [authorization](../authorization.md).

## Lifecycle

To create or update a Namespace Secret, OCC requires a ready Namespace.
On creation, OCC records the backend reference. If the transaction fails,
OCC requests cleanup. If the commit outcome is unknown, OCC keeps the value.
An update overwrites the stored value. Redeploy to deliver it.

Deletion is refused with `409` while a Configuration, credential source, Agent
draft, selected version, pending deployment, or queued or running Agent
provisioning request still references the Secret. The message names each
referencing resource the caller may read, by kind and ID, as many as fit the
256-character message, and only counts the others. The exact Secret read lists
the same references as `consumers`; see
[Find a Secret's consumers](kubernetes-secret.md#find-a-secrets-consumers).
A failed provisioning request does not block
deletion; reading or retrying it then names the deleted Secret. Otherwise OCC calls the
Driver before removing its own record.

After the Installation selects another Secret Driver, Secrets stored through the
previous one keep their metadata, and exact reads still work. Updating or
deleting one fails with `503` and a message naming the fix, only after the grant,
lookup, and reference checks: create a new Secret through the selected driver and
bind it instead, or delete the old Secret once the Installation selects its
Driver again. OCC never calls a Driver that does not own the Secret.

Hosted Codex Plugin discovery uses a ready TokenService account Source.
Curated catalogs can support discovery without a credential. See
[Plugin discovery](plugin.md#selection-and-catalogs).

During admission, the API calls `resolve` to check a Namespace Secret against
OCC's record. The revision records the Driver ID and binding. The Worker
checks permissions again and passes a delivery reference to Compute.
Kubernetes Compute delivers Gateway bindings to the selected Gateways and
model keys to the Harness that executes the model.

## Limits

- No public value reads, version history, rollback, credential issuance, or general
  per-access broker. Workload delivery uses environment projection.
- Updating a Secret does not restart workloads. Redeploy only intended running
  consumers through OCE to refresh projections for the Agent revision.
- Kubernetes is the only selectable implementation. Arbitrary installed Secret
  packages and SSH delivery are unsupported; selection alone does not enable them.

## Troubleshooting

| Symptom                                 | What to check                                                                                                                                                           |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Creation or update fails before storage | Confirm the Namespace is ready and the input meets the size and text rules.                                                                                             |
| Binding or deployment is denied         | Check the caller's exact Secret grant and, for deployment, the Agent ServicePrincipal's `operate` grant. Backend RBAC cannot replace either.                            |
| A Secret cannot be resolved             | Check the selected Driver, backend availability, and whether the original owned object still matches OCC's identity. Do not point OCC to a replacement object manually. |
| Updated credentials are not visible     | Revoke exposed credentials immediately. Follow the [delivery steps](kubernetes-secret.md#update-and-redeploy) and verify use of the replacement.                        |
| Deletion is rejected                    | For a `409` reference conflict, [clear blockers](kubernetes-secret.md#find-a-secrets-consumers). For a Driver mismatch (`503`), retry when its Driver is selected.      |

## Implementations

- [Kubernetes Secret Driver](kubernetes-secret.md): backend configuration,
  Kubernetes permissions, operator procedures, and diagnostics.

## Related

- [Agent Harness authentication](../agents.md#harness-authentication) and [Configuration Secret bindings](../configuration/secrets.md)
- [Secret storage and delivery flow](../../flows/secret-storage-and-delivery.md)
- [OCC Secret operations](../../../packages/occ/src/secret-operations.ts) and [worker delivery](../../../apps/controller/src/worker.ts)
