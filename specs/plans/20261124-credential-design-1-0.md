---
rfc: ../rfcs/20261124-credential-design-1-0/index.md
---

# Implement the Credential Proxy contract amendment

- **ID:** RFC-20261124-credential-design-1-0
- **Delivery status:** In progress
- **Owner:** @stevenlee-oai
- **Authority:** [Credential Proxy amendment](../rfcs/20261124-credential-design-1-0/credential-proxy-contract.md)
- **Source baseline:** `3115e35ba8476b7b49a147e0fe13b4b6a1fe61d9`

## Outcome and scope

The revision fixes which requests can carry each credential. The Worker checks which
bindings remain authorized before it configures a Sandbox. Restarting the Worker must
not restore a withdrawn binding. This change does not alter network grants, ceilings,
policy editing, IAM or the HTTP API.

## Implementation

1. [Admission](../../packages/occ/src/agent-deployment-admission.ts) records one snapshot
   per Source and puts injection rules on the binding. [Compute](../../docs/reference/drivers/compute.md)
   checks the actual startup or staged inputs rather than an execution mode.
2. [PostgreSQL](../../migrations/0153_credential_deployment_bindings.sql) joins saved
   rules by binding ID. Reject ambiguous mappings and keep the public-route overlap
   check. Preserve retired revisions as metadata, never as launch inputs.
3. The [Worker](../../apps/controller/src/worker.ts) passes the target, active binding
   IDs and scoped resolvers. The [Proxy](../../docs/reference/drivers/credential-proxy.md)
   verifies the target and binding set before resolving a Source. The Worker validates
   projections and supplies account metadata. Preserve write authorization and cleanup
   for the exact Sandbox instance.
4. Require Source retirement from the selected Proxy. TokenService retains custody until
   the Proxy confirms cleanup. See the [delivery flow](../../docs/flows/credential-source-lifecycle.md).

## Verification

| Required outcome | Check | Result or remaining proof |
| --- | --- | --- |
| AC-1: preserve admission and public-route restrictions | Reload revisions through the API and Worker. Try disjoint and overlapping grants on a stored GitHub revision. | PostgreSQL admission, prepared Git and sandbox policy suites passed. |
| AC-2: withdrawal and complete Box delivery | Exercise the [OpenShell](../../tests/integration/postgres-staged-agent-credential-binding.test.ts) and [Box](../../tests/integration/postgres-staged-strands-credential-binding.test.ts) Worker paths. Omit a non-model binding before Box setup. | PostgreSQL workflows and Driver conformance passed with simulated runtime dependencies. |
| AC-3: retain authority across failure and retry | Exercise Worker claim loss, Sandbox replacement, update retries and retirement through the Worker and selected Drivers. | Worker and Driver checks cover dispatch and cleanup. Verify delivery on actual runtimes separately. |

## Delivery record

[#8834](https://github.com/openclaw/openclaw-enterprise/pull/8834) implements the amendment.
Live qualification remains open. With authorized credentials, verify a model request,
withdrawal, an uncredentialed public request and a retry on the affected runtime.
Database state and simulated upstreams do not prove live injection.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-16 00:25 UTC: Record the binding and retirement implementation and remaining runtime checks (3115e35ba8476b7b49a147e0fe13b4b6a1fe61d9; authoring-run/90742a0c-83ff-45c0-bf50-0488906ae75c).
