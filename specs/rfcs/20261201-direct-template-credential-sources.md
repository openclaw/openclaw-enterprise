---
status: Proposed
implementation_status: Not implemented
author: freeqaz
---

<a id="proposal-direct-template-associated-credential-sources-on-agents"></a>

# Proposal: Give an Agent access to an approved REST API

- **ID** RFC-20261201-direct-template-credential-sources
- **Created** 2026-12-01
- **Last updated** 2026-12-02
- **RFC PR** [#7766](https://github.com/openclaw/openclaw-enterprise/pull/7766)

<a id="summary"></a>
<a id="motivation"></a>
<a id="problem-and-decision"></a>

## Summary and motivation

OpenClaw Enterprise already supports [Connection Templates](../../docs/reference/connection-templates.md) for administrator-approved REST APIs (`static` API keys and `manual` OAuth refresh tokens) backed by TokenService Credential Sources, but [agent credential admission](../../packages/occ/src/agent-credential-access.ts) rejects attaching Template-associated Sources directly on `agent.credentialSources` (`409`). Today, the only path goes through a Harness-specific Plugin Driver (`agent.plugins`), which supplies the placeholder name and HTTP methods.

That coupling creates two problems:

- **Harness lock-in:** OCE's credential lifecycle is Harness-agnostic, yet requiring a Plugin Driver limits REST API access to Harnesses with credential-declaring plugin catalogs (excluding Dedicated Codex and future Harnesses).
- **Plugin boilerplate:** Teams must build and maintain a Plugin Driver just to inject a scoped Bearer token.

This RFC enables **direct, harness-agnostic attachment of Template-associated Credential Sources** on `agent.credentialSources` across OpenShell and Strands Box:

1. **Direct binding:** Operators pair a ready `static` or `manual` OAuth `sourceId` with a placeholder name (`environment`) on the Agent draft.
2. **Template-owned HTTP policy:** `manual` OAuth Templates gain per-destination `methods` (matching `static`), keeping the Connection Template—never the Agent draft—as the sole authority for host, port, paths, methods, and Bearer presentation.
3. **Unified contract:** OCC freezes the Template version and admitted HTTP rules onto the revision under `consumer.kind: "credential_source"` with no new IAM permissions; the Sandbox proxy substitutes the real Bearer token only on matching requests.

<a id="goals"></a>
<a id="non-goals"></a>
<a id="scope"></a>
<a id="proposal"></a>
<a id="binding-environment-safety-and-template-qualification"></a>
<a id="design"></a>

## Example and who sets what

To grant read-only access to `GET https://reports.example.test/v1/daily`:

1. The Installation administrator configures host `reports.example.test`, port `443`, path `/v1/daily`, method `GET`, and Bearer auth on the Template.
2. A Namespace user enrolls a static key or [connects OAuth](0027-agent-oauth-connections/index.md); TokenService keeps the credential and returns a Source ID.
3. The Agent operator adds the entry below to `credentialSources` on the draft:

```json
{ "sourceId": "cs_4f418ef3-192c-4a21-accb-8b65eca4be27", "environment": "REPORTS_TOKEN" }
```

Dedicated Codex reads the placeholder from `REPORTS_TOKEN`. Dedicated OpenClaw on OpenShell reads it by name from `directCredentialPlaceholders` in `OPENCLAW_WORKER_TOOL_DATA`. The client sends the placeholder as a Bearer token. The Agent can read the report. This binding grants no access to POST or to another path.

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
---
flowchart LR
  A["<b>Agent code</b><br/>Reads placeholder"] -.->|GET with placeholder| P["<b>Sandbox proxy</b><br/>Checks request"]
  P -.->|Match| R["<b>Reports API</b><br/>Receives real token"]
  P -.->|Outside policy| D["<b>Refusal</b><br/>No token sent"]
  classDef local fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef outside fill:#F1EEF5,stroke:#A091AD,color:#3A3243
  class A local
  class P,D gate
  class R outside
```

The dashed arrows show the proposal. Agent code can use the credential without reading its value. Trust the destination with the token. Within an allowed route, the provider decides what the token can do. The proxy does not filter the request body or prevent the service from returning sensitive data.

### What the control plane saves

OpenClaw Control Plane (OCC) checks the binding at draft save and again at deployment. The Source must be ready. Its Template must be visible in the Namespace and its current version must meet the rules below. The Agent revision captures the Template ID, version, permitted requests and placeholder name. Editing the Template affects future deployments. To take access away from a running Agent, use [withdrawal](../../docs/reference/credential-sources/withdrawal.md).

A `static` Template specifies a `method` per destination. A `manual` OAuth Template must list `methods` for every destination, have [verified endpoints](20261125-oauth-endpoint-authority.md), and match live consent on mode, issuer and token URL. Both accept `GET`, `POST`, `PUT`, `PATCH`, `DELETE` and `HEAD`. Paths are exact or end in `/**` and cannot contain `?`. A destination approves its method and path with any query string: neither OpenShell nor Strands Box checks the query on these rules. Approve a path only if every query on it is acceptable. Every destination must name a DNS host (not an IP address) on port `443`; OCC refuses to bind a Source whose Template has any other destination. Manual Templates without methods and MCP discovery stay on the Plugin path. Embedded OpenClaw and deployments without a Sandbox refuse direct attachment.

<a id="openshell-projection-executable-scoped"></a>
<a id="strands-box-projection-subject-agent"></a>

### Who can use the credential and how to withdraw it

|                             | OpenShell                                                                                                                                         | Strands Box 0.3.3                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Who can use the binding?    | One executable per destination, including its descendants                                                                                         | The whole Agent                                                                                                             |
| Who allows it?              | The Agent's [network policy](../../docs/reference/sandbox-policies.md) names the executable, exact host and port within the Installation ceiling. | The Installation administrator approves the Connection Template, grants `credential_source:operate`, and lists each destination host (`port: 443`) in `policy.network.endpoints` for an Agent with a stock Box grant. |
| How does withdrawal finish? | The Worker removes that binding from the running Sandbox and verifies removal. The Agent and its separate repository grant can keep running.      | **Stop the Agent** and confirm Pod retirement. Until then, withdrawal stays pending.                                        |

On **OpenShell** (observed on 0.1.9; OCE now pins 0.1.11), HTTP rules replace the broader port grant, and a `GET` rule also allows `HEAD`. When the Template of a direct binding allows `GET` without `HEAD`, the Driver adds a `HEAD` deny rule; OCC refuses the deployment if that rule would block a `HEAD` the same binding allows on a narrower path. A Plugin binding gets no deny rule: OCC refuses its deployment unless a static Template, or a manual OAuth Template with `methods`, also permits `HEAD` for the same host, port and path. Adding `methods` to a Template can therefore refuse the next deployment of an existing Plugin Agent. OpenShell does not strictly check Bearer format or require TLS. Even a matching plaintext request on port 443 can receive the token. Before it pushes a renewed OAuth token, OCC rechecks the Agent's Source permission, the user's consent and the binding's withdrawal state.

On **Box**, direct access requires Dedicated Codex with a staged model grant. Box lets the Agent start `/usr/bin/curl`; its HTTP rules name no executable. On one host and port, Box refuses a path that is a string prefix of another binding's path or of a public route, even for different methods. The trusted credential service in the Pod supplies the token to Box.

[Withdrawing a Box binding](20261130-box-managed-source.md) blocks new starts and further token delivery to that revision, even with the Worker offline. This can also interrupt renewal for other bindings on that Pod, including Git. Withdrawing an API binding leaves the model eligible for chat.

A running Pod can keep using a static key until retirement, or a cached OAuth token until expiry or retirement. Updating a static Source returns `409` while an active or retained Box revision references it. Retire those revisions before replacing the key.

Withdrawal and Stop cannot cancel a request already sent. Revoke the credential at the provider if access must end there.

## Interface changes

### APIs

- Agent create and edit require `credentialSources[].environment` for direct Template Sources and forbid it on model and repository Sources. Use a unique Source ID and a name matching `^[A-Z][A-Z0-9_]*$` of at most 128 characters. OCC rejects [reserved names](../../packages/contracts/src/secret-bindings.ts) and collisions with Configuration variables (after trimming and resolving aliases), Secret bindings and other credential or Driver variables. Saving the Agent checks the name rule, the other direct names and Secret binding names; an update repeats this only when it changes the Sources or the Configuration. Deployment checks every collision, including Configuration and Plugin variables, against the current Configuration.
- Connection Template create and edit accept `destinations[].methods` for manual OAuth. Changing methods creates a new version.

### IAM

Agent create, update and deploy keep their existing permissions, as does reading the Sandbox policy. Saving a binding also requires `credential_source:operate` on that Source. Deployment requires it for both the caller and the Agent service principal. Withdrawal and Stop require `agent:operate`. No new Roles or permissions.

### Database entities

A forward migration updates PostgreSQL validation for Agent bindings, Template destinations and saved deployment policies. No new tables.

### Driver contracts

A [deployment binding](../../packages/contracts/src/credential-deployment.ts) identifies the direct consumer by `kind: "credential_source"` and `sourceId`. Drivers use existing delivery and removal methods. Strands Box has no separate `allowManagedApiSources` opt-in flag or per-`sourceId` pinning in `stockLauncher.agentGrants[]`; a stock Box grant plus an admin-approved Connection Template, IAM `credential_source:operate`, and `policy.network.endpoints` (`port: 443`) suffice, matching OpenShell parity.

## Simplifications

Reuse the [Credential Source lifecycle](20261124-credential-design-1-0/index.md). One Template can serve multiple Agents without a new grant resource, a Plugin per API or an OpenClaw patch. Keep model login, repository permissions and MCP tool selection with their existing owners.

## Acceptance Criteria

Exercise the Agent API through Fastify, PostgreSQL, TokenService and a controlled HTTPS service.

1. **AC-1** Deploy both Source types through each supported Harness. Verify the frozen version, each placeholder where Agent code reads it, and the real token at the service. Reject missing, duplicate or reserved names, aliases that collide, a name on a model or repository Source, invalid Templates (including wildcard methods), unsupported targets and missing authority.
2. **AC-2** On OpenShell, allow the report read and deny another path, `POST` and `HEAD`. Refuse ambiguous executables, wildcard or overlapping grants and duplicate native Source use. Confirm live withdrawal preserves repository access. Remove the Agent principal's permission and verify OAuth renewal cannot push a token.
3. **AC-3** On Box, use curl with a fixed key, then OAuth across renewal in the same Pod. Verify the immutable static key against its proof. With no expiry, Box must never poll for its replacement. Reject stale Kubernetes resource versions on OAuth updates. Check that children cannot read either credential and the launcher environment holds neither direct token. Refuse Agents without a stock Box grant, unlisted endpoints and overlapping prefixes. Withdraw with the Worker offline. Check that starts and fresh token delivery fail, chat still works and a static update returns `409`. Confirm Stop records `revoked` and unblocks the update.
4. **AC-4** Upgrade PostgreSQL before writing the new bindings. Verify existing model, Plugin and repository revisions remain readable and valid.

<a id="coordination-with-in-flight-credential-10-prs"></a>

## Delivery and verification

Stop old API and Worker instances before migrating. Upgrade the API, Worker and companion together before saving a named binding or a Template with the new method list. Older readers can reject the binding or ignore the method restriction. Once these values are stored, rolling back requires restoring compatible data as well as binaries.

Review the implementation in order. Start with [contracts and migration (#7767)](https://github.com/openclaw/openclaw-enterprise/pull/7767), then [admission and worker delivery (#7769)](https://github.com/openclaw/openclaw-enterprise/pull/7769) and [Sandbox Drivers (#7770)](https://github.com/openclaw/openclaw-enterprise/pull/7770). Live OpenShell and installed Box on ARM64 and AMD64 still need qualification.

<a id="alternatives-and-open-decisions"></a>

## Design decisions

- **Strands Box parity with OpenShell (no extra opt-in toggle or per-`sourceId` pinning):** Strands Box omits any per-Agent `allowManagedApiSources` boolean and rejects per-`sourceId` pinning in `stockLauncher.agentGrants[]` cluster config. Once an Installation administrator approves a Connection Template, grants IAM `credential_source:operate`, and lists the destination host (`port: 443`) in `policy.network.endpoints`, an Agent with a stock Box grant can attach direct Template-associated `credentialSources` without an extra opt-in flag—matching OpenShell's authorization model.
- **Allow admin-approved disjoint `github.com` and `api.github.com` REST routes (no hardcoded host blocklist):** Direct Templates may target `github.com` and `api.github.com` on admin-approved REST routes whose prefixes do not overlap with a [Repository Access](https://github.com/openclaw/openclaw-enterprise/pull/7482) grant (overlapping prefixes remain rejected). Only Installation administrators can create Connection Templates, so the risk is bounded; hardcoding a blocklist for two SaaS hosts hurts operator UX, blocks legitimate non-repository GitHub APIs (such as organization audit or billing endpoints), and would not cover GitHub Enterprise Server. Tradeoff: generic Templates enforce path-based matching rather than repository-ID tracking across renames and do not apply Namespace `apiLimits`, verify full Agent read coverage across a token's repositories, or apply GitHub App token narrowing to personal access tokens, so administrators should prefer Repository Access for repository workflows.

Bearer is the only format here. [Other credential presentations](https://github.com/openclaw/openclaw-enterprise/pull/7385) remain a separate decision for the Credential owners. The Template keeps control of the format.
