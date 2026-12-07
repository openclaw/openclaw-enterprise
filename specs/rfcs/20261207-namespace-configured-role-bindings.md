---
status: Proposed
implementation_status: Not implemented
author: eranco74
---

# Proposal: Bind configured Namespace Roles to ServicePrincipals

- **ID:** RFC-20261207-namespace-configured-role-bindings
- **Created:** 2026-12-07
- **Last updated:** 2026-12-08
- **RFC PR:** [#8447](https://github.com/openclaw/openclaw-enterprise/pull/8447)
- **Implementation plan:** [Implementation plan](../plans/20261207-namespace-configured-role-bindings.md)
- **Related:** [Issue #8442](https://github.com/openclaw/openclaw-enterprise/issues/8442), [PR #4207](https://github.com/openclaw/openclaw-enterprise/pull/4207), [issue #8315](https://github.com/openclaw/openclaw-enterprise/issues/8315), [PR #7245](https://github.com/openclaw/openclaw-enterprise/pull/7245), [PR #1602](https://github.com/openclaw/openclaw-enterprise/pull/1602)

<a id="problem-and-decision"></a>

## Summary

Extend the Namespace AccessBinding API so an Installation administrator can bind one existing, Installation-configured Role to an existing non-Agent ServicePrincipal in one Namespace. The resulting ordinary AccessBinding has no resource target, so its Role applies to matching resource kinds in that Namespace, including resources created later. The same API can list, read, and revoke the binding. The selected IAM Driver writes the binding, and OCC appends its audit event in the existing platform transaction.

This is the ServicePrincipal delivery slice of the broader targetless Namespace binding direction proposed in [PR #4207](https://github.com/openclaw/openclaw-enterprise/pull/4207). It does not define or implement the full subject and Role contract from that proposal.

## Motivation

The current API accepts only AccessBindings with an exact resource target. OCE checks a `create` permission against the Namespace before a new resource has an ID, so an exact binding cannot authorize creation. Namespace Role creation also rejects `create` permissions. Installation-configured Roles can contain supported resource actions, but the current API does not let an administrator bind one directly to a ServicePrincipal.

The user-facing gap is recorded in [issue #8442](https://github.com/openclaw/openclaw-enterprise/issues/8442). [Issue #8315](https://github.com/openclaw/openclaw-enterprise/issues/8315) covers a related configured Role grant for existing human Principals. [PR #7245](https://github.com/openclaw/openclaw-enterprise/pull/7245) proposes Installation configuration for human Principal bindings; this RFC keeps ServicePrincipal grants in the existing, auditable Namespace policy API instead of adding a second configuration-managed binding list.

## Goals

- Let a caller with Installation `administer` and Namespace `read` bind an existing configured Role to an existing non-Agent ServicePrincipal in the path Namespace.
- Scope the grant to exactly that Namespace. Apply the Role's supported permissions to matching resource kinds there, including future resources.
- Support selected `create` actions through the Namespace collection checks already used by resource creation.
- Use the existing AccessBinding list, get, delete, and audit lifecycle.
- Preserve exact-resource binding behavior and the refusal of `create` in Namespace-created Roles and exact-resource bindings.
- Fail with `503 DEPENDENCY_UNAVAILABLE` if the selected IAM Driver does not implement this capability or cannot join the platform policy-and-audit transaction.

## Non-goals

- Creating, deleting, or issuing keys for ServicePrincipals.
- Binding a Role to a human Principal, an Agent ServicePrincipal, or a ServicePrincipal outside the path Namespace.
- Creating or editing Installation-configured Roles, or creating Namespace Roles with `create` permissions.
- Adding namespace-wide permissions to exact-resource AccessBindings, wildcard resource identifiers, or a new policy store.
- Changing the IAM `create` authorization target or removing the restriction in PR #1602.

<a id="design"></a>

## Proposal

Extend `POST /namespaces/:namespaceId/iam/access-bindings` with a second request shape. The existing shape continues to require `resourceKind` and `resourceId`. The new shape contains `subjectKind: identity`, `subjectId`, and a configured `roleId`, and omits both resource target fields. A request with only one target field is invalid.

For the new shape, OCC verifies that the Role is declared in the Installation `iam.roles` configuration and that the subject is an existing non-Agent ServicePrincipal in the path Namespace. The Role ID uses the configured ID form `role_config_<configured-role-id>`. OCC generates a normal `binding_<uuid>` ID, then calls the new IAM Driver capability inside the policy-and-audit transaction. This binding ID is not owned by configured-policy reconciliation, so the administrator can revoke it through the existing AccessBinding API.

The Driver writes a normal AccessBinding with `namespaceId`, `subjectKind: identity`, the ServicePrincipal ID, and the configured Role ID. `resourceKind` and `resourceId` are absent. Native IAM evaluates the binding against every request in that Namespace and checks the selected Role's permission for the requested action and resource kind. Existing Restrictions and other IAM checks still apply. This scope lets the ServicePrincipal create matching resources before they have IDs.

Creating the binding requires Installation `administer` and exact Namespace `read`, as other Namespace IAM mutations do. Exact-target bindings continue to require `read` on their target. Successful creation and deletion retain the current attributable audit behavior. Listing and reading expose the Namespace-scoped binding; deletion revokes it by binding ID.

The IAM Driver contract gains an optional `createNamespaceServicePrincipalRoleBinding` operation with a targetless, configured-Role input. The Driver must verify the configured Role and the non-Agent ServicePrincipal in the exact Namespace, and persist the binding in the caller's transaction. A Driver that does not implement the method cannot silently fall back to exact-resource binding or native IAM.

When an Installation removes a configured Role that still has this binding, configured-policy reconciliation continues to fail rather than remove the grant silently. An administrator must revoke the AccessBinding first. Updating a configured Role changes the permissions for every binding to that Role, including this ServicePrincipal binding.

## Interface changes

### APIs

| Change | Operation | Behavior and contract change |
| --- | --- | --- |
| Changed request union | `POST /namespaces/:namespaceId/iam/access-bindings` | Accept either the existing exact-target body or a targetless body for a configured Role and an existing non-Agent ServicePrincipal in the path Namespace. Both target fields must be absent in the new form. |
| No changes | AccessBinding list, get, and delete operations | The new grant is an ordinary Namespace AccessBinding and uses these existing operations for inspection and revocation. |

### IAM

| Operation or capability | Required permission and scope | What changes |
| --- | --- | --- |
| Create a configured Role binding for a ServicePrincipal | Installation `administer` and exact Namespace `read`; subject and configured Role must belong to the path Namespace and Installation configuration respectively | Adds a targetless Namespace AccessBinding. It grants only the selected Role's supported actions and remains subject to Restrictions. |
| Create an exact-target AccessBinding | Existing permissions, including `read` on the exact target | No change. The request still cannot use a Role with `create`. |

### Database entities

No schema changes. The AccessBinding table already stores a Namespace scope and requires its resource target columns to be both present or both absent. The new operation uses that existing representation and the existing policy transaction.

### Driver contracts

Add optional `IAMDriver.createNamespaceServicePrincipalRoleBinding` and its input type. The operation accepts only a configured Role ID and a non-Agent ServicePrincipal ID in the input Namespace. The Driver validates these references and writes a targetless AccessBinding in the caller's transaction. Drivers without the capability return `503` through the existing dependency-unavailable path.

## Simplifications

This reuses the existing AccessBinding record, Namespace IAM API, audit path, and Role evaluation. It adds no standalone grant table, configuration field, binding reconciler, or ServicePrincipal provisioning path. A distinct Driver operation makes the newly supported targetless grant explicit while leaving the exact-target Driver method unchanged.

## Acceptance Criteria

- **AC-1 — Grant selected permissions in one Namespace:** Given an Installation administrator, a configured Role, and an existing non-Agent ServicePrincipal in a ready Namespace, when the administrator creates the targetless AccessBinding through the supported OCC CLI/API path, then the operation returns the persisted binding and the ServicePrincipal can perform the Role's allowed operations on matching resource kinds in that Namespace, including creating a new resource. A separate Namespace and unselected actions remain denied. Verify through the real OCC API, selected Native IAM Driver, PostgreSQL, and service-key-authenticated resource operations.
- **AC-2 — Inspect, audit, and revoke:** Given the created binding, when an administrator lists or reads it and then deletes it, then the binding is visible with its Namespace and subject, each successful mutation has attributable audit evidence, and the ServicePrincipal loses the granted permissions after deletion. Verify in the same PostgreSQL-backed API workflow.
- **AC-3 — Reject invalid or unsupported grants:** A human Principal, Agent ServicePrincipal, cross-Namespace ServicePrincipal, missing or non-configured Role, or request with one target field is rejected without a persisted binding. A selected Driver without the new operation or required transaction support returns `503`. Existing tests continue to show that exact-target bindings and Namespace-created Roles reject `create`. Verify with API and Driver integration coverage.

## Delivery and verification

The [implementation plan](../plans/20261207-namespace-configured-role-bindings.md) records the source changes and required proof. Implementation is in progress in [PR #8447](https://github.com/openclaw/openclaw-enterprise/pull/8447), after the RFC was submitted for human review. Keep this RFC `Proposed` until reviewers record a decision. PostgreSQL API/CLI and focused checks pass; the credentialed QA scenario remains unrun, so the Acceptance Criteria are not fully verified.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

A Namespace-scoped configured Role AccessBinding is the smallest fit for the request: it reuses established authorization, persistence, audit, list, and revocation behavior while allowing collection authorization before a resource exists. Exact-resource bindings do not cover future resources or authorize `create`. A new Installation `namespacePrincipalBindings` setting would duplicate grant lifecycle and reconciliation behavior and would make per-grant revocation depend on configuration changes. Retaining the current behavior leaves the CLI ServicePrincipal unable to receive this selected Namespace access.

This design leaves `create` authorization on the Namespace collection. It does not make exact-resource bindings broad and does not allow Namespace-created Roles to grant `create`.

### Open decision

Maintainers must confirm whether this ServicePrincipal operation is an acceptable delivery slice of the broader targetless-binding direction in [PR #4207](https://github.com/openclaw/openclaw-enterprise/pull/4207), and whether its configured-Role and non-Agent subject restrictions are specific to this delivery or part of the eventual shared contract. This proposal implements only the narrow scope described above and does not change PR #4207.

## References

- [Namespace authorization reference](../../docs/reference/authorization.md)
- [IAM Driver reference](../../docs/reference/drivers/iam.md)
- [Namespace IAM policy flow](../../docs/flows/namespace-iam-policy.md)
- [Issue #8442](https://github.com/openclaw/openclaw-enterprise/issues/8442)
- [PR #4207](https://github.com/openclaw/openclaw-enterprise/pull/4207)
- [PR #7245](https://github.com/openclaw/openclaw-enterprise/pull/7245)
- [PR #1602](https://github.com/openclaw/openclaw-enterprise/pull/1602)
