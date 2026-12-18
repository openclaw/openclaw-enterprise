---
rfc: ../../rfcs/20261218-holmesgpt-harness.md
---

# Protect model and Kubernetes credentials

- **Task:** 06
- **Delivery status:** Planned
- **Dependency:** Starts only after C2; contracts before code
- **Source baseline:** `d34106e374bead748d7afc2f0b09d0c41699e1eb`
- **Coordinator:** [Execution and shared ownership](index.md)

## Required context

Read `docs/design/credential-proxy-architecture.md`, `docs/reference/drivers/credential-proxy.md`, the TokenService contract, and the implemented OpenShell delivery path. C2 must be complete; do not use managed work to bypass development qualification.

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

- `apps/controller/src/drivers/credential-proxy/openshell/holmesgpt/`
- `apps/controller/src/drivers/token-service/openshell/holmesgpt/`
- `tests/integration/holmesgpt-managed-policy.test.ts`
- `specs/plans/20261218-holmesgpt-harness/06-managed-credential-policy.md`

Consumes two independently authorized Sources, the C2 observed request inventory, and selected Driver contracts. Produces admitted protected request policies and placeholder/CA configuration for task 07. It does not produce usable credentials for workload projection.

Read other paths as needed. Request coordinator integration for changes outside
this list. New path names are planned artifacts, not claims that modules exist.
Concurrent tasks must keep disjoint writable paths.

## Implementation

1. Compare both request classes against existing Proxy and TokenService contracts. Submit additional required contract changes as an RFC revision or linked RFC before implementation, and record any review hold.
2. Define exact OpenAI destination, protocol, methods, and paths from the selected real model requests. Define Kubernetes destination and namespace-restricted read paths separately. Preserve independent authority for network permission and credential release.
3. Qualify unmodified clients with placeholders, trusted CA material, verified upstream TLS, and proxy injection. Deny redirect escapes, disallowed hosts, unsupported methods, encoded namespace/path bypasses, and direct egress. Disable every observed credential-discovery fallback.
4. Implement policy generation and enforcement inside the owning Drivers. Reuse shared admission and lifecycle contracts; coordinator integrates public interfaces. Never move vendor policy into OCC core.
5. Exercise independent Source withdrawal, update, recovery, and required retirement. Ensure a Kubernetes grant cannot release the OpenAI key and an OpenAI grant cannot release the Kubernetes token.

## Verification and expected results

Run the registered managed-policy integration against the real selected Proxy, TokenService, and unmodified client path. Issue permitted and denied requests independently of model instructions, including alternate authorities and redirect/path variations. Inspect workload-readable surfaces without printing secrets. Fake injection cannot establish protected delivery.

New runtime coverage must use the regular Agent workflow and relevant real
dependencies. Register new `*.test.ts` files in the existing CI lane through the
coordinator. Do not claim mock or protocol-fixture results as live runtime proof.
Run applicable lint, typecheck, formatting, workspace and documentation checks.
For documentation-only work, run documentation checks and no product tests.

## Documentation ownership

Coordinator updates Credential Proxy and TokenService references, `docs/reference/credential-sources/openshell.md`, and the owning credential Source flow. Update environment/permission cheat sheets only for changed supported inventory.

## Acceptance and review checkpoint

- [ ] Required input checkpoint and submitted contract evidence are linked.
- [ ] Produced interfaces match their actual consumers, including failure paths.
- [ ] Selected real checks pass; failures, skips, and unavailable prerequisites are recorded.
- [ ] Owning references, guides, flows, and affected cheat sheets are updated with implementation.
- [ ] Shared changes are integrated by the coordinator; writable paths do not overlap.
- [ ] Review checks the RFC criteria, authorization, retries, interruption, and cleanup.

## Stop conditions

Stop if either client requires a usable key/token inside the workload, upstream patches, insecure CA validation, or unenforceable per-request restrictions. Keep development-mode requirement and C3 incomplete. Human approval is required before upstream work.

## Handoff evidence

Not implemented. Record commit/base/head, interface changes, exact commands,
results and proof limits, dependency/artifact identities, current documentation
links, and remaining blockers here. Keep credentials and PR media outside the
checkout. Send integration instructions to the coordinator before the next task
starts; a checkbox without evidence does not close a checkpoint.
