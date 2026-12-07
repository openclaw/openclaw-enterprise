---
rfc: ../rfcs/20261207-namespace-configured-role-bindings.md
---

# Implementation plan: Grant configured Namespace Roles to ServicePrincipals

- **ID:** RFC-20261207-namespace-configured-role-bindings
- **Delivery status:** Planned
- **Owner:** IAM and OCC maintainers
- **Authority:** [RFC-20261207-namespace-configured-role-bindings](../rfcs/20261207-namespace-configured-role-bindings.md)
- **Source baseline:** `9e3dac4d9bd1649d8a890300bb0f91f10ed1b3ab`

## Outcome and scope

Implement [AC-1 through AC-3](../rfcs/20261207-namespace-configured-role-bindings.md#acceptance-criteria): let an Installation administrator bind an existing configured Role to an existing non-Agent ServicePrincipal in one Namespace through the supported Namespace IAM API and CLI. Preserve the existing exact-target path and its `create` refusal. Do not add ServicePrincipal provisioning, human Principal grants, or a second configuration-managed binding list.

## Contract and source touchpoints

The [RFC](../rfcs/20261207-namespace-configured-role-bindings.md) owns the API shape, Namespace scope, IAM Driver operation, validation, transaction, and failure behavior. Current source requires exact targets in [IAM policy operations](../../packages/occ/src/iam-policy-operations.ts), the [HTTP schema](../../packages/contracts/src/api/common.ts), and the [IAM Driver contract](../../packages/contracts/src/drivers/iam/index.ts). The PostgreSQL AccessBinding repository currently requires a target in [Postgres state](../../packages/occ/src/state/postgres-state.ts).

The regular AccessBinding audit builder already treats a binding without a resource target as a Namespace resource. Use the existing transaction and audit composition; do not add a second store or route.

## Implementation

1. Add the targetless request variant to the AccessBinding API schema and generated OpenAPI contract. Keep the exact-target shape and its validation unchanged.
2. Add `createNamespaceServicePrincipalRoleBinding` to the IAM Driver contract. Implement it in Native IAM by validating the configured Role and the exact Namespace's non-Agent ServicePrincipal, then persisting a regular targetless AccessBinding through the platform unit of work. Keep the existing exact-target method intact.
3. Add OCC admission for the new request variant. Require Installation `administer` and Namespace `read`; verify the configured Role ID against Installation configuration; create the binding and append its existing audit event in the same transaction. Return `503` if the selected Driver lacks this operation or transaction support.
4. Extend the real Go CLI integration in tests/integration/service-api-keys-cli-cases.ts to send the targetless request through its live Fastify test server. Add PostgreSQL-backed API integration coverage for allowed resource creation, future resources, denial in another Namespace and for unselected permissions, list/get/delete, post-revocation denial, audit attribution, invalid subjects and Roles, and unsupported Drivers.
5. Add the required supported-workflow scenario to the QA matrix, including selector, manifest, advisory CI registration, and testing documentation. Use owned disposable fixtures and complete run-owned cleanup; do not use a hand-written IAM adapter as proof.
6. Update docs/reference/authorization.md, docs/reference/drivers/iam.md, docs/flows/namespace-iam-policy.md, and the CLI procedure in docs/guides/topics/iam.md. Update permission and API cheat sheets if their summaries change. Regenerate and check OpenAPI output. Do not change docs/design.md; this extends the current IAM primitive and does not change platform ownership or architecture.

## Verification

| Required outcome | Real check and prerequisites | Result or remaining proof |
| --- | --- | --- |
| AC-1: The ServicePrincipal receives only the selected Role in the target Namespace, including collection-based creation | PostgreSQL-backed OCC API integration using Native IAM, an existing ServicePrincipal and service key, and real resource create/read operations through the API; QA matrix scenario where applicable | Not run |
| AC-2: The binding is inspectable, auditable, and revocable | The same API integration reads audit events, lists and gets the binding, deletes it, then repeats the previously allowed action and observes denial | Not run |
| AC-3: Invalid subjects, Roles, target shapes, and unsupported Drivers fail without a binding; exact-target and Namespace Role `create` refusals remain | API and Driver integration coverage, including persisted-state and denial checks | Not run |
| API contract and documentation are consistent | `pnpm openapi:generate`, `pnpm openapi:check`, `pnpm docs:check`, `pnpm docs:check-length`, formatting, lint, and workspace checks | Not run |

## Delivery record

Implementation has not started. The RFC-only PR must be submitted before the Driver contract changes. Update this section with the implementation PR head, commands and results, QA matrix evidence, and current documentation links as delivery proceeds.

## Manual Notes


## Changelog

- 2026-12-07: Initial plan from source baseline `9e3dac4d9bd1649d8a890300bb0f91f10ed1b3ab`.
