---
status: Proposed
implementation_status: Not implemented
author: roboclaw-bot
---

# Proposal: Bring a standalone OpenClaw Gateway into OCE

- **ID:** RFC-20261227-gateway-import
- **Created:** 2026-12-27
- **Last updated:** 2027-01-01
- **RFC PR:** [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Implementation plan:** [Migrate a standalone Gateway](../plans/20261227-gateway-import.md)

## Problem and proposal

[Provisioning](../../docs/flows/agent-provisioning.md) creates an Agent without its predecessor’s history. Import one stopped standalone SQLite Gateway into a new Agent so the operator can continue an old conversation. Preserve the source for recovery.

## Decisions

Contributor recommendations for maintainer confirmation:

- **Pilot:** Disposable k3d, [Embedded development mode](../../docs/reference/agents/deployment.md#development-mode), channels disabled. Require informed consent that tools acting on imported history and approved instructions can copy the dedicated model credential. Revoke it at the provider after the run.
- **Intake:** Only a cluster administrator can opt in the designated Installation with the proposed Helm value `gatewayImport.pilot: true`. Default off. Namespace requests cannot enable it.
- **Credentials:** Report provider profiles, channel tokens and device keys as “not carried”. A saved sign-in does not block import. Execution rules, stored approvals and grants do.
- **Restore:** Use upstream OpenClaw, never direct database writes. Keep Apply disabled until the lifecycle rules below are documented and a pinned image proves restore, preflight, Doctor, credential omission and fresh SQLite binding without history loss. The [current pin](../../deploy/runtime/openclaw-source.json) lacks [SQLite replacement support](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/infra/client-credential-migration.ts#L346-L396).
- **Storage:** Keep the archive, extraction and omitted secrets in memory-only upload staging. Only verified credential-free inputs reach separate memory scratch. Retain approved state on the Agent’s own Gateway claim.
- **Disposal:** The API deletes each staged archive at the first of refusal, expiry, abandonment or Apply completion (success or failure). Compute deletes scratch when the restore Job ends. Pod removal is the backstop.
- **Failure:** Never start partial state or overwrite a completed restore. Preserve completed state if first start fails.

## Installation admission

Before acknowledging or accepting any archive bytes, OCC verifies the enabled Installation, Namespace authority, explicit development consent and protected staging. Bind the preview to that Installation, policy, archive, image and approved inventory. New Apply work requires the same enabled pilot.

During an idle [Helm rollout](../../deploy/helm/openclaw-enterprise/templates/deployments.yaml), Helm writes `gatewayImport.pilot` in the administrator-controlled `openclaw-enterprise-import-policy` ConfigMap in the Installation’s release namespace before replacing any Pod; that write is the policy cutoff. The API reads this key directly from the Kubernetes API at preview and new Apply admission, and every worker does so immediately before first activation, even during API replacement. Off, missing, mismatched or unreadable means no new work or activation: the Agent stays stopped, the import fails and terminal cleanup runs.

Before new-work admission, reauthorize the original actor for the same Installation, Namespace and request. A matching committed Apply returns its recorded result regardless of pilot state. It creates nothing. Cleanup and authorized status remain available.

The outgoing API cancels reserved uploads at shutdown. Uncommitted imports are cancelled and residual staging disappears with the Pod.

## Interface changes

### APIs

Preview inspects the archive and both snapshots before offering Apply. Confirm omissions and destinations. Report exclusions, overrides and blocking categories without values. Reject incomplete checks, unsafe paths and unverifiable history. Never activate archived plugins or source credentials. Only explicitly reviewed files may become active, including instructions approved by path and digest.

[Provisioning](../../packages/occ/src/agent-provisioning-requests.ts) accepts one confirmed, unexpired preview. Reject changed inputs, unsupported images and newer archives before consumption or creation. Only the destination Gateway receives the new, revocable Credential Source. No restore tool receives the model key. A changed request under the same ID conflicts.

### IAM

Limit API and worker policy access to `get` on that ConfigMap. Require Namespace Agent and Configuration creation rights, exact Source and deployment permissions, and authorized deletion. Reauthorize dispatch and result reads. Audit outcomes and denials without contents.

### Database entities

PostgreSQL retains preview ownership, expiry, digests, opaque references and the request result across Agent deletion, not archive contents or credentials.

### Driver contracts

Configuration recovery distinguishes owned writes from replacements. Extend Kubernetes Compute provisioning to Embedded imports only for the pilot. Recheck the qualified image, credential omission, approvals and destination identity before restoring. Confirm cleanup of temporary copies on both database paths even without retry. Require matching durable and on-volume completion evidence before first start. Missing or uncertain evidence prevents startup. Reuse the original claim on redeploy.

## Simplifications

Reuse provisioning and the [Embedded volume](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage). Do not add a separate worker enrollment path.

## Non-goals

No adoption, history conversion, production import or isolated execution. Production encryption at rest and Attach through an enrolled-host Compute Driver are later work.

## Acceptance Criteria

Proposed flow:

```mermaid
flowchart LR
  Backup -.-> Preview
  Preview -.->|eligible and confirmed| Provisioning
  Provisioning --> Compute
  Compute -.-> Restore
  Restore -.->|verified| Gateway
  Restore -.->|incomplete| Stopped
```

- **AC-1:** Import a real `openclaw backup create --verify` archive with approved files and old sessions. Continue one with a real model reply. Verify continuity after Pod replacement.
- **AC-2:** Report both versions. Support older stores or explain refusal. Preserve the original.
- **AC-3:** Prove pilot isolation, credential omission, approval refusal and authorized replay after disablement. No duplicate Agent or archived channel traffic.
- **AC-4 (future Attach):** Detach without data loss.
- **AC-5:** Match approved file digests. Omitted content never enters the live workspace.
- **AC-6:** Verify exclusive access, memory limits, temporary-data disposal and the [failure outcomes](../plans/20261227-gateway-import.md#operator-outcomes).

## Landing order

[#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062) → [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102) → one Kubernetes restore PR with installed proof before merge.
