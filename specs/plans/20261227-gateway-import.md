---
rfc: ../rfcs/20261227-gateway-import.md
---

# Implementation plan: Migrate a standalone Gateway

- **ID:** RFC-20261227-gateway-import
- **Delivery status:** Planned
- **Owner:** roboclaw-bot
- **Authority:** [Proposed Gateway import](../rfcs/20261227-gateway-import.md), [PR #9062](https://github.com/openclaw/openclaw-enterprise/pull/9062)
- **Source baseline:** `07802cb5848936e59f9f8fae0d38c2a42daadbcc`

## Landing order

1. [#9062](https://github.com/openclaw/openclaw-enterprise/pull/9062): [pilot decisions](../rfcs/20261227-gateway-import.md#decisions).
2. [#9102](https://github.com/openclaw/openclaw-enterprise/pull/9102): deliver the Console import page and preview-bound Embedded handoff with the API, PostgreSQL, preview, Apply and admission changes. Revise #9102 to match the two-request Console upload and carry report in this RFC before marking it ready. The service-key CLI preview from #9099 is not part of this chain. #9102 supersedes #9063, #9064, #9065, #9085, #9087, #9096, #9098, #9099 and #9110 for this chain. No separate landings.
3. One bundled Kubernetes restore PR owns implementation details and installed proof. No image has qualified. Keep Apply disabled until the pinned image proves the [required capabilities](../rfcs/20261227-gateway-import.md#decisions).

## Pilot boundary

The administrator sets `gatewayImport.pilot: true` only at installation. The setting is fixed until the administrator deletes the disposable Installation and its k3d cluster.

Only the enabled pilot shows **Import Gateway**. Require Embedded consent and Namespace authority before upload. The same signed-in human requests a slot, uploads, previews and confirms Apply in one Console session. OCC verifies pilot eligibility and authority and reserves memory staging before returning a short-lived, single-use upload ID. The browser then sends the file in a second ordinary request with that ID, without `Expect` or HTTP 103. Only that Principal can replay the request. No service-key handoff. The page submits Embedded guided provisioning with the selected static Credential Source and a qualified image. OCC verifies the pilot is on and the named Console preview is unused, unexpired and owned by that human Principal, then atomically consumes it and queues provisioning with the verified import context that Kubernetes Compute requires on initial dispatch and retry. Embedded is not a general provisioning mode; ordinary **Create Agent** saves an Embedded draft without provisioning.

Preview reports saved credential stores as omitted. Before Apply require acknowledgement that unscanned, unchanged conversations and approved files may contain pasted secrets and expose them to the model provider.

Require native IAM (omit `drivers.iam.package`). Refuse preview and Apply with an installed IAM Driver. OCC lists all effective readers from native policy at confirmation: human Principals, Groups and their members, and ServicePrincipals with `agent:read`, `agent:interact` or `agent:administer` from the creator binding, Agent, Namespace or Installation bootstrap policy. Keep bootstrap policy unchanged. The human confirms each identity’s access to conversations and workspace files separately, including the Installation ServicePrincipal. OCC saves that confirmation with the import. An audience check refuses Apply only if OCC cannot compute the list. Immediately before first activation the worker recomputes access by identity and data class. Any new reader, expanded access for an existing reader or unknown result blocks startup and triggers terminal cleanup.

Before admission, delete the staged archive on refusal, preview expiry or abandonment. Apply transfers the archive to the admitted work in the same step that consumes the preview. The work deadline starts at admission and covers queue time and restore. Keep the archive through HTTP 202 and preview expiry. Delete it when the work activates the Agent, fails terminally or reaches its deadline.

The restore Job uses `backoffLimit: 0`. On success, failure, crash or deadline, OCE deletes the owned Job with foreground propagation and confirms its Pods are gone before declaring memory-backed `emptyDir` scratch disposed.

## Operator outcomes

1. **Refused:** Explain the reason. No provisioning work, Agent, Configuration or claim.
2. **Interrupted:** Show retry status. Only incomplete work with live staging can restart cleanly. Queue delay is not staging loss. Loss of the staging Pod and its archive is a terminal failure.
3. **Terminal failure:** Report `failed-cleaning` and release the worker for authorized deletion. Remain pending on denial or uncertainty. Report `failed-clean` only after verified per-import disposal and confirmed absence of the Agent and original PVC.
4. **Incompatible:** Reject newer archives before Apply. Report later schema refusal and clean incomplete state.
5. **Doctor failed:** No startup. Show retry or terminal cleanup.
6. **First start failed:** Retain verified state. Recover startup without restoring again.
7. **Success:** Show the running Agent, old sessions, approved files, real reply and carry report.

## Acceptance checks

The restore PR’s disposable k3d test supplies separate size-limited `emptyDir` volumes with `medium: Memory` for API staging and restore scratch. Verify mounts, limits, swap off, no disk fallback and per-import archive disposal while the API Pod remains live. Only approved output reaches stock `local-path` storage with Delete reclamation.

Verify the page is absent outside the pilot and ordinary creation is unchanged. Confirm no file is sent before reservation and no bytes are accepted for missing, expired, reused or wrong-Principal IDs. Prove that another Principal cannot use the preview or replay Apply. Confirm that the list includes the bootstrap ServicePrincipal, Group members and Namespace readers with only `agent:read`.

- **A.** Give another human only `agent:administer` across the Namespace. Verify that the confirmation page lists that human before Apply.
- **B.** After Agent creation but before first activation, grant `agent:administer` on that Agent to a new human. Verify that startup is blocked and terminal cleanup runs.
- **C.** Confirm a human with only Namespace-wide `agent:read` as a workspace reader without conversation access. After Agent creation but before first activation, grant that same human `agent:interact` on the Agent. Verify that the worker blocks startup and runs terminal cleanup even though the list of identities has not changed.

Guided provisioning must bind the configured Owner role to the confirming human and copy no source grants. With [browser chat](../../docs/reference/agent-native-admin.md#enable-during-creation) enabled under existing Installation policy, that same human opens a known restored session, verifies its prior messages and obtains a real reply in that session.

Before merge, run the [RFC checks](../rfcs/20261227-gateway-import.md#acceptance-criteria) and show all seven outcomes with one ordinary worker. Verify zero bytes accepted outside the pilot, no duplicate work after reply loss and no surviving restore Pods after a crash. Process exit alone is not disposal. Deny changed or unauthorized replay. The worker checks the PVC, not backing disposal. Only the fixture administrator verifies PV removal. Prove saved sign-ins are omitted, a harmless pasted marker survives unchanged, the warning requires confirmation and the fresh identity works with the new Source. Repeat on main.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2027-01-01: Confirm and recheck each reader’s access to conversations and workspace files separately. Revises `e1a3ae38d917`.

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
