---
status: Proposed
implementation_status: Implemented
author: EmilienM
---

# Proposal: Keep Agents running through schema migrations

- **ID:** RFC-20261221-migrations-keep-agents-running
- **Created:** 2026-12-21
- **Last updated:** 2026-12-21
- **Implementation:** In the same change as this RFC. See the [contributor rule](../../AGENTS.md#keep-agents-running-through-schema-migrations).
- **Implementation plan:** None. The change is a contributor rule.
- **Related:** [Upgrade interruptions (#8997)](https://github.com/openclaw/openclaw-enterprise/issues/8997), operation 2

<a id="problem-and-decision"></a>

## Summary

A schema migration must not need stopped Agents. The migration converts the
saved revisions and settings, or the new Worker retires an old workload at the
next deployment of its Agent. A migration that cannot do either needs explicit
human approval and a readiness guard that names each affected Agent before OCC
writers stop.

## Motivation

A migration can refuse to run while an Agent has an active revision. The
operator then stops the fleet before `migration check` and `preflight` can pass,
and before the control plane starts its own interruption. The Agents stay down
for the full maintenance window.

Two migrations on `main` do this. Their guards report `Stop Agent` for each
affected Agent:

- [`0147_retire_protected_revision_settings`](../../migrations/0147_retire_protected_revision_settings.sql)
  with `MIGRATION_LEGACY_PROXY_RETIREMENT_PENDING`.
- [`0154_shared_sandbox_network_policy`](../../migrations/0154_shared_sandbox_network_policy.sql)
  with `MIGRATION_SANDBOX_NETWORK_POLICY_PENDING`. One upgrade across this
  migration stopped 6 of 6 Agents for 6 minutes.

No later migration needs stopped Agents. No rule prevents the next one.

<a id="scope"></a>

## Goals

- A release does not need stopped Agents for its schema migration.
- An exception is a recorded human decision, and the operator learns about it
  before any stop.

## Non-goals

- Changes to migrations 0147 and 0154. An Installation created from `main`
  already has them.
- Zero interruption of the OCC API and Worker during the upgrade.
- Migrations that need other operator work, such as an IAM review. They are
  outside this rule.

<a id="design"></a>

## Proposal

The author of a migration owns the conversion. A migration that changes the
shape or the meaning of saved revisions uses one of these methods:

1. **Convert in the migration.** The migration rewrites the saved revisions and
   settings to the new shape. Migration 0153 does this for standalone Agent
   credentials ([#8865](https://github.com/openclaw/openclaw-enterprise/pull/8865)).
2. **Retire at the next deployment.** The migration keeps the old rows readable.
   The new Worker stops and cleans up an old workload when the Agent gets its
   next revision. The Worker already stops the predecessor of a Dedicated
   revision before it prepares the candidate.

Method 2 means that the new Worker can stop and clean up a workload of the
previous release. This is a narrow addition to the
[compatibility boundary](../../AGENTS.md#production-and-compatibility-boundary):
it covers a running Agent across one release, not older formats in general.

If neither method is possible, the author stops and asks for human approval.
An approved exception has all of these:

- The reason in the PR.
- A readiness guard that runs in read-only preflight, before OCC writers stop.
- One line for each affected Agent and action in the guard report. The existing
  [`requireMigrationReady`](../../scripts/migration-history-preflight.ts) and
  its blocker report do this.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

No changes.

## Simplifications

The rule adds no component. It removes an operator step from each future
upgrade: the fleet stop before `preflight`.

## Acceptance Criteria

- **AC-1 — Rule:** Given a contributor who adds a migration, when they read the
  repository instructions, then they find the rule, the two methods and the
  exception process. Verify by inspection of `AGENTS.md`.
- **AC-2 — No new exception:** Given `main`, when a reviewer searches the
  migrations for a guard that reports `stop`, then only 0147 and 0154 match.
  Verify with `grep -l "'stop'" migrations/*.sql`.

## Delivery and verification

1. This change adds the rule to `AGENTS.md`. Status: done.

AC-1 and AC-2 passed by inspection at the change that adds this RFC. No runtime
behavior changes, so no runtime test applies.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

- **Keep the current practice.** Each guard is correct for its migration. But
  the cost is a fleet stop for each such release, and the operator cannot
  select the time of each Agent's restart.
- **A check in CI.** A check can only match SQL text, and a guard can take many
  forms. Review against a written rule is more reliable.
- **Rework 0147 and 0154.** An Installation from `main` has them already, so
  the change would help no one.

## Unresolved questions

- The maintainers decide if the platform accepts this rule now, while
  `AGENTS.md` says that the platform has no production consumers yet.

## References

- [Migration readiness guards](../../scripts/migration-history.mjs)
- [Upgrade a production Installation](../../docs/guides/deploy/production-upgrade.md)
