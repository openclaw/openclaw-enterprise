---
created: 2026-09-23
updated: "2026-12-28"
last_updated_session: authoring-run/d97281d6-ba7b-44b2-89a1-af38d2bea838
---

# Production image upgrade flow

## Overview

Upgrades OpenClaw Control Plane (OCC) and Agent runtimes.
See [channel transitions](channel-egress.md#0-install-or-upgrade-channel-routing) and [Gateway conversion](../guides/deploy/gateway-routing-upgrade.md).

## Entry Points

- Use `scripts/upgrade-production-images` with reviewed inputs or `occ installation upgrade` with a private profile.
- Stderr phases are advisory. `--verbose` shows native output.
- Require a healthy Helm release, chart-owned initializer, matching OCC/Kubernetes Installation
  IDs and complete authorized inventory without active deployments.
- Source: `scripts/upgrade-production-images`,
  `packages/occ/src/deployment-inventory.ts:readDeploymentInventory`,
  and `packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`.

## Flow

```mermaid
graph TD
    OP["Operator profile"] --> CLI["Installation upgrade"]
    CLI -->|Plan| PL["Preview target and effects"]
    CLI -->|Status| ST["Compare evidence"]
    CLI -->|Migration check| MC["Check inputs and history"]
    CLI -->|Preflight or apply| A
    A["Validate inputs/inventory"] --> RR{"Operation admitted?"}
    RR -->|No| X["Retain evidence"]
    RR -->|Yes| B["Check images<br/>Run rehearsal Jobs"]
    B --> V{"Startup, history, chat migration<br/>and cleanup passed?"}
    V -->|No| X
    V -->|Yes| R{"Preflight only?"}
    R -->|Yes| S["Exit unprepared<br/>1 for original-worker requirement"]
    R -->|No| T["Record preparation"]
    T --> C["Inspect Secret/Helm"]
    CLI -->|Resume| C
    C --> RC{"Recover interrupted candidate?"}
    RC -->|No| D{"Candidate deployed?"}
    RC -->|Yes| AR["Verify and recover"]
    AR -->|Refused| X
    AR -->|Acknowledged| I
    D -->|No| RI{"Secret/writer checks passed?"}
    RI -->|No| X
    RI -->|Yes| CH{"One-off channel transition?"}
    CH -->|Yes| CP{"Writer previews passed?"}
    CP -->|No| X
    CP -->|Yes| AS["Stop Agents or verify Stops"]
    AS --> WR{"Writer identities/receipt match?"}
    WR -->|No| X
    WR -->|Yes| E["Check Worker/inventory<br/>Stop writers"]
    CH -->|No| E
    E --> DBP{"Separate migration pending?"}
    DBP -->|Yes| PAUSE["Exit 3<br/>Writers stopped"]
    PAUSE --> MA["Apply and verify SQL"]
    MA -->|Unresolved| X
    MA -->|Verified and cleaned| F["Resume with checked history"]
    PAUSE -->|Verified manual migration| F
    DBP -->|No| G
    F --> C
    G{"Helm completes?"}
    G -->|No| H["Inspect migration/release"]
    H --> C
    G --->|Yes| I["Verify OCC rollout"]
    D -->|Yes| I
    I --> J{"Runtime release?"}
    J -->|No| AC{"Selected Agent still Ready?"}
    AC -->|"Yes or not selected"| K
    AC -->|No| X
    J -->|Yes| L["Reconcile journal<br/>Deploy Agents"]
    L --> M{"Deployment accepted?"}
    M -->|Unknown or refused| X
    M -->|Yes| O["Check revisions, Pods and Doctor"]
    O --> K
    K{"Helm and writers verified?"} -->|No| X
    K -->|Yes| DONE["Record completion"]
```

## Execution Trace

### 1. Prepare the candidate

`internal/occcli/installation_upgrade.go:installationUpgradeCommand` calls
`scripts/upgrade-production:main`. After scanning local markers twice, `report_status`
compares `os.fstat(fd)` with `path.lstat()`. Plan checks HEAD, colocated profile/receipt
(`profile_input`) and GHCR packages, digests, source, tags and attempts (`published_image_pair`).
Operators authenticate receipts. Resume and migration apply recover journaled
digests. Preview shows target/CA. Apply and resume recheck approval.

Disable kubectl preferences, including for exec plugins. Private snapshots reject
`auth-provider`. Profiled recovery rechecks target, CA and parameters under lock.

Guards before `scripts/upgrade-production-images:prepare_upgrade` reject
other Helm stores, [endpoint and TLS overrides](../guides/deploy/production-upgrade.md),
[token and impersonation overrides](../guides/deploy/production-upgrade-command.md#run-the-image-upgrade),
source mismatch, chart edits or symlinks, and evidence or baseline aliases.
Preview rejects `preprovisionedNamespace` bindings. Preparation rechecks the baseline (`preprovisioned-namespace.err`).

`check_migration` requires matching deployed/rendered inputs, stable revision across
the read-only Job, recognized history and UID-bound cleanup. Uncertain creation retains evidence and lock.

`matches_yaml` compares candidate, [baseline](../guides/deploy/upgrade-baseline.md#record-the-release-and-its-configuration)
and live mappings with Bash `nocasematch` disabled for case-sensitive comparisons
and cache keys. [Check Bash before resume](../guides/deploy/production-upgrade-recovery.md#resume-an-unfinished-prepared-upgrade).
Invalid inputs or evidence yield `Cannot compare upgrade YAML`.
`validate_candidate_inputs` rejects `slackProxy` and `api.channelDirectoryProxyUrl`
before plan, apply or preflight. A changed controller reference also blocks
`stockLauncher.agentGrants` in either Strands Box Installation.
`scripts/upgrade-gateway-routing.py:validated_baseline` checks routing
equivalence on copies, preserving originals for recovery.
An `openai-curated` registration requires a `hosted` candidate. Other exceptions
cover registration wrapping, [added cluster exclusions](../guides/deploy/one-off-upgrades.md#openshell-cluster-exclusions)
and retired `agentNativeAdmin.sharedCookieDomain`.
Immutable switches require string keys.

Fresh runtime upgrades must preserve separate stock Strands Box images.
`check_stock_box_images` guards direct callers before evidence allocation and
again on the baseline matched to the live Secret. This guard excludes
controller-only upgrades and prepared recovery. Preparation rejects extra
active Deployments or StatefulSets matching the drain selector.

`read_restart_inventory` rejects incomplete inventory and pending deployments.
Retained running Agents need readable Harness settings and an accepted
[restart assessment](../reference/repository-credentials/worker-replacement.md).
Unknown assessments block rehearsal. Before switching controller digests,
check each selected revision’s `sandboxDriverId`, including during Stop and deletion.
Older Harness descriptors suffice for retirement. The enabled channel migration
handles selected revisions separately.

Failed activation can leave managed Box material. When controller digests change,
the Worker Job checks managed admissions alongside Installation identity,
including on resume. Selection, deletion, pending Stop or no successful latest
Stop after admission blocks the switch. Verify removal separately. Superseded
Stops can report success.

Runtime upgrades record replacements and check draft images, sizes, baseline versions and Namespace readiness, excluding stopped/deleting Agents and allowing pending repository cleanup.

`deploymentInventorySnapshot` refuses missing/mismatched work in one snapshot.
PostgreSQL skips settled revision reconciliations.
`findRevisionForBrowsing` reports unreadable snapshots as unknown and propagates
database/identity errors. `readDeploymentInventory` gives Compute 10s outside
transactions before rechecking fleet authorization and Driver selections; owner
failures return unknown.

Before [Agent chat migration](../guides/deploy/one-off-upgrades.md#agent-chat-permissions), qualify readers and finish any channel transition.
`scripts/upgrade-evidence.py:agent_chat_policy` permits one IAM change. Append `agent:interact`
once to every Role that grants `agent:operate`. For pending migration `0163`,
`check_agent_chat_cutover` requires conversion of affected Roles and
`--controller-compatibility-results` even without configured Roles.
`validate_compatibility` checks [PostgreSQL results](../guides/deploy/production-upgrade.md#upgrade-the-control-plane)
against both controller digests. Preview and preflight warn unless only `current`
appears. `unsupported` takes precedence. Qualify recovery separately.
Resume verifies hashes. After SQL completes, retry the conversion only with the original
`agent-interact-cutover` evidence and `--migration-history-checked` after history verification.

Authorized reads bracket runtime inspection. `verify_agent_continuity` records
revision and Driver roles in `agent-continuity.json`.

Repository credentials require immutable images and common node architecture.
`scripts/upgrade-image-identity.py:read_platform` verifies OCI hashes (2 MiB per
blob, 32 MiB total). `scripts/upgrade-repository-image-probe.ts:main` probes
before preparation and resume. Its negative control needs an absent socket
and Docker-confirmed broker exit without OOM or daemon error.

Immutable Secret changes need a staged successor via `--candidate-values`.
`prepare_upgrade` checks both identities, unrelated data and candidate YAML;
`upgrade-evidence.py` binds snapshots, and prepared attempts keep their recorded Secret.

`preflight_startup` runs `scripts/upgrade-helm-state.py:check_oidc` across candidate,
installed manifest and captured API Deployment. Changed or uncertain single-provider
`$` literals [block startup Jobs and shutdown](../guides/deploy/oidc-upgrade.md#preserve-oidc-values-during-a-chart-upgrade).
Resume skips this check. Maintain the freeze.

Certificate admission dry-run precedes Jobs (45s timeout, 30s webhook).
Failure retains protected diagnostics and blocks shutdown.

`scripts/upgrade-startup-preflight.ts` builds single-Pod Jobs (candidate images,
credentials, mounts, deadline, zero retries). UID changes, extra children or
Job failure override Pod success. Refusals report unstarted Pods' last Warning.

`migrationMode` rejects invalid and new-install Jobs. `migrationJob` keeps
policy labels. Separate mode (`--require-current`) requires
`migration.checked-for-installation`.

`migrationMode` rejects invalid/new-install Jobs; `migrationJob` keeps policy
labels. Separate mode (`--require-current`) requires `migration.checked-for-installation`.
After cleanup, rechecked migrator and CA Secret identities are recorded.

`migrateWithHistory` checks [readiness](production-startup.md) and reports
[credential cleanup](../guides/deploy/production-upgrade-credentials.md).
Migration 0153 rechecks binding and TokenService Source identities under lock.
It converts saved revisions in one transaction and preserves startup settings.

Rehearsal and initial apply invoke `apps/controller/src/auth/index.ts:humanLoginConfiguration`
with Kubernetes-resolved `process.env` Secret references; import or parse failure
stops preparation with a fixed message. The API Job tests themes; both Jobs
verify Helm routing and token readability before database access.

`connectionPlan` retains private OIDC CA mounts and database preload. A read-only
`OCC_DATABASE_URL` query compares Installation IDs with OCC and the Secret
(5s per statement or lock, 15s overall). Logs omit connection errors and rows.

`preflight_resume` rechecks history and writer identities before shutdown or Helm,
skipping sign-in parsing. Completed Helm releases skip these Jobs. Preflight
verifies Job/Pod identities around log reads, rejects NUL bytes, and reports up
to 32 field diagnostics via `formatStartupConfigurationFailure`.

Kubernetes Compute uses the Pod service account and refuses single-cluster
[split-layout Gateway storage](../reference/drivers/kubernetes-compute.md#existing-split-layout-installations).
Automatic deployment leaves [development mode](../reference/agents/deployment.md#development-mode)
off. The candidate checks each workload with its selected Sandbox before
Stop. A refusal requires manual deployment after upgrade. If full drafts
exceed the 1 MiB Secret limit, preflight omits Configuration values. If even
the delivery inputs cannot fit, the upgrade stops.

Two-cluster Jobs check API Pod, proxy and optional log/Event access, and Worker
Pod patch and Job get, create and delete access. Missing grants require the
[execution chart upgrade](../testing/kubernetes.md#upgrade-the-execution-chart).
Verify enforcement of default-deny and dependency egress policies.

Writers serve during preflight. `scripts/upgrade-preflight-state.py` records
create intent and acknowledged UIDs; [cleanup](coordinated-production-upgrade/preflight-cleanup.md)
verifies Jobs and children are gone before deleting dependencies (unknown consumers
retain them).

After cleanup, recheck recorded migrator and CA Secret identities before writing
`startup-preflight-passed`. For immutable switches, preparation then rechecks both
Installation Secrets. Failure leaves the marker.

Standalone preflight prepares no deployment. Original-worker requirements
produce `preflight-blocked-original-worker` and exit 1. Apply refreshes inventory
and binds candidates, inventory and target parameters. On interruption, retain
the lock and skip cleanup. Confirm termination and reconcile accepted operations
before unlocking. Follow the [maintenance freeze](../guides/deploy/production-upgrade.md).

### 2. Reconcile a prior attempt

Resume locks evidence and dispatch journals, checks prepared identities/inputs,
and requalifies images and nodes. Values must match baseline, candidate or
recorded predecessor and revision; switches recheck Secret UIDs and data.
`new_attempt` syncs evidence before publishing pointers. Failed identity/history
checks leave stopped writers down; a verified candidate or recovery successor
skips Helm submission.

Unchanged Installations permit equivalent YAML. A new checksum binds candidate
bytes. Only the original bytes permit replacement before Helm intent. For a
pending write, preparation and resume call `check_installation_update_access`
before stopping Agents or writers. Denials block. Inconclusive reviews warn.

Before retry or preflight, verify the submitted migration mode. At the original
separate revision, check handoff identities, ownership labels, zero replicas,
no deletion, Pod absence, Worker receipt, Helm status and terminal initializers.

For [same-candidate recovery](../guides/deploy/production-helm-recovery.md),
`scripts/upgrade-helm-state.py:recover` checks the Helm payload, ownership and
initializer completion. `verify_hook` compares the Job template strictly.
`retained_initializer_matches` permits [SCC additions](../guides/deploy/production-helm-recovery.md#openshift-initializer-security-settings)
on the Pod only; admission mode skips omitted `SCC_POD_FIELDS` and
`SCC_CONTAINER_FIELDS`. Recheck the
attempt before preflight and rollback, with both application identities before
rollback. Accepted or uncertain recovery is read-only.

`pod_matches` and `verify_workload_changes` equate an omitted environment `value`
with `""`, not a missing entry that could expose `envFrom`. The initializer
requires the original order.

`require_absent` rejects predecessor-only resources through rollback and resume.
`verify_workload_changes` checks retired entries and placements before rollback
and changed selections afterward. Match changed nonnative specs and recorded UIDs,
not resource versions. Require
pre-upgrade hooks, successor acknowledgement, and operator attestation of client
shutdown, exclusive ownership, resource reconciliation and database history.

### 3. Quiesce writers and run the candidate release

Stop other writers and autoscalers; keep nodes reachable.
`observe_quiescence_writers` saves live Deployments separately from PATCH inputs.

At zero Worker replicas, resume requires private `worker-stop-confirmed.json`
(attempt, UID, generation) before Agent Stop, preserving PATCH inputs and skipping
Worker PATCH and inventory.

For a [one-off channel transition](channel-egress.md#0-install-or-upgrade-channel-routing),
check Worker patch access, preview running writers' PATCHes before Agent Stop (or
verify recorded Stops if stopped), and recheck Deployments and receipt (blocking
UID, generation, or replica changes). Running Workers require named patch checks
(denials block; inconclusive warns) and refreshed inventory (changes require
recorded channel Stops); preview Worker before API shutdown with zero-replica previews.

PATCHes test UID, fresh resource version, and replicas; `observe_stopped_writer`
confirms zero original API replicas before Worker shutdown (conflicts may leave
API stopped). Worker acknowledgment requires UID, next generation, and zero
replicas; recheck Deployments and receipt after drain.

On a server-side apply release, the helper releases its replica-only field entry before Helm submission. The patch checks the Deployment UID, zero replicas and the exact entry. Both writers stay stopped until Helm restores them.

Separate mode verifies Secrets, records writer UIDs/generations, and exits 3
(keep writers stopped and Secrets unchanged; recheck generations before Helm).
[Managed apply](../guides/deploy/separate-database-upgrade.md) requires irreversible
SQL approval, rechecks writers and Worker receipt before intent/submission, and
locks tables to recheck Installation ownership transactionally. Unknown outcomes
retain lock/kubeconfig; clean up Jobs and Pods before retrying verification (resume
requires both). Preserve evidence and
[reconcile partial quiescence](../guides/deploy/production-upgrade-recovery.md#restore-incumbent-api-access-after-partial-quiescence);
destructive recovery requires human risk review.

After drain, run `verify_pair_nodes`. Helm status drift blocks writes except live
Helm v4 `.info.resources`. Replace settings atomically; resource-version checks
preserve unrelated Secret data, and switches retain both Secrets while selecting
the successor and checksum in both writer templates.
`verify_changed_installation` rereads the selected bytes before Helm, after
rollout and before completion.

`upgrade-helm-state.py:new_attempt` renders and dry-runs immutable values, passing
`installation.upgradeAttemptId` to hooks and initializers; `record_submission`
saves intent and predecessor before `helm-started` (matching staging can resume;
intent survives retries). `migrateWithHistory` checks Installation identity and
history under lock (separate mode permits pending SQL before handoff; resume
requires fresh `completed` history before settings/Helm; hook mode applies pending
SQL and rechecks; recovery skips it).

### 4. Verify control-plane recovery

`scripts/upgrade-helm-state.py:verify_installation_consumers`

Verify images, replicas and Installation checksums. For reference switches,
check both Secrets, consumer mounts and the initializer through `verify_hook`.
Require one named container per component, broker-enabled workers for restartable
init containers, and the same Installation ID from OCC.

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
accepted revisions, definite refusals (retryable on resume) and superseded receipts.
Replacements must name the current failed revision. [Reconcile](../guides/deploy/production-upgrade-recovery.md)
unknown outcomes and stale journals.

Polls check Namespace, Agent and deployment IDs before saving status.
Mismatches stop upgrades and preserve the last valid reply.

Status polls and active revision reads share the remaining fleet deadline.
At expiry, `fleet_read` can kill the local OCC process group with SIGKILL.
Remote deployments can continue. Check OCC before
[resuming](../guides/deploy/production-upgrade-recovery.md#resume-an-unfinished-prepared-upgrade).
Saved replies may predate this attempt.

Verify authorized deployment status, revisions and Ready Pods on the candidate digest.
[Storage migration and retries](../reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage)
gate runtime startup.

Replacement gateways run read-only `openclaw doctor --lint --json --severity-min error`
serially. `gateway_free_memory` requires one cgroup v2 reading above heap cap
plus 640 MiB or two above cap plus 256 MiB. After insufficient memory, Doctor requires fresh sufficient readings. A memory
timeout stops new checks. `revision_pod_change_since_ready` checks required Pods
even after Doctor failure. Missing, changed, restarting or unready Pods fail the upgrade.
See [Doctor recovery](../guides/deploy/production-upgrade-recovery.md#correct-a-doctor-failure).

### 6. Hand off application verification

`verify_agent_continuity` checks observed provider Harnesses remain running.
Each role needs one Running, Ready Pod. Replacement UIDs and completed init
containers qualify. Eight results leave uniqueness unknown.

After controller and Helm checks, `scripts/upgrade-deployment-identity.py:verify_completion`
requires both rollout UIDs and generations, each with one updated, available
replica. Preserve failed observations and reconcile writes.
Resume skips successful Helm and refuses after `completed`.

[Verify the release](../guides/deploy/production-upgrade.md#verify-the-release).
The [Console check](../release/container-promotion.md#verify-the-served-console)
accepts an image-bound digest.

### Read-only export after a split-layout refusal

[Split-layout export](../guides/deploy/split-layout-upgrade.md#export-and-re-create)
uses `scripts/split-layout-tenants.ts:createOccApi.expect` to reject malformed
responses. `importTenants` rejects shared destinations, preserves prior merges
and reserved IDs, and handles rename keys literally. Unsaved exact-name reuse
requires no Agents or Secrets.

## Debugging and Verification

- Check `helm-attempts/<UUID>/` render and dry-run output, and
  `preflight-<api|worker|migration>.log`, `-logs.err` and `-status.json`. For resume,
  use the current `upgrade-preflight-resume.*` directory.
- See [upgrade recovery](../guides/deploy/production-upgrade-recovery.md) for
  `native-command-failures.tsv`, migration journals and dispatch results.
- Compare `before-workloads.json` and `after-workloads.json` for controller-only
  rollouts. Check broker-affected repository versions separately.
- End-to-end proof requires credentials, production Kubernetes and distinct images.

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

- 2026-12-28 05:20: Keep ordinary upgrades independent of inspection evidence (authoring-run/d97281d6-ba7b-44b2-89a1-af38d2bea838 - 002a7eb474885fe86ee75077925bbda762a97248)

- 2026-12-27 11:34: Block stale Gateway manifests before runtime upgrades. (authoring-run/3870f749-fcb2-441a-8186-9edac256f828 - a09d1a85386e8373e11a93bb016aad3713b892fc)

- 2026-12-22 22:14: Retain owner checks with managed retirement preflight. (authoring-run/05f3615f-a3eb-4424-9444-f79758d4ee32 - 71da6bf7c9fad7565a56f31b04a2b746a5d8c219)

- 2026-12-21 08:51: Carry added cluster exclusions in the candidate. (authoring-run/5346d6c4-e25e-48bd-8dcc-cb4337f07331 - 97d5129ff997e36cb92c2bd3de1e666f38f4f453)

[History](coordinated-production-upgrade/history.md)
