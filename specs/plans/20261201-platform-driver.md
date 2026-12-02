---
rfc: ../rfcs/20261201-platform-driver.md
---

# Implementation plan for Platform Drivers

- **ID** RFC-20261201-platform-driver
- **Delivery status** In progress
- **Source baseline** `36aa0a0e4`
- **Authority** [Platform Driver proposal](../rfcs/20261201-platform-driver.md)

## Implementation

1. Add the Installation selection and Agent opt-in. Validate each selection,
   verify its operator binding and pinned Secret, and save the settings in the deployment
   transaction. Register the Driver in API and worker composition.
2. Prepare the Namespace and revision through the selected Driver. Render the
   dedicated workload in Kubernetes Compute. Expose only the service ticket to the Harness.
   Keep the keytab and TGT in the companion. Gate the Harness process on the ticket and a current
   authorization lease. Keep the keytab and Installation credential separate.
3. Schedule checks with the revision and wake them when authority changes.
   Retry withdrawal and cleanup with the original revision identity.
4. Verify the real workflow and document setup, runtime limits, and recovery.

## Verification

| Criterion | Required evidence | Status |
| --- | --- | --- |
| AC-1 | API and IAM with PostgreSQL | Helm admission accepted an approved Agent and refused another Agent. A PostgreSQL worker case passed with keytab `operate` denied to the deploying actor and Agent. Embedded and unknown selections failed. OpenShell refusal passed a contract check. |
| AC-2 | Model turn and protected service | The production Harness container authenticated to a real HTTP Negotiate service. Gateway egress and keytab access checks passed. A deterministic model endpoint exercised a native Codex tool call. Live external-model verification is pending. |
| AC-3 | Ticket operation and gating | MIT Kerberos issued, renewed, and reacquired tickets. The missing initial ticket held startup. Loss of the KDC and cache stopped the Harness. Restoring the KDC restored service access. |
| AC-4 | Withdrawal, cleanup, and recovery | The real cluster stopped a candidate and an active revision after signed binding withdrawal. The worker restarted before the active check. PostgreSQL and memory cases preserved a newer deployment while clearing the withdrawn revision. |

## Delivery record

The [Platform Driver reference](../../docs/reference/drivers/platform.md) describes
the supported scope. The [production QA scenario](../../docs/testing/kerberos.md)
uses an isolated Helm installation, a real MIT KDC, and the published Codex
runtime. Production qualification requires the model to return a fresh nonce
that the service issued to the approved principal. The deterministic run used a compatible node with the workspace sandbox
enabled. Its model endpoint issued the tool call and the real service
authenticated the principal. External-model verification remains pending.
Driver removal and Namespace cleanup are tracked in
[issue #7811](https://github.com/openclaw/openclaw-enterprise/issues/7811).

## Operator uninstall follow-up

The active proposal now includes AC-5 for
[issue #7811](https://github.com/openclaw/openclaw-enterprise/issues/7811).
Implementation adds an Installation-scoped API, a persisted admission barrier,
revision withdrawal scheduling, and the idempotent Namespace uninstall hook.
The [current reference](../../docs/reference/drivers/platform.md#uninstall) owns
the operator contract. The PostgreSQL API/worker test passed without skips:
`tests/integration/postgres-platform-uninstall.test.ts` covers two dependent
Namespaces, draft-only selections, racing admission, cleanup failure, retry,
restart, concurrent empty Namespace deletion, repeat completion, and an unrelated
Agent. Its passive participants do not establish Kubernetes or ticket cleanup.
The Kerberos scenario passed in a disposable Kubernetes cluster with the
production Codex runtime, a deterministic local model endpoint, and a real
MIT Kerberos service. The run removed the companion Pods, projected keytabs,
and ticket leases in both Namespaces. The unrelated Harness kept its Pod UID,
and both operator-owned source keytabs survived. Uninstall resumed after
restoring worker permissions and restarting the worker. A new deployment was
refused after completion. The run did not use external model credentials.
