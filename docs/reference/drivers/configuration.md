---
kind: reference/driver
---

# ConfigurationDriver contract

**Interface contents**

- [Properties](#properties)
  - [`id`](#property-id)
  - [`capability`](#property-capability)
  - [`implementation`](#property-implementation)
  - [`computeLifecycleHooks`](#property-compute-lifecycle-hooks)
  - [`namespaceLifecycleHooks`](#property-namespace-lifecycle-hooks)
  - [`gatewayImportRecovery`](#property-gateway-import-recovery)
- [Methods](#methods)
  - [`create`](#method-create)
  - [`read`](#method-read)
  - [`update`](#method-update)
  - [`delete`](#method-delete)
  - [`validate`](#method-validate)
  - [`createExact`](#method-create-exact)
  - [`inspectExact`](#method-inspect-exact)
  - [`validateValues`](#method-validate-values)
  - [`validateSize`](#method-validate-size)

## Overview

`ConfigurationDriver` stores reusable native Agent configuration in an OpenClaw
Namespace. OpenClaw Control Plane (OCC) authorizes requests, assigns IDs, tracks
Configuration generations, and saves Agent revisions. Compute runs the workloads.

When Installation YAML selects Drivers, include a Configuration Driver. Choose bundled
Kubernetes storage or a reviewed installed package. Default Compose development
uses filesystem storage. See [Driver selection](selection.md).

## Interface

[`ConfigurationDriver`](../../../packages/contracts/src/drivers/configuration/index.ts)
extends [`Driver`](../../../packages/contracts/src/drivers/index.ts).
[OCC resource operations](../../../packages/occ/src/configuration-operations.ts)
use the five required methods. Agent provisioning and some Preset writes also
need optional methods.

### Properties

| Property                                                                 | Requirement | Value and meaning                                                                                                                                      |
| ------------------------------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| <a id="property-id"></a>`id`                                             | Required    | Nonempty string that identifies the selected Driver.                                                                                                   |
| <a id="property-capability"></a>`capability`                             | Required    | The literal `"configuration"`.                                                                                                                         |
| <a id="property-implementation"></a>`implementation`                     | Required    | Nonempty implementation identity. For an installed package, use the supplied `<package-name>@<installed-version>`.                                     |
| <a id="property-compute-lifecycle-hooks"></a>`computeLifecycleHooks`     | Optional    | Supply `beforeWorkloadStart`, `beforeWorkloadStop`, or both. Compute must accept lifecycle Drivers. Omit for no workload callbacks.                    |
| <a id="property-namespace-lifecycle-hooks"></a>`namespaceLifecycleHooks` | Optional    | Supply `ensureNamespace` and optionally `deleteNamespace`. Deletion hooks require Compute's `checkNamespaceDeletion`. Omit for no Namespace callbacks. |
| <a id="property-gateway-import-recovery"></a>`gatewayImportRecovery`     | Optional    | Supply all three [Gateway import recovery operations](#gateway-import-recovery), or omit this property.                                                |

### Methods

| Method                                                                | Requirement | Caller and behavior                                                                                                                                                                                                                          |
| --------------------------------------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="method-create"></a>`create(configuration)`                     | Required    | Store the Configuration OCC supplies and return the stored resource. OCC also uses this method to restore a deletion.                                                                                                                        |
| <a id="method-read"></a>`read({ namespaceId, id })`                   | Required    | Return the document for that exact Namespace and Configuration ID. Fail if unavailable.                                                                                                                                                      |
| <a id="method-update"></a>`update(configuration)`                     | Required    | Store and return the replacement at the generation OCC supplies. Preserve identity, kind, and creation time.                                                                                                                                 |
| <a id="method-delete"></a>`delete({ namespaceId, id })`               | Required    | Remove only the specified Configuration from storage.                                                                                                                                                                                        |
| <a id="method-validate"></a>`validate(configuration)`                 | Required    | Reject a Configuration that violates native credential rules or storage constraints. OCC calls this during writes, provisioning, and deployment admission.                                                                                   |
| <a id="method-create-exact"></a>`createExact(configuration)`          | Optional    | The provisioning worker creates the supplied document only if absent. Return the created resource. Reject an existing document without overwriting it. Omission disables Agent provisioning.                                                 |
| <a id="method-inspect-exact"></a>`inspectExact(configuration)`        | Optional    | Return an exact match, including generation, creation time, and values. Return `undefined` only for confirmed absence. Throw on mismatch or storage failure. Omission disables Agent provisioning and limits rollback and deletion recovery. |
| <a id="method-validate-values"></a>`validateValues(values, options?)` | Optional    | Check partial native values without an identity or side effects. Without this method OCC rejects a submitted Preset template containing `configuration.values` with `DEPENDENCY_UNAVAILABLE`.                                                |
| <a id="method-validate-size"></a>`validateSize(values)`               | Optional    | Apply the size limit from `validate` before OCC checks content. Omission skips the early check.                                                                                                                                              |

### Operations and ownership

The only supported `kind` is `agent`. The Driver stores the native OpenClaw JSON
object in `values`. OCC checks `namespaceId`, `id`, `kind`, `generation`, and
`createdAt` against its metadata on ordinary reads and writes. OCC takes
`secretBindings` from that metadata.

### Gateway import recovery

Each call receives the original `{ workId, operationId, configuration }`. Match
the job, operation, exact document and selected storage. Keep receipts private:
use 1 to 1,024 printable, non-space ASCII characters and no secret material.
OCC stores the receipt unchanged. Only the selected Driver interprets it.

- `create(operation, dispatch)` is the first send. Check `dispatch.signal` and
  its local monotonic deadline (`dispatch.until`, in `performance.now()`
  milliseconds) immediately before each mutation. Return `stored` with a receipt only for
  confirmed storage. If the original sender confirms an empty reservation and knows
  it did not send the document, return `reserved` with a cleanup-only receipt.
  Return `not-sent` only if no mutation was issued. Return `unknown` if the
  reservation reply was lost or an unconfirmed document write might still land.
- `inspect(operation)` makes no changes. Return `stored` with the receipt for
  the matching object, `changed` for a different document or owner, or
  `unknown` without proof. A missing document cannot exclude a late write.
  Inspection cannot prove that an empty reservation will stay empty. Do not
  issue a reservation receipt on inspection or resend an uncertain create.
- `compensate(operation, receipt, signal)` honors live-claim cancellation.
  Match the receipt to the original document or empty reservation. Delete only
  with an atomic check of that object's identity and version.
  Report `deleted` or `absent` only when cleanup is confirmed. Return
  `changed` for a mismatch or `unknown` for an unresolved result.

Omitting this capability does not change ordinary Configuration operations or
Agent provisioning. It prevents a Gateway import from dispatching this write.

### Optional validation

On create, update, and Agent provisioning, OCC calls `validateSize` if present,
checks content, then calls `validate`. Throw `ConfigurationSizeError` with the
limit in bytes for an oversized document. The API returns `400 INVALID_REQUEST`
and names the limit on Configuration saves. The HTTP body limit applies separately.

When admitting a [Preset](../presets.md), [OCC](../../../packages/occ/src/preset-operations.ts)
applies available variable defaults and checks template structure and content.
For native values it passes `unresolved` and `unresolvedType` to [`validateValues`](#method-validate-values)
to identify unfilled variables by path and type. Check literal text, including
escaped tokens. The resulting Configuration must pass the full write checks.

## IAM

OCC asks the selected IAM Driver to authorize the caller's `create` on the
Namespace's Configuration collection, or `read`, `update`, or `delete` on the
exact Configuration. Denial returns `403` and stops the operation. Storage
access grants no platform permissions. See [authorization](../authorization.md).

For each [Gateway binding](../configuration/secrets.md), OCC checks `operate` on
the exact ready, static TokenService Credential Source in the same Namespace.
If PATCH omits `secretBindings`, OCC keeps the map and rechecks access to each
Source. To change bindings, send the full replacement map. Send
`secretBindings: {}` to clear them.

At deployment, both the deployer and the Agent's ServicePrincipal need
`operate` on each bound Source. With transactional native IAM, OCC can
[grant the Agent missing access at deployment](../authorization/default-users.md#grant-an-agent-its-credentials-at-deployment).
Clearing the Configuration binding leaves that grant and any credential
already delivered to a running Gateway in place. The Driver can receive
references. Keep plaintext credentials out of Configuration values.

## Lifecycle

The API and worker construct the selected Driver at startup. The interface has
no initializer or disposal method. Process shutdown leaves Configurations in
storage. This example follows a create through a Driver with `inspectExact`.
The metadata becomes durable only when the transaction commits.

```mermaid
sequenceDiagram
    participant C as Caller
    participant O as OCC
    participant D as Configuration Driver
    C->>O: Create Configuration
    O->>O: Authorize, lock and recheck
    opt Driver supports validateSize
        O->>D: validateSize(values)
    end
    O->>O: Check content
    O->>D: validate(configuration)
    O->>O: Stage generation 1 and register rollback
    O->>D: create(configuration)
    alt Result matches metadata and transaction commits
        O->>C: Return Configuration
    else Transaction rolls back
        O->>D: inspectExact(configuration)
        opt Exact document exists
            O->>D: delete by Namespace and ID
        end
        O->>C: Report failure
    end
```

OCC registers rollback before each ordinary storage mutation. If the PostgreSQL
commit outcome is unknown, OCC skips rollback actions. Restoration can fail.
See the [persistence flow](../../flows/configuration-driver/persistence-and-revisions.md).

- **Update** restores the previous document only if storage still reports the
  attempted generation. Only OCC uses the backward step for rollback.
- **Delete** refuses an Agent reference or a provisioning record that cannot
  release the Configuration. If the document is already missing, OCC removes
  metadata only when `inspectExact` confirms absence. A false absence report
  can orphan the document. On rollback, OCC can recreate a deleted document.
- Without `inspectExact`, OCC can undo create or delete only if the Driver
  reported success. Before restoring an update or deletion, OCC skips a changed
  or missing metadata record. A failed metadata reread can still permit restoration.

Ordinary [Agent provisioning](../../../packages/occ/src/agent-provisioning-requests.ts)
requires both exact methods and a supported combination of Drivers. After an
uncertain create, the [worker](../../../packages/occ/src/agent-provisioning-worker.ts)
accepts an exact match. If the document is absent, the worker can resend the
same create after rechecking its claim, the caller's authority, and the pending
operation. At least 90 seconds must have passed since OCC recorded the start
on the database clock. Without that timestamp, the worker cannot resend. If
the resend fails, only an exact match confirms success.

[Deployment](../../../packages/occ/src/agent-deployment-admission.ts) reads the
Configuration and saves the effective values in `AgentRevision`. Later edits or
deletion leave that snapshot unchanged. Deploy again to use changed values.

## Configuration

Set `drivers.configuration` in [Installation startup YAML](../configuration.md#installation-startup-configuration).
Restart both API and worker with the same settings after a change.

| Setting         | Type   | Requirement | Value, default, and constraints                                                                                             |
| --------------- | ------ | ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| `id`            | string | Required    | Nonempty Driver ID. No YAML default.                                                                                        |
| `configuration` | object | Required    | Settings for the selected implementation. No shared fields or default. Bundled Kubernetes requires explicit authentication. |
| `package`       | string | Optional    | Exact installed npm package name. Omit for bundled `occ/kubernetes-configmap`.                                              |

An installed module exports a closed `configurationSchema` with
`additionalProperties: false`, synchronous `validateConfiguration(input)`, and synchronous
`createDriver({ id, implementation, configuration })`. OCC checks the schema
and semantic rules before construction. Return the Driver with the selected
identity and all five required methods. Invalid settings or a mismatched factory
stop startup. See [configuration validation](selection.md#configuration-definitions-and-discovery)
and [package exports](selection.md#package-identity-and-factory-exports).

## Limits

- Changing Driver selection does not migrate stored documents.
- `OCC_PREPROVISIONED_NAMESPACE` requires bundled Kubernetes Configuration storage.
- Kubernetes requires serialized UTF-8 `values` smaller than 1,048,576 bytes.
  Kubernetes can also reject the complete ConfigMap for size. Its updates use
  `resourceVersion` and move one generation at a time. Deletion checks ownership
  and uses the observed UID when available.

## Troubleshooting

| Symptom                                   | Check                                                                                                                                                                  | Recovery and expected result                                                                                                                                                                                                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read fails or returns an invalid resource | Compare Namespace, ID, kind, creation time, and generation with OCC metadata.                                                                                          | Restore access to the owned document and verify GET. Never adopt another object. For a generation mismatch, see below.                                                                                                                                                           |
| PATCH returns `409`                       | A detail at `/expectedGeneration` means your copy is stale. Without it, check for a [provisioning reservation](../configuration.md#failure-semantics-and-limitations). | For a stale copy, reload with GET and merge edits into the latest `values`. Send the full result with that response’s `generation` as `expectedGeneration`. Verify the returned generation. If GET fails, check for failed rollback below. Reloading cannot clear a reservation. |
| Deletion is blocked                       | Check Agent references and provisioning status.                                                                                                                        | Choose another Configuration for the Agent if appropriate. Resolve outstanding provisioning before retrying. Successful DELETE returns `204`.                                                                                                                                    |
| Storage is unavailable                    | Check startup settings, backend access, and Namespace readiness.                                                                                                       | Restore access and verify an authorized read. For Kubernetes, check [tenant permissions](../configuration/kubernetes.md).                                                                                                                                                        |

If rollback leaves storage ahead of OCC metadata, GET and fresh deployment
return `503 DEPENDENCY_UNAVAILABLE`. The usual reload cannot recover this case.

An authorized PATCH can recover a document **1 to 100 generations ahead** if
Namespace, ID, kind, and creation time match. Confirm the intended full
replacement `values` first. If supplied, `expectedGeneration` must match the
**OCC metadata generation**. OCC advances to one beyond the stored generation,
so numbers can be skipped. Verify the replacement with GET. A larger gap or an
identity mismatch prevents this recovery.

## Implementations

### Bundled implementations

- [Kubernetes Configuration storage](../configuration/kubernetes.md) is the
  Installation YAML default. The [Driver](../../../apps/controller/src/drivers/configuration/kubernetes/index.ts)
  stores one OCC-owned ConfigMap per Configuration in the verified tenant storage
  namespace and supports Gateway import recovery and all four optional methods. Startup does not probe
  tenant ConfigMap permissions.
- The [filesystem development Driver](../../../apps/controller/src/drivers/configuration/filesystem/index.ts)
  uses `OCC_DEVELOPMENT_CONFIGURATION_ROOT` in a controller-only named volume
  under default Compose. It supports `validateValues` only among the optional
  methods. It checks server-generated IDs and requests `0700` for new directories.
  Each write exclusively creates a private temporary file, sets `0600` before
  writing even with a restrictive umask, and closes it before atomic rename.
  Failure cleanup targets only that temporary file. The prior destination stays
  intact until rename succeeds. OCC still validates the document.

### Installed packages

[Select a reviewed package](selection.md#select-the-installed-driver) pinned to
its exact installed version as a direct controller production dependency.
It runs with controller authority. Check its optional methods before relying
on provisioning, Presets, or recovery.

## Related

- [Configuration resource](../configuration.md), [settings](../settings.md), and [deployment](../../guides/deploy.md)
- [Configuration execution flow](../../flows/configuration-driver.md)
- [OCC resource operations](../../../packages/occ/src/configuration-operations.ts)
