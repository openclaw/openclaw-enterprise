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

Import one stopped standalone Gateway into a new Embedded OpenClaw Agent on disposable k3d. The pilot includes first start and a real reply in an imported session with channels disabled. Create a disposable Credential Source for this import. Require explicit operator consent that Embedded tools can read and copy the model credential. Revoke it at the provider after the pilot. Production, isolated execution and Attach are deferred.

## Implementation

### 1. Verify and provision

Land [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062) (RFC and plan), then [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102) (consolidated CLI, API, PostgreSQL, preview, Apply, admission and provisioning handoff), then one Kubernetes restore PR. No other draft must land.

For this chain, #9102 supersedes #9063, #9064, #9065, #9085, #9087, #9096, #9098, #9099 and #9110. Its current diff includes preview, Apply and admission code. Its refusal test proves zero bytes before reservation, not a successful restore. Finish consolidation there, including the Installation gate, Configuration, Credential Source selection and migrations 0166 (preview) and 0167 (destination binding). Exclude inspection migrations.

**Intake is off by default.** Only the cluster administrator sets the proposed Helm value `gatewayImport.pilot: true` when installing the verified disposable k3d pilot. The [controller](../../apps/controller/src/composition/installation-config.ts) uses its trusted Installation ID and policy, not caller input. Namespace users cannot enable intake. Both preview and Apply first enforce [pilot admission](../rfcs/20261227-gateway-import.md#installation-admission) and Embedded development mode. Explain refusal when disabled. Bind the preview to the pilot identity and policy. Recheck them at Apply and dispatch.

Before any archive bytes are accepted, [OCC](../../apps/controller/src/http/agents.ts) must verify the pilot, Namespace permissions and protected staging. [The CLI](../../internal/occcli/cli.go) sends zero bytes without explicit reservation. Only verified, credential-free inputs leave memory-backed upload staging. Never buffer or log the original archive at the proxy or API. Dispose of staging on preview expiry, refusal, abandonment or Apply completion, including failure. No inspection Job or commissioning.

Protected preview reports two classes, without values:

- **Not carried:** Provider auth profiles, channel tokens, device keys and other credentials. A saved model sign-in never blocks import by itself. Exclude credentials from files, settings and both SQLite stores. The new Credential Source alone supplies model access.
- **Blocking:** Execution approval rules, stored approvals, grants and other policy that authorizes actions. Refuse before Apply and name the categories. An incomplete inspection is not a pass. No operator override.

Inspect the archive and both snapshots against the [preview contract](../rfcs/20261227-gateway-import.md#migrate-preview-before-creating-an-agent). Never execute archived plugins or use source credentials. Structural verification alone does not establish eligibility.

**Minimum qualified Gateway image: none verified.** The [2026.12.14 source pin](../../deploy/runtime/openclaw-source.json) at `8ed97a8d` does not qualify. [Upstream client recovery](https://github.com/openclaw/openclaw/blob/da91befbafca754ae3db928c0cb8a1e090937652/src/infra/client-credential-migration.ts#L346-L396) still limits missing-store replacement to PostgreSQL. Record the first passing image version, immutable digest and binding proof in the writer PR. No version number alone qualifies.

Only a passing preview is eligible for [provisioning](../../packages/occ/src/agent-provisioning-requests.ts). Before preview consumption or any mutation, reauthorize the operator and check the bound archive, snapshots, inventory, choices, Source, destination and pinned image. Reject expired or changed inputs. A qualified image must be at least as new as the archive and prove full archive restore, SQLite snapshot creation and restore, database preflight, Doctor, fresh client binding and omission of stored credentials without losing history. Missing support leaves the preview unused. Apply stays disabled until these requirements pass.

One admitted request creates one unit of work. Replays return its authorized result, including after expiry or deletion, without restoring again. A changed request conflicts. The [worker](../../packages/occ/src/agent-provisioning-worker.ts) creates the Configuration and stopped Agent. Keep deployment exclusive until activation or recovery. Preserve recorded Configurations and Credential Sources. Use the [Configuration recovery contract](../rfcs/20261227-gateway-import.md#driver-contracts) for unrecorded writes.

### 2. Restore before the first start

One final PR owns the [bundled Kubernetes Driver](../../apps/controller/src/drivers/compute/kubernetes/index.ts), Job mechanics and installed tests. No other PR changes that entry point. The destination image must meet the [SQLite binding requirement](../rfcs/20261227-gateway-import.md#restore-state-before-first-start). Recheck qualification, snapshot identity, file choices, credential omission and absence of blocking authority before writing to the destination. Reject an image that cannot prove these properties. OCE never edits OpenClaw databases.

Require exclusive access to a fresh Agent claim on stock `local-path`. Keep the full extraction and unapproved data in upload staging. Deliver only verified credential-free inputs to the restore Job. OpenClaw restores verified global and Agent snapshots at their final paths. Only approved data may reach either SQLite target directory, including temporary copies. Preserve history and approved workspace digests. Use manifest ownership to select files, not to transfer access. Require a fresh destination client identity. Require Doctor success and matching durable and on-volume completion evidence before startup. Deliver the model credential only to the Gateway. Keep channels disabled.

Compute checks both SQLite target directories for temporary copies before restore, after success and after the interrupted writer drains, even without retry. Require evidence that no temporary copies survive. Independently verify [protected staging and scratch disposal](../rfcs/20261227-gateway-import.md#protect-the-archive-and-every-temporary-copy). Unknown completion, lost ownership or missing evidence blocks startup and reuse. Preserve replacement resources and completed imports.

### Operator outcomes

1. **Preview or admission refused:** No provisioning work, Configuration, Agent or Gateway claim. Report excluded authority, incompatible versions or the failed condition. No failed preview can be applied. A refused Apply consumes nothing.
2. **Job interrupted, retryable:** The stopped Agent and original claim remain. Show retry status. Only uncommitted work with live staging can retry from clean state. A lost staging Pod ends the attempt.
3. **Terminal restore failure:** Show the cause and `failed-cleaning` until the stopped Agent and its claim are gone. Then report `failed-clean` and require a fresh preview.
4. **Preflight refused:** A newer archive fails admission with both versions and no claim. A later incompatible schema ends the incomplete restore with terminal cleanup.
5. **Doctor fails:** No completion or startup. Show the redacted error and retry status or terminal cleanup. No partial state can serve.
6. **First start fails:** Preserve the completed claim. Report deployment failure or unknown status. Recover startup without replaying restore.
7. **Success:** Show the running Agent, restored history and files, real reply and carry report. Preserve approved state through Pod replacement.

### Cleanup ownership

Expiry, abandonment, loss of staging and exhausted retries are terminal for incomplete restores. The import outcome must outlive [provisioning records](../../docs/flows/agent-provisioning.md#5-failures-preserve-useful-outputs). Durably record `failed-cleaning` independently of the Agent. Request [exact-Agent deletion](../../docs/reference/agents.md#deletion) for the new stopped Agent if created. Never wait for that deletion while holding import work. Release the import claim so a single worker can process deletion. Reauthorize deletion at dispatch and execution. Denied or uncertain cleanup stays pending with a recovery reason. Replays never allocate another Agent.

A later pass confirms retirement of the original temporary Pods and absence or nonallocation of the original Agent and persistent volume claim (PVC) before reporting `failed-clean`. Preserve replacements. Lost replies or uncertain creation are not proof of absence. No queued request alone proves deletion. The [chart worker](../../deploy/helm/openclaw-enterprise/templates/rbac.yaml) needs no additional permissions. Use a pilot StorageClass with `reclaimPolicy: Delete`. The storage owner handles persistent volume (PV) and backing disposal. Worker status does not attest either.

## Verification

Before the final restore PR merges, install the composed candidate with in-cluster PostgreSQL on disposable k3d. Use the [Kubernetes-only profile](../../internal/occdev/profile.go) with one ordinary worker. Record the candidate SHA, qualified image digest, commands, redacted results and gaps on that PR. Release the cluster and lease after the run.

The restore PR’s own k3d integration test supplies two separate Kubernetes `emptyDir` volumes with `medium: Memory` and explicit `sizeLimit`: one for upload staging, one for restore scratch. The fixture verifies memory mounts, enforced limits, adequate Pod memory and disabled swap on the disposable host. Verify both the Installation gate and explicit development consent with the actual Helm installation. The worker needs no host access. Require zero archive bytes before staging is ready and no delivery to unverified scratch. Exhaustion must fail without disk fallback. [Stock local-path](../../internal/occdev/kubernetes.go) holds only the retained Gateway claim. Verify exclusive access and Delete reclamation separately. Encryption at rest is a production requirement, not a pilot prerequisite.

- With the pilot off, wrong Installation, missing consent, missing Namespace authority or unverified staging, show zero archive bytes accepted, including direct API requests. Disable it during upload and confirm intake stops. Disable it after preview and verify Apply refuses without consuming the preview or creating work. Verify cleanup still runs.
- Import a real `openclaw backup create --verify` archive with a saved model sign-in through the CLI. Show a new Agent, old sessions, approved files, non-default settings, omissions and the separate Credential Source. Verify first-start identity and one real model reply in an imported session. Check continuity after Pod replacement. Revoke the credential.
- Verify “not carried” and absence of the archived sign-in from restore scratch and the destination, including shared and Agent stores. Use only the new Source for the model turn. Separately refuse execution rules and grants before Apply. Prove direct Apply cannot bypass refusal. Exercise image refusal, version differences, lost replies and drift.
- Exercise all seven outcomes and [RFC acceptance criteria](../rfcs/20261227-gateway-import.md#acceptance-criteria) for Migrate. Show that a single worker completes queued deletion after interruption or restart. Denied deletion must remain `failed-cleaning` and show the required recovery. Verify the original result remains available after Agent deletion. Confirm no residual SQLite copies or unapproved files and no startup from incomplete state.
- At the end of each allocation’s use, including failure and expiry, the fixture verifies the original Pod and its memory mount are gone. Check that exhaustion never spills to disk. On success the retained claim must remain readable. A container restart alone does not pass.
- With cluster-admin access **only in the disposable test fixture**, verify the StorageClass, identify the original PV by its binding to the PVC UID, and prove that PV disappears after deletion. Fail qualification if it persists. Do not give the worker this access or treat PVC removal as storage proof.

## Delivery record

[Earlier evidence](https://github.com/openclaw/openclaw-enterprise/pull/9062) covers backup creation and limited experiments only. The restore PR cannot merge without its installed result above. Repeat the proof on `main` after landing.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2027-01-01: Bind intake to the disposable Installation before upload and align consolidation with #9102. Revises `b35c25f98eac`.

- 2027-01-01: Distinguish omitted credentials from blocking grants and specify the pilot’s memory-backed fixture. Revises `259c9617a7a8`.

- 2027-01-01: Require preview eligibility, nonblocking terminal cleanup and separate storage proof. Leave Job mechanics to the writer PR. Revises `bf2ed38e489e`.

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
