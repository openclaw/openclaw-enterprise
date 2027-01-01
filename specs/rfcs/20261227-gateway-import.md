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
- **Intake:** Only the cluster administrator can set `gatewayImport.pilot: true` at install time; it defaults off and cannot change during the Installation’s lifetime. To end the pilot, the administrator deletes the disposable Installation and its k3d cluster.
- **Access:** Import creates the Agent through normal guided provisioning. Access, Owner binding, chat and sharing follow existing Installation policy unchanged ([#6364](https://github.com/openclaw/openclaw-enterprise/pull/6364), [#8880](https://github.com/openclaw/openclaw-enterprise/pull/8880)). The import copies no grants from the source.
- **Credentials:** Omit saved credential stores, including model provider keys and auth profiles, channel tokens, OAuth sign-ins, device keys and the secrets store. Report them as “not carried”. Saved sign-ins do not block import. Execution rules, stored approvals and grants do.
- **Restore:** Use upstream OpenClaw, never direct database writes. Keep Apply disabled until the lifecycle rules below are documented and a pinned image proves restore, preflight, Doctor, omission of saved credential stores and fresh SQLite binding without history loss. The [current pin](../../deploy/runtime/openclaw-source.json) lacks [SQLite replacement support](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/infra/client-credential-migration.ts#L346-L396).
- **Storage:** Keep the archive, full extraction and omitted stores in memory-only upload staging. Only approved inputs reach separate memory scratch. Retain approved state on the Agent’s own Gateway claim.
- **Disposal:** Before admission, delete the staged archive on refusal, preview expiry or abandonment. Apply atomically consumes the preview and transfers custody of the memory-backed archive to the admitted work. Its deadline runs from admission through queueing and restore. Neither preview expiry nor the HTTP 202 response releases the archive. Delete it on activation, terminal failure or deadline expiry. Lost staging is a terminal failure, not a queue delay. The restore Job uses `backoffLimit: 0`. On success, failure, crash or deadline, OCE deletes the owned Job with foreground propagation and confirms its Pods are gone before declaring memory-backed `emptyDir` scratch disposed.
- **Failure:** Never start partial state or overwrite a completed restore. Preserve completed state if first start fails.

## Installation admission

Show one Console **Import Gateway** page only when `gatewayImport.pilot` is on. In the same Console session, the authenticated human uploads the archive, reviews the preview and confirms Apply. The page submits an Embedded guided provisioning request with the selected static Credential Source. Ordinary **Create Agent** still provisions only Dedicated Agents and saves Embedded Agents as drafts.

The Console uses two ordinary HTTP requests, not `Expect` or HTTP 103:

1. The signed-in human requests an upload slot without sending the file. OCC checks the pilot, Namespace authority and development consent, reserves memory staging and returns a short-lived, single-use upload ID bound to that Principal, Installation and Namespace.
2. Only after that response does the browser submit the file naming the ID. OCC rechecks authority and accepts bytes only for the same Principal and destination with a valid, unexpired, unused slot.

Bind preview, Apply and replay to that human, never a ServicePrincipal. Bind the preview to the Installation, policy, archive, image and reviewed inventory.

The pilot requires [native IAM](../../docs/reference/drivers/iam.md). OCC refuses preview and Apply when `drivers.iam.package` selects an installed Driver. OCC computes the audience from its own native policy state without changing the IAM Driver contract.

Confirmation lists every human Principal, Group member and ServicePrincipal with effective `agent:read`, `agent:interact` or `agent:administer` on the destination Agent. Count the prospective Owner binding, Agent and Namespace grants and [Installation bootstrap grants](../../docs/reference/authorization.md#supported-policy-surface), subject to Restrictions. Include the Installation ServicePrincipal without changing its bootstrap Role. For each identity, the Console shows access to restored conversations and approved workspace files separately. The human confirms that exact list and the access shown for each reader. For audience checks, OCC refuses Apply only if it cannot compute the audience, not because other readers exist.

Reauthorize the original actor for the same Installation, Namespace and request. A matching committed Apply returns its recorded result without creating work. Cleanup and authorized status remain available.

## Interface changes

### APIs

Preview verifies omission of saved credential stores from the archive’s restore set, including both database snapshots. The preview warns that conversations and approved workspace files are copied unchanged, without scanning or rewriting. Pasted secrets can remain and reach the model provider. The human must acknowledge this warning before Apply. Confirm omissions and destinations. Report exclusions, overrides and blocking categories without values. Reject incomplete checks, unsafe paths and unverifiable history. Never activate archived plugins or saved sign-ins. Only explicitly reviewed files may become active, including instructions approved by path and digest.

[Provisioning](../../packages/occ/src/agent-provisioning-requests.ts) accepts one confirmed, unexpired preview. Reject changed inputs, unsupported images and newer archives before consumption or creation. Only the destination Gateway receives the new, revocable Credential Source. No restore tool receives the model key. A changed request under the same ID conflicts.

### IAM

Require Namespace Agent and Configuration creation rights, exact Source and deployment permissions, and authorized deletion. Reauthorize dispatch and result reads. Audit outcomes and denials without contents.

### Database entities

PostgreSQL retains preview ownership, expiry, digests, opaque references, each confirmed identity and its access by data class, the work deadline and the request result across Agent deletion, not archive contents or credentials.

### Driver contracts

Configuration recovery distinguishes owned writes from replacements. Kubernetes Compute does not advertise general Embedded provisioning: it requires the server-verified import context on first dispatch and retry, recorded when OCC guided provisioning verifies the enabled pilot and the same human Principal’s named, unused, unexpired Console preview and atomically consumes it with the provisioning request. Recheck the qualified image, exclusion of saved credential stores, approvals and destination identity before restoring. Immediately before first activation, the worker recomputes each identity’s access to conversations and workspace files under current native IAM policy. A new reader, access to an additional data class for a confirmed reader, or an unverifiable result blocks startup and triggers terminal cleanup. Confirm cleanup of temporary copies on both database paths even without retry. Require matching durable and on-volume completion evidence before first start. Missing or uncertain evidence prevents startup. Reuse the original claim on redeploy.

## Simplifications

Reuse provisioning and the [Embedded volume](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage). Do not add a separate worker enrollment path.

## Non-goals

No adoption, history conversion, production import or isolated execution. Installed IAM Drivers, content scanning, production encryption at rest and Attach through an enrolled-host Compute Driver are later work.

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
- **AC-3:** Prove pilot isolation, saved credential omission, content warning acknowledgement, approval refusal and authorized replay after reply loss. No duplicate Agent or archived channel traffic.
- **AC-4 (future Attach):** Detach without data loss.
- **AC-5:** Match approved file digests. Omitted content never enters the live workspace.
- **AC-6:** Verify audience confirmation, the pre-activation check, memory limits, temporary-data disposal and the [failure outcomes](../plans/20261227-gateway-import.md#operator-outcomes).

## Landing order

[#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062) → [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102) → one Kubernetes restore PR with installed proof before merge.
