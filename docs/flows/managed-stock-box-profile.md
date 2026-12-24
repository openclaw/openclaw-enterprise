---
created: "2026-12-22"
updated: "2026-12-22"
last_updated_session: "authoring-run/d822d910-8907-4cb1-b2a0-5677812d79b4"
---

# Render and bind a managed stock Box installation

## Overview

The stock profile renders managed Strands Box configuration for bootstrap and
bound tenants. Transition preparation checks the captured release before writing
API-only and Worker-stage values. These commands write files; operators own live
guard verification, Secret creation and Helm rollout.

## Entry Points

- `scripts/render-installation-profile.ts:renderInstallationProfile` consumes
  `--profile stock-box`, site JSON and an output directory.
- `scripts/prepare-stock-box-transition.ts:run` consumes captured tenant,
  startup Secret, release values and the original bootstrap site.
- `tests/fixtures/render-stock-box-admission.ts:deployment` produces a synthetic
  managed Deployment for admission qualification without enrolling an Agent.

## Flow

```mermaid
graph TD
  Site["Site JSON"] --> Renderer["Profile renderer"]
  Renderer -->|Invalid selection| Refuse["No deployment YAML"]
  Renderer -->|Valid| Files["Installation and Helm values"]
  Files --> Transition["Transition preparation"]
  Capture["Captured Secret and release"] --> Transition
  Transition -->|Mismatch| Stop["No staged output"]
  Transition -->|Match| Stages["API-only and Worker stages"]
  Files --> Fixture["Synthetic managed Deployment"]
```

## Execution Trace

### 1. Validate the explicit profile

`scripts/render-installation-profile.ts:configureStockBox` requires
`stockBox.credentialDelivery: "managed"`. Omission and `"dedicated-key"` produce
failed preflight diagnostics without deployment YAML. The profile selects the
paired Strands Box Credential Proxy and OCC TokenService. It emits
`policy.networkPolicies: []`; OCC derives model requests from approved grants.

`stockBox.github` accepts only a boolean. Omission or `false` leaves GitHub
unconfigured. `true` registers the built-in `github-primary` Backend and
`repository-credentials` Driver with no registry file or prepared sender.
It creates no Client, Source or grant. Console enrollment and reviewed Agent
grants determine authenticated Git and API requests at deployment; the profile
adds no endpoint rules or repository ceiling.

`scripts/render-installation-profile.ts:buildInput` uses the shared
`parseSandboxNetworkPolicyDefaults` validator. Omitted defaults, `[]` and
`["github-public-git"]` remain distinct in the Installation. They need no
GitHub enrollment and create no authenticated repository access.
Missing contracts dependencies become failed-preflight diagnostics; unexpected
loader errors propagate.

### 2. Verify the captured predecessor

`scripts/prepare-stock-box-transition.ts:run` renders both phases and compares
the full `controlPlane.controllerImage` with Helm `images.controller`.
`scripts/lib/stock-box-transition.ts:prepareStockBoxTransition` compares the
mounted bytes with the expected predecessor, including the Proxy, GitHub selection and defaults.
Mismatch or unsupported state produces no staged values. There is no conversion
or compatibility path for unsupported deployments.

The successor preserves unrelated Secret data and selects immutable startup
configuration. Output first sets API/Worker replicas to `1/0`, then `1/1`.
Unbind also accepts a verified API-only predecessor with zero Workers. Operator
checks must establish the live release and guards; offline comparisons cannot.

### 3. Rehearse the managed Pod shape

`tests/fixtures/render-stock-box-admission.ts:deployment` obtains the Compute
handoff from `stagedStockFixture` and renders the site's image and placement.
Enabling GitHub does not enroll credentials or change this model-only Pod.
Only the trusted launcher receives Pod UID, material and release projections.
The model-only baseline has no refresh projection.

`deploy/runtime/strands-box/admission/check.ts:main` submits dry-run Pods. Its
refresh-on-sibling case synthesizes both the refresh Secret projection and a
read-only mount on the sibling. Canned API responses verify response handling;
they do not prove Kubernetes admission enforcement.

## Debugging and Verification

Run `node --test tests/integration/profile-renderer.test.ts tests/conformance/strands-box-stock.test.ts`
with Helm installed. The profile cases load rendered configuration in OCC and
preview transitions with `--is-upgrade --kube-version 1.36.0`. They check stale
controllers, predecessor mismatch, zero-Worker recovery, and all three public
default selections both with and without GitHub setup.

The staged PostgreSQL GitHub suite feeds the production-rendered Installation
through the API and Worker. It checks model-only save/retry before enrollment,
reviewed Git/API permissions, public-default opt-out and withdrawal. Its
Kubernetes, Gateway and GitHub transports remain synthetic.

Inspect failed preflight diagnostics or the transition's refusal stage. Retain
the original capture on uncertainty. Live admission, model turns and recovery
remain separate installation proofs.

## Related docs

- [Installation profile rendering](installation-profile-rendering.md)
- [Stock Box installation](../guides/deploy/strands-box-installation.md)
- [Public Git defaults](../reference/repository-credentials/public-git-reads.md#select-the-default)

## Manual Notes

## Changelog

- 2026-12-22 22:50: Trace optional GitHub registration and rendered deployment proof in the accompanying changes. (authoring-run/d822d910-8907-4cb1-b2a0-5677812d79b4 - 645ec82b247a9fe46fa90e4441e7491a332f8ed7)

- 2026-12-22 22:15: Report missing validation dependencies without hiding loader faults. (authoring-run/cd632b74-2adc-4288-a981-cfca0a5b42c5 - 662042299a92b12be02f51e6be9e1cbd642d74f2)

- 2026-12-22 21:34: Trace explicit managed profiles and transition checks. (authoring-run/04c1febe-c997-49dc-bb2e-e1feb3268b8c - 807e303c6a021e7f08022bc3b80d17068788cd17)

- 2026-12-11 14:56: Trace managed Box GitHub settings. (authoring-run/a0a883ba-c0d6-437c-843e-9878031527b6 - 5bc2268cdcfd5f743dd5952b3d21f1963a741d2e)
