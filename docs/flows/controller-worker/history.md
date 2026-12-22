---
published: false
---

# Controller worker documentation history

This record preserves the dated changes to the controller worker flow. See the [parent flow](../controller-worker.md) for its context and overall sequence.

## Changelog

- 2026-12-14 13:23: Check current native Git authority. (authoring-run/ef12d718-a611-455f-ac60-a0b127205b17 - 16cde93432)

- 2026-12-11 16:51: Switch GitHub repository-assignment and installation-limit edit Namespace locks to `FOR NO KEY UPDATE`. (authoring-run/5574cbe8-2533-40f7-b8f0-495ee7eae134 - fd817ba36643cf0681ed52eebdfc9da5e6fcd3fa)
- 2026-12-11 23:18: Use `FOR NO KEY UPDATE` for lifecycle, queue, and database-function `occ.namespaces` locks (`FOR UPDATE` for GitHub assignment/limit edits, `FOR SHARE` for other GitHub review paths) and link the locking test. (authoring-run/b59c4237-a62f-46df-922d-c1829589c307 - 0f9247778934ae4d5c89829f56e837bd40580496)
- 2026-12-08 16:13: Classify cleanup metrics. (authoring-run/42c6dce0-4791-4dc4-8a73-e447d1e4e40c - 68f0a7c9894ed50cbd3931d362c4b3ac01f175a7)

- 2026-12-08 20:47: Fail a changed immutable revision snapshot at once. (authoring-run/266cd98a-9010-4bf2-b47d-e8471db03472 - 01cf4118cbabe03edf2aed3c19c16bfa93d4e3a2)

- 2026-12-03 07:40: Trace shutdown during claims. (authoring-run/a37ac6ed-f765-45ee-80b4-0312be939fff - c1b01649de7a52fa9aa0d9d04cb9d23fe2391d18)

- 2026-12-03 03:36: Trace worker startup to its TypeScript module. (authoring-run/b1f14829-4d55-41c6-9c26-addc3b0468ec - 7433bfdd5e50a406c9f3d61e24c78a1e28da6005)

- 2026-12-01 08:55: Record claim ordering for Namespace setup and deletion. (authoring-run/b537699b-7b53-4ee5-8730-d322298004fc - b883c37c810f3ba5451e937add04da7a6864d441)

- 2026-11-30 12:00: Skip participant cleanup for Namespaces whose participants never ran; bound delete-pass reasons. (fix-4929)

- 2026-11-22 23:55: Remove unrelated retry edge. (authoring-run/1addf51b-6904-4124-bfe7-9e103a974c29 - 003f7f0740756b4d685b5d737f6203a626dcd16a)

- 2026-11-22 10:47: Trace repository cleanup settlement and metrics. (authoring-run/18e09cc2-273a-4950-b512-3648f405ac27 - f31e3395fff2f025a36a31e8b7bcca31d5d45938)

- 2026-11-22 10:32: Trace revision finalization through the committed result. (authoring-run/07ab0ce1-dc1f-41fa-99cb-21af375ac8cb - ac82af3d6e61946fc2a6874eeb39363c9ba8c3f5)

- 2026-11-22 10:30: Trace shared Agent Stop and Delete settlement. (authoring-run/e04921d4-0e64-4748-963f-ea2bdbee1215 - ac82af3d6e61946fc2a6874eeb39363c9ba8c3f5)

- 2026-11-22 09:29: Trace Read Committed for scoped deployment. (authoring-run/a23751cb-afdb-4ffa-88ca-2294ad51d576 - db0227da135c6bf5e437038ec1fdbbfcc46ba548)

- 2026-11-21 10:28: Trace scoped dispatch admission and recovery in the accompanying change. (authoring-run/3f3abf26-0aec-43e5-aa36-3aa72b38cf4a - a450dc92242a9d2e9f87da7e4fe8f8ea9dcd5e30)

- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)

- 2026-11-19 14:03: Trace stopped revision cleanup in the accompanying change. (authoring-run/49c681f2-4814-4313-b061-284d2b23891c - 4bfefb4bf60b43dfb2e6fcc010be60270474e726)

- 2026-11-14 12:25: Document the TypeScript worker probe. (authoring-run/1be06605-515e-4261-8b21-d0d796809916 - f0bfd8b1834a7a07fc008fa822fed9035f12ffbe)

- 2026-11-14 10:00: Hint tenant access on delete. (fix-4929)

- 2026-11-12 14:03: Save development claim evidence. (authoring-run/b3f389f0-d5ed-434d-930a-11b1f97eef2d - 8658496ea654b960bebabca40d18c7d71994db50)

