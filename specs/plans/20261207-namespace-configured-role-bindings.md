---
rfc: ../rfcs/20261207-namespace-configured-role-bindings.md
---

# Implementation plan: Grant configured Namespace Roles to ServicePrincipals

- **ID:** RFC-20261207-namespace-configured-role-bindings
- **Delivery status:** In progress
- **Owner:** IAM and OCC maintainers
- **Authority:** [RFC-20261207-namespace-configured-role-bindings](../rfcs/20261207-namespace-configured-role-bindings.md)
- **Source baseline:** `9e3dac4d9bd1649d8a890300bb0f91f10ed1b3ab`

## Outcome and scope

Implement [AC-1 through AC-3](../rfcs/20261207-namespace-configured-role-bindings.md#acceptance-criteria): let an Installation administrator bind an existing configured Role to an existing non-Agent ServicePrincipal in one Namespace through the supported Namespace IAM API and CLI. Preserve the existing exact-target path and its `create` refusal. Do not add ServicePrincipal provisioning, human Principal grants, or a second configuration-managed binding list.

Treat this as the ServicePrincipal slice of the broader targetless-binding direction in [PR #4207](https://github.com/openclaw/openclaw-enterprise/pull/4207). Maintainer alignment remains open; this plan does not implement the broader subject or Role contract.

## Contract and source touchpoints

The [RFC](../rfcs/20261207-namespace-configured-role-bindings.md) owns the API shape, Namespace scope, IAM Driver operation, validation, transaction, and failure behavior. Current source requires exact targets in [IAM policy operations](../../packages/occ/src/iam-policy-operations.ts), the [HTTP schema](../../packages/contracts/src/api/common.ts), and the [IAM Driver contract](../../packages/contracts/src/drivers/iam/index.ts). The PostgreSQL AccessBinding repository currently requires a target in [Postgres state](../../packages/occ/src/state/postgres-state.ts).

The regular AccessBinding audit builder already treats a binding without a resource target as a Namespace resource. PostgreSQL already stores a targetless Namespace binding with both target columns absent. Use the existing transaction and audit composition; do not add a second store or route.

## Implementation

1. Add the targetless request variant to the AccessBinding API schema and generated OpenAPI contract. Keep the exact-target shape and its validation unchanged.
2. Add `createNamespaceServicePrincipalRoleBinding` to the IAM Driver contract. Implement it in Native IAM by validating the configured Role and the exact Namespace's non-Agent ServicePrincipal, then persisting a regular targetless AccessBinding through the platform unit of work. Keep the existing exact-target method intact.
3. Add OCC admission for the new request variant. Require Installation `administer` and Namespace `read`; verify the configured Role ID against Installation configuration; create the binding and append its existing audit event in the same transaction. Return `503` if the selected Driver lacks this operation or transaction support.
4. Add PostgreSQL-backed HTTP integration coverage in `tests/integration/postgres-namespace-configured-role-binding.test.ts`. Exercise the Go CLI against the real OCC API, collection-based creation after the grant, denial in another Namespace, denial for an unselected action, list/get/delete, post-revocation denial, audit attribution, invalid subjects and Roles, partial target fields, and selected Drivers without the new operation or transaction support. Extend the Agent deletion persistence test to refuse a targetless grant to an Agent-owned ServicePrincipal.
5. Add the supported-workflow case to `tests/integration/qa-matrix-real.test.mjs`, register its selector in `tests/helpers/qa-selection.mjs`, and update advisory coverage and testing documentation. Use the run-owned QA installation and complete its cleanup; the scenario exercises the regular Agent workflow but does not send a model turn.
6. Update docs/reference/authorization.md, docs/reference/drivers/iam.md, docs/flows/namespace-iam-policy.md, and the CLI procedure in docs/guides/topics/iam.md. Update permission and API cheat sheets if their summaries change. Regenerate and check OpenAPI output. Do not change docs/design.md; this extends the current IAM primitive and does not change platform ownership or architecture.

## Verification

| Required outcome | Real check and prerequisites | Result or remaining proof |
| --- | --- | --- |
| AC-1: The ServicePrincipal receives only the selected Role in the target Namespace, including collection-based creation | PostgreSQL-backed OCC API integration using Native IAM, a ServicePrincipal and service key; create a resource after the grant and check unselected and cross-Namespace denial. The real QA scenario is also required for the supported Agent workflow. | PostgreSQL HTTP/CLI case passed (1 pass, 0 skips). Real QA scenario remains unrun. |
| AC-2: The binding is inspectable, auditable, and revocable | The same PostgreSQL-backed API integration lists and gets the binding, checks attributable audit events, deletes it, then repeats the allowed action and observes denial. | PostgreSQL HTTP/CLI case passed (1 pass, 0 skips). |
| AC-3: Invalid subjects, Roles, target shapes, and unsupported Drivers fail without a binding; exact-target and Namespace Role `create` refusals remain | Focused HTTP integration, PostgreSQL persistence checks, and the Agent-owned ServicePrincipal deletion test. | Focused HTTP/QA selector suite passed (130 passes, 0 skips); Agent-deletion PostgreSQL case passed (1 pass, 0 skips). |
| API contract and documentation are consistent | OpenAPI check, documentation and length checks, flow validation, formatting, lint, typecheck, workspace and test-selection audit. | Passed. `actionlint` and `git diff --check` also passed. |

## Delivery record

Implementation is in progress in [PR #8447](https://github.com/openclaw/openclaw-enterprise/pull/8447). The RFC remains Proposed; maintainers still need to align this narrow slice with PR #4207. The PostgreSQL HTTP/CLI and Agent-deletion cases passed with no skips, and the focused HTTP/QA selector suite passed 130 tests with no skips. The isolated PostgreSQL lane cleanup passed. The real QA matrix scenario remains unrun because it needs the QA runtime and OpenAI setup key.

## Manual Notes


## Changelog

- 2026-12-08: Recorded implementation progress, current test gap, and the PR #4207 scope relationship. (authoring-run/1af26446-5c4b-40da-84b1-4b08872b1e3d - a0d0e1d263b396a656e8a03c0d55ded03885fa1c)
- 2026-12-07: Initial plan from source baseline `9e3dac4d9bd1649d8a890300bb0f91f10ed1b3ab`.
