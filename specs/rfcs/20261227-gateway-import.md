---
status: Proposed
implementation_status: Not implemented
author: roboclaw-bot
---

# Proposal: Bring a standalone OpenClaw Gateway into OCE

- **ID:** RFC-20261227-gateway-import
- **Created:** 2026-12-27
- **Last updated:** 2026-12-27
- **RFC PR:** [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Implementation plan:** [Migrate a standalone Gateway](../plans/20261227-gateway-import.md)

## Summary

Recommend **Migrate** first. A verified OpenClaw backup supplies conversations
and reviewed settings to a new OpenClaw Enterprise (OCE) Agent.

**Attach** proposes management on the existing host, including macOS. Both paths
are unavailable. These are recommendations for review, not maintainer decisions.

## Motivation

[Provisioning](../../docs/flows/agent-provisioning.md) omits sessions. Copying the
Gateway home imports sign-ins and grants. [SSH Compute](../../docs/reference/drivers/ssh-compute.md)
refuses foreign units.

## Goals and limits

Start with one native `main` Agent, SQLite and the default workspace. Use
Dedicated OpenClaw on single-cluster Kubernetes with a [worker-capable Sandbox](../../docs/reference/harness-execution.md#native-worker-support).
Keep [one Gateway per Agent](../../docs/design.md#details) and separate Harness storage.
Refuse other layouts before provisioning. Never merge histories, replace an
Agent or run both copies.

## Proposal

### Check versions without uploading

Before preview, `occ agent import --check-target-version --archive FILE`
verifies a full backup locally and sends only its version and request ID.
A match cannot authorize restore. `--check` remains read-only.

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

Explicitly select documents and destinations the pinned runtime does not
auto-load. Offer `memory/project.md` as `imported/project.md`, outside memory.
Report relocation. A `.md` suffix does not establish safety. Treat files and imported
history as untrusted content, never as authority to grant access or run tools.

### Apply the reviewed result

For supported providers and channels, select a [Credential Source](../../docs/reference/credential-sources.md)
or explicitly enroll a static key through TokenService. Repeat preview with
its Source ID. Send new keys only to the Source enrollment API. Require fresh
OAuth login and Gateway credentials.
Do not infer a destination from an archived endpoint. Use `harnessAuth` for
models and [SecretRefs and bindings](../../docs/reference/configuration/secrets.md)
for Gateway settings. No credential values enter Configuration, revisions,
work records, reports, logs or audit events.

`occ agent import --apply PREVIEW_ID --receipt FILE` fetches the preview
from OpenClaw Control Plane (OCC). Default each file to omission. Prompt for
selection and destination. Before showing instructions locally, require `--archive FILE`
and match the archive and file digests against OCC's response. Confirm final
paths, digests, omissions, activations and deployment mode. Only explicit
`--development` sets `development: true`. Preserve normal deployment checks.

Save actor, OCC origin, Installation, Namespace and the complete request in a
new private receipt before sending. Exclude file paths, contents and credentials.
After a lost reply, `occ agent import --resume FILE` resends it to the same
destination without rereading inventory or changing IDs.

Dashed arrows show proposed steps. The solid arrow shows existing provisioning.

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

Before node setup, the Sandbox reserves the instance and initializes its workspace
without Gateway enrollment or Harness execution. Record durable receipts bound
to Agent, archive digest, workspace manifest and storage identities. Verify both,
start the Gateway, then issue node setup to the same instance. Recheck the workspace
receipt before starting the Harness. Allow user access only after node enrollment.
Hold partial writes or identity changes for recovery; never overwrite later
work. Recover lost replies from provisioning status. Report retained resources,
including enrolled Sources; never delete shared Sources. Stop and isolate failed
targets before restarting the source.

### Attach: design only

Propose an enrolled-host Compute Driver with outbound authentication, instance
identity and supervision: launchd on macOS, systemd on Linux. Bind one Gateway
to one Agent with a short-lived challenge and local confirmation. Retain host
files and service. Scope configuration, restart and health checks to that
instance and its reported capabilities. Refuse unsupported policy or credential
delivery. Disconnection prevents new operations; health becomes unknown. Detach
revokes access without deletion. URLs and SSH are not ownership.

## Interface changes

### APIs

`POST /namespaces/:namespaceId/agents/import-version-checks` accepts only
`{requestId, backupVersion}`. Return a work handle. `GET` on that route plus
`/:checkId` returns
status, expiry and, on completion, both versions and the comparison. Refuse
changed input on replay. Never issue a preview ID or archive digests.

`POST /namespaces/:namespaceId/agents/import-preview` accepts the archive,
name, model and Source IDs. Return the preview ID, expiry, redacted report,
Compute's archive SHA-256, private inventory and its digest covering files,
option IDs, destinations and actions. `GET /:previewId` on that route returns
the same unexpired response after reauthorizing the original actor, Installation
and Namespace. Never return file contents.

Add a distinct body to `POST /namespaces/:namespaceId/agents/provision`:
`{kind: "gatewayImport", requestId, previewId, inventoryDigest, optionIds, development}`.
Fingerprint this entire body. Reject extra fields. In the [transaction](../../packages/occ/src/agent-provisioning-requests.ts),
authorize and look up Namespace, actor and request ID first. Reauthorize saved
work. Matching fingerprints return the same handle even after cleanup. Changed
input conflicts. Neither case reads staging or queues work.

Only new requests lock an unused, unexpired preview. Resolve its frozen name,
Configuration, Dedicated mode and `harnessAuth` server-side. Recheck owner,
grants, archive digest, image, Sources and policy. Reject changed inputs and
incomplete, duplicate or unknown choices. Bind the selection and consume the
preview atomically with queuing. Job cleanup has a separate deadline.

### IAM

Require Namespace `agent:create` and `configuration:create` before upload and
for version checks. Reauthorize the original actor at dispatch and result read.
Check `credential_source:create` for enrollment and `credential_source:operate`
on each selected Source. Preserve [provisioning checks](../../packages/occ/src/agent-provisioning-requests.ts),
including exact Agent deployment authority and Agent principal grants. Recheck
before effects. Audit actor, destination, result and denials without content.

### Database entities

Queue checks by Installation, Namespace, actor and request ID. Bind results to
the image digest; expire them after 15 minutes, not cleanup. Recommend one
execution and at most two unsettled checks per Namespace. On first takeover
of started work, atomically save cleanup-only state and slot disposition and
invalidate the old claim under the current lease and Namespace lock. Later
UID discovery or takeover cannot reclaim a freed slot. Recovery cannot dispatch
or release gates. Replay returns cleanup pending, interrupted after cleanup,
or expiry.

Free the execution slot early only if no Job UID was recorded before takeover.
Gate release requires UID recording under a valid lease. Otherwise retain the
slot until verified cleanup: a gate update can already be in flight. Retain
late-CREATE cleanup after freeing the slot.

An unsent CREATE can remain unresolved indefinitely; two block admission.
Advise operator investigation privately, never expiry as a remedy. Use queue
retry delays and fair scheduling; never discard cleanup to admit work.

Persist preview owner, expiry and opaque staging references in PostgreSQL; bind
the confirmed selection digest to one request. Keep manifests and imported
contents, including approved instructions, in protected staging, never
`initialWorkspaceFiles`, `agent_provisioning_work.plan` file fields,
`workspace_setups` or the bootstrap Secret. Sandbox reads approved files through
the protected handoff. Only the live destination retains approved copies after
cleanup. Retain restore status and volume identities.

### Driver contracts

Add optional Compute version inspection and cleanup. Only the worker measures
the installed package in an isolated, time-limited Job. Verify platform manifest
bytes against the configured digest. Kubernetes Compute can take optional
`images.gatewayManifestBase64` from the Installation for offline k3d.
Reject indexes, unverified results and changed images. Persist CREATE intent
before sending. Compute must bind cleanup to the original physical placement
and require admission that preserves scheduling gates. Refuse unsupported
placements; OCC stores opaque evidence. Changed placement cannot prove cleanup.
Confirmed rejection proves non-creation; expiry and absent readback do not.
For late creation, verify ownership, record the UID under the current lease,
and delete that UID and its Pods without releasing gates. Never retry CREATE
as a cleanup fence. Publish no terminal comparison or refusal before verified
cleanup or confirmed non-creation. No archive storage is needed.

Add optional [Compute](../../packages/contracts/src/drivers/compute/index.ts)
initial state: validate placement and capacity; accept an Agent-bound restore
reference in `prepareRevision`; report completion or refusal; clean staging.
Kubernetes Compute completes restore before creating the Gateway Deployment.
Drivers without equivalent support refuse import.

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
prove package versions.

## Acceptance Criteria

Use disposable k3d with `occ dev up`, PostgreSQL, IAM, TokenService, Kubernetes
Compute and a matching runtime. No acceptance criterion is complete.

- **AC-1:** Create several sessions, workspace files, a non-default setting
  and a disposable credential on a real Gateway. Run
  `openclaw backup create --verify`. Preview and apply with authorization.
  Compare the report with the saved Configuration. Verify the Source binding
  and credential absence from Configuration and restored sign-ins. Observe
  restore completion before first start. Verify histories and workspace across Pod
  replacement. With a test credential, continue an imported conversation and
  verify the model reply. Record missing model proof separately.
- **AC-2:** Before upload, verify a matching version and refuse an older backup
  with both versions and a remedy. Verify Job cleanup. Repeat at preview.
  Interrupt before CREATE; separately delay CREATE beyond takeover. A second
  check must finish without redispatching the old request. Remove late Pods by
  UID without releasing gates. Crash again after recording the late UID; do not
  reclaim the freed slot. Verify the two-unsettled limit and changed-placement
  refusal. With a recorded UID, retain the slot through in-flight gate updates
  until cleanup.
  Try corruption, unsupported layouts, a wrong Namespace and grant revocation. Check
  errors, audited denials, no unauthorized writes and no Gateway start.
- **AC-3:** Apply from a fresh CLI. Lose the reply; replay after cleanup.
  Expect one handle and Agent. Refuse changed choices and expired unused
  previews. Interrupt restore; verify no start on partial state.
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
| Compute: SSH for macOS? | Enrolled-host Driver. Linux units cannot express launchd or non-destructive detach. |

## Delivery and verification

Prove conversion before enabling apply. Record commands, redacted output and
proof gaps per change. Qualify Attach separately.
