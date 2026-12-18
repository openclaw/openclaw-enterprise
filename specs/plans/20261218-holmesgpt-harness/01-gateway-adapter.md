---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Implement the gateway Harness plugin

- **Task:** 01
- **Delivery status:** Planned
- **Dependency:** After C0; joins task 02 at C1
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

Read the C0 mapping, `deploy/runtime/managed-mcp-policy/` for plugin packaging conventions, and `apps/controller/src/http/agent-chat.ts` for the actual chat caller. The published SDK at the pinned commit is the plugin boundary; OCC HTTP is not a replacement Harness transport.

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

- `deploy/runtime/holmesgpt-plugin/`
- `tests/integration/holmesgpt-adapter.test.ts`
- `specs/plans/20261218-holmesgpt-harness/01-gateway-adapter.md`

Consumes the frozen Harness SDK inputs, private endpoint/authentication configuration from Compute, HolmesGPT stream protocol, and gateway session persistence. Produces an OCE-owned plugin with correlated events and terminal outcomes. Task 02 bundles it; task 03 supplies endpoint and credential material.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Create the plugin manifest and SDK registration under the owned directory. Validate required endpoint and authentication settings at startup and reject unsupported options.
2. Build an authenticated HolmesGPT request from the prepared turn and gateway-owned history. Keep the selected model and diagnostic target fixed to the admitted revision. Disable arbitrary toolset selection and endpoint overrides from chat text.
3. Translate the qualified stream incrementally with tool-call correlation. Preserve ordering and backpressure. Fail malformed frames, authentication errors, and truncated streams; do not turn partial output into a successful final answer.
4. Propagate cancellation and deadlines using supported upstream interfaces. Prevent duplicate terminal events and automatic replay. Persist completed history through the SDK and record interrupted state through its supported lifecycle.
5. Integrate with task 02 using a real gateway and real HolmesGPT server before declaring C1. Supply the coordinator with startup configuration and event mapping changes.

## Verification and expected results

Run `node --test tests/integration/holmesgpt-adapter.test.ts` once registered. Prove answer streaming, tool correlation, follow-up after reload and completed-turn replacement, session isolation, cancellation, invalid auth, malformed data, and unexpected EOF. Fault injection may corrupt the real transport; a hand-written fake server cannot prove real protocol compatibility. A real model turn is a separately identified credentialed check.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Supply a source trace for the coordinator's update to `docs/flows/agent-http-chat.md`, `docs/reference/agent-http-chat.md`, and `docs/guides/agent-http-chat.md`. The coordinator writes shared pages after integration.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Stop for missing SDK history/cancellation support, required upstream patches, or incompatible HolmesGPT terminal behavior. Never replace gateway persistence with plugin-owned session files.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
