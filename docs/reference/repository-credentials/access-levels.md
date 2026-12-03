# GitHub access levels

For Credential Design 1.0, choose repository **Read** or **Read/write**.
TokenService supplies credentials for admitted Git operations. Either access
level can permit [public repository metadata](#public-repository-metadata).
Read/write (Contributor) can also authorize [pull request creation](#pull-request-creation)
and [issue creation](#issue-creation). Either level can permit
[Actions read](#actions-read) when the GitHub App and Namespace allow it.
The prepared broker and deprecated protected profiles documented below are outside 1.0.

## Registry profiles

The registry's `namespaces[].profiles` lists the access modes that Agents in that
OCE Namespace may select for the repository. An Agent's
`repositoryAccess.repositories[].profile` selects one allowed mode. OCE rejects a binding
whose profile is not allowed by the Namespace policy.

| Profile             | Permission selection                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `github-repository` | Requests at most the registry's explicit `permissions` map for the selected repositories. |
| `git-read`          | Requests the predefined read-access profile.                                              |
| `git-write`         | Requests the predefined contribution profile.                                             |
| `git-full`          | Requests the predefined contribution profile with issue management.                       |

For `github-repository`, `profiles` must contain only that value and the Namespace
policy must include the GitHub App token `permissions`, such as `contents: write`
and `metadata: read`. The map is the installation token's ceiling. Native Git
(`nativeGit: "v1"`) tokens and TokenService Git Sources request only `metadata`,
`contents`, `workflows: write` with Git write, and the issue and pull request
levels an admitted route can use. OCE admits Agent requests within that scope.
GitHub enforces repository and branch rules.

For a legacy session with one `github-repository` binding, the Installation and Namespace can opt into
[standing approval](../../guides/repository-credentials.md#keep-git-access-on-the-same-running-agent).
The approved scope includes the exact repository identity and permission map.
Legacy sessions for multiple selected repositories remain finite.

A TokenService Git Source can cover several repositories in one Namespace. Deploy can reuse it when the caller can operate the Source and it matches the exact selected repositories. The revision records only the Agent's approved repositories and access levels. Token renewal preserves those grants until withdrawal.

Migration 0105 can narrow the permissions saved on a TokenService GitHub App Source.
OCE can still deploy a new Agent with a token issued before the upgrade. That token
keeps its original permissions until it expires or GitHub revokes it.

If the new Agent needs a token with the narrower permissions, ask an operator who
can read and update every matching Source to [rotate each one](../credential-sources.md#request-renewal).
Confirm each renewal succeeds before you deploy. Your Source list can omit Sources
you have permission to use but cannot read.

The other profiles do not accept a custom registry `permissions` map. Their
effective permissions and supported operations depend on the selected delivery,
as described below. `git-full` does not mean unrestricted GitHub administration.

Installation-wide access uses a separate
[`installationAccess` entry](protected-openshell-git.md#grant-access-to-a-github-app-installation);
`github-installation` is not a value in a repository's `profiles` list.

### TokenService registry example

This registry permits read-only Git access to `project` in one Namespace.
Replace the example Namespace, App, and installation IDs. Set `backendId` to
the selected GitHub Backend ID.

```json
{
  "version": 1,
  "backendId": "repository-backend",
  "providerInstanceId": "github-production",
  "appId": "123456",
  "githubInstallationId": "789012",
  "maximumDurationSeconds": 900,
  "repositories": [
    {
      "repositoryRef": "project",
      "repository": "project",
      "namespaces": [
        {
          "namespaceId": "ns_00000000-0000-4000-8000-000000000001",
          "profiles": ["github-repository"],
          "nativeGit": "v1",
          "permissions": { "contents": "read", "metadata": "read" }
        }
      ]
    }
  ]
}
```

The short name example uses OCC custody. For OpenShell custody set
`repository` to the full `owner/project` and add `repositoryId` as a decimal
string from `gh api repos/owner/project --jq .id`. Use the corresponding
name in the Installation's ceiling. The registry
grants access to the Namespace. The ceiling limits the grants its Agents can save.

```yaml
repositoryNetworkPolicyCeiling:
  - repository: project
    access: read
```

### Native Git delivery

Use a Dedicated Agent with a supported TokenService model Source, Kubernetes
Compute, and the paired OpenShell Sandbox and Credential Proxy.
[Installation and Agent setup](../../guides/repository-credentials.md#set-github-app-access-for-an-openshell-agent)

Dedicated Codex and Dedicated OpenClaw use the configured runtime images without
build-time image approval. Dedicated OpenClaw requires service mode. The
administrator is responsible for trusting those images. OCC still checks the
managed Workspace route, the selected Sandbox and Credential Proxy, the saved
runtime images, and each repository grant.

In the Namespace registry, select `nativeGit: "v1"` with the
`github-repository` profile for each selected repository. Register the GitHub
App Client and choose it on the Agent. Set each repository to **Read-only Git**
or **Read/write Git**. OCC derives the revision's grants from those selections,
the current registry and Installation ceiling, and the selected repository identities. A separately saved `repositoryNetworkPolicy`, even an empty
list, conflicts with the selection and blocks deployment. Use an Agent draft
without that list. [Repository network policy](../sandbox-policies.md#repository-network-policy)

TokenService holds the installation token. Credential Proxy injects it on
admitted Git requests, PR and issue creation requests, and Actions API reads.
Log storage receives no managed credential. Read-only permits Git discovery,
clone and fetch. Read/write also permits push. Publication requires the
corresponding GitHub App and Namespace permissions.

Stop a running Agent before deploying changed grants. Removing repositories,
downgrading Read/write to Read-only, or changing the GitHub App Client
[withdraws running Git access](../../guides/credential-proxy.md#withdraw-repository-access) without
replacing its model credential. [Git token renewal](../../guides/repository-credentials/openshell-git-renewal.md)
can continue for other Agents sharing the Source.

### Public repository metadata

For either access level, OpenShell adds a public metadata rule for each admitted
repository when the Installation's `sandboxNetworkPolicyCeiling` permits
`/usr/bin/curl` to reach `api.github.com:443`. Without this ceiling entry, the
Agent can still deploy with its Git grants.

The derived rule allows `/usr/bin/curl` to send `GET` to the exact
`/repos/{owner}/{repository}` path. It grants no `HEAD`, other methods,
subpaths, or routes for other repositories. OpenClaw Enterprise supplies no
credential and leaves request headers intact. GitHub returns its full response
and decides whether the repository is public for an unauthenticated request.

If an existing Sandbox rule overlaps this request, OpenShell refuses to prepare
the deployment. Remove the overlapping rule and keep the Installation ceiling
entry to use the derived rule.

The rule uses the Repository grants saved with the Agent revision. Withdrawing
the Git Source leaves this public rule in place. Deploy a revision without the
grant to remove the rule.

<a id="api-limits"></a>
<a id="preview-namespace-limits"></a>
<a id="cut-over-existing-registrations"></a>
<a id="known-limits"></a>

### Pull request creation

The GitHub App and Namespace registration must allow `pull_requests: write`.
Namespace `apiLimits` can withhold creation while Git Write remains available.
`pull_requests: read` or `none` withholds creation. `default: none` also
withholds it unless `pull_requests: write` overrides the default.
The Agent needs Write on the target and at least Read on every repository
covered by the Source token. GitHub can read a fork head named in the request
body, so a missing Read grant withholds publication for the entire Source.

The Proxy rule covers `/usr/local/bin/gh` and one operation at
`api.github.com:443`, `POST /repos/{owner}/{repo}/pulls`. Use `gh api` with
an authorized head and base. The GitHub endpoint also accepts an `issue` field
to create a pull request from an issue in the target repository.

Stock OpenShell can inject the token on matching plaintext HTTP port 443 and
match descendants of `gh`. These temporary exceptions apply to the exact
publication route. Stock `gh` uses verified TLS. [RFC](https://github.com/openclaw/openclaw-enterprise/pull/7447)

### Issue creation

Use OCC TokenService with a supported OpenShell or Strands Box Sandbox and
Credential Proxy pair. Select the repository on the Agent. Registering a Source
alone does not request Issues write. If OpenShell itself manages the token
instead of OCC, the Agent keeps Git and eligible PR creation without issue creation.

A shared GitHub App token can create issues only when its entire verified
repository set has effective Write and Issues write for this Agent revision,
after Namespace and Agent limits. One eligible repository qualifies; several
qualify only if all are eligible. A Read-only, opted-out or unknown member
withholds issue creation for that token. Git, PRs and reads retain their own
rules.

The admitted operation is Agent-wide `POST /repositories/{id}/issues` on
`api.github.com:443`, with the verified numeric repository ID. Any process in
that Agent revision can use it. Use a normal HTTPS client and GitHub's full
create-issue request; OpenClaw Enterprise does not filter the JSON body. GitHub
may accept fields that affect another repository covered by the token. The named
route, issue reads and list pagination are not granted by this POST.

A previous revision does not gain a new credential permission through renewal.
Stop the Agent to recall running authority, then deploy the intended grants.
The workload receives a credential placeholder. TokenService and Credential Proxy
keep the GitHub App credential outside the workload.

### Actions read

With native OpenShell and OCC TokenService, select one repository for the Agent.
Its Namespace registration needs the verified numeric repository ID. Give the Agent
Read or Read/write (Contributor). The GitHub App and Namespace must both permit
Actions read or write. The token requests only Actions read. A Namespace default
of `none` for API access withholds Actions. Renewal cannot add Actions rights.

Any process in that Agent revision can use the following repository routes.

- `GET /repositories/{id}/actions/runs`
- `GET /repositories/{id}/actions/runs/{run_id}/jobs`
- `GET /repositories/{id}/actions/jobs/{job_id}/logs`

The failed-job helper
uses stock `gh` to find a failed run and job for a supplied head SHA and returns
up to six lines of sanitized evidence. The SHA filters the lookup. It does not
restrict the Agent's Actions authority or prove which commit a job checked out.
Log downloads can follow redirects to 141 fixed storage destinations. Credential
Proxy does not send the managed GitHub credential to those destinations.

Use a controller that understands the new saved policy. The previous SQL validator
rejects revisions with Actions rules. Do not return to it with those revisions active.

Use normal verified HTTPS for issue creation and Actions reads. Stock OpenShell
can also match plaintext HTTP on port 443. HTTPS enforcement for inspected routes
is tracked in [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138).
Do not treat the port rule as TLS enforcement.

Earlier OpenShell REST routes, Agent-level API limits, and issue and pull request behavior
are documented in the [historical REST reference](https://github.com/openclaw/openclaw-enterprise/blob/a0d583bb7bdb4c2dd5ae43897926c037acfbf0be/docs/reference/repository-credentials/access-levels.md#native-git-delivery).
The separate [prepared native Git broker](prepared-native-git.md) is outside 1.0;
its draft-PR feature is not equivalent to a Source-backed Git grant.

## Console access levels

These profile choices apply to the separate **Access profiles** path.

| Console choice          | Configuration value | Meaning                                                                       |
| ----------------------- | ------------------- | ----------------------------------------------------------------------------- |
| Read-only               | `git-read`          | Requests read access where the selected delivery supports it.                 |
| Contributor, issues off | `git-write`         | Requests write access subject to the selected repository policy and delivery. |
| Contributor             | `git-full`          | Requests broader access where the selected delivery supports it.              |

These labels express requested access, not a token permission map or a guarantee that any
particular command is available. The [prepared native profile](prepared-native-git.md) accepts
`git-write` for one repository and one exact writable ref. Its Git-only transport permits Git
operations; `git-and-draft-pr` also permits one draft PR for the approved head and base. The
worker requests only the provider permissions needed for that selected transport.

The separately selected [development token authority](development-token.md) retains the token's
own GitHub permissions. Its profile controls forwarded REST write routes, and its configured
allowlist bounds Git pushes. GraphQL is denied unless explicitly enabled for an eligible token;
when enabled it remains read-only and is unavailable to `git-read`.

The Console starts with Contributor as the Agent default. Added repositories
inherit it until customized by expanding their card. Turning off issue management
selects `git-write`; each repository must permit its resulting profile.

Agent create, provision, and update requests can use `repositoryAccess`:

```json
{
  "defaultProfile": "git-write",
  "repositories": [{ "repositoryRef": "application" }]
}
```

An omitted entry profile inherits `defaultProfile`. An explicit profile remains
custom even when equal to the default. The Agent response returns the saved
`repositoryAccess`, and deployment resolves those selections against Namespace
policy before freezing the grants in the Agent revision.

Omitting `repositoryAccess` preserves the saved selections. An empty
`repositories` array removes the selections while retaining the default profile.

## API and branch boundaries

GitHub App `contents: write` permission is repository-wide. The prepared native sender enforces
the exact approved ref before sending the push; GitHub repository rules still apply. The
[push-ref guardrail](push-ref-guardrail.md) explains what the client hook and sender each enforce.
A push can trigger repository CI, so review that CI's own secret and execution policy.

A Git-only session does not admit REST or GraphQL. Draft transport admits only its bounded draft
operation. Neither profile supports arbitrary GitHub CLI commands, merges, forks, SSH or LFS.
A lost response does not authorize repeating a push or draft creation.

## Supported commands

Use ordinary `git clone` and `git fetch` on approved repositories. Write
grants permit `git push`. The prepared native sender limits pushes to its
approved ref. With a prepared draft grant, use
`oce-github pr-create --draft` with the approved head and base. The explicit development-token
profile can also use `gh api` for permitted REST routes; it does not establish production GitHub
App behavior.

For Agent setup, use the [repository access guide](../../guides/repository-credentials.md#create-and-deploy-an-agent).
