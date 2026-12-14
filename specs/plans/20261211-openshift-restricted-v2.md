---
rfc: ../rfcs/20261211-openshift-restricted-v2.md
---

# Implementation plan: run OCE under OpenShift restricted-v2

- **ID:** RFC-20261211-openshift-restricted-v2
- **Delivery status:** In progress
- **Owner:** Kubernetes Compute and production packaging maintainers
- **Authority:** [RFC PR #8700](https://github.com/openclaw/openclaw-enterprise/pull/8700)
- **Source baseline:** `d0a6080d3a`

## Outcome and scope

Install the control plane and run Embedded OpenClaw and plain Kubernetes
Dedicated Codex with OpenShift-assigned Pod identities and no extra SCC grant.
Keep the existing plain Kubernetes mode. Do not change the OpenShell
configuration, provider-owned workloads, or existing claim owners.

## Implementation

1. Pass `controlPlane.podIdentity: admission` from the profile renderer to Helm
   and to Kubernetes Compute in the Installation YAML. Refuse settings that
   request an incompatible Pod-log collector or Codex `Localhost` profile.
2. Omit fixed UID, primary GID, and filesystem group from Helm and Compute Pod
   templates in admission mode. Keep the nonroot and isolation controls. Use the
   existing init container to create private directories as its effective UID
   and refuse directories owned by another UID.
3. In the implementation candidate, use the
   [OpenShift operator guide](https://github.com/openclaw/openclaw-enterprise/blob/87ec3bd3d1f34791bd7be4d34a57ef196c243ff8/docs/guides/deploy/openshift.md#let-openshift-assign-pod-identity)
   and [Compute configuration reference](https://github.com/openclaw/openclaw-enterprise/blob/87ec3bd3d1f34791bd7be4d34a57ef196c243ff8/docs/reference/drivers/kubernetes-compute/configuration.md#pod-identity)
   for Pod identity settings. Use the
   [OpenShift QA scenario](https://github.com/openclaw/openclaw-enterprise/blob/87ec3bd3d1f34791bd7be4d34a57ef196c243ff8/docs/testing/openshift-restricted-v2.md)
   to verify runtime behavior separately from packaging.

## Verification

| Criterion                    | Actual proof and remaining work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-1: Stock admission        | Installed the candidate Helm chart in an isolated OpenShift 4.22.22 project with a fresh PostgreSQL database. Migration and bootstrap completed; API and worker became Ready. Job and controller templates omitted fixed IDs; their Pods used `restricted-v2`, UID and filesystem group `1000900000`. The three ServiceAccounts could not use the existing fixed-UID SCC. An authenticated Installation read succeeded and the default Namespace reached `ready` after ordinary tenant RoleBindings were applied.                                                                                                                            |
| AC-2: Retained Agent state   | Embedded OpenClaw passed two `gpt-6-luna` turns across Pod replacement and recovered the prior session and private workspace. Dedicated Codex deployed and its separate Gateway and Harness became Ready under `restricted-v2`; both replacements became Ready and the Harness retained its `0700` workspace and `0600` marker. The model key was staged to the Harness, not the Gateway. The chat turn failed with HTTP 500: Codex's `bwrap` could not create a namespace under the node's `RuntimeDefault`. The startup model probe had passed, but this does not qualify a turn or session retention. No containment setting was relaxed. |
| AC-3: Failure remains closed | Profile/Helm/Compute rejected the incompatible collector and `Localhost` settings. In the isolated tenant, a second UID under `restricted-v2` could not read the Agent's `0700` private state. It seeded a disposable `0700` directory at `/gateway-state/media` with a `0600` marker on the stopped Agent's claim. Normal redeployment refused that path before starting the Gateway. The fixture probe verified unchanged ownership, modes, and marker contents, then restored the original directory.                                                                                                                                     |
| AC-4: Plain Kubernetes       | Existing explicit identity defaults passed chart and Compute checks. Live bootstrap, model turn, and Pod replacement under Restricted Pod Security Admission remain open. No suitable disposable plain Kubernetes cluster was available.                                                                                                                                                                                                                                                                                                                                                                                                     |

## Delivery record

The OpenShift control-plane proof used the production controller image at
`quay.io/sjenning/oce@sha256:c94469841717a6b4dada4b49df8f94f360d374476f22389abd4d557e1f9757b3`.
The same test release then upgraded with
`quay.io/sjenning/oce@sha256:0cb9e699e81ce9f8e800318dc74140ff82c3f0c3c194d63a3c714bb299acb838`.
The initialization Job completed and the API and worker became Ready again
under stock `restricted-v2`. Authorization checks for the three ServiceAccounts,
with their standard groups, allowed only stock `restricted-v2` and `restricted-v3`.
This did not change OpenShell or the existing OCE release. The cluster's separate
SCC binding controller grants an extra SCC in `oce-*` tenant namespaces. The
Agent checks use a dedicated operator-managed namespace outside that scope,
with ordinary tenant RoleBindings only. The dedicated test EnvoyProxy removes
Envoy's default fixed UID and GID through its operator-managed Deployment patch;
no extra SCC grant was added. The successful Agent admission checks used UID
and filesystem group `1000950000`. The release finished with controller
`quay.io/sjenning/oce@sha256:6faa477482d5279756ecdac508b452e3cdad9a94c7a7bda479e02354c92d350a`
and runtime
`quay.io/sjenning/oce@sha256:3257e938fdc0bcdbdbf1fba4cb282755ab860479801a6116358068daae9807e4`.
The runtime was built from the controller source's OpenClaw pin after the old
runtime image produced an incompatible database schema on its first turn.
The final controller sets `HOME` to the mounted home for the Dedicated Gateway;
without it, the assigned UID defaulted to `/` and startup failed.

Compute conformance passed 433 tests. Profile/chart parity passed 37 tests.
Production Kubernetes packaging passed 101 tests with one prerequisite skip
in a clean source snapshot that included the changed chart. Lint, typecheck,
workspace isolation, and documentation checks passed. Dedicated Codex model
execution remains unqualified on this node runtime.

## Manual Notes

## Changelog

- 2026-12-11 10:02: Record admission identity implementation and initial OpenShift proof (authoring-run/ecc95cb4-c176-42db-975d-f381d0c977e5 - e7893ec1990726686417e610f2dc3feb3633f056)
