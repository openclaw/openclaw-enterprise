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

Preview a full backup, resolve credentials and create a new Agent. Preserve
reviewed sessions and workspace before first start without transferring old grants.
See [AC-1 to AC-3 and AC-5 to AC-6](../rfcs/20261227-gateway-import.md#acceptance-criteria). Exclude Attach.

## Implementation

### 1. Check the source locally

Keep backup checks, settings reports, workspace review and Source enrollment
independent of [deferred inspection](../rfcs/20261227-gateway-import.md#pre-upload-target-inspection-deferred). Omit its routes, controller work, migrations
and commissioning. Compare versions during restore.

### 2. Preview a backup without creating an Agent

- After destination confirmation and consent, [occ](../../internal/occcli/cli.go) sends headers only.
  Register the [route](../../packages/contracts/src/api/routes.ts). [Agent handlers](../../apps/controller/src/http/agents.ts) authorize
  Namespace access and reserve protected storage before signaling readiness.
  Only HTTP 103 with one `x-occ-import-ready: reserved` lets the [client](../../internal/occclient/client.go) stream
  the archive, never live state. Neither HTTP 100 nor timeout suffices. Enforce
  limits without `Content-Length`. Audit refusals without payloads.
- Extend [Compute](../../packages/contracts/src/drivers/compute/index.ts) for preview and initial state.
  Refuse unsupported Drivers, images and placements before upload. Run the offline
  [Kubernetes helper](../../apps/controller/src/drivers/compute/kubernetes/index.ts) without network,
  service account token or Gateway credentials. Compare the installed package with
  the manifest before extraction. Reject missing or unequal versions and changed
  pins. Recheck manifest and image at restore. Use two real releases for AC-2.
  For mismatch, require both versions, a remedy and no new Agent or Gateway.
- Connect Kubernetes Compute to [protected staging](../rfcs/20261227-gateway-import.md#protect-the-archive-and-every-temporary-copy).
  One proposed backing is a fully allocated fixed-size file per import, mounted as
  loop-backed ext4. Verify fresh-key encryption on every writable path, mounts,
  read-only root, home, `os.tmpdir()`, SQLite scratch and restore target before upload.
  Refuse node fallback.
- Package the default-off broker as a designated-node host service. Operator-approved
  bootstrap confines it to the exclusive device and exact target parent, including
  mount-leaf creation. The chart's unprivileged CSI frontend registers with kubelet;
  the broker authenticates local requests. Refuse publication without confinement.
- Journal intent outside the tenant Namespace before CREATE. Before first attach,
  commit backing identity and grant generation under the retirement lock. First
  implement this fence without mount privileges: clean known-unattached backing;
  retain uncertain attachments across restart. A Pod binding is not attachment intent.
  Match the RFC identities before publish; never reuse handle/target pairs
  across generations. Retry only identical live
  mounts; after retirement allow only drain and disposal.
- Return separate archive and inventory SHA-256 digests on authorized creation
  and retrieval. Freeze name, Configuration, execution mode, model, Source bindings,
  Sandbox registration, image and policy. Report incompatible versions, incomplete
  history and unsupported layouts. Honor expiry even after disconnect. Prove AC-2
  through CLI and API; keep Apply unavailable.

### 3. Turn reviewed settings into provisioning inputs

- Accept only explicitly supported nonsecret fields from the complete archived
  configuration. Pass the result through the regular Configuration and Compute
  validators. Report replacements and omissions without showing values.
- Reuse [Credential Source enrollment](../../docs/reference/credential-sources.md).
  Check Namespace, permissions, provider and use. Confirm enrollment separately.
  Renew consent before posting the archive, name, model and Source ID. Require
  unchanged GET, confirmed bindings and inventory before Apply. Refuse unresolved
  bindings. Check the Agent's Source and verify no key enters reports or work.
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
- Require [Configuration Driver](../../packages/contracts/src/drivers/configuration/index.ts)
  recovery before consuming the preview. Persist the Driver and effect identities.
  Distinguish storage, reservation without send, definite non-dispatch and
  uncertainty. Retain original receipts on replay. Neither timeout, lost claim,
  absence nor a later refusal settles an uncertain send.
- Bind evidence to job, Namespace, document and backend object. Kubernetes reserves
  the ConfigMap name with an operation marker. Publish document and server-assigned
  UID together, conditional on reservation UID and resource version. Recover a lost
  reply by comparing live marker, document and recorded UID. Hold even identical
  replacements. Keep backend details out of OCC.
- Only the original sender under a live claim can certify an unsent reservation.
  Its receipt permits cleanup only, never publication, creation or handoff.
  On authorized retry, conditionally delete the verified empty reservation or
  settle confirmed absence with that receipt. Hold lost reservation replies,
  uncertain writes and changed objects.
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

- Verify conversion against the [pinned runtime](../../deploy/runtime/openclaw-source.json).
  [Full restore](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md) preserves sign-ins. Read the verified snapshot catalog without
  executing archived code. Enumerate transcript files independently of SQLite
  sessions, generations, events and cold references, including inactive history.
  Match size, digest and history identity before deduplicating embedded and file
  copies. Refuse unmapped detached history, unknown schemas, unreadable generations,
  missing parents, duplicate IDs, unsupported events and attachments before provisioning.
  Compare the full inventory to SDK records. Use strict append, parents first;
  preserve IDs, timestamps, inactive siblings and the active path. Compare the graph
  before start and after restart. Require fresh identities and valid client store
  binding. Block Apply without proof; never patch OpenClaw in OCE.
- Atomically bind one confirmed preview to one provisioning request. The
  [worker](../../packages/occ/src/agent-provisioning-worker.ts) creates the Configuration and Agent, then supplies the first revision's restore reference.
  Only that worker's live claim permits submission. [Reject competing deployments](../../packages/occ/src/agent-deployment-requests.ts)
  until activation and provisioning succeed, even after saving the revision ID.
  During stalled enrollment and after failure, require conflict without another
  revision despite valid permissions. Verify normal deployment after activation.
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
- Before `prepareHarnessNode`, reserve one Sandbox and workspace. Normal
  `prepareWorkspaceNode` waits for Gateway setup. Allow only the private initializer,
  without enrollment, model credentials or Harness execution. Retain the reservation
  and receipt across retries. On expiry or refusal reconcile only the original.
- Compute creates a separate, fresh Agent-owned `ReadWriteOncePod` Gateway claim.
  Persist its UID, StorageClass and restore receipt with the Agent. On first start
  and redeploy, verify that binding and marker instead of reconciling ordinary
  `ReadWriteOnce` storage. Never recreate a missing imported claim. On deletion,
  drain writers, delete by UID precondition and confirm absence before releasing
  the binding. Hold mismatches; preserve replacements. If the restore owner
  is unavailable, refuse deployment and deletion. Ordinary Agents keep their existing claims.
- Block Gateway Deployment creation and execution until both receipts verify.
  Never expose the archive or Gateway claim to Sandbox. For AC-5 test nested
  documents, denied instructions, digest changes, lost replies, destination changes
  and concurrent confirmations. Require the approved marker only at destination,
  absent from work plans, setup rows, database backups, Secrets, audits and logs
  before and after cleanup. Expiry or failed transfer leaves no readable copy.
- After both receipts, start the Gateway for enrollment only. Omit and report
  archived channels. Reject effective channel settings, credentials or network
  grants before start. Supply fresh node setup to the reserved instance.
  Require the [launch guarantees](../rfcs/20261227-gateway-import.md#driver-contracts).
  In separate tests, revoke the grant or replace the process before launch.
  Verify refusal without credential delivery or execution.
  Recheck storage, instance and completion marker before Harness activation.
  Keep user access closed until enrollment and activation succeed. Stop on
  reservation changes. Test first start without a node, restart between phases
  and Sandbox replacement without early start or replay.
  Pause enrollment with [Slack Socket Mode](../../docs/reference/drivers/slack-channel.md#credential-validation)
  enabled in the backup. Verify no channel Secret, egress, socket or inbound
  traffic through activation. Require separate authorized deployment afterward.
- Replay the receipt after lost admission. Check fresh-process Apply, cross-actor
  and cross-Namespace denial, revoked grants, unused preview expiry and replay
  after cleanup. Changed choices or development mode must conflict. Reject replaced
  archives before displaying instructions. Require one queue entry. On restart,
  match Agent, volume and digest to the receipt. Never repeat restore or overwrite
  ambiguous state. Require AC-1, AC-3 and ordinary provisioning before enabling Apply.

## Verification

Extend [First Agent](../../tests/integration/local-first-agent-real.test.mjs)'s [OpenShell fixture](../../tests/integration/local-first-agent-openshell-k3d-real.test.mjs)
with Dedicated native OpenClaw. Preserve ordinary coverage. Neither Codex nor stock
`occ dev up` proves import.

- Start [disposable k3d](../../internal/occdev/openshell_k3d.go) with
  `OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell occ dev up`. Verify native Harness
  support, Kubernetes Compute and in-cluster PostgreSQL. Verify and restore with
  the selected image. Provision with the [chart worker role](../../deploy/helm/openclaw-enterprise/templates/rbac.yaml), never administrator credentials.
- On disposable k3d, provision the test-only CSI StorageClass [csi-hostpath-sc](https://github.com/kubernetes-csi/csi-driver-host-path/blob/bfacf5a315e76cbfe428bb2f1a2be8f3c97095f9/examples/csi-storageclass.yaml)
  for imported destinations, not stock `local-path`. Prove second-writer refusal,
  unchanged claim UID through redeploy and replacement-safe deletion. Without
  that class, report the positive case as unproven.
- For AC-6, [measure](https://github.com/openclaw/openclaw-enterprise/pull/9102) zero archive bytes through EOF after HTTP 100 then 409 on the
  default [Installation](../../internal/occdev/kubernetes.go). Opt in on k3d without an archive body.
  Match the original filesystem and marker inode in the authorized Pod. Deny sibling,
  replacement and post-retirement mounts. Verify kernel denial for other devices
  and substituted target parents. Deny Compute pool access, reject unencrypted
  scratch and exhaust the quota.
- Retire before delayed CREATE; require affirmative `NeverAllocated`. Lose a create
  reply; crash before recording backing creation. Interrupt attachment, publish
  and unpublish before acknowledgement. Restart and replace the Namespace; recover
  only the original journal, pool and mount. Prove stale unpublish cannot disturb
  later writers. Verify mount and writer drain on-node before handoff. After death
  or expiry, require key absence and backing destruction for `Destroyed`. Hold unreachable originals. Clean up on
  failure. Storage does not qualify Sandbox or Proxy launch.

Register admission, ownership and recovery cases in [provisioning integration](../../tests/integration/kubernetes-compute-provisioning-api-case.ts).
Record parent failure and candidate success separately from provider proof.

1. Start an isolated Gateway with identifiable sessions, workspace files,
   a non-default setting and disposable credential. Stop writes; run
   `openclaw backup create --verify`.
2. Preview and apply through the CLI. Compare the report with saved settings,
   Source metadata and bindings. Verify key absence without printing it. Record
   restore and startup ordering, Agent readiness, session history and file
   hashes after replacement. Run a model turn only with an authorized test key.
3. Repeat with a real older release. Capture the version refusal and check for
   no new Agent. Check revoked access, expired staging, duplicate requests and
   interrupted writes. Confirm cleanup without touching the original Gateway.
4. Verify a detached cold transcript exists in a full backup but not in the
   database inventory. Preview must refuse unmapped history before provisioning
   and remove staging. Matching embedded and file copies must not duplicate messages.
5. Record commands, redacted results, versions and gaps per PR. Stop only
   the disposable stack with its recorded cleanup command.

## Delivery record

[Two stock releases](https://github.com/openclaw/openclaw-enterprise/pull/9062) produced
verified backups. Installed storage, launch and end-to-end restore remain unproven.
Update [CLI](../../docs/reference/cli.md), [Compute](../../docs/reference/drivers/compute.md),
[provisioning](../../docs/flows/agent-provisioning.md), guides, OpenAPI, cheat sheets
and RFC implementation status with each affected change.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-31: Propose a confined node broker and durable pre-attachment fence. Revises `015acc936824`.

- 2026-12-31: Specify imported claim reuse and deletion. Revises `04c28d932eb3`.

- 2026-12-31: Propose allocator-owned CSI publication and physical mount checks. Revises `070d2a8d18b5`.

- 2026-12-30: Require zero archive bytes before reservation. Revises `96aaffdd0215`.

- 2026-12-30: Specify opt-in storage ownership and proof of retirement before and after allocation. Revises `89782e7a3c61`.

- 2026-12-30: Specify storage cleanup after lost replies and authority for launch and Source delivery. Review of `af3928bc39d7` and `923a0073ce3e`.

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
