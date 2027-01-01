---
rfc: ../rfcs/20261227-gateway-import.md
---

# Implementation plan: Migrate a standalone Gateway

- **ID:** RFC-20261227-gateway-import
- **Delivery status:** Planned
- **Owner:** roboclaw-bot
- **Authority:** [Proposed Gateway import](../rfcs/20261227-gateway-import.md), [PR #9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Source baseline:** `07802cb5848936e59f9f8fae0d38c2a42daadbcc`

## Outcome and scope

Import one stopped standalone Gateway into a new Embedded OpenClaw Agent on disposable k3d. The pilot includes first start and a real reply in an imported session. Create a disposable Credential Source for this import. Require explicit operator consent that Embedded tools can read and copy the model credential. Revoke it at the provider after the pilot. Production, isolated execution and Attach are deferred.

## Implementation

### 1. Verify and provision

Land [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062) first. [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102) currently tests preview refusal and includes unmerged prerequisites. Consolidate the CLI, API, PostgreSQL, preview, Apply, admission and provisioning handoff there before it lands. One final PR adds the Kubernetes restore Job. No other draft must land.

The refusal test checks that a rejected preview sends no archive bytes. It does not prove successful Apply. Consolidation must include Configuration, Credential Source selection and destination binding. Use migrations 0166 for previews and 0167 for destination binding after main's 0165. Exclude the inspection migrations.

- [The CLI](../../internal/occcli/cli.go) verifies a private snapshot. Send headers only until [OCC](../../apps/controller/src/http/agents.ts) authorizes the Namespace and Compute attests the protected reservation. HTTP 100 or timeout is not permission to send the archive. Require HTTP 103 with exactly one `x-occ-import-ready: reserved`. Bound streamed bytes even without Content-Length.
- Follow the [RFC staging requirements](../rfcs/20261227-gateway-import.md#protect-the-archive-and-every-temporary-copy). Report source and destination versions. Reject newer archives; let OpenClaw migrate supported older stores. Evaluate settings without archived plugins, network or credentials. Review the omission report and exact file choices before Apply. Bind the static Source and explicitly select development mode. Do not read credentials from backup state.

**Minimum qualified Gateway image: none verified.** The [2026.12.14 source pin](../../deploy/runtime/openclaw-source.json) at `8ed97a8d` does not qualify. [Upstream client recovery](https://github.com/openclaw/openclaw/blob/da91befbafca754ae3db928c0cb8a1e090937652/src/infra/client-credential-migration.ts#L346-L396) still limits missing-store replacement to PostgreSQL. Record the first passing image version, immutable digest and binding proof in the writer PR. No version number alone qualifies.

- For a new [provisioning request](../../packages/occ/src/agent-provisioning-requests.ts), reauthorize the actor and lock the unexpired preview. Before consuming it or creating anything, require Compute to confirm the selected digest matches the preview and qualified image. Its OpenClaw version must be at least the archive version. It must support `backup restore`, `backup sqlite create`, `backup sqlite restore`, `database preflight`, `doctor` and fresh SQLite client binding. Refuse unknown or missing support. No inspection Job.
- Freeze target, Source, image, archive and choices. Reject drift. Atomically consume, bind the request fingerprint and enqueue. Keep the consumed preview’s nonsecret result keyed by Namespace, actor and request ID independently of the Agent and staging lifetime. Recover the same result after reply loss. Never extend an expired preview.
- The [worker](../../packages/occ/src/agent-provisioning-worker.ts) creates the Configuration and stopped Agent. Preserve Configuration write receipts. Clean only unchanged, unrecorded effects under a live claim. Do not delete a recorded Agent's Configuration or shared Source. Keep the first deployment exclusive until activation or explicit recovery.

### 2. Restore before the first start

One final PR owns the [bundled Kubernetes Driver](../../apps/controller/src/drivers/compute/kubernetes/index.ts) and its restore-specific integration coverage. No other PR changes that entry point.

**Pilot activation:** Use a destination image with a supported, proven [SQLite client binding](../rfcs/20261227-gateway-import.md#restore-state-before-first-start). The [current pin](../../deploy/runtime/openclaw-source.json) lacks that operation. Recheck the qualified digest at restore and stop on drift. Doctor alone cannot establish the binding.

- Reserve one non-restarting staging owner. Keep the archive and verifier scratch encrypted, quota-limited and off the host filesystem outside the protected allocation. Check the original owner and mounted backing through Apply. Only the authenticated transfer endpoint communicates with the recipient. Offline archive tools receive neither model credentials nor network access.
- Bind the restore Job to the destination Gateway image, writer Pod UID, fresh claim UID, work, digest and deadline. Mount separately keyed, encrypted per-Job storage at `/scratch`. Never extract the archive onto the claim. Do not deliver until the mount and quota match.

Use these commands in order. After extraction, resolve `state_asset` from the verified manifest below `/scratch/restored`. Use reviewed offline configuration mapping `main` to its extracted `agentDir`. The extraction root is not the state asset.

```sh
openclaw backup restore "$verified_archive" --target /scratch/restored
export OPENCLAW_STATE_DIR="$state_asset"
openclaw backup sqlite create --global --repository /scratch/snap --json
openclaw backup sqlite create --agent main --repository /scratch/snap --json
```

Use the returned `snapshotPath` values for `global_snapshot` and `agent_snapshot`. When versions differ, run `openclaw database preflight "$global_snapshot/database.sqlite" --json`. Stop and report incompatible or indeterminate results. Never publish either snapshot if it could carry excluded authority. Never copy raw databases.

```sh
export OPENCLAW_STATE_DIR=/home/node/.openclaw
openclaw backup sqlite restore "$global_snapshot" --target "$OPENCLAW_STATE_DIR/state/openclaw.sqlite"
openclaw backup sqlite restore "$agent_snapshot" --target "$OPENCLAW_STATE_DIR/agents/main/agent/openclaw-agent.sqlite"
```

- Bind the initially empty parents `/home/node/.openclaw/state` and `/home/node/.openclaw/agents/main/agent` to the work and claim. Before each attempt and after success, delete attempt-owned `.tmp-restore-*` and `.tmp-verify-*` directories, including `-wal` and `-shm` files. Verify absence. Never follow links or delete by prefix alone. Only approved immutable snapshot bytes may enter these directories.
- Copy only approved files to `/home/node/.openclaw/workspace`. Map `manifest.json` entries by `assets[].sourcePath` and `archivePath`. Never copy source credentials. Require upstream binding of a fresh `/home/node/.openclaw/client/credentials.sqlite` at the final paths. Run `openclaw doctor` with the final state root and reviewed Configuration before startup.
- After Doctor, check session IDs, branches, messages, timestamps, file digests, identity and target cleanup. Only then write and sync `/home/node/.openclaw/state/.import-complete.tmp`, rename it atomically to `/home/node/.openclaw/state/.import-complete` and sync its parent. Bind the marker to the work, Agent, revision, claim UID, volume, image, archive and manifest digests. Verify it against durable work before first start. A valid marker after reply loss permits reconciliation, never replay. A missing or conflicting marker on recorded completion blocks startup and reset.
- On any interruption or terminal failure, Compute fences and drains the writer. If a claim was allocated, check both parents before closing cleanup. Verify exclusive ownership of the original volume, claim UID and directories. Clean both parents of attempt-owned temporary copies and sidecars even without a retry. Verify absence independently of scratch disposal. Never touch replacements.
- Retry only never-started, uncommitted work with the original staging owner. Remove the partial marker, both database targets, their `-wal`, `-shm`, `-journal` and `.trajectories` companions and partial client and workspace output. Verify clean targets. Reauthorize a new Job and repeat extraction through Doctor.
- Expiry, abandonment, staging-owner loss or exhausted retries end an incomplete restore. Fence provisioning and record the failure against the import request outside the [Agent’s provisioning records](../../docs/flows/agent-provisioning.md#5-failures-preserve-useful-outputs), which deletion removes. Replays return that result, not new work.
- For terminal failure before completion, use [exact-Agent deletion](../../docs/reference/agents.md#deletion) only for the new stopped Agent. Reconcile uncertain completion first. Reauthorize the initiating actor for `delete` at dispatch and execution. Wait for teardown, including foreground deletion of the original claim by UID if allocated. Verify nonallocation if creation was interrupted. Confirm the Agent, claim and its dedicated backing are gone. A queued deletion is not completion. Preserve recorded Configuration and Credential Source. Report cleanup pending if authorization, ownership or disposal is uncertain. Block start and reuse until resolved.
- On success, failure or expiry verify scratch drain, key absence and destruction independently of the writer. Require matching completion and cleanup receipts before Gateway creation.
- Use the [chart worker role](../../deploy/helm/openclaw-enterprise/templates/rbac.yaml). Delete only the owning Job with a UID precondition and foreground propagation. Confirm its Pods are gone by owner UID. No direct Pod deletion or added worker grant. On redeploy verify the original claim, volume and receipt. Preserve replacements during cleanup.
- Start with no archived channel configuration, Secret or egress. A stalled import must not open a Slack socket. Normal deployment delivers the approved model Source only to the Gateway. Embedded execution has no worker pairing phase.

### Operator outcomes

1. **Admission refused:** No claim, work, Configuration or Agent. The preview remains unused. Show the incompatible version, missing capability or changed digest.
2. **Job interrupted, retryable:** The original claim remains. Clear partial output and temporary copies before retry. Show the stopped Agent and retry status.
3. **Terminal restore failure:** No partial claim or stopped Agent remains after verified teardown. Show cleanup pending until confirmed, then the failure reason and need for a fresh preview.
4. **Preflight refused:** A newer archive fails admission with both versions and no claim. If preflight detects incompatible schema after admission, tear down as above and report the incompatibility.
5. **Doctor fails:** No completion marker or first start. Clear partial files for a safe retry or delete the failed import on terminal refusal. Show the redacted Doctor error and disposition.
6. **First start fails:** Keep the completed claim and marker. Show deployment failure or unknown status. Reconcile before retrying startup, never restore again.
7. **Success:** The original claim retains verified state, workspace and marker, not temporary copies. Show the running Agent, old sessions, real reply and carry report.

## Verification

Before the final restore PR merges, install its candidate with the consolidated #9102 changes. Record the following end-to-end result on that PR. The integration fixture owns the disposable cluster and protected allocations. Use the [Kubernetes-only profile](../../internal/occdev/profile.go) on a fresh Crabbox lease with in-cluster PostgreSQL:

```sh
OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes OCC_DEVELOPMENT_CONTROL_PLANE=kubernetes OCC_DEVELOPMENT_SANDBOX_DRIVER=none occ dev up
occ dev check
```

Stock startup alone proves neither encryption nor exclusive storage. Use the [test CSI class](https://github.com/kubernetes-csi/csi-driver-host-path/blob/bfacf5a315e76cbfe428bb2f1a2be8f3c97095f9/examples/csi-storageclass.yaml) for the separate Gateway claim. Require a scheduler conflict for a second writer. The fixture must supply independently verified, bounded encrypted temporary storage. Verify the extraction mount and quota before delivery. After foreground Job deletion, prove its Pods, scratch backing and key are gone while the original Gateway claim, approved files and history remain readable. PVC deletion or unlinking alone is insufficient. No inspection Job or commissioning step is required.

1. Create ordinary Gateway sessions, a non-default setting and workspace files. Stop source writes. Run `openclaw backup create --verify`. Keep the source stopped through cutover.
2. Verify and apply through the CLI to a new Agent. Show the carry report: settings kept, overridden or omitted and why. Verify Source metadata, not values. Confirm no credentials in Configuration and no archived sign-ins or grants. Check restoration before the first Gateway start.
3. At first start prove a distinct destination client identity and matching receipt without exposing keys. Confirm it persists with the old sessions and workspace after Pod replacement. Continue an imported session. Record a real provider reply with an authorized disposable key. No reply means the proof is incomplete.
4. Show an unsupported image leaves the preview unused, with no queued work, Configuration or Agent. Change the image after admission and confirm restore stops.
5. Interrupt each SQLite copy and verification. For retry, inspect both clean parents and restart from extraction. For expiry and staging loss, prove terminal teardown without retry. Preserve replacements. Prove a missing or partial marker prevents startup and a completed import is never reset.
6. Exercise the [failure criteria](../rfcs/20261227-gateway-import.md#acceptance-criteria), including owner loss and cleanup with the actual worker permissions. Record commands, redacted results, commit and skipped work. Run `occ dev down` for that Installation and release its lease.

## Delivery record

[Earlier evidence](https://github.com/openclaw/openclaw-enterprise/pull/9062) covers backup creation and limited experiments only. The restore PR cannot merge without its installed result above. Repeat the proof on `main` after landing.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2027-01-01: Gate Apply on image qualification and trace seven outcomes including terminal teardown. Revises `4dd8056a083b`.

- 2027-01-01: Scope the disposable pilot and specify interrupted SQLite cleanup, retry and first-start markers. Revises `d56527e53508`.

- 2027-01-01: Specify scratch extraction and SQLite snapshot restore. Block activation pending supported client binding. Revises `b1aeb95a9c60`.

- 2027-01-01: Use upstream restore, consolidate implementation in #9102 and require installed proof before the writer merges. Revises `849160ed1d25`.

- 2026-12-31: Limit the first import to Embedded OpenClaw on disposable Kubernetes. Link #9102 and reserve one change for the bundled volume writer. Revises `dc414212d355`.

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
