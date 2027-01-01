---
rfc: ../rfcs/20261227-gateway-import.md
---

# Implementation plan: Migrate a standalone Gateway

- **ID:** RFC-20261227-gateway-import
- **Delivery status:** Planned
- **Owner:** roboclaw-bot
- **Authority:** [Proposed Gateway import](../rfcs/20261227-gateway-import.md), [PR #9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Source baseline:** `07802cb5848936e59f9f8fae0d38c2a42daadbcc`

The RFC owns the design, the [outcomes](../rfcs/20261227-gateway-import.md#outcomes) and the [synthetic pilot scope and later question](../rfcs/20261227-gateway-import.md#unresolved-questions). This plan owns order, fixture and checks. Mechanism belongs to the two code PRs.

## Landing order

1. [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062): RFC and plan. Documentation only.
2. [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102): the `occ` import command, the import API, PostgreSQL and admission. Revise it as listed below before marking it ready. For this chain it supersedes #9063, #9064, #9065, #9085, #9087, #9096, #9098, #9099 and #9110. No separate landings.
3. One Kubernetes restore PR: the Compute capability, the restore step and the installed proof. No image has qualified. Kubernetes Compute declares import support only after the pinned image passes the [restore requirements](../rfcs/20261227-gateway-import.md#restore). Until then every import is refused before upload.

## Changes #9102 needs

The author checks this list against the #9102 diff before marking it ready.

- Attach the import to an existing stopped Embedded Agent and to `deploy-first`. Remove the guided provisioning handoff. Guided provisioning and the Console stay as on main.
- Record the pilot value and `gatewayImport.pilotArchiveDigests` once at first bootstrap. Upgrades cannot change either. The chart fixes one API replica and size-limited memory staging for the pilot. Installation instructions must tell production operators never to set the value. Before reading the body, check the bootstrap record, the running API profile, native IAM, Installation `administer`, the Agent's state, the Compute capability, declared size and membership of the declared digest in the install-time list. Reject mismatched staged bytes.
- Return the report, the Readers and Content notices and the review digest. After review, accept the operator’s subset of eligible file paths (default none). Bind the Configuration ID and generation into the import record and each review digest alongside the report and exact selection by path and file digest. Invalidate the old digest. Bind the import ID and latest digest into the `deploy-first` receipt.
- Retain both values in `gateway_import` after archive deletion. The recovery GET repeats them as `importId` and `reviewDigest` alongside the original inputs. Require current Installation `administer` in addition to the existing recovery permissions.
- Before any restore effect, including recovered dispatch, recheck the admitting actor’s Installation `administer` and exact Agent `deploy`. On denial, fail the import with the reason and leave the Agent stopped. Cleanup remains available without those grants.
- Under the `deploy-first` admission lock, match `expectedConfigurationId` and `expectedGeneration` against the reviewed pair. Refuse any enabled destination channel. Normal configuration may add channels after first activation.
- Permit one active import per Agent. After pre-admission refusal, expiry or staging loss and cleanup, allow a fresh import on the same stopped draft. Never replace an admitted import.
- Give each import one deadline. Delete the staged archive at every final state.
- Refuse any deployment of an Agent whose admitted import has no matching completion evidence.
- Drop work that this design does not need: a Console page, audience checks, automatic Agent deletion and retry states.

## Fixture

The restore PR's disposable k3d test owns the fixture.

- Before installation, the cluster administrator generates the synthetic archives below and lists their digests in `gatewayImport.pilotArchiveDigests`. Install with `gatewayImport.pilot: true`, native IAM, in-cluster PostgreSQL, browser chat enabled, one API replica and one ordinary worker.
- API staging and restore scratch are separate size-limited `emptyDir` volumes with `medium: Memory`. Verify mounts, limits, swap off and no disk fallback.
- The Gateway claim uses stock `local-path` storage with Delete reclamation.
- A dedicated static Credential Source holds a real model key. Revoke the key at the provider after the run.
- Use only synthetic archives, never a person’s Gateway. Run a real `openclaw backup create --verify` on a stopped, disposable standalone SQLite test Gateway with a test sign-in, synthetic sessions, two eligible test files and a harmless pasted marker in one message. A second archive holds a stored execution approval. A third is newer than the image.

## Acceptance checks

Each check names its [RFC criterion](../rfcs/20261227-gateway-import.md#acceptance-criteria). All run before the restore PR merges, with a qualified image.

- **AC-1.** Import the source archive. The bootstrap human administrator opens a known restored session in browser chat, reads its old messages and gets a real reply in that session. Replace the Gateway Pod. The session and the reply are still there.
- **AC-2.** The report shows the archive and image versions. The older archive either starts after startup maintenance or fails with a named reason. The newer archive is refused at review. The source archive digest is the same before and after.
- **AC-3.**
  - With the pilot value off at bootstrap, with an upgrade attempting to enable it, with the pilot flag on but the running API outside the required profile, with a caller that lacks Installation `administer`, and with a Dedicated or already deployed Agent, OCC accepts zero body bytes.
  - OCC reads zero body bytes for a missing or unlisted digest. Declaring a listed digest for different bytes fails after upload.
  - Before completion evidence, use a documented upstream command to verify the claim, including shared and Agent SQLite databases, holds no auth profiles, provider keys, channel tokens, OAuth sign-ins, device keys or secrets store. Any saved credential fails restore and keeps the Agent stopped. Without upstream support for omission and verification alongside preserved history and fresh client binding, Compute declares no import support. The pasted marker survives unchanged. The Gateway's fresh identity works with the new Source.
  - The approvals archive is refused at review and its staged copy is deleted. Verify a replacement succeeds on the same stopped draft after cleanup. Repeat for pre-admission expiry and lost staging. Reject replacement after admission.
  - Switch the draft to a different Configuration at the same generation. Refuse admission with the original review. Separately refuse a destination with an enabled channel even when the archive has none.
  - `deploy-first` without the review digest, or with a wrong one, is refused. Another caller cannot read or admit the import.
  - Drop the `deploy-first` reply. After archive deletion, recover the same receipt with the import ID and review digest. A mismatch or loss of Installation `administer` prevents recovery. There is one revision and one restore.
  - Revoke Installation `administer` while keeping Agent `deploy` before worker dispatch. Repeat for recovered dispatch. Verify no restore, a stopped Agent, the recorded denial and successful cleanup.
  - No archived channel sends traffic.
- **AC-5.** Start with neither of two eligible files selected. Approve one by path. Verify `deploy-first` refuses the superseded digest. With the new digest only the approved file appears in the live workspace and matches its file digest.
- **AC-6.** Show every outcome row:
  - Kill the restore Pod mid-restore. The import fails, the Agent cannot be deployed, and the restore Pod and the staged archive are gone.
  - Restart the API Pod before admission, then after admission and before restore. Both report lost staging.
  - Stop the worker until the deadline passes. The import fails with the deadline reason.
  - Make the first start fail after a complete restore. Redeploy succeeds without a second restore.
  - Delete a failed Agent. Its claim is gone. The fixture administrator, not the worker, verifies that the volume is gone.
- **Unchanged behavior.** Ordinary **Create Agent** and guided provisioning behave as on main.

Repeat the proof on main after the chain lands.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2027-01-01: Step back to one coherent design. Attach the import to the guarded first deployment of an existing Embedded Agent. Replace audience enforcement with disclosure, automatic teardown with Agent deletion, and the Console page with the `occ` path. Revises `e1a3ae38d917`.

- 2027-01-01: Confirm the native audience without narrowing bootstrap access. Transfer the archive to admitted work and check grants at the applicable lifecycle stage. Revises `0e1a03183823`.

- 2027-01-01: Restrict the pilot to native IAM and include browser administrators and bootstrap grants. Revises `f3e3eb0afcda`.

- 2027-01-01: Include workspace readers in the import audience. Revises `b144345812fc`.

- 2027-01-01: Separate upload authorization from file transfer and clarify the limits of credential omission. Revises `8de6788c0466`.

- 2027-01-01: Bind Embedded provisioning to the verified pilot preview and assign the handoff to #9102. Revises `73fc4165605b`.

- 2027-01-01: Specify Console-only pilot import and confirm the destination audience. Revises `427a9ec8c403`.

- 2027-01-01: Require human confirmation of Apply and preserve Installation access policy. Revises `4ca6d5a92e57`.

- 2027-01-01: Preserve creator ownership and verify browser continuation in a restored session. Revises `2b18621ff99b`.

- 2027-01-01: Limit initial history access to the importer. Revises `1eb15fdec175`.

- 2027-01-01: Fix pilot scope at installation and verify restore Pod removal. Supersedes the live policy proposal in `43d8dba26340`.

- 2027-01-01: Name the pilot ConfigMap and policy cutoff. Revises `9ca0f1808928`.

- 2027-01-01: Assign live activation checks and per-import disposal. Revises `7c3c61069799`.

- 2027-01-01: Clarify idle rollout and authorized replay. Revises `4713dd0709d6`.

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
