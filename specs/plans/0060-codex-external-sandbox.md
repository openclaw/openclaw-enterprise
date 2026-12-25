---
rfc: ../rfcs/20261222-codex-external-sandbox.md
---

# Use Codex external sandboxing for dedicated Agents in OpenShell and Strands Box

- **ID:** TASK-0060
- **Delivery status:** In progress
- **Owner:** Sandbox Drivers and Gateway runtime
- **Authority:** [External sandbox RFC](../rfcs/20261222-codex-external-sandbox.md)
- **Source baseline:** `5479b6e6ea207f233c3b01b3362daa3457b247b3`, Codex 0.164.0

## Outcome and scope

Dedicated Codex Agents run shell tools inside OpenShell and Strands Box with
provider-enforced isolation, confirmed external policy and unchanged approval
requirements. Follow the RFC's scope and acceptance criteria. Preserve native
Codex sandboxing, other Harnesses and local development overrides.

## Contract and source touchpoints

The Driver contract RFC was submitted in [PR #9022](https://github.com/openclaw/openclaw-enterprise/pull/9022) before coding. Replace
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
   [Gateway patch](../../deploy/runtime/openclaw-codex-provider-sandbox.patch).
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

| Required outcome                      | Real check and prerequisites                                                                                                                                                                                                     | Result or remaining proof                                                          |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| AC-1: tools and lifecycle             | Extend `openshell-private-model-codex-real.test.ts` and `strands-stock-model-real.test.ts`; write and independently read unique markers before and after fresh-process resume, and check loaded resume, fork and side questions. | Pending                                                                            |
| AC-2: provider isolation and approval | Real forbidden write and destination, denied action with no side effect, approved action, and each credential delivery mode.                                                                                                     | Packaged approval routing passed; real-provider isolation and effects pending.     |
| AC-3: no unconfirmed turn             | Real Gateway client with refused requirements, stale/wrong-thread events, missing notification, changed reviewer, disconnect and unsupported RPC; observe zero affected turns.                                                   | Packaged guard and managed-refusal checks passed; see delivery record.             |
| AC-4: unchanged native behavior       | Native workspace-write and named proxy cases, forged marker and conflicting override rejection, no override on the OpenClaw worker.                                                                                              | Native policy, rejection and approval checks passed; live workflow parity pending. |

## Delivery record

[PR #9022](https://github.com/openclaw/openclaw-enterprise/pull/9022) submitted the
RFC at `7dbf570c9` before implementation. The same PR contains the endpoint
contract, Driver configuration, Compute admission and environment projection,
Gateway confirmation guard, diagnostics and current documentation.

The Gateway binds external selection to Compute's WebSocket endpoint, includes
the selection in its client cache key, preserves a fork's parent confirmation
and validates returned thread IDs. Transport defaults do not re-resolve the
provider policy from an empty plugin configuration. A requirements read drains pre-update notifications. Loaded external
resume first confirms read-only, then external policy, because Codex 0.164.0
suppresses unchanged-settings notifications. Updates serialize per thread.

### Checks on 2026-12-22

- Focused Driver, first-Agent and diagnostic integration: **93 passed, no skips**.
  After adding the notification barrier, the diagnostic rerun passed **44 checks**.
- Provider, readiness, startup and runtime-asset checks: **229 passed, one skipped**.
  The skipped native workspace initializer requires a selected candidate runtime image.
- The candidate guard module ran with the installed runtime's real Codex 0.164.0
  transport: external-policy confirmation and an independent command write/read
  passed. Managed read-only requirements refused external policy and no input
  was admitted. **14 controlled transport scenarios passed**, including loaded
  resume, parent-after-fork input, wrong IDs, stale/late events, disconnect,
  unsupported RPC, policy change and stricter request policy.
  This is module/transport proof, not the complete candidate Gateway or provider proof.
- Typecheck, lint, formatting, workspace isolation, documentation length/link
  checks and test registration checks passed. The complete Sandbox contract stays
  together below 2,500 words because its methods share one lifecycle and trust boundary.
- The Docker source stage verified the pinned archive and applied the patch
  with TLS verification enabled. The local full runtime build stopped because
  the configured registry returned 404 for pinned `@openclaw/crabline@0.2.4`.
  The CI artifact below subsequently enabled packaged verification without
  changing registries.

### Fixture correction and packaged verification

[CI run 50957539758](https://github.com/openclaw/openclaw-enterprise/actions/runs/50957539758)
built the ordinary runtime successfully. Artifact `17504497646` has ZIP digest
`89046000dfc318c75d04f0a464326c6efb1893a77698b195a563b7d3603f82f6`.
Its receipt records merge commit `d7986f0dfa10bd6026c164eb8d819966e4b73a04`,
whose PR parent is `7634afa78800108db0b8a6245915fd92c9bd13da`. The other
parent adds CI/documentation changes; runtime source files match the PR.

The archive, OCI index, manifest, configuration and layer digests were verified
before a local debugging import. Loaded configuration and layer IDs matched the
receipt. The image reference is
`sha256:ae554724593b395c71d831d25706b77e8b5312c8003981da8aa11d24672a7c4f`.
No workflow identity was fabricated and no shared tag or credential was used.
This local import is not same-workflow or release qualification.

- Corrected native profile requests omit `sandbox`; real Codex 0.164.0
  reproduces the combined-selector protocol refusal and passes the restored
  managed-fallback and exact redaction checks.
- The complete packaged policy probe passes, including configuration resolution,
  exported fixture functions, matching/conflicting policy comparisons and
  provider confirmation. Historical qualification also passes on the supported
  Codex 0.163.0-alpha.2 image for controller `54bfa7fc1b99e362450beb5f9211e164991fa7b4`.
- Packaged Gateway approval routing passes for both native full access and provider
  external policy. The provider case confirms thread settings before its explicit
  turn policy; both cases retain the exact reviewer verdict. The Codex peer is
  controlled, so this proves the Gateway approval bridge, not provider execution.
- The affected controller and probe files pass **143 tests**. The connected-egress
  rerun passes **65 tests**, including requirements/update refusal diagnostics.
  Exact native failure fields and message counts include the new setup exchange.
- The unchanged k3d sibling-drain case passed its initial local run and three
  focused repeats. Its earlier CI `3 !== 2` failure was not reproduced; its
  assertion remains unchanged.

### Remaining qualification

Packaged policy and approval checks pass as recorded above. Both real-provider
workflows remain unrun against candidate images. OpenShell coverage now checks shell-written markers
and a retained conversation after normal Stop/deploy with a new Harness Pod.
Strands coverage checks workspace writes through the supported chat and file API,
then restores the existing file. Strands fresh-process resume, real forks and
side questions, approval deny/allow effects, forbidden writes/destinations,
credential delivery modes, and absence of nested Bubblewrap still need qualification.
Do not release either provider based on the isolated guard check.
Both-architecture native image checks, publication and deployment are pending;
this task authorizes no merge or shared deployment.

### Prior experiment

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
