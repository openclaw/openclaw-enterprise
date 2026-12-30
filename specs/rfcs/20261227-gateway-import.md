---
status: Proposed
implementation_status: Not implemented
author: roboclaw-bot
---

# Proposal: Bring a standalone OpenClaw Gateway into OCE

- **ID:** RFC-20261227-gateway-import
- **Created:** 2026-12-27
- **Last updated:** 2026-12-30
- **RFC PR:** [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Implementation plan:** [Migrate a standalone Gateway](../plans/20261227-gateway-import.md)

## Summary

Recommend **Migrate** first: restore conversations and reviewed settings from a verified
backup into a new OpenClaw Enterprise (OCE) Agent. **Attach** would manage an existing
Gateway in place, including on macOS. Both remain proposals.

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

### Pre-upload target inspection: deferred

Defer separate target inspection: it cannot establish which image restores the
archive. Milestone 1 has no inspection Job, commissioning or version-check queue.
Compare versions inside the restore image; local checks cannot prove compatibility.

### Migrate: preview before creating an Agent

1. Stop writes before `openclaw backup create --verify`. Databases are consistent
   individually. Keep the source stopped through cutover and retain it for recovery.
2. `occ agent import --archive FILE --name NAME` shows the destination and asks
   for upload consent. After authorization, stream into encrypted Compute staging.
   Reject URLs and server paths. Enforce Installation limits on uploaded bytes,
   expansion, entries and retention. Check each destination volume separately.
3. In isolated staging, read the installed OpenClaw package version from the
   digest-pinned Gateway image. Compare it with the archived `runtimeVersion`,
   not the OCE release. Do this before restoring or opening a database. Reject
   missing or unequal versions. For a mismatch, show both versions and advise
   selecting a matching image or upgrading and backing up a separate source copy.
4. Run `openclaw backup verify` offline in that image. Bind the comparison to
   the verified manifest, archive digest and image digest. Recheck these before
   restore and refuse drift. Require a complete SQLite inventory. Reject unsafe
   or duplicate paths, links, config-only or local-companion backups, PostgreSQL
   and unsupported schemas. Never load archived plugins or resolve host secrets.
5. Build a new [Configuration](../../docs/reference/configuration.md) from recognized
   nonsecret settings in `openclaw.json` and archived includes. Apply normal
   schema and Driver checks. Report paths, decisions, reasons and remedies, never
   values. Replace `gateway.bind` and `gateway.auth`. Flag host paths, plugins,
   missing files and excluded transcripts. Require confirmation for omissions.
   Block apply on missing required data or unresolved credentials.

### Protect the archive and every temporary copy

Kubernetes import is opt-in. A separate allocator owns a dedicated bounded pool
on designated nodes. Only the allocator gets pool device and mount privileges,
not Compute or helpers.

Before upload, reserve private encrypted storage. Cap each import's archive,
[verifier spool](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/commands/backup-verify-spool.ts#L167),
extraction, journals, scratch and conversion output together. Pin the sole
writer per phase. Only the isolated helper reads the archive. Verify read-only
root, mounts, home, working and temporary directories, `TMPDIR`, `TMP`, `TEMP`
and restore target. Forbid fallback paths, API/proxy spooling and content logs.

Outside the tenant Namespace, durably bind each registration to original cluster,
Namespace UID, node, pool and allocation identities. The allocator serializes
creation and retirement. On completion, cancellation, failure or expiry, fence
late creates, drain writers and permit only disposal. Recover after Namespace
deletion. `NeverAllocated` requires allocator history proving nonallocation;
`Destroyed` requires verified key removal and original backing destruction.
Keep inaccessible or changed storage unresolved. Retry cleanup; retain redacted
audit receipts only.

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
never on the live volume.

Compute must inventory the verified archive independently of SQLite references.
[Full backups](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/install/backups.md#cold-transcript-backups)
can retain detached cold transcripts that neither the database nor the SDK lists.
Account for every transcript file, embedded payload, session, generation and event.
Match verified duplicate copies once and compare the inventory with the OpenClaw
reader. Before provisioning, refuse history that Compute cannot identify and
preserve, including detached files without a verifiable session or branch.
Filenames cannot establish ownership.

Copy supported text messages
into clean stores with the OpenClaw SDK. Read back IDs, parent links, timestamps,
content and the active branch. Keep the [state and client database binding](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage)
valid for the new identity. Exclude old device grants, saved sign-ins, pending
deliveries, approvals and schedules. Do not copy raw databases or replay jobs.
Refuse conversion on any discrepancy. Do not silently flatten branches.

Restore to a fresh Agent-owned Gateway volume. Exclude other writers;
ReadWriteOnce alone is insufficient. Restrict initial access to the importing
operator and authorized administrators, or refuse.

Reserve the Sandbox and initialize its workspace without enrollment or execution.
Bind durable receipts for both stores to the Agent, archive digest, workspace manifest and storage identities.
Verify both before starting the enrollment-only Gateway. Enroll that instance,
recheck its workspace receipt and activate the Harness before admitting users.
OCC blocks competing deployments until activation and provisioning succeed,
including after saving the first revision. Hold failures, partial writes and
identity changes for recovery. Never overwrite later work. Recover lost replies
from provisioning status. Report retained resources, including enrolled Sources. Preserve shared Sources.
Isolate and stop failed targets before restarting the source.

### Attach: design only

Recommend an enrolled-host Compute Driver: outbound authentication, instance
identity, launchd on macOS and systemd on Linux. Bind one Gateway to one Agent
by short-lived challenge and local confirmation, not SSH or URL. Scope settings,
restart and health to that instance and its capabilities. Refuse unsupported
policy or credential delivery. Disconnect blocks new operations; health becomes
unknown. Detach revokes access but preserves files and service.

## Interface changes

### APIs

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

Require Namespace `agent:create` and `configuration:create` before upload. Reauthorize the original actor at dispatch and result read.
Check `credential_source:create` for enrollment and `credential_source:operate`
on each selected Source. Preserve [provisioning checks](../../packages/occ/src/agent-provisioning-requests.ts),
including exact Agent deployment authority and Agent principal grants. Recheck
before effects. Audit actor, destination, result and denials without content.

### Database entities

Persist preview owner, expiry and opaque staging references in PostgreSQL; bind
the confirmed selection digest to one request. Keep manifests and imported
contents, including approved instructions, in protected staging, never
`initialWorkspaceFiles`, `agent_provisioning_work.plan` file fields,
`workspace_setups` or the bootstrap Secret. Sandbox reads approved files through
the protected handoff. Only the live destination retains approved copies after
cleanup. Retain restore status and volume identities. Store an opaque, nonsecret
Configuration receipt with the exact provisioning effect, not in the public status.

### Driver contracts

Require the [Configuration Driver](../../packages/contracts/src/drivers/configuration/index.ts)
recovery capability for import only. Before consuming a preview, check support.
Distinguish non-dispatch, reservation without a document send,
stored and uncertain writes. Bind opaque receipts to operation and persistent
backend identity. Matching values cannot establish ownership. Absence cannot
exclude a late write. Only the original sender can confirm a reservation with
no document send. Its receipt authorizes cleanup only.

After expiry, inspect and clean up only under a live claim. Exclude recorded
Configurations. The Driver conditionally deletes only the unchanged original. Preserve replacements and
hold uncertain cases. Status and retry explain expiry, new previews and retained
Agents. Ordinary provisioning is unchanged.

[Compute](../../packages/contracts/src/drivers/compute/index.ts) owns staging and the offline helper,
isolated from the Gateway and its credentials. Verify image and storage identities,
placement and capacity. Optional initial state accepts an Agent-bound restore
reference in `prepareRevision`. Restore before Gateway Deployment creation;
report completion or refusal and clean staging. Refuse unsupported Drivers,
missing helpers, expired reservations and changed targets.

Extend [Sandbox](../../packages/contracts/src/drivers/sandbox/index.ts) with
optional workspace validation, pre-enrollment staging and reserved-instance
activation. Keep the bootstrap Secret separate. Compute supplies an immutable
manifest digest, setup ID and one-use approved-file reference scoped to
Namespace, Agent and Sandbox instance. Sandbox validates paths and storage
limits before writes, locks setup, verifies files and records workspace
completion. Return a receipt or refusal. Recover lost replies from the receipt,
not stream replay. Deny raw-backup and Gateway-claim access. Reject unsupported
providers before upload.

At launch, require the Gateway to enforce the enrolled device's authority for
worker commands and session hosting. Require the selected Credential Proxy to
bind Source delivery to that reserved Sandbox and process before writing.
[Provider attachment](../../apps/controller/src/backends/openshell/proto/gateway.proto)
checks name and version, not [immutable identity](https://github.com/ai-openshell/openshell/issues/5794).
Refuse upload without both guarantees.

Attach separately needs enrollment, observation, scoped control and nondestructive
release. Preserve SSH ownership checks.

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
- **AC-2:** Compare a current and a real older backup in the selected image.
  Show both versions and the remedy for a mismatch. Test a changed image,
  corrupt archive, unsupported layout, wrong Namespace and revoked grant.
  Include a real full backup with a detached cold transcript absent from the
  captured database. Refuse it if Compute cannot preserve the history, even
  when the database and SDK agree. Verify explicit refusals, audited denials and no new Agent
  or Gateway start. Interrupt restore and verify that no other deployment can
  start the Agent on incomplete state.
- **AC-3:** Apply from a fresh CLI. Lose the reply; replay after cleanup.
  Expect one handle and Agent. Refuse changed choices and expired unused
  previews. Interrupt restore; verify no start on partial state. Stall enrollment;
  verify no channel traffic or competing deployment through activation. Expire
  an unsent create, lose a write reply and interrupt cleanup. Verify recovery
  without late deployment. Preserve recorded, changed and replaced documents.
- **AC-5:** Verify file bytes for a nested document and approved startup file
  in the real Harness. Keep unapproved instructions and hooks absent. Reject
  changed approval digests; preserve later edits on retry. Refuse unsupported
  Sandboxes before upload and changed destinations before queuing. Verify an
  instruction marker stays absent from PostgreSQL work and setup rows, backups
  and Secrets.
- **AC-6:** Check mounts and quota during verification and extraction. Interrupt
  each stage; restart the worker. Verify disposal after timeout; require no
  readable copies after cleanup. Audit failures.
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
| Storage: who confirms disposal? | The allocator, not claim deletion. |
| Configuration: recover expired writes? | Driver receipts. Only the backend can distinguish a late write from a replacement. |
| Security: archived identities? | Fresh identities and explicit Sources. Old grants cannot authorize OCE access. |
| Sandbox: workspace trees? | Separate handoff. The bootstrap Secret cannot preserve a tree. |
| Activation: who authorizes launch and Source delivery? | Gateway and selected Proxy, at the exact receiver. Stock observations are insufficient. |
| Security: instructions active by default? | No. Startup reads require file-specific consent. |
| Compute: check versions before upload? | Defer. Compare inside the restoring image so a stale result cannot authorize a different image. |
| Compute: SSH for macOS? | Enrolled-host Driver. Linux units cannot express launchd or non-destructive detach. |

## Delivery and verification

Prove conversion before apply. Record commands, redacted results and gaps per
change. Qualify Attach separately.
