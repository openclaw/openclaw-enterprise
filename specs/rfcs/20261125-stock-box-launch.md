---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Run a dedicated Codex Agent on released Strands Box

- **ID:** RFC-20261125-stock-box-launch
- **Created:** 2026-11-25
- **Last updated:** 2026-11-29
- **RFC PR:** [#7370](https://github.com/openclaw/openclaw-enterprise/pull/7370)
- **Implementation:** [Dedicated key #7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) · [Managed Source #7382](https://github.com/openclaw/openclaw-enterprise/pull/7382)
- **Related:** [Protected execution #6505](https://github.com/openclaw/openclaw-enterprise/pull/6505) ([implementation plan](https://github.com/openclaw/openclaw-enterprise/blob/e914420d1a9acec7a744c7033be108b2453944a4/specs/plans/20261118-strands-box.md)) · [Pluggable delivery #7209](https://github.com/openclaw/openclaw-enterprise/pull/7209) · [Credential Design 1.0](20261124-credential-design-1-0/index.md)

## Summary

On a dedicated installation, let one Kubernetes tenant use a pinned release of
the Box launcher. A saved Codex Agent can answer a turn without seeing its OpenAI key.
Every process in the Agent may use the approved route.

## Motivation

The [current driver](../../docs/reference/drivers/strands-box.md) needs a
[container receiver](https://github.com/strands-agents/box/pull/482) absent
from Box 0.3.1 and 0.3.3. The released launcher starts its own child. To isolate it,
Box needs unmasked procfs, which Kubernetes Restricted admission denies.

## Proposal

Set `kubernetes.stockLauncher.namespace` in the Strands Box Sandbox
configuration to the exact tenant name. Refuse other tenants. Omit the option
to keep the receiver and credential defaults. The option replaces the separate
[preview flag](https://github.com/openclaw/openclaw-enterprise/pull/6948)
for this tenant. Reject aliases, managed plugins, standalone search, Git,
additional credential grants, executable rules and conflicting routes.

```mermaid
flowchart LR
    Worker -. installs policy and key reference .-> Box
    Agent -. request with placeholder .-> Box
    Box -. authorized request with key .-> OpenAI
```

Box gives the workload a fresh placeholder per execution. It substitutes
the key only on HTTPS `POST api.openai.com/v1/responses` with a valid
placeholder. The workload chooses the model, tools and request body. Limit
provider permissions and spending. Revoke previously readable keys.

### Launch and retirement

For a **dedicated key**, select API key login. Only the trusted launcher
receives the key from the revision Secret. Box waits for the Worker to pin
the listener certificate in an immutable receipt for this Pod. Keep listener
and workspace credentials separate from model access.

For a **managed Source**, set `kubernetes.stockLauncher.agentGrants` to one
entry `{ agentId, sourceId, profile: "openai-responses" }`. Allow the
endpoint at installation scope. Refuse unlisted Agents and conflicting grants.
Never fall back to a dedicated key.

Authenticate the idle Pod before resolving the static Source. The launcher
reports its fresh challenge, policy and credential version over the pinned
channel. Worker rechecks both deployer and Agent permissions. Compute releases
only that launch. A replacement cannot reuse the release or request a new copy.

In either mode, supervisor loss ends the child. A replacement cannot start
Box, but its trusted launcher can mount the Secret until retirement. Revoke
at the provider to end access immediately. Stop under the original Driver
registrations before rotating a key or changing modes. Confirm retirement
before admitting a fresh revision.

For a required model Source, pending withdrawal blocks new OCC HTTP chats
across providers. Running work may continue until Stop. Credential Proxy
must account for remaining copies and preserve peer bindings. Keep withdrawal
pending if retirement is uncertain.

### Kubernetes admission

Keep tenant labels Restricted. Install a cluster-wide validating policy and
deny binding before exempting the `oce-strands-box` RuntimeClass from Pod
Security. Remove the exemption first at teardown. It skips **all** Pod
Security checks. The guard must enforce the remaining Restricted controls,
pin the namespace, image and launcher, and cover updates and ephemeral
containers. Losing the binding removes that protection. Restrict guard edits,
class selection, Pod and Secret writes, exec and debug access.

Only Box requests unmasked procfs. Require private user and process namespaces,
enforced AppArmor and local seccomp. Refuse launch without those profiles.
Mask sensitive procfs entries with empty mounts in the workload's private
mount namespace. Assume no Harness sandbox.

## Interface changes

### APIs

No new operations. New HTTP chats return 503 while withdrawal of a required
model Source is pending. Optional withdrawals preserve chat.

### IAM

No changes.

### Database entities

[Migration 0101](https://github.com/openclaw/openclaw-enterprise/pull/7382)
extends two deployment policy validators to accept Agent subjects. Existing
executable rules retain their meaning. Require migration review, matching
migrators and upgraded API and Worker readers before enabling grants.

### Driver contracts

Pin the launcher and credential mode to the revision. Dedicated keys use
ordinary admission. Managed Sources add an explicit Agent subject to both
Sandbox network rules and Credential Proxy injection rules. TokenService
retains custody of the Source. Box enforces the two policies on the same
egress path.

## Simplifications

Keeping the receiver avoids the admission exception but requires an unreleased
build. Reusing Box placeholders and HTTP policy avoids a separate model relay.

## Acceptance Criteria

Use an isolated ARM64 Helm installation and a saved Agent with the permissions
above. Capture runtime evidence for each outcome.

- **AC-1 · Inference.** Complete a chat turn in each mode. Confirm provider
  authentication and verify the child receives only the placeholder.
- **AC-2 · Isolation.** Verify route denial, enforced profiles and child exit
  on supervisor loss. Compare sensitive paths in the workload and its child
  with a Restricted Pod on the same node.
- **AC-3 · Admission and retirement.** Deny unauthorized class use and other
  departures from Restricted. Confirm Stop removes the route and existing
  receiver installations retain their defaults.
- **AC-4 · Managed Source.** Refuse unapproved Agents, Sources and routes.
  Exercise held launch, replacement, rotation and withdrawal. Reject stale
  versions. Confirm retirement removes the execution and its copy.

## Delivery and verification

Earlier builds of both implementation branches ran Box **0.3.1** against a
controlled TLS provider. PR #7373 pins the dedicated launcher to **0.3.3**. Repeat
the installed isolation, inference and retirement checks on that release.
Live OpenAI inference, production upgrades and other node images remain
unverified.

- [#7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) (AC-1–3)
  completed a turn with Worker stopped, blocked replacement, checked 17
  kernel paths and denied 13 altered Pod requests. Receiver adoption used
  in-memory transport.
- [#7382](https://github.com/openclaw/openclaw-enterprise/pull/7382) (AC-1, AC-4)
  completed two turns after rotation. Withdrawal blocked new HTTP chat and
  Stop removed the copy. Stale release and replacement checks used simulated
  Kubernetes objects.

Box [0.3.3](https://github.com/strands-agents/box/releases/tag/v0.3.3)
shipped [expiring credsd token renewal](https://github.com/strands-agents/box/pull/735).
[Background refresh and retry backoff](https://github.com/strands-agents/box/pull/751)
merged afterward. Neither change was in these trials. Keep Git disabled until
OCE delivers scoped installation tokens, verifies redaction and demonstrates
a push after renewal on the same Agent.
