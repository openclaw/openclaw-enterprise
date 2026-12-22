# Repository credentials

OpenClaw Control Plane (OCC) freezes repository grants on each Agent revision.
Use verified HTTPS. [OpenShell can inject a credential](drivers/credential-proxy.md#limits)
on a matching plaintext request, even on port 443.
See [setup](../guides/repository-credentials.md) and [credential delivery](../design/credential-proxy-architecture.md).

## Git commit identity

With GitHub App read or write access, a fresh Agent runtime uses the verified
App bot as the default Git author and committer. This applies to every checkout,
including unrelated repositories. Global and local Git settings take precedence.
Check both identities with `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`.

Each Worker rechecks access before reuse. Console-managed and prepared Git
share verified identities by GitHub origin and App ID until the Worker restarts.

If verification alone fails, the Worker logs `GIT_COMMIT_IDENTITY_UNAVAILABLE`
and startup continues without defaults. Redeploy to retry. A container restart
can reuse existing launch inputs. Attribution grants no push access.

## Native OpenShell Git with TokenService

Dedicated Codex and Dedicated OpenClaw (service mode) can share a short-lived
token. The Credential Proxy enforces [each Agent’s operations](repository-credentials/access-levels.md).

Choose [Console management or a configured registry](backends.md#github-repository-credentials).
For [Console-managed access](repository-credentials/access-levels.md#console-managed-access),
OCC rechecks GitHub on deployment and reuse. With [OpenShell custody](credential-sources/openshell.md#github-app-custody),
register in the Agent’s Namespace. The Gateway handles [renewal](../guides/repository-credentials/openshell-git-renewal.md).

<a id="native-git-from-the-agent-to-github"></a>

## Prepared Git through the repository sender

This separate no-Sandbox broker is outside Credential Design 1.0. The broker
supports exact-ref writes and draft pull requests.

Prepared Git requires Kubernetes Compute to run Dedicated Codex in a Pod
separate from the Gateway, without a Sandbox Driver. Configure
[model access](agents.md#harness-authentication) and select
[development mode](agents/deployment.md#development-mode) when deploying.
Agent tools can copy the session token that Git sends to the broker.
The broker uses a repository-scoped GitHub installation token and keeps it
out of the Harness.

Only the Worker holds the App signing key and verifies the installation token.
The broker gets the token and deadline over a private socket, verifies TLS, and
checks cancellation, the deadline, and each pushed ref. Reads cover the repository. See the
[prepared session flow](../flows/agent-repository-credentials.md#prepared-repository-sessions)
and [withdrawal and draft creation](repository-credentials/prepared-native-git.md).

The special [protected metadata](credential-sources/protected-repository-metadata.md)
and [protected OpenShell Git](repository-credentials/protected-openshell-git.md) exchanges
are retired.
Helm uses `Recreate` to prevent overlapping worker or credential service owners.

The repository-bound Codex proxy allows the exact broker hostname.
`allow_local_binding = true` disables the private-address guard. `mode = "full"`
allows all HTTP methods at allowed destinations. Explicit denies, Kubernetes
NetworkPolicy, TLS and broker authorization still apply. See
[consumer networking](drivers/kubernetes-compute/networking-and-isolation.md#networking)
and [anonymous public reads](public-github-reads.md).

## Repo Driver contract

The GitHub Backend selects [GitHub repository policy](../../apps/controller/src/drivers/repo/github/policy.ts)
by ID in `drivers.repo`. Its [contract](../../packages/contracts/src/drivers/repo/index.ts) is separate from
`NativeRepositorySender`.

- `listOptions` lists approved repositories and profiles for the Namespace.
- `resolve` checks the selection against Namespace policy and returns the bindings and duration.

For native OpenShell Git, select `repository` with the TokenService and paired
Sandbox and native Credential Proxy. For the prepared sender, select
`repository.nativeSender` with `repository.preparedGitHub`. Controller startup
rejects the legacy Installation-level `drivers.repo` setting. Drain accepted
work on its original owner before changing the repository sender.

| Native sender operation          | Result                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `checkAdmissionReady` (optional) | Checks dependencies for fresh admission. Unavailable dependencies block new attempts and worker readiness.                                  |
| `open`                           | Returns `created` with private runtime files, `recovered` with status alone, or `missing`. A recovery-only request cannot create a session. |
| `status`                         | Returns the current observation or authoritative absence.                                                                                   |
| `close`                          | Ends local use and reports closure or absence. Provider revocation and runtime termination have separate outcomes.                          |

Public status records `sessionId`, `state`, `deadlineWallMs` and `binding`
(provider instance, repository and grant IDs) in an immutable snapshot.
Configuration decoding and cleanup counters stay private. Status cannot
regenerate the private session files.

### Deletion and restart

OCC keeps the saved revision's Driver, Backend, profile and grant. After Agent
deletion, it retains the Namespace, Agent, revision, admission and session IDs
and deadlines, without bearers or tokens. Compute can retire while repository
cleanup is pending, missing, unknown or `invalidated`. Cleanup Work continues
independently and is shared by version and purpose. `maintenanceIntervalMs`
sets the worker's reconciliation interval. It does not set a withdrawal deadline.

On worker restart, surviving sessions and Compute material may still be usable.
A broker can recover the original broker's committed `DISPOSED` receipt.
For claimed native Git cleanup, the Worker can finish a closing attempt from
that matching receipt without the sender, recording any missing session ID.
A missing session that was exposed fails the version and keeps its cleanup open.
A closing session blocks replacement until disposal. A new version cannot settle
older cleanup. Deletion, invalidation and elapsed deadlines do not establish
disposal or provider revocation. Evidence pruning and durable recovery of lost token material from
a session are unimplemented. See [sessions and closure](#sessions-and-closure)
for what the original broker can confirm.

For prospective checks, see [repository access across worker replacement](repository-credentials/worker-replacement.md).

## Configuration

### Canonical platform registry

The API, worker and service share an immutable, versioned ConfigMap at
`configuration.registryPath`. Here Namespace `team` gets one writable ref.

```json
{
  "version": 1,
  "backendId": "repository-backend",
  "providerInstanceId": "github-production",
  "appId": "123456",
  "githubInstallationId": "789012",
  "maximumDurationSeconds": 86400,
  "repositories": [
    {
      "repositoryRef": "application",
      "repositoryId": "345678",
      "repository": "example/project",
      "namespaces": [
        {
          "namespaceId": "team",
          "profiles": ["git-write"],
          "transport": "git-only",
          "pushRefAllowlist": ["refs/heads/review/example-123"]
        }
      ]
    }
  ]
}
```

Use platform Namespace IDs. All repositories share one numeric App ID and
installation ID. OCC uses the installation ID to set the Client's token URL.
Only TokenService with `github-repository` and `nativeGit: "v1"` accepts short
names. Otherwise supply `owner/repo` and numeric IDs. Keep references, names
and IDs unique. Limits are 1,000 repositories, 128 Namespace policies per
repository and 4,096 policies total.

The service checks a grant fingerprint over provider, App, installation, repository,
duration, Namespace, profiles, push-ref rules, and permissions.
The [push-ref guardrail](repository-credentials/push-ref-guardrail.md)
covers the client hook and the prepared broker's separate ref check.

### Repository options

`GET /namespaces/:namespaceId/agents/repository-options` requires Agent `create`.
`GET /namespaces/:namespaceId/agents/:agentId/repository-options` requires
`update` on that Agent. Both read the local registry and return `repositoryRef`,
`displayName`, `allowedProfiles` and any configured description. The catalog
shows approved per-repository choices. OCC rejects more than 1,001 entries from
the Repo Driver with `503 DEPENDENCY_UNAVAILABLE`. The Driver can still read
historical Installation entries. OCC omits them from the catalog and rejects
the retired profile on Agent save and deployment.

| Discovery result                     | Meaning                                                                                         |
| ------------------------------------ | ----------------------------------------------------------------------------------------------- |
| Success with choices                 | Select an approved reference and profile.                                                       |
| Empty list                           | No approved repositories. `meta.notConfigured` marks absent Installation `repository` settings. |
| `503 REPOSITORY_OPTIONS_UNAVAILABLE` | Discovery failed after authorization. A new ordinary draft can omit repositories.               |
| HTTP 409                             | The Namespace is closed.                                                                        |

Edits require successful discovery. Writes reauthorize and resolve the
selection. See [Console repository access](console/repository-access.md#discover-and-select-repositories)
for creation and deployment rules.

### Profiles

Prepared native Git requires `git-write` and one writable branch. `git-only` permits
fetch and push. `git-and-draft-pr` also permits draft creation against an
approved base. Both exclude general REST, GraphQL, issues and arbitrary PR
operations. The [historical OpenShell installation profile](repository-credentials/protected-openshell-git.md#grant-access-to-a-github-app-installation)
inherited the App installation's repositories and permissions. For current
managed Agents, grant each repository through native Repository access.

### Standalone service inputs

Before listening, the service validates a protected JSON file with `gateway`,
`sessionPolicy`, `backend` and optional `limits` (positive safe integers).
Configuration and private keys must be private regular files owned by root or
the service user. Ancestors require the same owners and forbid group and other
writes. A root-owned sticky directory such as `/tmp` may sit above the
immediate parent. The loader rejects symlinks and file replacement.
See [configuration and TLS ownership](../flows/repository-credential-configuration.md).

For the prepared Git sender, set `backend.kind` to `github-prepared-git-registry`
with `backendId` and `registryFile`. The Driver supplies `controlSocket`,
`sessionDurationSeconds` and `publicCaPath`. Kubernetes mounts only configuration,
registry and TLS in the sender. Only the worker mounts the App signing and custody
keys. The service image must trust GitHub's HTTPS certificate chain. For a
private CA, set `NODE_EXTRA_CA_CERTS` to a readable bundle and keep certificate
and hostname verification enabled.
See [Backend configuration](backends.md) and [Installation setup](../guides/deploy/production-installation.md).

The service refuses the legacy `github-app` and `github-app-registry`
backends. Leave uncertain issuance or PR creation with the original owner.
Keep the App key there and retain the existing approval scope.

The service also rejects `github-token` and `--development-authority`. For
[local Agent access](../guides/deploy/local-repository-credentials.md), use
a GitHub App. Stopping an old local service does not revoke the GitHub token
it used.

## Token Service lifecycle

For native Git, OCC chooses an authorized Source with the same Client,
installation, repository set and required permissions, or creates one.
The OCC Driver verifies the returned scope and schedules renewal in the API.
With OpenShell custody the Gateway signs, mints and renews independently
using the saved repository IDs, permissions and Workspace Secret.
See [issuance and renewal](../flows/credential-source-lifecycle.md#issue-and-renew-a-github-installation-token).

When OCC manages renewal, each API replica waits 30 seconds after a refused
grant or token request before it tries to issue another token for that Source.
For a rate limit without a retry time, OCC waits 60 seconds. If GitHub sends
`Retry-After` or a reset time for an exhausted quota, OCC uses the later
deadline, up to one hour. Git access can lapse if the current token expires
before renewal succeeds. Manual rotation can retry immediately.

For prepared Git, the Worker tracks each session and owns token recovery.

`PREPARED_GITHUB_RECOVERY_REQUIRED` stops minting. [Recover the issuing owner](../guides/repository-credentials/team-runbook.md#replace-a-rejected-app-key)
with its original attempt and custody. Wait until 72 minutes after intent or
verified provider expiry plus clock skew, whichever is later. A GET cannot
settle uncertain issuance.

## Sessions and closure

Only the trusted worker or operator has access to the private mode-0600 Unix
control socket. Its parent directory stays outside the client. The HTTPS client
listener exposes no admission or close endpoint. Control bodies may be at most
16 KiB.

| Control request                              | Result                                                            |
| -------------------------------------------- | ----------------------------------------------------------------- |
| `GET /v1/capabilities`                       | Registry-backed service's durable admission version               |
| `POST /v1/sessions` with the saved admission | Private status, client configuration and bearer on first creation |
| `GET /v1/sessions/{id}`                      | Private session and cleanup status                                |
| `POST /v1/sessions/{id}/close`               | Immediate local closure status, with cleanup reported separately  |

### Recover an admission

The Worker saves the attempt before it asks the broker to open a session.
The broker checks the ID and request against that attempt through the Worker's
private receipt socket. It refuses new admissions if the journal is unavailable.
The Worker checks `durableAdmissionVersion: 1` for readiness and new attempts.
Recovery, closure and runtime retirement can proceed without that version check.

The Worker sends the saved ID in `X-Admission-Id` (a 13-digit Unix timestamp in
milliseconds, a hyphen and a lowercase UUIDv4). A new ID must be under 60 seconds
old and cannot be future-dated. HTTP 201 returns the bearer once. If a response
is lost, inspect the original owner. Repeating the same admission can recover
status (HTTP 200). It cannot return another bearer. Conflicting requests fail.

For `operator open`, set `--admission-id` to the admission ID that the
Worker saved. Use `--request-json` to specify a private file with the saved
`durationSeconds`, `profile`, `namespaceId`, `repositoryRef`,
`expectedBinding` and `deadlineWallMs`.
Keep `preparedOnly: true` for a prepared attempt. Omit `durableAdmission` from
the file. The CLI adds it to the control request.

Set `recoverOnly: true` to prevent the request from opening a session. If the
broker has no admission, recovery can permanently close that attempt to new
admission. For an existing session, disposal remains unknown until the original
broker records a terminal receipt.

The broker can return `overloaded` when it tracks twice the session limit in
admission records. Restart loses local records. The Worker can still read
committed receipts, which contain no bearer or token.

### End a session

Closing or expiring a session prevents use and cancels its exchanges. A status
read observes expiry without starting cleanup or cancellation. Clock rollback
cannot restore even a reserved exchange. The bearer requires a live broker
and upstream authorization.

After TLS verification, the broker checks the Worker's one-use permit,
cancellation and the deadline before the first write. Withdrawal blocks new
permits. A send that the Worker already authorized can still start before
its deadline. Reconcile uncertain GitHub writes without replaying them.

`CLOSED` ends local use. The broker reports `DISPOSED` after the session's
work finishes. The Worker separately checks installation token disposal and
the outcome of any draft request. See [withdrawal](repository-credentials/prepared-native-git.md).

## GitHub response data

The retired [protected metadata exchange](credential-sources/protected-repository-metadata.md)
returned only `{ id, full_name }`. The [repository metadata GET](repository-credentials/access-levels.md#repository-metadata)
returns GitHub's full response. An approved GitHub App can authenticate it.

The prepared broker admits Git and, with an explicit grant,
[one draft pull request](repository-credentials/prepared-native-git.md#let-the-agent-open-a-draft-pull-request).
A successful draft receipt includes the pull request identity, URL and
branches. The broker denies general REST and GraphQL requests.

## Client routing and limits

<a id="git-and-github-cli"></a>

### Git and draft creation

The client runs `/usr/bin/git` with the user's arguments, HOME, identity, hooks,
aliases, remotes and worktrees.

At startup, Kubernetes copies the client material and prepares its private
subPath. Preparation checks generation, manifest, session metadata, paths and
ownership before writing `gitconfig`. It never reads a bearer or opens a session.

Each HTTPS host maps to one gateway origin and CA policy. Rewrites preserve
repository casing and an optional final `.git`. Other repositories on that
host also reach the gateway, but receive no bearer. Separate authentication
requires a native override. SSH and cross-repository submodules are unsupported.

The generated Git configuration resets helpers, sets `credential.useHttpPath=true`,
verifies TLS with optional CA trust and disables redirects for the exact gateway
origin. The helper checks the effective protocol, host, port, username and
repository path after Git decodes percent-escapes. An escaped spelling can
match the admitted host and path. The gateway rejects any `%` in a request
path. Dot segments, extra components, unmatched names or ambiguous `.git`
spellings yield no bearer. The broker constructs the canonical upstream path
for discovery, upload-pack and receive-pack. Endpoint, method, media-type,
service-query and profile checks still apply.

Use `OCE_REPOSITORY_REF` to select a binding when several match. Conflicting
or stale selections fail remote authentication. The helper checks the
selected generation and deadline before reading the bearer. The broker
can close the session earlier. Local Git commands skip the helper. Native
settings can override these defaults and other helpers can retain
credentials. OCE's helper ignores `store` and `erase`.

The standalone client runs `git`. A prepared grant can also allow
`oce-github pr-create --draft` in the Agent runtime. The broker does not
configure stock `gh` with the session bearer.
For `gh api` with a Credential Proxy, see
[Source-backed pull request creation](repository-credentials/access-levels.md#pull-request-creation).

### Service limits

| Resource              | Default                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| Sessions              | 16 sessions including pending cleanup                                                                  |
| Sockets and exchanges | 64 sockets per listener, 32 exchanges total, four per session                                          |
| Request head          | 32 KiB and 64 header pairs, 8 KiB request target                                                       |
| Git data              | 1 MiB fetch input, 256 MiB push input and Git output. Gzip input has separate wire and decoded limits. |
| Draft creation        | 64 KiB request and 1 MiB response. The broker fixes these limits.                                      |
| Git timing            | Five minutes total, 30 seconds for response headers, five seconds without progress                     |

For a larger upload-pack response, set the fetch-specific bounds in protected
service configuration. For example, `gitFetchResponseBytes: 17179869184` allows
16 GiB. Set `gitFetchFirstHeaderMs` and `gitFetchStallMs` to `60000` and
`gitFetchExchangeMs` and `maxExchangeMs` to `1800000` for a 30-minute ceiling.
Absent a fetch-specific limit, the corresponding `gitResponseBytes`,
`firstHeaderMs`, `stallMs` or `exchangeMs` override applies. `maxExchangeMs`
caps every exchange and defaults to the `exchangeMs` override when one is set.

Each stream occupies a socket and an exchange slot until completion or session
expiry. Overrides must be positive and finite. See [dispatch deadlines](../flows/repository-credentials.md#4-reserve-acquire-and-dispatch).

On `SIGTERM` or `SIGINT`, the service allows 60 seconds for cleanup. Unsettled
actions retain capacity until exit. On timeout it reports outstanding
obligations and terminates. The Worker tracks token cleanup separately.

The [service flow](../flows/repository-credentials.md) and [Agent flow](../flows/agent-repository-credentials.md)
trace the implementation. The [testing guide](../testing/repository-credentials.md)
distinguishes fixture coverage from live-provider qualification.
