---
rfc: ../rfcs/20261227-gateway-import.md
---

# Implementation plan: Migrate a standalone Gateway

- **ID:** RFC-20261227-gateway-import
- **Delivery status:** In progress
- **Owner:** roboclaw-bot
- **Authority:** [Proposed Gateway import](../rfcs/20261227-gateway-import.md), [PR #9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Source baseline:** `dd119d393f5d8bbda5feb81c2704539bf9b2c86f`

## Outcome and scope

An operator previews a full backup, resolves credentials and creates a new
Agent. Its first start must preserve the reviewed sessions and workspace
without importing the old Gateway's authority. See [AC-1 through AC-3 and AC-5 through AC-6](../rfcs/20261227-gateway-import.md#acceptance-criteria).
Attach is not part of this plan.

## Implementation

### 1. Check the target version without uploading

- Verify locally before [checking the version](../rfcs/20261227-gateway-import.md#check-versions-without-uploading).
  POST only version and reusable request ID. Reject invalid versions and extra
  fields. Register Namespace routes in [the API](../../packages/contracts/src/api/routes.ts).
  Audit admission, dispatch, denials and outcomes without contents. Read-only
  GET rechecks Installation, ready Namespace, actor and both grants.
- Apply the [recovery rules](../rfcs/20261227-gateway-import.md#database-entities)
  to [durable work](../../packages/occ/src/controller-work.ts). Under Namespace
  lock, return the handle on exact replay, conflict on changes and enforce one
  execution and two unsettled checks. Lease loss after dispatch intent means
  cleanup only. Never free a known-UID slot before verified cleanup. Never
  reclaim a released slot. Report pending cleanup, interruption or expiry.
  Advise private investigation without disclosing other checks.
- Let Compute return pending during measurement and cleanup. Under lease,
  atomically save a private checkpoint and defer with a delay. Consume it once
  on the next claim. Preserve placement, deadline, Job and observed Pod UIDs,
  gate state and any unpublished result. Reauthorize before continuing measurement.
  Never repeat CREATE or gate release. Test one worker completing an unrelated
  Agent stop during a slow pull and delayed cleanup. Crash after resumption;
  verify cleanup only.
- Add optional [Compute](../../packages/contracts/src/drivers/compute/index.ts)
  measurement and cleanup. The [worker](../../apps/controller/src/worker.ts)
  owns the lease. Kubernetes Compute uses the configured Dedicated Gateway digest,
  not an image tag or controller pin. The fixed command reads the installed
  OpenClaw package version, not archived files. Use a read-only root, no network,
  no service account token and no credential mounts. Bound time, retries and
  output. Require success from the owned Job and exact Pod.
  Before CREATE, persist intent and opaque Compute evidence for the original
  cluster and Namespace UID. Recheck physical placement on every cleanup attempt;
  absence elsewhere proves nothing. Verify image identity at dispatch and before
  reporting; refuse missing, mutable or changed images. Never expose helper logs.
- Pre-upload inspection requires one serving API server, as in [OpenShell k3d](../../internal/occdev/openshell_k3d.go).
  The Job controller might never contact other servers. An independent security
  administrator verifies server inventory, not load-balancer addresses. Pin the
  server, Installation, cluster and
  [managed tenant](../../docs/reference/drivers/kubernetes-compute/configuration.md#guarded-stock-box-tenant)
  name and UID under Restricted, without the Box exception. Fence ordinary
  writers, including workers. Drain Jobs, their Pods and recreating controllers.
  Verify worker and scheduler identities. Reject shared Job controller identities.
- Install the final Pod guard first. Match request Namespace and authenticated
  Job controller, not labels or generated names. Reject UID drift, missing gates
  and preassigned nodes. Protect Job and Pod updates, subresources and deletion.
  Prevent OCE and release writers from changing the Namespace identity or
  disabling the last effective Deny policy or binding.
- During commissioning only, independently block node assignment and both
  binding endpoints. Admit only the administrator's fixed, credential-free,
  ungated probe Job. Require the pinned server's audit record linking its UID
  and the real Job controller's Pod request to the named gate policy and binding
  that denied it. Exclude dry runs, impersonation and unrelated denials. Keep
  writers and scheduling blocked on admission or missing evidence.
- Close probe admission, drain in-flight writes, delete probes by UID and verify
  absence before enabling only the worker's fixed gated inspection Jobs. Keep
  the Pod guard unchanged. Restrict `bindings` and `pods/binding` to the scheduler.
  Only the worker removes gates after recording UID under lease. Verify gated
  inspection, Deployment startup and unaffected Jobs elsewhere. Compute refuses
  before CREATE on multiple servers or missing, stale or changed evidence. Test
  those refusals. Fence dispatch before topology changes. Recommission after
  server replacement. Protect late submissions. Before decommissioning, fence
  writers, drain in-flight requests and maintain cleanup until verified.
  Design preview and restore Jobs separately.
- For offline k3d, fetch the platform manifest from containerd by digest.
  Only the Installation supplies `images.gatewayManifestBase64` (canonical Base64,
  64 KiB raw maximum). Compute verifies SHA-256, format and observed image as
  for anonymous HTTPS. Test offline success and stale evidence without fallback.
- On success, failure, expiry or restart, use the [chart worker role](../../deploy/helm/openclaw-enterprise/templates/rbac.yaml).
  Delete the owning Job with its UID precondition and `Foreground` propagation.
  Kubernetes removes dependent Pods. Verify Job absence and no Pods owned by
  that UID before settlement. Test delayed deletion without Pod delete rights.
  Absence alone cannot prove non-creation. Never retry CREATE. Retry fairly
  with delays. Publish terminal results only after verified cleanup or confirmed
  non-creation.
- Run the [AC-2 interruption cases](../rfcs/20261227-gateway-import.md#acceptance-criteria),
  including stale replay and a second crash while another check holds the slot.
  Before Agent creation, test the shipping CLI with matching and older releases,
  both versions and remedy on mismatch, revoked grant, IAM outage, wrong actor,
  changed image, lost reply and expiry. Verify unchanged Agent and Source
  inventories. Repeat comparison at preview against verified staged bytes.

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
  Use an isolated Job without a service account token or network access.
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

### 4. Restore once and start through normal provisioning

- First verify a supported state conversion against the [pinned runtime](../../deploy/runtime/openclaw-source.json).
  Full [backup restore](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md)
  does not remove saved sign-ins. The runtime must preserve transcript links
  while creating fresh local identities and a valid client store binding.
  If this cannot be demonstrated, block apply. Do not patch OpenClaw in OCE.
- Bind one confirmed preview to one provisioning request in the same transaction.
  The [worker](../../packages/occ/src/agent-provisioning-worker.ts) creates the
  Configuration and Agent, then passes the restore reference with first revision
  preparation. No other deployment can start this Agent until restore completes.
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

- Extend [cluster creation](../../internal/occdev/openshell_k3d.go) before
  `OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell occ dev up` with private API audit
  capture scoped to commissioning. Use the Kubernetes control plane and in-cluster
  PostgreSQL. Verify native Harness support. Require the administrator's
  attributable denial and positive controls before AC-2.
- Extend [Installation generation](../../internal/occdev/kubernetes.go) with
  approved isolated helper placement outside the inspection tenant. Supply a
  fresh, exclusive, hard-limited ext4 volume with [fscrypt v2](https://docs.kernel.org/filesystems/fscrypt.html)
  per import, not `local-path`. Before AC-6, demonstrate scratch containment,
  quota enforcement, verified key removal and volume disposal on a disposable
  sample. Pod deletion is insufficient. Missing evidence blocks upload. Remove
  fixture resources and private audit output on failure too.

Extend [provisioning integration](../../tests/integration/kubernetes-compute-provisioning-api-case.ts)
for admission, ownership and recovery. Register scenarios. Record behavioral
failure on the parent and success on the candidate. Keep provider proof separate.

Use a real standalone Gateway for [AC-1 through AC-3](../rfcs/20261227-gateway-import.md#acceptance-criteria).
Compare the saved Configuration, Source binding, history and file hashes after
Pod replacement. Verify key absence without printing it. Test a model turn only
with an authorized key. Repeat with an older release. Record commands, redacted results, versions and gaps per PR. Remove
only disposable resources. Leave the source untouched.

## Delivery record

[#9065](https://github.com/openclaw/openclaw-enterprise/pull/9065)
[checks backups, reviews workspace metadata, previews settings with archived JSON includes and prepares an unbound OpenAI Source](../../docs/flows/gateway-import.md).
Stock `--check-target-version` refuses before Job creation: no commissioning
verifier ships. Runtime qualification remains pending.

Before that guard, [comparison](https://github.com/roboclaw-bot/openclaw-enterprise/actions/runs/52116542803/job/161151346898)
matched 2026.12.14 and refused a 2026.12.6 backup.
[One worker](https://github.com/roboclaw-bot/openclaw-enterprise/actions/runs/52183939446/job/161367683134)
completed a draft Agent’s Stop between gate release and settlement.
Neither result qualifies commissioned inspection.

[PostgreSQL](https://github.com/roboclaw-bot/openclaw-enterprise/actions/runs/52181994904/job/161361415925) verified single-use checkpoints.
[Standalone conversion](https://github.com/roboclaw-bot/openclaw-enterprise/actions/runs/52168343522/job/161317302942) preserved indexed text branches.
Recovery without a Job UID, protected upload, provisioning and restore remain open.
Apply is disabled; no acceptance criterion is complete.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-27: Record post-release observation and Stop ordering at `0f3db8e7bcb`.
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
- 2026-12-27 05:12 UTC: Record separate OpenAI Source preparation against `49e7f44df091`.
- 2026-12-27 05:01 UTC: Record unsaved settings validation against `d5b7e0dfaa1e`.
- 2026-12-27 04:31 UTC: Specify protected scratch, Sandbox handoff and native First Agent proof after review of `2d705977258a`.
- 2026-12-27 04:24 UTC: Recorded the local prerequisite check against `2d705977258a`.
- 2026-12-27 04:10 UTC: Planned Migrate against `dd119d393f5d` after RFC submission.
