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

Selecting Box grants nothing. An authorized administrator delegates routes and Sources.
Before provisioning, OCC/API checks the full policy and selected RFC-0023 protection level.

- Reject mixed `subject: "agent"` and `binary` rules, even across grants. Never widen legacy,
  ambiguous, or executable-specific grants. Preserve exact dispatch and online checks. Reject
  executable or port restrictions the Driver cannot enforce.
- Use the [repository validator](index.md#database-entities) for Git and GitHub API grants to the whole Agent.
- Give the model, GitHub App, and approved managed API Sources (including Connection Template
  static or OAuth Bearer endpoints) distinct `[egress.<name>]` sections, placeholders (phantoms),
  and Cedar `policy.dw` permits.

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

- **Box Policy (`policy.dw`).** Sandbox installs admitted Cedar policy and prevents bypass. Deny by
  default. Floors can only deny. Reject unsupported policy before provisioning.
- **OCE authorization and Box `v0.3.3` injection.** OCC checks IAM, Source, and repository policy
  for execution, destination, port, HTTP method, and path. Injection requires both permits. The
  trusted Box parent verifies upstream TLS, replaces only the matching per-execution phantom from
  its vault or `credsd://` bridge, refuses dangerous redirects, and blocks known disclosures in
  replies and diagnostics.

### Stock Box `v0.3.3` route and GitHub rules

The same GitHub App installation token serves Git on `github.com` and REST operations on
`api.github.com`. Sandbox renders a separate `[egress.<name>]` section and phantom for each host.
Box admits the REST operations only when the Agent endpoint `api.github.com:443` is configured.

| Operation          | Route                                                                                                                            | Presentation                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Native Git         | `github.com:443/{owner}/{repo}.git`                                                                                              | `placement = "basic_auth"`, `x-access-token:<token>` |
| PR creation        | `POST api.github.com:443/repos/{owner}/{repo}/pulls`                                                                             | `prefix = "token "`, `Authorization: token <token>`  |
| Issue creation     | `POST api.github.com:443/repos/{owner}/{repo}/issues`                                                                            | Same as PR creation                                  |
| Issue and PR reads | `GET api.github.com:443/repos/{owner}/{repo}/{issues,pulls}/**` and `GET api.github.com:443/repositories/{id}/{issues,pulls}/**` | Same as PR creation                                  |

**Git.** Cedar matches `host`, `port`, `method`, `path`, and `intercepted` on `http:request`.
Read allows `POST /git-upload-pack`. Only Write allows `POST /git-receive-pack`. Both allow
`GET /info/refs`, including receive-pack discovery. Stock Box cannot distinguish the `service`
query. Refuse policies that require [query enforcement](../20261124-credential-design-1-0/github-app-template-policy.md). GitHub enforces branch and repository rules.

**PR creation (C6).** Follow [native PR publication](../20261126-native-github-pr-publication.md)
and [Credential Design 1.0](../20261124-credential-design-1-0/index.md). Require all three conditions.

- The Agent holds Write on the target.
- The Source has verified `pull_requests:write` and Namespace policy allows creation after API limits.
- The Agent holds **Read or Write on every repository** in the Source's complete verified token scope.

The body can name a different head repository. GitHub accepts any permitted head and base,
non-draft creation, and conversion of an existing issue into a PR. Box cannot enforce draft-only
publication.

**Issue creation.** Follow the [issue creation rules](../../../docs/reference/repository-credentials/access-levels.md#console-managed-access).
On a Console-managed account, Write can include issue creation. The App and Source need
`issues:write`. Check the effective grant on **every repository on the token**, including
Namespace limits and the Agent's reviewed selection. If any repository lacks Write or issue
creation authority, omit the issue POST for the whole token. Keep independently eligible routes.
GitHub processes the full request, including any parent issue link.

**Issue and PR reads.** Follow the [read rules](../../../docs/reference/repository-credentials/access-levels.md#reading-private-issues-and-pull-requests).
The App, Source and Namespace must allow at least read access to both Issues and Pull requests
on every repository on the token. The Agent's Read or Write grants must cover exactly that set.
Admit the collections and their descendants by verified name and numeric repository ID.
GitHub can use the ID form in pagination links.

**Boundary.** Box matches the host, port, method and path. It checks the path independently
of the query string. It does not restrict JSON fields on the two creation routes. GitHub applies
the token's repository and permission limits. If a grant requires a query or body restriction,
reject it unless the selected Driver can enforce that restriction.

Box refuses read paths that contain `%`, `;` or `//`. After `/issues/` or `/pulls/`, it also
refuses `..` or `.+` followed by another dot. An origin could normalize these paths across the
repository boundary. Exclude GraphQL, other credentialed API families and other issue or PR
writes. The separate [public metadata request](../../../docs/reference/repository-credentials/access-levels.md#public-repository-metadata)
uses no credential.

**Replacement tokens.** Before each renewal, TokenService checks the same installation and Source,
complete repository scope, and permission ceiling against the admitted routes, current Namespace
API limits, and Agent grants. Withhold the replacement from every route if scope is stale, wider, or
unverified. Renewal cannot add routes to a running revision. Admit a new revision for wider access.
PR creation still requires full read coverage. Git alone can serve a narrower grant.

Each presentation expires at the earlier of token expiry and its Agent grant deadline, even offline.
Reject finite grants if the selected profile cannot enforce that deadline. Other Agents retain their
own grants on the shared Source.

Trust the host kernel and use providers that do not maliciously encode or reflect credentials.

In the historical [split Pod preview](https://github.com/openclaw/openclaw-enterprise/pull/6948),
`policy.network.experimentalOpenAiModelCredential` allowed only `POST https://api.openai.com/v1/responses`
on port 443 for dedicated `api_key` Codex using `env://OPENAI_API_KEY`, with no spending limit and
workload-controlled body/tools. Restrict workload writers and enforce mounts at admission. Stop and
verify retirement before redeployment, and revoke any key an old execution could read.

## Startup, withdrawal, and audit

Follow [staged release, renewal, and withdrawal](strands-box-held-launch.md#ownership-and-release)
and [containment](strands-box-held-launch.md#trust-boundary). Audit admission, use, denial, version
changes, and withdrawal by execution and scope. Record when the block took effect, the pending
interval, required chat refusals, retirement proof, last possible use or `unknown`, and replacement
grants. Record refusals of stale copies, rollback, and silent restoration. Omit secrets and executable
attribution.

## Acceptance criteria

Before wider use, run two real subprocesses in one deployed Agent against the same `subject: "agent"`
route and binding. Independently distinguish both requests at the trusted origin and verify the
invented sentinel on each. Neither subprocess may retrieve it.

| Exercise                                                                                                                            | Required observation                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Omit the route grant, the credential grant, then both.                                                                              | Deny ungranted routes. Refuse unauthorized binding and injection. Verify both refusals together.                      |
| Try legacy, ambiguous, executable-only, combined executable, and mixed subjects.                                                    | Reject mixed or unenforceable rules before provisioning. Never widen executable scope.                                |
| Combine model, both GitHub App phantoms, and an approved Connection Template API.                                                   | Inject only on the matching phantom and admitted host, method, and path. Deny cross-route reuse.                      |
| Try receive-pack discovery and push under Read, then Write.                                                                         | Record discovery reaching the origin. Permit the push POST only with Write.                                           |
| Try C6 with partial and complete Source read coverage.                                                                              | Withhold PR creation without full coverage.                                                                           |
| Compare issue creation with eligible Write grants and with a Read selection.                                                        | Admit the full POST only with Write throughout the token scope. Keep permitted Git reads.                             |
| Read a fresh private issue through the running Agent. Request an issue outside its selection.                                       | Verify the private result and an enforced Box denial. A model refusal alone is insufficient.                          |
| Follow a numeric pagination link. Try guarded paths, GraphQL and other issue or PR writes.                                          | Admit the selected read and refuse the excluded requests.                                                             |
| Widen the issuer's repository scope between tokens.                                                                                 | Withhold the wider token from every route.                                                                            |
| Let one Agent's grant expire with Worker offline and a provider-valid token.                                                        | Refuse new uses of this credential at the deadline. Verify a separately authorized peer can still use its grant.      |
| Replace the execution on the same revision. Vary binding, Agent, route, host, port, method, or path separately.                     | Require fresh binding. Reject the predecessor and each mismatch.                                                      |
| Revoke the binding with permissive policy. Remove Box policy separately. Run [AC-5](index.md#ac-5).                                 | Stale readback holds startup. Deny renewal while pending. Confirm the retired execution cannot send.                  |
| Deny a request on an open proxy connection. Probe forbidden destinations, ports, direct egress, and control and release interfaces. | No denied application bytes, unauthorized injection, direct connection, disclosure, control mutation, or bad release. |

Limit results to tested source, runtime, and deployment. See the
[implementation plan](../../plans/20261118-strands-box.md).
