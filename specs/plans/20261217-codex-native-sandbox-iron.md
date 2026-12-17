---
rfc: ../rfcs/20261217-codex-native-sandbox-iron.md
---

# Implementation plan: Codex Native Sandbox and Iron Credential Proxy

- **ID:** RFC-20261217-codex-native-sandbox-iron
- **Delivery status:** Planned
- **Owner:** stevenlee-oai
- **Authority:** [Codex Native and Iron RFC](../rfcs/20261217-codex-native-sandbox-iron.md)
- **Source baseline:** `9a37eea1cc32`

## Outcome and scope

An operator can deploy a dedicated Codex Agent with native command isolation
and use Iron to supply an MCP credential. The Sandbox enforces tool names,
not arbitrary MCP methods. Neither Driver replaces the other. Keep other
supported configurations unchanged.

## Contract and source touchpoints

Use the [proposed contracts](../rfcs/20261217-codex-native-sandbox-iron.md#driver-contracts).
Keep provider-specific code in the Drivers and
[Installation composition](../../apps/controller/src/composition/installation-config.ts).
Preserve the [Worker's authority checks](../rfcs/20261124-credential-design-1-0/worker-credential-configuration.md).
The two tracks can proceed in parallel after RFC submission. Qualify them
together before enabling managed delivery.

## Implementation

### Codex Native Sandbox

1. Register the Sandbox and report both OpenClaw modes unsupported.
   Check the positive Harness identity and mode through
   [Agent admission](../../packages/occ/src/agent-harness-topology.ts) and
   [provisioning](../../packages/occ/src/agent-provisioning-requests.ts).
   Recheck the frozen pair on the Worker path before any effect. Include
   the required Harness in the refusal.
2. Separate tool-only grants from existing
   [method-specific requests](../../apps/controller/src/drivers/plugin/managed-deployment.ts).
   Keep the selected tool set per endpoint, including public servers, after
   OCC checks destination authority. Preserve exact method and binding
   requirements on existing revisions. Reject unsupported combinations.
3. Reuse the [local marketplace](../../apps/controller/src/drivers/compute/kubernetes/codex-local-marketplace.ts).
   Validate the complete effective inventory and installed files before
   allowing connections. Protect trusted inputs, isolate the writable
   workspace and prevent shell, network, approval and RPC overrides.
4. Check the [serving app-server](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts),
   not the short-lived installer. Query the live thread and server together.
   Do not infer a path from an origin or infer authorization from tool
   discovery. Restart with the same checks and retire incompatible sessions.

### Iron Credential Proxy

1. Implement the [staged interface](../../packages/contracts/src/drivers/credential-proxy/index.ts)
   separately from the Sandbox. Qualify a pinned Iron build with real
   matching and substitution controls. Check ports, encoded paths, methods,
   headers, overlapping routes and placeholder isolation. Reject rules
   that Iron cannot represent before obtaining material.
2. Prepare the revision route without secrets. Bind the exact target before
   requesting each active Source through the scoped resolver. Put credential
   material only in the selected delivery service. Return one nonsecret
   placeholder per binding and preserve credential-free requests.
3. Observe the applied configuration and version on every serving copy.
   Never repair during a status read. Test stale versions, replacement,
   withdrawal, partial failure, retry and retirement. Remove unbound setup
   separately from target-bound resources. Do not delete a Source.

### Joint qualification

1. [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
   currently refuses standalone routing. Pass a qualified public route to
   the selected Sandbox, preserving [mandatory coverage](../../packages/contracts/src/deployment-policy.ts).
   Verify routing, trust and command isolation before release. Refuse stale
   targets and unsupported pairings without falling back to direct access.
2. Run the checks below through Installation selection and Agent deployment.
   Record the exact versions, image digests, target identity, sanitized
   request counts and denials. Keep material out of logs and test artifacts.
3. Update the [Sandbox](../../docs/reference/drivers/sandbox.md) and
   [Credential Proxy](../../docs/reference/drivers/credential-proxy.md)
   references, operator setup, [Harness execution](../../docs/flows/harness-execution-topology.md)
   and [credential delivery](../../docs/flows/credential-source-egress.md)
   flows with the delivered limits.

## Verification

Use [Kubernetes qualification](../../docs/testing/kubernetes.md) with an
isolated enforcing cluster, migrated PostgreSQL, approved images and an
authorized test model. A local process probe can establish upstream behavior
but cannot prove Agent deployment.

| Required outcome           | Check                                                                                                                                                                                         | Result  |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| AC-1: Pair admission       | Save and deploy through the API. Replay an incompatible revision through the Worker. Verify no workload or credential delivery starts. Check another supported pair.                          | Not run |
| AC-2: Native tools         | Exercise the serving Agent and explicit tool dispatch. Confirm the read and credential substitution at the server, and no delete. Refuse an unsupported match before resolution.              | Not run |
| AC-3: Command boundary     | Run direct and proxied requests, including local relays, bypass variables and explicit addresses. Try configuration writes and permission escalation alongside a valid workspace write.       | Not run |
| AC-4: Recovery             | Restart the serving process. Repeat positive and negative probes. Alter cached path and tools separately. Stop Iron while the origin remains reachable.                                       | Not run |
| AC-5: Credential lifecycle | Extend [staged Harness coverage](../../tests/integration/sandbox-driver-staged-harness-cases.ts). Check version changes, disconnection, recovery and replacement against real serving copies. | Not run |

## Delivery record

No product implementation or joint runtime qualification at proposal time.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-17 20:05 UTC: Drafted the two implementation tracks and joint checks (`9a37eea1cc32`).
