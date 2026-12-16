---
created: "2026-12-16"
updated: "2026-12-16"
last_updated_session: "authoring-run/612c9190-35d4-424e-b3d3-5137d0cdd671"
---

# Agent workload identity flow

## Overview

A dedicated Codex Agent can check its active revision by reading its Agent record
from the OpenClaw Control Plane (OCC). This experimental path is off by default.
The bundled OpenShell release cannot present the client certificate and report
its installation. Without that report, OCC denies the read.

OCC treats the Agent pod and its dedicated supervisor as one caller. It can
identify the Agent and the two pods. It cannot identify which process in the
Agent pod initiated a request or distinguish that process from the supervisor.

## Entry Points

- The deployment worker enrolls an active revision in
  `apps/controller/src/drivers/sandbox/openshell/workload-identity.ts:openShellWorkloadIdentity`.
- The supervisor connects to the private listener in
  `apps/controller/src/admission/workload-listener.ts:createWorkloadListener`.
- The [installation prerequisites](../reference/authentication/agent-workloads.md)
  and an IAM grant to read the Agent are required.

## Flow

```mermaid
graph TD
  Worker["Deployment worker checks the Sandbox and both pods"] --> Pair["Reserve the pair and label the supervisor"]
  Pair --> SPIRE["SPIRE issues a certificate to the supervisor"]
  SPIRE --> Ready{"OpenShell confirms the identity and OCC destination?"}
  Ready -->|No| Pending["Leave the assignment pending"]
  Ready -->|Yes| Active["Activate the assignment"]
  Active --> Proxy["Supervisor sends the Agent's GET over mutual TLS"]
  Proxy --> Check{"OCC checks certificate, assignment and both pods"}
  Check -->|Invalid or retired| Old["401"]
  Check -->|Lookup unavailable| Unknown["503"]
  Check -->|Current| IAM{"Own Agent and IAM allows read?"}
  IAM -->|No| Denied["403"]
  IAM -->|Yes| Record["200 with the usual Agent response"]
```

## Execution Trace

### 1. Enroll the two pods

`apps/controller/src/drivers/sandbox/openshell/workload-pods.ts:workloadPair`

The worker matches the active revision and service principal to Compute's
immutable deployment reference and OpenShell's Sandbox. Both pods must belong
to that Sandbox on the same node. Other Agents can run on other nodes.
The worker reserves the pair in PostgreSQL, then patches the supervisor's
label only if its UID and resource version still match.

SPIRE attests the supervisor container through the Workload API. The Agent pod UID
in the SPIFFE ID comes from OCE's label. The supervisor alone mounts the socket
and presents the certificate to the configured OCC host and port. The worker
requires a fresh readiness report for the same sandbox, provider, policy and
destination before activation. Enrollment creates no IAM grant.

### 2. Authorize each read

`apps/controller/src/admission/workload-listener.ts:createWorkloadListener`

OCC requires a full TLS 1.3 handshake. On each GET it checks the peer's
certificate lifetime, current trust root and active assignment. It reads both
pods directly from Kubernetes in parallel with Most Recent semantics, then
checks the assignment and certificate again. A watch or a cached positive
result could miss a deletion. A read already being authorized can finish.

`apps/controller/src/http/request-admission.ts:createRequestAdmission`

OCC resolves the stored Agent principal in IAM and rejects any other Namespace
or Agent, even with a broader grant. The normal `getAgent` handler checks
`read` permission and returns the full `AgentReadResponse`, including
`data.activeRevisionId`. The request audit identifies the principal, revision,
SPIFFE ID and both pod UIDs only after authentication succeeds.

### 3. Retire the assignment

`migrations/0154_agent_workload_assignments.sql:retire_agent_workload`

Stop and a revision change retire pending and active assignments in the same
transaction. If Kubernetes records deletion first, OCC denies the next read
even on an open connection with an unexpired certificate. The worker retires
the stored pair when it observes the loss. Replace both pods to enroll again.
A process restart in the same pod or certificate renewal leaves the assignment
intact. The Agent keeps its service principal and IAM bindings.

## Debugging and Verification

- For a pending assignment, check the deployment reference, supervisor label,
  SPIRE registration and OpenShell's report. The worker logs
  `worker.identity.activated` on success. If a periodic check fails, it logs
  `worker.identity.warning` with the Agent ID when known.
- For a `503`, check OCC's permission to get both pods and the Kubernetes API.
  A stale readiness report alone cannot interrupt an active assignment.
- If OCC logs `agent_workload.tls_unavailable`, check the listener's TLS files.
  OCC denies reads until it can reload them.
- Run `node --test tests/integration/postgres-agent-workload.test.ts` with
  a [disposable PostgreSQL database](../testing/postgresql.md). This exercises
  reservation, pod labeling, TLS, IAM and audit against controlled Kubernetes
  replies. The test activates the assignment in place of a readiness report.
  Use the [installed Agent test](../testing/manual-tests.md) to exercise the
  OpenShell proxy and gateway.

## Related docs

- [Managed OpenShell workloads](openshell-managed-workload.md)
- [Agent provisioning](agent-provisioning.md)
- [Namespace IAM policy](namespace-iam-policy.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-16 01:56: Describe enrollment, authorization and retirement in the accompanying implementation. (authoring-run/612c9190-35d4-424e-b3d3-5137d0cdd671 - de81c4889819af6a660ebd2b607956dd7e25b299)
