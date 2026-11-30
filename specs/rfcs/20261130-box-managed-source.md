---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Bind one managed model Source to a Box Agent

- **ID:** RFC-20261130-box-managed-source
- **Created:** 2026-11-30
- **Last updated:** 2026-11-30
- **RFC PR:** [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641)
- **Implementation plan:** [Strands Box protected execution in #6505](https://github.com/openclaw/openclaw-enterprise/blob/e914420d1a9acec7a744c7033be108b2453944a4/specs/plans/20261118-strands-box.md)
- **Related:** [Dedicated launcher decision #7370](https://github.com/openclaw/openclaw-enterprise/pull/7370) · [Box 0.3.3 launcher #7373](https://github.com/openclaw/openclaw-enterprise/pull/7373) · [Managed Source implementation proposal #7382](https://github.com/openclaw/openclaw-enterprise/pull/7382)

## Summary

Let an operator bind one saved Codex Agent to one static OpenAI model Source.
Use the released Box 0.3.3 launcher from #7373. Start the Harness only when
the prepared Pod, the policies in force and the delivered Source version
match the deployment the Worker authorized. Keep managed grants off by default.
Box enforces the route and injects the key locally. OCE stays out of the
inference request path.

## Motivation

The dedicated launcher takes a key from a revision Secret. An operator who
already manages a Source needs OCE to authorize the Agent, account for the
copy Box holds, and say when withdrawal is complete. A Pod name alone cannot
identify the recipient because Kubernetes can reuse it.

## Proposal

In the pilot namespace, only trusted OCE components and operators can write
workloads, templates or mounted inputs, change admission controls, or use exec or debug
access. Users get chat access. Retain the installation and isolation requirements
of #7370. Configure exactly one entry in `kubernetes.stockLauncher.agentGrants`
with `agentId`, `sourceId` and profile `openai-responses`. Pin the selection
to the Agent revision. Reject a different Agent, a second grant, an unsupported
Source, a conflicting route or a request to mix credential modes. A missing
managed grant cannot select a dedicated key as a fallback.

The Installation must allow HTTPS `POST api.openai.com/v1/responses`.
Sandbox enforces that route. Credential Proxy substitutes the key only for
that route and the execution's Bearer placeholder. Every process in the Agent
can use the route and choose the request body. The provider enforces key
permissions and spending limits. Git, executable-specific grants in this
Box profile, OAuth and live key refresh are outside this decision.

### Prepare and start one Harness

Follow the [fresh Harness activation contract](20261124-credential-design-1-0/installation-credential-ownership.md#amendment-start-a-fresh-harness-at-activation).
The challenge stays private to the Box Sandbox and Credential Proxy pair.

1. Compute calls `provisionStagedHarness`. The Box Sandbox Driver provisions an
   idle target and pins the launcher's listener certificate to the Kubernetes
   Pod UID. It authenticates that launcher on the pinned channel before anyone
   delivers material. Preparing the target must not start the Harness.
2. The recorded TokenService owns the Source. After authorization, Credential
   Proxy resolves the static key and version from that owner, installs the
   injection rule and verifies the installed version. Sandbox installs and
   verifies the network policy. In `prepareStagedHarness`, Sandbox checks the
   launcher's fresh challenge on the pinned channel. It binds that challenge
   to the Pod UID, Agent revision, applied network and injection policies,
   Source identity and version, and the prepared projection. The launcher
   holds this one-use binding for this startup.
3. Before activation, the Worker checks both the deployer's and the Agent
   service principal's permission to operate on that exact Source. Compute
   checks both Drivers' readiness for the same configuration and calls
   `activateStagedHarness`. The Box Sandbox Driver verifies the live Pod UID,
   the pinned peer and the prepared binding against the current policy and
   Source version. The launcher checks and consumes the matching challenge
   as it starts that Pod's Harness. Missing, stale or reused state fails closed.
   Compute publishes chat only after authenticated Harness and workspace-node
   readiness for this execution.

This flow adds no shared challenge or release operation. If the activation
reply is lost, observe the original execution before acting. Adopt only that
authenticated, serving instance. A replacement Pod or restarted launcher
cannot use the old authorization or request a fresh copy under it. A trusted
replacement launcher may mount an existing Secret until retirement. If the
outcome is uncertain, keep the copy accounted for and require retirement
before a fresh deployment.

### Withdraw, stop and rotate

OCC records withdrawal intent and denies new use of the binding. While a
**required model** withdrawal is pending, new OCC HTTP chats for the affected
Agent return 503 across providers and new starts cannot use the binding.
An **optional** withdrawal leaves chat available when the required model is
usable. Preserve other Agents' bindings to the same Source. An existing
execution can still use a delivered copy. Revoke the key at the provider
for immediate cutoff. Provider revocation affects every holder of that key.

Run Stop under the original Driver registrations. Compute and Sandbox retire
the execution and its route. Credential Proxy confirms removal of the
binding's delivered copy before OCC completes withdrawal. Keep withdrawal
pending on failure, timeout or uncertain cleanup, including after a Worker
restart. Withdrawing a binding preserves the authoritative Source. Only its
recorded TokenService may retire that Source through its own lifecycle. To rotate, retire the old execution, replace the key at its recorded
owner and deploy a new revision. A change of Driver selection cannot transfer
custody or clear outstanding copies.

## Interface changes

### APIs

No new operation. Pending withdrawal of a required model changes new HTTP
chat admission as described above.

### IAM

No new permissions. Check both principals on the exact Source. The Agent
needs no access to the underlying Secret or to Kubernetes.

### Database entities

Extend both persisted deployment policy validators to admit an explicit Agent
subject for network and injection rules. Preserve executable subjects and the
scope of existing repository grants. Leave migration `0100` unchanged. Use
the next free migration number (`0101` is a candidate) only after the migration
owner explicitly approves the change and confirms the slot against main.

### Driver contracts

Sandbox and Credential Proxy must agree on the Agent subject and enforce the
same binding. Sandbox owns the private activation check. Credential Proxy owns
delivery, version observation and withdrawal of copies. Compute uses the
existing staged Harness calls and waits for readiness. Reject a Driver pair
that cannot enforce or observe these requirements.

## Simplifications

Keep the dedicated key for operators who can manage a revision Secret. It
avoids Source grants and the migration. For managed Sources, reusing staged
activation keeps the challenge inside the Box pair. Replacing the revision
on rotation avoids a second protocol for updating a running Box.

## Acceptance Criteria

Verify these outcomes on an isolated ARM64 Helm installation with PostgreSQL,
the selected Drivers and pinned Box 0.3.3. Record the revision, Pod UID and
nonsecret observations. Keep controlled provider evidence separate from a
live OpenAI turn.

- **AC-1 · Admission and use.** Deploy through the normal saved-Agent workflow.
  Complete a chat with provider authentication and only a placeholder in the
  child. Deny the wrong Agent, Source, route, method or either missing permission.
- **AC-2 · Activation.** Replace the prepared Pod under the same name before
  activation. Show that the replacement cannot redeem the original authorization,
  start the Harness or deliver the key to a workload. Repeat with a stale version or policy,
  a reused challenge and a lost reply. Check readiness before exposing chat.
- **AC-3 · Withdrawal and rotation.** Exercise required and optional withdrawal,
  failed Stop and Worker restart. Observe chat admission, pending state, removal
  of the old copy, continued peer access and a turn on a fresh revision with
  the replacement key. Verify provider revocation separately.
- **AC-4 · Upgrade.** Upgrade a database at `0100` with executable repository
  grants. Show that their scope is unchanged, invalid subjects are rejected,
  and the upgraded API and Worker can read both policy forms.

## Delivery and verification

Submit this decision for human review before landing #7382. Confirm the credential
lifecycle owner and obtain explicit migration approval and human merge review.
Keep grants disabled until the migration, matching migrator, API and Worker
upgrades, the #7373 launcher qualification,
and the installed checks above are complete. Drain managed revisions under
their original Drivers before reverting readers. Track delivery in the linked
#6505 plan. This proposal claims no implementation or runtime result.
