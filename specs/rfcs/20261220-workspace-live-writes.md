---
status: Proposed
implementation_status: Implemented
author: ItzikEzra-rh
---

# Fail closed when replaced workspace storage loses an API-written file

- **ID:** RFC-20261220-workspace-live-writes
- **Created:** 2026-12-20
- **Last updated:** 2026-12-20
- **RFC PR:** [openclaw/openclaw-enterprise#8890](https://github.com/openclaw/openclaw-enterprise/pull/8890)
- **Related:** [Issue #8887](https://github.com/openclaw/openclaw-enterprise/issues/8887), [RFC-0003 Gateway–Harness storage split](0003-gateway-harness-storage-split.md)

## Summary

A live workspace file write that OCC confirms should not disappear silently when the
Agent's workspace storage is replaced. OCC will record the **file name** — never
content — of every confirmed write, and deliver those names to setup-capable Compute
as a verification-only workspace setup when the Agent has no initial-files record.
The existing workspace initializer refuses startup (`WORKSPACE_SETUP_REFUSED`) when
a workspace without its completion marker is missing a recorded file, converting
today's silent stock reseed into a loud, recoverable failure.

## Motivation

A dedicated Agent whose [OpenShell Sandbox is
recreated](../../docs/reference/drivers/kubernetes-openshell-compute.md) — or whose
PVC is lost — starts with empty workspace storage, and initialization recreates the
stock `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, and `USER.md`. For an Agent created
with [initial workspace
files](../../docs/reference/agents/workspace-files.md#initial-contents-at-creation),
this already fails closed: the initializer's completion marker
(`.oce-workspace-setup.json`) is gone with the storage, and initialization refuses.

An Agent created **without** initial files has no `workspaceSetups` record, so
nothing runs this check. A live
[workspace file PUT](../../docs/reference/agents/workspace-files.md#live-file-access)
succeeds against its retained storage, and the next storage replacement reseeds
stock files over the edit with no error anywhere. That is [issue
#8887](https://github.com/openclaw/openclaw-enterprise/issues/8887): a 15,604-byte
API-written `AGENTS.md` silently became the 7,203-byte stock default after a
Sandbox recreation.

## Goals

- A confirmed live write is verifiable at the next workspace initialization.
- Replaced storage surfaces as a named startup refusal instead of a silent reseed.
- No file content is stored, delivered, or logged anywhere in OCC beyond the write
  itself and its existing audit.
- Agents with initial files keep their current behavior unchanged.

## Non-goals

- Re-delivering API-written bytes after a loss (no content custody in OCC).
- Embedded revisions: their setup path derives the workspace from the Configuration
  and cannot be verified without retroactively imposing the setup roster contract.
- Compute Drivers without `supportsWorkspaceSetup`: they cannot verify the record.

## Proposal

OCC owns three additions around the existing setup delivery machinery. No new
Driver capability, container, or delivery channel is introduced.

**Record.** The workspace file handler records each confirmed write's file name in
a new `occ.workspace_live_writes` row, one per Agent, with a stable random identity
and the set of names written (a subset of the four fixed names). Recording happens
after the write and its audit; a failed record returns the existing
`503 UNKNOWN_OUTCOME` / `503 DEPENDENCY_UNAVAILABLE` precedents so the caller
retries the idempotent write. When a revision activates with the verification
delivery, the activation commit anchors that revision on the row
(`verified_revision_id`) in the same transaction as the active pointer, so its
maintenance keeps the admitted launch shape — a commit failure leaves the revision
a candidate that keeps synthesizing the delivery — while revisions admitted before
any recorded write keep their original no-setup shape. The row is removed with its
Agent.

**Deliver.** When the worker resolves revision inputs for a **dedicated** revision
on setup-capable Compute and no `workspaceSetups` record exists, it synthesizes a
verification-only delivery: the existing `WorkspaceSetup` contract gains an
optional `liveWrites` name list, carried alongside `completed: false` with **no**
`files`. The delivery changes the launch command, so it may enter only through a
deployment boundary: the reconcile of a candidate revision newer than the active
one. A revision activated with the delivery is anchored on the record, so its
maintenance keeps that admitted shape; every other revision keeps the shape it
was admitted with, so a healthy provider workload still matches its
desired-workload comparison on every repair pass. Kubernetes and Docker skip the setup roster and workspace
validation for this delivery kind — the Agent never promised that contract — and
deliver it through the existing Secret, init-container, and Sandbox-exec paths
unchanged.

**Refuse.** The [workspace setup
runner](../../apps/controller/src/drivers/compute/workspace-setup-runtime.ts)
validates the new field (names only, never combined with submitted files or
completion) and, in the markerless branch, refuses — the same exit 2 the completed
marker check uses, surfaced by every setup-capable Driver as a held
`WORKSPACE_SETUP_REFUSED` runtime failure — when a recorded file is absent:
storage was replaced. Verification writes no submitted files, so it validates
none: unrelated native files keep the runtime's own size limits instead of the
initial-submission limit the seeding path applies. Otherwise it seeds stock files and writes the marker like a
pending setup, so the marker alone governs later restarts. The harness wrapper's
embedded verifier runs before any baseline seeding, so a recreated Sandbox is held
before a reseed can happen and the refusal fires first. Because the refusal holds
the Agent unstarted, recovery is restoring the storage or recreating the Agent.

```mermaid
flowchart LR
  P["PUT workspace file"] --> A["Audit + record name"]
  A --> S[("workspace_live_writes<br/>names only")]
  W["Worker: dedicated revision"] --> D["Verification-only delivery"]
  S --> D
  D --> R{"Marker present?"}
  R -->|yes| OK["Initialize; preserve edits"]
  R -->|no| M{"Recorded file present?"}
  M -->|yes| C["Seed + write marker"]
  M -->|no| F["WORKSPACE_SETUP_REFUSED"]
```

## Interface changes

### APIs

No changes. `GET`/`PUT` request and response contracts are unchanged; a failed
live-write record reuses the existing `503 UNKNOWN_OUTCOME` and
`503 DEPENDENCY_UNAVAILABLE` outcomes.

### IAM

No changes. Recording rides the Agent `operate` action the write already required.

### Database entities

| Entity                  | Change                                    | Persistence semantics                                                          |
| ----------------------- | ----------------------------------------- | ------------------------------------------------------------------------------ |
| `occ.workspace_live_writes` | New table: `id`, `namespace_id`, `agent_id`, `names` jsonb, `verified_revision_id` | One row per Agent; names validated as a 1–4 subset of the four file names; the anchor names the revision activated with the delivery; `ON DELETE CASCADE` with explicit termination cleanup; [migration 0163](../../migrations/0163_workspace_live_writes.sql) and [0164](../../migrations/0164_workspace_live_writes_verified_revision.sql) |

### Driver contracts

- `WorkspaceSetup` gains optional `liveWrites: readonly InitialWorkspaceFileName[]`
  ([contracts](../../packages/contracts/src/workspace-setup.ts)) plus the
  `isLiveWriteVerification` discriminator. Verification-only deliveries carry no
  `files`, are never `completed`, and skip the setup roster/workspace validation in
  Kubernetes and Docker preparation.
- The shared workspace setup runner accepts `liveWrites` in its delivery payload
  and refuses when a markerless workspace is missing a recorded file; the exit-2
  refusal family and all other exit statuses are unchanged. The frozen admitted
  completion variant is byte-identical to the existing one, because Kubernetes
  embeds it in repository-scoped runtime comparisons that saved records must keep
  matching.

## Simplifications

No simpler design meets the goal. Recording only a boolean "has live writes" would
not name the missing file; reusing `workspaceSetups` would require fabricating
records for Agents that have none. The proposal deliberately reuses the entire
existing delivery, runner, marker, and audit machinery — the only new state is one
small table — so no infrastructure is added and none is removed.

## Acceptance Criteria

- **AC-1 — Recording:** Given an authorized `PUT` on a running Agent, the write
  returns `200`, audits, and records its name for that Agent only, without content;
  reads record nothing. Verify with `tests/conformance/workspace-files.test.ts`.
- **AC-2 — Refusal:** Given a verification delivery on a markerless workspace, the
  runner exits `WORKSPACE_SETUP_REFUSED` when a recorded file is absent and
  preserves it when present, including after a full wipe-and-refuse cycle. Verify
  with `tests/integration/workspace-setup-runtime.test.ts`; the preservation and
  wipe cases need the pinned native runtime (`OCC_TEST_WORKSPACE_OPENCLAW_PATH`
  or `OCC_TEST_RUNTIME_IMAGE`), which the packaging CI lane supplies and a local
  run without it skips.
- **AC-3 — Delivery:** Given a dedicated Agent without initial files and a recorded
  name, the production worker delivers a verification-only setup with a stable
  identity to setup-capable Compute for a candidate revision newer than the active
  one, anchors that revision at activation, and keeps resolving the delivery for
  its maintenance afterwards, while a revision admitted before any recorded write
  never gains one. Verify with `tests/integration/workspace-setup-worker.test.ts`
  against PostgreSQL.
- **AC-4 — Lifecycle:** Records merge idempotently per Agent and are removed with
  it. Verify with `tests/integration/postgres-workspace-setup.test.ts` on both
  state backends.
- **AC-5 — Migration:** The new table applies through the canonical migration
  command, the history manifest stays verifiable, and a database restored by
  `pg_dump`/`pg_restore` upgrades to and checks as completed. Verify with
  `pnpm db:migrate` on a fresh database, a database at the previous history head,
  and a logical restore: the catalog digests through 0163 and 0164 and their nine
  restore aliases each were measured on PostgreSQL 18.6 from the completed archive
  and restored canonical prefixes 51 and 63 through 161, each upgraded through the
  matching migration.

## Delivery and verification

Implemented in [PR #8890](https://github.com/openclaw/openclaw-enterprise/pull/8890)
together with this RFC. All five acceptance criteria have passing automated runs
(AC-2 including the pinned native runtime; AC-5 including logical-restore checks).
Kubernetes, SSH, and Docker surface the refusal with the same held
`WORKSPACE_SETUP_REFUSED` evidence; the SSH roster exemption and exit-2 chain are
conformance-covered, and Docker's conversion mirrors the lane-covered Kubernetes
evidence shape. AC-3's maintenance half is regression-tested at the resolver seam
that resolves revision inputs for both deployments and maintenance passes. Live OpenShell recreation and the `k3d-openclaw-workspace`
scenario remain unverified locally and ride CI; the scenario was checked against
the delivery change by source inspection.

## Rationale and alternatives

- **Refuse writes without a setup record** (the first #8890 approach, rejected in
  review): the record is optional initialization metadata, not a durability
  predicate — dedicated storage persists without it, so the refusal blocked
  supported writes and broke the registered native workspace scenario.
- **Store and re-deliver API-written bytes:** rebuilds the initial-files machinery
  around mutable live content and copies user content into OCC, widening the
  private-data surface the setup record deliberately avoids.
- **Observability only:** the loss would still be silent at startup; nothing would
  block the reseed or name the missing file when it matters.

## References

- [Agent workspace files flow](../../docs/flows/workspace-files.md)
- [Live file access](../../docs/reference/agents/workspace-files.md#live-file-access)
- [Workspace setup runner](../../apps/controller/src/drivers/compute/workspace-setup-runtime.ts)
- [Issue #8887: workspace files lost after Sandbox recreation](https://github.com/openclaw/openclaw-enterprise/issues/8887)
