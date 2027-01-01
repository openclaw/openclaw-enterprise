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

This RFC is delivered in phases. Phase 1 is a proof with no product surface. One restore-proof PR adds a restore stage to Kubernetes Compute and one end-to-end test in the existing k3d suite. The test makes a real backup of a throwaway test Gateway. It restores the history into a new Embedded Agent with upstream OpenClaw commands and continues an old conversation in browser chat. Saved credentials are not carried.

Phase 1 adds no API, no CLI command, no Helm value, no upload and no import record. No Installation can ingest an archive. A product intake is Phase 2. It is future work and needs a maintainer decision first.

## Motivation

A new Agent starts without its predecessor's history. Copying a whole Gateway home by hand also copies sign-ins and grants. Main can restore a managed Gateway's own matched databases. It cannot bring standalone history into a new Agent.

Two things are unproven.

- **The restore.** Upstream says full archives have [no credential-redaction option](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md#secrets-in-full-archives) and advises a fresh start to avoid carrying sign-ins. Nobody has shown that documented commands on the pinned image can keep history and drop credentials.
- **The intake boundary.** Earlier revisions proposed a pilot behind an install-time opt-in. Review found each time that any installer can opt in, so a production Installation could ingest a real backup. An Installation cannot prove that it is disposable.

Phase 1 tests the first with a real run and removes the second.

## Goals

- Show with a real run whether documented upstream commands on the pinned image can keep history, leave out saved credentials and give the Gateway a fresh client identity.
- Write nothing unverified to an Agent's claim. Never start a Gateway on a partial restore.
- Ship nothing that lets an Installation ingest an archive.

## Non-goals

Phase 2 or later: an import API, CLI command, upload, import record, Helm value or Console page. Real operator archives. Reader or audience rules. Archives from another OpenClaw version.

Also out: production import, Dedicated or isolated execution, channels and plugins, content scanning, history conversion, direct database writes, and Attach (managing a Gateway where it already runs).

## Proposal

### What Phase 1 adds

| Part | Owner | Who can reach it |
| --- | --- | --- |
| Restore stage | Kubernetes Compute, inside the first deployment | Only a Driver constructed with a restore source. Only test code passes one. |
| Start guard | Kubernetes Compute, before OpenClaw starts | Every Gateway. It can only refuse a start. |
| Restore test | The `gateway-routing` lane of the k3d suite | Test runs |

The **restore source** tells the Driver which Agent receives which archive. It exists only as an argument in code, passed when the Driver is constructed. It is not in the Driver's configuration schema, and that schema rejects unknown properties. So no configuration file, environment variable, Helm value or API request can set it. The production API and worker entry points never pass one, and a check in the restore PR fails if that changes. The test passes one through a worker entry that the test owns.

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
4. **Restore.** The worker calls `prepareRevision` as today. The Driver creates the Agent's Gateway claim as today. This Driver has a restore source for this Agent, so it runs the restore stage before it creates the Gateway workload. The stage reports pending while it runs, like any [unfinished preparation](../../docs/reference/drivers/compute.md#production-revision-stages).
5. **Start.** With completion evidence on the claim, the existing start, schema maintenance and model check run.
6. **Proof.** The bootstrap human administrator opens browser chat. They see the old sessions and get a real model reply in one of them. The test replaces the Gateway Pod and checks again.

No claim exists before the first deployment. So the restore is a Driver stage, not a step before `deploy-first`.

### Restore stage

1. **Upstream commands only.** Every operation on an OpenClaw database or credential store uses a documented OpenClaw command from the pinned commit. OCE never opens or writes one. Workspace files are copied as plain files.
2. **Scratch first.** The archive is verified and extracted in memory-backed, size-limited scratch that only the restore Pod mounts. The full extraction never touches the claim.
3. **Verify before publishing.** In scratch, the stage builds the restore set and checks it with upstream output. A saved credential, a blocking class or an upstream refusal ends the stage. Nothing has been written to the claim at that point.
4. **Fresh client identity.** The source's device identities and tokens are not carried. The Gateway's client store is created for the restored shared database at its final path by a supported upstream operation.
5. **Evidence.** The stage writes a restore marker to the claim before its first state write. It writes completion evidence, naming the archive digest, after its last. Both sit outside every path that the Gateway mounts, so a running Gateway cannot change them.
6. **Once.** One restore Pod runs per claim, with a time limit. Matching evidence skips the stage on a later deployment, like the [workspace setup marker](../../docs/flows/workspace-files.md). When the Pod has ended and the claim holds a marker without evidence, the stage fails for good. A claim that already holds OpenClaw state and no marker also fails the stage.
7. **Isolation.** The restore Pod gets no model credential, no ServiceAccount token and no network access.
8. **Disposal.** The Driver finishes the stage, in success or failure, only after it has seen the restore Pod gone. Process exit is not enough.

**Start guard.** Kubernetes Compute does not start OpenClaw on a claim that holds a restore marker without matching completion evidence. The check reads only the claim. So it holds after a worker restart and for every later deployment of that Agent. On a claim with no marker, nothing changes.

### What upstream documents today

The restore PR starts from these documented operations. None has run in this flow.

- [`backup restore`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md#restore-a-full-archive) verifies first and extracts into a fresh directory. The result still holds saved sign-ins in the shared and Agent databases, so it cannot be published as it is.
- [`backup git create --exclude-secrets`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md#versioned-git-backups) leaves out named credential tables and keys from both databases and records what it left out. `backup git restore` builds a fresh verified database with history and referenced cold transcripts. Upstream says such a restore needs devices paired again and providers signed in again. The runtime image already ships `git`.
- [`openclaw approvals get`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/approvals.md) reads stored approvals offline.

A candidate sequence is: full restore in scratch, a secret-excluding Git backup of that staged state in scratch, then a Git restore into fresh databases.

One gap is known. At the pinned commit the client store records the shared database by path and inode. Ordinary startup does not rebind it. The documented Doctor repair for a missing client store covers PostgreSQL state only. So rule 4 may need an upstream change.

If documented commands cannot meet every rule, the restore PR does not merge. The author reports the gap upstream. OCE does not work around it.

### What is carried

| Class | Content | Result |
| --- | --- | --- |
| Carried | Sessions and history. Test workspace files chosen by path and digest. | Restored unchanged. |
| Not carried | Saved credentials: model provider keys and auth profiles, channel tokens, OAuth sign-ins, device identities and tokens, the secrets store. Archived configuration, including channel and plugin settings. Media files. Source grants. | Left out. Never blocks. |
| Blocks restore | Stored execution approvals or allowlists. A plugin that is not bundled, because upstream does not scan custom plugin data for credentials. Unsafe paths. History that upstream cannot verify. Any saved credential still in the restore set. | Stage ends in scratch with the category. |

The model credential comes only from the new Credential Source.

### Channels

The test Configuration has no channels. While a Driver has a restore source for an Agent, it refuses to prepare any revision of that Agent with an enabled channel. That covers the first deployment and a redeploy after a failed first start. Phase 1 never enables a channel. When channels may be added is a Phase 2 question.

### Outcomes

| Outcome | What the deployment shows | What remains |
| --- | --- | --- |
| Refused in scratch | First deployment failed with the category | Claim as the Driver created it. No marker. No Gateway. |
| Interrupted after the marker | First deployment failed | Marker without evidence. The Gateway can never start. The test [deletes the Agent](../../docs/reference/agents.md#deletion), which removes the claim. |
| First start failed after a complete restore | Ordinary deployment failure | Restored state kept. Redeploy without a second restore. |
| Success | Running Agent | Evidence on the claim. Restore Pod gone. |

Any deployment of the Agent passes the same stage and guard. So no competing deployment can start the Gateway first.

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

The `ComputeDriver` interface does not change. There is no new property, method or worker call. The restore runs inside the existing `prepareRevision`.

Kubernetes Compute changes, proposed for human review before implementation:

- A restore source accepted only at construction, outside the configuration schema.
- The restore stage after the existing claim stage, for an Embedded Agent on a claim with no OpenClaw state.
- The start guard.
- Refusal of enabled channels for an Agent with a restore source.

The Helm chart, the Driver configuration schema, and the IAM, Configuration, Sandbox and Secret Drivers: No changes.

## Simplifications

This revision removes the whole intake surface: upload, archive digest list, bootstrap record, pilot profile, import record, review digest, file selection API, worker reauthorization, receipt recovery for imports, and the Readers and Content notices. Each existed only to bound who could ingest what.

A test-only helper with no Driver change would be simpler. It cannot work, because the Driver creates the claim during the first deployment and owns the start decision.

No infrastructure simplifications elsewhere.

## Acceptance Criteria

The restore PR proves these on disposable k3d before it merges. The [plan](../plans/20261227-gateway-import.md#acceptance-checks) maps each to a check.

- **AC-1:** Given a real `openclaw backup create --verify` archive made inside the test, the restore completes. In browser chat the administrator opens a known restored session, sees its old messages and gets a real model reply there. Session and reply are still there after Pod replacement.
- **AC-2:** The run records the OpenClaw version of the archive and of the image. The archive digest is the same before and after.
- **AC-3:** The credential check finds the synthetic sign-in in the full extraction and finds none in the restore set, before any write to the claim. After start, upstream commands find no saved credential in either database. The Gateway has a new client identity and uses only the new Credential Source.
- **AC-4 (future Attach):** Not part of this RFC's Phase 1. The ID stays reserved.
- **AC-5:** Of two workspace files, the test selects one. Only that file is in the live workspace, and it matches its digest.
- **AC-6:** Every row of [Outcomes](#outcomes) is shown, including an archive with a stored approval and a restore Pod killed after the marker. A redeploy with an enabled channel is refused.
- **AC-7:** The configuration schema rejects a restore source. The production entry points pass none. The PR changes no API route, migration, chart value or CLI command. Ordinary deployments behave as on main.

## Delivery and verification

[#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062), then one restore-proof PR. Nothing here has run as a restore. The only proof so far is the standalone capture in the PR description.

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

**For the restore PR:** whether rule 4 can be met at the pinned commit, or needs an upstream change first.
