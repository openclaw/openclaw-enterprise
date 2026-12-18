---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Qualify the managed investigation workflow

- **Task:** 08
- **Delivery status:** Planned
- **Dependency:** After 06 and 07; closes C3
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

Read the C2 evidence and both managed task handoffs. Use the existing AWS host and authorized disposable workloads. Managed source custody, request admission, containment, live model behavior, and Console proof are separate claims.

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

- `tests/integration/holmesgpt-managed-qualification.test.ts`
- `specs/plans/20261218-holmesgpt-harness/08-managed-qualification.md`

Consumes the installed OpenShell lifecycle, protected policies for both Sources, and regular Console workflow. Produces C3 evidence, denial and recovery results, and a precise support/verification-limit handoff.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Repeat the failing-workload investigation and follow-up through Open chat inside the real OpenShell workload. Record exact OCE, SDK, HolmesGPT, OpenShell, and image identities.
2. Check workload environment, configuration, accessible files, processes where readable, and exposed outputs for real key/token material using secret-safe comparisons. Require placeholders and trusted CA only. Verify automatic token mounts and ambient discovery are absent.
3. Issue independent permitted and denied requests to OpenAI and Kubernetes. Verify disallowed destinations, namespace escapes, Secrets, exec, mutations, and direct-network bypass remain denied regardless of prompt instructions.
4. Withdraw each Source independently during and between turns; verify new requests stop and required workload retirement occurs. Recover each Source through supported lifecycle operations and prove authorized use resumes without stale grants.
5. Repeat stop, replacement, interruption, and history checks. Capture final screenshots/video and verify native PR attachments. Remove run-owned fixtures and report cleanup. Coordinator updates RFC implementation status, index totals, and current references only from actual results.

## Verification and expected results

Run registered real Agent workflow cases with enforcing cluster networking and real Proxy/TokenService/OpenShell. Required cases must pass without skips. C3 requires every AC-4 condition plus updated media and documented failure/recovery. A model diagnosis or a credential grep alone does not prove the complete boundary.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Provide results for the coordinator's `docs/testing/holmesgpt.md` update, protected-delivery operator guide, owning Source flow, and Sandbox reference. Distinguish development support from managed support and unresolved qualification.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Keep C3 incomplete and development consent required if infrastructure, upstream capabilities, native evidence, or final media is missing. Never publish credential values or remove the development requirement based on fixture success.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
