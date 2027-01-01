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

Milestone 1 is a disposable k3d pilot in [Embedded development mode](../../docs/reference/agents/deployment.md#development-mode). Require explicit consent that tools acting on restored history and approved instructions can copy the model credential. Use a dedicated, revocable Credential Source per import. Revoke the credential after the trial. Keep channels disabled. Apply requires a qualified image. Production and isolated deployments are out of scope.

Keep [one Gateway per Agent](../../docs/design.md#details). Do not adopt, overwrite or run the source alongside the destination. Do not merge histories. Dedicated execution and Attach are later work.

## Proposal

### Pre-upload target inspection: deferred

Pre-upload inspection cannot identify the restoring image. Omit inspection Jobs, commissioning and version-check queues.

### Migrate: preview before creating an Agent

1. Stop writes before `openclaw backup create --verify`; consistency is per database. Keep it stopped through cutover; retain for recovery.
2. `occ agent import --archive FILE --name NAME` shows the destination and requests consent. Send only headers until Namespace authorization, protected memory reservation and OCC's HTTP 103 with exactly one `x-occ-import-ready: reserved`. Reject URLs and server paths. Cap upload, expansion, entries and retention per Installation; check each destination volume.
3. Run `openclaw backup verify` offline in the isolated, digest-pinned destination Gateway image. Bind the verified manifest, archive digest, source `runtimeVersion` and image digest to the preview. Recheck them before restore. Refuse drift, incomplete SQLite inventories, unsafe or duplicate paths, links, config-only or local-companion backups and PostgreSQL. Never load archived plugins or resolve host secrets.
4. Compare the source and destination OpenClaw versions, not the OCE version. Report both. Refuse unknown versions and archives from newer releases. A compatible older store can migrate when OpenClaw opens it. Report an upstream refusal without changing the source.
5. Inspect the verified archive and both database snapshots in protected preview. Apply the two rules below before offering Apply. Report categories and reasons, never values. A refusal creates no provisioning work, Configuration or Agent.
6. Inventory files, embedded payloads and detached transcripts independently of database references. Count verified duplicates once. Refuse missing history or unverifiable ownership. Bind the passing result to the archive, snapshots, inventory and image digests.
7. Propose a [Configuration](../../docs/reference/configuration.md) from recognized nonsecret settings and includes. Apply schema and Driver checks. Replace `gateway.bind` and `gateway.auth`. Report settings kept, overridden or omitted, with reasons and remedies. Confirm omissions before Apply. No unresolved credential references.

**Not carried.** A saved sign-in does not block import. List provider auth profiles, channel tokens, device keys and other archived credentials as “not carried”. Never use them, offer them for selection or write them to the destination. Omit separate [credential assets](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/install/backups.md#full-archives) completely. [Provider sign-ins](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/concepts/oauth.md#L77-L95) also reside in shared and Agent SQLite stores. Qualification must prove upstream OpenClaw can exclude those records while preserving history. Skipping files alone is insufficient. Only the new Credential Source supplies model access.

**Blocking.** Refuse execution approval rules, stored approvals, grants or other policy that would authorize actions in the new Agent. [Snapshot sanitization](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/state/openclaw-state-snapshot-sanitizer.ts#L35-L70) can retain these rules. Identify each blocking category and remedy. A missing or inconclusive inspection cannot pass. Operator confirmation cannot override a refusal.

### Protect the archive and every temporary copy

The restore PR’s disposable k3d integration test supplies separate size-limited, memory-backed `emptyDir` volumes for upload staging and restore scratch. Verify each mount and limit before delivery. Disable swap. Keep the uploaded archive, [verifier spool](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/commands/backup-verify-spool.ts#L167), full extraction and snapshot repository in memory. Only approved SQLite publication copies may be temporary on the claim. No disk fallback, proxy spooling or content logs.

Bind each allocation to its original Pod and import. Do not transfer a writable mount. Losing staging before completion ends the attempt. At the end of each allocation’s use, including refusal, expiry or interruption, retire its Pod. A restart is not disposal. The fixture verifies actual mount removal. Keep uncertain cleanup visible. Only approved output may reach the separate Gateway claim.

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

Keep channels disabled. Omit channel settings, never import credentials and refuse archived network grants. Closing the user route does not stop [Slack Socket Mode](../../docs/reference/drivers/slack-channel.md#credential-validation). No channel connection may start during import. Later channel deployment is outside the pilot.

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
  Preview -.->|eligible and confirmed| Provision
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

The bundled Kubernetes Compute Driver restores into a fresh, exclusively owned Gateway claim before first start. Use the qualified destination image and [upstream restore tools](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/install/backups.md#restore-a-database). Authenticate the transfer against the original work, writer, claim, digests and deadline. Use the pilot’s stock `local-path` StorageClass only for the retained claim. Verify exclusive writer access; the class alone does not guarantee it.

Recheck snapshot identity, approval exclusions and credential omission before any destination write. If an image cannot prove omission, reject that image, not the saved sign-in. Never fall back to copying credentials. Only approved database contents may enter the [final mounts](../../docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage), including temporary publication copies. Restore approved workspace files by manifest ownership and digest. Require compatible schemas, a fresh local client identity bound to the final shared database, and successful Doctor checks. Never import source client identities or copy raw databases.

Verify old sessions, generations, branches, events, timestamps, files and binding. Compute must account for temporary SQLite copies in both database directories before restore, after success and after interruption, including when no retry is possible. Never touch replacements. An incomplete restore cannot start. Require completion evidence on the original claim matching durable work, revision and digests, plus writer retirement and independent scratch disposal. Reuse the same claim across restarts and redeploys. Never repeat a committed restore or replace a missing claim with an empty one.

### Failure and cleanup

Only incomplete, never-started work with live staging can retry from a clean destination. Expiry, abandonment, loss of staging or exhausted retries end that attempt. Resolve uncertain completion before any destructive action. A failed first start preserves completed state.

On terminal failure, OCC records `failed-cleaning` independently of the Agent, requests [authorized deletion](../../docs/reference/agents.md#deletion) of the new stopped Agent if created, and releases the import work claim without waiting for deletion. The [worker](../../apps/controller/src/worker.ts) must be free to run that work. Keep the result available after Agent deletion. Report `failed-clean` only after temporary Pod retirement and a later observation that the original Agent and persistent volume claim (PVC) are gone or were never allocated. Preserve replacements. A lost reply does not prove absence. Denial, uncertain ownership or incomplete cleanup stays visible and blocks reuse.

Require a StorageClass with `reclaimPolicy: Delete`. The storage owner reclaims the underlying volume. The [worker role](../../deploy/helm/openclaw-enterprise/templates/rbac.yaml) checks the namespaced PVC, not the cluster-scoped persistent volume (PV). `failed-clean` reports Agent and PVC removal, not physical erasure. The disposable cluster administrator verifies the original PV disappears during qualification.

### Attach: design only

Recommend an enrolled-host Compute Driver: outbound authentication, instance
identity, launchd on macOS and systemd on Linux. Bind one Gateway to one Agent
by short-lived challenge and local confirmation, not SSH or URL. Scope settings,
restart and health to that instance and its capabilities. Refuse unsupported
policy or credential delivery. Disconnect blocks new operations; health becomes
unknown. Detach revokes access but preserves files and service.

## Interface changes

### APIs

`POST /namespaces/:namespaceId/agents/import-preview` takes archive, name, model and Source IDs. Report credential categories as “not carried” and list blocking approval or grant categories separately. Refusal yields no usable preview. On success return the preview ID, frozen Source IDs, expiry, redacted report, archive SHA-256 and private inventory with a digest over files, option IDs, destinations and actions. `GET /:previewId` reauthorizes actor, Installation and Namespace before repeating the unexpired response. Never return contents.

`POST /namespaces/:namespaceId/agents/provision` adds
`{kind: "gatewayImport", requestId, previewId, inventoryDigest, optionIds, development}`.
Reject extra fields; fingerprint the whole body. In the [transaction](../../packages/occ/src/agent-provisioning-requests.ts), authorize, then look up Namespace, actor and request ID first. Reauthorize replays: return existing work or its retained terminal import result. Changes conflict. Never enqueue twice.

For new Apply requests, require an unused, unexpired preview with a passing authority check bound to the same inputs. Before consuming it or queuing work, require the [qualified image](../plans/20261227-gateway-import.md#1-verify-and-provision) bound to it. Unknown or changed digests, older runtimes, missing commands, unsupported credential omission or missing identity binding leave the preview unused and create no work, Configuration or Agent. Resolve frozen name, Configuration, development mode and `harnessAuth` server-side. Recheck owner, grants, archive digest, Sources, choices and policy. Reject drift, missing, duplicate or unknown choices. Atomically bind choices, consume and enqueue. Set a separate cleanup deadline.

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
- **AC-3:** Import a backup with a saved sign-in. Verify its omission. Refuse approvals and grants at preview. No failed preview can reach provisioning. A repeated request returns the original outcome without creating another Agent. Block competing deployments through activation. Interrupt restore and verify no Gateway starts with incomplete state. No archived channel traffic or credentials.
- **AC-5:** Verify approved workspace digests and exclusions. Keep file contents out of work records, Secrets and audit. Preserve later edits on retry.
- **AC-6:** Verify both memory mounts and size limits. Deny competing writers and misdirected or repeated delivery. Interrupt each Pod independently. Verify disposal on every outcome and retained history on success.
- **AC-4 (future Attach):** On disposable Linux and macOS hosts, pair, inspect, restart and detach without losing the service or its files.

## Later work / not planned

Production requires encryption at rest. It is not a pilot prerequisite. Defer production storage, isolated execution and Attach. OCE never writes OpenClaw databases, converts history or resets session versions.

## Delivery and verification

The [plan](../plans/20261227-gateway-import.md) requires installed end-to-end evidence on the final restore PR before merge. That PR owns the Job procedures, retry and cleanup mechanics and their integration tests.
