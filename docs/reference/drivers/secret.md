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

## Overview

OCC TokenService uses the Secret Driver to store values for Credential Sources
and Credential Clients. Operators manage the [Source](../credential-sources.md)
or [Client](../connection-templates.md) in OCC. The stored value has no separate
Console entry, HTTP resource or IAM grant.

For example, an operator can bind a Slack bot Source to a Gateway. TokenService
reads the token at its internal address. Compute creates a separate copy for
that revision. Removing the revision removes the copy. The Source remains
available for the next deployment.

OpenShell TokenService manages its own Providers and Workspace Secrets.
It does not use this Driver for those values.

## Interface

The [Driver](../../../packages/contracts/src/drivers/secret/index.ts)
checks the exact owner on every operation.

It uses the [common Driver properties](../../../packages/contracts/src/drivers/index.ts) with capability `secret`.

### Methods

| Method                                             | Requirement | Caller and behavior                                                                                                                          |
| -------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="method-create"></a>`create`                 | Required    | Store a new value without overwriting another one.                                                                                           |
| <a id="method-withvalue"></a>`withValue`           | Required    | Read an internal TokenService address and pass its value to a trusted server callback.                                                       |
| <a id="method-update"></a>`update`                 | Required    | Replace the value at its existing address.                                                                                                   |
| <a id="method-compareandswap"></a>`compareAndSwap` | Required    | Replace a TokenService value only if it still matches the expected value. This prevents a late OAuth refresh from overwriting a newer grant. |
| <a id="method-delete"></a>`delete`                 | Required    | Delete the owned value and confirm its absence. A retry succeeds if the value is already gone.                                               |

### Source and Client storage

OCC TokenService supplies a `PrivateSecretRef`. It contains the Installation ID
and an address that identifies the TokenService instance and the exact
[Source](../credential-sources.md) or [Client](../connection-templates.md).
The address includes the owner's Namespace when it has one. For Clients, it
also identifies the purpose and the OAuth issuer or GitHub App ID.

The API creates or reads the store identity marker. The Worker reads it at
startup. Keep this marker and the existing addresses when updating the Driver.
The Kubernetes Driver stores these values in the
[Installation storage namespace](kubernetes-secret.md#tokenservice-private-custody).
The [Vault Driver](vault-private-store.md) uses a dedicated KV v2 prefix.

When OCC retires a static Source, it calls `delete` once per attempt. The Driver
erases the value and confirms absence. An already absent value counts as deleted.
An unknown outcome keeps retirement pending. For a GitHub App Source, OCC retains a revocation marker
until the metadata transaction commits. Removing that marker afterward is best effort.

## IAM

OCC checks the caller's permission on the owning resource. Deployment also
checks the Agent's access to each bound Source. The Driver checks storage
identity. It cannot decide which credential a workload may receive.

## Lifecycle

For a static Gateway binding with OCC TokenService, delivery follows this sequence.

```mermaid
sequenceDiagram
    participant W as Worker
    participant T as OCC TokenService
    participant S as Secret Driver
    participant C as Compute
    W->>T: Resolve the authorized Source
    T->>S: Read the Source value (withValue)
    S->>T: Supply the value to the callback
    T->>W: Return the usable key and version
    W->>C: Stage the Gateway copy for this revision
    W->>C: Retire the revision after use
    C->>C: Remove the copy after the Gateway stops
```

Only trusted server code uses `withValue`. TokenService chooses the usable
credential for the request. For example, it can use a refresh token to obtain an
access token. The refresh token stays in storage. The Worker asks TokenService
for the authorized credential and uses the selected
[delivery path](../../flows/secret-storage-and-delivery.md).

## Configuration

Trusted Installation YAML requires a Secret Driver
unless you select [OpenShell TokenService](../credential-sources/openshell.md).
Use [Kubernetes](kubernetes-secret.md) or [Vault KV v2](vault-private-store.md) for OCC TokenService.
With SSH Compute, the selection remains required. Delivery to SSH hosts is
unsupported. Default Compose without Installation YAML selects no Secret Driver.

## Limits

The Driver has no inventory, value history or workload restart operation.
[Replacing a Source](../credential-sources.md#update-a-source) affects a startup
copy on the next managed deployment. Proxy refresh depends on the selected
delivery mechanism.

## Troubleshooting

| Symptom                                         | Check                                 | Recovery and expected result                                                       |
| ----------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------- |
| The Driver refuses an address.                  | Verify the owner and selected store.  | Restore access to the original store and retry the operation.                      |
| A pending deletion blocks reads or replacement. | Check the Kubernetes deletion status. | Wait for deletion to finish. Retry cleanup at the same address to confirm absence. |

## Implementations

- [Kubernetes Secret Driver](kubernetes-secret.md)
- [Vault KV v2 Secret Driver](vault-private-store.md)

## Related

- [Source lifecycle](../../flows/credential-source-lifecycle.md)
- [Configuration bindings](../configuration/secrets.md)
- [Worker delivery](../../../apps/controller/src/worker.ts)