- 2026-11-11 01:50: Share the predecessor stop boundary. (authoring-run/01a17edc-73a7-74a3-86e5-aa8c53bfb1b9)

- 2026-11-10 16:32: Preserve safe partial Namespace teardown. (authoring-run/cc94d782-dafd-44ca-bc46-6d902f4ae4d1 - dde53dee8)

- 2026-11-09 05:35: Stop before claiming. (01a1becb-641e-7b63-9791-01de09b1cda6 - 3b898fdc4a27c5cfcc6cbeb7196d96b02368da8b)

- 2026-10-30 17:22: Shutdown stops the loop before readiness and parts close. (fix-2997)

- 2026-11-06 23:26: Trace Namespace hooks. (authoring-run/cc94d782-dafd-44ca-bc46-6d902f4ae4d1 - 91b1a51eb)

- 2026-11-03 21:08: Reject directory markers. (01a12074-7896-7f63-99fe-9f42e9041d02 - b627f0997c12d10aaa87f764eac1019c67199d2f)

- 2026-10-29 20:37: Document the tenant access log hint. (authoring-run/85796888-a7be-4de9-bdcb-ca8f7ef74264 - 03372ea89128)

- 2026-10-23 14:00: Unreadable rows end a refused-stop wait at the attempt limit. (fix-1801)

- 2026-10-11 11:30: Predecessor stops yield their Gateway drain. (fix-1090)

- 2026-10-11 10:30: Draining stops skip yielded stops. (fix-1093-1095)

- 2026-10-11 09:30: Yield an Agent stop's Gateway drain to due work. (fix-1088)

- 2026-10-10 16:40: Retry a stored refusal's stop first. (fix-1033-1034)

- 2026-10-10 15:30: Delete a refused Harness first; only failed stops back off. (fix-1025)

- 2026-10-10 14:10: Yield refused-candidate stops to due work; persist their backoff. (fix-1022-1019)

- 2026-10-10 13:15: Defer a refused-candidate stop that a shutdown interrupts. (fix-1021)

- 2026-10-10 13:00: Refund claims lost during a refused-candidate stop. (fix-1010)

- 2026-10-10 11:40: Stop a refused first deployment on any Compute. (fix-1016)

- 2026-10-10 06:40: Back off and report a failing refused-candidate stop. (fix-1002-1004)

- 2026-10-10 03:10: Stop an exclusive candidate the worker refuses before publishing its failure. (fix-990-991)

- 2026-10-05 10:51: Preserve shared tenant placement while incorporating main startup and runtime diagnostics. (01a0fe72-58b2-7cc3-b770-7310f5401deb - 71a1cedb)

- 2026-10-04 04:20: Abort Compute when the last confirmed claim lease runs out, even if a renewal never answers. (bughunt-10-claimloss)

- 2026-10-03 17:00: Finish published deployments after a last-attempt crash. (fix-recover-active-revision)

- 2026-10-03 16:02: Run configured development API and worker Compute preflight before admitting work. (01a0fe72-58b2-7cc3-b770-7310f5401deb - c04093189f2ba6240f8dc431847c2f487afd11de)

- 2026-10-03 16:00: Bound worker queries and restart a stuck run loop. (fix-worker-liveness)

- 2026-10-02 06:30: Name Compute's pending reason in deployment progress and slow rechecks for long-pending revisions. (fix-deploy-pending-reasons)

- 2026-10-01 17:20: Point Agent lifecycle admission at its HTTP owner; deployment audit keeps the admitted authorization. (authoring-run/bef09bf6-deaa-4189-9568-5f13beb451e7 - 7a6cc931d)

- 2026-10-01 16:37: Added bounded Compute preparation failure diagnostics without changing retry outcomes. (authoring-run/dda71266-f9f6-404c-aaba-b0c03f010ae2 - 987c8c2b4ace1e152262ef6920b6d0f9ff26a086)

- 2026-10-01 04:06: Document metrics client error ownership through release. (authoring-run/d0545dc8-f524-4ce5-a3ce-918838dddd92 - 97dfb6b9)

- 2026-09-29 18:40: Continue maintenance past expired exhausted claims.

- 2026-09-29 12:00: Continue maintenance after dependency exhaustion.

- 2026-09-28 22:10: Expose exact-work pending reconciliation results through deployment status and the Console. (01a0eb85-73a8-7572-92a9-a6a06fbdf0a5 - 0aedecfd)

- 2026-09-28 21:25: Apply the Driver interval to every incomplete repository cleanup pass. (authoring-run/b7089bf7-3566-4ce4-a761-d0e9fc197f6f - 8352c093)

- 2026-09-28 12:53: Document deployment audit attribution and its transaction boundary. (authoring-run/c43b309b-ac83-4ece-ba43-85dc673d5342 - da62a0368fa4f3ab0a2fa6cca40d9952bf93cdb2)

