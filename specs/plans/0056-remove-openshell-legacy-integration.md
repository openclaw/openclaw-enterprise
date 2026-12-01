---
rfc: ../rfcs/20261201-openshell-managed-only.md
---

# Implementation plan: Remove the legacy OpenShell integration

- **ID:** TASK-0056
- **Delivery status:** Planned
- **Authority:** [RFC-20261201-openshell-managed-only](../rfcs/20261201-openshell-managed-only.md)
- **Source baseline:** `31fc7480fd7f7a6d378938f41959ef417135a58e`

## Outcome and scope

Selecting the bundled OpenShell Sandbox Driver with Kubernetes Compute selects
OpenShell-managed Harness execution and storage. The Installation has no
`integrationMode` setting. An explicit `integrationMode: legacy` or
`integrationMode: service` fails configuration validation before startup can
change resources. The Driver does not accept a replacement selector or translate
old settings or saved revisions.

Keep the existing Compute and Sandbox IDs. OpenClaw Enterprise (OCE) still owns
the Agent Gateway, routing, and revision activation. OpenShell owns the dedicated
Harness and retains one Sandbox and workspace per Agent across revisions. This
change does not remove OpenShell's own server-side `workspaceMode` setting, alter
other Sandbox implementations, or add support for embedded or separate-cluster
OpenShell execution.

## Prerequisites

- **Submit the configuration contract change before coding.** The linked RFC
  proposes the removal as a follow-up to the opt-in managed Workspaces proposal.
