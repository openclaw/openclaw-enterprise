---
rfc: ../rfcs/20261227-gateway-import.md
---

# Implementation plan: Migrate a standalone Gateway

- **ID:** RFC-20261227-gateway-import
- **Delivery status:** Planned
- **Owner:** roboclaw-bot
- **Authority:** [Proposed Gateway import](../rfcs/20261227-gateway-import.md), [PR #9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Source baseline:** `dd119d393f5d8bbda5feb81c2704539bf9b2c86f`

## Outcome and scope

An operator previews a full backup, resolves credentials and creates a new
Agent. Its first start must preserve the reviewed sessions and workspace
without importing the old Gateway's authority. See [AC-1 through AC-3 and AC-5 through AC-6](../rfcs/20261227-gateway-import.md#acceptance-criteria).
Attach is not part of this plan.

## Implementation

### 1. Check the source locally

Keep the backup check, settings report, workspace review and Source enrollment
independent of target inspection. [Defer the pre-upload check](../rfcs/20261227-gateway-import.md#pre-upload-target-inspection-deferred).
Do not add its routes, controller work, database migrations or commissioning
requirements. A local check leaves the runtime comparison open.

### 2. Preview a backup without creating an Agent

- After explicit destination and consent, stream the archive from [occ](../../internal/occcli/cli.go)
  through the [client](../../internal/occclient/client.go). Never read live state.
  Register the [route](../../packages/contracts/src/api/routes.ts). [Agent handlers](../../apps/controller/src/http/agents.ts)
  check Namespace grants before reading, enforce limits without `Content-Length`
  and audit refusals without payloads.
- Extend the [Compute contract](../../packages/contracts/src/drivers/compute/index.ts)
  for preview and initial state. Refuse unsupported Drivers, runtime images and
  placements before upload. Keep storage and helper execution inside
  [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts).
  Give the offline verifier no service account token, network or Gateway
  credentials. Use the exact Gateway image. Compare the package version with
  the manifest before extraction. Reject missing versions, mismatches and
  changed pins before provisioning. Recheck the verified manifest and pin at
  restore. For AC-2, use two real releases. Require both versions and a remedy
  for an older archive. Check that no Agent or Gateway was created.
- Require [protected staging](../rfcs/20261227-gateway-import.md#protect-the-archive-and-every-temporary-copy)
  before upload. Verify `os.tmpdir()`, home, restore target and SQLite scratch
  on that encrypted mount. Require a read-only root and no node fallback. Test
  quota exhaustion with simultaneous copies, killed helpers,
  expired previews and worker recovery of abandoned volumes and keys (AC-6).
- Compute hashes the immutable upload with SHA-256. Return that digest, distinct
  from the inventory digest, on both authorized preview creation and retrieval.
  Freeze the name, reviewed Configuration, execution mode, model, Source bindings,
  image and policy with the preview. Verify with the target runtime. Return
  a report for incompatible versions, incomplete inventories and unsupported
  layouts. Expire private staging even if the caller disconnects. Prove AC-2
  through the CLI and real API. Keep apply unavailable.

### 3. Turn reviewed settings into provisioning inputs

- Accept only explicitly supported nonsecret fields from the complete archived
  configuration. Pass the result through the regular Configuration and Compute
  validators. Report replacements and omissions without showing values.
- Reuse [Credential Source enrollment](../../docs/reference/credential-sources.md).
  Check each Source's Namespace, permissions, provider and intended use. Require
  confirmation before enrollment. With renewed consent, POST the archive,
  name, model and returned Source ID to `import-preview`. Confirm the new
  bindings, inventory and preview ID before Apply. Verify the original GET
  stays unchanged, unresolved bindings block Apply and the new Agent uses
  the selected Source. Check reports and provisioning data for key absence.
- Apply the [workspace file rules](../rfcs/20261227-gateway-import.md#review-the-workspace-separately).
  Show separate decisions for document placement and instruction activation.
  Recompute each digest in staging. Reuse the [bootstrap validation limits](../../packages/contracts/src/workspace-setup.ts)
  there, then discard the temporary text. Never pass imported bytes through
  `initialWorkspaceFiles`. Ordinary admission saves that input in the work plan,
  and the [worker](../../packages/occ/src/agent-provisioning-worker.ts) copies it into
  `workspace_setups`. Import must skip both copies and the bootstrap Secret.
- Keep the inventory and allowed destinations in protected staging. Bind its
  digest, expiry and opaque reference to the principal, Namespace, archive and
  image. Implement the [preview read](../rfcs/20261227-gateway-import.md#apis)
  for a new CLI process. Reauthorize the owner and destination. Resolve each
  opaque option to one source digest, action and destination, including omission.
  Show the final list before confirmation. For instruction activation, accept
  the local archive again, verify its digest and the file digest, and escape
  control characters when displaying the text. Do not send file contents.
  Flush the private receipt and its directory before submitting. Refuse a reused
  receipt path or failed write.
  Resume only with the authenticated actor and selected OCC origin, Installation
  and Namespace matching the receipt. Never take a connection or credential from it.
- Add the six-field [import variant](../rfcs/20261227-gateway-import.md#apis)
  to [ProvisionAgentBody](../../packages/contracts/src/api/common.ts). Require
  Boolean `development`, default false in the CLI. Refuse inline overrides.
  Save the entire request privately; fingerprint canonical JSON including mode
  and discriminator. In [admission](../../packages/occ/src/agent-provisioning-requests.ts),
  lock the Namespace and call `findByRequest` before expiry checks. Reauthorize
  existing work. Return its handle on exact replay; otherwise conflict without
  reading staging. For new requests, lock the unused preview. Recheck owner,
  grants, expiry, destination and choices against the displayed inventory.
  Reject stale, duplicate, missing or unknown decisions. Resolve frozen inputs,
  repeat provisioning and binding checks, consume the preview, bind selections
  and enqueue in [one transaction](../../packages/occ/src/state/postgres-provisioning.ts).
  Only protected references and digests travel with work for file delivery.
  Transfer cleanup to the job. At its deadline stop restore and clean staging;
  never extend preview or admit twice.
- Add an optional recovery capability to the [Configuration Driver](../../packages/contracts/src/drivers/configuration/index.ts).
  Check support before consuming the preview. Reuse the
  existing effect identity and store the selected Driver identity. The exact
  create must distinguish confirmed storage, a confirmed reservation without
  a document send, definite non-dispatch and an unknown outcome. Return opaque
  receipts for confirmed outcomes. A timeout, lost claim or missing document
  proves neither non-dispatch nor completion. Preserve the original evidence on
  replays. Never clear an earlier uncertain send on a later refusal.
- On create, persist evidence that binds the operation to the job, Namespace,
  document and backend object. The Kubernetes Driver reserves the ConfigMap
  name with an operation marker. It publishes the document and the server-assigned
  UID together, conditional on the reservation’s UID and resource version.
  After a lost reply, verify the marker, document and recorded UID against the
  live object before issuing a storage receipt. Hold an identical replacement,
  even if it carries copied markers. Keep backend fields and callbacks out of OCC.
- Only the original sender under a live claim may record a confirmed reservation
  when it knows it never sent the document. Persist its receipt for cleanup only.
  It cannot authorize publication, another create or handoff. On authorized retry,
  verify the original empty reservation and conditionally delete it. Confirmed
  absence with that receipt can settle cleanup. Hold a lost reservation reply,
  an uncertain document write or a changed object.
- Under a live claim, OCC must verify that the pending write has no recorded
  Configuration or Agent. Check the metadata again when marking cleanup before
  deletion. The Driver verifies the receipt and document and atomically checks
  identity and version on delete. Expire a job after OCC records its Agent but
  before handoff. Verify that the retained Agent’s Configuration stays readable.
- After expiry, allow only inspection and cleanup of an unrecorded write, including
  retry after a failed delete or exhausted attempts. Never repeat creation,
  reopen staging or hand off a deployment. Reauthorize the initiator and check
  the original Driver. Hold unresolved work and refuse changed documents. Give
  matching recovery guidance on status and retry, including retained Agents.
  After Source deletion, the authorized initiator can still read cleanup status
  and recover the same handle by exact replay. Check actor and Namespace grants.
  Check unsent, late, changed, replaced and already deleted targets, interruption
  and lease loss. Verify ordinary provisioning with and without this capability.

### 4. Restore once and start through normal provisioning

- First verify a supported state conversion against the [pinned runtime](../../deploy/runtime/openclaw-source.json).
  Full [backup restore](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md)
  does not remove saved sign-ins. Read the verified snapshot catalog without
  executing archived code. Enumerate transcript artifacts from the full archive
  separately from all SQLite sessions, generations, events and cold references,
  including inactive history. Check each file against its recorded size, digest
  and history identity before counting an embedded copy and a file as one.
  Refuse detached history without a verified mapping. Refuse unknown schemas,
  unreadable generations, missing parents, duplicate IDs, unsupported events
  and attachments before provisioning. A list of visible sessions cannot
  establish completeness. Match the inventory to the SDK records exactly.
  Rebuild supported text histories with the runtime's strict append operation,
  parents first. Preserve explicit IDs and timestamps. Compare the complete
  stored graph and active path, including inactive siblings, before first start
  and after restart. Keep fresh identities and a valid client store binding.
  If this cannot be demonstrated, block apply. Do not patch OpenClaw in OCE.
- Bind one confirmed preview to one provisioning request in the same transaction.
  The [worker](../../packages/occ/src/agent-provisioning-worker.ts) creates the
  Configuration and Agent, then passes the restore reference with first revision
  preparation. At [deploy admission](../../packages/occ/src/agent-deployment-requests.ts),
  OCC must reject competing requests until activation and provisioning succeed.
  Only the import worker can submit the first revision under its live claim.
  Saving its ID does not release the hold. Keep the hold on failed imports.
  Stall enrollment and try another deployment with valid deploy permission.
  Require a conflict and no new revision. Repeat after failure. On a successful
  import, verify that ordinary deployment works after activation.
- Extend [Sandbox provisioning](../../packages/contracts/src/drivers/sandbox/index.ts)
  separately from the four-file Secret. Require a positive capability check
  before upload. In [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts),
  bind the approved stream to the exact setup and Sandbox. Extend the
  [OpenShell initializer](../../apps/controller/src/drivers/sandbox/openshell/driver.ts)
  to receive approved documents and instructions directly from protected
  staging. Require an authenticated, instance-bound channel before upload.
  [OpenShell exec](../../apps/controller/src/backends/openshell/proto/gateway.proto)
  selects by name. Do not use it for import without [instance binding](https://github.com/ai-openshell/openshell/issues/5872). Recheck paths, sizes and digests under the workspace
  lock. Write to a fresh workspace, verify contents, then persist a receipt.
  A replacement Sandbox or missing marker must not trigger a blind replay.
- Add a pre-enrollment workspace phase before Compute calls `prepareHarnessNode`.
  Today `prepareWorkspaceNode` needs a ready Gateway to issue node setup.
  Calling normal Harness provisioning first would wait for that Gateway.
  Reserve a specific Sandbox and its workspace without node setup, model
  credentials or a running Harness. Permit only the private initializer. Keep
  the reservation and workspace receipt through retries. On refusal or expiry,
  reconcile owned reservations without touching a replacement instance.
- Restore the converted state to the fresh Gateway claim. Hold both execution
  and Gateway Deployment creation until Compute verifies both storage receipts.
  Never send the backup or the Gateway claim to the Sandbox. For AC-5 check
  nested documents, denied startup files, changed digests and a lost reply.
  Test a changed destination and concurrent confirmations. Check an approved
  instruction marker in the destination only. Check its absence from the work
  plan, setup rows, database backup, Secrets, audit and logs before and after
  cleanup. Verify that expiry or a failed transfer leaves no readable copy.
- After both receipts, start the Gateway for enrollment only. Omit and report
  archived channels. Reject effective channel settings, credentials or network
  grants before start. Supply fresh node setup to the reserved instance.
  Recheck storage, instance and completion marker before Harness activation.
  Keep user access closed until enrollment and activation succeed. Stop on
  reservation changes. Test first start without a node, restart between phases
  and Sandbox replacement without early start or replay.
  Pause enrollment with [Slack Socket Mode](../../docs/reference/drivers/slack-channel.md#credential-validation)
  enabled in the backup. Verify no channel Secret, egress, socket or inbound
  traffic through activation. Require separate authorized deployment afterward.
- After a lost admission reply, resend the receipt to recover the work handle.
  Check fresh-process Apply, denied inventory reads by another actor or Namespace,
  revoked grants, an expired unused preview, and replay after cleanup with
  matching and changed choices. Replace the local archive and require refusal
  before showing instructions. Replay with a changed development flag and expect
  conflict. Assert one queue entry. On worker
  restart, compare the durable receipt with the exact Agent, volume and digest.
  Never repeat a completed restore or overwrite an ambiguous volume. Prove
  AC-1 and AC-3, then enable apply. Verify ordinary provisioning still works.

## Verification

Extend [First Agent](../../tests/integration/local-first-agent-real.test.mjs)'s
[OpenShell k3d fixture](../../tests/integration/local-first-agent-openshell-k3d-real.test.mjs)
with Dedicated native OpenClaw. Keep ordinary coverage. Neither Codex nor
stock `occ dev up` proves import. The First Agent fixture owner must:

- Start the [disposable cluster](../../internal/occdev/openshell_k3d.go) with
  `OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell occ dev up`. Verify native Harness
  support, Kubernetes Compute and in-cluster PostgreSQL. Use the selected image
  for verification and restore. Require the [chart worker role](../../deploy/helm/openclaw-enterprise/templates/rbac.yaml),
  not administrator credentials, for provisioning.
- Exercise the [Installation](../../internal/occdev/kubernetes.go) with private,
  capacity-limited staging. Do not treat a `local-path` storage request as a quota.
  Before AC-6, verify every scratch path, enforce a combined hard limit and prove
  key removal and storage disposal on a disposable sample. Pod deletion alone
  does not prove cleanup. Refuse upload without protection. Remove the fixture
  resources on failure too.

Extend [provisioning integration](../../tests/integration/kubernetes-compute-provisioning-api-case.ts)
for admission, ownership and recovery. Register scenarios. Record behavioral
failure on the parent and success on the candidate. Keep provider proof separate.

1. In the disposable environment, start an isolated standalone Gateway with
   several identifiable sessions, workspace files, a non-default setting and
   one disposable credential. Stop writes. Run `openclaw backup create --verify`.
2. Preview and apply through the CLI. Compare the report with saved settings,
   Source metadata and bindings. Verify key absence without printing it. Record
   restore and startup ordering, Agent readiness, session history and file
   hashes after replacement. Run a model turn only with an authorized test key.
3. Repeat with a real older release. Capture the version refusal and check for
   no new Agent. Check revoked access, expired staging, duplicate requests and
   interrupted writes. Confirm cleanup without touching the original Gateway.
4. Capture a full backup with a retained cold transcript and no surviving
   database reference. Verify the file is present in the archive and absent
   from the database inventory. Confirm that preview refuses unmapped history
   before provisioning and removes staging. As a control, verify that matching
   embedded and file copies do not duplicate messages.
5. Record commands, redacted results, versions and unproven outcomes in each
   PR. Stop only the disposable stack using its recorded cleanup command.

## Delivery record

No runtime proof yet. With each implementation change, update the affected
[CLI](../../docs/reference/cli.md), [Compute](../../docs/reference/drivers/compute.md),
[provisioning flow](../../docs/flows/agent-provisioning.md), operator guide,
OpenAPI, cheat sheets and RFC status. Keep the decision status independent.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-28: Propose Configuration Driver receipts and cleanup-only recovery after import expiry. Revises `b2cd7521713e`.

- 2026-12-28: Include detached cold transcripts in the archive inventory and acceptance checks. Revises `c661e90add57`.

- 2026-12-28: Defer pre-upload inspection. Check compatibility during protected restore and account for inactive history. Revises `ecea518e83a9`.

- 2026-12-27: Distinguish deferred inspection from lease loss after reviewing `2b3149127eb1`.

- 2026-12-27: Require fresh preview after enrollment (review of `5bf674b71a01`).

- 2026-12-27: Define channel exclusion, fixture prerequisites and Job cleanup after `2154e006d46c` review.

- 2026-12-27: Scope inspection to one server after `2154e006d46c`.

- 2026-12-27: Separate commissioning from worker admission after review of `68dc4b2078ce`.

- 2026-12-27: Propose commissioning one managed tenant for version inspection; architecture and security review remain open.

- 2026-12-27: Propose cleanup-only recovery after inspecting `169d6af58a90`.

- 2026-12-27 10:25 UTC: Separate package measurement from archive preview before changing Compute.

- 2026-12-27 05:58 UTC: Specify the archive digest and complete import request after review of `ec958d9d9490`.

- 2026-12-27 05:45 UTC: Define authorized preview retrieval and recovery after expiry following review of `14c313ea2124`.
- 2026-12-27 05:23 UTC: Bind confirmed file choices at admission and keep imported instructions out of ordinary setup storage after review of `979436a49773`.
- 2026-12-27 04:31 UTC: Specify protected scratch, Sandbox handoff and native First Agent proof after review of `2d705977258a`.
- 2026-12-27 04:10 UTC: Planned Migrate against `dd119d393f5d` after RFC submission.