- 2026-09-27 22:05: Allow the initiating caller to requeue failed Agent teardown through repeated DELETE, retaining active claims and prior audit. (01a0cf72-6985-7712-ba92-d8cc32470f24 - ae31581574744bea2745066f189eea6e826fe823)

- 2026-09-24 11:28: Document exclusive dedicated preparation and durable RWO workspaces in the accompanying change. (01a0cf72-6985-7712-ba92-d8cc32470f24 - 14a4508baad876d3eea4e6fe6388f8d8a91559b7)

- 2026-09-21 07:24: Tighten the baseline execution trace while preserving lifecycle boundaries and historical notes. (authoring-run/7fb656ee-ae7a-45a8-a160-6d73bc5ae25b - d2b31887be1d114c9147e2ed6f07c1f38e765c6f)

- 2026-09-21 05:32: Reconcile accompanying platform credential documentation with current source history and native Git boundaries. (authoring-run/fba2d7fa-6603-465e-a7c8-df0375ad202d - a051a2406eec7cafde2e0dd5e2ec63dba6ce1581)

- 2026-09-21 00:56: Integrate Agent-deletion metrics. (01a0af6f-d097-7ef0-a2b7-c8ce31703bd9 - 1de0877d28f7c77e6ef4aab97531ad7d56b583d0)

- 2026-09-20 17:23: Document cached startup failure persistence. (codex/01a0bce5-9f29-7110-85fd-6b140674d362 - 1ff76eb2)

- 2026-09-20 10:50: Documented legacy terminal work outcome backfill during migration 0019, including unknown result data and fallback behavior. (authoring-run/a2f901df-d27a-4a05-9468-e1ee895ae89d - 08b1b8fe)

- 2026-09-18 17:17: Generalized terminal details to result_data for success warnings and failure metadata, retaining live-claim fencing and the deployment API projection. (codex/01a0b0fc-4a24-76c0-8fb7-f3a3a434d464 - 6a582ce9)

- 2026-09-17 21:20: Keep maintenance successor buckets monotonic when database and worker clocks differ. (codex/01a0b0fc-4a24-76c0-8fb7-f3a3a434d464 - 7f968f39)

- 2026-09-17 20:28: Replaced terminal plugin receipts with verified optional-plugin exclusion, current startup status, and successful deployment warnings; runtime verification in progress. (codex/01a0b0fc-4a24-76c0-8fb7-f3a3a434d464 - 7771526d)
- 2026-09-17 20:28: Removed the first-failure receipt and acknowledgment lifecycle under the approved best-effort plugin decision. (NOT_IN_SPEC)

- 2026-09-18 03:04: Link the accompanying repository-session preparation, maintenance and cleanup flow. (authoring-run/7e9ee7cd-e36a-4de7-8f67-29f3b03bd94d - 8500b2da103063b4503b62e5529f3910513e84a9)

- 2026-09-17 12:09: Separate health reporting from claim renewal, preserve lease-loss fencing, and restore admitted Agent bindings before stop effects. (01a03526-12b3-7f50-b599-e8414052909d - 683d0e253ad827af7c6098650097fa6a8ad61f57)

- 2026-09-17 07:34: Add lifecycle snapshots, oldest pending age, and post-commit operation timing alongside the accompanying implementation. (authoring-run/7f165131-ca19-465b-a7a6-7138c2065f72 - d4dc39fc8c7f86917387a738fc1d3892c98a46bd)

- 2026-09-17 01:22: Include failed candidates and interrupted retirement in exact Agent-stop cleanup, preserving later deployments and retained state. (01a0acbf-4d5a-7413-9411-dce911f3ad23 - 73c2ef49)

- 2026-09-08 07:53: Include optional development activation and retry in the post-commit handoff. (01a07d92-d866-7731-afe5-abab67d8966c - 4d83087229961f3665b923d2581c0b71b988cc9c)

- 2026-09-01 19:09: Preserve providerless API-key execution and document Provider metadata checks before workload effects. (01a05d97-f2b0-71d0-bfc3-01ee7d6d58f9 - b079c4b755ef336a9c65bb4eb737e3aedbfdaa7d) (01a05f95-dd80-7011-990f-d1c46b5bb3cc - aa366c49c44834d59f74994c5fd37fb8096f169f)
- 2026-08-28 17:56: Converted the worker overview into a source-ordered execution trace covering startup, admission, lease ownership, current authorization, Compute and Sandbox delegation, activation, and retry. (01a036f4-cf1d-7cc1-bbc1-000879038ac8 - 4270aa29b7015562049f46c6027962fd85b584a9)
