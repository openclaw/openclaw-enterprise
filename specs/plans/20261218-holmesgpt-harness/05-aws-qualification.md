---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Qualify development deployment on AWS

- **Task:** 05
- **Delivery status:** Planned
- **Dependency:** After 03 and 04; closes C2
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

Use the existing AWS demo host through the `aws-oce-devbox` skill and `agent-remote-dev` host selection. Preserve the current demo, unrelated tasks, default kubeconfig, and active context. Do not provision a second host or network. Record runtime and cluster identities privately; publish only sanitized evidence.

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

- `tests/integration/holmesgpt-qualification.test.ts`
- `docs/testing/holmesgpt.md`
- `specs/plans/20261218-holmesgpt-harness/05-aws-qualification.md`

Consumes integrated Console, API, worker, digest-pinned runtime, operator-provisioned diagnostic Role, authorized model key and restricted Kubernetes Source. Produces live development evidence and CI coverage instructions for the coordinator.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Confirm the selected existing host, Installation, diagnostic namespace, deployed revision, immutable images, credentials, and enforcing networking. Use an isolated task worktree. Scope all faulty workloads and cleanup to run-owned resources.
2. Enable the supported browser-chat path through existing routing and authentication, using trusted HTTPS. Verify the browser can open chat and that an unauthorized caller cannot. Keep development API bindings on loopback.
3. Create real disposable failures such as a bad image and a crash with useful logs. Deploy via OpenAI → HolmesGPT in the normal Console with Dedicated execution and development consent. Ask for diagnosis, observe streamed tools and answer, then ask a follow-up.
4. Using the actual diagnostic identity, prove allowed Pod/log/event/workload reads, denied Secret reads, denied exec, denied mutations, and denied cross-namespace reads. Exercise invalid credentials, unavailable server, stop, replacement, reload, and interrupted turns without automatic replay.
5. Capture final desktop screenshots and an interaction video. Upload native GitHub attachments when a PR exists; verify playback. Send the coordinator exact CI scenario registration and preserve the existing opt-in and credential boundaries. Remove only run-owned diagnostic fixtures.

## Verification and expected results

Extend `tests/integration/qa-matrix-real.test.mjs` through its normal Agent caller, register coverage and selectors using local-dev, and run selected cases without skips. Run a disposable enforcing k3d proof before using the existing demo. Genuine AWS chat/model evidence is separate from fixtures. C2 requires every AC-3 outcome and final UI media, including a follow-up and cleanup results.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Own `docs/testing/holmesgpt.md` for prerequisites, real-runtime procedure, recovery, and proof limits. Coordinator registers navigation and links from Kubernetes testing; operator procedures remain in the deployment guide and current behavior in references.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Stop on missing authorized model credentials, missing enforcing policies, unsafe RBAC, untrusted browser TLS, or unavailable real runtime. Report gaps; never replace the runtime with a fake or call skipped cases passed.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
