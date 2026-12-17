---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Codex Native Sandbox and Iron Credential Proxy

**Trust the dedicated Codex Harness to enforce MCP tool access. Sandbox its
commands. Use Iron only to inject credentials.**

Blocking `delete_inventory` in Codex only works if a command cannot bypass
Codex with `curl`. V1 separates the two paths:

```mermaid
sequenceDiagram
  participant Shell as Sandboxed command
  participant Codex as Trusted Codex Harness
  participant Iron as Iron Proxy
  participant MCP as MCP server
  Codex->>Iron: read_inventory + placeholder
  Iron->>MCP: read_inventory + matching credential
  Codex->>Codex: Reject delete_inventory
  Shell-xMCP: Block direct curl
  Shell-xIron: Block proxied curl
```

## Interface changes

### Driver contracts

- **Pairing.** OCC rejects `codex-native-sandbox` unless the Harness is
  dedicated Codex. The Worker rechecks before provisioning. Codex can still
  use other Sandboxes.
- **Network policy.** The Harness integration generates MCP configuration.
  The [Sandbox Driver](../../packages/contracts/src/drivers/sandbox/index.ts)
  verifies the effective endpoints and tools against OCC’s `NetworkAccessPolicy`
  before startup and on restart. It does not consume `AgentPluginBinding`.
- **Capabilities.** V1 supports `mcpTool` (names in `tools/call`), not
  `mcpMethod` (operations such as `resources/read`). Reject policies that
  require method filtering. Never reinterpret existing method grants as
  tool-only grants.
- **Credential delivery.** Kubernetes Compute stages the Pod and passes
  [proxy routing](../../packages/contracts/src/credential-deployment.ts)
  to the Sandbox. The Sandbox prevents direct fallback. The `iron-proxy`
  [Credential Proxy Driver](../../packages/contracts/src/drivers/credential-proxy/index.ts)
  checks the placeholder and binding independently. For example, a path
  match alone cannot enforce a tool-specific injection rule. Use an Iron
  request transform or reject deployment before resolving the credential.

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

## Simplifications

Keep network enforcement in the Sandbox Driver. No separate Network Policy
Driver or outer sandbox around the Harness. This does not protect against a
compromised Harness.

## Acceptance Criteria

Deploy through the Agent API and Worker with real Codex, Iron and an HTTPS
MCP server. Verify requests at the server.

1. **AC-1:** Reject an incompatible Harness before creating resources.
2. **AC-2:** `read_inventory` succeeds with a synthetic credential. Codex rejects `delete_inventory`.
3. **AC-3:** Commands can write workspace files but cannot reach either endpoint,
   change trusted configuration or escalate permissions.
4. **AC-4:** Repeat after restart. Reject changed endpoints or tools before
   connecting. An Iron outage must not cause direct access.
5. **AC-5:** Verify rotation, withdrawal and cleanup without affecting a
   replacement deployment.

[Implementation plan and outstanding verification](../plans/20261217-codex-native-sandbox-iron.md)
