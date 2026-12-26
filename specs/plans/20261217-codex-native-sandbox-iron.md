---
rfc: ../rfcs/20261217-codex-native-sandbox-iron.md
---

# Implementation plan: Codex Native Sandbox and Iron Credential Proxy

- **ID:** RFC-20261217-codex-native-sandbox-iron
- **Delivery status:** In progress
- **Owner:** stevenlee-oai
- **Authority:** [Codex Native and Iron RFC](../rfcs/20261217-codex-native-sandbox-iron.md)
- **Source baseline:** `9a37eea1cc32`

**Build the Drivers in parallel.** Test both against the same HTTPS MCP
server. Allow `read_inventory` and deny `delete_inventory`.

## A. Codex Native Sandbox

Start without Iron. Configure the test server to accept both tools without
credentials so that only Codex can block the delete.

1. In [OCC](../../packages/occ/src/agent-harness-topology.ts), reject
   `codex-native-sandbox` without dedicated Codex. Recheck in the Worker
   before creating resources.
2. Keep MCP configuration in the Harness. Have the Sandbox verify each URL
   and tool list against `NetworkAccessPolicy` before connecting. Support
   `mcpTool` and reject policies that require `mcpMethod`.
3. In the [launcher](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts),
   verify the serving Codex permissions at startup and restart. Prevent
   sessions from overriding them.

**Check:** Only the read reaches the server. Commands can write workspace
files but cannot reach the server, edit trusted settings or gain permissions.

## B. Iron Credential Proxy

Require a synthetic credential. Use `curl` in place of Codex.

1. In the [Credential Proxy Driver](../../packages/contracts/src/drivers/credential-proxy/index.ts),
   verify the deployment target and reject unsupported rules before
   fetching any credentials.
2. Return a placeholder for each binding. Replace it only when the request
   matches that binding’s host, port, path, header and tool.

**Check:** A mismatch sends no credential. Rotate and withdraw one account’s
credential. The other account on the same endpoint must keep working.

## C. Integrate both Drivers in Kubernetes Compute

1. Extend [Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
   to stage credential delivery when it runs the Codex Pod itself.
2. Start an isolated Iron instance for the Agent revision. Pass its endpoint,
   destinations and public CA certificate to the Codex Native Sandbox.
3. Use the existing [routing checks](../../packages/contracts/src/deployment-policy.ts)
   to verify coverage for every allowed host and port. Start Codex only
   after the Sandbox installs the CA, routes native MCP calls through Iron
   without direct fallback and blocks command access to both endpoints.

**Check:** Run the [RFC checks](../rfcs/20261217-codex-native-sandbox-iron.md#acceptance-criteria)
through the Agent API and Worker on a [test cluster](../../docs/testing/kubernetes.md).
Only the native read succeeds. Sandboxed `curl` reaches neither
Iron nor the MCP server. Restart Codex and repeat. Stop Iron and confirm
the read fails without a direct request. Replace the Agent revision and
verify that removing the old proxy does not interrupt the new one.

Document the supported combination in the [Driver references](../../docs/reference/drivers/selection.md),
[setup guide](../../docs/guides/deploy/codex-sandbox.md) and
[execution flow](../../docs/flows/harness-execution-topology.md).

## Delivery record

In a local process test, Codex 0.164.0 read through Iron 0.64.0, rejected
the delete and failed the read when Iron stopped. **Agent deployment has
not been tested.**

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-17 20:41 UTC: Describe standalone proxy routing as Compute integration work (`2f4d525f06`).
- 2026-12-17 20:21 UTC: Separate the two Driver checks from Agent deployment (`c727f75b33`).
- 2026-12-17 20:05 UTC: Drafted the two implementation tracks and joint checks (`9a37eea1cc32`).
