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

### 1. Check the target version without uploading

- Verify locally before [checking the version](../rfcs/20261227-gateway-import.md#check-versions-without-uploading).
  Send only request ID and version. Keep the ID for retry. Reject invalid versions
  and extra fields. Register Namespace POST and GET in [the API](../../packages/contracts/src/api/routes.ts).
  Audit admission, dispatch, denials and outcomes without contents. Read-only GET
  rechecks Installation, Namespace readiness, actor and both IAM grants.
- Extend [durable work](../../packages/occ/src/controller-work.ts) for pre-Agent checks.
  Under the Namespace lock, return the original handle on exact replay, conflict
  on changed input and enforce one execution and two unsettled checks in storage.
  On first takeover of started work, atomically persist cleanup-only state and
  permanent slot disposition and invalidate the old claim under lease and
  Namespace lock. Release the slot only without a recorded UID; otherwise a
  gate update may be in flight. Retain known-UID slots until verified cleanup.
  A late UID or second crash cannot reclaim a freed slot. Never redispatch
  or release gates during recovery. Results expire at 15 minutes; cleanup does
  not. Two unsent CREATEs can block admission indefinitely. Advise private
  investigation without disclosing other requests or recommending expiry.
  Replay returns cleanup pending, interrupted after cleanup, or expiry.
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
- Reconcile by identity on success, failure, expiry or restart. Absence alone
  cannot prove non-creation.
  Retire cleanup and publish a terminal comparison or refusal only after
  confirmed non-creation or verified UID-based deletion and Pod removal. Never
  retry CREATE during cleanup. Use queue retry delays and fair claim order.
- Interrupt before send; separately delay CREATE beyond takeover. Exercise
  second-check progress, stale replay, the two-unsettled bound and a known UID
  with a gate update in flight. Crash again after late UID recording while
  another request holds the slot. Verify no slot reclamation or cleanup on
  changed placement. Before creating an Agent, exercise the shipping CLI with
  matching and older releases, both versions and remedy on mismatch, revoked
  grant, wrong actor, changed image, lost reply, expiry and interrupted cleanup.
  Check unchanged Agent and Source inventories. AC-2 still requires comparing
  the verified staged backup at preview.

### 2. Preview a backup without creating an Agent

- Add the proposed preview command in [occ](../../internal/occcli/cli.go) and
  stream the archive through [the Go client](../../internal/occclient/client.go).
  Require an explicit destination and consent. Never read live Gateway state.
- Register the [route](../../packages/contracts/src/api/routes.ts) and wire
  [Agent handlers](../../apps/controller/src/http/agents.ts) to OCC. Check
  Namespace grants before consuming the body. Apply upload limits even when
  the client omits the length. Audit refusal without recording the payload.
- Extend the [Compute contract](../../packages/contracts/src/drivers/compute/index.ts)
  for preview and initial state. Refuse unsupported Drivers, runtime images and
  placements before upload. Keep storage and helper execution inside
  [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts).
  Use an isolated Job without a service account token or network access.
- Before receiving data, require the [protected staging contract](../rfcs/20261227-gateway-import.md#protect-the-archive-and-every-temporary-copy).
  Give the Job a read-only root and a per-import encrypted volume. Resolve
  `os.tmpdir()`, the restore target, home and database scratch under that mount.
  Verify that extraction and conversion cannot fall back to node storage.
  Count the archive, expanded snapshots, journals and outputs together. Test
  quota exhaustion, cleanup after a killed Job and expired unclaimed previews.
  The worker must reconcile abandoned volumes and keys (AC-6).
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
  operator confirmation before enrolling a supported static key. Refuse unresolved
  bindings. Verify that the report and provisioning data contain no test key.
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
- Extend [provisioning admission](../../packages/occ/src/agent-provisioning-requests.ts)
  with a separate `gatewayImport` variant of [ProvisionAgentBody](../../packages/contracts/src/api/common.ts).
  Accept exactly the six [RFC fields](../rfcs/20261227-gateway-import.md#apis).
  Require a Boolean `development`, false unless explicitly selected. Store the
  complete body in the local receipt. Fingerprint its canonical JSON, including
  the discriminator and deployment choice, without resolving the preview.
  Under the Namespace lock in the [PostgreSQL transaction](../../packages/occ/src/state/postgres-provisioning.ts),
  call `findByRequest` before checking preview expiry. Reauthorize a saved record.
  Return its handle on an exact match or a conflict on changed input without
  touching staging. Otherwise lock the unused preview, recheck owner, grants,
  expiry and destination, and validate each choice against the displayed inventory.
  For new admission only, resolve the frozen inputs from protected staging, add the
  explicit development choice and repeat normal provisioning and binding checks.
  Refuse inline Configuration or authentication overrides. Reject stale, duplicate,
  unknown or missing decisions. Consume the preview
  and bind the selection before queuing in that transaction. Save only the
  protected reference and digests for file delivery. Transfer cleanup to the
  job with a fixed retention limit. Its expiry must stop restore and clean up,
  not extend the preview or permit a second admission.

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
- After both receipts, start the Gateway and wait for enrollment readiness.
  Supply fresh node setup to the reserved instance. Recheck instance, storage
  identity and completion marker before Harness activation. Keep user access
  closed until enrollment and activation succeed. If the reservation changes,
  stop the target and hold for recovery. Refuse incapable providers before upload.
  Test a first deployment with no existing node, restart between these phases,
  and replace the Sandbox before activation. Require no early start or replay.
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

Use a fresh [local k3d stack](../../docs/guides/deploy/local-kubernetes-development.md)
with `OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell occ dev up` and its private
PostgreSQL database. Check that the Installation advertises Dedicated native
OpenClaw and that the Sandbox provisions its Harness. A missing capability
blocks this scenario. Do not substitute Embedded or Codex.

Extend the [provisioning integration](../../tests/integration/kubernetes-compute-provisioning-api-case.ts)
for admission, ownership and recovery. Extend the Dedicated OpenClaw subtest in
[First Agent](../../tests/integration/local-first-agent-real.test.mjs) through
its [OpenShell k3d entry point](../../tests/integration/local-first-agent-openshell-k3d-real.test.mjs).
Reuse the native worker workspace reads, same-session turns and redeployment
checks. Keep the ordinary first-Agent case. A Codex turn cannot prove native
continuity. Separate archive and file checks from provider-dependent assertions.
Register new coverage in the owning CI suite. Run each new scenario against
the parent and changed commits. Record the expected failure and passing output,
not a compilation error or skipped case.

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
4. Record commands, redacted results, versions and unproven outcomes in each
   PR. Stop only the disposable stack using its recorded cleanup command.

## Delivery record

No runtime proof yet. With each implementation change, update the affected
[CLI](../../docs/reference/cli.md), [Compute](../../docs/reference/drivers/compute.md),
[provisioning flow](../../docs/flows/agent-provisioning.md), operator guide,
OpenAPI, cheat sheets and RFC status. Keep the decision status independent.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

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
