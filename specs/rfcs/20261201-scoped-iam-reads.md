---
status: Proposed
implementation_status: Not implemented
author: sjug
---

# Proposal: Scoped read-only native IAM loading

- **ID:** RFC-20261201-scoped-iam-reads
- **Created:** 2026-12-01
- **Last updated:** 2026-12-01
- **RFC PR:** _(pending submission)_
- **Related:** [#7774](https://github.com/openclaw/openclaw-enterprise/issues/7774) · [#7762](https://github.com/openclaw/openclaw-enterprise/issues/7762) · [RFC-0006](0006-basic-rbac/index.md) · [RFC-0040](0040-agent-chat-completions.md) · [IAM Driver Reference](../../docs/reference/drivers/iam.md)

<a id="problem-and-decision"></a>

## Summary

Replace full-installation 6-table IAM snapshots and full-inventory Agent reference scans on read-only paths with exact-ID Agent lookup (`findAgentReference`), shared controller read units, and caller-scoped SQL CTEs on `NativeIAMStateStore`. This removes the `O(N_agents)` draft-Agent chat collapse while preserving strict next-request revocation and full-snapshot validation on writable transactions.

## Motivation

Every read-only identity lookup and authorization check in `NativeIAMDriver` (`packages/iam/src/index.ts:1214-1260`) calls `NativeIAMStateStore.loadNativeIAMState()`, which runs `readNativeIAMState` (`packages/occ/src/state/postgres-state.ts:1668,1693-1712`). That query aggregates all six IAM tables across the entire Installation via `jsonb_agg`, then decodes, validates, and deep-freezes the full policy in Node.js. On every short `POST /agents/:id/chat` turn (`apps/controller/src/http/agent-chat.ts:75-77,180-207,300`), the API executes **4 full snapshots** and **2 full-inventory `listAgentReferences()` reads** (`packages/occ/src/state/postgres-state.ts:4162`, scanned linearly in `packages/occ/src/agent-queries.ts:108`).

Each Agent—including idle, never-deployed draft Agents—adds rows to `occ.iam_identities` and `occ.agents`. With 5,000 zero-pod draft Agents alongside 100 active Embedded Agents (5,101 total stored Agents), default-limit (`500m / 512Mi`) live chat collapses from `30 RPS` (`100%`) to `<5 RPS` (`9.7%`), and `GET /namespaces`, `GET /namespaces/:id`, and `GET /namespaces/:id/agents/:agentId` climb to `85–100 ms` p50.

<a id="scope"></a>

## Goals

- **G-1:** Eliminate full-installation IAM JSON materialization/decoding and full-inventory `occ.agents` scans on read-only chat admission, periodic/final re-checks, and single-resource/list reads. _(Note: zero-migration v1 retains an unindexed PostgreSQL scan over `occ.iam_access_bindings`—roughly `0.1 ms` per `1,000` bindings—and list routes naturally scale with returned rows.)_
- **G-2:** Preserve strict next-request revocation ([IAM Driver Reference](../../docs/reference/drivers/iam.md)), [RFC-0040](0040-agent-chat-completions.md) periodic/final stream revocation, hidden-resource `403`/`404` disclosure semantics, and identical decisions and audit evidence for valid policies.
- **G-3:** Avoid N+1 authorization queries on list-filtering endpoints (`listNamespaces`, `listAgents`, `listAgentRevisions`) by loading each distinct `(principalId, action, resourceKind)` domain once per read unit.
- **G-4:** Keep v1 **zero-migration**, while leaving a clean path for an indexed `UNION ALL` follow-up when `occ.iam_access_bindings` grows into tens of thousands of rows.

## Non-goals

- Changing writable transaction IAM loading (`!context.readOnly` continues calling full `readNativeIAMState()` for Installation-wide write validation and immediate own-write visibility).
- Adding TTL-based or cross-request IAM caching.
- Shipping a schema/index migration in v1 (deferred to a separate benchmarked follow-up).
- Changing non-PostgreSQL custom IAM Drivers, control-plane audit SQL (`OCC_CONTROL_PLANE_AUDIT_ENABLED=true`), or Agent Gateway runtime CPU.

<a id="design"></a>

## Proposal

### 1. Exact-ID Agent Lookup and Shared Read-Unit Grouping (Phase 1)

`PostgresPlatformState` already provides a read-only unit of work (`mode: "read-context"`, `packages/occ/src/state/postgres-state.ts:306-315`) with a per-unit policy cache (`:1680`). Issue [#7762](https://github.com/openclaw/openclaw-enterprise/issues/7762) proposes grouping concurrent permission probes on `GET /namespaces/{namespaceId}/agents/{agentId}/permissions` into one such read unit.

Phase 1 generalizes that **same controller-owned read-unit helper** rather than introducing a second mechanism:

- **Exact-ID Agent lookup:** Add `findAgentReference(agentId)` (`WHERE a.id = $1 AND n.deleted_at IS NULL`) to replace `listAgentReferences()` linear scans in `packages/occ/src/agent-queries.ts:108`.
- **Controller read-unit grouping & lifetime rules:** Wrap each chat admission pass, each `25 s` / final re-check pass, and initial pure-DB read handlers (`listNamespaces`, `getNamespace`, `listAgents`, `getAgent`) in one controller-owned read unit:
  - Nested reads reuse the active unit; concurrent cold loads inside one unit (such as `#7762`'s `Promise.all`) must share/await one in-flight load promise rather than racing multiple queries.
  - The unit always closes **before** upstream model or network waits; every periodic/final re-check opens a fresh read unit.
  - Access against a closed read unit fails closed; mutations inside a read unit are rejected.
- **Audited-route note:** When durable request auditing is enabled (`routeAuditSink !== undefined`), `preHandler` keeps early identity resolution to preserve admitted-audit ordering. Under Phase 1 alone, audited short chat executes `3` snapshots instead of `2` and audited `GET` sees no snapshot reduction; Phase 2 replaces that lookup with a single-row PK query.

### 2. Scoped Read-Only Loaders on `NativeIAMStateStore` (Phase 2, Zero-Migration v1)

- **Canonical read-only contract:** Add two scoped read methods to `NativeIAMStateStore` (`packages/iam/src/index.ts`):
  - `loadNativeIAMIdentityLookupState(input: IdentityLookup): Promise<NativeIAMState>`
  - `loadNativeIAMAuthorizationState(scope: NativeIAMAuthorizationScope): Promise<NativeIAMState>`
    _(There is one production store—`PostgresPlatformState`—plus `route-generation-app.ts:30` and ~60 in-memory test stores. Rather than keeping silent backward-compatibility fallbacks, we should either implement both methods across test helpers or scope fallback strictly to in-memory stores that already hold full policy in RAM; see Unresolved questions.)_
- **Read-only guard:** `PostgresPlatformState` executes scoped SQL **only when `context.readOnly === true`**. Writable transactions (`!context.readOnly`) delegate to full `readNativeIAMState()`.
- **Required policy closure (single atomic SQL CTE):**
  - _Identity lookup:_ Loads only matching `occ.iam_identities` rows (keeping ambiguity detection intact).
  - _Authorization:_ One atomic CTE (`target_identity`, `target_memberships`, `target_groups`, `target_bindings`, `target_roles`, `target_restrictions`) loads the caller identity, all caller group memberships (without Namespace prefilter so malformed cross-Namespace memberships fail closed) and their groups, applicable bindings (exact, Namespace, Installation, and parent-Agent grants where applicable), referenced roles, and applicable restrictions.
  - _List-domain batching:_ When filtering lists, the store loads one broader domain slice per distinct `(principalId, action, resourceKind)` within the read unit and caches it for the unit's lifetime. Note that `listAgents` authorizes its Namespace before filtering Agents, so it executes one load per distinct domain within the read unit.
  - _Multi-decision advisory routes (`#7762`):_ `GET /namespaces/{namespaceId}/agents/{agentId}/permissions` probes nine distinct `(action, resourceKind)` pairs. Under per-action scoping it would execute up to nine small scoped queries inside one read unit instead of one full snapshot—a large win at 5,000 Agents, though potentially slower at 50 Agents unless a caller-slice/multi-action scope is also supported.
- **Zero-migration SQL form:** v1 keeps the `OR` predicate in `target_bindings` (`identity_subject_id IN (...) OR group_subject_id IN (...)`). Local PostgreSQL 18.6 benchmarks on `10k–100k` bindings showed `UNION ALL` _without_ indexes is `11–40%` slower in execution than `OR` due to double sequential scans, whereas pairing `UNION ALL` with four single-column/partial indexes (`iam_access_bindings` enforces `num_nonnulls(identity_subject_id, group_subject_id) = 1` via `iam_access_bindings_one_subject`) sped up `100k` sparse point lookups `40x` end-to-end (`22.65 -> 0.57 ms`, `173x` exec). That migration is deferred to a dedicated follow-up PR.

### 3. Validation Boundary and Database Constraints

`AGENTS.md` prefers enforcing persisted-data invariants via PostgreSQL constraints rather than repeating them in application code. Today, `readNativeIAMState` validates every persisted row in the Installation on every read, catching malformed data that PostgreSQL does not yet reject (notably malformed `iam_roles.permissions` JSONB entries).

This proposal explicitly narrows read-only application validation to the **caller's loaded policy closure**:

- Any corrupt row inside the caller's loaded slice (including malformed cross-Namespace group memberships owned by the caller) fails closed (`PersistedStateInvalidError`).
- Corrupt rows belonging only to unrelated principals—or to another Namespace on a point read—are not loaded on read-only point paths; writable transactions (`!context.readOnly`) continue loading and validating the full snapshot.
- **Recommended companion hardening:** Move remaining application-only persisted-policy invariants (starting with `iam_roles.permissions` validation) into PostgreSQL `CHECK` constraints so invalid rows cannot be persisted in the first place.

## Interface changes

### APIs

No changes.

### IAM

Updates [IAM Driver Reference](../../docs/reference/drivers/iam.md) (_Native IAM behavior_, lines 94–101):

- **Current text:** _"The native Driver reads controller-owned IAM state once per PostgreSQL State unit of work, such as one list request, and validates and indexes it once there; a lookup or decision outside a unit opens its own. ... Lookup returns no identity for an absent or ambiguous match, invalid scope, or invalid policy. Authorization denies invalid requests or policy..."_
- **Proposed replacement:** State that on **read-only** PostgreSQL units, the native Driver loads and validates only the caller's scoped IAM policy slice per distinct lookup/authorization domain (and caches it within the unit), while **writable** transactions load and validate the full Installation snapshot; invalid policy within the loaded slice still fails closed.

### Database entities

No changes in v1 (zero-migration). Follow-up PRs may add `CHECK` constraints for `iam_roles.permissions` and non-unique btree/partial indexes for high binding cardinality.

### Driver contracts

New scoped read methods on `NativeIAMStateStore` (`packages/iam/src/index.ts`):

```ts
export interface NativeIAMAuthorizationScope {
  readonly principalId: string;
  readonly action: PermissionAction;
  readonly resourceKind: ResourceKind;
  readonly namespaceId?: string;
  readonly resourceId?: string;
  readonly parentAgentId?: string;
  readonly listDomain?: boolean;
}

export interface NativeIAMStateStore {
  loadNativeIAMState(): Promise<NativeIAMState>;
  loadNativeIAMIdentityLookupState(input: IdentityLookup): Promise<NativeIAMState>;
  loadNativeIAMAuthorizationState(scope: NativeIAMAuthorizationScope): Promise<NativeIAMState>;
}
```

## Simplifications

- **Scope only `iam_identities` (keeping the caller plus any identities referenced by memberships/bindings, while still loading the other 5 tables in full):** Current policy validation requires membership principals and identity-binding subjects to exist in the loaded identity collection, so an identity-only optimization cannot drop referenced identities—it can only filter out unreferenced draft identities. That fixes draft-Agent bloat, but leaves binding and role growth `O(N_fleet)` once Agents are actively bound. Scoping all six collections once solves both.
- **No infrastructure simplifications.**

## Acceptance Criteria

- **AC-1 — Point & List Valid-Policy Equivalence (G-2, G-3):** Given a migrated PostgreSQL 18 database with human principals, Installation/Namespace service principals, groups, memberships, exact/Namespace/Installation bindings, and deny-wins restrictions, scoped loaders produce bit-for-bit identical `AuthorizationDecision` and audit evidence to full `loadNativeIAMState()`, executing one scoped CTE per distinct authorization domain within a read unit (`pool.max = 1`). **Verify with:** real-PostgreSQL differential integration test (`tests/integration/postgres-scoped-iam.test.ts`).
- **AC-2 — Own-Write Visibility & Live Revocation (G-2):** Inside `state.transact`, binding deletes/grants take effect immediately. On active `>60 s` SSE chat streams (`HTTP 200`), revoking `operate`, revoking all grants, adding a deny-wins restriction, or revoking the Service API Key terminates the stream on the `25 s` re-check without `[DONE]`, and the subsequent request returns `403`/`404`/`401`. **Verify with:** real-PostgreSQL own-write test and HTTP SSE revocation integration test (plus periodic-tick, final-check, principal-disablement, and revision-pinning coverage).
- **AC-3 — Scoped Read-Only Validation Boundary (§3):** Corrupt rows in the caller's loaded slice fail closed (`PersistedStateInvalidError`) on read-only authz; unrelated-principal corrupt rows succeed on read-only authz while failing closed in `state.transact`. **Verify with:** corruption-boundary cases in `tests/integration/postgres-scoped-iam.test.ts`.
- **AC-4 — Deterministic Inventory-Independent Read Cost (G-1):** Seeding `N` vs. `10N` unrelated draft Agents produces zero full-installation `readNativeIAMState` calls, identical statement counts, and identical returned row counts for a chat admission/re-check pass and `GET /namespaces/:id/agents/:agentId`. **Verify with:** deterministic real-PostgreSQL scaling test (`pool.max = 1`).
- **AC-5 — Pre-Merge HTTP & Concurrency Coverage:** Before merging implementation PRs, add real-PostgreSQL HTTP tests for chat, allowed/denied `GET`s, durable audit ON/OFF, concurrent `Promise.all` deduplication (`#7762`), closed-context rejection, and per-list-route statement-count guards, plus [IAM Driver Reference](../../docs/reference/drivers/iam.md) updates.

## Delivery and verification

1. **RFC review (this PR):** Align on `NativeIAMStateStore` contract shape, read-unit deduplication, validation boundary, and multi-decision advisory routes.
2. **Implementation PR(s):** Land Phase 1 (generalized read-unit grouping + `findAgentReference`) and Phase 2 (zero-migration scoped read-only CTEs) with AC-1..AC-5 tests.
3. **Optional Follow-Up PRs:** `iam_roles.permissions` DB `CHECK` constraint; paired `UNION ALL` + 4-index migration for high binding cardinality.

### Prototype Benchmark Summary

_Measurements come from an unmerged prototype built on `8054a13c7` (`5,000` zero-pod drafts + `100` active Embedded Agents + `1` baseline Agent = `5,101` stored Agents, PG 18.6, `audit=false`, sampled Prometheus `[12m]` CPU/GC estimates; note the repeated 10 RPS baseline API estimate spans two counter samples over ~24 s):_

- **Matched `10 RPS` (`4 CPU / 2 GiB`):** Sampled API CPU `91.1 -> 44.5 -> 7.3 ms/turn` (`12.5x`, compared to `10.6 ms/turn` for baseline at `101` Agents), sampled PG CPU `180.4 -> 90.7 -> 14.5 ms/turn` (`12.5x`), sampled V8 GC `3.99 -> 1.75 -> 0.08 ms/turn` (`48.7x`), total IAM SQL exec `211.9 s -> 103.8 s -> 0.467 s` (`453.9x`, excl. planning), `occ.agents` rows returned `13,772,700 -> 2,700` (`5,101x`).
- **Default `500m / 512Mi`:** Baseline failed `5 RPS` (`9.7%`); Phase 1 passed `5 RPS` (`p99 1,985 ms`), failed `10 RPS` (`29.2%`); Phase 2 passed `30 RPS` (`100%`, `p99 940 ms`). Above `30 RPS`, a remaining Agent Gateway bottleneck took over before API/PG IAM reads saturated.
- **Measured `GET` reads & live revocation:** `GET /namespaces`, `GET /namespaces/:id`, and `GET /namespaces/:id/agents/:agentId` improved `10.9–15.0x` (`85–136 -> 5.7–12.4 ms`); listing `1,000` Agents improved `3.7x` (`193.6 -> 52.9 ms`). Live `25 s` SSE revocations passed `8/8` (`19.7–20.5 s` after revoke, `0` `[DONE]`; follow-up requests returned `403`/`404`/`401`).

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

1. **TTL-based in-memory IAM cache:** Rejected — violates documented next-request revocation ([IAM Driver Reference](../../docs/reference/drivers/iam.md)) and [RFC-0040](0040-agent-chat-completions.md).
2. **Global transactionally versioned snapshot cache:** Invalidates on every Agent create/delete (each writes to `occ.iam_identities`), collapsing back to `O(N_fleet)` `jsonb_agg` under Agent churn.
3. **Caller-wide slice (dropping Namespace/resource filters on point reads):** In local PG 18.6 SQL benchmarks on dense callers, loading all of a caller's bindings across Namespaces slowed point SQL execution `5–6x` before Node.js decode/freeze.

## Unresolved questions

1. **Canonical required methods vs. in-memory test store fallback (Maintainers):** Should `loadNativeIAMIdentityLookupState` and `loadNativeIAMAuthorizationState` be required on `NativeIAMStateStore` (updating the ~60 test stores via a shared helper), or optional strictly for in-memory stores?
2. **Explicit batch API vs. read-unit list-domain hint (Maintainers):** Should list filtering and multi-decision routes (`#7762`) use an explicit `IAMDriver` batch/multi-action method instead of a read-unit scope flag?
3. **Phase 1 standalone PR vs. combined PR (Maintainers):** With `#7762` already queued and Phase 1 offering limited benefit when durable audit is enabled (`3` snapshots on chat, `0` reduction on `GET`), should Phase 1 and Phase 2 land together?

## References

- [IAM Driver Reference](../../docs/reference/drivers/iam.md)
- [RFC-0006: Basic RBAC](0006-basic-rbac/index.md)
- [RFC-0040: Agent Chat Completions](0040-agent-chat-completions.md)
- `packages/iam/src/index.ts`
- `packages/occ/src/state/postgres-state.ts`
- `packages/occ/src/agent-queries.ts`
- `apps/controller/src/http/agent-chat.ts`
