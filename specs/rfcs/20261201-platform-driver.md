---
status: Proposed
implementation_status: Partially implemented
author: kevinlin-openai
---

# Proposal for Platform Drivers on dedicated Harnesses

- **ID** RFC-20261201-platform-driver
- **Created** 2026-12-01
- **Implementation plan** [Platform Driver delivery](../plans/20261201-platform-driver.md)

## Summary

An Installation operator selects trusted Platform Drivers. An Agent owner selects
specific Driver IDs for that Agent. Each deployment saves the authorized settings
in an immutable Agent revision. Kerberos is the first integration. A dedicated
Codex Harness needs a ticket to call a protected service. It must never receive
the keytab or a ticket-granting ticket (TGT). Either could obtain tickets for other services.

## Proposal

Use the existing [Namespace lifecycle](../../packages/occ/src/namespace-lifecycle.ts)
for new Namespaces. Repeat idempotent setup before revision preparation so existing
Namespaces also receive setup. Prepare selected Drivers in order. On failure,
replacement, withdrawal, or deletion, release their revision effects in reverse
order. Cleanup must be repeatable after a crash. Compute owns Kubernetes objects.
Drivers cannot supply Pod patches or select another Agent's resources.

The proposed connections below show the two credential boundaries.

```mermaid
flowchart TB
  Operator["Operator"] -.->|Installation credential and signed bindings| Driver["Platform Driver"]
  Driver -.->|typed contributions| Compute["Kubernetes Compute"]
  Compute -.->|keytab from exact Namespace Secret| Companion["Ticket companion"]
  Companion -.->|one approved service ticket| Harness["Dedicated Codex Harness"]
  Harness -.->|service ticket| Service["Protected service"]
```

The operator approves the Namespace, Agent, principal, Secret, and keytab version
together. Installation credentials authorize trusted operations only. Do not put
them in the Agent revision or workload. Save realm, Key Distribution Center
(KDC), and runtime inputs on the revision. Recheck current approval and Secret
authority before materialization and during operation. Refuse mismatched or
missing inputs. An edit never redirects an existing revision to a new KDC or keytab.

The companion uses a private volume for the TGT and ticket staging. It
publishes only the approved service ticket to a read-only Harness mount.
It renews the TGT or obtains another one with the keytab. Full TGT delegation
would require a separate authorization decision and is outside this proposal. The Harness must stop execution
if the ticket or authority expires. A readiness probe alone cannot enforce this.
Use an enforceable Sandbox and a dedicated Kubernetes Harness. Reject embedded,
OpenShell, and any layout without the required containment. Only the companion
and the Harness share the ephemeral ticket cache. The Gateway receives neither
the keytab nor the cache.

Use durable maintenance to recheck authorization at least once per 60 seconds
under healthy operation. Queue a check immediately for known withdrawals.
At each checkpoint, an `allowed` result permits the operation. A `withdrawn`
result is final for that revision. Record withdrawal before cleanup. An
`unavailable` result blocks new starts and lease renewal, then schedules a
retry. An unreadable or invalidly signed policy is unavailable. A verified
policy that omits the binding withdraws access. When withdrawing a revision,
preserve a newer deployment or explicit stop in the same transaction. Retry incomplete cleanup after
restart. Never use cleanup authority to start a workload or issue credentials.

## Interface changes

### APIs

Agent create and update accept a list of installed integration IDs. Omission on
update retains the selection. An empty list clears it. The public revision
projection returns the saved IDs. It omits private references and credentials.

### IAM

Platform Drivers are trusted Installation code with privileged Secret access.
The deploying actor and the Agent need no `operate` grant on the keytab for
the Driver to read it. Ordinary Agent deployment, Secret bindings, and their
IAM denial audit records retain the existing rules. Only the signed operator
binding can select the Kerberos principal and keytab for an Agent. Reject
cross-Namespace references and pin the Secret identity, version, and digest.
Controller cleanup is scoped to the saved revision.

### Database entities

Store the draft selection on the Agent and the immutable integration snapshots on
the Agent revision. Record the next authorization check, withdrawal, and cleanup
state durably. The admission transaction must also schedule the first check.

### Driver contracts

Platform Drivers own Namespace setup, admission, current authorization,
preparation, and reverse cleanup. Runtime contributions describe scoped Secret
references, ephemeral volumes, mounts, environment, companion processes, execution
conditions, and allowed destinations. Compute validates the target and renders the
workload. The Sandbox must enforce the required containment or refuse the revision.

When a revision rechecks a pinned Secret, its `CredentialInputRead` supplies
`expectedVersion`. An authoritative lookup can then distinguish a removed or
replaced keytab from a timeout before it decodes any new bytes.

For example, Kerberos contributes an `input` Secret volume for the companion,
a `private` memory volume for its TGT, a `cache` memory volume for the service
ticket and realm configuration, and a `status` volume for freshness. Only
`cache` is tool-readable. The Harness mounts `cache` and `status` read-only.
The companion writes both. The Gateway receives no mounts. Compute renders
these entries from [PlatformRuntime](../../packages/contracts/src/drivers/platform/index.ts).
No Harness code selects volumes by Driver name.

The [uninstall hook and API](https://github.com/openclaw/openclaw-enterprise/issues/7811)
are separate work. Current Kerberos retirement can validate ownership and
release Compute resources after the configuration entry is removed. This
cleanup path cannot authorize a new start or clean up an unknown Driver.

## Simplifications

A static Pod sidecar cannot verify the Agent's approval or stop execution after
withdrawal. Reuse the existing Namespace lifecycle, Secret storage, IAM, and
revision identity. Keep Kerberos configuration and ticket operations in its Driver.

## Acceptance Criteria

- **AC-1** Deploy a selected Agent in a new Namespace and in an existing one.
  Reject unknown IDs, cross-Agent bindings, wrong versions, and unsupported layouts.
  Confirm an unselected Agent receives no integration material.
- **AC-2** In a disposable cluster, use the production Codex Harness and an
  authorized model to call a real Kerberos service. Verify the principal at the
  service. Confirm the Gateway cannot read either credential and the Harness
  can read only the approved service ticket. Check allowed and denied network destinations.
- **AC-3** Prove initial failure blocks execution, renewal and reacquisition
  restore usable tickets, and loss of a required condition stops the running
  process. Prove that a worker restart preserves scheduled maintenance.
- **AC-4** Withdraw the signed binding or replace the Secret. Check detection time, exact workload
  removal, and cleanup retries. Confirm the replacement and other Agents survive.
