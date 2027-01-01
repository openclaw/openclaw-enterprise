---
rfc: ../rfcs/20261227-gateway-import.md
---

# Implementation plan: Migrate a standalone Gateway

- **ID:** RFC-20261227-gateway-import
- **Delivery status:** Planned
- **Owner:** roboclaw-bot
- **Authority:** [Proposed Gateway import](../rfcs/20261227-gateway-import.md), [PR #9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Source baseline:** `07802cb5848936e59f9f8fae0d38c2a42daadbcc`

The RFC owns the design, the [restore rules](../rfcs/20261227-gateway-import.md#restore-stage), the [outcomes](../rfcs/20261227-gateway-import.md#outcomes) and the [Phase 2 question](../rfcs/20261227-gateway-import.md#unresolved-questions). This plan owns order, fixture and checks for Phase 1. Mechanism belongs to the restore PR.

## Landing order

1. [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062): RFC and plan. Documentation only.
2. One restore-proof PR: the k3d test, its worker entry and test-only restore and completion checks. It merges only with a passing run in its own proof.

Phase 1 ends there. Nothing else lands under it.

[#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102) holds the `occ` import command, the import API, PostgreSQL and admission. It is Phase 2 work. It stays a draft until a maintainer answers the Phase 2 question and this RFC is amended. #9063, #9064, #9065, #9085, #9087, #9096, #9098, #9099 and #9110 stay superseded by it.

## What the restore PR changes

The author checks this list against the diff before marking the PR ready.

- **Shipped Kubernetes Compute and ordinary Gateway startup.** No changes. Moving the restore or gate into shipped code requires a successful feasibility run and a supported caller agreed in the Phase 2 RFC amendment.
- **Tests.** In the `gateway-routing` lane, use the test worker entry and fixture wiring to restore after claim creation and check completion before workload creation. The worker’s check for enabled channels is defensive only. Kubernetes Compute refuses the deployment at admission. Add the AC-7 checks.
- **Documentation.** Describe the fixture and its completion gate in [Kubernetes tests](../../docs/testing/kubernetes.md).
- **Not changed.** The shipped Kubernetes Compute Driver, production entry points, `packages/occ`, `packages/contracts`, migrations, `deploy/helm`, the `occ` CLI, the Console, and the Driver configuration schema.

## Fixture

The restore case owns its fixture. It uses the suite's existing parts.

- **Cluster.** Disposable k3d with enforcing NetworkPolicies, as for the existing [real-runtime cases](../../docs/testing/kubernetes.md#kubernetes-model-turns-and-secrets). The lane installs no OCE Helm release.
- **Control plane.** The browser journey runs the API and the worker in the cluster from the controller image, with the production worker entry. The restore case replaces only the worker's entry with a test-owned file that the test mounts into the Pod, as the suite already delivers its probe file to the API Pod. The test entry builds the worker with the test-only restore source and completion gate. Neither is part of the controller image or production entry.
- **Source Gateway.** A throwaway standalone Gateway from the pinned Gateway image with SQLite state. The test adds synthetic sessions, two workspace files, an inert saved sign-in and a harmless marker string in one message. It stops the Gateway, runs `openclaw backup create --verify` and deletes the source Pod before the target starts. A second archive adds a stored execution approval. A third enables a plugin that is not bundled.
- **Target.** A Configuration with no channels and a stopped Embedded Agent with browser chat enabled. A static Credential Source holds the suite's model key.
- **Storage.** The Gateway claim uses the suite's StorageClass. Restore scratch is a size-limited `emptyDir` with `medium: Memory`. The test checks the mount and the limit.
- **Browser.** Chromium through the suite's existing [browser chat journey](../../docs/testing/native-agent-browser.md). The hosted job keeps its recording and screenshot of the real model exchange.

## Acceptance checks

Each check names its [RFC criterion](../rfcs/20261227-gateway-import.md#acceptance-criteria). All run before the restore PR merges.

- **AC-1.** Run `deploy-first` for the target. The deployment succeeds. The bootstrap human administrator opens a known restored session in browser chat, reads its old messages and gets a real reply in that session. Delete the Gateway Pod. In the new Pod the session and the reply are still there.
- **AC-2.** Record the OpenClaw version in the archive manifest and in the image. Compare the archive digest before and after the run.
- **AC-3.**
  - In scratch, the credential check reports the synthetic sign-in in the full extraction. The same check reports none in the restore set. Only then does the stage write the marker.
  - After start, upstream commands report no auth profiles, provider keys, channel tokens, OAuth sign-ins or secrets store entries in the shared or the Agent database.
  - Only the disposable source’s matching client directory accompanies the two secret-excluding Git restores. Verify the source Pod is gone before the target starts. The model reply in AC-1 used the new Credential Source.
  - The marker string survives unchanged in its message.
  - The restore Pod had no model credential, no ServiceAccount token and no allowed egress.
- **AC-5.** Select one of the two workspace files. Only that file is in the live workspace. Its digest matches.
- **AC-6.**
  - Use the approvals archive. The stage ends in scratch with the category. The claim has no marker and no OpenClaw state. No Gateway exists. Repeat with an archive whose configuration enables a plugin that is not bundled.
  - Kill the restore Pod after the marker. The deployment fails. The fixture’s completion gate refuses redeployment. Restart the worker and redeploy. It is still refused.
  - Make the first start fail after a complete restore. Redeploy the same Configuration. It starts with no second restore.
  - Redeploy with a Configuration that enables a channel. Kubernetes Compute refuses the redeploy at admission with HTTP 400. The revision list, active revision and running workload stay the same. The worker still checks for channels as a defensive measure.
  - After each final state the restore Pod is gone. Delete the Agent. Its claim is gone.
- **AC-7.**
  - Loading a Driver configuration that names a restore source fails schema validation.
  - Neither the production API nor the production worker loads the restore fixture or its completion gate.
  - The PR diff touches none of the paths listed under "Not changed".
  - An ordinary Embedded deployment with no restore source creates no restore Pod and no marker. Existing cases pass unchanged.

If a restore rule cannot be met with documented upstream commands at the pinned commit, stop. Record the failing rule and upstream command output locally. Report the gap upstream only after human approval. Do not merge.

Repeat the proof on main after the PR lands.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2027-01-01: Name Kubernetes Compute admission as the channel refusal boundary (review on #9114).

- 2027-01-01: Retain the matching test client only. The [offline probe](../rfcs/20261227-gateway-import.md#what-upstream-documents-today) separated that client from the saved sign-in. Fresh SQLite rebinding remains later work. Revises `43498b92393e`.

- 2027-01-01: Phase the work. Phase 1 proves the restore in the k3d suite with no import API, Helm value, upload or import record. Move the intake and #9102 to Phase 2. Revises `da89534e2aca`.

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
