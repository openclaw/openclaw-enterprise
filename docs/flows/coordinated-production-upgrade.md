---
created: 2026-09-23
updated: 2026-12-02
last_updated_session: authoring-run/57132bda-0968-4fb8-b0b5-33c1813ac2d8
---

# Production image upgrade flow

## Overview

Upgrades OpenClaw Control Plane (OCC) and Agent runtimes.
See [one-off channel transitions](channel-egress.md#0-install-or-upgrade-channel-routing).

## Entry Points

- `scripts/upgrade-production-images` takes reviewed inputs. `occ installation upgrade` takes a private operator profile.
- Stderr phases are advisory. `--verbose` shows native output.
- Require a healthy Helm release with chart-owned initializer, matching OCC/Kubernetes Installation IDs,
  and complete authorized inventory without nonterminal deployments.
- See `packages/occ/src/deployment-inventory.ts:readDeploymentInventory` and
  `packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`.

## Flow

```mermaid
graph TD
    OP["Private operator profile"] --> CLI["Installation upgrade CLI"]
    CLI -->|Plan| PL["Preview target and effects"]
    CLI -->|Status| ST["Compare local evidence scans"]
    CLI -->|Migration check| MC["Match deployed inputs and check history"]
    CLI -->|Preflight or apply| A
    A["Validate inputs and inventory"] --> RR{"Operation admitted?"}
    RR -->|No| X["Retain evidence"]
    RR -->|Yes| B["Check image compatibility<br/>and run rehearsal Jobs"]
    B --> V{"Startup/history/cleanup confirmed?"}
    V -->|No| X
    V -->|Yes| R{"Preflight only?"}
    R -->|Yes| S["Exit unprepared<br/>Status 1 if original worker required"]
    R -->|No| T["Save prepared recovery record"]
    T --> C["Read live Secret/Helm state"]
    C --> RC{"Recover interrupted candidate?"}
    RC -->|No| D{"Candidate deployed?"}
    RC -->|Yes| AR["Verify and recover candidate"]
    AR -->|Refused| X
    AR -->|Acknowledged| I
    D -->|No| RI{"Writers and required inventory valid?"}
    RI -->|No| X
    RI -->|Yes| CH{"One-off channel transition?"}
    CH -->|Yes| CP{"Writer previews passed?"}
    CP -->|No| X
    CP -->|Yes| AS["Stop Agents or verify recorded Stops"]
    AS --> WR{"Writer identities and receipt match?"}
    WR -->|No| X
    WR -->|Yes| E["Check Worker and stop writers"]
    CH -->|No| E
    E --> DBP{"Separate database deployment?"}
    DBP -->|Yes| PAUSE["Exit 3 with writers stopped"]
    PAUSE --> MA["Apply and verify SQL"]
    MA -->|Unresolved| X
    MA -->|Verified and cleaned| F["Resume with checked history"]
    PAUSE -->|Verified manual migration| F
    DBP -->|No| G
    F --> G
    G{"Helm completes?"}
    G -->|No| H["Inspect migration/release before retry"]
    H --> C
    G -->|Yes| I["Verify OCC rollout"]
    D -->|Yes| I
    I --> J{"Runtime release?"}
    J -->|No| AC{"Selected Agent still Ready?"}
    AC -->|"Yes or not selected"| K["Hand off application checks"]
    AC -->|No| X
    J -->|Yes| L["Reconcile journal and deploy Agents"]
    L --> M{"Deployment accepted?"}
    M -->|Unknown or refused| X
    M -->|Yes| O["Check revisions, Pods and Doctor"]
    O --> K
```

## Execution Trace

### 1. Prepare the candidate

`internal/occcli/installation_upgrade.go:installationUpgradeCommand` calls
`scripts/upgrade-production:main`. `report_status` compares local evidence.
Plan checks profile, images and HEAD. `profile_input` requires colocated profile and receipt.
`published_image_pair` checks GHCR packages, digests, source, tags and attempts.
Operators authenticate receipts. Resume and migration apply recover journaled
digests. Preview shows target and CA. Apply and resume recheck approval and inputs.

Both entrypoints refuse active kubectl preferences. Approved exec plugin environments
must already disable preferences. Private snapshots reject built-in `auth-provider`.
Profiled recovery rechecks target, CA and parameters under lock.

Before `scripts/upgrade-production-images:prepare_upgrade`, the helper refuses
other Helm stores, [endpoint and TLS overrides](../guides/deploy/production-upgrade.md),
[token and impersonation overrides](../guides/deploy/production-upgrade-command.md#run-the-image-upgrade),
source mismatch, chart edits or symlinks, and evidence or baseline aliases.
Preview rejects `preprovisionedNamespace` bindings. Preparation rechecks the baseline (`preprovisioned-namespace.err`).

`check_migration` matches rendered and deployed migrator inputs and checks the
revision around a read-only Job. Success requires recognized history and
UID-bound cleanup. Unknown creates retain evidence and lock.

`matches_yaml` compares candidate, [baseline](../guides/deploy/upgrade-baseline.md#record-the-release-and-its-configuration)
and live mappings. Invalid inputs or unwritable evidence yield `Cannot compare upgrade YAML`.
Projections allow Slack directory proxy, curated Codex PluginDriver selection
and one registration wrapper. Baseline excludes absent `agentNativeAdmin.sharedCookieDomain`. Immutable
switches require string keys.

Preparation rejects extra active Deployments or StatefulSets matching the drain selector.

Preparation checks retained revisions’ saved Harness settings and [restart assessment](../reference/repository-credentials/worker-replacement.md).
Runtime upgrades check draft images, sizes, baseline versions and Namespace
readiness. They skip stopped or deleting Agents and allow pending repository cleanup.

`deploymentInventorySnapshot` rejects missing or mismatched work within one State snapshot.
Credential withdrawal is separate. `findRevisionForBrowsing` reports unreadable snapshots as
`unknown` and propagates database and identity errors. `readDeploymentInventory` gives Compute
ten seconds outside State transactions, then rechecks fleet authorization and Driver selections.
Owner failures return `unknown`.

`scripts/upgrade-evidence.py:validate_compatibility` checks PostgreSQL receipt
file binding, data, IAM, cleanup and image digests. Hashes bind resume inputs.
See [qualification limits](../guides/deploy/production-upgrade.md#upgrade-the-control-plane).

`verify_agent_continuity` brackets runtime inspection with authorized Agent
reads and records the selected revision and Driver roles in `agent-continuity.json`.

Repository credentials require immutable images and common node architecture.
`scripts/upgrade-image-identity.py:read_platform` verifies OCI hashes (2 MiB per
blob, 32 MiB total). `scripts/upgrade-repository-image-probe.ts:main` probes
before preparation and resume. Its negative control requires an absent socket
and Docker-confirmed broker exit without OOM or daemon error.

For immutable switches, `prepare_upgrade` checks both Secret identities,
unrelated data and candidate YAML. `upgrade-evidence.py` binds snapshots.
Stage immutable successors with `--candidate-values`. Resume keeps the recorded
Secret. Denied mutable Secret update reviews block preparation. Inconclusive reviews warn.

`preflight_startup` dry-runs Certificate admission before Jobs (45 seconds,
including 30 for the webhook). Failure preserves diagnostics and blocks shutdown.

`scripts/upgrade-startup-preflight.ts` builds single-Pod Jobs with candidate
images, credentials, mounts, deadline and zero retries. UID changes, multiple
children or Job failure override Pod success.

`migrationMode` rejects invalid and new-install Jobs. `migrationJob` preserves
policy labels. Separate mode (`--require-current`) requires
`migration.checked-for-installation`. After cleanup, record rechecked migrator
and CA Secret identities.

`--check` and `--check-for-installation` call
`scripts/migration-history.mjs:migrateWithHistory`.
[0095/0097 preflight](production-startup.md) refuses cutover and OAuth blockers
before shutdown. Cleanup advice requires a failed Job whose sole migration event
confirms refusal. Apply rechecks.

Both application Jobs load settings offline and check token readability. The API checks themes.

`connectionPlan` keeps private OIDC CA mounts and database preload.
Read-only `OCC_DATABASE_URL` queries match Installation IDs
(5 seconds per statement or lock, 15 overall). Logs omit rows and connection errors.

Runtime preflight compares running Agents, revisions and Configuration generations.
Missing prerequisites, version 8 admissions or TokenService Harness drafts block
replacement. Older schemas skip comparison with a warning. Helm hooks never
repeat it. After separate migration, resume requires comparison before Helm intent.

`preflight_resume` rechecks history and writer identities until Helm completes.
Log reads verify Job/Pod identities and reject NUL.
`formatStartupConfigurationFailure` reports up to 32 field diagnostics.

Kubernetes Compute uses Pod service accounts and refuses single-cluster
[split-layout Gateway storage](../reference/drivers/kubernetes-compute.md#existing-split-layout-installations).
Supported images check Installation names and drafts. Preflight warns and defers
draft checks to deployment for older images or when the Installation and compressed
drafts together exceed the Secret’s 1 MiB limit.

Two-cluster Jobs check API Pod/proxy, optional log/Event, Worker Pod patch
and Job get/create/delete permissions. Missing grants require the
[execution chart upgrade](../testing/kubernetes.md#upgrade-the-execution-chart).
Verify default-deny and dependency egress.

`scripts/upgrade-preflight-state.py` records create intent and acknowledged UIDs.
[Cleanup](coordinated-production-upgrade/preflight-cleanup.md) deletes dependencies
only after confirming Job and child removal. Unknown consumers retain them.

After cleanup, recheck switch Secrets and record `startup-preflight-passed`.
Standalone preflight leaves writers serving without preparing deployment.
Unknown assessments block rehearsal. Original-worker requirements yield
`preflight-blocked-original-worker` (exit 1). Apply binds refreshed inventory,
candidates and target parameters. If interrupted, keep the lock and resources.
Under the [maintenance freeze](../guides/deploy/production-upgrade.md), confirm
termination and reconcile accepted operations before unlocking.

### 2. Reconcile a prior attempt

Resume locks evidence and dispatch journals, checks prepared identities and
inputs, and requalifies images and nodes. Values must match baseline, candidate
or recorded predecessor and revision. Verify both Secret UIDs and data before
finishing Installation writes. `new_attempt` synchronizes evidence before
publishing pointers. Failed identity or history checks keep writers stopped.
A verified candidate or recovery successor skips Helm submission.

Verify the submitted migration mode before retry or preflight.
At the original separate revision, check both handoff identities, ownership
labels, zero replicas, no deletion, Pod absence and the Worker receipt.
Recheck Helm status and terminal initializers before submission.

For [same-candidate recovery](../guides/deploy/production-helm-recovery.md),
`scripts/upgrade-helm-state.py:recover` checks Helm payload, ownership, completed
Job and Pod, and security contexts. `pod_matches` compares resource quantities.
Reads use manifest namespaces and release ownership. `check-recovery` checks the
original attempt before preflight and both application identities before rollback.
Repeat admission before exclusive intent and dispatch. Accepted or uncertain
recovery permits readback only.

`require_absent` rejects predecessor-only resources through rollback and resume.
`verify_workload_changes` checks retired entries and placements before rollback,
and changed selections afterward. These checks leave resources intact. Match
changed nonnative specs and recorded UIDs, allowing resource-version changes.
Require pre-upgrade hooks and successor acknowledgement. Operators attest
client shutdown, exclusive ownership, resource reconciliation and database
history.

### 3. Quiesce writers and run the candidate release

Stop other writers and autoscalers. Keep nodes reachable.
`observe_quiescence_writers` saves live Deployments separately from PATCH inputs.

At zero Worker replicas, resume requires private `worker-stop-confirmed.json`
matching attempt, UID and generation before Agent Stop. Preserve PATCH inputs.
Skip Worker PATCH and inventory.

For a [one-off channel transition](channel-egress.md#0-install-or-upgrade-channel-routing),
check running Worker patch access. Preview running writers' PATCHes before Agent Stop.
If both stopped, verify recorded Stops. Recheck Deployments and receipt. Block
UID, generation or replica changes.

Running Workers require named patch checks and refreshed inventory.
Denials block. Inconclusive reviews warn. Inventory changes require recorded channel Stops. Preview Worker shutdown before API shutdown. Require zero-replica previews.

PATCHes test UID, fresh resource version and replicas. Before Worker shutdown,
`observe_stopped_writer` confirms zero replicas on the original API Deployment.
Conflicts may leave the API stopped. Worker acknowledgment requires UID,
next generation and zero replicas. Recheck Deployments and receipt after drain.

Separate mode verifies Secrets, records writer UIDs and generations, then exits 3.
Match both generations before Helm. Keep writers stopped and Secrets unchanged.
Managed apply requires irreversible SQL approval. Recheck writers and Worker receipt before intent or submission.
[Pending apply](../guides/deploy/separate-database-upgrade.md) locks existing tables and rechecks
Installation ownership transactionally. Unknown effects retain lock and kubeconfig.
Clean up failed verification before retry. Resume requires verified completed history, confirmed Job
and Pod cleanup, and unchanged Secret identities.

Preserve evidence and [reconcile partial quiescence](../guides/deploy/production-upgrade-recovery.md#restore-incumbent-api-access-after-partial-quiescence).
Destructive recovery requires human risk review.

After quiescence, `verify_pair_nodes` rechecks nodes. Helm status must match
the reconciled state except live `.info.resources` on Helm v4. Drift blocks writes.

Replace settings atomically. Resource-version checks preserve unrelated Secret
data. Reference switches preserve both Secrets and select the successor and
checksum in both writer templates.

`upgrade-helm-state.py:new_attempt` renders and dry-runs immutable values.
Hooks and initializer Pods receive `installation.upgradeAttemptId`.
`record_submission` saves intent and predecessor before `helm-started`.
Matching interrupted staging can finish. Published intent survives retries.
`scripts/migration-history.mjs:migrateWithHistory` checks Installation identity
and recognized history under lock for separate Jobs. Verification and the
separate Helm hook require completed history. Hook mode applies pending SQL.

### 4. Verify control-plane recovery

`scripts/upgrade-helm-state.py:verify_installation_consumers`

Verify images, replicas and Installation checksums. For reference switches,
check both Secret identities and controller and initializer mounts. Require one
named container per component, broker-enabled workers for restartable init
containers, and the same Installation ID from OCC.

Worker preparation re-renders launch requirements and maintains repository sessions
every 30 seconds until their deadline. It re-prepares other unfinished deployments.
Kubernetes Compute rolls changed Pod templates even with unchanged runtime
images and gates chat on readiness.
OpenShell's `verifyExistingSandbox` requires exact existing Sandbox content.
Generated commands need a new Agent revision. See the
[upgrade guide](../guides/deploy/production-upgrade.md#prepare-the-release).
Pod and [diagnostic](agent-deployment-diagnostics.md) changes apply on preparation
or deployment.

Repository-enabled releases verify Ready API/worker Pods, ReplicaSets, node
architecture and runtime image IDs against the qualified pair. The Driver checks
broker admission without a session. Pod identities must remain stable through
admission, dispatch and completion.

### 5. Deploy and verify the recorded fleet

`scripts/upgrade-production-images:confirmed_deployment_status` and
`scripts/upgrade-dispatch-state.py:transition`

Flush intent before dispatch. Unresolved intents block sends. The journal retains
accepted revisions, definite refusals and superseded receipts. Resume may retry
refusals. Replacements must name the current failed revision. Unknown outcomes
or stale journals require
[recovery](../guides/deploy/production-upgrade-recovery.md).

Verify authorized deployment status, revisions and Pod readiness on the
candidate digest. [Storage migration and retries](../reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage)
gate runtime startup.

Replacement gateways run read-only `openclaw doctor --lint --json --severity-min error`
serially. `gateway_free_memory` requires one cgroup v2 reading above heap cap
plus 640 MiB or two above cap plus 256 MiB. After insufficient memory, Doctor requires fresh sufficient readings. A memory
timeout stops new checks. `revision_pod_change_since_ready` checks required Pods
even after Doctor failure. Missing, changed, restarting or unready Pods fail the upgrade.
See [Doctor recovery](../guides/deploy/production-upgrade-recovery.md#correct-a-doctor-failure).

### 6. Hand off application verification

Follow [release verification](../guides/deploy/production-upgrade.md#verify-the-release).
`verify_agent_continuity` precedes terminal controller and Helm checks. Require
one Running, Ready Pod per role. Replacement UIDs and completed init containers
qualify. Eight results leave uniqueness unknown. Preserve running provider
Harnesses. On failure, preserve observations and reconcile failed writes.
Resume skips successful Helm and refuses after `completed`. The
[served Console check](../release/container-promotion.md#verify-the-served-console)
accepts an image-bound digest.

### Read-only export after a split-layout refusal

[Split-layout export](../guides/deploy/split-layout-upgrade.md#export-and-re-create)
uses `scripts/split-layout-tenants.ts:createOccApi.expect` to reject malformed
responses. `importTenants` rejects shared destinations, preserves prior merges
and reserved IDs, and handles rename keys literally. Unsaved exact-name reuse
requires no Agents or Secrets.

## Debugging and Verification

- Inspect `helm-attempts/<UUID>/` renders and dry runs.
- Check `preflight-<api|worker|migration>.log`, `-logs.err` and `-status.json`
  under `upgrade-preflight-resume.*` on resume.
- See [upgrade recovery](../guides/deploy/production-upgrade-recovery.md) for
  `native-command-failures.tsv`, migration journals and dispatch results.
- For controller-only rollouts, compare `before-workloads.json` and
  `after-workloads.json`. Check broker-affected repository versions separately.
- Fixtures test control flow. End-to-end tests require credentialed production
  Kubernetes and distinct images.

## Related docs

- [Production upgrade guide](../guides/deploy/production-upgrade.md)
- [Production installation](../guides/deploy/production-installation.md)
- [Production Agent verification](../guides/deploy/production-agents.md)
- [Agent deployment reference](../reference/agents/deployment.md)
- [Production startup flow](production-startup.md)
- [Controller worker flow](controller-worker.md)
- [Authoritative platform design](../design.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-02 10:43: Distinguish hook migration from separate resume. (authoring-run/57132bda-0968-4fb8-b0b5-33c1813ac2d8 - 55ca034a81c5fc8ec452e0d5a1185c06589fe69d)

- 2026-12-02 10:15: Recheck all runtime replacements after migration. (authoring-run/656b85a1-93f9-4834-8158-138e57990122 - ce875e99c1b116e5257e224a57d7021172bcf911)

- 2026-12-02 00:25: Separate replacement and migration checks. (authoring-run/0af443b7-5809-4582-9716-8f3fe366b2a9 - 315f3598d9e576e17245a43cc34a121405ce9091)

- 2026-11-30 09:52: Reconcile preflight checks. (authoring-run/85a9bba3-2559-4955-8b34-a7065f3a77f4 - 700bdb7e2111fc142b089bbf99a6023991640498)

- 2026-11-30 09:00: Align OAuth refusals. (authoring-run/0e5daf41-ef87-473c-8d11-9eef3d472460 - 3f70e22c6895cab83c64ee5d3cb0e5f49bfb6e9d)

- 2026-11-30 08:55: Explain Client cleanup. (authoring-run/e74978fb-a7a8-468c-914e-a7faee96a76f - 5900d3f4b791d987cefecf649dfd26fb99aacfa6)

- 2026-11-30 06:43: Clarify image requirement. (authoring-run/90d06479-ea43-49a9-9fcf-0911ab433484 - c8e97b1409760db8c0ceb6c238c84ed19dc09981)

- 2026-11-30 05:28: Check confidential Clients. (authoring-run/8420c4ed-eed9-4d08-90fd-a02c3f3878f2 - 8a70daad6ba69c486993115183e57da48553a8fd)

- 2026-11-30 03:58: Confirm API shutdown. (authoring-run/162a1d71-293f-4beb-96b3-14cd628e128d - 139c81c2b30a4f5aa157afec986947cc7e58ec85)

- 2026-11-25 04:17: Refuse staged replacements. (authoring-run/a52b8fcb-6ec3-4ae1-b6f2-ea12cf9120ae - 105ffee9962176cf42fc7cfe013b8b94831435db)

- 2026-11-24 19:54: Clarify writer previews. (authoring-run/46f01900-6b22-479c-9e19-3ea5a6e7eaaa - 071f8b1ec12648ce2d755e86323cb958a3c005f5)

- 2026-11-24 11:03: Detect extra writers. (authoring-run/65f2170e-577d-4f04-84c2-0403229d45f7 - acd247bba5b03788840efc5f0d1dda7b7fe0c63d)

- 2026-11-24 03:54: Preserve writer stop evidence. (authoring-run/1c3ad59b-d58f-4d86-bdd9-767c3a9547d4 - 7f069277c2659c8f2fc5f46b702e6062a852c3b0)

- 2026-11-24 03:23: Guard separate apply. (authoring-run/12c5a182-c126-478a-a686-f210351f21be - 3ab8f42b0e1933c0d9510c3f2331d089d244ba1a)

- 2026-11-24 02:21: Recheck writer generations before Helm. (authoring-run/b49fd055-c8ec-4d10-8ba1-536c248c8f66 - 1b6b18670a33c9d51b4fc4cbc0a901a08782c963)
- 2026-11-23 04:18: Preview API. (authoring-run/80b539ac-f508-454c-a905-70939d30ec31 - b24f6ec158b861b13f2baff95bf661346de7f767)
- 2026-11-23 02:02: Preview earlier. (authoring-run/cdd15e8b-8040-4505-bb79-d9ccd1dc5682 - 96519cbee73d4ee54528626c0517ee7aaa6e1822)
- 2026-11-22 17:37: Preview Worker stop. (authoring-run/8a4cdeff-6237-46d6-ad85-7ea5bfa0c302 - 3eedffbaae63cdc1b006e51d49b88504462d2a5c)
- 2026-11-21 09:16: Trace rendered mode and retry. (authoring-run/06420637-f403-4d0d-a6b1-acf2f522dcb0 - f9fb2a1f6fed7afd4ba8e69737f611e55604f587)
- 2026-11-21 03:11: Reconcile publication selection with current upgrade admission and recovery. (authoring-run/5e8acf3b-45b0-4fbd-801d-493e4787e9dc - e67cd3cd0357e002ccc62f410454649ea4bfefd9)

- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
- 2026-11-20 16:29: Update source pointers for runtime observation and fleet inventory. (authoring-run/c41017eb-dc85-4c43-90e8-3040fbace6ac - c6acc7271f7753f74d3657251f23a036c08e671c)

- 2026-11-20 17:42: Refuse Helm credential overrides. (authoring-run/e16304ce-2b94-4022-a90d-9ab2e235d1d4 - aff441a5df9e3258752b034fb694e06333c0b231)

- 2026-11-20 11:52: Trace sibling receipt selection and credential rules. (authoring-run/50e3a914-60d2-4d1e-9fbd-8bb9fc214ad5 - d215c0d95c2336244519eca4968df04ec4376ae2)

- 2026-11-20 09:47: Trace immutable Installation refusals and the Certificate admission timeout. (authoring-run/d0f76046-8ddd-44e6-a67f-29c2288c9e33 - 9092839d0c3b9598e85300451f425ac6d3084fe5)

- 2026-11-20 03:27: Check writer identity across the one-off Agent Stop phase. (authoring-run/835f8811-dc27-47d1-b27d-5d20413085f7 - 0e158e5f10ed1e65be1f6d64ff0f62cffb6f3283)

- 2026-11-19 20:21: Require the worker stop receipt before migration and retry. (authoring-run/418defcd-00b7-4596-95cb-96610a0a2343 - 88f7c7a3b3f3430d89bcb82803c89c6dfbea2bbb)

- 2026-11-19 16:56: Distinguish fenced migration handoff from other recovery. (authoring-run/cf9ae9aa-8bb0-4bc8-af2c-326adebf9112 - abd7da2dbd99369b523fe93ec052842c77e9cd2d)
- 2026-11-19 15:27: Require an acknowledged worker stop before resume. (authoring-run/86724f58-75e9-4f02-a3a4-d285ef3a889b - 603a8d4ce1f3e47d9c8485d4dd0023c531bbd64b)

- 2026-11-19 19:15: Trace the stopped writers check before Helm retry. (authoring-run/aed0a2bc-9691-4859-8bd6-1e7b3549c9b4 - d976da889bdeca6e9208821a5b4ea79a49033b0f)

- 2026-11-19 17:18: Keep bootstrap handling in the chart. (authoring-run/803c9489-57ed-4e31-a5ea-568f16e22161 - d14128b4a0fc1f499b914107ec6ec14eccc39fdf)

- 2026-11-19 17:08: Trace migration Secret checks from preflight through resume. (authoring-run/d22a53f0-d60f-46c9-9977-2d54227dd193 - a4e6e5e73e7f6f8699dddd6c3244af6fd71c2336)

- 2026-11-19 10:54: Compose profile approval with separate database migration. (authoring-run/abedccc5-d961-4465-afd3-012cc1e5a5a5 - 6885839d6e3d8dd2f8293552d508ad4536cbf8a6)

- 2026-11-18 14:34: Retire bootstrap outputs safely (PST). (authoring-run/fcffdcd5-85ba-4fd1-ad35-bfbbcd6953b6 - ce0bd74dcbb7bdf2fd97a6d87e9ea0f88cf0199d)

- 2026-11-18 20:23: Apply and verify separate database Jobs. (authoring-run/859166ef-2ed3-42e1-b8fd-88441bb8746f - 084874338baf51ad05d0b1a2b438e8bcd0120c1b)

- 2026-11-19 17:03: Reconcile the upgrade trace and bind admission to the selected credential method. (authoring-run/1b66f15a-ca57-49d3-97bd-6ce1593f55a2 - c833b919f687c17dcb5b2e1e5037b55ed4321ac0)

- 2026-11-19 12:44: Compare status markers. (authoring-run/b54d6eb9-13cb-4072-96e2-2e285cde2402 - a02224a7e22516f958546a249ddcbfa9bfcd6012)
- 2026-11-19 12:31: Trace standalone preflight status. (authoring-run/95ab0282-a9eb-46db-9c6b-bd4cce4ee6ea - a02224a7e22516f958546a249ddcbfa9bfcd6012)
- 2026-11-19 11:30: Trace candidate rehearsal when retained Agents require the original worker. (authoring-run/099c1a03-0e25-4504-9cf7-2f62d1cfa035 - 6679017155741810c2ae1bcbacba05a3eb59f3ec)

- 2026-11-19 10:56: Refuse active kuberc. (authoring-run/9c893cda-96dc-4a06-9e08-ad2aeca46de7 - 5f425af517e8ee120c7721e7559a846ce70120e9)

- 2026-11-19 10:26: Trace kubeconfig decoding and snapshot authentication. (authoring-run/8620ea2f-2212-49a6-b45b-0c6b44bf7fa2 - b0171d98e4470aaad0ba5b7ddb4e16a27fb9de7a)

- 2026-11-19 09:57: Trace the Helm release store guard. (authoring-run/d4ce1b5c-3a22-44f3-b1ad-40e8a771c331 - 2455e61e32e8f97a6dfb505608a665e2eca59f20)

- 2026-11-19 09:47: Trace profile TLS checks. (authoring-run/2a1d437b-87cc-4839-a06a-12b3d255450f - 2455e61e32e8f97a6dfb505608a665e2eca59f20)

- 2026-11-19 05:13: Trace upgrade approval, trust, and evidence. (authoring-run/def34421-d123-4fd1-bde1-e8d966d6bcad - 8bc5fe2fc916765024493c981308179a04a0e716)

- 2026-11-18 19:45: Tighten the upgrade trace. (authoring-run/9b947cd8-0275-4e7f-ac7f-5dce4b0f8965 - aed2f7edd530ab336bbd6cb8c7389b24cb83e397)

- 2026-11-18 19:27: Trace migration-only compatibility checks through the Helm hook and Job journal. (authoring-run/7ae70bae-f8ac-425d-abbf-7039b71997b7 - 71334bb9b104662870798a29814e7171e8905baf)

[Production image upgrade flow documentation history](coordinated-production-upgrade/history.md) preserves the older dated entries.
