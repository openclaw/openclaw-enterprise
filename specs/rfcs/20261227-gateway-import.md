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

## Summary

Recommend **Migrate** for one SQLite `main` Agent with the default workspace on disposable k3d. The operator imports a verified backup into a new Agent and continues an old conversation. Use upstream OpenClaw to restore session history. OCE never writes the session database.

Land [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062) first. [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102) currently tests preview refusal and includes unmerged prerequisites. Consolidate the CLI, API, PostgreSQL, preview, Apply, admission and provisioning handoff there before it lands. One final PR adds the Kubernetes restore Job. It must prove [SQLite activation](#restore-state-before-first-start). No other draft must land.

## Motivation

[Provisioning](../../docs/flows/agent-provisioning.md) creates an Agent without the old sessions. Copying a Gateway home also copies sign-ins and grants. The [Embedded Gateway](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage) already mounts both the Agent database and workspace from its own claim. Use that boundary instead of adding a second runtime or handing a writable mount between Pods.

## Goals and limits

Milestone 1 permits first start and a real model turn on disposable k3d only. Use [Embedded development mode](../../docs/reference/agents/deployment.md#development-mode) without a Sandbox. Create a disposable Credential Source for this import. Require explicit consent that Embedded tools can read and copy the model credential. Revoke it at the provider after the pilot. Production and isolated deployments remain out of scope.

Keep [one Gateway per Agent](../../docs/design.md#details). Do not adopt, overwrite or run the source alongside the destination. Do not merge histories. Dedicated execution and Attach are later work.

## Proposal

### Pre-upload target inspection: deferred

Pre-upload inspection cannot identify the restoring image. Omit inspection Jobs, commissioning and version-check queues.

### Migrate: preview before creating an Agent

1. Stop writes before `openclaw backup create --verify`; consistency is per database. Keep it stopped through cutover; retain for recovery.
2. `occ agent import --archive FILE --name NAME` shows the destination and requests consent. Send only headers until Namespace authorization, encrypted reservation and OCC's HTTP 103 with exactly one `x-occ-import-ready: reserved`. Reject URLs and server paths. Cap upload, expansion, entries and retention per Installation; check each destination volume.
3. Run `openclaw backup verify` offline in the isolated, digest-pinned destination Gateway image. Bind the verified manifest, archive digest, source `runtimeVersion` and image digest to the preview. Recheck them before restore. Refuse drift, incomplete SQLite inventories, unsafe or duplicate paths, links, config-only or local-companion backups and PostgreSQL. Never load archived plugins or resolve host secrets.
4. Compare the source and destination OpenClaw versions, not the OCE version. Report both. Refuse unknown versions and archives from newer releases. A compatible older store can migrate when OpenClaw opens it. Report an upstream refusal without changing the source.
5. Build a new [Configuration](../../docs/reference/configuration.md) from recognized nonsecret settings in `openclaw.json` and archived includes. Apply normal schema/Driver checks. Replace `gateway.bind` and `gateway.auth`. Report paths, decisions, reasons and remedies, not values. Flag host paths, plugins, missing files and excluded transcripts. Confirm omissions; block Apply on missing required data or unresolved credentials.

### Protect the archive and every temporary copy

Use one isolated staging owner per import. Do not transfer its writable mount to a successor. Before upload, reserve bounded encrypted storage for the archive, [verifier spool](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/commands/backup-verify-spool.ts#L167), extraction and journals. Verify mount identity and quota, disable swap, use a read-only root and keep home, working directory, `TMPDIR`, `TMP` and `TEMP` inside protection. Apply the same controls to the restore Job’s separate temporary storage. No API or proxy spooling, host fallback or content logs.

Bind the original allocation and writer to the Installation, Namespace UID, import, image and expiry. Keep cleanup evidence outside the workload. Only offline tools read the archive. Losing staging before completion ends the attempt. Fence further writes on termination. Verify writer and mount drain, key absence and destruction of temporary copies, including after expiry or a crash. Hold uncertain cleanup. Pod deletion alone is not proof.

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

Bind a ready [Credential Source](../../docs/reference/credential-sources.md) through `harnessAuth`. Enroll a fresh model key with TokenService, never from archived credentials. Reconfirm after rebinding. Keep values out of Configuration, work, receipts, reports, audit and logs. Use [normal startup delivery](../../docs/reference/drivers/kubernetes-compute/gateway-credentials.md#embedded-openclaw) only in the destination Gateway, not the restore process.

Exclude and report all channel settings, credentials and network grants. Closing the user route does not stop [Slack Socket Mode](../../docs/reference/drivers/slack-channel.md#credential-validation). No channel connection may start during import. A later channel deployment requires separate authorization and a supported execution mode.

Use `occ agent import --apply PREVIEW_ID --receipt FILE --development`. Show proposed settings, omissions and destinations. Require the matching local archive to review any startup file before approval. Persist the private request receipt before submission. After reply loss, `--resume FILE` replays only the same request against the original destination, not the archive.

Dashed arrows are proposed. The solid arrow is existing provisioning.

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

**Pilot activation.** A [fresh SQLite target](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/snapshot/local-repository.ts#L447-L485) is not a fresh client identity. [Current-schema recovery](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/state/openclaw-state-db-repair.ts#L530-L535) requires a matching client receipt. [Replacement](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/infra/client-credential-migration.ts#L346-L396) is PostgreSQL-only. The [current pin](../../deploy/runtime/openclaw-source.json) lacks this support. Keep Apply unavailable for it. Compute rechecks the qualified digest before restore and stops on drift. Never fabricate receipts.

Use one offline Job with the destination Gateway image. Compute binds a fresh Agent-owned `ReadWriteOncePod` claim, volume and StorageClass to the first revision. Authenticate archive delivery against live work, Pod and claim UIDs, digest and deadline. Mount separate encrypted per-Job storage at `/scratch`. Verify its backing, quota and independent key before delivery. Keep the archive, full extraction, snapshot repository and omitted data off the claim.

Use [manifest ownership](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/install/backups.md#restore-a-full-archive) after extraction. Resolve `state_asset` under `/scratch/restored` from the state asset’s `archivePath`, not the extraction root. Supply reviewed offline configuration mapping `main` to its extracted `agentDir`. Never load archived configuration as executable input.

```sh
openclaw backup restore "$verified_archive" --target /scratch/restored
export OPENCLAW_STATE_DIR="$state_asset"
openclaw backup sqlite create --global --repository /scratch/snap --json
openclaw backup sqlite create --agent main --repository /scratch/snap --json
```

Use the respective JSON `snapshotPath` values. When versions differ, run `openclaw database preflight "$global_snapshot/database.sqlite" --json`. Report incompatible or indeterminate results and stop. Only OpenClaw migrates supported older stores. Verify both snapshots exclude source credentials, grants, pending deliveries, approvals and schedules before durable writes. Refuse if exclusion is unproven. Never copy raw database files.

```sh
export OPENCLAW_STATE_DIR=/home/node/.openclaw
openclaw backup sqlite restore "$global_snapshot" --target "$OPENCLAW_STATE_DIR/state/openclaw.sqlite"
openclaw backup sqlite restore "$agent_snapshot" --target "$OPENCLAW_STATE_DIR/agents/main/agent/openclaw-agent.sqlite"
```

[SQLite restore](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/snapshot/local-repository.ts#L449-L470) creates `.tmp-restore-*` and [`.tmp-verify-*`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/snapshot/local-repository.ts#L639-L654) copies in both target parents on the retained claim. Only approved, verified database bytes may enter them. Account for their peak space separately from `/scratch`.

Compute cleans `/home/node/.openclaw/state` and `/home/node/.openclaw/agents/main/agent` before restore, after success and after every interruption. Fence and drain the writer first. Check exclusive ownership, original claim UID, volume and directories. Remove attempt-owned temporary copies and sidecars. Verify absence, even without retry. Never follow links or infer ownership from names.

For retryable, never-started work without completion, clear partial databases, sidecars, trajectories, client and workspace output and `/home/node/.openclaw/state/.import-complete.tmp`. Reauthorize and repeat extraction through Doctor.

For incomplete restores, expiry, abandonment, staging loss or exhausted retries are terminal. Fence provisioning. Resolve uncertain completion before teardown. Use [Agent deletion](../../docs/reference/agents.md#deletion) for the new stopped Agent. Reauthorize exact-Agent deletion. Retire the original claim in foreground by UID if allocated. Verify Agent, claim and backing absence independently of scratch disposal. Preserve replacements. Block startup and reuse while cleanup or ownership is uncertain. Never reset a completed import on first-start failure.

Copy only approved workspace files to `/home/node/.openclaw/workspace`. Resolve `assets[]` by `sourcePath` and `archivePath`. Use the reviewed destination Configuration. Require OpenClaw to bind a new `/home/node/.openclaw/client/credentials.sqlite` to the final shared store. Never copy the source client store. Run `openclaw doctor` with the final state root before startup. Require proof of a distinct identity on first start. Keep channels off.

Before provisioning, inventory files, embedded payloads and detached cold transcripts independently of SQLite and SDK references. Include sessions, generations, branches, events and timestamps. Count verified duplicates once. Refuse unverifiable ownership or missing history. Before startup, compare OpenClaw's restored sessions, generations, branches, events and timestamps with that inventory. Verify file digests and database binding. Leave a failed or uncertain target isolated. Do not start an empty replacement.

After Doctor, verification and target cleanup pass, the Job atomically publishes the synced temporary marker as `/home/node/.openclaw/state/.import-complete`. Bind it to the work, revision, claim and verified digests. Reconcile a valid marker against durable work after reply loss. Never replay a completed restore. Compute deletes the Job in foreground. Verify Pod removal and scratch destruction. Compute refuses first start without a matching marker, durable receipt and cleanup evidence. Verify the original claim on restart and redeploy. Never recreate a missing imported claim. On deletion drain writers, delete the claim by UID and confirm absence before releasing the binding.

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
Reject extra fields; fingerprint the whole body. In the [transaction](../../packages/occ/src/agent-provisioning-requests.ts), authorize, then look up Namespace, actor and request ID first. Reauthorize replays: return existing work or its retained terminal import result. Changes conflict. Never enqueue twice.

For new Apply requests, lock the unused, unexpired preview. Before consuming it or queuing work, require the [qualified image](../plans/20261227-gateway-import.md#1-verify-and-provision) bound to it. Reject unknown or changed digests, older runtimes, missing restore commands or unsupported SQLite binding. Leave the preview unused. Create no work, Configuration or Agent. Resolve frozen name, Configuration, development mode and `harnessAuth` server-side. Recheck owner, grants, archive digest, Sources, choices and policy. Reject drift, missing, duplicate or unknown choices. Atomically bind choices, consume and enqueue. Set a separate cleanup deadline.

### IAM

Require Namespace `agent:create` and `configuration:create` before upload. Reauthorize the original actor at dispatch and result read.
Check `credential_source:create` for enrollment and `credential_source:operate`
on each selected Source. Preserve [provisioning checks](../../packages/occ/src/agent-provisioning-requests.ts),
including exact Agent deployment authority and Agent principal grants. Recheck
before effects. Audit actor, destination, result and denials without content.

### Database entities

Persist preview owner, expiry and opaque staging references in PostgreSQL. On consumption bind the request ID, actor, Namespace and fingerprint to the preview. Retain this nonsecret replay result independently of Agent deletion and staging expiry. Keep manifests and contents, including approved instructions, in protected staging, never `initialWorkspaceFiles`, `agent_provisioning_work.plan` file fields, `workspace_setups` or the bootstrap Secret. Only the destination retains approved files after cleanup. Retain restore status and volume identities. Bind the opaque nonsecret Configuration receipt to its provisioning effect, outside public status.

### Driver contracts

Import alone requires [Configuration Driver](../../packages/contracts/src/drivers/configuration/index.ts) recovery; check before consuming a preview. Distinguish non-dispatch, reserved but unsent, stored and uncertain writes. Bind opaque receipts to operation and persistent backend identity. Equal values do not prove ownership; absence cannot exclude late writes. Only the original sender attests an unsent reservation, for cleanup only.

After expiry, inspect and clean under a live claim only. Exclude recorded Configurations. Conditionally delete unchanged originals; preserve replacements and hold uncertainty. Report outstanding cleanup and retained resources. Ordinary provisioning stays unchanged.

[Compute](../../packages/contracts/src/drivers/compute/index.ts) owns reservation, protected transfer, selection and cleanup. Its optional initial state binds the Agent, archive, image and approved manifest in `prepareRevision`. The bundled Kubernetes Driver restores before first start. Readback verifies stored receipts without rewriting data. Missing support must never start an empty replacement. No Sandbox contract change for Embedded.

## Simplifications

Use the existing Gateway volume and model delivery. No separate worker enrollment, Provider attachment or writable staging mount handoff.

## Acceptance Criteria

- **AC-1:** Import a real `openclaw backup create --verify` archive with old sessions, workspace files and non-default settings. Show the new Agent, its Credential Source binding and omission report. Verify state and workspace before first start. Verify a fresh local client identity and continue an old session with a real model reply. Confirm history and files after Pod replacement. No synthetic model substitute.
- **AC-2:** Import a supported older backup or report why OpenClaw refused it. Reject a newer backup and show both versions. Preserve the original on failure. Reject unverifiable or incomplete history before provisioning.
- **AC-3:** A repeated request returns the same work and Agent. Block competing deployments through activation. Interrupt restore and verify no Gateway starts with incomplete state. No archived channel traffic or credentials.
- **AC-5:** Verify approved workspace digests and exclusions. Keep file contents out of work records, Secrets and audit. Preserve later edits on retry.
- **AC-6:** Match the live staging Pod UID and backing to the original allocation. Deny competing writers. Reject reused delivery or a changed recipient before bytes or receipts. Kill sender and writer separately. On success verify independent scratch retirement and retained history before startup. Verify scratch retirement on failure and expiry too.
- **AC-4 (future Attach):** On disposable Linux and macOS hosts, pair, inspect, restart and detach without losing the service or its files.

## Later work / not planned

Defer production storage, isolated execution and Attach. No direct database writes, version-specific conversion or history resets.

## Delivery and verification

The [plan](../plans/20261227-gateway-import.md) requires installed end-to-end evidence on the final restore PR before merge. A refusal test does not prove a running import.
