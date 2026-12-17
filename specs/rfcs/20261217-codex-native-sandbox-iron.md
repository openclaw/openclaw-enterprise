---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Proposal: Run the Codex Harness with its native Sandbox and use Iron for credential injection

- **ID:** RFC-20261217-codex-native-sandbox-iron
- **Created:** 2026-12-17
- **Implementation plan:** [Codex Native and Iron](../plans/20261217-codex-native-sandbox-iron.md)
- **Related:** [Shared Sandbox network policy](20261215-shared-sandbox-network-policy.md), [Credential Proxy contract](20261124-credential-design-1-0/credential-proxy-contract.md), [Imported Codex plugins](20261210-codex-imported-plugins.md)

## Summary

An operator can select the Codex Native Sandbox only for the dedicated Codex
Harness. The OpenClaw Control Plane (OCC) rejects any other pairing before
provisioning. Codex enforces the selected MCP tools and isolates commands.
A separately selected Iron Credential Proxy substitutes credentials. Neither
Driver can grant permission on behalf of the other.

## Motivation

An operator allows `read_inventory` but not `delete_inventory`. Codex can
reject a native call to the second tool. That check is ineffective if the
Agent can send the same request with `curl`. Even a command that cannot read
the credential might get Iron to substitute it.

This proposal trusts the serving Codex Harness, its launcher and the Gateway
integration. It does not trust model output, commands or workspace files.
Operators who need enforcement independent of the Harness must select a
different Sandbox. Codex remains compatible with its other supported Sandboxes.

## Proposal

Dashed arrows show the proposed paths. Commands have no route to the MCP
server, Iron or the Harness control interface.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  OCC["<b>OCC</b><br/>Admits the revision"]
  Sandbox["<b>Codex Native Sandbox</b><br/>Verifies policy and launch inputs"]
  Harness["<b>Trusted Codex Harness</b><br/>Checks the tool name"]
  Shell["<b>Command sandbox</b><br/>No network access"]
  Iron["<b>Iron</b><br/>Checks the binding"]
  Server["<b>MCP server</b>"]
  OCC -.->|network policy| Sandbox
  OCC -.->|injection policy| Iron
  Sandbox -.->|verified configuration| Harness
  Harness -.->|isolated execution| Shell
  Harness -.->|native request| Iron
  Iron -.->|matching credential| Server
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class OCC,Server actor
  class Sandbox,Harness,Iron gate
  class Shell pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Admit the pair and the policy

OCC checks the selected Sandbox against the resolved Harness, not a model
name. The Worker checks the frozen pair again before it creates resources or
resolves credentials. An absent, incompatible or stale selection cannot fall
back to unsandboxed execution.

Kubernetes Compute still owns the Harness Pod. Count native command isolation
as sandboxed execution only when Compute can apply the selected Driver's
requirements. Do not waive the [development mode](20261205-development-mode.md)
checks for readable credentials.

The Harness integration still renders the MCP configuration. OCC supplies
the complete `NetworkAccessPolicy` independently. A public server also needs
an authorized destination and an explicit tool selection. No credential is
required to enforce the selection. The Sandbox checks the rendered inputs;
it neither generates them nor derives authority from `AgentPluginBinding`.

`mcpTool` limits the names accepted by `tools/call`. `mcpMethod` limits
protocol operations such as `resources/read`. The trusted pair supports the
first, not the second. A tool-only grant permits other MCP operations at
that endpoint. OCC must distinguish that grant from an explicit method
allowlist. It must reject a method restriction the pair cannot enforce,
not drop it or silently widen an existing grant.

### Verify the process that serves the Agent

Before the first connection, the Sandbox verifies the executable, exact
HTTPS endpoint, tool set and credential reference against the admitted
revision. It checks the installed cache as well as the generated files.
The trusted launcher protects these inputs and fixes the working directory,
command permissions and approval policy. Commands retain workspace access
but cannot change trusted settings, inherit credentials or acquire broader
permissions. A managed proxy or a local relay must not restore command access.

The Gateway admits only the expected authenticated operations. It cannot
pass through arbitrary configuration, permission or plugin overrides. A
successful plugin installation does not establish readiness. The Sandbox
checks the actual serving process and thread before use. It repeats the
checks on restart and refuses stale sessions when policy changes. Missing
evidence or a mismatch prevents release.

