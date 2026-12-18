---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Add HolmesGPT to the existing Harness dropdown

- **Task:** 04
- **Delivery status:** Planned
- **Dependency:** After C0 contract freeze; integrate after 03
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

The exact existing control is `select#agent-harness` in `apps/controller/src/console/agents/create.mts`. It currently adds Codex then OpenClaw. Reuse model selection and Source controls; do not introduce a parallel Agent creation page.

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

- `apps/controller/src/console/agents/create.mts`
- `apps/controller/src/console/agents/harness-auth.mts`
- `scripts/console-storybook/pages-agents.stories.ts`
- `scripts/console-storybook/holmesgpt-workflow.md`
- `specs/plans/20261218-holmesgpt-harness/04-console-selection.md`

Consumes admitted capability reporting and the C0 settings/auth contract. Produces a selectable HolmesGPT option, Dedicated mode, diagnostic settings, clear incompatible-option explanations, and updated stories/scenarios. API admission remains authoritative.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Read `console-ui` and `pr-walkthrough` in addition to the common skills. Add HolmesGPT for OpenAI while retaining Codex as the initial default. Respect unavailable or unsupported Installation capabilities.
2. Force Dedicated execution and API-key-compatible Source choices for HolmesGPT. Present the diagnostic namespace and restricted Kubernetes Source using the frozen contract. Explain operator-provisioned authority and development consent beside deployment.
3. Handle switching providers/Harnesses, stale values, unreadable Sources, missing credentials, loading, server validation errors, and permission-denied states. Do not silently select another Source or weaken admission.
4. Update existing Agent stories and browser scenarios. Coordinate any additional detail-page, fixture, scenario, or common model-selector writes before editing shared paths.
5. Rebuild Storybook from the changed source, inspect desktop previews, and walk the controls. Capture before/after screenshots and a short interaction recording outside the checkout. Add phone proof for responsive changes.

## Verification and expected results

Run selected Console browser checks, lint, typecheck, format, and workspace checks. Stories must exercise successful selection, switching away and back, Dedicated enforcement, missing model/Source, loading/error, and denied permission. Verify the direct API rejects the incompatible requests too. Storybook is simulated UI proof; actual deployment and model turns belong to 05.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Supply user-facing steps for the coordinator's `docs/guides/deploy/deploy-first-agent.md` update and source pointers for Console flow documentation. Use current UI labels, not packaging internals.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Stop if required UI states cannot be represented through supported contracts. Missing final screenshots/video or native GitHub attachments block UI merge. Record story names, tested revision, environment, media links, and proof limits.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
