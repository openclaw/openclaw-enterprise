---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Launch HolmesGPT through the Sandbox lifecycle

- **Task:** 07
- **Delivery status:** Planned
- **Dependency:** After C2 and managed contract freeze; coordinates with 06
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

Trace `apps/controller/src/drivers/sandbox/openshell/staged-harness.ts`, the selected Sandbox contract, and `docs/flows/openshell-managed-workload.md`. OpenShell owns Harness containment and storage; Compute retains gateway routing and identity.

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

- `apps/controller/src/drivers/sandbox/openshell/holmesgpt/`
- `tests/integration/holmesgpt-openshell.test.ts`
- `specs/plans/20261218-holmesgpt-harness/07-openshell-execution.md`

Consumes the C1 runtime and adapter plus the qualified policy/configuration interface from 06. Produces a HolmesGPT workload managed through the selected Sandbox's regular Agent lifecycle, with private authenticated transport and no direct usable credential projection.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Have the coordinator integrate admitted runtime capabilities and contract changes before starting the new path. Reject unsupported Sandbox selections and keep existing OpenClaw/Codex behavior.
2. Launch unmodified HolmesGPT using the selected Sandbox lifecycle and immutable artifacts. Preserve non-root execution, explicit writable state, process isolation, and default-deny networking.
3. Connect the existing gateway adapter through private authenticated transport. Inject only placeholders and trusted CA material from 06. Remove phase-one credential files/environment projection from managed execution and disable automatic token mounting and discovery fallbacks.
4. Exercise startup readiness, dependency failure, stop, retry after partial startup, completed and interrupted replacement, and cleanup through normal Agent operations. Ensure retained gateway history survives completed-turn Harness replacement.
5. Coordinate shared Compute/Sandbox preparation changes through the coordinator. Keep the protected request policy implementation with 06 and do not duplicate policy decisions in the launcher.

## Verification and expected results

Run the registered integration with real OpenShell and supported Kubernetes/PostgreSQL dependencies. Verify networking, filesystem, and process containment; inspect environment, config, mounts, readable files, and exposed output for both usable credentials without logging values. Repeat real gateway/server chat. Mocked Sandbox success is not containment proof.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Coordinator updates `docs/reference/drivers/openshell-sandbox/harness-providers.md`, Kubernetes/OpenShell Compute reference, `docs/flows/openshell-managed-workload.md`, and operator setup. Name experimental or unverified boundaries explicitly.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Stop if launch requires direct key/token projection, non-private transport, containment bypass, or unsubmitted Driver behavior. Preserve the development path while managed qualification is incomplete.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
