---
created: 2026-09-23
updated: 2026-12-14
last_updated_session: authoring-run/8816dced-df82-415a-9a18-942e03feb546
---

# Production image upgrade flow

## Overview

Upgrades OpenClaw Control Plane (OCC) and Agent runtimes.
See [channel transitions](channel-egress.md#0-install-or-upgrade-channel-routing) and [Gateway conversion](../guides/deploy/gateway-routing-upgrade.md).

## Entry Points

- Run `scripts/upgrade-production-images` with reviewed inputs, or use `occ installation upgrade` with a private operator profile.
- Stderr phases are advisory; `--verbose` shows native output.
- Required: healthy Helm release with chart-owned initializer, matching OCC/Kubernetes Installation
  IDs and complete authorized inventory without active deployments.
- Source: `scripts/upgrade-production-images`,
  `packages/occ/src/deployment-inventory.ts:readDeploymentInventory`,
  and `packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`.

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
    CLI -->|Resume| C
    C --> RC{"Recover interrupted candidate?"}
    RC -->|No| D{"Candidate deployed?"}
    RC -->|Yes| AR["Verify and recover candidate"]
    AR -->|Refused| X
    AR -->|Acknowledged| I
    D -->|No| RI{"Secret and writer checks permit shutdown?"}
    RI -->|No| X
    RI -->|Yes| CH{"One-off channel transition?"}
    CH -->|Yes| CP{"Writer previews passed and release unchanged?"}
    CP -->|No| X
    CP -->|Yes| AS["Stop Agents or verify recorded Stops"]
    AS --> WR{"Writer identities and receipt match?"}
    WR -->|No| X
    WR -->|Yes| E["Recheck inventory and Helm before writer shutdown"]
    CH -->|No| E
    E --> DBP{"Separate migration still required?"}
    DBP -->|Yes| PAUSE["Exit 3 with writers stopped"]
    PAUSE --> MA["Apply and verify SQL"]
    MA -->|Unresolved| X
    MA -->|Verified and cleaned| F["Resume with checked history"]
    PAUSE -->|Verified manual migration| F
    DBP -->|No| G
    F --> C
    G{"Helm completes?"}
    G -->|No| H["Inspect migration/release before retry"]
    H --> C
    G --->|Yes| I["Verify OCC rollout"]
    D -->|Yes| I
    I --> J{"Runtime release?"}
    J -->|No| AC{"Selected Agent still Ready?"}
    AC -->|"Yes or not selected"| K
    AC -->|No| X
    J -->|Yes| L["Reconcile journal and deploy Agents"]
    L --> M{"Deployment accepted?"}
    M -->|Unknown or refused| X
    M -->|Yes| O["Check revisions, Pods and Doctor"]
    O --> K
    K{"Helm and both writers verified?"} -->|No| X
    K -->|Yes| DONE["Record completion"]
```

## Execution Trace

### 1. Prepare the candidate

`internal/occcli/installation_upgrade.go:installationUpgradeCommand` calls
`scripts/upgrade-production:main`. `report_status` compares local evidence; plan
checks profile, images and HEAD. `profile_input` requires colocated profile/receipt;
`published_image_pair` checks GHCR packages, digests, source, tags and attempts.
Operators authenticate receipts; resume and migration apply recover journaled
digests. Preview shows target/CA; apply and resume recheck approval.

Entrypoints refuse active kubectl preferences (exec plugins must disable them),
and private snapshots reject built-in `auth-provider`. Profiled recovery rechecks
target, CA and parameters under lock.

Before `scripts/upgrade-production-images:prepare_upgrade`, the helper refuses
other Helm stores, [endpoint and TLS overrides](../guides/deploy/production-upgrade.md),
[token and impersonation overrides](../guides/deploy/production-upgrade-command.md#run-the-image-upgrade),
source mismatch, chart edits or symlinks, and evidence or baseline aliases.
Preview rejects `preprovisionedNamespace` bindings. Preparation rechecks the baseline (`preprovisioned-namespace.err`).

`check_migration` matches deployed and rendered inputs, checks revision around
the read-only Job and requires recognized history and UID-bound cleanup.
Uncertain creation retains evidence and lock.

`matches_yaml` compares candidate, [baseline](../guides/deploy/upgrade-baseline.md#record-the-release-and-its-configuration)
and live mappings. Invalid inputs or evidence yield `Cannot compare upgrade YAML`.
`validate_candidate_inputs` rejects `slackProxy` and `api.channelDirectoryProxyUrl`
before plan, apply or preflight. `scripts/upgrade-gateway-routing.py:validated_baseline`
checks both files for equivalent routing. The helper compares the resulting
copies and preserves the original files for recovery.
An `openai-curated` registration requires a `hosted` candidate. Other exceptions
cover registration wrapping and retired `agentNativeAdmin.sharedCookieDomain`.
Immutable switches require string keys.

For distinct stock Strands Box images, `preview_inputs` refuses fresh runtime
selection on the local baseline; `check_stock_box_images` checks before evidence
allocation and after matching the live Secret. Controller-only upgrades and
prepared recovery continue. Preparation rejects extra active Deployments or
StatefulSets matching the drain selector.

`read_restart_inventory` requires complete authorized inventory without
nonterminal deployments; running revisions need saved Harness settings and an
accepted [restart assessment](../reference/repository-credentials/worker-replacement.md)
(unknown assessments block rehearsal; standalone preflight records original-worker
requirements). Runtime upgrades record replacements and check draft images,
sizes, baseline versions and Namespace readiness, excluding stopped/deleting
Agents and allowing pending repository cleanup.

`deploymentInventorySnapshot` refuses missing/mismatched work in one snapshot.
`findRevisionForBrowsing` reports unreadable snapshots as unknown and propagates
database/identity errors. `readDeploymentInventory` gives Compute 10s outside
transactions before rechecking fleet authorization and Driver selections; owner
failures return unknown.

`scripts/upgrade-evidence.py:validate_compatibility` checks [PostgreSQL results](../guides/deploy/production-upgrade.md#upgrade-the-control-plane)
and image digests. With reports, preview and preflight warn unless the sole history
result is `current`. `unsupported` wins. Warnings never block.
Qualify recovery separately. Resume verifies hashes.

Authorized Agent reads bracket runtime inspection. `verify_agent_continuity`
records revision and Driver roles (`agent-continuity.json`).

Repository credentials require immutable images and common node architecture.
`scripts/upgrade-image-identity.py:read_platform` verifies OCI hashes (2 MiB per
blob, 32 MiB total). `scripts/upgrade-repository-image-probe.ts:main` probes
before preparation and resume. Its negative control needs an absent socket
and Docker-confirmed broker exit without OOM or daemon error.

Immutable Secret changes need a staged successor via `--candidate-values`.
`prepare_upgrade` checks both identities, unrelated data and candidate YAML;
`upgrade-evidence.py` binds snapshots, and prepared attempts keep their recorded Secret.

During fresh preparation, `preflight_startup` runs `scripts/upgrade-helm-state.py:check_oidc`
for single-provider literals with `$`, comparing candidate, installed manifest, and
captured API Deployment; changed or uncertain values
[stop preparation](../guides/deploy/oidc-upgrade.md#preserve-oidc-values-during-a-chart-upgrade)
before startup Jobs or shutdown (resume skips this; keep the freeze).

`preflight_startup` dry-runs Certificate admission before Jobs (45s timeout, 30s
webhook); failure retains protected diagnostics and blocks shutdown.

`scripts/upgrade-startup-preflight.ts` builds single-Pod Jobs (candidate images,
credentials, mounts, deadline, zero retries). UID changes, multiple children or
Job failure override Pod success; refusals report an unstarted Pod's last Warning.

`migrationMode` rejects invalid/new-install Jobs; `migrationJob` keeps policy
labels. Separate mode (`--require-current`) requires `migration.checked-for-installation`.
After cleanup, rechecked migrator and CA Secret identities are recorded.

`--check` and `--check-for-installation` call `scripts/migration-history.mjs:migrateWithHistory`.
[0095/0097 preflight](production-startup.md) refuses cutover/OAuth blockers before
shutdown and runs the legacy Proxy settlement check in a read-only transaction
(rechecked before removing old Sources). Cleanup advice requires a failed Job
whose sole migration event confirms refusal.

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

After cleanup, recheck switch Secrets and record `startup-preflight-passed`.
Standalone preflight prepares no deployment; original-worker needs emit
`preflight-blocked-original-worker` and exit 1. Apply refreshes and binds
inventory, candidates and targets. On interruption, retain the lock, skip cleanup,
and reconcile before unlocking ([maintenance freeze](../guides/deploy/production-upgrade.md)).

### 2. Reconcile a prior attempt

Resume locks evidence and dispatch journals, checks prepared identities/inputs,
and requalifies images and nodes. Values must match baseline, candidate or
recorded predecessor and revision; switches recheck Secret UIDs and data.
`new_attempt` syncs evidence before publishing pointers. Failed identity/history
checks leave stopped writers down; a verified candidate or recovery successor
skips Helm submission.

For pending mutable Installation Secret writes, preparation and resume call
`check_installation_update_access` before stopping Agents or writers (denials
block; inconclusive reviews warn).

Before retry preparation or preflight, verify the submitted migration mode. At
the original separate revision, check handoff identities, ownership labels, zero
replicas, no deletion, Pod absence, Worker receipt, Helm status and terminal
initializers before submission.

For [same-candidate recovery](../guides/deploy/production-helm-recovery.md),
`scripts/upgrade-helm-state.py:recover` checks Helm payload, ownership, completed
Job/Pod and security contexts (`pod_matches` compares resource quantities) using
manifest namespaces and release ownership. `check-recovery` checks the original
attempt before preflight and both application identities before rollback. Repeat
admission before exclusive intent/dispatch; accepted or uncertain recovery allows
readback only.

`require_absent` rejects predecessor-only resources through rollback and resume.
`verify_workload_changes` checks retired entries/placements before rollback and
changed selections afterward without mutating resources, matching changed
nonnative specs and recorded UIDs (allowing resource-version changes). Require
pre-upgrade hooks, successor acknowledgement, and operator attestation of client
shutdown, exclusive ownership, resource reconciliation and database history.

### 3. Quiesce writers and run the candidate release

Stop other writers and autoscalers; keep nodes reachable.
`observe_quiescence_writers` saves live Deployments separately from PATCH inputs.

Stopped Workers require private `worker-stop-confirmed.json` (attempt,
UID, generation) before Agent Stop. Preserve PATCH inputs. Skip Worker PATCH and inventory.

For [channel transitions](channel-egress.md#0-install-or-upgrade-channel-routing),
before Agent Stop verify Worker patch access, preview running writers’ PATCHes
and recheck Helm. Resume verifies Stops. Recheck receipt, Deployment UIDs,
generations and replicas.

Running Workers need named patch checks (denials block, inconclusive warns)
and fresh inventory (changes require recorded Stops). Writer shutdown requires
a zero-replica Worker preview then Helm recheck.
Both checks honor quiescence deadlines. Drift or timeout blocks further stops.

PATCHes test UID, fresh resource version, and replicas; `observe_stopped_writer`
confirms zero original API replicas before Worker shutdown (conflicts may leave
API stopped). Worker acknowledgment requires UID, next generation, and zero
replicas; recheck Deployments and receipt after drain.

Separate mode verifies Secrets, records writer UIDs/generations, and exits 3
(keep writers stopped and Secrets unchanged; recheck generations before Helm).
[Managed apply](../guides/deploy/separate-database-upgrade.md) requires irreversible
SQL approval, rechecks writers and Worker receipt before intent/submission, and
locks tables to recheck Installation ownership transactionally. Unknown outcomes
retain lock/kubeconfig; clean up Jobs and Pods before retrying verification (resume
requires both). Preserve evidence and
[reconcile partial quiescence](../guides/deploy/production-upgrade-recovery.md#restore-incumbent-api-access-after-partial-quiescence);
destructive recovery requires human risk review.

After drain, run `verify_pair_nodes`. Recheck Helm before submission.
Ignore only Helm v4's live `.info.resources`.
Resource-version checks preserve unrelated Secret data on atomic replacement.
Switches retain both Secrets, selecting successor and checksum for both writers.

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

- 2026-12-14 18:04: Bound Helm checks. (authoring-run/8816dced-df82-415a-9a18-942e03feb546 - 161c6687ce726c6fe73bbc6ccb4093959b3bcb7c)
- 2026-12-14 15:36: Check Helm before shutdown. (authoring-run/b21390da-8b9f-4c81-bdb7-781af6b2e582 - f95e8a9fb519efb5aafcdda6f9112c17be8057f3)
- 2026-12-10 23:34: Require an explicit hosted catalog candidate. (authoring-run/cdeec700-9410-4098-b67e-74adf604c345 - b6268ee4724a944258d84c0b56820c9b3fc6a3ea)
- 2026-12-09 23:15: Check OIDC literals and API sign-in settings before stopping writers. (oidc-cleanup-20261209 - 1d89f589403)

- 2026-12-08 02:28: Check development requirements before automatic redeployment. (authoring-run/ff33f2e8-13a8-49f2-97a2-9e7942dab616 - d57d8c537529bd9d7f59d4e4a571eff210ca80c8)

- 2026-12-07 09:21: Keep the fleet read deadline and current recovery checks together. (authoring-run/642e8ef9-2aab-43b5-a799-41aaf0cc7d14 - 5dfd8a5771e3fda23b7dd586bca6d8a7fec51eb6)

- 2026-12-07 04:16: Recheck pending Secret writes on resume. (authoring-run/4cbd28c6-10f3-468e-9d03-f7e3f7ee4253 - d20a42a4e5be5d9158037d42b58a820111a29b7c)

- 2026-12-07 02:42: Verify both writers before completion. (authoring-run/0c893570-4707-4a65-b452-4b0c753de9bf - ff6135a9cb7a57753599d763a305df4b844fe512)

- 2026-12-06 11:35: Trace the shared fleet deadline. (authoring-run/275e08e2-59f2-4dbf-8d0d-a0d32e0096b0 - 2101621165cbf746928e07ce0b195b7a63ec27ff)

- 2026-12-06 03:04: Verify the deployment identity before saving a poll result. (authoring-run/53138a6b-663a-4686-8320-df5a0836f13e - 410ca7c18e41cc4a0ae7b9bfb615bbc27355f053)

- 2026-12-04 14:58: Reuse the checked routing conversion in protected comparisons. (authoring-run/8d9f9ea3-1a82-4efc-9d56-6970ff58adf2 - f76f20ffbdbcb1d8567cfdfa300601158ee74efb)

- 2026-12-04 04:42: Keep the legacy delivery check before shutdown. (authoring-run/f14f1bda-ca7b-471f-bd5c-73dc32ff6832 - 645f15fb7aac940e796b84c6c0ed609d96cb7834)

- 2026-12-03 16:46: Check routing equivalence before stopping writers. (authoring-run/bade3596-b567-40b2-8c73-884e186a2a89 - fce5826eed04134aa78562459aac4635bbd83cdd)

- 2026-12-03 14:51: Guard separate stock Box images during fresh runtime upgrades. (authoring-run/525951e0-ced6-419e-93cd-2fb4b372ba2c - 58eee5100453fd08fa8879f56a15c659f60a80d4)

- 2026-12-03 09:15: Reject retired channel settings before ordinary upgrades. (authoring-run/7f6ba612-c0ab-4507-98c4-57820bf6dea1 - 637ad46e5547832515bdcfee75655fc424e86009)

- 2026-12-03 08:52: Clarify preflight coverage. (authoring-run/982cbec3-ada0-4eff-9c95-c230145dbe23 - 9917ec71b02a19a57a15a3bf6b236c0c8691ae55)

- 2026-12-03 08:24: History warnings. (authoring-run/9e1e91bb-bf69-4023-8722-a0f7b740ba0b - 5774ef656fc3eccc4e6da0278a9902f96c4ed930)

- 2026-12-03 02:45: Trace the legacy Proxy preflight check. (authoring-run/98a1b7bc-9d2f-4e8c-a0af-c90a13b64bd3 - c88c588767c57447709b835ca51f75927566df81)

- 2026-12-02 05:58: Recheck migration completion. (authoring-run/55e8d4e6-9798-4719-8baf-d4cee6b0a212 - 90feaddeb2acf9cd3b3bcc0e17865550ddc39d9d)

- 2026-12-02 01:18: Trace fleet read timeouts and recovery. (authoring-run/312190b3-82c8-42d6-9e6b-9e7787bbc921 - a72d6803853e6dc7467d279a24b375de99486914)

- 2026-11-30 09:00: Align OAuth refusals. (authoring-run/0e5daf41-ef87-473c-8d11-9eef3d472460 - 3f70e22c6895cab83c64ee5d3cb0e5f49bfb6e9d)

- 2026-11-30 08:55: Explain Client cleanup. (authoring-run/e74978fb-a748-468c-914e-a7faee96a76f - 5900d3f4b791d987cefecf649dfd26fb99aacfa6)

- 2026-11-30 06:43: Clarify image requirement. (authoring-run/90d06479-ea43-49a9-9fcf-0911ab433484 - c8e97b1409760db8c0ceb6c238c84ed19dc09981)

- 2026-11-30 05:28: Check confidential Clients. (authoring-run/8420c4ed-eed9-4d08-90fd-a02c3f3878f2 - 8a70daad6ba69c486993115183e57da48553a8fd)

- 2026-11-30 03:58: Confirm API shutdown. (authoring-run/162a1d71-293f-4beb-96b3-14cd628e128d - 139c81c2b30a4f5aa157afec986947cc7e58ec85)

- 2026-11-24 19:54: Clarify writer previews. (authoring-run/46f01900-6b22-479c-9e19-3ea5a6e7eaaa - 071f8b1ec12648ce2d755e86323cb958a3c005f5)

- 2026-11-24 11:03: Detect extra writers. (authoring-run/65f2170e-577d-4f04-84c2-0403229d45f7 - acd247bba5b03788840efc5f0d1dda7b7fe0c63d)

- 2026-11-24 03:54: Preserve writer stop evidence. (authoring-run/1c3ad59b-d58f-4d86-bdd9-767c3a9547d4 - 7f069277c2659c8f2fc5f46b702e6062a852c3b0)

- 2026-11-24 03:23: Guard separate apply. (authoring-run/12c5a182-c126-478a-a686-f210351f21be - 3ab8f42b0e1933c0d9510c3f2331d089d244ba1a)

[History](coordinated-production-upgrade/history.md)
