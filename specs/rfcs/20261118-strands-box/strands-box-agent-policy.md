---
rfc: index.md
---

# Agent-wide Box policy for protected execution

Companion to [RFC-20261118-strands-box](index.md).

Stock Strands Box `v0.3.3` enforces network and credential policy across the entire contained Agent
and cannot identify which child executable sent a request. This pilot remains proposed.

## Decision

Build directly on `#7641`'s whole-Agent (`subject: "agent"`) policy model. Grant a route only when
**every process in the Agent may use it**. A compromised shell, tool, or MCP server can push, spend
quota, or call an admitted API without learning the secret. Separate Agents, Sandbox identities, and
policies when rights differ.

An authorized administrator delegates routes and Source grants explicitly; selecting Box grants
nothing. Before provisioning, OCC/API verifies Driver support for the full effective policy and
selected RFC-0023 protection level:

- **No mixed subjects or widening.** Strictly forbid mixed `subject: "agent"` and `binary` rules in
  one revision. Never widen legacy, ambiguous, or executable-specific grants, alone or combined.
  Preserve legacy executable scope, exact dispatch, and online checks; reject unenforceable
  executable or port restrictions before provisioning.
- **PostgreSQL v8 `standalone` validation (`0102`).** Extend `#7641`'s `0101` validator in follow-up
  migration `0102` so `standalone` revisions admit `subject: "agent"` on `repository`
  `DeploymentRequestMatch` entries—Git smart-HTTP on `github.com:443/{owner}/{repo}.git` and PR
  publication on `POST api.github.com:443/repos/{owner}/{repo}/pulls`—while preserving
  executable-only legacy repository grants.
- **Multi-Source composition.** One Box `v0.3.3` revision can combine a model Source, a GitHub App
  Source, and additional approved managed API Sources (such as Connection Template static or OAuth
  Bearer endpoints) using distinct `[egress.<name>]` sections, distinct placeholders (phantoms), and
  explicit Cedar `policy.dw` permits.

Bind once per Sandbox to the authenticated current execution. Rebind every replacement, even on the
same Agent revision. Expiry and withdrawal still apply.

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

- **Box Policy (`policy.dw`).** Sandbox installs admitted Cedar policy and prevents bypass. Default
  is deny; floors can only deny; unsupported representations are rejected before provisioning.
- **OCE authorization and Box `v0.3.3` injection.** OCC checks IAM, Source, and repository policy
  for execution, destination, port, HTTP method, and path. Injection requires both permits. The
  trusted Box parent verifies upstream TLS, replaces only the matching per-execution phantom from
  its vault or `credsd://` bridge, refuses dangerous redirects, and blocks known disclosures in
  replies and diagnostics.

### Stock Box `v0.3.3` route and GitHub rules

- **Dual presentation from one GitHub App token.** One installation token is exposed through two
  distinct `[egress.<name>]` sections with distinct phantoms: `placement = "basic_auth"`
  (`x-access-token:<token>`) for `github.com:443` smart-HTTP and `Bearer` for `api.github.com:443`.
- **Cedar `http:request` matching and Git Read vs Write.** Box `v0.3.3` Cedar `http:request` rules
  match `host`, `port`, `method`, `path`, and `intercepted` (not query strings). Read-only vs write
  Git enforcement gates `POST /{owner}/{repo}.git/git-receive-pack` by path while permitting
  `GET /{owner}/{repo}.git/info/refs` and `POST /{owner}/{repo}.git/git-upload-pack`. GitHub branch
  and repository rules enforce ref policy; OCE does not enforce per-ref push allowlists.
- **Native GitHub PR publication (C6).** Following
  [RFC-20261126-native-github-pr-publication](../20261126-native-github-pr-publication.md) and
  [Credential Design 1.0](../20261124-credential-design-1-0/index.md), `gh api` uses
  `POST api.github.com:443/repos/{owner}/{repo}/pulls` when the Agent holds Write on the target, the
  Source has verified `pull_requests:write`, Namespace repository policy permits creation, and the
  Agent holds Read or Write on **every** repository in the Source's complete verified token scope.
  GraphQL `gh pr create` inspection and proxy-enforced draft-only PR checks are excluded.
