---
created: 2026-09-27
updated: "2026-12-11"
last_updated_session: "authoring-run/01a24d49-2dcb-7583-abbf-2c99b6b7561e"
---

# Agent Plugin Approvals Flow

## Overview

An operator selects approvers and, for a dedicated OpenClaw MCP plugin, chooses
which enabled tools require human review. OpenClaw Control Plane (OCC) freezes
the selection in the Agent revision. The Gateway requests approval before
dispatching an Ask tool to the Harness. Name lookup is described in the
[channel directory flow](agent-channel-directory.md).

## Entry Points

- Trigger: the Console Plugins editor or an authorized caller creates, updates,
  or deploys an Agent with plugin approvers.
- Assumptions: the actor has Agent create or exact Agent update permission, and
  the selected PluginDriver supports approvers.
- Source: `apps/controller/src/console/agents/slack-approvers.mts:createSlackApproverField`,
  `packages/occ/src/agent-drafts.ts:updateAgent`, and
  `apps/controller/src/drivers/plugin/runtime-translator.ts:pluginApprovalOverlay`.

## Flow

```mermaid
graph TD
  A["Operator selects tool policy and approvers"] --> B["OCC validates policy with PluginDriver"]
  B -->|unsupported or invalid| X["Reject Agent save"]
  B -->|valid| C["Agent stores tool policy and approvers"]
  C --> D["Deployment freezes Agent policy in version"]
  D --> E["PluginDriver renders OpenClaw approval policy"]
  E --> S{"Slack configured and enabled?"}
  S -->|no| N["Retain stored policy without generating Slack configuration"]
  S -->|yes| V["Selected gateway validates generated approval configuration"]
  V -->|unsupported or unavailable| H["Hold startup unready with compatibility evidence"]
  V -->|accepted| F["Gateway prepares the admitted tool surface"]
  N --> F
  F --> P{"Native managed MCP tool?"}
  P -->|no| O["Existing plugin approval path"]
  P -->|yes, allowed| L["Gateway verifies required owner and dispatches to Harness"]
  P -->|disabled| X2["Reject without invoking MCP"]
  P -->|yes, Ask| Q["Gateway policy requests human approval"]
  Q -->|deny, timeout, or stale| X2
  Q -->|allow once| W["Gateway invokes Harness MCP client"]
```

## Execution Trace

### 1. Save and freeze approver policy

`packages/occ/src/agent-drafts.ts:updateAgent`

Agent `pluginApprovers` supplies the default. A plugin's `approvers` replaces
the default; a tool's `approvers` replaces the plugin list. Omission inherits
and `[]` denies Slack approvers at that scope. The selected PluginDriver
validates supported identities before OCC saves the Agent. The Codex
PluginDriver rejects plugin and tool approvers because Codex approval requests
carry no plugin or tool identity; it accepts only the Agent default. Deploying the Agent
records the current default and selection map in an Agent revision.
Later edits do not change the saved version.
An Agent update sends `pluginApprovers: null` to remove a previously saved
default and return to omitted-policy behavior.

### 2. Hand off runtime enforcement

`apps/controller/src/drivers/plugin/runtime-translator.ts:pluginApprovalOverlay`

The PluginDriver renders raw or workspace-qualified Slack user IDs into the
OpenClaw plugin approval configuration. It preserves unrelated approval
settings and rejects native lists that conflict with an inherited managed list.
An omitted Agent default leaves the runtime's legacy Slack account
approval destinations in effect for scopes without an override; an explicit
empty list denies them. The prepared gateway receives this configuration only
for the saved version.

### 3. Check the selected gateway before launch

`apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts:applyOpenClawPluginConfiguration`

The shared Docker and Kubernetes gateway setup omits the generated Slack
approver overlay when `channels.slack` is absent or `enabled: false`. The
admitted policy remains unchanged, including explicit empty lists. Other native
approval settings remain in the effective configuration.

When Slack is configured and enabled, setup writes only the generated approval
policy into a private temporary file and runs the selected image's native
`config validate --json`. This tests the actual configuration contract without
a version cutoff or requiring external plugins to be installed first. The
probe has a 30-second timeout and removes the file afterward. Only a successful
validation permits the policy to be merged into the gateway configuration.

An unsupported policy or unavailable validator holds startup unready before
launching the gateway. Logs tell the operator to select a compatible gateway
image or remove the approver overrides. Kubernetes publishes
`plugin-approvers / INCOMPATIBLE_RESPONSE` startup evidence through its existing
runtime status endpoint. Version admission still precedes this runtime check;
the worker reads startup evidence during reconciliation. A compatible runtime
owns each subsequent request-time approval decision.

### 4. Execute a managed MCP tool

`apps/controller/src/drivers/plugin/managed-catalog.ts:resolveServers`

Each MCP slot stores its selected upstream names in `driverPolicy.servers[slot].toolNames`.
On that server, `tools[name].approval: all_actions` adds human review for the enabled tool.
Omitting approval or selecting `none` adds no review. Compute gives the Gateway
the selected names and review requirements for the saved revision. The worker
keeps the MCP client and credential placeholder.

`apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts:configureManagedMcpPolicy`

Compute derives both Gateway and Harness packages from the admitted deployment.
Inline MCP descriptors retain their revision-owned identifiers and release hashes;
the Harness selection separately requires literal filtering for every managed MCP package.

