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
- **Related:** [guarded first deployment](../../docs/reference/agents/deployment.md#guarded-first-deployment), [Gateway storage](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage), [Kubernetes tests](../../docs/testing/kubernetes.md#kubernetes-model-turns-and-secrets)

## Summary

This RFC is delivered in phases. Phase 1 is a proof with no product surface. One restore-proof PR adds an end-to-end test and its restore wiring to the existing k3d suite. Shipped Kubernetes Compute and ordinary Gateway startup do not change. The test makes a real backup of a throwaway test Gateway. It restores the history into a new Embedded Agent with upstream OpenClaw commands and continues an old conversation in browser chat. The matching client store is the only credential carried.

Phase 1 adds no API, no CLI command, no Helm value, no upload and no import record. No Installation can ingest an archive. A product intake is Phase 2. It is future work and needs a maintainer decision first.

## Motivation

A new Agent starts without its predecessor's history. Copying a whole Gateway home by hand also copies sign-ins and grants. Main can restore a managed Gateway's own matched databases. It cannot bring standalone history into a new Agent.

Two things are unproven.

- **The restore.** Upstream says full archives have [no credential-redaction option](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md#secrets-in-full-archives) and advises a fresh start to avoid carrying sign-ins. The offline probe below did not test a live model reply.
- **The intake boundary.** Earlier revisions proposed a pilot behind an install-time opt-in. Review found each time that any installer can opt in, so a production Installation could ingest a real backup. An Installation cannot prove that it is disposable.

Phase 1 tests the first with a real run and removes the second.

## Goals

- Show with a real run whether documented upstream commands on the pinned image can keep history, leave out saved sign-ins and retain only the matching client store.
- Write nothing unverified to an Agent's claim. Never start a Gateway on a partial restore.
- Ship nothing that lets an Installation ingest an archive.

## Non-goals

Phase 2 or later: an import API, CLI command, upload, import record, Helm value or Console page. Real operator archives. Reader or audience rules. Archives from another OpenClaw version.

Also out: production import, Dedicated or isolated execution, channels and plugins, content scanning, history conversion, direct database writes, and Attach (managing a Gateway where it already runs).

## Proposal

### What Phase 1 adds

| Part | Owner | Who can reach it |
| --- | --- | --- |
| Restore stage | Test worker entry and k3d fixture | Only the restore test |
| Completion gate | Same test-only wiring | Only the test Agent, including redeployments |
| Restore test | The `gateway-routing` lane of the k3d suite | Test runs |

The **restore source** identifies the test Agent and archive. Only the test worker entry supplies it to the fixture. Neither the shipped Driver nor its configuration accepts a restore source.

### Flow

```mermaid
flowchart LR
  Source["Throwaway test Gateway<br/>backup create --verify"] -.-> Build["Test-owned worker entry<br/>passes restore source"]
  Build -.-> Create["Create Configuration and<br/>stopped Embedded Agent"]
  Create --> First["deploy-first"]
  First --> Claim["Driver creates<br/>Gateway claim"]
  Claim -.-> Restore["Restore stage<br/>private Pod"]
  Restore -.->|completion evidence| Start["Existing Gateway start"]
  Restore -.->|anything else| Stopped["Gateway is never created"]
  Start --> Chat["Browser chat"]
```

Solid arrows exist today. Dashed arrows are proposed.

1. **Source.** The test starts a throwaway standalone Gateway from the [pinned image](../../deploy/runtime/openclaw-source.json). It adds synthetic sessions, two workspace files and an inert saved sign-in. It stops the Gateway and runs `openclaw backup create --verify`.
2. **Agent.** The test creates a Configuration with no channels and a stopped Embedded Agent through the ordinary API. The Agent uses a static Credential Source, as the suite does today.
3. **Deploy.** The test calls the existing [`deploy-first`](../../docs/reference/agents/deployment.md#guarded-first-deployment) with development consent. Nothing in the request names a restore.
4. **Restore.** The worker calls `prepareRevision` as today. The Driver creates the Agent's Gateway claim. The test-only wiring runs the restore after claim creation and holds Gateway workload creation until the restore completes. While it runs, preparation remains [pending](../../docs/reference/drivers/compute.md#production-revision-stages).
5. **Start.** With completion evidence on the claim, the existing start, schema maintenance and model check run.
6. **Proof.** The bootstrap human administrator opens browser chat. They see the old sessions and get a real model reply in one of them. The test replaces the Gateway Pod and checks again.

No claim exists before the first deployment. The fixture therefore restores during `deploy-first`, not before it.

### Restore stage

1. **Upstream commands only.** Every operation on an OpenClaw database or credential store uses a documented OpenClaw command from the pinned commit. OCE never opens or writes one. Workspace files are copied as plain files.
2. **Scratch first.** The archive is verified and extracted in memory-backed, size-limited scratch that only the restore Pod mounts. The full extraction never touches the claim.
3. **Verify before publishing.** In scratch, the stage builds the restore set and checks it with upstream output. A saved sign-in, a blocking class or an upstream refusal ends the stage. Nothing has been written to the claim at that point.
4. **Client identity.** The restore carries only the disposable test source's matching client credential. A fresh client identity for a restored SQLite store needs upstream rebinding support, which is later work. The test source is stopped and deleted, so the identity is never live twice.
5. **Evidence.** The stage writes a restore marker to the claim before its first state write. It writes completion evidence, naming the archive digest, after its last. Both sit outside every path that the Gateway mounts, so a running Gateway cannot change them.
6. **Once.** One restore Pod runs per claim, with a time limit. Matching evidence skips the stage on a later deployment, like the [workspace setup marker](../../docs/flows/workspace-files.md). When the Pod has ended and the claim holds a marker without evidence, the stage fails for good. A claim that already holds OpenClaw state and no marker also fails the stage.
7. **Isolation.** The restore Pod gets no model credential, no ServiceAccount token and no network access.
8. **Disposal.** The fixture finishes the stage, in success or failure, only after it has seen the restore Pod gone. Process exit is not enough.

**Completion gate.** Before allowing the test Gateway workload, the fixture checks the claim for the restore marker and matching completion evidence. Missing or mismatched evidence blocks startup, including after a test worker restart or redeployment. Ordinary Gateways have no new startup check.

### What upstream documents today

The restore test uses these documented operations.

- [`backup restore`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md#restore-a-full-archive) verifies first and extracts into a fresh directory. The result still holds saved sign-ins in the shared and Agent databases, so it cannot be published as it is.
- [`backup git create --exclude-secrets`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md#versioned-git-backups) leaves out named credential tables and keys from both databases and records what it left out. `backup git restore` builds a fresh verified database with history and referenced cold transcripts. Upstream says such a restore needs devices paired again and providers signed in again. The runtime image already ships `git`.
- [`openclaw approvals get`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/approvals.md) reads stored approvals offline.

Restore the full archive in scratch, then use a secret-excluding Git backup and restore for both SQLite databases. Include only the matching `client` directory from the full extraction.

**Offline probe, 2027-01-01.** On OpenClaw `8ed97a8d`, the control without the client store failed Doctor (exit 1) and startup (exit 78). For synthetic archive `a5a88e6cdc6b774c4f65ff4ae7adfeb832ac01282be63e686020ad8f8bab64fd`, the paired restore retained two sessions. After relocation, client Doctor passed and the CLI reported zero auth profiles, provider rows, OAuth profiles, configured channels and secrets-store entries. This is not a deployment or browser result.

If documented commands cannot meet every rule, the restore PR does not merge. The author records the failing rule and command output locally and reports the gap upstream only after human approval. OCE does not work around it.

### What is carried

| Class | Content | Result |
| --- | --- | --- |
| Carried | Matching test client store. Sessions and history. Test workspace files chosen by path and digest. | Restored unchanged. |
| Not carried | Saved credentials: model provider keys and auth profiles, channel tokens, OAuth sign-ins, other device identities and tokens, the secrets store. Archived configuration, including channel and plugin settings. Media files. Source grants. | Left out. Never blocks. |
| Blocks restore | Stored execution approvals or allowlists. A plugin that is not bundled, because upstream does not scan custom plugin data for credentials. Unsafe paths. History that upstream cannot verify. Any saved sign-in still in the restore set. | Stage ends in scratch with the category. |

The model credential comes only from the new Credential Source.

### Channels

The test Configuration has no channels. Kubernetes Compute refuses an Embedded deployment with an enabled channel at admission (HTTP 400), before any candidate revision exists. This applies to the first deployment and a redeploy after a failed first start. As a defensive check only, the test worker verifies that the restore target has no channels. Phase 1 never enables a channel. When channels may be added is a Phase 2 question.

### Outcomes

| Outcome | What the deployment shows | What remains |
| --- | --- | --- |
| Refused in scratch | First deployment failed with the category | Claim as the Driver created it. No marker. No Gateway. |
| Interrupted after the marker | First deployment failed | Marker without evidence. The Gateway can never start. The test [deletes the Agent](../../docs/reference/agents.md#deletion), which removes the claim. |
| First start failed after a complete restore | Ordinary deployment failure | Restored state kept. Redeploy without a second restore. |
| Success | Running Agent | Evidence on the claim. Restore Pod gone. |

Every deployment of the test Agent uses the same fixture and completion gate, including competing deployments.

### Custody and access

The archive holds only data that the test wrote. It lives in test-owned storage on the test cluster and in restore scratch. The test deletes the Agent and the test Gateway, and lane cleanup deletes the cluster. Custody of a real archive is a Phase 2 design.

Phase 1 adds no access rule and copies no grant. The Agent lives in the suite's own test Installation.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

No changes. Phase 1 adds no stage, start check or restore argument to the shipped Kubernetes Compute Driver. The test worker entry and k3d fixture own the experiment. Moving the restore or its completion gate into shipped code requires a successful feasibility run and a supported caller agreed in the Phase 2 RFC amendment.

## Simplifications

This revision removes the whole intake surface: upload, archive digest list, bootstrap record, pilot profile, import record, review digest, file selection API, worker reauthorization, receipt recovery for imports, and the Readers and Content notices. Each existed only to bound who could ingest what.

The fixture tests the real first deployment without adding a permanent startup check for an operation that no supported caller can request.

No infrastructure simplifications elsewhere.

## Acceptance Criteria

The restore PR proves these on disposable k3d before it merges. The [plan](../plans/20261227-gateway-import.md#acceptance-checks) maps each to a check.

- **AC-1:** Given a real `openclaw backup create --verify` archive made inside the test, the restore completes. In browser chat the administrator opens a known restored session, sees its old messages and gets a real model reply there. Session and reply are still there after Pod replacement.
- **AC-2:** The run records the OpenClaw version of the archive and of the image. The archive digest is the same before and after.
- **AC-3:** The credential check finds the synthetic sign-in in the full extraction and finds none in the restore set, before any write to the claim. After start, upstream commands find no saved credential in either database. Only the matching client credential is carried. The source Gateway is gone before target startup. Only the new Credential Source supplies the model key.
- **AC-4 (future Attach):** Not part of this RFC's Phase 1. The ID stays reserved.
- **AC-5:** Of two workspace files, the test selects one. Only that file is in the live workspace, and it matches its digest.
- **AC-6:** Every row of [Outcomes](#outcomes) is shown, including an archive with a stored approval and a restore Pod killed after the marker. Kubernetes Compute refuses a redeploy with an enabled channel at admission. It creates no new revision and makes no change to the workload.
- **AC-7:** The production entry points, shipped Drivers, configuration schemas, API routes, migrations, chart values and CLI commands do not change. Ordinary deployments run without the fixture or a completion check.

## Delivery and verification

[#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062), then one restore-proof PR. The offline probe above does not establish end-to-end success.

[#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102) holds the intake code. It is not part of this chain and must not land under Phase 1.

## Rationale and alternatives

This revision reverses earlier choices in this RFC:

- **Pilot intake.** The install-time flag, the digest list and the bootstrap record each narrowed who could upload. None could stop a regular Installation whose installer opted in. Removing the surface answers the finding. Narrowing it again would not.
- **`occ` import, review and file selection.** They served the intake. The test now chooses the files.
- **Readers notice and reauthorization.** They disclosed or rechecked who could read a real person's history. Phase 1 has only test data in a test Installation.

Alternatives considered:

- **Keep an intake and bind it to the fixture.** The fixture would have to prove its identity to OCC. Anything a fixture can present, an installer can present. Phase 1 confines the restore to the fixture by having no intake.
- **An environment variable or hidden setting as the trigger.** A deployment could set it. An argument in code cannot be set by someone who only installs or configures the product.
- **Wait for isolated execution.** That delays the evidence on whether upstream restore works at all. Phase 1 ingests nothing real, so it needs no isolation decision.

## Unresolved questions

None blocks Phase 1.

**For maintainers, before any Phase 2 work:** how are ordinary Installations excluded, or on what terms are real archives accepted?

1. Intake only after isolated execution is available.
2. Intake earlier, with explicit maintainer acceptance of the exposures: tools that can read the model credential, unscanned restored content that can reach the model provider, and restored history readable under existing Installation policy.
3. No intake. Keep the restore as a proven stage and document an operator procedure.

Phase 2 needs an amendment to this RFC. #9102 waits for it.