- **Out-of-scope GitHub APIs.** `#7482` PR readback and `#7642` Issues remain out of scope until
  their numeric-path, bounded-query, JSON-body, and executable-vs-agent-subject requirements are
  separately admitted.

Trust the host kernel and use providers that do not maliciously encode or reflect credentials.

In the historical [split Pod preview](https://github.com/openclaw/openclaw-enterprise/pull/6948),
`policy.network.experimentalOpenAiModelCredential` allowed only `POST https://api.openai.com/v1/responses`
on port 443 for dedicated `api_key` Codex using `env://OPENAI_API_KEY`, with no spending limit and
workload-controlled body/tools. Restrict workload writers and enforce mounts at admission; stop and
verify retirement before redeployment, and revoke any key an old execution could read.

## Startup, withdrawal, and audit

Follow [staged release, `credsd://` renewal, and withdrawal](strands-box-held-launch.md#ownership-and-release)
and [containment](strands-box-held-launch.md#trust-boundary). Grants cannot release a child. Live
GitHub App and OAuth token refresh and expired-token refusal run through `credsd://` without
restarting Box. First-release withdrawal uses immediate `pending` state (`503` on new HTTP chat for
required model Sources), refusal of further renewals and deliveries, verified Stop, confirmed
retirement, and redeployment of a new Agent revision. In-place withdrawal without Stop is a stretch
goal.

Audit admission, use, denial, version changes, and withdrawal by execution and scope without secrets
or executable attribution:

- withdrawal or Stop admission (`pending`), `503` chat gating when applicable, and the block on
  issuance, renewal, and delivery for all grants of the retiring execution,
- the `pending` interval until OCE verifies retirement of the Pod, execution, route, and all
  delivered credential copies,
- the last possible credential-use timestamp (or `unknown` when unproved),
- confirmed retirement of the old execution,
- any refused stale copy, rollback to a pre-withdrawal revision, or silent grant restoration, and
- the grants admitted for the new Agent revision.

## Acceptance criteria

Before wider use, run two real subprocesses in one deployed Agent against the same `subject: "agent"`
route and binding. Independently distinguish both requests at the trusted origin and verify the
invented sentinel on each; neither subprocess may retrieve it.

| Exercise                                                                                                                                             | Required observation                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Select Box. Omit route grant, credential grant, then both.                                                                                           | Deny ungranted routes; refuse binding and injection without credential authority; verify both refusals together.                         |
| Try legacy, ambiguous, executable-only, and combined executable grants; try mixed `subject: "agent"` and `binary` rules.                             | Reject mixed or unenforceable subjects before provisioning with zero provisioning calls; never widen legacy executable scope.            |
| Combine model, GitHub App (dual `basic_auth` + `Bearer` phantoms), and an approved Connection Template API Source in one revision.                   | Each `[egress.<name>]` injects only its matching phantom on its admitted host/method/path; cross-route phantom reuse is denied.          |
| Exercise Read-only vs Write Git and C6 PR publication (`POST /repos/{owner}/{repo}/pulls`) with partial vs complete Source read coverage.            | Read-only denies `POST /git-receive-pack`; missing Source read coverage withholds PR creation; `#7482`/`#7642` routes are refused.       |
| Replace the execution on the same revision. Try the old binding, another Agent, and wrong route, host, port, method, or path separately.             | Reject each where enforced; require a fresh binding; keep the predecessor denied.                                                        |
| Revoke binding with permissive Policy; remove Box Policy separately; run [AC-5](index.md#ac-5) Stop-and-redeploy withdrawal and expiry trials.       | Refuse fresh requests; stale readback holds startup; unverified retirement keeps withdrawal `pending` and blocks replacement.            |
| Deny a request on an allowed proxy connection; try forbidden destination, forbidden port, and direct egress; probe control and release interfaces.   | Zero denied application bytes forwarded, unauthorized injections, direct connections, disclosures, control mutations, or bad releases.   |

Limit results to tested source, runtime, and deployment. See the
[implementation plan](../../plans/20261118-strands-box.md).
