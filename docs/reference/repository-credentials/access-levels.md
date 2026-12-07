# GitHub access levels

For Credential Design 1.0, choose repository **Read** or **Read/write**.
TokenService supplies credentials for admitted Git operations. Either access
level can permit [public repository metadata](#public-repository-metadata).
Read/write can also authorize [pull request creation](#pull-request-creation)
subject to the Source's Repository coverage. Branch protection and the separate
prepared broker are outside Credential Design 1.0.

## Console-managed access

Without a [configured registry](../backends.md#github-repository-credentials),
an Installation administrator approves GitHub installations on each Client.
Listing accounts or repositories grants no access. The administrator grants
each Namespace Read or Write through that Client and GitHub account. Write
can include pull request creation if the administrator explicitly allows it.
Changing a grant here leaves other Clients alone.

<a id="issue-creation" class="anchor-alias"></a>
The Namespace editor shows the Client's saved approval. The Agent picker
shows the permissions at the last check, including runtime support.
With OCC TokenService on OpenShell or Box, any process in the Agent's Sandbox
can request issue creation (`POST /repos/{owner}/{repo}/issues`) if the approval
includes Issues write and every selection has **Read/write Git**.
Box must allow `api.github.com:443`. GitHub handles the issue and any parent link.
Turning off pull request creation leaves issue creation unchanged.

In repository options, `githubSelection.issueCreation` reports this capability
with Write. If absent, check the approval and runtime before deploying. Review
changed permissions again, even for Read. Renewal cannot add issue access to
a running revision.

OCC reads the full GitHub list, including when it checks a selected repository
at deployment. Each list can span at most 100 pages of 20 entries. If the App
has more installations or an installation has more repositories, the affected
check fails even when the requested entry appears on the first page. OCC never
uses a partial list to approve access.

Assign at most 1,000 repositories per Namespace for a Client and GitHub account.
The administrator assigns one Client and GitHub installation to the Agent.
An editor can select up to 16 eligible repositories by name. Use one Git access
level for the revision. With Write, the pull request permission must also match.
GitHub applies token permissions across the whole set.
OCC checks the saved IDs, names and permissions on use. Review changed choices
again, even if a replacement repository has the same name.

For manual GitHub Source enrollment, supply the Client, installation ID and
repository IDs. OCC checks that policy stays current during enrollment.
A Source grants no additional
Agent access. See [assignment](../../guides/repository-credentials.md#assign-repositories)
and [withdrawal](../credential-sources/withdrawal.md).

### Reading private issues and pull requests

On OpenShell with OCC TokenService and a Console-managed App account, both
Read and Write can read issues and pull requests on the selected repositories
when the App grants both Issues and Pull requests read (or write). Each GET
family covers the collection and its descendants on `/repos/{owner}/{repo}/issues/**`
and `/repos/{owner}/{repo}/pulls/**`, plus `/repositories/{id}/issues/**` and
`/repositories/{id}/pulls/**` so `gh api --paginate` can follow GitHub's `Link`
headers. It adds no write operations; existing issue and pull request creation
keep their own checks.

Review the selection and deploy a new revision. A running Agent cannot gain
these reads by renewing its token. Box and configured registries retain their
current routes. Stock OpenShell does not yet require TLS on inspected read
routes ([OpenShell #6138](https://github.com/NVIDIA/OpenShell/pull/6138)).

### Optional Installation limit across Clients

By default there is no additional limit. An Installation administrator can
restrict a repository across all Clients through the API. The Client form
shows a restriction when it applies. It cannot change it.

Read `GET /credential-clients/:credentialClientId/github-app/installations/:installationId/repositories`.
Send a separate `PUT` to the same path. Copy the current `version`, repository
ID and name from the response. For example, to limit all grants to Read, send
the following body with your values.

```json
{
  "version": "<current version>",
  "installationLimits": [{ "repositoryId": "123", "repository": "acme/site", "access": "read" }]
}
```

Use `none` to deny access. That denial follows the repository ID across renames
and persists even with no grants. Use `null` to remove the limit. A reduction
narrows existing grants and can trigger withdrawal. Raising or clearing a
limit restores nothing automatically. Submit Namespace edits in a separate
request with `changes`.

## Find the GitHub App Source for an Agent revision

The Agent draft can omit the Source. Use the saved revision ID.

1. For the selected revision, get `data.activeRevisionId` from
   `GET /namespaces/:namespaceId/agents/:agentId`.
2. Read `GET /namespaces/:namespaceId/agents/:agentId/revisions/:revisionId`.
3. For each `data.credentialSources[].sourceId`, read
   `GET /namespaces/:namespaceId/credential-sources/:credentialSourceId`.
   Find the Source with `data.type` set to `github-app-installation`. Check
   `data.clientId` and the current repositories and permissions in `data.scope`.

Deploy can reuse a matching `ready` Source if the caller can operate it.
Overlapping first deployments can create separate Sources. A caller who can
create Sources but cannot operate the existing one may also need another.

If you cannot verify the ID, ask an operator with read access before acting.
Never delete a Source because repositories match. Rotation can affect other
Agents that share the ID. Before you [withdraw this Source from one Agent](../credential-sources/withdrawal.md),
check that its selected revision uses the ID. Verify the withdrawal result.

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
and `metadata: read`. The map sets the maximum token permissions.

For a configured-registry GitHub App Source, TokenService requests `metadata: read` and the configured
`contents` permission. With `contents: write`, it can also request `workflows: write`
when configured and `pull_requests: write` when at least one selected repository
permits pull request creation. It omits issue permissions. The Sandbox limits each
Agent to its admitted routes. GitHub enforces repository and branch rules.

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
Confirm each renewal succeeds before you deploy. Your list can omit Sources
you can operate but cannot read. For an existing deployment,
[check its saved Source ID](#find-the-github-app-source-for-an-agent-revision).

The other profiles do not accept a custom registry `permissions` map. Their
effective permissions and supported operations depend on the selected delivery,
as described below. `git-full` does not mean unrestricted GitHub administration.

The retired protected adapter supported an
[installation-wide access mode](protected-openshell-git.md#grant-access-to-a-github-app-installation).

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

TokenService holds the installation token. Credential Proxy injects it only
on the Agent's admitted Git and pull request creation requests. On OpenShell,
any process in the Sandbox can send the Git requests: each Git route names `/**`,
not a list of Git executables. A revision deployed earlier keeps its executables
until the next deployment. Read-only permits Git discovery, clone, and fetch.
Read/write also permits push.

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

The executable rule above applies to OpenShell. On
[managed Strands Box](../drivers/strands-box.md#repository-access-and-direct-api-sources),
`policy.network.endpoints` must allow `api.github.com` on port `443`. If the
Agent revision permits pull request creation for a repository, any process in
its Sandbox can send that request. Box separately limits which programs the
shell can start.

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
`oce-github pr-create --draft` with the approved head and base. For a Source
that permits [pull request creation](#pull-request-creation), use `gh api`.

For Agent setup, use the [repository access guide](../../guides/repository-credentials.md#create-and-deploy-an-agent).
