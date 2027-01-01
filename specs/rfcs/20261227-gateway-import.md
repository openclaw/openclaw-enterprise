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
- **Related:** [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102), [guarded first deployment](../../docs/reference/agents/deployment.md#guarded-first-deployment), [Gateway storage](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage)

## Summary

On a disposable pilot Installation, an administrator restores one synthetic backup archive from a stopped, disposable standalone OpenClaw test Gateway into a new Embedded Agent and continues an old conversation there. OCE adds one thing: an **import** that attaches to the Agent's guarded first deployment. The rest is existing Agent lifecycle. Upstream OpenClaw commands do the restore. Saved sign-ins are not carried. The source stays untouched.

## Motivation

A new Agent starts without its predecessor's history. Copying a whole Gateway home by hand also copies sign-ins and grants. Main can restore a managed Gateway's own matched databases. It cannot bring standalone history into a new Agent.

## Goals

- Import a real `openclaw backup create --verify` archive of synthetic data and continue a restored session with a real model reply.
- Carry only what the operator reviewed. Never carry saved credentials or source grants.
- Never start a Gateway on a partial restore.
- Add no access rule, no provisioning mode and no IAM Driver change.

## Non-goals

Production import. Dedicated or isolated execution. Installed IAM Drivers. Content scanning. Encryption at rest for staging. Archived channels and plugins. History conversion or direct database writes. Attach (managing a Gateway where it already runs). A Console page.

## Proposal

### Pilot boundary

All four hold, or OCC refuses before it reads any archive byte:

1. OCC verifies `gatewayImport.pilot: true` recorded at first bootstrap and the running chart profile: one API replica with size-limited memory staging. The cluster administrator lists digests of archives they generated on the disposable test Gateway in `gatewayImport.pilotArchiveDigests` at installation. The declared digest must be listed. Both settings are immutable. Production must never opt in. End the pilot by deleting the Installation and k3d cluster.
2. The Installation uses [native IAM](../../docs/reference/drivers/iam.md).
3. The caller holds Installation `administer`.
4. The target is a stopped Embedded Agent with no revision history, on a Compute Driver that declares import support for its pinned Gateway image.

### Flow

```mermaid
flowchart LR
  Create["Create Configuration and<br/>stopped Embedded Agent"] --> Upload
  Upload["Start import<br/>checks, then upload"] -.-> Review["Review report<br/>and notices"]
  Review -.-> First["deploy-first<br/>with import"]
  First --> Worker["Worker and Compute"]
  Worker -.-> Restore["Restore once<br/>before first start"]
  Restore -.->|completion evidence| Start["Existing Gateway start"]
  Restore -.->|anything else| Stopped["Agent stays stopped"]
```

Solid arrows exist today. Dashed arrows are proposed.

1. **Create.** The operator creates a Configuration and a stopped Embedded Agent with the ordinary API, with [browser chat enabled](../../docs/reference/agent-native-admin.md#enable-during-creation). The `occ` CLI can propose the Configuration from the archive's settings, read locally, without channel or plugin settings. The Agent names a static Credential Source made for this import. No server behavior here is new.
2. **Start import.** `occ` declares size and digest in headers. OCC checks both and the pilot boundary before reading the body. Refuse if staged bytes do not match the digest. Bind the import to caller, Agent, Configuration ID and generation, archive digest and image. Only one import may be active per Agent. After pre-admission refusal, expiry or staging loss and cleanup, the stopped draft accepts a new import. Admission permanently bars replacement.
3. **Review.** OCC returns a report and a review digest. The report lists what is carried, not carried and blocking, without values, and shows two notices (below). A blocked import ends here. Otherwise the operator submits a subset of the eligible workspace paths, defaulting to none. Each review digest covers Configuration ID and generation, report, selected paths and file digests. Each new selection invalidates the previous review digest.
4. **Admit.** Call [`deploy-first`](../../docs/reference/agents/deployment.md#guarded-first-deployment) with `development: true`, import ID and latest review digest as acknowledgement. Under the admission lock, require `expectedConfigurationId` and `expectedGeneration` to match the reviewed pair and refuse any enabled destination channel. Consume the import, record the receipt and queue deployment atomically. Recover lost replies by receipt. Channels may be added normally after first activation.
5. **Restore and start.** Before the first restore effect, including on recovered dispatch, the worker rechecks the admitting actor’s current Installation `administer` and exact Agent `deploy`. If either is missing, the import fails with that reason and the Agent stays stopped. Cleanup does not require those grants. Before the Gateway first starts, Compute restores once and writes completion evidence. The worker starts the Gateway only when the recorded import and the on-volume evidence match. Start, schema maintenance and the model check are the existing ones.

### What is carried

| Class | Content | Result |
| --- | --- | --- |
| Carried | Sessions and history. Workspace files approved by path and digest. | Restored unchanged. Not scanned or rewritten. |
| Not carried | Saved credential stores: model provider keys and auth profiles, channel tokens, OAuth sign-ins, device keys, the secrets store. Channel and plugin settings. Source grants. | Reported as "not carried". Never blocks import. |
| Blocks import | Stored execution approvals or grants in the restore set. An archive newer than the image. Unsafe paths. History that cannot be verified. | Refused at review, by category. |

The model credential comes only from the new Credential Source. The restore step never receives it.

### Restore

Use only [documented upstream OpenClaw commands](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/install/backups.md). OCE never writes OpenClaw databases. Extract in private restore Pod scratch. Only reviewed state reaches the claim, never source identity. Before writing completion evidence, the restore step checks restored state, including shared and Agent SQLite databases, with a documented upstream command. A saved credential or failed check fails restore and leaves the Agent stopped.

Compute declares no import support until the restore PR proves upstream commands on the [pinned image](../../deploy/runtime/openclaw-source.json) can preserve history, omit and verify absence of saved credentials, and establish fresh client binding.

### Access

The import adds no access rule and copies no grant. Restored sessions and files are ordinary Agent data. Native IAM decides every read at request time, as for any Agent. [Bootstrap policy](../../docs/reference/authorization.md#supported-policy-surface) is unchanged.

The review shows two notices:

- **Readers.** Every AccessBinding in native policy that covers the new Agent and grants any `agent` action. That means exact, Namespace-wide and Installation-wide bindings, for identities and for Groups by name, including bootstrap policy and the Installation ServicePrincipal. Native IAM allows nothing without a binding, and Restrictions only narrow it. The list is information, not a control. OCC does not recheck it later and does not freeze policy. A later grant or Group change applies to restored data as to any Agent data. The caller is an Installation administrator and can inspect and change policy. If OCC cannot read policy, it refuses. Kubernetes access to the pilot cluster is outside OCE IAM.
- **Content.** Restored text and files may hold pasted secrets. They can reach the model provider. Tools that act on them can read the new model credential.

A human with `agent:interact` continues a restored session through existing [browser chat](../../docs/reference/agent-native-admin.md#who-can-open-it). On a fresh Installation the bootstrap human administrator already holds it.

### Custody and disposal

The pilot Installation runs one API replica. The staged archive lives in memory-backed, size-limited staging in that Pod. It belongs to the import from accepted upload to final state. Each import has one deadline, fixed at upload, that covers review, queueing and restore. OCC deletes the archive when the import is refused, expires, fails or completes, or when its Agent is deleted. An import that is never admitted, for example because the draft was deployed without it, expires. Lost staging is its own failure reason, separate from the deadline.

Restore scratch is memory-backed and private to the restore Pod. OCE counts scratch as disposed only after it has seen that Pod gone. Process exit is not enough.

### Outcomes

| Outcome | Operator sees | What remains |
| --- | --- | --- |
| Refused before upload | The reason | Draft Agent unchanged. No bytes accepted. |
| Refused at review | Blocking categories | Draft Agent unchanged. Archive deleted. |
| Expired or staging lost before admission | Import state | Draft Agent unchanged. Archive gone. |
| Restore failed: error, interruption, upstream refusal, deadline or lost staging | First deployment failed with the import reason | Agent stopped, never started. Every later deployment of it is refused. The operator [deletes the Agent](../../docs/reference/agents.md#deletion), which removes its claim. |
| First start failed after a complete restore | Ordinary deployment failure | Restored state kept. Redeploy. No second restore. |
| Success | Running Agent and the report | Archive and scratch deleted. |

The restore runs at most once per import, with no retry in place. To try again, delete the Agent and import into a new one. If OCE cannot confirm that the restore Pod is gone, the import shows cleanup pending. The worker keeps retrying without holding other work, as for a [stop that cannot finish](../../docs/reference/agents/deployment.md#pending-deployment-progress).

## Interface changes

### APIs

| Change | Operation | Behavior |
| --- | --- | --- |
| Added | Create import for one Agent, with archive upload | Checks the pilot boundary and declared size before reading the body. |
| Added | Read import | Returns state, report, notices and review digest to the creating caller. No archive contents. |
| Added | Select workspace files after review | The creating caller submits eligible paths (default none). Return the updated report and replacement review digest. |
| Changed | `deploy-first` | Optional import ID and latest review digest, both bound into the receipt. Refuses a consumed, expired, blocked or mismatched import before any revision exists. |
| Changed | `deploy-first` recovery GET | Repeat the original query with `importId` and `reviewDigest` for imports. Match both against the admitted receipt even after archive deletion. |
| Changed | Deploy | Refused for an Agent whose admitted import has no matching completion evidence. |

Guided provisioning and the Console are unchanged.

### IAM

| Operation | Required permission | What changes |
| --- | --- | --- |
| Create or read import, or select files | Installation `administer`, exact Agent `deploy`, exact Configuration `read` | Reused. No new action. |
| `deploy-first` with import | Its existing permissions plus Installation `administer` | Reused. |
| Recover an import receipt | Current exact Agent `deploy`, reviewed Configuration `read` and Installation `administer` | Reused. |

OCC audits created, refused, admitted, completed and failed imports without contents.

### Database entities

| Entity | Change | Persistence |
| --- | --- | --- |
| Installation | Record pilot opt-in (default off) and allowed archive digests at first bootstrap. | Immutable for the Installation lifetime. |
| `gateway_import` | New. Import ID, caller, Agent, Configuration ID and generation, image, archive digest and size, selected paths and file digests, review digest, deadline, state, failure reason, completion identity. | Keep the import ID and admitted review digest after archive deletion for receipt recovery. No archive bytes and no credentials. Removed with the Agent, like the workspace setup record. |

### Driver contracts

Compute, proposed for human review before implementation:

- An optional capability declares Gateway import support, as [`supportsWorkspaceSetup`](../../docs/reference/drivers/compute.md#property-supports-workspace-setup) does for workspace files. A Driver declares it only for a qualified image. Without it OCC refuses.
- On first deployment only, the revision context names the import and review digest.
- The Driver restores once before the Gateway starts, writes only the reviewed restore set to the Agent's claim, then writes completion evidence naming the import. It never starts this Agent's Gateway without matching evidence.
- Only the restore step for that import can read the staged archive. How it reads it belongs to the restore PR.
- The Driver reports the restore Pod gone before OCC treats scratch as disposed.

IAM, Configuration, Sandbox and Secret Drivers: No changes.

## Simplifications

This revision removes mechanism. Import reuses the draft Agent, `deploy-first` receipts, development consent, the [pre-start setup marker](../../docs/flows/workspace-files.md) pattern and Agent deletion. It no longer extends guided provisioning, and it adds no Console page, audience enforcement, automatic teardown or retry state. A runbook with `kubectl` would be simpler still, but nothing would then check the pilot boundary, the carry rules or completion before start.

No infrastructure simplifications elsewhere.

## Acceptance Criteria

The restore PR proves these on disposable k3d with a qualified image before it merges. The [plan](../plans/20261227-gateway-import.md#acceptance-checks) maps each to a check.

- **AC-1:** Given a real `openclaw backup create --verify` archive with synthetic sessions and approved test files, the administrator imports it. In browser chat they open a known restored session, see its old messages and get a real model reply. The session is still there after Pod replacement.
- **AC-2:** The report names both OpenClaw versions. An older archive starts after existing startup maintenance or fails with a named reason. A newer archive is refused at review. The source archive is unchanged.
- **AC-3:** Outside the pilot boundary OCC accepts zero archive bytes. Verify credential absence on the claim, including both SQLite databases. An archive with stored approvals is refused at review. Admission without the review digest is refused. Replay after a lost reply returns the same receipt and creates nothing. No archived channel sends traffic.
- **AC-4 (future Attach):** Not part of this pilot. The ID stays reserved.
- **AC-5:** Approve one of two eligible files. Only the approved file enters the live workspace and matches its digest.
- **AC-6:** Every row of [Outcomes](#outcomes) is shown. After each final state the staged archive and the restore Pod are gone. A failed import's Agent cannot start, and deleting it removes its claim.

## Delivery and verification

[#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062), then [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102) revised to this flow, then one Kubernetes restore PR with installed proof before merge. Nothing here has run as an installed import.

## Rationale and alternatives

This revision reverses earlier choices in this RFC:

- **Guided provisioning.** It is Dedicated only in Kubernetes Compute and the Console. Opening it to Embedded needed a way to tell an import from any other Embedded request. Embedded Agents already deploy through the draft path with development consent.
- **Console page.** It existed so a human would own the new Agent. That mattered only under the sole-reader rule. #9102 implements the `occ` path.
- **Sole reader and a recheck at activation.** Bootstrap policy gives the Installation ServicePrincipal the administrator Role, so a sole-reader rule refuses every import. A recheck guards one moment, and policy can change at any later time, so it promised more than it could hold.
- **Automatic teardown and retry.** They needed new worker states. Agent deletion already removes the claim.

Waiting for isolated execution is safer, but it delays any evidence that upstream restore works on Kubernetes.

## Unresolved questions

**Pilot decision (reviewer-recommended option 1): synthetic archives only.** The pilot and its installed proof use real `openclaw backup create --verify` archives from disposable test Gateways with synthetic sessions, files and saved sign-ins. Never use a person's Gateway or archive. Require install-time opt-in, an administrator caller, a dedicated static Credential Source revoked at the provider after the run, no channels and acknowledgement of both notices.

These exposures apply to the test data:

1. Tools in the Embedded Gateway can read the model credential. [Development mode](../../docs/reference/agents/deployment.md#development-mode) already permits this with opt-in. New here: restored history and approved instruction files can steer those tools.
2. Restored content is not scanned. Pasted secrets in it can reach the model provider.
3. Restored data is ordinary Agent data. Every binding in the Readers notice applies, including the bootstrap ServicePrincipal. Bootstrap policy is not narrowed.

**Later:** May the pilot accept real operator archives only after isolated execution is available, or earlier with explicit maintainer acceptance?
