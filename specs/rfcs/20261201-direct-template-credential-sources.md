---
status: Proposed
implementation_status: Partially implemented
author: freeqaz
---

# Proposal: Give an Agent access to an approved REST API

- **ID** RFC-20261201-direct-template-credential-sources
- **Created** 2026-12-01
- **Last updated** 2026-12-03
- **RFC PR** [#7766](https://github.com/openclaw/openclaw-enterprise/pull/7766)

## Summary

An Agent operator attaches a ready `static` or `manual` OAuth Credential Source in `credentialSources`, with a placeholder name. Its [Connection Template](../../docs/reference/connection-templates.md) decides which requests carry the token. This needs no Plugin and no new permission, on OpenShell and Strands Box.

## Motivation

Today a Template-associated Source reaches an Agent only through a Plugin Driver; attaching one in `credentialSources` returns `409`. That blocks Dedicated Codex, whose Plugins select no Template Sources, and makes a team maintain a Plugin Driver to send one token to one API.

## Proposal

### Example

Goal: an Agent may `GET https://reports.example.test/v1/daily` and nothing else.

| Who                                  | What                                                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| Installation administrator           | Creates a Connection Template: `reports.example.test`, port `443`, `GET /v1/daily`                                |
| User with `credential_source:create` | Enrolls a static key or [connects OAuth](0027-agent-oauth-connections/index.md); TokenService returns a Source ID |
| Agent operator                       | Adds the entry below to the draft's `credentialSources`                                                           |
| OCC                                  | Checks the binding at save and at deployment, then freezes it in the revision (D3)                                |
| Sandbox proxy                        | Replaces the placeholder with the token on `GET /v1/daily` only                                                   |

```json
{ "sourceId": "cs_4f418ef3-192c-4a21-accb-8b65eca4be27", "environment": "REPORTS_TOKEN" }
```

Agent code reads the placeholder from `REPORTS_TOKEN` and sends it as a Bearer token. A Dedicated OpenClaw tool gets it through a reader (D12).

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
  O["<b>OCC</b><br/>Approved requests, token"]
  A["<b>Agent code</b><br/>Holds placeholder"]
  P["<b>Sandbox proxy</b><br/>Checks each request"]
  R["<b>Reports API</b><br/>Receives token"]
  D["<b>No match</b><br/>No token sent"]
  O -.->|delivers| P
  A -.->|placeholder| P
  P -.->|match| R
  P -.->|otherwise| D
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef outside fill:#F1EEF5,stroke:#A091AD,color:#3A3243
  class P,D gate
  class R outside
```

Dashed arrows are proposed.

### Design decisions

| #   | Decision                                                                                                                                    | Why                                                                                             | Rejected alternative                                     | Consequence or limit                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| D1  | The Template sets each route (host, port, path, method); the Agent draft names a Source and a placeholder                                   | Only Installation administrators edit Templates                                                 | Routes on the draft                                      | New route: new Template version and redeploy                                                                                                           |
| D2  | Agent code holds a placeholder; the proxy fills the `Authorization` header                                                                  | Agent code never reads the token                                                                | Token in an environment variable                         | The client writes `Bearer`; a direct binding offers no other header                                                                                    |
| D3  | The revision freezes the Template version and approved requests                                                                             | Template edits cannot alter a running Agent                                                     | Reading the Template per request                         | Edits apply on redeploy; [withdrawal](../../docs/reference/credential-sources/withdrawal.md) acts sooner                                               |
| D4  | Reuse `credential_source:operate`                                                                                                           | It already gates Source use                                                                     | A permission or grant per API                            | A Source operator can attach it to any Agent they edit                                                                                                 |
| D5  | Every route uses a DNS host and port `443`                                                                                                  | Both runtimes enforce it                                                                        | IP addresses and other ports                             | One other route disqualifies the Template                                                                                                              |
| D6  | A path allows any query string                                                                                                              | Saved rules hold only method and path                                                           | Query rules on the Template                              | Approve a path only if every query is acceptable                                                                                                       |
| D7  | OpenShell: a `GET`-only route gets a `HEAD` deny rule                                                                                       | OpenShell 0.1.11 matches `HEAD` to `GET` rules                                                  | Requiring `HEAD` on the Template, as Plugins do          | Deployment is refused if the deny rule would block a `HEAD` the binding allows on a narrower path                                                      |
| D8  | Strands Box is supported despite the weaker withdrawal below                                                                                | Box cannot drop one binding from a running Pod                                                  | Waiting for Box to do both                               | A pending withdrawal blocks starts and renewal for every Source on the revision                                                                        |
| D9  | Box: no opt-in flag, no per-Source pin                                                                                                      | Template, permission and endpoint list already need an administrator                            | `allowManagedApiSources`; a Source list in `agentGrants` | The named Agent can attach any Source it may operate, if its hosts are listed                                                                          |
| D10 | `github.com` and `api.github.com` are allowed outside [Repository Access](../../docs/reference/repository-credentials.md) routes            | Audit and billing APIs are legitimate; a blocklist misses GitHub Enterprise Server              | A host blocklist                                         | No repository-ID tracking, `apiLimits` or App token narrowing                                                                                          |
| D11 | `manual` Templates without `methods` and MCP discovery stay with Plugins; Agents without a Sandbox are refused                              | Plugins supply methods or tools; a Sandbox enforces routes                                      | Missing `methods` meaning every method                   | Add `methods` to make a Template attachable                                                                                                            |
| D12 | Dedicated OpenClaw: a tool reads the placeholder from the `directCredentialPlaceholders` record in the worker's tool data, through a reader | OpenClaw gives a tool a fixed environment without the placeholder variable                      | Relying on the worker variable                           | A tool command runs under the reader ([#7995](https://github.com/openclaw/openclaw-enterprise/pull/7995))                                              |
| D13 | OCC custody: a static rotation or OAuth renewal rechecks each recipient Agent on the pushed Source only                                     | A lost permission on another Source must not stop a rotation for Agents that share the Provider | Rechecking every Source a recipient binds                | A recipient that lost `credential_source:operate` on the pushed Source stops the push until its binding is withdrawn or the grant is restored          |
| D14 | Every process in the Sandbox may use a binding on its approved routes; OpenShell renders each route for any executable (`/**`)              | The Agent picks the arguments of an allowed executable, and OpenShell also matches ancestors    | One executable per host, from a saved Agent network rule | The Template alone approves a host; a saved exact rule for it is narrowed to the Template routes on port `443`; a wildcard rule covering it is refused |

### OpenShell and Strands Box

|                       | OpenShell 0.1.11                                                                   | Strands Box 0.3.3                                                                       |
| --------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Who can use a binding | Every process in the Sandbox                                                       | Every process in the Sandbox                                                            |
| Withdrawal            | Live; the Agent keeps running                                                      | Pending until Stop retires the Pod                                                      |
| Harness               | Dedicated Codex, Dedicated OpenClaw                                                | Dedicated Codex                                                                         |
| Setup                 | Nothing beyond the Template; OpenShell renders each route for any executable (D14) | `stockLauncher.agentGrants` names the Agent; `policy.network.endpoints` lists each host |

### Limits and risks

- The destination receives the real token; the proxy inspects neither request body nor response.
- Any process in the Sandbox can use a binding on its approved routes (D14). The Sandbox, the Template and withdrawal are the boundary; no rule names a program.
- OpenShell requires neither TLS nor a `Bearer` prefix: a matching plaintext request on port `443` can receive the token.
- A running Box Pod keeps a static key until it retires, and a cached OAuth token until expiry.
- OpenShell: Plugin bindings get no deny rule, so adding `methods` without `HEAD` to a Template can refuse a Plugin Agent's next deployment.
- Dedicated OpenClaw: the worker gets the placeholder variable and a `directCredentialPlaceholders` record in its tool data. A tool sees neither without the reader (D12), and tool use is not yet demonstrated live.
- OCC custody: before a push, OCC rechecks each recipient Agent's `credential_source:operate` grant on the pushed Source, the user's consent and the withdrawal state (D13).
- OpenShell TokenService Driver (a preview for disposable development Installations): a direct binding attaches the Source's own Provider, and the Gateway renews and propagates a rotation alone. OCC does not recheck the Agent's permission then, so access continues until the binding is withdrawn.
- A sent request cannot be recalled; revoke the credential at the provider.

## Interface changes

### APIs

| Change  | Operation                           | Behavior                                                                                                                                                                                              |
| ------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Changed | Agent create and edit               | `credentialSources[].environment`: required on a direct Template Source, refused on model and repository Sources ([name rules](../../docs/reference/credential-sources.md#bind-a-source-to-an-agent)) |
| Changed | Connection Template create and edit | `destinations[].methods`: accepted for `manual` OAuth; a change creates a new version                                                                                                                 |

### IAM

| Operation      | Required permission (all existing)                                         |
| -------------- | -------------------------------------------------------------------------- |
| Save a binding | The Agent permission and `credential_source:operate` on the Source         |
| Deploy         | `credential_source:operate` for the caller and the Agent service principal |
| Withdraw, Stop | `agent:operate`                                                            |

### Database entities

One forward migration widens three validators: Agent `credentialSources`, `manual` Template destinations and saved deployment policies. No new table.

### Driver contracts

A [deployment binding](../../packages/contracts/src/credential-deployment.ts) gains the consumer `{ kind: "credential_source", sourceId }`. Drivers use their existing delivery and removal methods.

## Simplifications

This reuses the [Credential Source lifecycle](20261124-credential-design-1-0/index.md). It adds no grant resource, no Plugin per API and no OpenClaw patch.

D14 removes the executable from every OpenShell credential route. For those routes it replaces these earlier statements, which stay as written in their RFCs:

- Git routes "for approved executable paths" in [Per-Agent repository network policy](20261119-repository-network-policy.md#request-lifecycle).
- "The exact Codex executable" in [Codex device login](20261124-credential-design-1-0/codex-device-login.md#renewal-and-delivery) and "on the selected executable" in the [TokenService cutover contract](20261124-credential-design-1-0/tokenservice-cutover-contract.md#source-lifecycle).
- The executable restriction and the selected-executable artifact consumer in [hosted plugin requests](20261124-credential-design-1-0/hosted-plugin-requests.md#proposed-decision).
- Injection that matches the executable in [Installation credential ownership](20261124-credential-design-1-0/installation-credential-ownership.md#prepare-an-agent-revision).
- The Installation ceiling check on the request derived for a credential route, in [Installation credential ownership](20261124-credential-design-1-0/installation-credential-ownership.md#prepare-an-agent-revision) and [hosted plugin requests](20261124-credential-design-1-0/hosted-plugin-requests.md#proposed-decision). The Template, or the fixed model preset, approves the host. The ceiling still bounds network grants without a credential. This is in effect for direct routes (#8042) and proposed for the model route (#8046).

Still tied to an executable: network grants without a credential, Plugin and managed MCP routes, pull request creation, the repository metadata request and the Codex artifact rules.

## Acceptance Criteria

Run through the Agent API with Fastify, PostgreSQL, TokenService and a controlled HTTPS service.

| AC   | Setup                                                         | Must hold                                                                                                                                                                                                                                                                                                                                                                      |
| ---- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-1 | Both Source types, each supported Harness                     | Frozen Template version in the revision; placeholder where Agent code reads it; real token at the service. Refused: missing, duplicate or reserved name; colliding alias; name on a model or repository Source; invalid Template (wildcard methods included); unsupported target; missing permission.                                                                          |
| AC-2 | OpenShell                                                     | Report read allowed from `curl` and from `node` with no saved network rule; another path, `POST` and `HEAD` denied. Refused: a saved wildcard rule covering the host; overlapping routes between bindings; duplicate native Source use. Live withdrawal keeps repository access. With OCC custody, no OAuth push once the Agent principal loses its permission on that Source. |
| AC-3 | Box, curl: static key, then OAuth across a renewal in one Pod | Static key matches its proof and is never polled; stale OAuth update rejected. Children and the launcher environment hold no credential. Refused: no stock grant; unlisted endpoint; overlapping prefix. Worker offline: withdrawal blocks starts and token delivery, chat works, static update returns `409`. Stop records `revoked` and unblocks the update.                 |
| AC-4 | Upgrade                                                       | PostgreSQL migrated before a new binding is written; existing model, Plugin and repository revisions stay readable and valid.                                                                                                                                                                                                                                                  |

## Delivery and verification

- Upgrade: stop old API and Worker instances, migrate, then upgrade API, Worker and companion together before saving a binding or a Template with `methods`. A release before this one refuses the migrated database, so a rollback must restore data as well as binaries.
- Landed: [#7767](https://github.com/openclaw/openclaw-enterprise/pull/7767) contracts, [#7769](https://github.com/openclaw/openclaw-enterprise/pull/7769) admission, [#7770](https://github.com/openclaw/openclaw-enterprise/pull/7770) Sandbox Drivers, [#7861](https://github.com/openclaw/openclaw-enterprise/pull/7861) Console, [#8000](https://github.com/openclaw/openclaw-enterprise/pull/8000) delivery fixes (D13, Box OAuth renewal), [#7999](https://github.com/openclaw/openclaw-enterprise/pull/7999) Console fixes, [#8042](https://github.com/openclaw/openclaw-enterprise/pull/8042) direct routes for any executable without a saved network rule (D14).
- Open: [#7995](https://github.com/openclaw/openclaw-enterprise/pull/7995) the Dedicated OpenClaw tool reader (D12).
- Open drafts for D14: [#8047](https://github.com/openclaw/openclaw-enterprise/pull/8047) renders repository Git routes for any executable and [#8046](https://github.com/openclaw/openclaw-enterprise/pull/8046) the model credential route.
- Not yet qualified: live OpenShell; installed Box on ARM64 and AMD64.

## Unresolved questions

Decided on 2026-12-03: Strands Box (D8, D9, AC-3) and `manual` OAuth ship in the first release, the Dedicated OpenClaw tool-data record stays (D12), and every process in a Sandbox may use a binding (D14).

One question remains for a follow-up RFC:

- OpenShell TokenService custody: should a Worker-side authority detach a direct binding whose Agent lost its permission? Until then the renewal check in AC-2 holds for OCC custody only.
