---
created: 2026-12-01
updated: 2026-12-02
last_updated_session: 01a22fd5-0c0b-7d10-88d9-77d7d2be64d3
---

# Platform Driver uninstall flow

## Overview

An Installation administrator uninstalls a Platform Driver through OpenClaw Control Plane (OCC). The API
blocks new dependencies; the worker cleans dependent revisions before the
Driver's Namespace dependencies. This flow ends at the persisted `uninstalled`
record. The [reference](../reference/drivers/platform.md#uninstall) owns the
operator contract and configuration-removal procedure.

## Entry Points

- Trigger: `POST /platform-drivers/{driverId}/uninstall`.
- Source: `packages/occ/src/platform-uninstall.ts:createPlatformUninstallOperations`
  and `apps/controller/src/worker/platform-uninstall.ts:reconcilePlatformUninstalls`.
- Assumptions: The singleton Installation is initialized. The caller has
  Installation `administer`; API and worker share PostgreSQL and selected Drivers.

## Flow

```mermaid
graph TD
  A["Authorize Installation administrator"] --> B["Commit uninstall barrier and dependency inventory"]
  B --> C["Queue a batch of dependent revisions"]
  C --> D{"Revision cleanup complete?"}
  D -->|no| E["Keep remaining work and report failure"]
  E -->|retry or worker restart| C
  D -->|yes| F["Call Driver Namespace uninstall hook"]
  F --> G{"Every hook complete?"}
  G -->|no| H["Persist failed Namespace for operator retry"]
  H -->|POST retry| F
  G -->|yes| I["Persist uninstalled record"]
```

## Execution Trace

### 1. Commit the admission barrier

`packages/occ/src/platform-uninstall.ts:createPlatformUninstallOperations`
checks Installation IAM and holds the Driver's exclusive transaction lock.
Admission holds its shared lock until the revision commits. Uninstall therefore
includes an earlier racing admission and rejects later ones. The transaction
records dependent Agents, including draft-only selections, revision scopes, and
live Namespace IDs. The HTTP handler appends mutation audit evidence in the same
transaction. Repeated completed requests return the saved result.

### 2. Withdraw and clean revisions

`apps/controller/src/worker/platform-uninstall.ts:reconcilePlatformUninstalls`
runs when the queue is idle and after every five consecutive claims. Each
sweep checks up to eight saved revisions per Driver. It schedules withdrawal
once per revision and uninstall attempt. Revisions that still need work move
to the end of the saved list, so a blocked revision cannot prevent later
revisions from starting cleanup. Queue insertion occurs outside the Driver
lock to preserve admission's resource-lock order. A sweep error leaves the
worker free to claim unrelated work.

`apps/controller/src/worker.ts:withdrawPlatform` stops the workload and releases
revision effects. A recorded withdrawal may retire a historical Harness
version when ownership, Harness identity, and Compute checks pass. Starting a
workload still requires the approved Harness version. The worker clears only
the affected active pointer and preserves newer deployment intent. If cleanup
fails, the worker defers the claim. Uninstall reads attempt
evidence to expose that failure. A completed withdrawal removes that revision
from remaining work. Immutable revision snapshots are retained.

### 3. Remove Namespace dependencies

`apps/controller/src/worker/platform-uninstall.ts:reconcilePlatformUninstalls`
waits until no revisions remain, then holds the exclusive Driver lock and calls
`uninstallNamespace` for one Namespace per pass. Setup uses the shared lock and
skips the Driver once the uninstall record exists. A Namespace deleted during
revision cleanup retains its scope in the tombstone for this hook.

The worker saves each successful hook and its audit record together. Failure
keeps the Namespace in `failed` progress. An operator retry reopens that work
with the same barrier. An idempotent hook can repeat after a database connection
loss or worker restart. Missing Driver configuration also fails explicitly;
restore it before retrying.

### 4. Retain completion across startup

`packages/occ/src/platform-drivers.ts:admitPlatformDrivers` rejects a Driver
with any uninstall record. `apps/controller/src/worker.ts:verifyPlatform` treats
its saved revisions as withdrawn. After every cleanup succeeds, the worker
retains `uninstalled` in PostgreSQL. Loading the unchanged static configuration
cannot enable new admission, Namespace setup, or lease renewal.

## Debugging and Verification

Poll `GET /platform-drivers/{driverId}` as an Installation administrator. Inspect
`dependentAgents`, remaining revision and Namespace lists, and `failure`.
`PLATFORM_REVISION_CLEANUP_PENDING` points to deferred worker cleanup;
`PLATFORM_NAMESPACE_CLEANUP_FAILED` requires repairing the dependency and
repeating the POST. Progress audit records name the initiating actor and Driver.

The [PostgreSQL test](../../tests/integration/postgres-platform-uninstall.test.ts)
checks real IAM, HTTP, locking, queue persistence, failure, retry, and restart
with passive participants. It does not prove Kubernetes resource or ticket
cleanup. The separately selected [Kerberos QA scenario](../testing/kerberos.md)
checks those outcomes with its real-runtime prerequisites.

## Related docs

- [Controller worker](controller-worker.md)
- [Platform Driver reference](../reference/drivers/platform.md)
- [Kerberos operator guide](../guides/integrations/kerberos.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-02 00:54: Document batch scheduling and historical Harness cleanup. (01a22fd5-0c0b-7d10-88d9-77d7d2be64d3 - 4e55fd4)
- 2026-12-01 16:22: Document uninstall admission, cleanup, retry, and retained completion. (01a2340d-2a2f-7b01-912f-9e5cc95757c8 - 2962310)
