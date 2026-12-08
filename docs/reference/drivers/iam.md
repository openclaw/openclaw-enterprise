---
kind: reference/driver
---

# IAMDriver contract

**Interface contents**

- [Properties](#properties)
  - [`id`](#property-id)
  - [`capability`](#property-capability)
  - [`implementation`](#property-implementation)
  - [`computeLifecycleHooks`](#property-compute-lifecycle-hooks)
  - [`namespaceLifecycleHooks`](#property-namespace-lifecycle-hooks)
  - [`namespacePolicyTransaction`](#property-namespace-policy-transaction)
- [Methods](#methods)
  - [`lookupIdentity`](#method-lookup-identity)
  - [`authorize`](#method-authorize)
  - [`coversIdentityAccess`](#method-covers-identity-access)
  - [`listNamespaceRoles`](#method-list-namespace-roles)
  - [`getNamespaceRole`](#method-get-namespace-role)
  - [`createNamespaceRole`](#method-create-namespace-role)
  - [`deleteNamespaceRole`](#method-delete-namespace-role)
  - [`listNamespaceAccessBindings`](#method-list-namespace-access-bindings)
  - [`getNamespaceAccessBinding`](#method-get-namespace-access-binding)
  - [`createNamespaceAccessBinding`](#method-create-namespace-access-binding)
  - [`createNamespaceServicePrincipalRoleBinding`](#method-create-namespace-service-principal-role-binding)
  - [`deleteNamespaceAccessBinding`](#method-delete-namespace-access-binding)
  - [`listNamespaceServicePrincipals`](#method-list-namespace-service-principals)
  - [`getNamespaceServicePrincipal`](#method-get-namespace-service-principal)
  - [`createNamespaceServicePrincipal`](#method-create-namespace-service-principal)
  - [`createOwnerBinding`](#method-create-owner-binding)
  - [`applyConfiguredPolicy`](#method-apply-configured-policy)

## Overview

OpenClaw Control Plane (OCC) uses one IAM Driver to resolve provisioned identities
and decide whether a caller can act on a specific resource. Select native IAM or
an installed package. OCC owns request admission, resource scope, mutations and
audit records. [Authentication](../authentication.md) verifies credentials.

## Interface

[`IAMDriver`](../../../packages/contracts/src/drivers/iam/index.ts) extends
[`Driver`](../../../packages/contracts/src/drivers/index.ts). The
[API](../../../apps/controller/src/index.ts),
[controller](../../../packages/occ/src/controller-authority.ts) and
[worker](../../../apps/controller/src/worker.ts) use the selected instance in
their process.

### Properties

| Property                                                                       | Requirement | Value and meaning                                                                                                                                                                   |
| ------------------------------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="property-id"></a>`id`                                                   | Required    | Installation-selected Driver ID. Decisions must identify this Driver.                                                                                                               |
| <a id="property-capability"></a>`capability`                                   | Required    | Must be `"iam"`.                                                                                                                                                                    |
| <a id="property-implementation"></a>`implementation`                           | Required    | Must match the selected bundled implementation or installed package and version.                                                                                                    |
| <a id="property-compute-lifecycle-hooks"></a>`computeLifecycleHooks`           | Optional    | [Workload hooks](compute.md#optional-selected-driver-hooks). Supply `beforeWorkloadStart`, `beforeWorkloadStop`, or both. Compute must accept them. Omit for no workload callbacks. |
| <a id="property-namespace-lifecycle-hooks"></a>`namespaceLifecycleHooks`       | Optional    | Supply `ensureNamespace` and optionally `deleteNamespace`. Deletion requires Compute to implement `checkNamespaceDeletion`. Omit for no Namespace callbacks.                        |
| <a id="property-namespace-policy-transaction"></a>`namespacePolicyTransaction` | Optional    | Set to `"platform-unit-of-work"` to write policy in OCC's transaction. Policy reads do not require this declaration.                                                                |

### Methods

All methods return promises. The [policy operations](../../../packages/occ/src/iam-policy-operations.ts)
receive a repository in `context.policy`. If a Namespace policy API operation
needs a missing method, OCC returns `503 DEPENDENCY_UNAVAILABLE`.

| Method                                                                                                          | Requirement | Caller and behavior                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="method-lookup-identity"></a>`lookupIdentity`                                                             | Required    | Resolve `issuer` and `subject`, or `servicePrincipalId`, with optional `namespaceId`. Return one provisioned Identity or `undefined`.                                         |
| <a id="method-authorize"></a>`authorize`                                                                        | Required    | Decide the exact `action` on `resource` for `principalId`. Return `allowed`, `reason`, `driverId` and `evidence`.                                                             |
| <a id="method-covers-identity-access"></a>`coversIdentityAccess`                                                | Optional    | Return `true` only if `principalId` covers every effective grant of `targetIdentityId` at the same or a broader scope. Omission prevents service key issuance and revocation. |
| <a id="method-list-namespace-roles"></a>`listNamespaceRoles`                                                    | Optional    | List Roles in the Namespace.                                                                                                                                                  |
| <a id="method-get-namespace-role"></a>`getNamespaceRole`                                                        | Optional    | Return the Namespace Role by ID or `undefined`.                                                                                                                               |
| <a id="method-create-namespace-role"></a>`createNamespaceRole`                                                  | Optional    | Store and return a Role with the supplied permissions and optional name.                                                                                                      |
| <a id="method-delete-namespace-role"></a>`deleteNamespaceRole`                                                  | Optional    | Delete the exact unreferenced Role. Return whether deletion succeeded.                                                                                                        |
| <a id="method-list-namespace-access-bindings"></a>`listNamespaceAccessBindings`                                 | Optional    | List Namespace bindings, including existing Group and broad bindings.                                                                                                         |
| <a id="method-get-namespace-access-binding"></a>`getNamespaceAccessBinding`                                     | Optional    | Return the Namespace binding by ID or `undefined`.                                                                                                                            |
| <a id="method-create-namespace-access-binding"></a>`createNamespaceAccessBinding`                               | Optional    | Bind an identity to a Namespace Role on one exact resource. Return the binding.                                                                                               |
| <a id="method-create-namespace-service-principal-role-binding"></a>`createNamespaceServicePrincipalRoleBinding` | Optional    | Bind an existing non-Agent ServicePrincipal in the input Namespace to an Installation-configured Role without a resource target. Return the binding.                          |
| <a id="method-delete-namespace-access-binding"></a>`deleteNamespaceAccessBinding`                               | Optional    | Delete the exact binding. Return whether deletion succeeded.                                                                                                                  |
| <a id="method-list-namespace-service-principals"></a>`listNamespaceServicePrincipals`                           | Optional    | List non-Agent ServicePrincipals in the Namespace.                                                                                                                            |
| <a id="method-get-namespace-service-principal"></a>`getNamespaceServicePrincipal`                               | Optional    | Return one such ServicePrincipal by ID or `undefined`.                                                                                                                        |
| <a id="method-create-namespace-service-principal"></a>`createNamespaceServicePrincipal`                         | Optional    | Create and return a non-Agent identity in one Namespace with no grants or keys.                                                                                               |
| <a id="method-create-owner-binding"></a>`createOwnerBinding`                                                    | Optional    | Create and return the creator’s Owner binding. OCC skips this grant if omitted.                                                                                               |
| <a id="method-apply-configured-policy"></a>`applyConfiguredPolicy`                                              | Optional    | Apply configured Roles, Groups and Group bindings. Return changes for audit. If OCC skips this method, new accounts receive no configured default Group memberships.          |

### Identity and authorization operations

For a session, the API passes the authenticated issuer and subject. For a service
key, it passes the ServicePrincipal ID and any admitted Namespace. The result must
match that non-Agent ServicePrincipal and scope. Lookup receives no password,
session token or key value. It creates no account or grant.

Service key issuance and revocation require Installation `administer` and grant
coverage. Human account controls also require native IAM, a current human session
and a trusted browser origin. Changes to an enrolled account require coverage of
its Principal's grants.

### Namespace policy operations

The [Namespace policy API](../authorization.md#manage-namespace-policy) requires
Installation `administer` and exact Namespace `read`. Exact-target binding
creation also requires `read` on its target and `getNamespaceRole`. A targetless
ServicePrincipal binding requires `getNamespaceServicePrincipal` and
`createNamespaceServicePrincipalRoleBinding`; the Driver must verify the
configured Role and exact-Namespace non-Agent ServicePrincipal. Each delete
needs its matching get method. OCC supplies the Namespace and generates IDs for
creates.

For writes, declare `namespacePolicyTransaction` and use the supplied
`IAMPolicyRepository` in the original transaction. PostgreSQL queues the success observation
after the policy transaction commits. Delivery can fail independently. OCC rechecks authority under lock and refuses
to invoke the write method without the declaration. The same transaction
requirement applies to configured policy, Owner bindings, and targetless
ServicePrincipal bindings. For the latter, the Driver uses the transaction's
`listConfiguredPolicy` and `createOCCBinding` methods. A selected Driver without
`createNamespaceServicePrincipalRoleBinding` returns
`503 DEPENDENCY_UNAVAILABLE` for targetless ServicePrincipal requests; it remains
available for other IAM operations.

### Configured policy and Owner binding operations

OCC skips each automatic write if it overrides authorization, the selected
Driver does not own the controller’s policy, or the Driver lacks that method.
Otherwise the transaction declaration is mandatory. If OCC uses
`applyConfiguredPolicy`, startup requires it even when YAML omits `iam`.

At API startup and after bootstrap, reconcile only Roles, Groups and Group
bindings with configured ID prefixes. OCC supplies the desired policy and
resolved Namespace IDs. Add missing rows, update changed Roles and remove
obsolete configured rows. New Group bindings can apply Installation-wide or
in a `provisioning` or `ready` Namespace. OCC retains still-configured bindings
in other Namespaces. A remaining binding blocks removal of its Role or Group.
Deleting a configured Group also removes its memberships.

When creating a Namespace with configured policy, OCC passes `namespaceId`.
The shared contract limits additions to missing bindings in that Namespace
and the missing Roles and Groups those bindings name. Native IAM checks all
supplied Roles and Groups, adds any missing ones and leaves existing ones
unchanged. It reconciles bindings only in that Namespace. Use the supplied
[`IAMPolicyRepository`](../../../packages/contracts/src/drivers/iam/index.ts).

With `iam.ownerRole`, OCC supplies the binding ID, Namespace, creator and configured
Role in the transaction that creates a [supported resource](../authorization/default-users.md#creators-own-what-they-create).
For a Namespace, OCC omits both target fields and the binding covers that
Namespace. For any other supported resource, OCC supplies both `resourceKind`
and `resourceId`. Preserve that exact scope.

## IAM

In native IAM, an applicable AccessBinding must grant the action through its Role. Matching
Restrictions override grants. Human Principals can receive Group grants.
ServicePrincipals use their own bindings. For `agent_revision` and `sandbox_policy`,
an exact Agent binding can grant the requested permission when OCC includes
the owning `parentAgentId`. Some checks omit it.

To list Agent audit events, a human Principal needs `read_audit` directly on
that Agent. To [open linked content](../../guides/topics/audit-log.md#open-a-linked-message-or-tool-content),
the Principal also needs `read_audit_content` directly on the same Agent.
The same pair permits reads of captured content. Requesting deletion of retained
evidence or checking that request requires a separate direct `delete_audit` grant.

OCC uses the decision evidence for audit. It contains optional `identityId` and
arrays of `groupIds`, `bindingIds`, `roleIds` and `restrictionIds`. The controller
and worker reject malformed decisions and mismatched Driver IDs. A denial or
unavailable authority cannot grant access. The worker rechecks current authority
for the original actor on queued work such as Namespace creation.

## Lifecycle

Startup creates the selected Driver. The IAM interface has no separate startup
or disposal method. In this example the verified session matches one Principal
and the Namespace exists.

```mermaid
sequenceDiagram
    participant C as Caller
    participant O as OCC
    participant I as Native IAM
    C->>O: Read Namespace by ID
    O->>I: lookupIdentity with issuer and subject
    I->>O: Return matching Principal
    O->>I: authorize read on that Namespace
    I->>O: Return decision and evidence
    alt Valid allow
        O->>O: Read the exact Namespace from State
        O->>C: Return Namespace
    else Denial or invalid decision
        O->>C: Refuse the read
    end
```

### Native IAM behavior

Native IAM loads stored policy for each lookup and decision. It can reuse the
validated index for an immutable PostgreSQL State snapshot within one unit of
work. Later units see committed changes, including revocations, without a restart.

For grant coverage only, Agent `administer` covers `read_logs` at the same or
a narrower target scope. The reverse does not apply.

Lookup returns `undefined` for invalid scope or policy and for absent or ambiguous
matches. Authorization denies invalid requests or policy, unknown identities,
cross-Namespace use of scoped identities and missing grants. Storage errors propagate.

## Configuration

When [Installation YAML](../configuration.md#installation-startup-configuration)
selects Drivers, include `drivers.iam`. Restart the API and worker with the same
configuration after changes. There are no per-resource IAM Driver settings.

| Setting                     | Type   | Requirement | Value, default, and constraints                                                                                                                                              |
| --------------------------- | ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drivers.iam.id`            | string | Required    | Nonempty Driver ID.                                                                                                                                                          |
| `drivers.iam.configuration` | object | Required    | Must match the implementation's closed schema. Native IAM accepts only `{}`.                                                                                                 |
| `drivers.iam.package`       | string | Optional    | Exact installed npm package name. Omit to select native IAM.                                                                                                                 |
| `iam`                       | object | Optional    | [Default users and configured Roles](../authorization/default-users.md). Omission gives OCC an empty desired policy at startup, which can remove previously configured rows. |

## Limits

### Installed Driver boundary

The operator must review installed code. It runs with control-plane authority.
OCC supplies `platformState` to the factory. Tenants and YAML cannot supply it.
Installed Drivers must call `platformState.loadNativeIAMState()` for each lookup
and authorization decision. Startup checks the selected identity and required
methods but cannot prove that the package honors stored policy. OCC has no
fallback authorization provider.

## Troubleshooting

| Symptom                                          | Check                                                                                              | Recovery and expected result                                                                                                                                                                            |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Valid credentials resolve no identity            | Check issuer and subject or ServicePrincipal ID, scope and duplicate matches.                      | Correct provisioning or scope. Lookup must resolve one matching identity.                                                                                                                               |
| A known identity is denied                       | Check the action, target, bindings, Roles and Restrictions. Check a ServicePrincipal's own grants. | Correct only the intended access. Verify the exact operation.                                                                                                                                           |
| Queued work is denied                            | Check whether the original actor or grant was revoked.                                             | Confirm the intended policy. Start a new operation only with current authority and verify its result.                                                                                                   |
| IAM or policy reads fail                         | Check storage, required methods and decision evidence.                                             | Restore the dependency or correct the Driver. Retry the read and verify its result.                                                                                                                     |
| Startup or a create fails with configured policy | Check the transaction declaration and bindings that still use removed Roles or Groups.             | Use a transactional implementation. [Reconcile references](../authorization/default-users.md#how-occ-applies-the-configuration) with the intended policy, restart both processes and verify the result. |

For a Namespace policy write, `503 DEPENDENCY_UNAVAILABLE` alone cannot establish
whether it committed. If `error.message` starts with `The operation outcome is unknown.`,
save `meta.requestId`. Do not repeat the write automatically.

With Installation `administer` and Namespace `read`, [inspect current policy](../authorization.md#manage-namespace-policy).
Compare Role IDs and permissions, binding subjects, Roles and targets, or
ServicePrincipal IDs. A repeated create can allocate another ID. The API cannot
delete a ServicePrincipal.

Current policy and the request ID cannot prove a commit or prevent duplicates.
Give the approximate time, caller, Namespace and available request and resource
IDs to an operator with [approved database access](../../guides/topics/audit-log.md#access-and-limitations).
Ask them to find a successful mutation audit event. Leave the write unresolved
if the evidence is inconclusive.

## Implementations

- [Native IAM](../../../packages/iam/src/index.ts) is bundled and is the Compose development default without YAML.
- [Operator-installed IAM packages](selection.md) must be direct controller production dependencies pinned to their exact installed versions.

## Related

- [Authorization policy](../authorization.md) and [authentication](../authentication.md)
- [Driver selection and package trust](selection.md)
- [OCC resource operations](../../../packages/occ/src/controller-authority.ts) and [worker authorization](../../../apps/controller/src/worker.ts)
