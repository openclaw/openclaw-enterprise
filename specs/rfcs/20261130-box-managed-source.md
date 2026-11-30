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

Bind one managed static OpenAI `CredentialSource` under `occ` `TokenService` to one Strands Box Agent revision. Before releasing the Harness, paired Box drivers verify the Pod received the current Source version, approved policy, and fresh challenge. Operators withdraw that binding, block new HTTP chats immediately, and confirm retirement via `Stop` without revoking the provider key or affecting peers.

## Motivation

The [dedicated-key pilot](20261125-stock-box-launch.md) (`#7373`) mounts a revision Secret with no OCE grant to withdraw. Stock Strands Box also enforces policy across the entire contained Agent and cannot identify which child executable sent a request, so executable-scoped (`binary`) rules cannot authorize whole-Agent Box access.

<a id="scope"></a>

## Goals

Separate **who may use a Source** (IAM and Installation `agentGrants`) from **which requests may carry it** (Box policy and injection rules). Keep `#7373` and OpenShell `binary` rules unchanged.

| Scope                            | Config & admission                                                 | Custody & withdrawal                                                             |
| -------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Dedicated-key (`#7373`)          | `stockLauncher` only; `api_key` (`unprotected`)                    | Revision Secret; no OCE grant; no migration                                      |
| Managed Source (`#7641`/`#7382`) | `stockLauncher.agentGrants`; `credential_source` (v8 `standalone`) | `occ` `TokenService`; `503` chat gate, Stop-confirmed revocation, `409` rotation |
| Model + Git (`#6505`)            | Separate [RFC](20261118-strands-box/index.md) and plan             | Adds GitHub App repository grants and live Git withdrawal                        |

<a id="design"></a>

## Proposal

### Grant and admission

The first profile accepts one **required** static OpenAI `CredentialSource` on stock Box `v0.3.3`; configure `strands-box-sandbox` identically on API and Worker:

```yaml
kubernetes:
  stockLauncher:
    namespace: oce-a1b2c3d4e5f6789
    agentGrants:
      - agentId: agent-a
        sourceId: source-a
        profile: openai-responses
```

- **Tenant namespace.** Set `namespace` to the exact Kubernetes tenant namespace name (`oce-<hash>` for an OCE-managed Namespace, or the pre-existing Kubernetes namespace name where supported)—never the OCE display name or control-plane peer namespace.
- **Whole-Agent subject (`subject: "agent"`).** `openai-responses` permits only intercepted HTTPS `POST api.openai.com:443/v1/responses` with the execution's Bearer placeholder. Box injects the key inside the outer container; every process in the contained Agent can use that route without reading the key. The workload chooses model, tools, and body; apply provider spending limits and separate Agents when rights differ.
- **Admission checks.** Before saving a v8 `standalone` revision, OCC/API verifies:
  1. Deployer and Agent service principal hold `credential_source:operate` on `source-a`.
  2. The single `agentGrants` entry matches the Kubernetes tenant namespace, `agent-a`, `source-a`, and `openai-responses`.
  3. [The saved Agent](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent) selects `source-a` (ready `static`, `provider_preset: "openai"`, no Connection Template) in `credentialSources` and `harnessAuth` (`method: "credential_source"`).
  4. Dedicated Codex uses the default Responses endpoint without plugins, Git bindings, network proxy, standalone search, or extra Sources.
  5. Paired `StrandsBoxSandboxDriver` and `StrandsBoxCredentialProxyDriver` share one registration ID and accept `subject: "agent"`.

OCC/API rejects mismatches, mixed `subject: "agent"` and `binary` rules, and dedicated-key fallback before provisioning. [Pilot isolation prerequisites](20261125-stock-box-launch.md) still apply (isolated cluster, `oce-strands-box` RuntimeClass exemption with `ValidatingAdmissionPolicy` and deny binding, enforced AppArmor/seccomp profiles, restricted workload/Secret/exec access). Git, other profiles, and live rotation remain out of scope.

### Activation