- **Qualify the replacement path before removing the default.** The
  [managed implementation PR](https://github.com/openclaw/openclaw-enterprise/pull/6641#verification)
  records a live Codex pass but not a qualified dedicated OpenClaw lifecycle.
  Prove both on the supported installation paths below. If a current workflow
  cannot move to managed storage within the approved packaging and security
  boundaries, resolve its support scope in the RFC. Do not leave a launcher that
  emits an invalid Installation or silently drop the workflow.

## Implementation

1. **Close the bundled configuration contract.** In
   [`openshell.ts`](../../apps/controller/src/drivers/sandbox/openshell.ts) and
   [`managed.ts`](../../apps/controller/src/drivers/sandbox/openshell/managed.ts),
   remove the selector from the options, schema, and validation. Reject settings
   that have no managed equivalent, including operator namespace labels and
   manifests, Kubernetes Gateway readiness and namespace Gateway resources,
   explicit PVC selection, and per-Agent operator sizing overrides. Retain the
   writable `/sandbox` policy, logical `/sandbox/oce/workspace` path, and
   Installation-level `agentResources`. Update the existing Installation
   inspection contract to omit the removed fields without changing its route or
   authorization.
2. **Use one runtime for the bundled Driver.** In
   [`installation-config.ts`](../../apps/controller/src/composition/installation-config.ts),
   select the managed collaborator by bundled Driver selection, including when
   composed with Credential Proxy and TokenService. Preserve Backend pairing,
   dedicated Harness validation, and the single-cluster requirement. Remove the
   legacy namespace reconciliation, revision-scoped Sandbox names, PVC mount and
   preparer path, and cleanup code that only that implementation calls. Trace
   inherited calls before deleting code: managed observation and exposure
   withdrawal call shared methods today. Keep Compute storage and preparation
   paths that other runtimes still use.
3. **Preserve revision and policy checks.** Keep Compute's saved storage-owner
   check. Old operator revisions must fail before the worker can adopt, start,
   or clean up a Sandbox under a different storage owner. In
   [`repository-workspace.ts`](../../apps/controller/src/drivers/sandbox/repository-workspace.ts)
   and Kubernetes Compute's
   [replacement runtime](../../apps/controller/src/drivers/compute/kubernetes/replacement-runtime.ts),
   remove the legacy mode as an admitted OpenShell workspace route. Preserve
   checks for the saved image, URL, and revision. Do not reinterpret old route
   inputs as managed or weaken credential, network, or ownership checks when
   removing mode branches. Keep replacement's stop, version check, readback,
   and readiness ordering.
4. **Change the configuration producers in the same delivery.** Update the
   [local launcher](../../internal/occdev/kubernetes.go) and its
   [OpenShell installer](../../internal/occdev/openshell.go), the
   [Kubernetes quickstart snippets](../../docs/snippets/openshell-quickstart/kubernetes),
   and the affected Helm and test inputs. Select managed storage on the
   OpenShell server. Verify scoped supervisor access to the OpenShell Gateway
   and Envoy without giving the OCE worker access to the managed Harness
   namespace. Replace operator workspace manifests and review the preprovisioned
   Namespace path so it does not lose required OCE network policies when those
   manifests go away. Convert shared test and Storybook fixtures to the accepted
   shape; keep rejection coverage for old inputs and replace legacy-only runtime
   checks with equivalent managed checks where the behavior remains supported.
5. **Update current documentation.** Update the
   [Sandbox](../../docs/reference/drivers/openshell-sandbox.md) and
   [Compute](../../docs/reference/drivers/kubernetes-openshell-compute.md) Driver references, the
   [managed workload flow](../../docs/flows/openshell-managed-workload.md), and
   the affected provisioning, local setup, quickstart, and testing pages. Keep
   existing links and historical specs. Update the architecture's OpenShell
   implementation-status claim to reflect the removal of the Compute-owned
   OpenShell placement path. Keep qualification limits that the new evidence
   does not resolve. Do not add migration procedures or compatibility paths.

## Verification

| Required outcome                                                                                                                                                                                 | Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **AC-1:** Omission selects managed execution; either old value fails as an unknown field before resource I/O. Other Driver selections are unchanged.                                             | Extend [startup composition](../../tests/integration/sandbox-driver-startup.test.ts), [startup validation](../../tests/integration/sandbox-driver-startup-validation.test.ts), and [Installation inspection](../../tests/integration/driver-plugin-installation.test.ts). Check removed fields, preserved redaction, and refusal of an incompatible saved storage owner.                                                                                                       |
| **AC-2:** Accepted launchers and examples produce a working Installation with no selector.                                                                                                       | Run the affected Go rendering checks and the [local Kubernetes installation lane](../../docs/testing/kubernetes.md#local-kubernetes-installation) for the changed OpenShell profiles. Verify Namespace readiness and installed network policy, not just rendered settings. Check the Console's schema-driven view against rebuilt Storybook fixtures.                                                                                                                          |
| **AC-3:** Dedicated Codex and OpenClaw deploy through the API and worker with managed storage. Replacement preserves Sandbox and PVC identity and a workspace file; final deletion removes both. | Extend the [QA matrix Agent workflow](../../tests/integration/qa-matrix-real.test.mjs) using the [managed OpenShell test procedures](../../docs/testing/openshell-managed.md). Verify real turns before and after replacement, the Envoy node route, and denial to an unauthorized peer. Check that a refused replacement leaves the Sandbox stopped and does not activate the candidate. Use the Provider replacement case to verify supported credential and policy changes. |

Live proof needs an owned disposable k3d cluster with enforcing NetworkPolicies,
compatible OpenShell APIs, one worker, dedicated PostgreSQL test setup, approved
digest-pinned runtime images, and existing authorized model credentials. Fixture
checks do not prove model turns or isolation. Record prerequisites that were not
available and tests that did not run. Keep affected suites in their CI lanes and
run type, lint, format, workspace, and documentation checks for the implementation.

## Delivery record

Planning only. No code changes or runtime verification.

## Manual Notes

## Changelog

- 2026-12-01 18:20 UTC: Linked the managed-only RFC and mapped verification to its acceptance criteria.
- 2026-12-01 18:17 UTC: Created the plan from source at `31fc7480fd7f`.
