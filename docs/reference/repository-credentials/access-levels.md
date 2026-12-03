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
On a Console-managed account using OCC TokenService, **Read/write Git** also
allows filing issues (`POST /repos/{owner}/{repo}/issues`) when the App has
Issues write, every repository on the token has Write, and the runtime supports
the route. Box must allow `api.github.com:443`. GitHub handles the whole issue,
including any parent link. There is no separate issue switch in this picker. If
the available permissions change, review the selection again before deploying,
even if you chose Read. Renewal cannot add issue access to a running revision.

OCC requires each GitHub list it reads to be complete. The App's installation
list and each installation's repository list have separate limits of 100 pages
of 20 entries. A longer list fails the check even for a first-page match.
Deployment checks the selected installation's full repository list.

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

On OpenShell or Strands Box with OCC TokenService and a Console-managed App
account, both Read and Write can include issue and pull request reads. The App,
Source and Namespace must allow at least read access to both Issues and Pull
requests on every repository on the token. Each GET
family covers the collection and its descendants on `/repos/{owner}/{repo}/issues/**`
and `/repos/{owner}/{repo}/pulls/**`, plus `/repositories/{id}/issues/**` and
`/repositories/{id}/pulls/**` so `gh api --paginate` can follow GitHub's `Link`
headers. Issue and pull request creation keep their own checks.

Review the selection and deploy a new revision. A running Agent cannot gain
these reads by renewing its token. Box requires `api.github.com:443` and applies
the grant to the [whole Agent revision](../drivers/strands-box.md#repository-access-and-direct-api-sources).
Configured registries keep their current routes. Stock OpenShell does not yet require TLS on inspected read
routes ([OpenShell #6138](https://github.com/NVIDIA/OpenShell/pull/6138)).

### Optional Installation limit across Clients

By default, no extra limit applies. An Installation administrator can limit a
repository across all Clients through the API. The Client form shows applicable
limits but cannot change them.

Read `GET /credential-clients/:credentialClientId/github-app/installations/:installationId/repositories`.
To cap grants at Read, send a separate `PUT` to the same path. Copy the current
`version`, repository ID and name from the response.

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

### GitHub Actions download egress

OCC admits the `github-actions-downloads-v1` bundle by default when the GitHub
App Source and Namespace repository registry grant `actions: read` or
`actions: write` and the Namespace and Agent API limits both permit access on
the same verified repository.

Finding runs and jobs and obtaining a signed download URL require authenticated
GitHub API access. The bundle permits `GET` on any path on 141 exact hosts on
TCP port 443, without injecting GitHub credentials. It does not check for a
preceding redirect or bind the request to a run or repository. GitHub and its
storage service authorize the download. The hosts are
`results-receiver.actions.githubusercontent.com` and Azure Blob result shards
`productionresultssa{0..19, 30..49, 100..199}.blob.core.windows.net`.

Admission verifies that uncredentialed bundle hosts are disjoint from every
credentialed `(host, port, path)` route before saving the revision, preventing
credential injection on redirect targets. Operators do not copy these 141 hosts
into `sandboxNetworkPolicyCeiling`.

- **OpenShell:** Compiles the 141 hosts into one grouped L7 `GET`-only
  `oce-staged-http-*` rule for `/usr/local/bin/gh` with automatic TLS inspection,
  explicit `HEAD` denial, and no `credential_binding`. The rule stays absent from
  idle policy and is removed when the `repository` binding is withdrawn. Use
  verified HTTPS. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138)
  tracks strict transport enforcement because inspected routes can also accept
  plaintext HTTP on port 443. Set `policy.repositoryActionsDownloads: false` to
  opt out for new revisions. Saved grants can survive this setting. Recovery
  still checks current Source and Namespace permissions and requires the
  Namespace and Agent limits to allow the same verified repository. See
  [OpenShell SandboxDriver](../drivers/openshell-sandbox.md#github-actions-download-egress).
- **Strands Box:** For the stock launcher, `policy.network.egressMode` defaults
  to `public-https-443` (with built-in RFC1918, CGNAT, loopback, link-local,
  metadata, and IPv6-private exclusions plus optional `policy.network.excludedCidrs`
  for non-RFC1918 cluster ranges), so eligible `actions: read` or `actions: write`
  Sources admit the 141 hosts by default under `subject: "agent"` as one grouped
  Cedar `GET`-only rule with zero `[egress.*]` credential blocks when
  `allowRepositoryAccess: true` is configured. Set `allowActionsDownloads: false`
  to opt out for new revisions. Recovery can retain a saved grant in
  `public-https-443` mode while the Source and Namespace still grant Actions
  access and the Namespace and Agent limits allow the same verified repository.
  Set `policy.network.egressMode: pinned-endpoints` to restore static-IP L3/L4
  pinning and omit Actions downloads. See
  [In-Pod Strands Box](../drivers/strands-box.md#opt-in-github-repository-access).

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