When a selected tool requires review or an MCP server is public, the Gateway launcher verifies
the image-packaged policy files, adds the extension to `plugins.load.paths`,
and writes each selected server and tool as `allow` or `ask` in its configuration.
It requires the image-proven native contract and binds
`gateway.nodes.commands.requiredPolicies["mcp.tools.call.v1"]` to the exact
`oce-managed-mcp-policy` owner. Conflicting operator owners refuse startup.
Managed worker filters use literal upstream names.
When the worker pairs, the launcher adds its node ID to that configuration.

The native plugin registry persists across revisions of the same Agent. When
no selected MCP tool requires review and no MCP server is public, the dedicated OpenClaw launcher sets
`plugins.entries["oce-managed-mcp-policy"]` to `{ "enabled": false }` unless
the operator supplied that entry. This keeps the Gateway from activating a
previously registered extension without its required `config.servers` map.
If a later revision requests review again, the launcher builds a new map
from that revision's selections.

`deploy/runtime/managed-mcp-policy/index.mjs:register`

The managed policy sends both allowed and Ask tools through the Gateway. An Ask
request needs one allow-once decision for its exact server and raw upstream name.
Denial, timeout, cancellation, stale authority, or an unavailable required policy
prevents native invocation. Native startup cannot become ready without that exact
active plugin registration. The existing plugin generation and connection lifetime
owners also refuse new dispatch after ownership is lost. Unmanaged MCP retains its
normal local, alias, and glob behavior.

Direct scripts can use an enabled tool's credential placeholder without going
through this Gateway gate. Disabled upstream names remain denied by the
credentialed MCP request policy.

## Debugging and Verification

- Compare `Agent.pluginApprovers`, nested selection overrides, and the admitted
  Agent revision. A successful save does not prove the running gateway applies
  the new policy; check deployment status and use a real plugin approval request
  to verify the runtime image.
- Selecting a directory result displays its name and handle immediately. The Console
  saves the workspace-qualified user ID and resolves its current name when reopened.
  If lookup is unavailable, the selection stays in place and exact IDs can still be pasted.
- Approver name lookup uses the shared channel directory caller with `sourceId`
  and requires `operate` on that exact Credential Source. Saved approver IDs and
  runtime approval enforcement are unchanged.
  Testing Slack delivery also requires an authorized Slack bot. A Gateway
  operator with approval permission can resolve a request directly. That
  decision does not verify Slack delivery.
- For a gateway that remains unready, check its runtime startup evidence and
  logs for `plugin-approvers`. A capability failure leaves the native
  configuration unchanged and does not launch an invalid gateway.
- To check the last Ask rule, keep the tool selected and change its approval
  from `all_actions` to `none`. Deploy the same Agent, wait for the new revision
  to serve, and call the tool. Verify that it runs without a plugin approval
  request. A fresh Agent has a separate registry and cannot verify this
  transition.

## Related docs

- [Agent plugin deployment flow](agent-plugins.md)
- [Agent plugin policy](../reference/agent-plugins.md#slack-approver-users)
- [Channel directory flow](agent-channel-directory.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-11 03:40: Join admitted deployment descriptors with required Gateway policy and literal Harness selection. (authoring-run/01a24d49-2dcb-7583-abbf-2c99b6b7561e - 1414496519e340d01ed83f4b10fb1032b696f91c)

- 2026-12-11 08:20: Bind managed MCP dispatch to its required Gateway policy, literal tool names, and current plugin and connection authority. (authoring-run/01a24d49-2dcb-7583-abbf-2c99b6b7561e)

- 2026-11-30 13:34: Trace how the dedicated OpenClaw Gateway disables its managed MCP policy when the last Ask rule is removed. (authoring-run/441567d0-c282-46f0-8213-4911e79e6a2a - 996b0ccebc669205e57d91e999c4587fd20ee7a5)

- 2026-11-26 09:34: Clarify the accompanying local directory Source cutover required for approver name lookup. (authoring-run/97afbc63-ab09-45c6-bf75-044b4068cfef - efc73b7aad6a82bdcdd5a54975a0852488a6edde)

- 2026-11-20 16:54: Point to Agent draft operations. (authoring-run/1d1eaa12-f12f-4086-bf6e-c99b882c7f39 - 193c5644e642321ea5c5f626cdf1d49729637cab)

- 2026-11-18 05:23: Document managed MCP human approval and its direct-script boundary. (01a13641-ad1f-7e93-a453-f1fd8c3ad711 - c8c1fb2d1)

- 2026-09-29 09:30: Reject Codex plugin and tool approvers at admission. (authoring-run/b28f3746-f8be-4f03-9f5e-33cf08d9a535 - d040b86dd780e7a9ac3bbbacf1646203881e2990)

- 2026-09-29 00:11: Check gateway approval compatibility and omit inactive Slack policy. (01a0d4f7-8085-70e0-9d0c-69a465a81fe3 - 33a2528163d5bbff311bb685345e60aadb24a70a)

- 2026-09-28 01:19: Document raw Slack user IDs for plugin approvers. (01a0e579-79b9-7a22-b707-d5bc1e024e31 - f90ca58bf4085a6075faa1c46e75ee96d2fbdafb)

- 2026-09-27 02:03: Describe Agent plugin approval handoff. (01a0df20-f340-7810-bb59-b1df6c0bbbd3 - b2de165412191a4c9d124acf59fa1efb25cc29d6)
