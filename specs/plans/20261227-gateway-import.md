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

Migrate reviewed sessions, settings and workspace into a new Agent before first start, without old grants. [AC-1–3 and AC-5–6](../rfcs/20261227-gateway-import.md#acceptance-criteria). Attach is excluded.

## Implementation

### 1. Check the source locally

Local backup checks, settings reports, workspace review and Source enrollment need no [deferred inspection](../rfcs/20261227-gateway-import.md#pre-upload-target-inspection-deferred): no inspection routes, controller, migrations or commissioning.

### 2. Preview a backup without creating an Agent

- After destination confirmation and consent, [occ](../../internal/occcli/cli.go) sends headers only. Register the [route](../../packages/contracts/src/api/routes.ts); [Agent handlers](../../apps/controller/src/http/agents.ts) authorize Namespace access and reserve protected storage.
  Only HTTP 103 with one `x-occ-import-ready: reserved` permits the [client](../../internal/occclient/client.go) to stream the archive, never live state. HTTP 100 and timeout do not. Enforce limits without `Content-Length`; audit refusals without payloads.
- Extend [Compute](../../packages/contracts/src/drivers/compute/index.ts) for preview and initial state. Refuse unsupported Drivers, images or placements before upload. Run the [offline helper](../../apps/controller/src/drivers/compute/kubernetes/index.ts) without network, service account token or Gateway credentials. Before extraction reject missing or unequal manifest/package versions and changed pins; recheck manifest and image at restore. On mismatch report both versions and remedy; no Agent or Gateway.
- For [protected staging](../rfcs/20261227-gateway-import.md#protect-the-archive-and-every-temporary-copy), propose a fully allocated fixed-size file per import, mounted as loop-backed ext4. Before upload verify mounts, read-only root and fresh-key encryption of every writable path, including home, `os.tmpdir()`, SQLite scratch and restore target. Refuse node fallback.
- Package the default-off broker as a designated-node host service. Operator-approved bootstrap confines it to the exclusive device and exact target parent, including mount-leaf creation. The unprivileged chart CSI frontend registers with kubelet; broker authenticates local requests. Without confinement refuse publication.
- Journal intent outside the tenant Namespace before CREATE. Under the retirement lock commit backing identity and grant generation before attach. Implement this fence first without mount privileges; clean known-unattached backing, retain uncertain attachments across restart. Pod binding is not attachment intent. Match RFC identities before publish; never reuse handle/target pairs across generations. Retry only identical live mounts; after retirement only drain and dispose.
- On authorized creation and retrieval return separate archive and inventory SHA-256 digests. Freeze name, Configuration, execution mode, model, Source bindings, Sandbox registration, image and policy. Report incompatible versions, incomplete history and unsupported layouts. Enforce expiry after disconnect. Prove AC-2 via CLI and API; keep Apply unavailable.

### 3. Turn reviewed settings into provisioning inputs

- Filter the complete archived configuration to explicitly supported nonsecret fields. Run regular Configuration and Compute validation; report replacements and omissions without values.
- Check Namespace, permissions, provider and use; confirm [Source enrollment](../../docs/reference/credential-sources.md) separately. Renew consent before posting archive, name, model and Source ID. Require unchanged GET, confirmed bindings and inventory before Apply. Verify the Agent's Source and key absence from reports and work.
- Apply the [workspace file rules](../rfcs/20261227-gateway-import.md#review-the-workspace-separately): separate placement from instruction activation. In staging recompute each digest, apply [bootstrap limits](../../packages/contracts/src/workspace-setup.ts) and discard temporary text. Bypass `initialWorkspaceFiles` to keep imported bytes out of work plans, [worker](../../packages/occ/src/agent-provisioning-worker.ts) `workspace_setups` and the bootstrap Secret.
- Stage inventory and allowed destinations privately. Bind digest, expiry and opaque reference to principal, Namespace, archive and image. For [fresh-process preview](../rfcs/20261227-gateway-import.md#apis), reauthorize owner and destination; resolve each option to source digest, action and destination, including omission. Show final choices before confirmation.
  For activation, verify local archive and file digests again; escape control characters when displaying instructions. Never send file contents. Before submission flush private receipt and directory; refuse reuse or write failure. Resume only when authenticated actor, selected OCC origin, Installation and Namespace match. Never obtain connection or credentials from the receipt.
- Add the six-field [import variant](../rfcs/20261227-gateway-import.md#apis) to [ProvisionAgentBody](../../packages/contracts/src/api/common.ts). Require Boolean `development` (CLI default false); refuse inline overrides. Save the entire request privately and fingerprint canonical JSON including mode and discriminator.
  [Admission](../../packages/occ/src/agent-provisioning-requests.ts) locks the Namespace and calls `findByRequest` before expiry checks. Reauthorize existing work; return its handle on exact replay, otherwise conflict without reading staging.
  Lock an unused preview; recheck owner, grants, expiry, destination and choices against displayed inventory. Reject stale, duplicate, missing or unknown decisions. Resolve frozen inputs, repeat provisioning and binding checks, consume preview, bind selections and enqueue [atomically](../../packages/occ/src/state/postgres-provisioning.ts). Work carries only protected references and digests for file delivery. At deadline the job stops restore and cleans staging. Never extend preview or admit twice.
- Before consuming the preview require [Configuration Driver](../../packages/contracts/src/drivers/configuration/index.ts) recovery. Persist Driver and effect identities; distinguish storage, unsent reservation, definite non-dispatch and uncertainty. Preserve original receipts on replay. Timeout, lost claim, absence or later refusal cannot settle an uncertain send.
- Bind evidence to job, Namespace, document and backend object. Kubernetes reserves the ConfigMap name with an operation marker; publish document and server-assigned UID together, conditional on reservation UID and resource version. Recover lost replies by comparing live marker, document and recorded UID. Hold even identical replacements. Keep backend details out of OCC.
- Only the original sender under a live claim can certify an unsent reservation. Its receipt permits cleanup only: on authorized retry conditionally delete the verified empty reservation or settle confirmed absence. Hold lost replies, uncertain writes and changed objects.
- Under a live claim, OCC checks for no recorded Configuration or Agent and repeats that check when marking cleanup. The Driver verifies receipt and document, then deletes conditionally on identity and version. Expire a job between Agent recording and handoff: its Configuration must remain readable.
- After expiry allow only inspection and cleanup of unrecorded writes, including failed deletes or exhausted attempts. Never recreate, reopen staging or hand off deployment. Reauthorize the initiator, verify the original Driver, hold uncertainty and refuse changed documents.
  Give consistent status and retry guidance for cleanup and retained Agents. After Source deletion, verify actor and Namespace grants for cleanup status and exact handle replay.
  Exercise unsent, late, changed, replaced and deleted targets, interruption, lease loss and ordinary provisioning with/without recovery.

### 4. Restore once and start through normal provisioning

- Follow [the proposed restore contract](../rfcs/20261227-gateway-import.md#restore-state-before-first-start). [Full restore](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/cli/backup.md) can retain sign-ins. Never run archived code/SQL/DDL, copy databases or patch OpenClaw.
  Inventory transcript files independently of SQLite sessions, generations, events and cold references, including inactive history. Deduplicate embedded/file copies by size, digest and history identity. Compare the complete inventory to SDK records. Refuse unmapped detached history, unknown schemas, unreadable generations, missing parents, duplicate IDs, unsupported events and attachments before provisioning.
- Bind an attribution-free canonical source window to the protected verified packet, [pinned version](../../deploy/runtime/openclaw-source.json), trusted schema, exact key and incarnation. Require nonnegative safe-integer milliseconds within stock date bounds, correct nullability, all checkable mirrors and stock producer invariants. Preserve historical clocks, including birth when its inputs no longer survive. They do not prove wall time, age, expiry or authority. Never equate independent samples.
- Only stock SDK/Doctor rebuilds messages and branches: strict append, parents first, fresh cursor generation. Prefer stock historical import if available; Doctor accepts transcript mtime, not the historical window.
  Otherwise propose one atomic Compute step per fresh, exclusively held offline trial and destination before first start. Never write source, live stores or readback. Bind only `created_at`, `updated_at`, `transcript_updated_at`, `transcript_observed_at`, `row_transcript_json` and `row_transcript_updated_at` as typed values.
  Before writing, recompute the complete summary from canonical active messages with the pinned stock projection, ignoring the cache. Compare its typed contents and indexed sequence to the packet; require the cache clock to match the mutation watermark. Refuse unavailable proof. Recheck identity, generation and inputs in the transaction; write only the verified clocks and recomputed summary. Roll back on drift or interruption; refuse uncertainty.
  Require fresh identities and valid client store binding. Refuse lifecycle events and heads without separately reviewed preservation: no omission, state-version reset or identity replay.
- After atomic admission the [worker](../../packages/occ/src/agent-provisioning-worker.ts) creates the Configuration and Agent. Only its live claim can submit the first revision's restore reference.
  [Competing deployments](../../packages/occ/src/agent-deployment-requests.ts) must conflict without another revision despite valid grants, even after revision save, stalled enrollment or failure. Verify normal deployment after activation and provisioning succeed.
- Extend [Sandbox provisioning](../../packages/contracts/src/drivers/sandbox/index.ts) separately from the four-file Secret.
  Before upload require positive capability and an authenticated instance-bound channel. [Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts) binds the stream to the exact setup and Sandbox; the
  [initializer](../../apps/controller/src/drivers/sandbox/openshell/driver.ts) receives approved documents and instructions directly from protected staging.
  [OpenShell exec](../../apps/controller/src/backends/openshell/proto/gateway.proto) selects by name; refuse it without [instance binding](https://github.com/ai-openshell/openshell/issues/5872).
  Under the workspace lock recheck paths, sizes and digests, write and verify a fresh workspace, then persist its receipt. Never replay blindly on replacement or marker loss.
- Before `prepareHarnessNode` reserve one Sandbox and workspace; ordinary `prepareWorkspaceNode` waits for Gateway setup. Permit only the private initializer, without enrollment, model credentials or Harness execution. Retain reservation and receipt across retries; on expiry or refusal reconcile only the original.
- Compute creates a fresh, separate Agent-owned `ReadWriteOncePod` Gateway claim. Persist UID, StorageClass and receipt with the Agent. At first start and redeploy verify binding and marker; never reconcile ordinary `ReadWriteOnce` storage or recreate a missing imported claim. On deletion drain writers, delete by UID precondition, confirm absence, then release binding. Hold mismatches and preserve replacements. Refuse deployment and deletion without the restore owner. Ordinary claims remain unchanged.
- Block Gateway Deployment creation and execution until both receipts verify. Never expose archive or Gateway claim to Sandbox. AC-5 covers nested documents, denied instructions, digest changes, lost replies, destination changes and concurrent confirmations. Verify the approved marker only at destination, absent from work plans, setup rows, database backups, Secrets, audits and logs before and after cleanup. Expiry or failed transfer leaves no readable copy.
- Start for enrollment only. Report and omit archived channels; refuse effective channel settings, credentials or network grants before start. Supply fresh node setup to the reserved instance. Verify the [launch guarantees](../rfcs/20261227-gateway-import.md#driver-contracts): revoke the grant and replace the process in separate cases; neither may deliver credentials or execute.
  Recheck storage, instance and completion marker before Harness activation. Stop on reservation changes. Admit users only after enrollment and activation.
  Test first start without a node, restart between phases and Sandbox replacement without early start or replay.
  Pause enrollment with archived [Slack Socket Mode](../../docs/reference/drivers/slack-channel.md#credential-validation) enabled. Expect no channel Secret, egress, socket or inbound traffic through activation; require separate authorized deployment afterward.
- Check fresh-process Apply and lost-reply replay after cleanup: one queue entry. Deny cross-actor/Namespace use, revoked grants and expired unused previews. Conflict on changed choices/mode. Refuse replaced archives before displaying instructions. After restart match Agent, volume and digest to receipt; never repeat restore or overwrite ambiguity. Gate Apply on AC-1, AC-3 and ordinary provisioning.

## Verification

Extend [First Agent](../../tests/integration/local-first-agent-real.test.mjs)'s [OpenShell fixture](../../tests/integration/local-first-agent-openshell-k3d-real.test.mjs) with Dedicated native OpenClaw; retain ordinary coverage. Neither Codex nor stock `occ dev up` proves import.

- Start [disposable k3d](../../internal/occdev/openshell_k3d.go) with `OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell occ dev up`. Verify native Harness support, Kubernetes Compute and in-cluster PostgreSQL. Verify and restore with the selected image; provision as [chart worker](../../deploy/helm/openclaw-enterprise/templates/rbac.yaml), never administrator.
- Use test-only CSI StorageClass [csi-hostpath-sc](https://github.com/kubernetes-csi/csi-driver-host-path/blob/bfacf5a315e76cbfe428bb2f1a2be8f3c97095f9/examples/csi-storageclass.yaml), not stock `local-path`, for imported destinations. Require second-writer refusal, stable claim UID through redeploy and replacement-safe deletion. Without this class report missing proof.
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
Separate parent failure and candidate success from provider proof.

1. Seed an isolated Gateway with identifiable sessions, workspace files, a non-default setting and disposable credential. Quiesce writes; run `openclaw backup create --verify`.
2. Preview and Apply through the CLI. Compare report, saved settings, Source metadata and bindings. Verify key absence without printing it. Record restore/start ordering, Agent readiness, session history and file hashes after replacement. Run a model turn only with an authorized test key.
3. Repeat with a real older release; verify the AC-2 refusal. Exercise revoked access, expired staging, duplicate requests and interrupted writes; confirm cleanup leaves source untouched.
4. Include detached cold history absent from SQLite: refuse unmapped history before provisioning; remove staging. Matching embedded/file copies must not duplicate messages.
5. On stock k3d use distinct valid clocks and an inactive sibling. Independently reopen source, trial and destination read-only. Before start and after restart compare the whole packet, windows, rebound entries, mtime, SDK records, IDs, parents, timestamps, content, inactive siblings, active path, event identities/navigation and logical index. Require fresh generation, no source change and no readback repairs.
6. In a disposable archive change the cached preview, retaining valid JSON, freshness clock and sequence. Require refusal before writing. Substitute a key, incarnation or generation; interrupt the write or change an input before commit. Require no partial update, completion receipt or start. A lifecycle-bearing backup must still refuse; a successful window trial cannot authorize Apply.
7. Record commands, redacted results, versions and gaps per PR. Stop only the disposable stack with its recorded command.

## Delivery record

[Two stock releases](https://github.com/openclaw/openclaw-enterprise/pull/9062) produced
verified backups. Installed storage, launch and end-to-end restore remain unproven.
Update [CLI](../../docs/reference/cli.md), [Compute](../../docs/reference/drivers/compute.md),
[provisioning](../../docs/flows/agent-provisioning.md), guides, OpenAPI, cheat sheets
and RFC implementation status with each affected change.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-31: Propose historical window restoration. Revises `48f0c2012cd9`.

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
