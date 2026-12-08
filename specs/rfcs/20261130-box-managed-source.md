---
status: Proposed
implementation_status: Partially implemented
author: freeqaz-openai
---

# Proposal: Per-Agent credential grants for Strands Box

- **ID:** RFC-20261130-box-managed-source
- **Created:** 2026-11-30
- **Last updated:** 2026-12-01
- **RFC PR:** [#7641](https://github.com/openclaw/openclaw-enterprise/pull/7641)
- **Implementation plan:** [Strands Box protected execution](../plans/20261118-strands-box.md)
- **Related:** [Credential Design 1.0](20261124-credential-design-1-0/index.md) · [Stock launcher](20261125-stock-box-launch.md) · [Implementation #7382](https://github.com/openclaw/openclaw-enterprise/pull/7382)

[#7382](https://github.com/openclaw/openclaw-enterprise/pull/7382) implemented
the static grant path. The example below records the original grant format. The
[model delivery amendment](20261118-strands-box/index.md#proposed-amendment-for-dedicated-model-credentials)
replaces the fixed `profile`. Follow the
[current operator setup](../../docs/reference/drivers/strands-box.md#use-a-managed-model-source)
for new installations.

<a id="problem-and-decision"></a>

## Summary

Bind one required OpenAI `CredentialSource` to an Agent revision. To end access, **withdraw,
request Stop, then verify revocation**. Withdrawal blocks new OCE HTTP chats. Running processes
can still use Box until the Pod stops. Other authorized consumers must retain access.

## Motivation

The [dedicated-key pilot](20261125-stock-box-launch.md) has no grant to withdraw. Stock Box
cannot identify the calling child, so an executable grant cannot authorize the whole Agent.

<a id="scope"></a>

## Goals

- Let IAM and the Installation decide who may use a Source. Let Box enforce one HTTPS route.
- Keep the pilot (`#7373`, `api_key`, `unprotected`, no migration) and OpenShell's executable rules unchanged.
- Leave repository grants to the [combined model and Git RFC](20261118-strands-box/index.md) (`#6505`).

<a id="design"></a>

## Proposal

### Grant and admission

Configure `strands-box-sandbox` identically on API and Worker for Box `v0.3.3`. This excerpt
names one Agent in its OCE-managed Kubernetes tenant namespace.

```yaml
kubernetes:
  stockLauncher:
    namespace: oce-a1b2c3d4e5f6789
    agentGrants:
      - agentId: agent-a
        sourceId: source-a
        profile: openai-responses
```

OCC/API requires all six checks for v8 `standalone` admission.

- The entry matches the derived namespace, Agent, Source and profile.
- The deployer and Agent service principal each hold `credential_source:operate` on that Source.
- The [saved Agent](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent) selects it in both `credentialSources` and `harnessAuth` (`method: "credential_source"`).
- The Source is ready, `static`, with `provider_preset: "openai"` and no Connection Template.
- Dedicated Codex uses the default Responses endpoint without plugins, Git, network proxy, standalone search or extra Sources.
- The registered Driver pair supports `subject: "agent"`.

Reject mismatches and mixed `agent` and `binary` rules. Never fall back to the dedicated key.

Box replaces this execution's Bearer placeholder only on intercepted HTTPS
`POST api.openai.com:443/v1/responses`. Every contained process may use that route.
The key must stay unreadable to the Agent and its children. The workload chooses the model,
tools and request body. Set provider spending limits and separate Agents when rights differ.

Keep the [pilot safeguards](20261125-stock-box-launch.md). Isolate the cluster. Protect the
`oce-strands-box` RuntimeClass exemption with `ValidatingAdmissionPolicy` and a deny binding.
Enforce AppArmor and seccomp. Restrict access to workloads, Secrets and exec.

### Activation

[Staged startup](20261124-credential-design-1-0/installation-credential-ownership.md#amendment-start-a-fresh-harness-at-activation)
must bind the Pod UID, `sandboxId`, `revisionId`, `configurationId`, Source ID and version,
policy and configuration hashes, and a fresh challenge to one release.

1. **Pin the recipient.** Sandbox checks Deployment ownership and pins the listener's TLS certificate to the Pod UID. Worker checks Source authority and the grant.
2. **Deliver the key.** Credential Proxy resolves the Source through `occ` TokenService. It writes an immutable, Pod-owned `-material` Secret for the outer launcher alone.
3. **Check the delivery.** The idle launcher reads the key once and reports the admitted `policy.dw` and `box.toml` hashes, version, challenge and `released: false`. Credential Proxy checks the delivery against the current Source. Sandbox verifies the pinned report.
4. **Authorize release.** Worker rechecks both principals and the grant. Compute requires both Drivers ready for the same target. Sandbox may create the immutable, Pod-owned `-release` ConfigMap only if that authorization and binding still hold.
5. **Start once.** The launcher verifies the release, consumes the challenge once and starts Box with the retained key. Compute opens chat after it authenticates the serving Harness and confirms workspace-node enrollment.

If the reply is lost, Compute may adopt only the original authenticated Pod and release.
A replacement Pod or restarted launcher cannot reuse the release or fetch a fresh key.
It may mount existing material. Track uncertain copies until Stop confirms retirement.
Maintenance rechecks authority and refreshes DNS without releasing an idle launcher.

### Withdrawal, Stop, and rotation

1. **[Withdraw](../../docs/reference/credential-sources/withdrawal.md) the binding.** OCC/API records `pending` and blocks starts (`CREDENTIAL_WITHDRAWN`) and new HTTP chats for that revision, even with Worker offline.
2. **Request [Stop](../../docs/reference/agents/deployment.md) separately.** Worker rechecks the caller's authority for each action. Credential Proxy cannot detach the key in place (`CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT`).
3. **Verify revocation.** Check the stopped revision's `revoked` record (`WITHDRAWAL_REVISION_RETIRED`) and audit event. After Worker clears `activeRevisionId`, the status endpoint returns `404`.

Compute stops the Gateway and routes. Sandbox fences and deletes the Pod, `-material` and
`-release`. Credential Proxy confirms the Secret is gone. Worker needs all three confirmations
before recording revocation, emitting the event and clearing the pointer. A missing namespace
or `404` alone cannot confirm retirement.

Retry a failed Stop. Until revocation is recorded, withdrawal stays pending across restarts.
Worker can confirm retirement of the original revision from Compute's history.

The saved draft and Source survive. Matching selections and permissions grant access again
on redeploy. Change them or keep the Agent stopped. To rotate, confirm retirement, update
the Source and redeploy under the same registration. Provider revocation can affect all holders.

## Interface changes

### APIs

- `POST /agents/{agentId}/chat` must return `503` for new calls while this required Box binding's withdrawal is pending. This proposal leaves other profiles unchanged.
- `PATCH /namespaces/{namespaceId}/credential-sources/{credentialSourceId}` with `secret` must preserve the version and return `409` if the approved Agent runs, has an `activeRevisionId`, or retained Box workload ConfigMaps reference the Source.

### IAM

Reuse [`credential_source:operate`](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent) for both principals and `agent:operate` for withdrawal and Stop. The contained Agent needs no Secret access.

### Database entities

Extend PostgreSQL's `NetworkAccessPolicy` and `CredentialInjectionPolicy` validators to accept
`subject: "agent"` and reject mixed subjects. Preserve executable-only repository grants and
history through `0100`. Confirm the next migration slot and obtain separate approval.

### Driver contracts

`StrandsBoxSandboxDriver` and `StrandsBoxCredentialProxyDriver` must share a registration ID
and enforce the Installation grant. Reject conflicting grants and unsupported pairs.
Omit `agentGrants` for the pilot or `stockLauncher` for the default receiver.
Keep the original API, Worker, pair and grant until Stop retires every managed revision.

## Simplifications

Check the binding inside `activateStagedHarness`. No shared release API, inference relay or new permission is needed.

## Acceptance Criteria

Use saved Agents on isolated ARM64 Helm with PostgreSQL and stock Box `v0.3.3`.

**AC-1 · Use**

- Complete an authenticated turn. Verify the effective procfs masks. Check that children cannot read the key.
- Reject a saved Source that differs from the grant even when both principals may use both Sources.
- Deny missing permissions, wrong Agent, tenant, route or method.

**AC-2 · Startup**

- Between the final status check and release, revoke authority or replace the Pod, policy or configuration. Each change must prevent release.
- Reject a substituted key at the same version, a stale version (`CREDENTIAL_SOURCE_VERSION_CHANGED`) and a reused challenge.
- Recover a lost reply with one Harness. Maintenance must leave a held launcher idle.

**AC-3 · Withdrawal and rotation**

A's grant cannot admit B. Give B its own Installation, grant and Source with the same test key.
This checks two separately authorized consumers of one key. Sharing one Source remains unproven
until a second binding is supported.

- With Worker offline, withdraw A. New HTTP chats on A return `503`. B must chat before withdrawal, while A is pending and after A stops.
- Fail Stop and restart Worker. Verify `pending`. Retry Stop and confirm retirement.
- Interrupt Worker after teardown, before recording revocation. Retry Stop. Separately interrupt it after recording, before clearing the pointer. In both cases verify the original record and audit event after the pointer clears.
- Rotation must fail with `409` while A runs and succeed with `200` after retirement. Reauthorize and redeploy A. Only A's new binding works. Test provider revocation separately.

**AC-4 · Upgrade**

Upgrade the migrator, API and all Workers from `0100` before writing any `subject: "agent"`
revision. Both readers must accept both forms, reject invalid or mixed subjects and preserve
executable-only grants.

## Delivery and verification

These guarantees are proposed. In `#7382`, Credential Proxy checks TokenService before Sandbox
derives the target again. Prove the same authorization, target and key hold through release.
The draft blocks new HTTP chats for any Harness whose model Source has a withdrawal record,
even outside Box or after revocation.
Narrow that check and verify a non-Box Harness retains its existing behavior.

Installed proof is pending. Require human review of `#7382`. Before enabling grants, confirm
lifecycle ownership, qualify `#7373` and its node profiles, and pass AC-1–4. Report controlled
and live results separately. Drain revisions under the original pair before rollback or switching registrations.
