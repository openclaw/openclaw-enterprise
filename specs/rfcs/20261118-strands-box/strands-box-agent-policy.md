---
rfc: index.md
---

# Agent-wide Box policy for protected execution

Companion to [RFC-20261118-strands-box](index.md).

At `956764b58f2c5ccb12bb7048fd1ced3d8ca1b5d4`, Box identifies the route but cannot identify
the calling executable. This pilot remains proposed.

## Decision

Grant a route only if **every process in the Agent may use it**. A compromised shell, tool
or MCP server can push, spend quota or send data without learning the key. Separate Agents,
Sandbox identities and policies when rights differ.

An authorized administrator delegates the route explicitly. Choosing Box grants nothing.
Credential use needs [separate authority](index.md#iam), still undecided. No extra opt-in applies.

Before provisioning, require Driver support for the full effective policy and selected RFC-0023
protection level. Preserve admission, connection, dispatch, online authorization and evidence
requirements. Never widen legacy, ambiguous or executable-specific grants, alone or combined.
Preserve enforceable legacy scope. Agent-wide access overlaps every executable restriction on
that route. Reject ambiguous or mixed subjects and unenforceable restrictions, including ports.
Qualify executable enforcement separately.

Bind once per Sandbox to the authenticated current execution. Rebind every replacement, even
on the same revision. Expiry and withdrawal still apply.

## Policy and credential boundary

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryColor: "#F3F4F6"
    primaryBorderColor: "#98A2AE"
    primaryTextColor: "#344054"
    lineColor: "#68798C"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    padding: 10
    subGraphTitleMargin:
      top: 8
      bottom: 12
---
flowchart TB
  subgraph Agent["One contained Agent execution"]
    Shell["Shell"]
    Tool["Tool"]
  end
  Shell -.-> Route
  Tool -.-> Route
  Route["<b>Box Policy</b><br/>Permit the operation"] -.-> Sender
  Auth["<b>OCE authorization</b><br/>Permit the binding"] -.-> Sender
  Sender["<b>Trusted Box parent</b><br/>Inject only with both permits"] -.->|verified TLS| Origin["Admitted provider"]
  classDef policy fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef trusted fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  class Route,Auth policy
  class Sender trusted
  style Agent fill:#FAFBFC,stroke:#D8DEE6
```

- **Box Policy** alone permits network, shell and filesystem operations. Sandbox installs
  admitted Policy and prevents bypass. Deny absent explicit permission. Floors can only deny.
  Reject unsupported representations.
- **OCE** checks IAM and repository or Source policy for the execution, source, destination,
  port, HTTP method and path. Binding and injection require both permissions. The parent checks
  those fields and credential presentation, verifies upstream TLS, replaces only the matching
  placeholder from its vault, refuses dangerous redirects and blocks known disclosures in replies
  and diagnostics.

Trust the host kernel and use providers that do not maliciously encode or reflect credentials.

Before enabling the [split Pod preview](https://github.com/openclaw/openclaw-enterprise/pull/6948),
verify an installed Codex reply, denied requests and key isolation inside Box.

In that preview, `policy.network.experimentalOpenAiModelCredential`
requires dedicated `api_key` Codex and a dedicated least-privilege provider identity. Allow only
`POST https://api.openai.com/v1/responses` on 443. Refuse aliases, managed plugins and standalone
search. The supervisor alone mounts the key read-only and resolves `env://OPENAI_API_KEY`.
Require the fresh per-execution placeholder. Reject missing, malformed or mismatched values.
Callers control query, body and other headers, including models, provider tools and remote MCP
within the key’s rights. The route has no spending limit. Restrict workload writers and enforce
mounts at admission before real use. A later Pod check cannot undo exposure. A component check
with an invented key reached HTTP 401. Stop the old execution and verify retirement before
redeployment. Hold if uncertain. Revoke and replace any key the old execution could read.

## Startup, withdrawal, and audit

Follow [release and withdrawal](strands-box-held-launch.md#ownership-and-release) and
[containment](strands-box-held-launch.md#trust-boundary). Grants cannot release a child. In the
first release, Git withdrawal uses verified Stop, confirmed retirement, and redeployment of a new
revision that keeps model access and removes or narrows Git. In-place withdrawal on the same
running execution and conversation, including readback of the reduction on every copy, is a stretch goal.

Audit admission, use, denial, version changes, and withdrawal by execution and scope. For Stop and
redeployment, record each boundary without secrets or executable attribution:

- Stop admission and the block on issuance, renewal and delivery for all grants of the retiring
  execution,
- the `pending` interval until OCE verifies retirement of that Pod, execution, route and all
  delivered credential copies,
- the last possible credential-use timestamp (or `unknown` when OCE cannot prove that boundary),
- confirmed retirement of the old execution,
- any refused stale copy, rollback to a pre-withdrawal revision, or redeployment that would
  silently restore withdrawn Git access, and
- the grants admitted for the new revision.

## Acceptance criteria

Before wider use, run two real subprocesses in one deployed Agent against the same route and
binding. Grant both permissions without extra opt-in. Through the actual callback and injector,
independently distinguish both requests at the trusted origin and verify the invented sentinel
on each. Neither process may retrieve it.

| Exercise                                                                                                                                      | Required observation                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Select Box. Omit each grant, then both.                                                                                                       | Deny an ungranted route. Refuse binding and injection without credential authority. Verify both refusals together.                       |
| Try legacy, ambiguous and executable-only grants separately, then combined executable grants.                                                 | No Agent-wide access. Preserve enforceable scope, exact dispatch and online checks.                                                      |
| Try ambiguous, mixed or overlapping subjects, unsupported scope, unenforceable executable or port restrictions.                               | Reject each before provisioning. Zero provisioning calls.                                                                                |
| Replace the execution on the same revision. Try the old binding, another Agent and wrong route, destination, port, method or path separately. | Reject each where enforced. Require a fresh binding. Keep the predecessor denied.                                                        |
| Revoke binding with permissive Policy. Separately remove Box Policy. For Git withdrawal, run [AC-5](index.md#ac-5) on the replacement.        | Refuse each fresh request. Missing or stale readback holds startup. Block replacement while retirement is unverified.                    |
| Deny a request on an allowed proxy connection.                                                                                                | Record TCP separately. Zero denied application bytes forwarded, unauthorized injections or provider operations.                          |
| Try forbidden destination, forbidden port and direct egress.                                                                                  | Zero connections.                                                                                                                        |
| Probe control and release.                                                                                                                    | Across all refusals require zero protected disclosures, control mutations or unauthorized releases. Preserve stronger protection levels. |

Limit results to tested source, runtime and deployment.
See the [implementation plan](../../plans/20261118-strands-box.md).
