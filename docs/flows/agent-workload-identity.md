---
created: "2026-12-16"
updated: "2026-12-17"
last_updated_session: "authoring-run/67133ab8-267d-4c2a-abcf-0c14ca966fe8"
---

# Agent workload identity flow

## Overview

An Agent can ask OCC which revision is active using its own permissions.
The deployment worker enrolls the workload after activation. OCC issues a
short-lived access token and authorizes each read as the Agent's existing
ServicePrincipal. The assignment can end without changing the Agent's grants.

## Entry Points

- Enable the private listener and an eligible Driver using the
  [installation settings](../reference/authentication/agent-workloads.md).
- The deployment worker runs
  `apps/controller/src/worker/agent-workload.ts:enrollAgentWorkloads`.
- OCC serves the token exchange, Agent GET and retirement request through
  `apps/controller/src/admission/workload-listener.ts:createWorkloadListener`.

## Flow

```mermaid
graph TD
  Worker["Worker selects an active Agent revision"] --> Driver{"Can its Driver verify the execution?"}
  Driver -->|No| Pending["Leave the Agent unenrolled"]
  Driver -->|Yes| Register["Worker records the assignment in OCC"]
  Register --> Proof["Workload, assigned proxy or broker obtains a JWT-SVID"]
  Proof --> Exchange{"Does OCC verify the proof and the requester?"}
  Exchange -->|No| Refuse["Issue no token"]
  Exchange -->|Yes| Issue["OCC signs an access token for the assignment"]
  Issue --> Read["Workload or proxy sends the Agent GET"]
  Read --> Check{"Valid token, assignment and certificate if required?"}
  Check -->|No| Reject["Deny the read"]
  Check -->|Yes| IAM{"Does the path match, and does IAM allow read?"}
  IAM -->|No| Denied["403 and an Agent audit event"]
  IAM -->|Yes| Record["200 with the Agent record and an audit event"]
  Register --> Retire["OCC commits retirement and confirms it to the provider"]
  Retire --> Move["Provider moves the Agent and publishes a new assignment"]
  Move --> Worker
```

## Execution Trace

### 1. Enroll the workload

`apps/controller/src/composition/agent-workload.ts:agentWorkloadSettings`

The worker asks the Driver that owns the revision to verify the instance
and its delegates. A sandboxed Agent cannot fall back to Compute. The
worker records the assignment only while the Agent is still running that
revision. Evidence collected before Stop cannot create an assignment after
a restart. Missing evidence leaves the Agent unenrolled.

For [stock Strands Box](strands-box-companion.md#agent-metadata), the Sandbox
Driver calls `apps/controller/src/drivers/sandbox/strands-box/listener.ts:observeExecution`
to check the live Pod and its controllers against the listener receipt
for the revision. The Pod UID identifies the assignment. Only the OCE
companion in that Pod receives the workload credentials.

### 2. Exchange the workload credential

`apps/controller/src/admission/workload-token.ts:agentTokens`

SPIRE signs the workload's SPIFFE ID and an audience specific to the
assignment. OCC validates the signature and expiry, authenticates the
assigned requester, rechecks the provider evidence and reads the assignment
again. When binding is required, OCC signs the thumbprint of the API caller's
certificate into the token. A broker can supply the proxy's verified public
certificate only if both the assignment and the Installation trust it.

In stock Box, `deploy/runtime/strands-box/agent-metadata.mjs:agentMetadata`
handles the harness’s `GET /agent` on its private socket. The companion
performs the exchange and sends the Agent GET to OCC. It returns the
status and body to the harness and keeps the credentials in memory.
An unsuccessful exchange returns `503` locally.

### 3. Authorize each call

`apps/controller/src/http/request-admission.ts:createRequestAdmission`

OCC verifies the token and current assignment in PostgreSQL. A bound token
requires a matching certificate on OCC's TLS connection. The Agent and
Namespace in the path must match the assignment. The regular `getAgent`
handler checks `read` through the selected IAM Driver. A successful read
returns the Agent resource, including `data.activeRevisionId`.

OCC records the principal, Agent, revision, assignment and workload SPIFFE ID
for authenticated requests. A bound read also identifies the verified caller.
No worker, provider or broker lookup is required on the read path.

### 4. Retire and transfer ownership

`packages/occ/src/state/postgres-agent-workloads.ts:postgresAgentWorkloads`

Only the enrolled provider can retire an assignment over mTLS. OCC confirms
the commit with `204`. The provider waits for this response before moving the
Agent. A retry addresses the same ID and leaves any successor alone. Stop
and revision changes retire assignments in the Agent transaction.

Once retirement commits, old tokens fail on the next read on any replica.
A shared proxy keeps serving other Agents. The worker must enroll the new
assignment before the successor can exchange a proof. IAM grants stay on
the Agent throughout the move.

## Debugging and Verification

- An enrollment failure logs `agent_workload.enrollment_failed`. Check the
  active revision, selected Driver and immutable execution reference.
- A rejected exchange returns `400`. Check the signed audience, assignment,
  requester and certificate policy. Never log either token.
- On a GET, `401` means authentication failed. For `403`, check the path,
  Role bindings and Restrictions. For `503`, check PostgreSQL and the
  listener's trust files. A failed reload logs `agent_workload.trust_unavailable`.
- Run `tests/integration/postgres-agent-workload.test.ts` in the
  [PostgreSQL authentication lane](../testing/postgresql.md). It exercises
  worker enrollment, TLS, IAM, audit and handoff with test issuers and Drivers.
  The Kubernetes Compute integration checks native enrollment with real Pods.

## Related docs

- [Agent provisioning](agent-provisioning.md)
- [Namespace IAM policy](namespace-iam-policy.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-17 11:35: Trace enrollment for the stock Strands companion. (authoring-run/67133ab8-267d-4c2a-abcf-0c14ca966fe8 - 89c81c7e7f8417f355b87a55c4c85e7dbd3ac72f)
- 2026-12-16 23:02: Describe the Driver contract, token exchange and provider-confirmed handoff. (authoring-run/64369659-299b-4f99-92ca-49ce5af9e54c - 18fe2ff92797e22f0f920481a88f05e6315e5e04)
- 2026-12-16 01:56: Describe enrollment, authorization and retirement in the accompanying implementation. (authoring-run/612c9190-35d4-424e-b3d3-5137d0cdd671 - de81c4889819af6a660ebd2b607956dd7e25b299)
