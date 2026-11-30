---
status: Proposed
implementation_status: Not implemented
author: freeqaz-openai
---

# Proposal: Per-Agent credential grants for Strands Box

- **ID:** RFC-20261130-box-managed-source
- **Created:** 2026-11-30
- **Last updated:** 2026-11-30
- **RFC PR:** [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641)
- **Implementation plan:** [Strands Box protected execution](../plans/20261118-strands-box.md)
- **Related:** [Credential Design 1.0](20261124-credential-design-1-0/index.md) · [Stock launcher](20261125-stock-box-launch.md) · [Implementation #7382](https://github.com/openclaw/openclaw-enterprise/pull/7382)

<a id="problem-and-decision"></a>

## Summary

Bind a managed Credential Source to one Box Agent revision. Require proof that
the intended Pod received the current version before starting the Harness.
Withdraw that binding without revoking the provider key or affecting peers.

## Motivation

The dedicated-key pilot has no OCE grant to withdraw. Box also permits every
workload process to use an approved route. Existing executable-specific rules
cannot authorize that wider scope.

<a id="scope"></a>

## Goals

Separate **who may use a Source** from **which requests may carry it**.
Keep the dedicated-key pilot unchanged.

<a id="design"></a>

## Proposal

### Grant

The first profile accepts one **required** static model Source on stock Box 0.3.3.

```yaml
kubernetes:
  stockLauncher:
    namespace: pilot
    agentGrants:
      - agentId: agent-a
        sourceId: source-a
        profile: openai-responses
```

`openai-responses` permits only HTTPS `POST api.openai.com/v1/responses`
with the execution's Bearer placeholder. Box injects the key locally.
The workload chooses the body.

The rule is a ceiling. For `agent-a`, [the saved revision](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent)
must select `source-a` in both `credentialSources` and `harnessAuth` (method
`credential_source`). OCC rejects mismatches before provisioning. Both drivers
use that admitted binding through retirement.

The [pilot isolation requirements](20261125-stock-box-launch.md)
still apply. Git, other profiles and live rotation remain out of scope.

### Activation

Follow [staged startup](20261124-credential-design-1-0/installation-credential-ownership.md#amendment-start-a-fresh-harness-at-activation).
The Box drivers verify this binding privately.

```text
Pod UID + Agent revision + Source ID/version + network policy + injection policy + prepared inputs
```

```mermaid
flowchart LR
    Idle["Idle Pod"] -. pin peer .-> Prepared["Policy and key installed"]
    Prepared -. reauthorize and verify binding .-> Running["Harness running"]
    Running -. verify readiness .-> Chat["Chat available"]
```

| Stage                    | Invariant                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provisionStagedHarness` | Sandbox pins the listener certificate to the Pod UID. Authenticate the launcher and authorize Source use before delivery.                                                          |
| `prepareStagedHarness`   | Credential Proxy verifies injection policy and installed version against the recorded TokenService. Sandbox checks network policy and binds a fresh challenge. Harness stays idle. |
| Before activation        | Worker reauthorizes both principals. Compute confirms both drivers are ready for the same configuration.                                                                           |
| `activateStagedHarness`  | Sandbox rechecks peer, binding and authoritative version. Launcher consumes the challenge once.                                                                                    |
| Publish chat             | Compute confirms authenticated Harness and workspace readiness.                                                                                                                    |

After a lost reply, adopt only the authenticated original execution. A
replacement or restarted launcher cannot reuse authorization or obtain a fresh
copy. It may still mount an existing Secret. Track uncertain copies until retirement.

### Withdrawal

1. **Operator** [withdraws](../../docs/reference/credential-sources/withdrawal.md)
   the required model grant. OCC blocks new starts and chats. The existing
   process can still use its copy.
2. **Operator** explicitly requests [Stop](../../docs/reference/agents/deployment.md)
   with `agent:operate`. Worker rechecks authority. The original Compute,
   Sandbox and Credential Proxy drivers confirm execution, route and copy
   retirement respectively.
3. **Worker** records `revoked` only after all three confirmations. Otherwise
   withdrawal stays pending across retries and restarts. After Stop clears
   the active revision, verify its durable record and audit event. A status
   `404` alone cannot confirm retirement.

Peers keep their bindings. Leave the Agent stopped until it has an approved model
Source. To resume, verify the Installation rule and both saved selections
name the intended Source, then deploy a new revision. An unchanged selection
can grant the Agent the same Source again if it is still authorized. To rotate the
key, replace it at its owner and redeploy. Provider revocation affects all
holders.

## Interface changes

### APIs

While the required binding is pending withdrawal, `POST /agents/{agentId}/chat`
returns `503` for that managed Box revision. Other profiles are unchanged.

### IAM

Reuse [`credential_source:operate`](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent)
for deployer and Agent service principal on the exact Source. The Agent needs no Secret access.

### Database entities

Extend the persisted network and injection policy validators with an Agent subject. Preserve
executable-only repository grants and history through `0100`. Confirm the
next migration slot and obtain separate approval.

### Driver contracts

Both drivers must enforce the same Agent subject. Require Installation route
approval. Reject unsupported pairs, conflicting grants and dedicated-key
fallback. Omit `agentGrants` to retain the existing mode.

## Simplifications

Reuse staged activation. No shared release API, inference relay or new permission.

## Acceptance Criteria

On isolated ARM64 Helm with PostgreSQL, verify through a saved Agent.

- **AC-1 · Use.** Complete an authenticated turn. Check child key isolation.
  Reject a saved Source that differs from the Installation entry even when both
  are authorized. Deny missing permissions, wrong Agent, route or method.
- **AC-2 · Startup.** Reject replacement Pods, stale policy or version and
  challenge reuse. Recover a lost reply without starting a second Harness.
- **AC-3 · Withdrawal.** Withdraw A. Verify new chats return `503`, peer B can still
  chat, and failed Stop stays pending across restart. Retry Stop, verify copy
  retirement and read back A's durable revocation. In a separate run, interrupt
  Worker after retirement but before it records revocation. Clear the active
  revision through Stop. After restart, Worker must reconcile the original
  revision and Source, record revocation and emit the audit event.
  Resume A on a new revision with an approved replacement Source. Verify only
  that binding works for A and the old revision remains revoked. Test rotation
  and provider revocation separately.
- **AC-4 · Upgrade.** Upgrade from `0100`. Reject invalid subjects and
  preserve executable grants. Verify API and Worker read both forms.

## Delivery and verification

Require human review before landing #7382. Before enabling grants, confirm
lifecycle ownership, qualify #7373, upgrade the migrator and all readers, and
pass AC-1–4. Drain managed revisions before reverting readers. Report controlled
and live results separately. The combined Git workflow remains in the linked plan.
