# GitHub access levels

For Credential Design 1.0, choose repository **Read** or **Read/write**.
TokenService supplies credentials for admitted Git operations. Both levels
permit [repository metadata reads](#public-repository-metadata). Read/write can
also authorize [pull request creation](#pull-request-creation) within Source
coverage. Branch protection and the prepared broker are outside Credential
Design 1.0.

A [configured token Source](../../guides/repository-credentials/repository-token.md)
supports Git fetch and push within its grants. Its Provider has Git routes only.

## Public Git reads

[Public Git reads](public-git-reads.md) are independent of these access levels
and unaffected by a `none` repository limit.

## Console-managed access

Without a [configured registry](../backends.md#github-repository-credentials),
an Installation administrator approves GitHub installations per Client and grants
each Namespace **Read** or **Write**. Listing accounts or repositories grants
no access. For a new Namespace grant, the Console preselects **Write** when
permitted and **No grant** otherwise. Saved grants keep their access and limits
unless edited. Changes leave other Clients and Namespaces alone.

<a id="issue-creation" class="anchor-alias"></a>
With OCC TokenService on OpenShell or Box, any Sandbox process can file issues
(`POST /repos/{owner}/{repo}/issues`) without PR writes. This requires App Issues
write and **Read/write Git** on every selection.
GitHub handles parent links. Omitted `githubSelection.issueCreation` means unknown.

<a id="writing-issues-and-pull-requests"></a>
With [reads](#reading-private-issues-and-pull-requests) and [pull request creation](#pull-request-creation)
on every selected repository, **Write** permits all REST writes under
`/repos/{owner}/{repo}/pulls/**`, including reviews, approvals and merges.
Writes under `/repos/{owner}/{repo}/issues/**` also require issue creation.
GitHub rules apply.

Review permission changes before deploying, even for Read. Redeploying with
saved Write permissions can add these operations. Renewal preserves existing routes.

OCC requires complete GitHub lists: the App's installations and each
installation's repositories each cap at 100 pages of 20 entries; longer lists
fail even on a first-page match. Deployment checks the selected installation's
full repository list.

Assign at most 1,000 repositories per Namespace for a Client and GitHub account.
The administrator assigns one Client and GitHub installation to the Agent.
An editor can select up to 16 eligible repositories by name. Use one Git access
level for the revision. With Write, the pull request permission must also match.
GitHub applies token permissions across the whole set.
OCC checks the saved IDs, names and permissions on use. Review changed choices
again, even for a same-named replacement repository.

For manual GitHub Source enrollment, supply the Client, installation ID and
repository IDs. OCC checks that policy stays current during enrollment.
A Source grants no additional
Agent access. See [assignment](../../guides/repository-credentials.md#assign-repositories)
and [withdrawal](../credential-sources/withdrawal.md).

### Reading private issues and pull requests

On OpenShell or Strands Box with OCC TokenService and a Console-managed App
account, both Read and Write can include issue and pull request reads. The App,
Source and Namespace must allow at least read on Issues and Pull
requests on every token repository. Each GET
family covers the collection and descendants on `/repos/{owner}/{repo}/issues/**`
and `/repos/{owner}/{repo}/pulls/**`, plus `/repositories/{id}/issues/**` and
`/repositories/{id}/pulls/**` so `gh api --paginate` can follow GitHub's `Link`
headers. Issue and pull request creation keep their own checks.

Renewal cannot add these reads to a running Agent. Box applies
the grant to the [whole Agent revision](../drivers/strands-box.md#repository-access-and-direct-api-sources).
Configured registries keep their current routes. Use verified HTTPS.
[OpenShell can inject a token](../drivers/credential-proxy.md#limits) on a
matching plaintext request, even on port 443.

### Optional Installation limit across Clients

Installation administrators can limit a repository across Clients through the API.
The Client form only displays them.

Read `GET /credential-clients/:credentialClientId/github-app/installations/:installationId/repositories`.
To cap grants at Read, send a separate `PUT` to the same path. Copy the current
`version`, repository ID and name from the response.

```json
{
  "version": "<current version>",
  "installationLimits": [{ "repositoryId": "123", "repository": "acme/site", "access": "read" }]
}
```

Use `none` to deny access by repository ID across renames and grant removal.
Use `null` to remove the limit. Lower limits narrow grants and can trigger
withdrawal. Deploy rejects saved Write selections above a Read limit and
explains the downgrade. After raising or clearing a limit, grant access again,
then Stop and deploy Agents whose access was withdrawn. Submit Namespace `changes` separately.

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
Concurrent first deployments or callers who can create but cannot operate that
Source may need separate Sources.

If you cannot verify the ID, ask an operator with read access before acting.
Never delete a Source because repositories match. Rotation can affect other
Agents that share the ID. Before you [withdraw this Source from one Agent](../credential-sources/withdrawal.md),
check that its selected revision uses the ID. Verify the withdrawal result.

## Registry profiles

For each repository and Namespace, the registry lists allowed profiles in
`namespaces[].profiles`. OCE rejects a binding if its effective profile falls
outside that list. Set `repositoryAccess.repositories[].profile` to override the Agent default.

| Profile             | Permission selection                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `github-repository` | Requests at most the registry's explicit `permissions` map for the selected repositories. |
| `git-read`          | Requests the predefined read-access profile.                                              |
| `git-write`         | Requests the predefined contribution profile.                                             |
| `git-full`          | Requests the predefined contribution profile with issue management.                       |

For `github-repository`, list only that profile and set the maximum GitHub App
token `permissions`, such as `contents: write` and `metadata: read`.

For a configured-registry GitHub App Source, TokenService requests `metadata: read`
and omits issue permissions. Manual enrollment uses the configured `contents`
permission. Deployment requests `contents: read` unless a selection needs Write.
With `contents: write`, TokenService can request `workflows: write` when configured
and `pull_requests: write` when a selected repository permits pull request creation.
For deployment, the caller must also select Write on that same repository.
The Sandbox limits each Agent to its admitted routes. GitHub enforces repository
and branch rules.

For a legacy session with one `github-repository` binding, the Installation and Namespace can opt into
[standing approval](../../guides/repository-credentials.md#keep-git-access-on-the-same-running-agent).
The approved scope includes the exact repository identity and permission map.
Legacy sessions for multiple selected repositories remain finite.

A TokenService Git Source can cover several repositories in one Namespace. Deploy can reuse it when the caller can operate the Source and it matches the exact selected repositories. The revision records only the Agent's approved repositories and access levels. Token renewal preserves those grants until withdrawal.

Migration 0105 can narrow the permissions saved on a TokenService GitHub App Source.
A new Agent can still deploy with a token issued before the upgrade; that token
keeps its original permissions until it expires or GitHub revokes it.

For a token with the narrower permissions, ask an operator who
can read and update every matching Source to [rotate each one](../credential-sources.md#request-renewal).
Confirm each renewal succeeds before you deploy. Your list can omit Sources
you can operate but cannot read. For an existing deployment,
[check its saved Source ID](#find-the-github-app-source-for-an-agent-revision).

Other profiles accept no custom `permissions` map; their permissions and
operations depend on the selected delivery (below). `git-full` does not mean unrestricted GitHub administration.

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

Native Git requires Kubernetes Compute, a Dedicated Agent, a supported
TokenService model Source and a matching Sandbox and Credential Proxy on
OpenShell or [managed stock Box](../drivers/strands-box.md#repository-access-and-direct-api-sources).
[Installation and Agent setup](../../guides/repository-credentials.md#set-github-app-access-for-an-openshell-agent)

Box supports Dedicated Codex. OpenShell also supports Dedicated OpenClaw.
Both use the configured runtime images without build-time approval.
The administrator must trust those images. OCC checks the
managed Workspace route, the selected Sandbox and Credential Proxy, the saved
runtime images, and each repository grant.

In the Namespace registry, select `nativeGit: "v1"` with the
`github-repository` profile for each selected repository. Register the GitHub
App Client and choose it on the Agent. Set each repository to **Read-only Git**
or **Read/write Git**. OCC derives the revision's grants from those selections,
the current registry and Installation ceiling, and the selected repository identities.
[Repository network policy](../sandbox-policies.md#repository-network-policy)

TokenService holds the installation token. Credential Proxy injects it only
on admitted requests. Any Sandbox process can send Git requests (`/**`).
Earlier OpenShell revisions keep their executable restrictions. Read-only
permits discovery, clone and fetch. Read/write adds push.

Stop a running Agent before deploying changed grants. Removing repositories,
downgrading Read/write to Read-only, or changing the GitHub App Client
[withdraws running Git access](../../guides/credential-proxy.md#withdraw-repository-access) without
replacing its model credential. [Git token renewal](../../guides/repository-credentials/openshell-git-renewal.md)
can continue for other Agents sharing the Source.

<a id="public-repository-metadata"></a>

### Repository metadata

Each **Read** or **Read/write** grant on OpenShell or managed stock Strands Box lets
every Sandbox process (`binary: "/**"`) send `GET /repos/{owner}/{repo}` to
`api.github.com:443`. A static Git token or an API limit of `default: none`
leaves only this anonymous metadata GET.

If the GitHub App Source, Namespace and Agent permit metadata reads for the
verified repository, the managed credential can authenticate 27 GETs. These
include the root GET and the following paths relative to `/repos/{owner}/{repo}`.

| Data            | Paths                                                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Collaborators   | `/collaborators`, `/collaborators/{username}`, `/collaborators/{username}/permission`                                   |
| Commit comments | `/comments`, `/comments/{comment_id}`, `/comments/{comment_id}/reactions`, `/commits/{commit_sha}/comments`             |
| Activity        | `/contributors`, `/events`, `/forks`, `/stargazers/count`, `/stargazers/history`                                        |
| Statistics      | `/stats/code_frequency`, `/stats/commit_activity`, `/stats/contributors`, `/stats/participation`, `/stats/punch_card`   |
| Settings        | `/hash-algorithm`, `/issue-types`, `/private-vulnerability-reporting`, `/properties/values`, `/rules/branches/{branch}` |
| Project         | `/languages`, `/license`, `/tags`, `/topics`                                                                            |

Each variable covers one path segment. Metadata access excludes `HEAD`,
writes, GraphQL, search and repository listings. GitHub can require additional
permissions. It returns the full response, including collaborator details or
comment text where available. The `permissions` field describes the GitHub
credential. OCE checks the Agent's grants separately.

Redeploy the Agent to apply the new rules. For example, use
`gh api repos/OWNER/REPO --jq .default_branch` with the managed credential.

The grant needs no `sandboxNetworkPolicyCeiling` entry, even with public Git
disabled. It authorizes no Agent addition. Remove conflicting rules before
deployment. The revision keeps only the anonymous rule after Git withdrawal if the Sandbox
continues to run. To remove it, deploy a revision without the grant.

### GitHub Actions download egress

OCC admits Actions access when the Source and Namespace registry permit Actions
read or write, and Namespace and Agent API limits allow the same verified
repository. Enrollment requests Actions read only.

Credentialed GET requests use `api.github.com:443`:
`/repos/OWNER/REPO/actions/runs/**`, `/repos/OWNER/REPO/actions/jobs/**` and
`/repos/OWNER/REPO/actions/artifacts/**`. The verified `OWNER/REPO` scopes each
family's root and descendants: metadata, discovery and download redirects.
Other Actions families and writes remain excluded. Use the
managed `GITHUB_TOKEN` placeholder with `gh api`. No GitHub credential is injected
on storage redirects.

GET-only [deployment grants](../drivers/sandbox.md#optional-network-policy-operations)
permit any path on TCP 443 at `results-receiver.actions.githubusercontent.com`
and `productionresultssa*.blob.core.windows.net`. Revisions freeze these separately
from additions and credential injection. Overlap with an injected host, port and
path fails admission; no Agent ceiling entry is needed.

The star matches zero or more characters within one DNS label, including the
unsuffixed `productionresultssa` account, but excludes extra labels. The prefix
extends the former inventory; GitHub's exclusive ownership is unverified.
Access requires no preceding redirect and is not bound to a run or repository.
GitHub storage authorizes downloads.

[OpenShell](../drivers/openshell-sandbox.md#integration-deployment-grants) restricts
API and storage requests to `/usr/local/bin/gh`, with HTTP inspection and HEAD
denial. See [delivery limits](../drivers/credential-proxy.md#limits).

[Managed stock Box](../drivers/strands-box.md) applies GET-only Cedar rules
to every process (`/**`). Both Drivers honor `policy.deploymentNetworkGrants: false`
for new download grants.

Rules stay absent while idle and are removed with the repository binding,
including Stop. Admission-only opt-outs preserve saved grants during recovery
while Source, Namespace and Agent authority covers that repository.
Recovery preserves older exact grants and never expands saved requests or executable scope.

### Commit checks and statuses reads

After deployment, App approval for Checks or Commit statuses permits GETs
under `commits/**` by verified slug or ID. Checks adds `check-runs/**` and
`check-suites/**`. Namespace or Agent `apiLimits.default: none` blocks these
reads. Tokens request `read`. Removing either permission withdraws affected
revisions.

<a id="api-limits"></a>
<a id="preview-namespace-limits"></a>
<a id="cut-over-existing-registrations"></a>
<a id="known-limits"></a>

### Pull request creation

The GitHub App and Namespace registration must allow `pull_requests: write`.
Namespace `apiLimits` can withhold creation while Git Write remains available.
`pull_requests: read` or `none`, or `default: none` without a
`pull_requests: write` override, withholds creation. Console **Write** includes
`pull_requests: write` when the App permits it. An API grant can omit it. To
**add** PR writes to an existing Write grant, select **Read**, then **Write**, and save.
The Agent needs Write on the target and at least Read on every repository
covered by the Source token. GitHub can read a fork head named in the request
body, so a missing Read grant withholds publication for the entire Source.

The Proxy rule covers `POST /repos/{owner}/{repo}/pulls` on `api.github.com:443`.
On OpenShell, any Sandbox process can send it (`/**`, like issue creation);
earlier revisions keep `/usr/local/bin/gh` until redeployed. Use `gh api` or
another HTTP client with an authorized head and base, or pass `issue` to
convert an issue in the target repository.

On [managed Strands Box](../drivers/strands-box.md#repository-access-and-direct-api-sources),
any Sandbox process can send an approved request. Box separately limits shell programs.

Earlier REST routes and limits are in the [historical REST reference](https://github.com/openclaw/openclaw-enterprise/blob/a0d583bb7bdb4c2dd5ae43897926c037acfbf0be/docs/reference/repository-credentials/access-levels.md#native-git-delivery).
The separate [prepared native Git broker](prepared-native-git.md) is outside 1.0;
its draft-PR feature is not equivalent to a Source-backed Git grant.

## Console access levels

In **Access profiles**, the Agent default starts at **Contributor** (`git-full`).
For write access without issue management (`git-write`), open **Customize access**
and clear **Create and manage issues**. Select **Read-only** for `git-read`.
Policy and delivery determine token permissions and available commands.

Expand a repository card and clear **Use Agent default** to choose an allowed
profile. You can change issue management there only if both Contributor profiles
are allowed. With the `git-full` default, the Console sends an explicit
`github-repository` profile for a newly added repository that allows only that profile.

Agent create, provision and update requests accept `repositoryAccess`:

```json
{
  "defaultProfile": "git-write",
  "repositories": [{ "repositoryRef": "application" }]
}
```

Omit `profile` to inherit `defaultProfile`, as `application` does here.
An explicit `profile` stays custom even if it matches the default. On update,
omit `repositoryAccess` to keep selections. To clear them, send
`repositories: []` and specify the `defaultProfile` to keep.

Check the saved `repositoryAccess` in the Agent response. Deployment checks
Namespace policy and records the approved grants in the Agent revision.

## API and branch boundaries

GitHub App `contents: write` covers the repository. The prepared sender enforces
one exact writable ref before forwarding a push. GitHub rules still apply.
See the [client and sender checks](push-ref-guardrail.md). Pushes can trigger CI.
Review its secret and execution policies.

The [prepared native profile](prepared-native-git.md) uses `git-write` for one
repository. The Worker requests only the permissions the transport needs.
Git-only excludes REST and GraphQL. `git-and-draft-pr` adds one draft attempt
per registry grant for the approved head and base. Neither transport supports
arbitrary GitHub CLI commands, merges, forks, SSH or LFS.
A lost response does not authorize repeating a push or draft creation.

## Supported commands

Use `git clone` and `git fetch` on approved repositories. Write adds `git push`.
For a prepared draft grant, use `oce-github pr-create --draft` with the approved
head and base. If the Source permits [pull request creation](#pull-request-creation),
use `gh api`.

For the prepared sender, see [Create and deploy an Agent](../../guides/repository-credentials.md#create-and-deploy-an-agent).
