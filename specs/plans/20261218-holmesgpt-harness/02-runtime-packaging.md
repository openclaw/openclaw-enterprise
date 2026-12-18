---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Package the gateway plugin and HolmesGPT

- **Task:** 02
- **Delivery status:** Planned
- **Dependency:** After C0; parallel with 01; closes C1 jointly
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

Read `deploy/runtime/Dockerfile`, `deploy/runtime/openclaw-source.json`, and the local-dev image verification workflow. Reuse the pinned gateway source. HolmesGPT release tags are qualification candidates until immutable image provenance is verified.

Use [local-dev](../../../.agents/skills/local-dev/SKILL.md),
[test-audit](../../../.agents/skills/test-audit/SKILL.md), and
[enterprise-testing](../../../.agents/skills/enterprise-testing/SKILL.md).
Apply technical-writing to every documentation update. These instructions do not
replace repository authorization or the Driver RFC submission requirement.

The upstream baselines are OpenClaw
`bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca` and HolmesGPT 0.49.0 at
`9b3654e2c05f10637bf9bb7cee6883762ed59b8d`. Record the actual new head at handoff;
never silently rebase the evidence onto a different source revision.

## Writable files and interfaces

Only these paths are assigned to this task:

- `deploy/runtime/holmesgpt/`
- `tests/integration/holmesgpt-packaging.test.ts`
- `specs/plans/20261218-holmesgpt-harness/02-runtime-packaging.md`

Consumes the plugin artifact from 01 and the frozen server protocol/startup contract. Produces immutable runtime artifact metadata, a recipe for the unmodified server, entrypoint/startup probes, and the exact integration instructions for the coordinator-owned gateway Dockerfile and build matrix.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Verify release-to-commit identity, image origin, digest, architecture availability, and licensing for HolmesGPT 0.49.0. Record source and artifact identities separately; do not assume a tag is immutable.
2. Package unmodified HolmesGPT with a non-root user, read-only root filesystem, explicit writable directories and storage limits, and disabled unrelated toolsets, telemetry, background features, and credential discovery where supported. Qualify exact flags against the release.
3. Bundle task 01 through the existing gateway plugin mechanism. Hand the coordinator the minimal Dockerfile/build changes; do not change pinned OpenClaw or Codex versions to hide a missing SDK capability.
4. Add startup validation for private authenticated transport, model and Kubernetes configuration, trusted CA, disabled token automount, and required writable state. Distinguish liveness, readiness, and model proof.
5. Run the real gateway/server integration with 01. Complete native image verification for affected architectures and images through the existing workflow, recording unsupported architectures explicitly.

## Verification and expected results

Run the registered packaging integration and local-dev native image workflow. Prove non-root startup, permitted writes, denied writes, missing configuration failure, authenticated transport, and clean shutdown. C1 needs actual gateway/server results for RFC AC-2; a successful image build alone is insufficient.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Prepare setup, immutable pin, writable-state, and recovery details for the coordinator's owning Kubernetes Compute reference and testing guide. Supply actual entrypoint pointers for the Harness topology flow.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Stop on unverifiable image provenance, required dependency patches, missing architecture artifacts, or startup that depends on root or unrestricted writes. Do not publish runtime images without publication authorization.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
