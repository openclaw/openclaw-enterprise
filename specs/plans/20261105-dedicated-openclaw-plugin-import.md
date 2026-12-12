---
rfc: ../rfcs/20261105-dedicated-openclaw-plugin-import.md
---

# Deliver imported plugins to dedicated OpenClaw Agents

- **ID** RFC-20261105-dedicated-openclaw-plugin-import
- **Delivery status** Partial
- **Source baseline** `516ee6d87`

## Implementation

1. Implement [Namespace-owned publication](../rfcs/20261105-dedicated-openclaw-plugin-import.md#publication-authority). Extend the [Plugin Driver contract](../../packages/contracts/src/drivers/plugin/index.ts) and OCC admission for the server-resolved Namespace. Authorize and audit publication and use. Keep release bytes and immutable metadata together in OCC-owned storage. A release referenced by an Agent revision must remain available for retry and restart.
2. Publish immutable inspected releases under Namespace `publish_plugins` authority. Expose supported skills and fixed hosted MCP server descriptors in the Console and PluginDriver catalog. Create a canonical Connection Template for a hosted server only through the owning Template API.
3. Integrate canonical Source-to-Template association, Token Service acquisition, Credential Proxy deployment, discovery, dispatch, and withdrawal through their owning workstreams. The Agent grant workflow supplies saved OAuth account authorization. Verify an allowed and denied tool call against the same real provider before claiming credentialed MCP support.
4. Deliver imported skills to the dedicated Gateway as read-only files. Leave source precedence and native skill installation to the stock Gateway. Publish this limit with the [Namespace release contract](../../docs/reference/namespace-plugin-releases.md#skill-selection).

## Current dependencies

The import workflow uses the existing Connection Template, TokenService, Agent grants and Credential Proxy. For MCP, authorize selected tools per server in the Agent's Namespace. Keep public-address checks for OAuth and authenticated tool discovery. Imported skills do not require native source pinning or an installation guard. Scope acceptance to the retained files and a turn without a same-name override. Verify mixed packages as well as each component on its own.

## Verification

- Through the Console, import a skill-only package and deploy version 1 to a dedicated OpenClaw Agent. Ask the Agent to use a supporting file that gives a result absent from the prompt. Verify the actual worker result. Restart from the same Agent revision with the import source unavailable and repeat.
- Publish a changed skill as version 2. Verify publishing alone preserves version 1 on the running Agent. Select and deploy version 2, check the changed result in a fresh turn, then deselect, deploy and verify the skill leaves discovery. Compare the selected revision with the files exposed to that Gateway.
- Select two releases with the same effective skill name and verify deployment is refused. After a valid deployment, add a same-name workspace skill with a different instruction and result. Record the source selected by the Gateway. Native precedence can select the workspace version. Check that the mounted files still match the release. Remove the conflict and verify the imported version works again. Exercise a skill exceeding a per-file or per-skill limit, then combine individually admissible skill trees above the 8 MiB turn limit. Verify the error identifies the failed stage and no partial skill reaches a worker.
- Repeat import with a hosted-server-only package and a mixed Claude marketplace entry. Inspect the reported unsupported components. Discover and select a harmless authorized tool, then verify a real call from the dedicated worker and its result. For the mixed package, exercise its skill and selected tool in the same workflow. Send a disabled tool request and verify that the server received no call. Withdraw the Source binding and verify that a restart does not restore access.
- Publish the same package name and version with different files in two Namespaces. Verify each Agent selects its own release. Use the other release ID to exercise denied reads, saves and deployments. Exercise an unauthorized publication, malformed or escaping packages, and a digest mismatch through the actual APIs. Check retained releases and Agent state after failure. Verify a same-name workspace skill does not change the retained release or any other Agent revision.
- Register integration coverage in the owning CI lanes. Record runtime image digest, launched binary version, selected release digest and assertion results against the [dedicated OpenClaw setup](../../docs/testing/openshell.md#native-openclaw-with-k3d). Capture the Console selection and result separately from fixture coverage.

## Historical results

The following evidence used a patched Gateway and the previous credential path. It does not verify the current implementation. Both dedicated Kubernetes cases passed on `cd62c0ed6`. The worker read and ran two skill releases, rejected a workspace conflict and recovered after its removal. The managed Gateway refused native install and upload. The hosted MCP case verified a successful native call, a proxy denial before provider access, account replacement and withdrawal. The [PR verification](https://github.com/openclaw/openclaw-enterprise/pull/4734) records the running image, source, Console walkthrough and results. The [plugin reference](../../docs/reference/agent-plugins.md) describes the supported workflow.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-11-30. Use native skill selection on the stock Gateway. Keep immutable Namespace releases, add current credential and withdrawal checks, and separate prior runtime evidence.

- 2026-11-05 04:37 UTC. Completed the dedicated Kubernetes verification on `cd62c0ed6`.

- 2026-11-05 01:55 UTC. Drafted against `516ee6d87` for Codex session `01a1a93c-472f-70c0-b038-f7f673ffdc1e`.
