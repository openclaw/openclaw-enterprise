---
rfc: index.md
---

# Repository broker coverage before removal of the local token mode

[Retirement proposal](index.md) · Source review of [main at `c86fd5324e`](https://github.com/openclaw/openclaw-enterprise/tree/c86fd5324e00012b5579dd7603073e529397164a)

The installed GitHub App broker remains supported. The local mode described
below was retired in [#8205 · Remove the development GitHub token mode](https://github.com/openclaw/openclaw-enterprise/pull/8205).

[**Standalone**](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/repository-credentials.ts) describes the executable. **Prepared** describes one of its
two credential modes. **Skipper** names the installed test that runs
an ordinary Dedicated Codex Agent in prepared mode. The [Installation selector](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/composition/installation-config.ts#L666-L685)
calls the prepared sender `native`. That label can be confusing because
both this sender and Source-backed Agents run ordinary Git.

| Caller                                                                 | Where the authenticated request goes                                                                  | Proposal                           |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------- |
| Dedicated Codex on single-cluster Kubernetes Compute without a Sandbox | A Worker sidecar sends it with a prepared GitHub App token.                                           | Retire managed private Git here.   |
| Local operator or Compose client                                       | The same broker uses an explicitly supplied development token.                                        | Retire this mode too.              |
| Agent with a Git Source                                                | Its paired Sandbox and Credential Proxy enforce the admitted routes. TokenService supplies the token. | Keep. No broker runs on this path. |

[Remove Credential Gateway, Refresh, and Legacy Egress Proxy Drivers (#7413)](https://github.com/openclaw/openclaw-enterprise/pull/7413) removed
the separate protected Git sender. The broker still uses the token and
draft handling that the two senders shared.

## What the installed broker does

The [custom production profile](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/guides/deploy/installation-profiles.md#L88-L92)
can enable the broker. [Helm](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/deploy/helm/openclaw-enterprise/values.yaml#L144-L148)
leaves it off by default. The [profile renderer](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/scripts/render-installation-profile.ts#L2301-L2315)
requires `prepared-git` and a custody Secret. The Installation selects
`repository.nativeSender` with `repository.preparedGitHub` and a
[configured registry](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/composition/installation-config.ts#L1459-L1485).
The chart installs an internal HTTPS Service, TLS and private sockets.

[Selecting this sender](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/composition/installation-config.ts#L1704-L1707)
makes [Kubernetes Compute](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/drivers/compute/kubernetes/index.ts#L4946-L5001)
require Dedicated Codex. Compute runs Codex in its own Pod. Embedded
OpenClaw shares the Gateway Pod and cannot use this sender. Model login
is independent of the broker session.

Locally, [`occ dev up` with k3d](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/internal/occdev/repository_k3d.go)
can select the same setup with `OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY`.
The QA Compose
[relay](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/tests/helpers/qa-repository.ts) reaches the installed sender. Neither adds a new credential mode.

The Worker opens a session over a private socket and binds it to the admitted
Agent revision. Compute installs a short-lived session bearer, client settings
and CA in the runtime.
The Agent gets no GitHub token. The bearer identifies the session. It cannot
identify which person asked the Agent to push.
The Worker keeps the App signing and custody keys. It prepares and renews
repository-scoped installation tokens in the background. A Git command cannot
request a fresh token. The diagram shows one current push after preparation.

```mermaid
sequenceDiagram
    participant A as Dedicated Codex
    participant B as Broker
    participant W as Worker
    participant G as GitHub
    A->>B: HTTPS push with session bearer
    B->>B: Check repository and refs
    B->>W: Send session and request digest
    W->>W: Recheck authority
    alt Denied or no usable token
        W-->>B: Refuse
        B-->>A: No push sent
    else Authorized
        W->>W: Record possible use
        W-->>B: Token and send deadline
        B->>G: Push once over TLS if still permitted
        B-->>A: Report result or uncertain dispatch
    end
```

- [`git-only`](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/drivers/repo/github/access/warm-registry-factory.ts#L31-L71)
  requires `git-write` and one exact writable branch per grant. Clone and
  fetch can read the repository. The broker checks the actual receive-pack
  commands even if the client bypasses its hook. The allowed ref can still
  be force-updated or deleted. The broker does not review file contents.
- [`git-and-draft-pr`](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/reference/repository-credentials/prepared-native-git.md#let-the-agent-open-a-draft-pull-request)
  adds `oce-github pr-create --draft`. The broker checks the head, base and
  body. Agents and revisions with the same grant share one draft allowance.
  Closing the PR does not reset it. A lost reply can mean GitHub created the
  draft. Inspect GitHub and retain the receipt. Do not resend.
- [Withdrawal](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/flows/repository-credentials.md#4-reserve-acquire-and-dispatch)
  prevents new permits. An issued permit can still start one send before its
  original deadline unless cancelled. The original owner retains evidence for
  session closure, possible use and token retirement, even after Agent deletion.
- Operators can review and remove standing approvals separately. To open a
  successor session for the same execution, the [Worker needs fresh evidence](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/worker/repository-credentials.ts#L773-L796)
  that the execution still matches. The bundled Kubernetes Compute Driver
  does not supply the [optional check](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/worker.ts#L1672-L1678).
  A standing approval alone cannot open that session. The installed test
  uses a finite session.

This mode accepts [configured HTTPS origins and CA trust](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/composition/repository-credentials/config.ts#L92-L156).
It does not provide SSH, LFS, general REST, GraphQL or installation-wide
access. Selecting a Sandbox alongside this sender fails. No failed Sandbox
operation falls back to it.

## What the local service adds

Operators can run the [service and clients](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/package.json#L54-L60)
with `pnpm credentials:start`, `credentials:operator` and `credentials:client`,
or with [Compose](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/deploy/examples/repository-credentials/compose.development-token.yaml).
`github-token` requires a protected token file, `developmentOnly: true` and
`--development-authority`. An operator opens a session without an Agent
revision. The client receives a session bearer. Neither Helm nor `occ dev up`
selects this mode. The token owner controls rotation and revocation.

The [development service](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/reference/repository-credentials/development-token.md#scope)
checks Git refs and allows selected repository REST operations by profile,
including issue, comment and PR writes. Optional read-only GraphQL requires
a fine-grained token and excludes `git-read`. Reads can span the token's
repositories. Mutations such as those used by `gh pr create` fail. Source Git
provides no equivalent general API session.

The service already rejects `github-app` and `github-app-registry` signing
modes. `github-prepared-git-registry` requires a bound opening from the Worker.
The private `/v1/sessions` API is still in use. Its URL version is separate
from the [stored admission protocol](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/backends/repository-credentials/receipt-store.ts#L94-L121).
Fresh prepared sessions use protocol 3. Old protocol 1 records support lookup,
fencing, status and close without issuing another bearer. The alternate
Backend in [conformance](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/tests/conformance/repository-credentials-backend-conformance.test.ts) is a test fixture.

## What Credential Design 1.0 covers

[Source-backed Git](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/reference/repository-credentials/access-levels.md#native-git-delivery)
keeps the Agent's grants separate from the token, which can cover several
repositories. Read allows discovery, clone and fetch. Write adds push. The
Proxy restricts token injection to admitted routes. Those rules do not
check Git refs or PR fields.

Administrators can use a configured registry or
[manage grants on GitHub App Clients](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/reference/repository-credentials/access-levels.md#console-managed-access).
The [registry check](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/drivers/repo/github/access/registry.ts#L478-L502)
refuses Write when a push-ref restriction applies.

For `gh api --method POST /repos/{owner}/{repo}/pulls` the Agent needs Write on the
target and at least Read on **every repository the token covers**. A request
body can name a fork head. The App token and Namespace policy must permit
PR creation. Missing Read withholds publication even when Git push works.
The publication route grants no general GitHub API access.

- **OpenShell** supports Dedicated Codex. Dedicated OpenClaw requires service
  mode. Either OpenClaw Control Plane (OCC) or OpenShell can own the
  token. Keep renewal, withdrawal for the affected revision and access for
  authorized peers sharing the Source.
  The [OpenShell publication rule](../20261126-native-github-pr-publication.md)
  selects `gh`. Stock OpenShell can also match descendants and plaintext
  HTTP on port 443. Stock `gh` uses verified TLS.
- **[Managed Strands Box](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/reference/drivers/strands-box.md#repository-access-and-direct-api-sources)**
  supports Dedicated Codex with OCC TokenService,
  explicit Agent Repository access and the Git endpoint. Adding
  `api.github.com:443` enables eligible PR and metadata routes. Box enforces
  [whole-Agent rules](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/apps/controller/src/composition/strands-box-credential-admission.ts#L61-L108)
  and has different [withdrawal limits](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/reference/credential-sources/withdrawal.md#remove-git-write-access-from-one-strands-box-agent).
  Stop and redeploy to change the running grant. Dedicated-key mode has no Git.

## Independent readers and tools

Keep both ways to read public data without supplying a GitHub credential.

- An admitted repository can allow `GET /repos/{owner}/{repo}` under the
  Sandbox ceiling. On OpenShell the rule matches `/usr/bin/curl`, method and
  exact path. Callers can supply headers and queries. GitHub returns the
  ordinary response. Withdrawing the Git Source leaves the public rule in
  place. Managed Box permits the same method and path for the Agent when
  the API endpoint is configured.
- The optional [`publicGithubRead` Service](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/reference/public-github-reads.md)
  serves selected ordinary Dedicated Codex revisions without a Sandbox or
  App. Callers name a public repository. The Service reads only supported
  paths on GitHub, including small public files. It forwards no caller headers.

Keep ordinary networking, independent Plugin authorization, stock Git and
`gh`, and the [Source PR skill](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/deploy/runtime/repository-credentials/github-repository-rest/SKILL.md)
even though it lives under `repository-credentials`. Local GitHub token
retirement does not change Codex credential enrollment.

## What the tests establish

| Evidence                                                                                                                                                                                  | Meaning for retirement                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Installed Skipper run](https://github.com/openclaw/openclaw-enterprise/actions/runs/47255363906/job/144781877588) at `bee023caee`                                                        | Full Integration ran a packaged Agent on k3d with controlled Git and model peers. It checked push, rejected refs, draft, withdrawal during fetch and continued chat. Retire the broker scenario and its [release checks](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/scripts/ci/skipper-release.ts). Keep independent Agent coverage. |
| [Opt-in GitHub QA](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/testing/ci/qa-advisory.md#scenarios)                                | `git-write` and `git-push-denied` exercise real GitHub with `git-only`. Retire those exact-ref expectations. Report native grant checks separately.                                                                                                                                                                                                                                     |
| [Container, live and image checks](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/docs/testing/repository-credentials.md)                  | Remove broker client isolation and development-token smoke, the broker image compatibility probe and its upgrade dependency. Keep unrelated chart, image and Source tests in mixed suites.                                                                                                                                                                                              |
| [PostgreSQL integration](https://github.com/openclaw/openclaw-enterprise/blob/c86fd5324e00012b5579dd7603073e529397164a/tests/integration/postgres-prepared-repository-git-broker.test.ts) | Replace session-specific cases with populated upgrade checks. Keep coverage of the shared issuer, grant withdrawal and recovery.                                                                                                                                                                                                                                                        |

The installed run establishes a working deployment path. Customer use is
unknown. The opt-in GitHub checks describe existing coverage and were not
run for this proposal.
