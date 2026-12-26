---
created: "2026-11-11"
updated: "2026-12-04"
last_updated_session: "authoring-run/25bb0707-8e0c-478d-97de-2315b5e1c5a2"
---

# Interrupted preflight cleanup flow

## Overview

The production image upgrade helper records temporary Kubernetes resources
before creating them. A separate `--cleanup-preflight` invocation consumes those
records after the operator settles an interrupted process. It removes confirmed
resources, preserves uncertain outcomes and stops before upgrade recovery.

The [operator guide](../../guides/deploy/production-preflight-cleanup.md) owns
commands, prerequisites and result interpretation. This flow covers durable
creation boundaries and cleanup decisions, not image qualification, Helm or
migration recovery.

## Entry Points

- `scripts/upgrade-production-images:preflight_startup` and
  `scripts/upgrade-production-images:preflight_resume` register creation plans
  during the normal upgrade workflow.
- `scripts/upgrade-production-images` selects cleanup mode after argument parsing.
- `scripts/upgrade-preflight-state.py:inspect` validates original evidence and
  target bindings. The caller requires explicit process-settlement and
  unrestored-evidence attestations plus Kubernetes read/delete permissions.

## Flow

```mermaid
graph TD
    A["Save complete plan<br/>and register attempt"] --> B["Save started marker<br/>before create"]
    B --> C["Create resource;<br/>retain any UID receipt"]
    C --> D["Operator settles<br/>interrupted operations"]
    D --> E["Lock evidence;<br/>validate and sync facts"]
    E -->|Invalid| F["Refuse before<br/>Kubernetes access"]
    E -->|Valid| G["Delete acknowledged Jobs<br/>with UID preconditions"]
    G --> H{"Consumers confirmed gone<br/>and none uncertain?"}
    H -->|"No; retain dependencies"| I["Record incomplete<br/>cleanup"]
    H -->|Yes| J["Delete acknowledged<br/>dependencies; confirm absence"]
    J --> K{"No uncertain creates<br/>and cleanup confirmed?"}
    K -->|No| I
    K -->|Yes| L["Record complete cleanup;<br/>preserve upgrade lock"]
```

## Execution Trace

### 1. Record complete creation plans before side effects

`scripts/upgrade-preflight-state.py:main` initializes `preflight-journal.json`
with format `upgrade-preflight-v1` and a hash of the stable original parameters.
The normal helper holds an exclusive process lock on the original evidence
directory. The existing `.upgrade-lock` retains its separate role in upgrade
recovery.

`preflight_startup` renders resources and registers a complete
`preflight-plan.json`: API, worker and migration Jobs, a Secret and an optional
NetworkPolicy. `preflight_resume` registers the same resource slots under each
`upgrade-preflight-resume.*` directory; API/worker Jobs run identity-only checks.
Historical `migration-preflight-resume.*` plans retain their single migration slot;
cleanup still requires the original helper hashes. Each registry entry binds the physical
attempt directory and plan hash. The plan is synced before the updated root
registry is published and synced.

`scripts/upgrade-production-images:create_preflight` publishes a durable
`preflight-<slot>-started.json` before invoking `kubectl create`.
`acknowledge_preflight` publishes the returned kind, name and UID under a fixed
`preflight-<slot>-identity.json` name. Observed child Pods have separate receipts.
An absent started marker proves that this protocol did not launch that create;
a started marker without an acknowledgement leaves its outcome unknown.

### 2. Validate and freeze evidence for a cleanup invocation

`scripts/upgrade-production-images` accepts only target/evidence arguments and
the two attestations in cleanup mode. It opens the original directory and uses
`scripts/upgrade-preflight-state.py:main` to acquire the exclusive process lock.
Neither lock acquisition nor the attestations settle remote operations; that
remains the operator's prerequisite.

`scripts/upgrade-preflight-state.py:inspect` binds the original physical evidence
directory, kubeconfig path/bytes, context, namespace, release and cleanup source
hashes. These include the startup preflight’s selected-image migration helper and
the chart program that helper reads. The inspector refuses changed source before
Kubernetes access. It validates every registered attempt, its complete plan,
started markers and acknowledgements. Visible create records outside the attempt index also
refuse cleanup; an unregistered plan alone can precede a create. Files must be
private regular files owned by the operator;
symlinks, conflicting records, changed plans and unsupported journals refuse.
It syncs validated facts and directories before returning any cleanup identities.

A complete final acknowledgement can be used even if its publisher failed after
publication. A retained hardlink is accepted only when it is the publisher's
exact staging link. An absent acknowledgement is not replaced by discovering a
live UID. This contract applies to the versioned protocol, not older evidence.

