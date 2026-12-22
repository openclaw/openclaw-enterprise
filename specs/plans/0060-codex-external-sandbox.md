---
rfc: ../rfcs/20261222-codex-external-sandbox.md
---

# Use Codex external sandboxing for dedicated Agents in OpenShell and Strands Box

- **ID:** TASK-0060
- **Delivery status:** Planned
- **Owner:** Sandbox Drivers and Gateway runtime
- **Authority:** [External sandbox RFC](../rfcs/20261222-codex-external-sandbox.md)
- **Source baseline:** `5479b6e6ea207f233c3b01b3362daa3457b247b3`, Codex 0.164.0

## Outcome and scope

Dedicated Codex Agents run shell tools inside OpenShell and Strands Box with
provider-enforced isolation, confirmed external policy and unchanged approval
requirements. Follow the RFC's scope and acceptance criteria. Preserve native
Codex sandboxing, other Harnesses and local development overrides.

## Contract and source touchpoints

Submit the Driver contract RFC for human review before coding. Replace
`codexPermissionProfile` with `codexSandbox` in
[SandboxHarnessEndpoint](../../packages/contracts/src/drivers/sandbox/index.ts).
OpenShell and Strands Box produce the selection; Kubernetes Compute projects it
only to the matching Gateway. The existing Gateway client owns confirmation.

## Implementation

1. Set read-only thread setup and the user reviewer in both Drivers. Preserve
   the effective approval policy and existing proxy removal. Update
   [first Agent setup](../../scripts/first-agent-model.ts) and the
   [quickstart configuration](../../docs/snippets/openshell-quickstart/codex-configuration.jq).
2. Update [OpenShell readiness](../../apps/controller/src/backends/openshell/service-transport.ts)
   to remove full-access mode and profile requirements. Keep authentication,
   malformed-response and reviewer checks. Reject restrictions that forbid
   read-only setup; serving status does not establish turn authorization.
3. Replace the provider branch of the
   [Gateway patch](../../deploy/runtime/openclaw-codex-full-access-profile.patch).
   Rename the patch and update the Dockerfile reference and checksum together.
   Enable the experimental API, serialize and confirm settings updates, pass the
   external policy on every turn, and retire uncertain connections. Verify fresh
   and loaded resume, fork, side questions and explicit override conflicts.
   Preserve native named-profile checks and never fall back to full access.
4. Update the [permission diagnostic](../../tests/helpers/openshell-permission-diagnostic.ts),
   [Kubernetes probes](../../tests/helpers/openshell-kubernetes-real.mjs), packaged
   runtime checks and real Agent integration coverage. Independent command probes
   pass the external policy explicitly.
5. Update Driver references, provisioning flow, diagnostic guide, runtime
   documentation and affected environment-variable inventory. Ship matching
   controller and Gateway images. Existing Agents require normal revision
   creation; old revisions stay immutable. Stop a failed rollout and explicitly
   restore the previous matched release. Shared deployment and merge are outside
   this task's authorization.

## Verification

Use the supported Agent deployment and chat workflow with a packaged Gateway,
pinned Codex, valid credentials and each real provider. Capture policy fields
and outcomes without prompts, credentials or raw errors.

| Required outcome | Real check and prerequisites | Result or remaining proof |
| --- | --- | --- |
| AC-1: tools and lifecycle | Extend `openshell-private-model-codex-real.test.ts` and `strands-stock-model-real.test.ts`; write and independently read unique markers before and after fresh-process resume, and check loaded resume, fork and side questions. | Pending |
| AC-2: provider isolation and approval | Real forbidden write and destination, denied action with no side effect, approved action, and each credential delivery mode. | Pending |
| AC-3: no unconfirmed turn | Real Gateway client with refused requirements, stale/wrong-thread events, missing notification, changed reviewer, disconnect and unsupported RPC; observe zero affected turns. | Pending |
| AC-4: unchanged native behavior | Native workspace-write and named proxy cases, forged marker and conflicting override rejection, no override on the OpenClaw worker. | Pending |

## Delivery record

On 2026-12-22 UTC, a prior direct trial used stock Codex 0.164.0 over stdio
inside OpenShell 0.1.11 on Docker. Workspace-write failed at Bubblewrap namespace
creation. External policy allowed two model-driven workspace writes, including
one after restart. Resume initially returned `readOnly`. The supervisor denied
outbound traffic to `example.com:443`. That trial exercised no approval request
and did not cover the OCE Gateway, Kubernetes or Strands Box. These are reported
prior results, not acceptance evidence from this implementation.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- [2026-12-22 02:04 UTC] Planned provider selection, policy verification and rollout after the OpenShell trial (01a27b9a-5fb9-7e70-a32b-efd3abffb574 - 5479b6e6ea).
