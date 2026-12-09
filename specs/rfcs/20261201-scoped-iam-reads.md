---
status: Proposed
implementation_status: Not implemented
author: sjug
---

# Proposal: Scoped read-only native IAM loading

- **ID:** RFC-20261201-scoped-iam-reads
- **Created:** 2026-12-01
- **Last updated:** 2026-12-09
- **RFC PR:** [#7775](https://github.com/openclaw/openclaw-enterprise/pull/7775)
- **Related:** [#7774](https://github.com/openclaw/openclaw-enterprise/issues/7774) · [#7780](https://github.com/openclaw/openclaw-enterprise/pull/7780) · [#7762](https://github.com/openclaw/openclaw-enterprise/issues/7762) · [#7877](https://github.com/openclaw/openclaw-enterprise/pull/7877) · [RFC-0006](0006-basic-rbac/index.md) · [RFC-0040](0040-agent-chat-completions.md) · [IAM Driver Reference](../../docs/reference/drivers/iam.md)

<a id="problem-and-decision"></a>

## Summary

Replace full-installation 6-table IAM snapshots and full-inventory Agent scans on read-only identity lookup and authorization with exact-ID chat Agent lookup (`findAgentReference`), shared controller read units, and caller-scoped SQL CTEs on `NativeIAMStateStore`. This removes the `O(N_agents)` draft-Agent chat collapse while preserving strict next-request revocation, `#7877`'s single-load permission-advice behavior, and full-snapshot validation on writable transactions and grant-coverage checks.

## Motivation

_(Source line citations verified at `f2afc07ae4`.)_

Every read-only identity lookup and authorization check in `NativeIAMDriver` (`packages/iam/src/index.ts:1235,1262`) calls `loadNativeIAMState()`, running `readNativeIAMState` (`packages/occ/src/state/postgres-native-iam.ts:57-105`, via `postgres-state.ts:394-414`). That query aggregates all six IAM tables across the Installation via `jsonb_agg`, then decodes, validates, and deep-freezes the full policy in Node.js. Every short `POST /agents/:id/chat` turn (`apps/controller/src/index.ts:802-803`, `agent-chat.ts:161-170,296-328,430`) executes **4 full snapshots** and **2 full-inventory `listAgentReferences()` reads** (`postgres-agents.ts:424-435`, linearly scanned via `resolveAgentReference` in `agent-queries.ts:109,131`).

Each idle draft Agent adds rows to `occ.iam_identities` and `occ.agents`. At `5,101` stored Agents (`5,000` drafts + `101` active), default-limit (`500m / 512Mi`) live chat collapses from `30 RPS` (`100%`) to `<5 RPS` (`9.7%`), and `GET /namespaces`, `GET /namespaces/:id`, and `GET /namespaces/:id/agents/:agentId` climb to `85–136 ms` p50 ([#7774](https://github.com/openclaw/openclaw-enterprise/issues/7774)).

<a id="scope"></a>

## Goals

- **G-1:** Eliminate full-installation IAM JSON materialization/decoding and full-inventory `occ.agents` scans on read-only chat admission, periodic/final re-checks, and single-resource/list reads. _(Zero-migration v1 retains unindexed PostgreSQL scans over `occ.iam_access_bindings`—~`0.1 ms` per `1,000` bindings in unpublished local PG 18.6 runs—and `occ.iam_group_memberships` by `principal_id`, whose only index is `(group_id, principal_id)` at `packages/occ/src/state/postgres-schema.ts:1271`, scaling with `users × groups`; list routes also scale with returned rows.)_
- **G-2:** Preserve strict next-request revocation ([IAM Driver Reference](../../docs/reference/drivers/iam.md)), [RFC-0040](0040-agent-chat-completions.md) periodic/final stream revocation, hidden-resource `403`/`404` disclosure semantics, and identical decisions and audit evidence for valid policies.
- **G-3:** Avoid N+1 authorization queries on every per-row list-filtering loop in a read-only unit and on multi-decision permission-advice snapshots (`permission-advice.ts`) without overlapping `pg.Client` queries, while keeping single-Namespace lists bounded to their Namespace.
- **G-4:** Keep v1 **zero-migration**, leaving a clean path for an indexed follow-up when binding or membership cardinality grows.

## Non-goals

- Changing writable transaction IAM loading (`!context.readOnly` continues calling full `readNativeIAMState()` for full-Installation validation and own-write visibility).
- Scoping `coversIdentityAccess()` (`packages/iam/src/index.ts:1272-1281`): administrative service-key and account grant-coverage checks compare every effective grant across two identities and continue calling full `loadNativeIAMState()`.
- Replacing derived-hostname resolution in `apps/controller/src/http/native-admin.ts:992` (predicate over `resolveAgentReference`) or refactoring `listCredentialSources` (`packages/occ/src/credential-source-operations.ts`, which authorizes per row outside a single unit).
- Adding TTL-based or cross-request IAM caching, shipping a schema/index migration in v1, or changing non-PostgreSQL IAM Drivers, control-plane audit SQL, or Agent Gateway runtime CPU.

<a id="design"></a>

## Proposal

### 1. Exact-ID Chat Lookup and Shared Read-Unit Grouping (Phase 1)

On `main`, `PostgresPlatformState` runs `REPEATABLE READ READ ONLY` units (`mode: "read"` via `platformState.read()` at `packages/occ/src/state/postgres-state.ts:227,649`, and `mode: "read-context"` at `:228,405`) with a per-unit policy cache (`packages/occ/src/state/postgres-native-iam.ts:77-80`). PR [#7877](https://github.com/openclaw/openclaw-enterprise/pull/7877) (closing [#7762](https://github.com/openclaw/openclaw-enterprise/issues/7762)) added `OpenClawController.readSnapshot()` (`packages/occ/src/controller.ts:2148`, `packages/occ/src/controller-transactions.ts:106-111`), binding one `platformState.read()` unit in an `AsyncLocalStorage` (`readScope`) for `apps/controller/src/http/permission-advice.ts:213-222`.

Phase 1 adds exact-ID lookup for chat and extends that single `controller-transactions.ts` `AsyncLocalStorage` read unit into two separated controller entry points:

- **Exact-ID chat lookup:** Add `findAgentReference(agentId)` (`WHERE a.id = $1 AND n.deleted_at IS NULL`) in `packages/occ/src/state/postgres-agents.ts` and use it in `resolveAgentChat` (`packages/occ/src/agent-queries.ts:131`) instead of `resolveAgentReference`. (`native-admin.ts:992` stays on `resolveAgentReference`.)
- **Proposed `withReadContext()` (general read-unit helper, narrow scopes preserved):** Replaces `readScope` in `controller-transactions.ts` with a fail-closed read-unit scope used by each chat admission pass, each `25 s` / final re-check pass, and initial pure-DB read handlers (`listNamespaces`, `getNamespace`, `listAgents`, `getAgent`). Callers of `withReadContext()` do **not** enable `callerSlice`: point reads stay point-scoped and list routes stay `listDomain`-scoped.
  - Nested reads reuse the active unit; concurrent cold loads for the same scope key share/await one in-flight promise rather than racing multiple queries on one `pg.Client` (avoiding the concurrent `client.query()` deprecation warning emitted by pinned `pg 8.23.1` and scheduled for removal in `pg@9.0`).
  - The unit closes **before** upstream model or network waits; every periodic/final re-check opens a fresh unit.
  - Access against a closed read unit fails closed (`ScopeViolationError`); starting a write transaction inside an active read unit is rejected (`ScopeViolationError`).
- **Existing `readSnapshot()` (permission advice only):** Retained as a thin wrapper over `withReadContext()` that enables `callerSlice: true` exclusively for `apps/controller/src/http/permission-advice.ts`.
- **Audited-route note:** When durable request auditing is enabled (`requestAudit.requestAuditSink !== undefined`, `apps/controller/src/index.ts:806`), `preHandler` keeps early identity resolution for admitted-audit ordering. Under Phase 1 alone, audited short chat executes `3` snapshots instead of `2` and audited `GET` sees no reduction; Phase 2 replaces that lookup with a single-row identity query.

### 2. Scoped Read-Only Loaders on `NativeIAMStateStore` (Phase 2, Zero-Migration v1)

- **Canonical read-only contract:** Add two scoped read methods to `NativeIAMStateStore` (`packages/iam/src/index.ts:51-53`):
  - `loadNativeIAMIdentityLookupState(input: IdentityLookup): Promise<NativeIAMState>`
  - `loadNativeIAMAuthorizationState(scope: NativeIAMAuthorizationScope): Promise<NativeIAMState>`
    _(Production has one store—`PostgresPlatformState`—plus `apps/controller/src/route-generation-app.ts:29-33` and in-memory test stores; exporting `inMemoryNativeIAMStateStore()` keeps the contract strict without silent production fallbacks.)_
- **Scope propagation (`AsyncLocalStorage`):** Because `IAMDriver.authorize(request)` takes no scope argument, controller list loops and `readSnapshot()` set exported ambient `AsyncLocalStorage` hints (`withNativeIAMListDomain`, `withNativeIAMCallerSlice`) that `NativeIAMDriver.authorize()` reads to populate `NativeIAMAuthorizationScope`; non-native `IAMDriver` implementations ignore them (no `IAMDriver` interface change).
- **Read-only guard & full-snapshot exceptions:** `PostgresPlatformState` runs scoped SQL **only when `context.readOnly === true`**. Writable transactions (`!context.readOnly`) and `coversIdentityAccess()` continue calling full `loadNativeIAMState()`.
- **Required policy closure (single atomic SQL CTE):**
  - _Identity lookup:_ Loads only matching `occ.iam_identities` rows (preserving ambiguity detection).
  - _Point authorization (default inside `withReadContext()` and standalone reads):_ One CTE (`target_identity`, `target_memberships`, `target_groups`, `target_bindings`, `target_roles`, `target_restrictions`) loads the caller identity, all caller memberships (without Namespace prefilter so malformed cross-Namespace caller memberships fail closed) and their groups, matching bindings (`b.namespace_id IS NULL OR b.namespace_id = $namespaceId`, and exact/Namespace/Installation or `parentAgentId` target), referenced roles, and restrictions matching `r.action = $action AND r.resource_kind = $kind AND (r.namespace_id IS NULL OR r.namespace_id = $namespaceId) AND (r.resource_id IS NULL OR r.resource_id = $id)` (`restrictionMatches`, `packages/iam/src/index.ts:906-914`).
  - _List-domain batching (`listDomain: "namespace" | "installation"`):_ Covers **every per-row authorization filter loop in a read-only unit**: `readableListRows` (Agents, presets, service accounts at `packages/occ/src/controller-authority.ts:232`), `listAgentRevisions`, plugin discovery (`packages/occ/src/plugin-discovery.ts`), `listNamespaces`, and `deployment-inventory.ts`. Single-Namespace loops use `"namespace"` and filter both bindings and restrictions by `(namespace_id IS NULL OR namespace_id = $namespaceId)` plus `r.action = $action AND r.resource_kind = $kind`, keeping returned IAM rows independent of unrelated Namespaces. Cross-Namespace loops (`listNamespaces`, `deployment-inventory.ts`) use `"installation"` (one CTE per `(principalId, action, resourceKind)`).
  - _Multi-decision advisory snapshots (`callerSlice: true`, `readSnapshot()` only):_ Loads the caller identity, memberships, groups, all caller bindings, referenced roles, and **all rows of `occ.iam_restrictions`** (unfiltered, since restrictions are not principal-keyed and probes span arbitrary `(action, resourceKind)` pairs). Shares one CTE across all concurrent `Promise.all` probes in `permission-advice.ts`, preserving `#7877`'s `<= 3` policy-load bound while scaling `O(caller_bindings + installation_restrictions)`.
- **Zero-migration SQL form:** v1 keeps `OR` in `target_bindings` (`identity_subject_id IN (...) OR group_subject_id IN (...)`). Unpublished local PG 18.6 benchmarks (`10k–100k` bindings) showed `UNION ALL` without indexes is `11–40%` slower than `OR`, while `UNION ALL` plus four binding indexes sped up `100k` sparse point lookups `40x` (`22.65 -> 0.57 ms`). That migration—plus an `occ.iam_group_memberships (principal_id)` index—is deferred to a follow-up PR.

### 3. Validation Boundary and Database Constraints

Today, startup and `readNativeIAMState` validate every persisted IAM row in the Installation via `validateIAMState(state, true)` (`packages/occ/src/state/postgres-native-iam.ts`), checking both Installation completeness (at least one Principal, Role, and AccessBinding) and invariants that PostgreSQL constraints do **not** currently enforce:

- **Application-only persisted invariants:** PostgreSQL `CHECK` constraints validate restriction `action`, `resource_kind`, `effect = 'deny'`, and `resource_id` format (`packages/occ/src/state/postgres-schema.ts:1323-1336`), **not** restriction scope-to-kind consistency (e.g., an `installation` restriction with a non-null `namespace_id`, checked only in `validateIAMState` at `postgres-native-iam.ts:383-387`). Similarly, `iam_roles.permissions` JSONB entries, binding `resource_kind`/scope pairs and cross-table Namespace agreement (`:361-371`), and cross-Namespace membership checks (`:335-336`) are application-only—several are cross-row rules a `CHECK` constraint alone cannot express.

This proposal explicitly narrows read-only identity-lookup and authorization validation to the **loaded slice** while preserving completeness:

- **Completeness probes:** Scoped SQL appends `EXISTS (SELECT 1 FROM occ.iam_identities WHERE kind = 'principal')`, `EXISTS (SELECT 1 FROM occ.iam_roles)`, and `EXISTS (SELECT 1 FROM occ.iam_access_bindings)`, failing closed (`PersistedStateInvalidError`) if any is false, then validates the decoded slice with `requireComplete = false`.
- **Per-mode boundary:**
  - _Point:_ validates only the caller's identity, all caller memberships/groups, in-scope bindings, referenced roles, and matching restrictions. Unrelated principals' rows, the caller's bindings on other resources or Namespaces, and non-matching restrictions—including a malformed restriction that does not match the scoped query (such as an `installation` restriction carrying a non-null `namespace_id` on a point read where `$namespaceId` is null)—are not loaded and therefore do not fail closed on that point read, unlike current full-state validation.
  - _`listDomain`:_ validates all caller bindings/roles and `(action, resourceKind)` restrictions within the requested Namespace (`"namespace"`) or across the Installation (`"installation"`).
  - _`callerSlice`:_ validates all caller bindings/roles and all Installation restrictions.
  - _Full-snapshot paths retained:_ startup, writable transactions (`!context.readOnly`), and `coversIdentityAccess()` continue loading and validating the full Installation snapshot.
- **Schema hardening decision:** Whether v1 explicitly permits this narrowed read-only denial boundary (with DB `CHECK` constraints for single-row rules like `iam_roles.permissions` and `iam_restrictions`/`iam_access_bindings` scope-to-kind consistency—plus triggers/composite FKs for cross-row rules—as a follow-up) or requires schema constraints as a v1 prerequisite is an explicit maintainer decision (Unresolved question 4).

## Interface changes

### APIs

No changes.

### IAM

Updates [IAM Driver Reference](../../docs/reference/drivers/iam.md) (_Native IAM behavior_, lines 183–195):

- **Current text:** _"Native IAM loads stored policy for each lookup and decision. It can reuse the validated index for an immutable PostgreSQL State snapshot within one unit of work. Later units see committed changes, including revocations, without a restart. ... Lookup returns `undefined` for invalid scope or policy and for absent or ambiguous matches. Authorization denies invalid requests or policy, unknown identities, cross-Namespace use of scoped identities and missing grants. Storage errors propagate."_
- **Proposed update:** State that on **read-only** PostgreSQL units, identity lookup and authorization load and validate only the caller's scoped IAM policy slice per distinct lookup or authorization domain (caching and deduplicating concurrent loads within that unit), while grant-coverage checks (`coversIdentityAccess`) and **writable** transactions load and validate the full Installation snapshot; invalid policy within the loaded slice still fails closed.

### Database entities

No changes in v1 unless maintainers require schema hardening upfront (Unresolved question 4). Follow-up PRs may add `CHECK` / cross-row constraints and indexes on `occ.iam_access_bindings` and `occ.iam_group_memberships (principal_id)`.

### Driver contracts

New scoped read methods and authorization scope on `NativeIAMStateStore` (`packages/iam/src/index.ts`), plus exported helpers on `@openclaw-enterprise/iam` (`inMemoryNativeIAMStateStore`, `withNativeIAMListDomain`, `withNativeIAMCallerSlice`):

```ts
export interface NativeIAMAuthorizationScope {
  readonly principalId: string;
  readonly action: PermissionAction;
  readonly resourceKind: ResourceKind;
  readonly namespaceId?: string;
  readonly resourceId?: string;
  readonly parentAgentId?: string;
  readonly listDomain?: "namespace" | "installation";
  readonly callerSlice?: boolean;
}

export interface NativeIAMStateStore {
  loadNativeIAMState(): Promise<NativeIAMState>;
  loadNativeIAMIdentityLookupState(input: IdentityLookup): Promise<NativeIAMState>;
  loadNativeIAMAuthorizationState(scope: NativeIAMAuthorizationScope): Promise<NativeIAMState>;
}
```

## Simplifications

- **Scope only `iam_identities`:** Rejected because validation requires membership principals and binding subjects in `identities`, leaving bindings and roles `O(N_fleet)`.
- **No infrastructure simplifications.**

## Acceptance Criteria

- **AC-1 — Equivalence & Scope Isolation (G-2, G-3):** On migrated PG 18 with human/service principals, groups, memberships, bindings, and deny-wins restrictions, all scoped modes (point, `listDomain: "namespace"`, `listDomain: "installation"`, `callerSlice`) match full `loadNativeIAMState()` bit-for-bit on `AuthorizationDecision` and audit evidence, executing one CTE per distinct domain (`pool.max = 1`), keeping `withReadContext()` point reads resource-narrowed, and excluding unrelated-Namespace rows on single-Namespace `listDomain`. **Verify with:** `tests/integration/postgres-scoped-iam.test.ts`.
- **AC-2 — Own-Write Visibility & Live Revocation (G-2):** Inside `state.transact`, binding changes take effect immediately. On active `>60 s` SSE chat streams (`HTTP 200`), revoking `operate`, revoking all grants, adding a deny restriction, or revoking the Service API Key ends the stream on the `25 s` re-check without `[DONE]`, and the next request returns `403`/`404`/`401`. **Verify with:** real-PG own-write and HTTP SSE revocation tests (periodic-tick, final-check, disablement, revision-pinning).
- **AC-3 — Validation Boundary & Completeness (§3):** Corrupt rows in the loaded slice and emptied core tables (`has_principal`/`has_role`/`has_binding`) fail closed (`PersistedStateInvalidError`) across all scoped modes; unloaded out-of-scope corrupt rows succeed on read-only paths that omit them while failing closed in `state.transact`. **Verify with:** `tests/integration/postgres-scoped-iam.test.ts`.
- **AC-4 — Inventory-Independent Read Cost (G-1, G-3):** Seeding `N` vs. `10N` draft Agents produces zero `readNativeIAMState` calls and identical statement and row counts for chat and `GET /namespaces/:id/agents/:agentId`; seeding unrelated Namespaces and restrictions keeps single-Namespace `listDomain` IAM row counts constant. **Verify with:** deterministic PG scaling tests (`pool.max = 1`).
- **AC-5 — Pre-Merge HTTP, Lifetime & Concurrency Coverage:** Before merging, pass real-PG HTTP tests for chat, allowed/denied `GET`s, durable audit ON/OFF, `tests/integration/postgres-permission-advice.test.ts` under `NODE_OPTIONS=--throw-deprecation` on pinned `pg 8.23.1` (catching the `pg@9.0` concurrent-query warning), closed-unit and mutation-in-read-unit `ScopeViolationError` rejection, statement-count guards for every read-only list route (`listNamespaces`, `readableListRows`, `listAgentRevisions`, deployment inventory, plugin discovery), and [IAM Driver Reference](../../docs/reference/drivers/iam.md) updates.

## Delivery and verification

1. **RFC review (this PR):** Align on `NativeIAMStateStore` contract shape (`listDomain` and `callerSlice`), read-unit deduplication, validation boundary, and delivery split.
2. **Implementation plan (`specs/plans/20261201-scoped-iam-reads.md`):** Once maintainers approve this RFC, add a companion implementation plan linking AC-1..AC-5 before merging production code.
3. **Companion Draft PR ([#7780](https://github.com/openclaw/openclaw-enterprise/pull/7780)):** Prototypes Phase 1 (`withReadContext`, `findAgentReference`) and Phase 2 (scoped read-only CTEs with `listDomain` and `callerSlice`, AC-1, AC-3, AC-4, and final-check SSE revocation); remaining AC-2 periodic/service-key/disablement/revision-pinning HTTP tests and CI `--throw-deprecation` enforcement for `postgres-permission-advice.test.ts` remain tracked as pre-merge items.
4. **Follow-Up PRs:** DB constraint hardening (unless required upfront under Unresolved question 4); paired `UNION ALL` + binding/membership index migration for high cardinality.

### Prototype Benchmark Summary

_Unmerged prototype on `8054a13c7` (`5,101` stored Agents = `5,000` drafts + `101` active, PG 18.6, `audit=false`; published cluster tables in [#7774](https://github.com/openclaw/openclaw-enterprise/issues/7774)):_

- **Matched `10 RPS` (`4 CPU / 2 GiB`):** API CPU `91.1 -> 44.5 -> 7.3 ms/turn` (`12.5x`), PG CPU `180.4 -> 90.7 -> 14.5 ms/turn` (`12.5x`), V8 GC `3.99 -> 1.75 -> 0.08 ms/turn` (`48.7x`), IAM SQL exec `211.9 s -> 103.8 s -> 0.467 s` (`453.9x`), `occ.agents` rows `13,772,700 -> 2,700` (`5,101x`).
- **Default `500m / 512Mi`:** Baseline failed `5 RPS` (`9.7%`); Phase 1 passed `5 RPS`, failed `10 RPS` (`29.2%`); Phase 2 passed `30 RPS` (`100%`, `p99 940 ms`) before Agent Gateway saturated.
- **`GET` reads & live revocation:** `GET /namespaces`, `GET /namespaces/:id`, and `GET /namespaces/:id/agents/:agentId` improved `10.9–15.0x` (`85–136 -> 5.7–12.4 ms`); `25 s` SSE revocations passed `8/8` (`0` `[DONE]`, follow-up `403`/`404`/`401`). _(An unpublished local run of listing `1,000` Agents also improved `3.7x`, `193.6 -> 52.9 ms`.)_

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

1. **TTL-based in-memory IAM cache:** Rejected — violates next-request revocation ([IAM Driver Reference](../../docs/reference/drivers/iam.md)) and [RFC-0040](0040-agent-chat-completions.md).
2. **Global transactionally versioned snapshot cache:** Invalidates on every Agent create/delete (each writes `occ.iam_identities`), collapsing back to `O(N_fleet)` `jsonb_agg` under churn.
3. **Caller-wide slice on all reads:** In unpublished local PG 18.6 benchmarks on dense callers, dropping Namespace/resource filters slowed point SQL `5–6x` before Node.js decode/freeze. Point reads inside `withReadContext()` stay Namespace/resource-scoped; `callerSlice: true` is reserved for heterogeneous multi-decision snapshots (`readSnapshot()`).

## Unresolved questions

1. **Canonical required methods vs. in-memory fallback (Maintainers):** Should `loadNativeIAMIdentityLookupState` and `loadNativeIAMAuthorizationState` be required on `NativeIAMStateStore` (with exported `inMemoryNativeIAMStateStore()`), or optional strictly for in-memory stores?
2. **Explicit batch API vs. exported scope-flag helpers (Maintainers):** Should list filtering (`withNativeIAMListDomain`) and multi-decision advice snapshots (`withNativeIAMCallerSlice` via `readSnapshot()`) use an explicit `IAMDriver` batch/multi-action method instead of exported AsyncLocalStorage scope flags?
3. **Phase 1 standalone PR vs. combined PR (Maintainers):** With `#7877` merged and Phase 1 alone offering limited benefit when durable audit is enabled (`3` snapshots on chat, `0` reduction on `GET`), should remaining Phase 1 work and Phase 2 land together as drafted in `#7780`?
4. **Schema constraint hardening timing vs. v1 validation boundary (Maintainers):** Must PostgreSQL constraints covering application-only invariants (`iam_roles.permissions`, `iam_restrictions` and `iam_access_bindings` scope-to-kind rules, and cross-table Namespace/membership consistency) land as a v1 prerequisite before merging Phase 2, or does v1 explicitly permit the narrowed read-only denial boundary with schema hardening as a follow-up?

## References

- [IAM Driver Reference](../../docs/reference/drivers/iam.md)
- [RFC-0006: Basic RBAC](0006-basic-rbac/index.md)
- [RFC-0040: Agent Chat Completions](0040-agent-chat-completions.md)
- [#7774 — Draft-Agent IAM scaling issue](https://github.com/openclaw/openclaw-enterprise/issues/7774)
- [#7877 — Shared IAM read in permission advice](https://github.com/openclaw/openclaw-enterprise/pull/7877)
