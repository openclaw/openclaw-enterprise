---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Freeze contracts and submit the RFC

- **Task:** 00
- **Delivery status:** Planned
- **Dependency:** Before Driver implementation; closes C0
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

Read `packages/occ/src/configured-harness.ts`, `packages/occ/src/agent-harness-topology.ts`, `packages/contracts/src/api/common.ts`, and `apps/controller/src/composition/production-harness.ts`. The current resolver admits only OpenClaw and Codex; `HarnessSettings` are Compute-owned nonsecret records. `harnessAuth` selects a Source also listed in `credentialSources`. Neither an arbitrary settings record nor a Source selection establishes a supported delivery path.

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

- `specs/rfcs/20261218-holmesgpt-harness.md`
- `specs/plans/20261218-holmesgpt-harness/00-contracts-and-rfc.md`

Consumes existing Harness selection, revision, Compute, Sandbox, TokenService, Credential Proxy, and gateway SDK contracts. Produces a submitted RFC, exact proposed settings schema and Source-binding rules, supported-combination table, and a protocol mapping with immutable source links. These are specifications until implemented.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Freeze `holmesgpt`, Dedicated execution, OpenAI API-key authentication, unchanged Codex default, and explicit development admission. Enumerate unsupported providers, login methods, Embedded execution, plugins, tools, and placement combinations.
2. Define the diagnostic target fields and Kubernetes Source binding after tracing their worker and Driver consumers. Record validation, same-OCC-Namespace ownership, snapshot contents, Source withdrawal, and retry semantics. Keep credential values out of API settings and revisions.
3. Verified source at the pinned commits: the SDK publishes `AgentHarnessV2.runAttempt` with `EmbeddedRunAttemptParamsV2`; its registered harness receives prepared prompt/model/tools and SDK-owned session lifecycle. The gateway OpenClaw transcript remains the compatibility layer. HolmesGPT `/api/chat` accepts `ask`, `conversation_history`, `model`, `stream`, and `conversation_id`; configured `HOLMES_API_KEY` enables `X-API-Key` or Bearer authentication. Its SSE formatter emits `ai_message`, `start_tool_calling`, `tool_calling_result`, `ai_answer_end`, `error`, `approval_required`, token-count, and history-compaction events. The successful terminal event returns `analysis` and updated `conversation_history`. Tool start includes `id`/`tool_name`; result includes `tool_call_id`/`tool_name`/`result`. The RFC records this mapping. Source inspection does not prove model/tool cancellation after disconnect; live disconnect qualification remains a C1 blocker.
4. Record answer delta, tool start/result and correlation, success, error, cancellation, and unexpected EOF mappings. Specify completed and interrupted history across reload and replacement. Unsupported mandatory behavior is a blocker, not a compatibility shim.
5. List every required Driver behavior change and its owner. Submit the RFC PR for human review under CONTRIBUTING.md, link its verified base/head, and record any explicit holds. Submission permits implementation alongside review; approval of this work package is not evidence of submission.

## Verification and expected results

Check each proposed field against its real producer and consumer. Exercise documentation checks only for this task. C0 requires the review URL, interface table, request/event examples tied to source, disjoint ownership, and recorded decisions. If protocol qualification remains open, C0 remains open.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Current feature references must continue to describe current support. Link planned changes to `docs/reference/harness-execution.md`, `docs/reference/drivers/compute.md`, and `docs/flows/harness-execution-topology.md`; do not promote the proposal into supported behavior.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Stop before Driver code if the RFC is unsubmitted or a required decision remains unresolved. Missing upstream capability requires a documented blocker and human approval before upstream work.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
