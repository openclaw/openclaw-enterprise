---
kind: reference/driver
---

# SecretDriver contract

**Interface contents**

- [Methods](#methods)
  - [`create`](#method-create)
  - [`withValue`](#method-withvalue)
  - [`update`](#method-update)
  - [`compareAndSwap`](#method-compareandswap)
  - [`delete`](#method-delete)
  - [`resolve`](#method-resolve)

## Overview

OpenClaw Control Plane (OCC) uses one `SecretDriver` for two kinds of storage.

- **Credential Sources and Clients.** OCC TokenService stores each value at an
  internal address. The Source or Client owns the value. This creates no
  Namespace Secret that users can list or bind.
- **Namespace Secrets.** OCC also manages these as separate API resources.
  It assigns each Secret an ID, checks permissions and returns only metadata.
  Compute can deliver the value to an authorized workload.

OpenShell TokenService uses OpenShell Providers and Workspace Secrets for its own credentials.
Compute manages any copies it makes for an Agent revision separately.

## Interface

The [Driver](../../../packages/contracts/src/drivers/secret/index.ts)
checks the exact owner on every operation.

It uses the [common Driver properties](../../../packages/contracts/src/drivers/index.ts) with capability `secret`.

### Methods

| Method                                             | Requirement | Caller and behavior                                                                                                                          |
| -------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="method-create"></a>`create`                 | Required    | Store a new value without overwriting another one. For a Namespace Secret, also return the backend reference.                                |
| <a id="method-withvalue"></a>`withValue`           | Required    | Read an internal TokenService address and pass its value to a trusted server callback.                                                       |
| <a id="method-update"></a>`update`                 | Required    | Replace the value at its existing address.                                                                                                   |
| <a id="method-compareandswap"></a>`compareAndSwap` | Required    | Replace a TokenService value only if it still matches the expected value. This prevents a late OAuth refresh from overwriting a newer grant. |
| <a id="method-delete"></a>`delete`                 | Required    | Delete the owned value and confirm its absence. A retry succeeds if the value is already gone.                                               |
| <a id="method-resolve"></a>`resolve`               | Required    | Verify a Namespace Secret and return the reference that Compute needs for delivery. The reference contains no credential.                    |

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

When OCC retires a static Source, it erases the value before deletion. A retry can
finish if `update` reports `SecretBackendMissingError` for a confirmed absent address.
An unknown outcome keeps retirement pending. For a GitHub App Source, OCC retains a revocation marker
until the metadata transaction commits. Removing that marker afterward is best effort.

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

For a static Source, OCC TokenService keeps the registration until storage cleanup succeeds.

```mermaid
sequenceDiagram
    participant T as OCC TokenService
    participant S as Secret Driver
    T->>S: Store the Source value
    T->>S: Read for an authorized operation
    S-->>T: Supply the value to the callback
    T->>S: Erase and delete on retirement
    alt Address is absent
        S-->>T: Confirm removal
        T->>T: Remove registration
    else Deletion is pending
        S-->>T: Report incomplete deletion
        T->>T: Keep registration for retry
    end
```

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

## Configuration

Trusted Installation YAML requires the bundled Kubernetes implementation,
including when Compute is SSH; delivery to SSH hosts is unsupported. Default
Compose without Installation YAML selects no Secret Driver. See
[Driver selection](selection.md) and the [Kubernetes implementation](kubernetes-secret.md).

## Limits

- No public value reads, version history, rollback, credential issuance, or general
  per-access broker. Workload delivery uses environment projection.
- Updating a Secret does not restart workloads. Redeploy only intended running
  consumers through OCE to refresh projections for the Agent revision.
- Kubernetes is the only selectable implementation. Arbitrary installed Secret
  packages and SSH delivery are unsupported; selection alone does not enable them.

## Troubleshooting

| Symptom                | Check                                                            | Recovery and expected result                                                             |
| ---------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Creation fails         | Check Namespace readiness and value limits.                      | Correct the input and retry to obtain the reference.                                     |
| Deployment is denied   | Check caller and Agent permissions on the exact binding.         | Restore the required grants before retrying.                                             |
| A value is stale       | Check when the workload started.                                 | [Redeploy](kubernetes-secret.md#update-and-redeploy) to use a replacement startup value. |
| Deletion returns `409` | Look for active references.                                      | [Clear blockers](kubernetes-secret.md#find-a-secrets-consumers) and retry.               |
| Deletion returns `503` | Check the selected Driver, object identity and pending deletion. | Retry through the original Driver when available. Never substitute a different object.   |

## Implementations

- [Kubernetes Secret Driver](kubernetes-secret.md): backend configuration,
  Kubernetes permissions, operator procedures, and diagnostics.

## Related

- [Agent Harness authentication](../agents.md#harness-authentication) and [Configuration Secret bindings](../configuration/secrets.md)
- [Secret storage and delivery flow](../../flows/secret-storage-and-delivery.md)
- [OCC Secret operations](../../../packages/occ/src/secret-operations.ts) and [worker delivery](../../../apps/controller/src/worker.ts)
