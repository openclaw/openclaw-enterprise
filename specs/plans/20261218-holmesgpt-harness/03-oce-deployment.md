---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Connect the regular Agent deployment lifecycle

- **Task:** 03
- **Delivery status:** Planned
- **Dependency:** After C1; prerequisite for 04 integration and 05
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

Trace Configuration save through `packages/occ/src/configured-harness.ts`, deployment admission, revision creation, worker provisioning, and `apps/controller/src/drivers/compute/kubernetes/index.ts`. Read `packages/occ/src/agent-credential-delivery.ts` and the Source lifecycle flow before changing delivery.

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

- `apps/controller/src/drivers/compute/kubernetes/holmesgpt/`
- `tests/integration/holmesgpt-deployment.test.ts`
- `specs/plans/20261218-holmesgpt-harness/03-oce-deployment.md`

Consumes the C0 schema, C1 runtime and plugin configuration, existing Source authority, and existing Agent lifecycle. Produces Kubernetes-specific manifests and preparation through Compute, exact namespace RBAC instructions, and integration evidence. The coordinator owns shared admission/contracts/composition files.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Have the coordinator integrate selection, capability reporting, settings admission, API schema, revision snapshot, and auth restrictions through the owning contracts. Compare unsupported Compute and Sandbox implementations using the same request.
2. Implement Compute-owned preparation for the private gateway endpoint and separate HolmesGPT workload, identities, restricted credential projection, readiness, resource limits, and default-deny policies. Disable automatic service-account token mounting. Recheck both Sources before effects and clean partial startup.
3. Freeze the diagnostic Role from observed v1 tool requests: namespaced Pod reads and logs, events, and required workload status. Record API groups, resources, subresources, and verbs explicitly. Exclude Secrets, exec, attach, mutation verbs, cluster reads, and other namespaces. The operator provisions this authority; selecting a target never creates a broader grant.
4. Exercise stop, failure, retry, completed-turn replacement, interrupted-turn replacement, credential withdrawal, and owned-resource cleanup through regular Agent operations. Keep attribution and existing audit semantics.
5. Extend the existing real Agent workflow in `tests/integration/qa-matrix-real.test.mjs` through the coordinator. Preserve CI fixture ownership and teardown. Add API rejection coverage for forged unsupported combinations.

## Verification and expected results

Run the registered deployment integration with real PostgreSQL roles and enforcing disposable k3d prerequisites. Use API routes and server-owned scope. Prove snapshot stability, private transport, denied ingress/egress, invalid Sources, readiness failure, stop, replacement, and cleanup. Verify actual Kubernetes reads and explicit 403 denials with the selected identity. Fixtures do not prove model execution.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Coordinator updates `docs/reference/harness-execution.md`, `docs/reference/agents/deployment.md`, Kubernetes Compute credential pages, `docs/flows/harness-execution-topology.md`, and Source delivery flow. Add an operator diagnostic setup procedure beside the supported deployment guide. Regenerate API and affected cheat sheets from their owners.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Stop if credential delivery needs an unsubmitted Driver contract, RBAC requires cluster-wide access, a namespace setting becomes authorization, or shared files lack coordinator integration. No controller identity fallback.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