Follow [staged startup](20261124-credential-design-1-0/installation-credential-ownership.md#amendment-start-a-fresh-harness-at-activation); paired Box drivers verify this private binding before release:

```text
Pod UID + Agent revision (sandboxId, revisionId) + configurationId + Source ID/version + policyHash + configHash + fresh challenge
```

```mermaid
flowchart LR
    Idle["Idle Pod"] -. pin peer & write material .-> Prepared["Policy & key measured"]
    Prepared -. reauthorize & verify binding .-> Running["Box v0.3.3 running"]
    Running -. verify readiness .-> Chat["Chat available"]
```

| Stage                    | Owner & invariant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provisionStagedHarness` | **Sandbox** pins the listener TLS certificate to the Pod UID and checks Pod-to-Deployment ownership. **Worker** checks Source authority and `agentGrants`, then calls **Credential Proxy** (`configureDeployment`) with a source-bound **TokenService** resolver to write the immutable Pod-owned `-material` Secret (outer launcher only).                                                                                                                                                                                                  |
| `prepareStagedHarness`   | **Trusted launcher** reads `-material` once into memory, hashes `policy.dw` and `box.toml`, generates a fresh challenge, and reports `{ versions, challenge, configHash, policyHash, released: false }` over the pinned listener with Box idle. **Credential Proxy** (`getDeploymentStatus`) checks `-material` against that report and **TokenService**'s current version (`CREDENTIAL_SOURCE_VERSION_CHANGED` on drift). **Sandbox** (`observeNetworkPolicy`, `prepareStagedHarness`) verifies the certificate and measured binding above. |
| Pre-activation gate      | **Worker** reauthorizes both principals on the Source and rechecks `agentGrants`. **Compute** confirms **Sandbox** and **Credential Proxy** are `ready` for the same `configurationId` and target.                                                                                                                                                                                                                                                                                                                                           |
| `activateStagedHarness`  | **Sandbox** rechecks peer, binding, and current version, then writes the immutable Pod-owned `-release` ConfigMap. **Trusted launcher** verifies that release, consumes the challenge once, and starts stock Box `v0.3.3` with its retained key snapshot.                                                                                                                                                                                                                                                                                    |
| Publish chat             | **Compute** confirms authenticated Harness serving status and workspace-node enrollment before publishing chat.                                                                                                                                                                                                                                                                                                                                                                                                                              |

After a lost reply, **Compute** adopts only the authenticated original Pod and release. A replacement Pod or restarted launcher cannot reuse the release or fetch a fresh key, though its launcher may mount an existing `-material` Secret until `Stop` retires the Pod; track uncertain copies until retirement. Maintenance reauthorizes the published revision and refreshes DNS only, never activating a held launcher.

### Withdrawal, Stop, and rotation

Stock Box loads a startup key snapshot; live model detachment and rotation require `Stop`.

1. **Withdraw (`agent:operate`).** Operator [withdraws](../../docs/reference/credential-sources/withdrawal.md) the model Source. **OCC/API** immediately records `pending`, blocking new starts (`CREDENTIAL_WITHDRAWN`) and returning `503` on new `POST /agents/{agentId}/chat` calls even with **Worker** offline. Already-running turns and processes can still use Box's in-memory snapshot until `Stop` ends the Pod. **Worker** rechecks requester `agent:operate`; **Credential Proxy** refuses in-place detachment (`CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT`), keeping withdrawal `pending` across retries and restarts.
2. **Stop (`agent:operate`).** Operator requests [Stop](../../docs/reference/agents/deployment.md). **Worker** rechecks Stop authority and runs `Compute.stopRevision`. **Compute** stops the Gateway and routes, **Sandbox** deletes and fences the Pod (removing `-material` and `-release`), and **Credential Proxy** confirms `-material` is absent (`removeDeployment`). A missing tenant namespace or `404` alone never confirms retirement.
3. **Confirm revocation.** **Worker** records `revoked` (`WITHDRAWAL_REVISION_RETIRED`) and emits the audit event only after all three confirmations succeed, before clearing `activeRevisionId`. If **Worker** restarts after teardown before recording revocation, a retried `Stop` reconciles the stopped revision from Compute's history, confirms retirement, records `revoked`, and emits the audit event. After `activeRevisionId` clears, status returns `404`; check the stopped revision's revocation record and audit event.

Peers keep their bindings. Withdrawal scopes to the **Agent revision**, not the saved draft or Source: redeploying while `agentGrants`, `credentialSources`, and `harnessAuth` still name that Source grants it again if both principals remain authorized. Leave the Agent stopped or update those selections before redeploying.

**Key rotation (`409` guard).** **TokenService** rejects `PATCH` secret replacement with `409` (keeping the stored version) while the approved Agent runs, has an `activeRevisionId`, or retains Box workload ConfigMaps referencing that Source in the tenant namespace. To rotate, `Stop` the Agent, confirm retirement, update the Source, then deploy a new revision under the same registration. Provider revocation cuts off all holders immediately.

## Interface changes

### APIs

- `POST /agents/{agentId}/chat` returns `503` while the active Box revision's model binding is `pending` withdrawal.
- `PATCH /namespaces/{namespaceId}/credential-sources/{credentialSourceId}` with `secret` returns `409` while the approved Agent is active or retained workload inputs reference that Source.
- Other profiles are unchanged.

### IAM

Reuse [`credential_source:operate`](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent) for both principals on the Source, and `agent:operate` for withdrawal and `Stop`. The contained Agent needs no Secret access.

### Database entities

Extend PostgreSQL `NetworkAccessPolicy` and `CredentialInjectionPolicy` validators to accept `{ subject: "agent", ... }` and reject mixed `subject: "agent"` and `binary` entries. Preserve executable-only repository grants and canonical history through `0100`. Confirm the next migration slot and obtain separate approval.

### Driver contracts

Set `kubernetes.stockLauncher.agentGrants` under `strands-box-sandbox` identically on API and Worker; omit `agentGrants` for `#7373` or `stockLauncher` for the default receiver. Paired `StrandsBoxSandboxDriver` and `StrandsBoxCredentialProxyDriver` share one registration ID, enforce `subject: "agent"`, require Installation route approval, and reject unsupported pairs, conflicting grants, and dedicated-key fallback. Keep the original API, Worker, registration pair, and grant until `Stop` retires every managed revision.

## Simplifications

Reuse staged activation (`provisionStagedHarness`, `prepareStagedHarness`, `activateStagedHarness`). Add no shared release API, inference relay, or new permission.

## Acceptance Criteria

On isolated ARM64 Helm with PostgreSQL and stock Box `v0.3.3`, verify through a saved Agent:

- **AC-1 · Use.** Complete an authenticated turn and confirm child key isolation. Reject a saved Source differing from `agentGrants` even if authorized. Deny missing permissions, wrong Agent, wrong tenant namespace, wrong route, or wrong method.
- **AC-2 · Startup.** Reject replacement Pods, stale policy/config hashes, stale Source version (`CREDENTIAL_SOURCE_VERSION_CHANGED`), and challenge reuse. Recover a lost activation reply without starting a second Harness. Confirm maintenance never activates a held launcher.
- **AC-3 · Withdrawal and rotation.** Verify `PATCH` rotation returns `409` while Agent A is active. Withdraw A's Source: new `POST /agents/{agentId}/chat` calls return `503` with Worker offline, peer B chats normally, and failed `Stop` stays `pending` across restarts. Retry `Stop`, confirm Pod and `-material` retirement, and read back A's `revoked` record and audit event. Separately, interrupt Worker after teardown before recording revocation; verify `Stop`/restart reconciles the revision and Source (even after `activeRevisionId` clears), records `revoked`, and emits the audit event. Rotate the retired Source (`200`), then deploy a new revision for A with an approved Source; only the new binding works and the old revision stays revoked. Test provider revocation separately.
- **AC-4 · Upgrade.** Upgrade from `0100` (migrator, API, and Workers before writing any `subject: "agent"` revision). Reject invalid or mixed subjects, preserve executable-only grants, and verify API and Worker read both forms.

## Delivery and verification

Require human review before landing `#7382`. Before enabling grants, confirm lifecycle ownership, qualify `#7373` on Box `v0.3.3` (including node profiles), upgrade migrator and readers, and pass AC-1–4. Drain managed revisions under their original pair before reverting readers or switching registrations. Report controlled and live results separately. Combined Git stays in the linked plan.