The inspector flattens registered attempts into acknowledged resources and child
identities, plus uncertain slots. An uncertain Job marks consumers unknown.
Malformed evidence refuses the entire invocation before remote access; valid
but uncertain creation history permits only the cleanup described below.

### 3. Remove consumers before dependencies

`scripts/lib/upgrade-preflight-cleanup.sh:cleanup_preflight` runs with a new
`preflight-cleanup.XXXXXXXX` evidence directory. It sends foreground Job deletes
with original UID preconditions, then checks the Job, namespace Pod ownership and
any recorded child. `scripts/upgrade-startup-preflight.ts:remaining` checks
whether original consumers remain. Pod labels are not the ownership authority.

A failed DELETE requires a successful absence read before cleanup can proceed.
Consumers must disappear within the polling deadline. An unknown Job create,
failed read, remaining consumer or identity conflict retains all dependencies,
even when other acknowledged Jobs were removed successfully.

After confirmed consumer cleanup, the same function deletes acknowledged
Secrets and NetworkPolicies using their original UID preconditions. Accepted
deletes are polled to confirmed absence; same-name replacements are left alone.
Readbacks retain resource identity rather than Secret or Job contents.

### 4. Report cleanup without resuming an upgrade

The `--cleanup-preflight` branch in `scripts/upgrade-production-images` calls
`scripts/lib/upgrade-preflight-cleanup.sh:cleanup_preflight`. The branch then writes
a version `1` `preflight-cleanup-result.json` containing `complete` and `unknown`
in the new invocation directory. After a successful write, confirmed cleanup
exits `0` with `complete: true`. An uncertain create or unconfirmed deletion
exits `1` with `complete: false`. An unavailable stderr stream cannot change
that status. Invalid original evidence exits `2` before Kubernetes cleanup.
If Bash cannot open the result file, it exits `1` before starting `jq`. If
`jq` fails while writing, the command returns its failure status even if the
remaining bytes parse as JSON.

The command preserves `.upgrade-lock`, original acknowledgements and prior
cleanup results. Repeated authorized cleanup verifies already-absent resources
again; it does not replay creates. The release owner then follows
[upgrade recovery](../../guides/deploy/production-upgrade-recovery.md), independently
reconciling database, release and workload state. Cleanup never authorizes resume.

## Debugging and Verification

- Match the exit status to the invocation's `preflight-cleanup.XXXXXXXX/` directory
  before interpreting its result. Follow the [operator guide](../../guides/deploy/production-preflight-cleanup.md#run-cleanup-against-the-original-evidence)
  to recover the path if the final notice is missing. Read
  `preflight-cleanup-result.json` and any `preflight-cleanup.err` there. An
  `unknown` entry identifies the attempt and slot that lack an acknowledgement.
- Compare original parameters and registered plans without editing them. Missing
  or conflicting facts require operator reconciliation, not a regenerated UID.
- Command fixtures can verify argument restrictions, durable ordering and refusal
  behavior. Real Kubernetes checks are needed to establish foreground deletion
  and child convergence; neither kind of test proves a production upgrade or
  database rollback.

## Related docs

- [Production image upgrade flow](../coordinated-production-upgrade.md)
- [Preflight cleanup guide](../../guides/deploy/production-preflight-cleanup.md)
- [Production upgrade recovery](../../guides/deploy/production-upgrade-recovery.md)
- [Kubernetes testing](../../testing/kubernetes.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 15:34: Preserve cleanup exit status when the final notice cannot be delivered. (authoring-run/25bb0707-8e0c-478d-97de-2315b5e1c5a2 - ea6f9492f0dcc726a142036f87cbb8b4a8456018)
- 2026-11-22 20:10: Correct the cleanup result source pointer. (authoring-run/ac4e2468-e42e-4789-abc3-09c92e35b753 - bc82a1499fa335fa57e96634a0ff64ff5b82fede)

- 2026-11-18 03:25: Bind cleanup to the selected-image migration helper and chart program. (authoring-run/94311d6d-595a-410d-8621-eb947450804f - 6a4fb6e566fe01b6d5088618531299e02d1686cc)

- 2026-11-12 07:07: Register three-Job resume attempts and retain historical migration-only cleanup. (authoring-run/a05e47bb-d115-4f74-b4a7-8c9455c30057 - c7da19f78a8125fe0a7dec649b5417a23ded1d8e)

- 2026-11-11 12:30: Document durable preflight plans and explicit cleanup after interruption. (authoring-run/9239da57-dcad-427a-82aa-c7d64376fdc5 - e961361d56537b17f361347b097d075f5e608fb1)
