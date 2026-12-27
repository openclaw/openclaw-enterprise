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

Recommend **Migrate** first. An operator previews a verified OpenClaw backup,
then creates a new Agent in OpenClaw Enterprise (OCE). The first Gateway start
uses the imported conversations and the settings that OCE admits. The source
remains under the operator's control.

**Attach** is a separate design for managing a Gateway on its current host,
including macOS. Only the [read-only prerequisite check](../../docs/guides/cli.md#check-a-gateway-backup)
is implemented. It neither uploads nor imports a backup. The recommendations
below are for review, not maintainer decisions.

## Motivation

[Agent provisioning](../../docs/flows/agent-provisioning.md) creates a
Configuration and an Agent, then deploys a revision. Rebuilding a standalone
Gateway this way does not bring over its sessions. Copying its home directory
would also copy sign-ins and local authority. [SSH Compute](../../docs/reference/drivers/ssh-compute.md)
creates Linux systemd units and refuses units it does not own.

## Goals and limits

Support one native OpenClaw agent (`main`) with SQLite state and a default
workspace in the first release. Target a Dedicated OpenClaw Agent on
single-cluster Kubernetes Compute with a [worker-capable Sandbox](../../docs/reference/harness-execution.md#native-worker-support). This keeps [one Gateway per Agent](../../docs/design.md#details)
and separate Gateway and Harness storage. Refuse other layouts before creating
resources. Do not merge histories, replace an existing Agent, or resume active
work on two hosts.

## Proposal

### Migrate: preview before creating an Agent

1. The operator pauses writes and takes a full `openclaw backup create --verify`
   archive. Keep the source stopped for the final capture and cutover. Databases
   are consistent individually, not as a group. Keep the original for recovery.
2. Proposed `occ agent import --archive FILE --name NAME` previews the import in
   the selected Namespace. Show the destination and ask before uploading a
   sensitive archive. After authorization, stream it into isolated, encrypted
   storage owned by Compute. Reject URLs and server paths. Require Installation
   limits for upload bytes, expanded bytes, entries and retention time. Stop at
   the first exceeded limit. Check space on each destination volume separately.
3. A network-isolated helper in the selected runtime image runs
   `openclaw backup verify` on the stored bytes. Require a complete SQLite
   inventory. Reject unsafe paths, links, duplicate entries, config-only and
   local-companion backups, PostgreSQL stores and unsupported schemas. Do not
   execute archived code, load plugins or resolve host secrets.
4. Compare manifest `runtimeVersion` with the image's OpenClaw package version,
   not the OCE release. Reject missing, older or newer versions before restore.
   For example: **Backup 2026.12.13 requires a matching runtime; target is
   2026.12.14. Select a matching image or upgrade a separate copy of the source
   and make a new backup.** Recheck the image digest before deployment.
5. Read `openclaw.json` and its archived includes. Build a new
   [Configuration](../../docs/reference/configuration.md) from recognized,
   nonsecret settings only. Use the normal schema and selected Driver checks.
   Show each setting's path, disposition, reason and remedy, never its value.
   For example, keep a supported model, replace `gateway.bind` and
   `gateway.auth` with managed settings, and flag host plugins and external
   paths. Report missing files and excluded transcripts. Block apply on missing
   required data or unresolved credentials. Require confirmation for omissions.

### Apply the reviewed result

For each supported provider or channel, let the operator choose an existing
[Credential Source](../../docs/reference/credential-sources.md) or explicitly
enroll a static key through TokenService before repeating preview with its
Source ID. Supply new keys only to the Source enrollment API. Require a new
login for OAuth. Discard old Gateway credentials and issue fresh ones.
Do not infer a destination from an archived endpoint. Use `harnessAuth` for
models and [SecretRefs and bindings](../../docs/reference/configuration/secrets.md)
for Gateway settings. No credential values enter Configuration, revisions,
work records, reports, logs or audit events.

The proposed `occ agent import --apply PREVIEW_ID` submits the reviewed plan
to OpenClaw Control Plane (OCC). Require another preview if the archive digest,
caller, Namespace, name, image, Source selections or policy changed. Preserve
normal deployment checks, including explicit development mode where required.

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
**Dependency:** require a supported conversion that verifies this separation
and preserves session links. Refuse import without it. Ordinary restore alone
is insufficient.

Compute restores the clean stores to a fresh Agent-owned Gateway volume.
Exclude other writers; a ReadWriteOnce claim alone does not guarantee this. Send
reviewed workspace data through the Harness workspace owner, never the Gateway
claim. Treat conversations and files as private user content, not instructions
or grants. Restrict initial access to the importing operator and authorized
administrators. If the destination policy cannot enforce this, refuse import.

Record completion against Agent, archive digest and volume identity after durable
writes and checks. Gate every start until completion. On retry, reuse a matching
receipt, never overwrite later work. Hold partial or conflicting state for
recovery. Inspect the existing provisioning job after a lost reply. Report
retained resources, including newly enrolled Sources. Never delete shared Sources.
Expire staging after cancellation, completion or the Installation's timeout.
If cutover fails, stop and isolate the target before restarting the source.

### Attach: design only

Propose an enrolled-host Compute Driver. An operator pairs one existing Gateway
with one Agent using a short-lived challenge and local confirmation. A host
service authenticates outbound to OCE, proves the Gateway identity and reports
its supervisor and supported operations. Use launchd on macOS and systemd on
Linux. The host owns its files and service. OCE authorizes configuration,
restart and health checks for the enrolled instance only. Refuse unsupported
policy or credential delivery. On disconnect, show unknown health and withhold
new operations. Detach revokes management access and leaves the original
service and data intact. A URL or SSH login alone proves no ownership.

## Interface changes

### APIs

Propose `POST /namespaces/:namespaceId/agents/import-preview` for the archive
and Source IDs. Return a redacted report, expiry and preview ID. Add the
optional ID to [Agent provisioning](../../packages/contracts/src/api/routes.ts). Return its
existing work handle for status and retry. No Attach API in Migrate.

### IAM

Require Namespace `agent:create` and `configuration:create` before upload.
Check `credential_source:create` for enrollment and `credential_source:operate`
on each selected Source. Preserve [provisioning checks](../../packages/occ/src/agent-provisioning-requests.ts),
including exact Agent deployment authority and Agent principal grants. Recheck
before effects. Audit actor, destination, result and denials without content.

### Database entities

Persist preview ownership, expiry, digest, reviewed choices and opaque staging
reference. Bind consumption to one provisioning request in PostgreSQL. Replays
return the same job. Keep restore status and volume identity with that job,
not archive bytes. Retain the completion record after staging expires.

### Driver contracts

Extend [Compute](../../packages/contracts/src/drivers/compute/index.ts) with
optional initial-state support: validate placement and capacity, accept an
Agent-bound restore reference in `prepareRevision`, report completion or
refusal, and clean up staging. Kubernetes Compute must finish the restore
before it creates the Gateway Deployment. Other Drivers refuse import unless
they advertise equivalent support.

Attach separately needs enrollment, observation, scoped control and release
without destruction. Keep SSH ownership checks unchanged.

## Simplifications

Reuse provisioning, Credential Sources and deployment status instead of a
second Agent lifecycle. Configuration-only import is simpler but loses history.
In-place adoption also requires remote control and revocation before it can
protect existing data. No infrastructure simplifications.

## Acceptance Criteria

Use disposable local k3d with `occ dev up`, real PostgreSQL, IAM, TokenService,
Kubernetes Compute and a matching runtime. No criteria have been verified yet.

- **AC-1:** Create several sessions, workspace files, a non-default setting
  and a disposable credential on a real standalone Gateway. Run
  `openclaw backup create --verify`. Preview and apply as an authorized operator.
  Compare the override report with the saved Configuration. Check the Source
  binding and confirm that neither the Configuration nor the restored sign-ins
  contain the original credential. Observe restore completion before first
  start. Verify the running Agent's histories and workspace before and after
  Pod replacement. With a test provider credential, continue an imported
  conversation and verify the model's reply. Record missing model proof separately.
- **AC-2:** Make another backup with an older OpenClaw release. Verify the
  refusal names both versions and the remedy. Also try corruption, an unsupported
  layout, a wrong Namespace and a grant revoked after preview. Verify actionable
  errors, audited denials, no unauthorized writes and no Gateway start.
- **AC-3:** Interrupt restore, repeat apply and lose a completion reply. Observe
  one Agent, no start on partial state, no duplicate imports and staging cleanup.
- **AC-4 (future Attach):** On disposable macOS and Linux hosts, pair, inspect,
  restart and detach. Verify refusal of a second owner and of commands after
  revocation. Confirm the original service and files remain.

## Unresolved questions

| Decision for reviewers | Recommendation and reason |
| --- | --- |
| Product: migrate or attach first? | Migrate first. The existing Agent lifecycle can own the result. |
| Platform: verify locally or upload? | Use isolated staging with explicit consent. The target must verify the exact bytes it restores. |
| Runtime: accept older backups? | Require matching versions and verified schemas until upgrade pairs pass continuity checks. |
| Storage: which layouts first? | Start with one SQLite agent. This avoids cross-agent disclosure and external database writes. |
| Security: reuse archived identities? | Issue fresh identities and require explicit Source selection. Old grants do not establish OCE authority. |
| Compute: extend SSH for macOS? | Use an enrolled-host Driver. Linux unit ownership cannot express launchd or non-destructive detach. |

## Delivery and verification

Prove state conversion before enabling apply. Record reproducible commands, redacted
output and proof gaps with each change. Attach needs separate host qualification.
