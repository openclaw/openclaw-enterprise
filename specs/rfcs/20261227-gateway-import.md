---
status: Proposed
implementation_status: Partially implemented
author: roboclaw-bot
---

# Proposal: Bring a standalone OpenClaw Gateway into OCE

- **ID:** RFC-20261227-gateway-import
- **Created:** 2026-12-27
- **Last updated:** 2026-12-27
- **RFC PR:** [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Implementation plan:** [Migrate a standalone Gateway](../plans/20261227-gateway-import.md)

## Summary

Recommend **Migrate** first: restore conversations and reviewed settings from a
verified backup into a new OpenClaw Enterprise (OCE) Agent. **Attach** would
manage the original Gateway, including on macOS. Both remain proposals.
[Current checks](../../docs/flows/gateway-import.md) do not upload or restore backups.

## Motivation

[Provisioning](../../docs/flows/agent-provisioning.md) omits sessions. Copying the
Gateway home imports sign-ins and grants. [SSH Compute](../../docs/reference/drivers/ssh-compute.md)
refuses foreign units.

## Goals and limits

Support one native `main` Agent, SQLite, default workspace and Dedicated
OpenClaw on single-cluster Kubernetes with a [worker-capable Sandbox](../../docs/reference/harness-execution.md#native-worker-support).
Keep [one Gateway per Agent](../../docs/design.md#details) and separate Harness storage.
Refuse other layouts before provisioning. Never merge histories, replace an
Agent or run both copies.

## Proposal

### Check versions without uploading

`occ agent import --check-target-version --archive FILE` verifies the full
backup locally before preview. Send only its version and request ID. A match
never authorizes restore; `--check` remains read-only.

### Migrate: preview before creating an Agent

1. Stop writes before `openclaw backup create --verify`. Databases are consistent
   individually. Keep the source stopped through cutover and retain it for recovery.
2. `occ agent import --archive FILE --name NAME` shows the destination and asks
   for upload consent. After authorization, stream into encrypted Compute staging.
   Reject URLs and server paths. Enforce Installation limits on uploaded bytes,
   expansion, entries and retention. Check each destination volume separately.
3. Run `openclaw backup verify` without network access in the target image. Require a complete
   SQLite inventory. Reject unsafe or duplicate paths, links, config-only or
   local-companion backups, PostgreSQL and unsupported schemas. Never execute
   archived code, load plugins or resolve host secrets.
4. Compare manifest `runtimeVersion` with the installed OpenClaw package, not
   the OCE release. Reject missing or unequal versions. Name both versions;
   advise selecting a matching image or upgrading and backing up a separate
   source copy. Recheck the image digest before deployment.
5. Build a new [Configuration](../../docs/reference/configuration.md) from recognized
   nonsecret settings in `openclaw.json` and archived includes. Apply normal
   schema and Driver checks. Report paths, decisions, reasons and remedies, never
   values. Replace `gateway.bind` and `gateway.auth`. Flag host paths, plugins,
   missing files and excluded transcripts. Require confirmation for omissions.
   Block apply on missing required data or unresolved credentials.

### Protect the archive and every temporary copy

The [verifier](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/commands/backup-verify-spool.ts#L167)
writes uncompressed snapshots under the OS temporary directory. Before accepting
bytes, Compute must provide private, encrypted storage per import for the upload,
verifier scratch, extracted files, database journals and conversion output.
Run the helper with a read-only root. Point its home, working directory,
`TMPDIR`, `TMP`, `TEMP` and restore target into that storage. Check the actual
temporary directory and mounts before verification. Refuse unprotected disks,
shared scratch and fallback paths. Charge simultaneous copies against the quota.
Only the isolated helper can read the raw archive. Do not buffer it on API or
proxy disks, retain snapshots or include helper output in diagnostics.

Compute stops all writers and revokes access on failure, cancellation, expiry
or completion. Delete the temporary copies and their encryption key. Reconcile
cleanup after a crash, audit unresolved cleanup and retry until verified. Keep
redacted status and receipts, never recoverable uploads.

### Review the workspace separately

Show a private manifest of normalized relative paths, sizes, digests and proposed
dispositions. Admit regular files only. Reject traversal, aliases, duplicate or
colliding paths, links and conflicts with platform files. Never restore ownership,
executable bits, repository metadata, credentials, hooks or installed extensions.

[OpenClaw reads workspace instructions](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/concepts/agent-workspace.md#L90).
Start with destination defaults. The operator can activate `AGENTS.md`,
`SOUL.md`, `IDENTITY.md` or `USER.md` only by reviewing each file locally and
approving its exact path and digest. Use the existing [bootstrap limits](../../packages/contracts/src/workspace-setup.ts).
Exclude other startup files, nested instructions, automatic memory inputs,
Skills and unclassified active content. Report omissions before apply. Never
place excluded files in the live workspace, even in a hidden directory.

Explicitly select documents and destinations the runtime never auto-loads.
Report relocations such as `memory/project.md` to `imported/project.md`. Do not
trust extensions. Files and history never authorize access or tool use.

### Apply the reviewed result

Select a [Credential Source](../../docs/reference/credential-sources.md). Enroll fresh
static keys only through TokenService's Source enrollment API. After enrollment
or rebinding, renew upload consent and POST the archive and Source ID to
`import-preview`. Confirm the result and apply the new preview ID. Neither GET
nor Apply changes frozen bindings.

Require fresh OAuth and Gateway credentials. Ignore archived endpoints. Use
`harnessAuth` for models and [SecretRefs](../../docs/reference/configuration/secrets.md)
for Gateway settings. Exclude credential values from Configuration, revisions,
work, reports, logs and audit.

Report channel omissions. Exclude channel settings, credentials and network grants. [Slack Socket Mode](../../docs/reference/drivers/slack-channel.md#credential-validation)
receives messages without an inbound route. Channels require separate authorized
deployment after activation.

`occ agent import --apply PREVIEW_ID --receipt FILE` fetches the OpenClaw
Control Plane (OCC) preview. Prompt for destinations; omit files by default.
Before displaying instructions locally, require `--archive FILE` and verify
archive and file digests against OCC. Confirm paths, digests, omissions,
activations and deployment mode. Only `--development` selects development.
Preserve deployment checks.

Save actor, OCC origin, Installation, Namespace and the complete request in a
new private receipt before sending. Exclude file paths, contents and credentials.
After a lost reply, `occ agent import --resume FILE` resends it to the same
destination without rereading inventory or changing IDs.

Dashed: proposed. Solid: existing provisioning.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Backup["<b>Operator</b><br/>Full backup"]
  Preview["<b>Import preview</b><br/>Verify and report"]
  Provision["<b>OCC provisioning</b><br/>Create new Agent"]
  Compute["<b>Compute</b><br/>Prepare first revision"]
  Restore["<b>Restore gate</b><br/>Check private state"]
  Start["<b>Gateway</b><br/>Start and verify"]
  Hold["<b>Blocked</b><br/>No Gateway start"]
  Backup -.-> Preview
  Preview -.->|confirmed| Provision
  Provision --> Compute
  Compute -.-> Restore
  Restore -.->|complete| Start
  Restore -.->|failed or uncertain| Hold
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef owner fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  class Backup actor
  class Preview,Restore,Hold gate
  class Provision,Compute,Start owner
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Restore state before first start

[OpenClaw archives](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md)
can contain sign-ins in both shared and agent databases. Verification does not
remove them. Run `openclaw backup restore FILE --target DIR` in private staging,
never on the live volume. Use an OpenClaw-owned conversion to transfer session
history, referenced cold transcripts and supported durable state into clean
stores. Keep the [state and client database binding](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage)
valid for the new identity. Exclude old device grants, saved sign-ins, pending
deliveries, approvals and schedules. Do not copy raw databases or replay jobs.
**Dependency:** refuse import without a supported conversion that verifies
this separation and preserves session links.

Compute restores the clean stores to a fresh Agent-owned Gateway volume.
Exclude other writers; a ReadWriteOnce claim alone does not guarantee this.
Restrict initial access to the importing operator and authorized administrators, or refuse.

Reserve the Sandbox instance and initialize its workspace without enrollment
or Harness execution. Bind durable receipts to Agent, archive digest, workspace
manifest and storage identities. Verify both before starting the enrollment-only
Gateway. Enroll the reserved instance and recheck its workspace receipt before
Harness activation. Only then admit authorized users. Hold partial writes or identity changes for recovery;
never overwrite later work. Recover lost replies from provisioning status.
Report retained resources, including enrolled Sources. Preserve shared Sources.
Stop and isolate failed targets before restarting the source.

### Attach: design only

Recommend an enrolled-host Compute Driver: outbound authentication, instance
identity, launchd on macOS and systemd on Linux. Bind one Gateway to one Agent
by short-lived challenge and local confirmation, not SSH or URL. Scope settings,
restart and health to that instance and its capabilities. Refuse unsupported
policy or credential delivery. Disconnect blocks new operations; health becomes
unknown. Detach revokes access but preserves files and service.

## Interface changes

### APIs

`POST /namespaces/:namespaceId/agents/import-version-checks` accepts only
`{requestId, backupVersion}`; return a work handle. Reject changed replay input.
`GET /:checkId` on that route returns status, expiry and, after completion,
both versions and their comparison. No preview ID or archive digests.

`POST /namespaces/:namespaceId/agents/import-preview` accepts the archive,
name, model and Source IDs. Return preview ID, frozen Source IDs, expiry,
redacted report, Compute's archive SHA-256, private inventory and its digest
covering files, option IDs, destinations and actions. `GET /:previewId` repeats
that unexpired response after reauthorizing actor, Installation and Namespace.
Never return file contents.

`POST /namespaces/:namespaceId/agents/provision` adds:
`{kind: "gatewayImport", requestId, previewId, inventoryDigest, optionIds, development}`.
Fingerprint the whole body; reject extra fields. In the [transaction](../../packages/occ/src/agent-provisioning-requests.ts),
authorize and first look up Namespace, actor and request ID. Reauthorize saved
work: matching fingerprints return its handle even after cleanup; changes conflict.
Neither reads staging or queues work.

Only new requests lock unused, unexpired previews. Resolve frozen name,
Configuration, Dedicated mode and `harnessAuth` server-side. Recheck owner,
grants, archive digest, image, Sources and policy. Reject changed inputs and
missing, duplicate or unknown choices. Atomically bind selections, consume
preview and enqueue. Set a separate job cleanup deadline.

### IAM

Require Namespace `agent:create` and `configuration:create` before upload and
for version checks. Reauthorize the original actor at dispatch and result read.
Check `credential_source:create` for enrollment and `credential_source:operate`
on each selected Source. Preserve [provisioning checks](../../packages/occ/src/agent-provisioning-requests.ts),
including exact Agent deployment authority and Agent principal grants. Recheck
before effects. Audit actor, destination, result and denials without content.

### Database entities

Key checks by Installation, Namespace, actor and request ID. Bind results to the
image digest. Results expire after 15 minutes; cleanup does not. Allow one
execution and two unsettled checks per Namespace. On first takeover after
lease loss, atomically invalidate the claim and persist cleanup-only status
and permanent slot disposition under lease and Namespace lock.

Release early only without a recorded Job UID. Otherwise retain the slot through
verified cleanup: gate updates may be in flight. Reconcile late CREATEs. Neither
late UIDs nor takeovers reclaim freed slots. Recovery cannot dispatch or release
gates. Replay returns cleanup pending, interrupted after cleanup, or expiry.
Two unsent CREATEs can block admission indefinitely. Investigate privately.
Retry fairly with delays; never discard cleanup.

Persist preview owner, expiry and opaque staging references in PostgreSQL; bind
the confirmed selection digest to one request. Keep manifests and imported
contents, including approved instructions, in protected staging, never
`initialWorkspaceFiles`, `agent_provisioning_work.plan` file fields,
`workspace_setups` or the bootstrap Secret. Sandbox reads approved files through
the protected handoff. Only the live destination retains approved copies after
cleanup. Retain restore status and volume identities.

### Driver contracts

Only the worker measures the package in an isolated, time-limited Job.
Compute verifies the platform manifest against its digest; offline k3d may
supply `images.gatewayManifestBase64`. Refuse indexes, changed images and
unverified results. Persist intent and evidence pinning cluster and Namespace
UIDs before CREATE. Drift cannot prove cleanup.

Compute returns pending observations instead of blocking lifecycle work.
Under lease, atomically save progress and defer. Only deliberate deferral
permits reauthorized continuation of the same Job, never another CREATE.

Pre-upload checks require one managed Restricted tenant and one serving API
server. Independently [verify Pod denial](../plans/20261227-gateway-import.md#1-check-the-target-version-without-uploading)
before enabling workers. Reserve Jobs for the authenticated worker's fixed,
gated checks. Gate every Pod the distinct Job controller creates. Match request
Namespace and verified creator, not labels or names. Leave Deployment Pods and
other Namespaces unaffected. No new worker/API grants. Without evidence, refuse
before CREATE. Exclude preview and restore Jobs.

Protect updates, deletes and both binding endpoints. Only the worker releases
gates after lease-bound UID recording. Name reuse never transfers eligibility.
Fence writers and verify cleanup before decommissioning. For late Jobs, verify
ownership, record UID under lease and delete the Job with that UID precondition
and foreground propagation. Never release gates or retry CREATE during recovery.
Verify Job and dependent Pod absence. Withhold terminal results until verified
cleanup or confirmed non-creation. Confirmed rejection proves non-creation;
expiry and absence do not.

Optional [Compute](../../packages/contracts/src/drivers/compute/index.ts) initial state validates placement and capacity,
accepts an Agent-bound restore reference in `prepareRevision`, reports completion
or refusal and cleans staging. Restore before creating the Gateway Deployment.
Unsupported Drivers refuse import.

Extend [Sandbox](../../packages/contracts/src/drivers/sandbox/index.ts) with
optional workspace validation, pre-enrollment staging and reserved-instance
activation. Keep the bootstrap Secret separate. Compute supplies an immutable
manifest digest, setup ID and one-use approved-file reference scoped to
Namespace, Agent and Sandbox instance. Sandbox validates paths and storage
limits before writes, locks setup, verifies files and records workspace
completion. Return a receipt or refusal. Recover lost replies from the receipt,
not stream replay. Deny raw-backup and Gateway-claim access. Reject unsupported
providers before upload.

Attach separately needs enrollment, observation, scoped control and release
without destruction. Keep SSH ownership checks unchanged.

## Simplifications

Reuse provisioning, Credential Sources and deployment status. Image tags cannot
verify package versions.

## Acceptance Criteria

Use disposable k3d (`occ dev up`), PostgreSQL, IAM, TokenService, Kubernetes
Compute and a matching runtime. All criteria remain open.

- **AC-1:** Create several sessions, workspace files, a non-default setting
  and a disposable credential on a real Gateway. Run
  `openclaw backup create --verify`. Preview and apply with authorization.
  Compare the report with the saved Configuration. Verify the Source binding
  and credential absence from Configuration and restored sign-ins. Observe
  restore completion before first start. Verify histories and workspace across Pod
  replacement. With a test credential, continue an imported conversation and
  verify the model reply. Record missing model proof separately.
- **AC-2:** Before upload, verify a match and refuse an older backup with both
  versions and a remedy. Stop another Agent during inspection. Verify Job
  cleanup; repeat comparison at preview.
  Interrupt before CREATE; separately delay CREATE past takeover. A second check
  must finish without redispatch. Verify foreground cleanup without gate release;
  crash after recording the late UID without reclaiming the slot. Verify the
  two-unsettled limit, placement-drift refusal and known-UID retention through
  in-flight gate updates and cleanup. Test corruption, unsupported layouts,
  wrong Namespace and revoked grants: errors, audited denials, no unauthorized
  writes or Gateway start.
- **AC-3:** Apply from a fresh CLI. Lose the reply; replay after cleanup.
  Expect one handle and Agent. Refuse changed choices and expired unused
  previews. Interrupt restore; verify no start on partial state. Stall enrollment;
  verify no channel traffic through activation.
- **AC-5:** Verify file bytes for a nested document and approved startup file
  in the real Harness. Keep unapproved instructions and hooks absent. Reject
  changed approval digests; preserve later edits on retry. Refuse unsupported
  Sandboxes before upload and changed destinations before queuing. Verify an
  instruction marker stays absent from PostgreSQL work and setup rows, backups
  and Secrets.
- **AC-6:** Verify scratch mounts and quotas during verification and extraction.
  Interrupt each stage; restart the worker. Check for no readable copies after
  cleanup or timeout and an audit record for failed cleanup.
- **AC-4 (future Attach):** On disposable macOS and Linux, pair, inspect, restart
  and detach. Refuse second owners and commands after revocation. Preserve
  the original service and files.

## Unresolved questions

| Decision for reviewers | Recommendation and reason |
| --- | --- |
| Product: first path? | Migrate. Reuse the Agent lifecycle. |
| Platform: verification location? | Isolated staging with consent. Verify the exact restored bytes. |
| Runtime: older backups? | Require matching versions and verified schemas until upgrade pairs pass continuity checks. |
| Storage: initial layouts? | One SQLite agent. Avoid cross-agent disclosure and external database writes. |
| Security: archived identities? | Fresh identities and explicit Sources. Old grants cannot authorize OCE access. |
| Sandbox: workspace trees? | Separate handoff. The bootstrap Secret cannot preserve a tree. |
| Security: instructions active by default? | No. Startup reads require file-specific consent. |
| Architecture/security: reserve tenant Jobs for inspection? | Recommend independent commissioning; unrelated Jobs need another Namespace. Otherwise refuse inspection. |
| Compute: SSH for macOS? | Enrolled-host Driver. Linux units cannot express launchd or non-destructive detach. |

## Delivery and verification

Prove conversion before apply. Record commands, redacted results and gaps.
Qualify Attach separately.
