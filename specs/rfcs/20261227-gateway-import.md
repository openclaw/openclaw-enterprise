---
status: Proposed
implementation_status: Not implemented
author: roboclaw-bot
---

# Proposal: Bring a standalone OpenClaw Gateway into OCE

- **ID:** RFC-20261227-gateway-import
- **Created:** 2026-12-27
- **Last updated:** 2026-12-31
- **RFC PR:** [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Implementation plan:** [Migrate a standalone Gateway](../plans/20261227-gateway-import.md)

## Summary

Recommend **Migrate** first: restore conversations and reviewed settings from verified backup to a new OpenClaw Enterprise (OCE) Agent. **Attach** proposes in-place management, including macOS.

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

Pre-upload inspection cannot identify the restoring image. Omit inspection Jobs, commissioning and version-check queues.

### Migrate: preview before creating an Agent

1. Stop writes before `openclaw backup create --verify`; consistency is per database. Keep it stopped through cutover; retain for recovery.
2. `occ agent import --archive FILE --name NAME` shows the destination and requests consent. Send only headers until Namespace authorization, encrypted reservation and OCC's HTTP 103 with exactly one `x-occ-import-ready: reserved`. Reject URLs and server paths. Cap upload, expansion, entries and retention per Installation; check each destination volume.
3. Before restore or database access, compare archived `runtimeVersion` with OpenClaw (not OCE) in the isolated digest-pinned Gateway image. Refuse missing/mismatched versions; show both on mismatch. Recommend matching the image or upgrading and backing up a separate copy.
4. Run `openclaw backup verify` offline there. Bind versions to verified manifest, archive and image digests; recheck before restore. Refuse drift, incomplete SQLite inventories, unsafe/duplicate paths, links, config-only/local-companion backups, PostgreSQL and unsupported schemas. Never load archived plugins or resolve host secrets.
5. Build a new [Configuration](../../docs/reference/configuration.md) from recognized nonsecret settings in `openclaw.json` and archived includes. Apply normal schema/Driver checks. Replace `gateway.bind` and `gateway.auth`. Report paths, decisions, reasons and remedies, not values. Flag host paths, plugins, missing files and excluded transcripts. Confirm omissions; block Apply on missing required data or unresolved credentials.

### Protect the archive and every temporary copy

Recommend a separately installed, default-off allocator-owned broker. Its unprivileged
Container Storage Interface (CSI) frontend registers through kubelet's driver-specific
sockets. Operator-approved bootstrap on designated nodes confines broker operations
in-kernel to the dedicated pool, exclusive device and granted target parent.
Neither pathnames nor Pod UIDs enforce confinement. No frontend, Compute or helper
mount or device privileges. `ReadWriteOnce` permits same-node writers;
post-mount tickets check too late.

Before upload, jointly cap encrypted archive, [verifier spool](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/commands/backup-verify-spool.ts#L167),
extraction, journals, scratch and conversion output. Only the isolated helper reads
archives. Verify mounts, read-only root, home, working directory, `TMPDIR`,
`TMP`, `TEMP` and restore target. Forbid fallback paths, API/proxy spooling and content logs.

At `NodePublishVolume`, match kubelet's trusted request to the grant outside the
tenant Namespace: original Installation, cluster, Namespace and Node UIDs, pool,
registration UID, allocation, observed backing identity, phase, restricted Job/Pod UIDs,
publish generation, handle and target. Caller attributes
grant nothing. Serialize allocation, attachment, publish and unpublish with retirement.
Persist intent before attach. Retry only identical live grants; unpublish only
recorded mounts. Before handoff, verify mount, writer and writable-alias drain on-node.

Completion, failure, cancellation or expiry permanently fences creates and publishes;
only drain and dispose. Recover on the original pool after restart or Namespace loss.
Before unlink, require durable retirement and verified nonattachment or detach.
`NeverAllocated` requires affirmative history; `Destroyed` requires verified key absence
and backing destruction. Hold changed or inaccessible originals; retry with redacted audit receipts.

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

Select a [Credential Source](../../docs/reference/credential-sources.md); enroll fresh static keys only via TokenService’s Source enrollment API. After enrollment or rebinding, renew consent, POST archive and Source ID to `import-preview`, confirm and apply the new preview. GET and Apply cannot rebind Sources.

Require fresh OAuth and Gateway credentials, `harnessAuth` for models and [SecretRefs](../../docs/reference/configuration/secrets.md) for Gateway settings. Ignore archived endpoints. Exclude credential values from Configuration, revisions, work, reports, logs and audit.

Exclude and report channel settings, credentials and network grants. [Slack Socket Mode](../../docs/reference/drivers/slack-channel.md#credential-validation) needs no inbound route. Require separate authorized post-activation channel deployment.

`occ agent import --apply PREVIEW_ID --receipt FILE` fetches the OpenClaw Control Plane (OCC) preview. Prompt for destinations; default to omission. Before local instruction display, require `--archive FILE`; verify archive and file digests against OCC. Confirm paths, digests, omissions, activations and mode; only `--development` selects development. Preserve deployment checks.

Before sending, save actor, OCC origin, Installation, Namespace and complete request in a new private receipt without file paths, contents or credentials. After reply loss, `occ agent import --resume FILE` replays it unchanged to that destination without rereading inventory.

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

[Verified archives](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md)
can retain shared and agent database sign-ins. Run `openclaw backup restore FILE --target DIR` only in private staging.
Inventory every [full backup](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/install/backups.md#cold-transcript-backups)
independently of SQLite and SDK references: files, embedded payloads, detached cold transcripts, sessions, generations and events.
Count verified duplicates once; compare with OpenClaw's reader. Refuse before provisioning if ownership, sessions or branches cannot be verified or preserved. Filenames prove no ownership.

Only stock SDK/Doctor rebuilds supported text and branches in clean stores. Prefer stock historical import when available: stock owns window semantics. [Doctor's importer](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/config/sessions/session-accessor.sqlite-import.ts#L39-L52) accepts transcript mtime, not the full historical window. Proposed Compute alternative:

- Bind the verified canonical source window to the protected packet, pinned version and schema, exact session key and incarnation. For non-derivable clocks, that record is authoritative for historical values only—not wall-clock truth, age, expiry, authorization or grants. Validate bounded typed instants, nullability, writer invariants and independent mirrors; independent samples need not match.
- In both fresh, exclusively owned offline stores (trial and pre-start destination), Compute atomically restores only `created_at`, `updated_at`, `transcript_updated_at`, `transcript_observed_at`, `row_transcript_json` and `row_transcript_updated_at`. Independently [derive the summary](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/gateway/session-row-transcript-backfill.worker.ts#L145-L190) from canonical active events without consulting the archived cache. Compare with the packet before commit; refuse drift or unavailable proof.
- Keep a fresh cursor generation. Independently reread without writes: require all original window, entry, clock, graph, SDK and branch comparisons, including IDs, parents, timestamps and content. Refuse unresolved lifecycle attribution; never omit events, reset versions or import source actors.

Keep the new identity's [state and client database binding](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage).
Never execute archived SQL/DDL, copy raw databases, write source/live stores, restore grants, sign-ins, deliveries, approvals or schedules, or replay jobs.

Require a separate fresh Agent-owned `ReadWriteOncePod` (RWOP) Gateway claim, no competing writers and initial importer/authorized-administrator access only. Otherwise refuse.

Initialize the reserved Sandbox without enrollment or execution. Before enrollment-only Gateway start, verify both durable store receipts against Agent, archive digest, workspace manifest and storage identities. Enroll that instance, recheck its workspace receipt and activate the Harness before admitting users. Block competing deployments through activation and provisioning, even after saving revision one. Retain failures, partial writes and changed identities for recovery; never overwrite later work. Recover replies from status, report retained resources and enrolled Sources, and preserve shared Sources. Isolate and stop failed targets before source restart.

### Attach: design only

Recommend an enrolled-host Compute Driver: outbound authentication, instance
identity, launchd on macOS and systemd on Linux. Bind one Gateway to one Agent
by short-lived challenge and local confirmation, not SSH or URL. Scope settings,
restart and health to that instance and its capabilities. Refuse unsupported
policy or credential delivery. Disconnect blocks new operations; health becomes
unknown. Detach revokes access but preserves files and service.

## Interface changes

### APIs

`POST /namespaces/:namespaceId/agents/import-preview` takes archive, name, model and Source IDs. Return preview ID, frozen Source IDs, expiry, redacted report, Compute's archive SHA-256 and private inventory with digest over files, option IDs, destinations and actions. `GET /:previewId` reauthorizes actor, Installation and Namespace before repeating the unexpired response. Never return contents.

`POST /namespaces/:namespaceId/agents/provision` adds
`{kind: "gatewayImport", requestId, previewId, inventoryDigest, optionIds, development}`.
Reject extra fields; fingerprint the whole body. In the [transaction](../../packages/occ/src/agent-provisioning-requests.ts), authorize, then look up Namespace, actor and request ID first. Reauthorize replays: match returns the handle even after cleanup; changes conflict. Neither reads staging nor enqueues.

Only new requests lock unused, unexpired previews. Resolve frozen name, Configuration, Dedicated mode and `harnessAuth` server-side. Recheck owner, grants, archive digest, image, Sources and policy. Reject drift and missing, duplicate or unknown choices. Atomically bind choices, consume preview and enqueue; set a separate job cleanup deadline.

### IAM

Require Namespace `agent:create` and `configuration:create` before upload. Reauthorize the original actor at dispatch and result read.
Check `credential_source:create` for enrollment and `credential_source:operate`
on each selected Source. Preserve [provisioning checks](../../packages/occ/src/agent-provisioning-requests.ts),
including exact Agent deployment authority and Agent principal grants. Recheck
before effects. Audit actor, destination, result and denials without content.

### Database entities

Persist preview owner, expiry and opaque staging references in PostgreSQL; bind the confirmed selection digest to one request. Keep manifests and contents, including approved instructions, in protected staging, never `initialWorkspaceFiles`, `agent_provisioning_work.plan` file fields, `workspace_setups` or the bootstrap Secret. Sandbox receives approved files by protected handoff; only the live destination retains them after cleanup. Retain restore status and volume identities. Bind the opaque nonsecret Configuration receipt to its provisioning effect, outside public status.

### Driver contracts

Import alone requires [Configuration Driver](../../packages/contracts/src/drivers/configuration/index.ts) recovery; check before consuming a preview. Distinguish non-dispatch, reserved but unsent, stored and uncertain writes. Bind opaque receipts to operation and persistent backend identity. Equal values do not prove ownership; absence cannot exclude late writes. Only the original sender attests an unsent reservation, for cleanup only.

After expiry, inspect and clean under a live claim only. Exclude recorded Configurations. Conditionally delete unchanged originals; preserve replacements and hold uncertainty. Status and retry explain expiry, new previews and retained Agents. Ordinary provisioning stays unchanged.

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

Open criteria: use disposable k3d (`occ dev up`), PostgreSQL, IAM, TokenService, Kubernetes Compute and a matching runtime.

- **AC-1:** Back up several sessions, workspace files, a non-default setting and disposable credential on a real Gateway with `openclaw backup create --verify`. Authorize preview and apply. Compare report with saved Configuration; verify Source binding and credential absence from Configuration and restored sign-ins. Observe pre-start restore completion and history/workspace continuity across Pod replacement. Continue an imported conversation with a test credential; verify the model reply. Record missing model proof separately.
- **AC-2:** Compare current and real older backups in-image; show both versions and mismatch remedy. Exercise changed image, corrupt archive, unsupported layout, wrong Namespace and revoked grant. Include a real full backup with detached cold history absent from SQLite; refuse unpreservable history despite database/SDK agreement. Require explicit refusals, audited denials, no new Agent or Gateway start. Interrupt restore; no competing deployment may start incomplete state.
- **AC-3:** Apply from a fresh CLI; lose the reply and replay after cleanup: one handle and Agent. Refuse changed choices and expired unused previews. Interrupt restore: no partial start. Stall enrollment: no channel traffic or competing deployment through activation. Expire an unsent create, lose a write reply and interrupt cleanup; recover without late deployment. Preserve recorded, changed and replaced documents.
- **AC-5:** Verify nested document and approved startup bytes in the real Harness; exclude unapproved instructions and hooks. Reject changed approval digests; preserve later edits on retry. Refuse unsupported Sandboxes before upload and changed destinations before queuing. Check instruction marker absence from PostgreSQL work/setup rows, backups and Secrets.
- **AC-6:** Verify mounts and quota during verification/extraction. Observe the original Pod mounting pinned backing; deny replacements and post-retirement publishes. Interrupt each stage and restart the worker. Verify timeout disposal, no readable copies after cleanup and audited failures.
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
| Storage: who publishes and confirms disposal? | Allocator-owned CSI publication and verified disposal, never claim deletion. |
| Configuration: recover expired writes? | Driver receipts. Only the backend can distinguish a late write from a replacement. |
| Security: archived identities? | Fresh identities and explicit Sources. Old grants cannot authorize OCE access. |
| Sandbox: workspace trees? | Separate handoff. The bootstrap Secret cannot preserve a tree. |
| Activation: who authorizes launch and Source delivery? | Gateway and selected Proxy, at the exact receiver. Stock observations are insufficient. |
| Security: instructions active by default? | No. Startup reads require file-specific consent. |
| Compute: check versions before upload? | Defer. Compare inside the restoring image so a stale result cannot authorize a different image. |
| Compute: SSH for macOS? | Enrolled-host Driver. Linux units cannot express launchd or non-destructive detach. |

## Delivery and verification

Prove conversion before Apply; record commands, redacted results and gaps per change. Qualify Attach separately.
