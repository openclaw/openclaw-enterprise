---
rfc: ../rfcs/20261201-openshell-managed-only.md
---

# Implementation plan: Remove the legacy OpenShell integration

- **ID:** TASK-0056
- **Delivery status:** In progress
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
  Prove both on the supported OCE installation paths below. If a path cannot
  meet the RFC's requirements, return its support scope to reviewers. Do not
  leave a launcher that emits an invalid Installation or silently drop a
  workflow.

## Implementation

1. **Close the bundled configuration contract.** In
   [`openshell/driver.ts`](../../apps/controller/src/drivers/sandbox/openshell/driver.ts) and
   [`managed.ts`](../../apps/controller/src/drivers/sandbox/openshell/managed.ts),
   remove `integrationMode` and `sandboxNamePrefix` from the options and schema.
   Keep the existing stable `oc-` Sandbox names. Reject settings that have no
   managed equivalent, including operator namespace labels and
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
   or clean up a Sandbox under a different storage owner. Do not skip an
   incompatible historical revision to complete Agent deletion. In
   [`repository-workspace.ts`](../../apps/controller/src/drivers/sandbox/openshell/repository-workspace.ts)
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
   and the affected Helm and test inputs. Remove `integrationMode` and
   `sandboxNamePrefix` from both generated Installation configurations. Select
   managed storage on the OpenShell server. Verify scoped supervisor access to
   the OpenShell Gateway and Envoy. Keep the Compose development launcher's
   administrator kubeconfig for its own disposable k3d cluster. Do not grant
   the OpenClaw Control Plane (OCC) worker workload access in managed Harness
   namespaces in the Kubernetes-only launcher or quickstart. Replace
   operator workspace manifests and make sure preprovisioned Namespaces retain
   the required OCE network policies. Convert shared test and Storybook fixtures to the accepted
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

### AC-1: Configuration and saved revisions

Pass the actual launcher-generated and quickstart-rendered Installation settings
through the real loader. Extend [startup composition](../../tests/integration/sandbox-driver-startup.test.ts),
[startup validation](../../tests/integration/sandbox-driver-startup-validation.test.ts),
and [Installation inspection](../../tests/integration/driver-plugin-installation.test.ts)
to verify managed composition, rejection of the removed fields before resource
I/O, and preserved redaction. Verify other Driver selections are unchanged.
Verify through the worker's deletion workflow that an incompatible saved
revision blocks final deletion without adopting, starting, or deleting the
operator-owned workload and storage.

### AC-2: Installed launcher and quickstart

Run the Go rendering checks and extend the `openshell-installers` lane's
[OpenShell launcher cases](../../tests/integration/dev-up-openshell-k3d-real.test.mjs)
for Kubernetes and the Compose control plane. Check that the generated
Installation omits both removed fields, the OpenShell Gateway Helm release uses
managed mode, and a Namespace becomes ready with an OpenShell-managed Workspace.
Separately, follow the [Kubernetes quickstart](../../docs/guides/deploy/kubernetes-setup.md)
on disposable Kubernetes using its rendered Helm values and Installation. Check
the same outcomes without substituting launcher-generated configuration.

For the Kubernetes-only launcher and quickstart, use the worker's installed
identity to verify that it cannot read or manage workloads in OpenShell-managed
Harness namespaces. For the Compose launcher, verify that the mounted
administrator kubeconfig uses only the disposable cluster it created. In all
profiles, check that supervisors can reach the OpenShell Gateway and Envoy and
that unrelated peers cannot. Check the Console's schema-driven view against
rebuilt Storybook fixtures.

### AC-3: Agent lifecycle and session recovery

Extend the [QA matrix Agent workflow](../../tests/integration/qa-matrix-real.test.mjs)
using the [managed OpenShell test procedures](../../docs/testing/openshell-managed.md).
Verify real turns before and after replacement, stable Sandbox and PVC identity,
and a retained workspace file for both Harnesses. For dedicated OpenClaw, resume
the original session through Envoy on the replacement workload. Require a
completed turn in that session, not a successful turn in a new one. Verify peer
denial, refusal of an update without starting the Sandbox or activating the
candidate, and Sandbox and workspace removal after final Agent deletion. Use
the Provider replacement case to verify supported credential and policy changes.