### Route requests and deliver credentials

Use the [staged Credential Proxy lifecycle](../../docs/reference/drivers/credential-proxy.md).
Iron supplies public routing and trust information before launch. The
Sandbox must route every destination in the deployment policy through the
standalone proxy, including those without credentials. It must prevent
direct fallback and preserve destination restrictions where the connection
is made. This is not a claim about all traffic from a compromised Harness.

Iron receives only authorized binding resolvers for the exact target.
The Harness receives placeholders, never usable credentials. Iron checks
each binding's own request and header before substitution. A session-wide
credential does not authorize an additional tool. A tool filter does not
authorize session-wide injection.

Refuse unsupported matches before resolving a credential. For example,
[Iron 0.64.0](https://github.com/paradigmxyz/iron-proxy/blob/v0.64.0/internal/hostmatch/rule.go)
cannot by itself restrict injection to one port. Do not translate an exact
MCP rule to an HTTP path rule. Use Iron's private request transform to
check the full binding before substituting a credential when its built-in
matcher is insufficient. A failed transform must not release a credential.

Both Drivers must report the same target and configuration ready. Iron
must confirm the expected credential version on every serving copy.
Withdrawal removes the affected delivery before reuse. If removal requires
retirement, stop that execution first. Cleanup retries use the recorded
owner and must not remove a replacement target. TokenService retains
ownership of the Source.

## Interface changes

### APIs

No changes to public operations.

### IAM

No changes. Existing deployment, network and Source permissions apply.

### Database entities

No new entities. Preserve the distinction between tool-only and method
restrictions when validating and reading frozen policy.

### Driver contracts

- Add explicit Installation selections for `codex-native-sandbox` and the
  `iron-proxy` implementation of `credential_proxy`. Neither is a default.
  Reject combinations that cannot satisfy both policies.
- Extend [Sandbox capabilities](../../packages/contracts/src/drivers/sandbox/index.ts)
  to declare and verify the supported Harness and command isolation on
  Compute-owned launches. Extend the network policy declaration
  with `mcpTool` and `mcpMethod`. Missing capabilities do not opt a Driver
  in. Retain the [complete policy checks](../../packages/contracts/src/deployment-policy.ts).
  Represent tool-only scope explicitly in the network contract, not by
  reinterpreting existing `mcp` method matches.
- Pass optional [public proxy routing](../../packages/contracts/src/credential-deployment.ts)
  through Compute to a Sandbox that qualifies it before creation. For a
  Compute-owned Pod, Compute stages the target and withholds launch until
  the same readiness checks pass. Preserve refusal for unsupported routes.
  Reuse the existing
  [Credential Proxy methods](../../packages/contracts/src/drivers/credential-proxy/index.ts).

## Simplifications

Keep network enforcement in the Sandbox Driver. The trusted Harness already
dispatches native tools and sandboxes commands. This avoids a second MCP
client, a wrapper around the entire Harness and a separate Network Policy
Driver. Proxy environment variables alone would not stop direct requests.

## Acceptance Criteria

Use an authorized operator, the Agent API and Worker, real Codex and Iron,
and an HTTPS MCP server with a synthetic credential and a harmless delete
marker. Check server requests as well as client results.

- **AC-1:** Reject OpenClaw, embedded execution and stale incompatible
  revisions before provisioning. Preserve supported Codex deployments
  with another Sandbox.
- **AC-2:** Allow native `read_inventory` through Iron. Codex rejects an
  explicit `delete_inventory` call before it reaches the server. Reject
  policies requiring unsupported method or injection checks.
- **AC-3:** A command can write a workspace file. It cannot reach the
  server directly or through Iron even with the placeholder, alter trusted
  MCP configuration, call the control interface or escalate permissions.
- **AC-4:** Repeat AC-2 and AC-3 after a serving restart. A changed cache
  path or widened tool set prevents connection. An Iron outage causes
  failure without direct fallback.
- **AC-5:** Rotate or replace the credential, withdraw access and retry cleanup.
  No stale copy can report ready or affect a replacement execution.

## Delivery and verification

The [plan](../plans/20261217-codex-native-sandbox-iron.md) separates the two
implementations and their joint qualification. No end-to-end criterion
has been verified for this integration.