Live proof needs an owned disposable k3d cluster with enforcing NetworkPolicies,
compatible OpenShell APIs, one worker, dedicated PostgreSQL test setup, approved
digest-pinned runtime images, and existing authorized model credentials. Fixture
checks do not prove model turns or isolation. Record prerequisites that were not
available and tests that did not run. Keep affected suites in their CI lanes and
run type, lint, format, workspace, and documentation checks for the implementation.

## Delivery record

Reimplementation starts from `origin/main` at `12eac4397894`. The first changes
make the managed runtime reject unsupported per-Agent sizing at startup and
accept an exact model HTTP rule derived from the saved Agent revision. The
policy check refuses unknown or changed rules. Both regressions reproduced on
main before the fixes. The Sandbox startup suites passed 165 cases; two native
initializer cases skipped because no pinned runtime image was selected. The
policy test checks the real Driver with controlled OpenShell responses, not
installed isolation or a model turn.

Compose with OpenShell remains in scope. Keep `writeKubeconfigs` and the
Compose API and worker mounts for the administrator credential of the
launcher-owned k3d cluster. Scoped Compose credentials are not a prerequisite.
The local cutover removes the selector and changes both launchers and the
quickstart to managed-only. The real Compose+k3d case passed: it checked the
installed server settings, cluster-specific kubeconfig, and OpenShell Workspace
reconciliation for the initial and a second Namespace. That case did not launch
a Harness or check a model turn. The rendered quickstart Installation passed the
real loader check, not an installed quickstart run. The Go launcher package suite
passed. The selected Node suites passed 937 cases; one image-dependent native
initializer case skipped.

The installed OpenShell fixtures use the Gateway chart and managed workspace
storage. They observe Harness Pods and PVCs in the provider-owned namespace,
separate from the Agent Gateway. Scratch coverage now checks refusal of a tenant
PVC before revision admission, then deployment with managed storage. Connected
egress observers also use the provider-owned namespace; their prepared supplier
stack requires separate qualification. The packaged Gateway test renders the
quickstart values against the released chart and checks managed mode, workspace
storage, and refusal of per-Sandbox Driver configuration without a cluster.

The live scratch case passed with the OpenAI API-key path on disposable k3d.
The claim was refused before revision admission, and the same Agent deployed
with a bound managed workspace. The optional-plugin case passed both MCP
checks through private Envoy, but the imported skill turn reached the relay
deadline. Slack withdrawal stayed pending with `DEPENDENCY_UNAVAILABLE`.
These results do not qualify the withdrawal or imported skill lifecycle.

The draft is not qualified for release. Installed Kubernetes-only and quickstart
checks, a worker-level deletion proof with incompatible history, and full
lifecycle and isolation checks remain open. An OpenAI API key can exercise
focused model cases, but does not qualify the Codex account-login path. The
Codex QA replacement and dedicated OpenClaw same-session cases were updated for
retained Sandbox and PVC identity; managed replacement qualification remains open.

## Manual Notes

## Changelog

- 2026-12-02 17:34 UTC: Kept the launcher-owned administrator kubeconfig for Compose development and retained the permission checks for other installation paths.
- 2026-12-02 17:25 UTC: Restarted from main, recorded the first managed runtime fixes, and identified the Compose kubeconfig boundary.
- 2026-12-02 15:24 UTC: Kept installed checks focused on managed mode and OCC permissions. OpenShell deployment topology and Gateway RBAC policy are outside this proposal.
- 2026-12-02 15:05 UTC: Clarified cutover eligibility, installation and permission checks, fixed Sandbox names, and dedicated OpenClaw session recovery after review.
- 2026-12-01 18:20 UTC: Linked the managed-only RFC and mapped verification to its acceptance criteria.
- 2026-12-01 18:17 UTC: Created the plan from source at `31fc7480fd7f`.
