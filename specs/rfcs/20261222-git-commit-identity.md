---
status: Proposed
implementation_status: Implemented
author: kevinlin-openai
---

# Proposal: One Git commit identity per Agent

- **ID:** RFC-20261222-git-commit-identity
- **Created:** 2026-12-22
- **Last updated:** 2026-12-22
- **RFC PR:** [#9042](https://github.com/openclaw/openclaw-enterprise/pull/9042)
- **Related:** [Repository credentials](../../docs/reference/repository-credentials.md) and [Agent workspace files](../../docs/reference/agents/workspace-files.md)

## Summary

The Worker's credential owner verifies the GitHub App bot on first authorized
use. It reuses the name and email for authorized Agents that use the same App.
Shared startup sets these as the default Git author and committer for
**every checkout in that Agent**, including forks, unrelated clones and local repositories
with no remote. Local Git settings still take precedence.

The Agent needs at least one approved Git read or write grant backed by
the App to receive the default. Repository permissions still control each
fetch and push. A commit that names the bot proves no access to its remote.

## Motivation

[Repository approval](../../docs/reference/repository-credentials/access-levels.md)
controls what the Agent can fetch or push. Git separately chooses the name and
email recorded in a commit. Today a successful clone can lead to “Author
identity unknown” or a commit attributed to the container user.

For example, assume the App slug is `example-review` and GitHub returns bot
user ID `12345`. With no overrides, both identity lines in an ordinary new
commit should show `example-review[bot] <12345+example-review[bot]@users.noreply.github.com>`.
Agents using the same App share that identity. It cannot distinguish Agents
or prove who authorized a push.

## Goals

- **G1.** Derive both defaults from a verified App without giving the Agent
  a signing key, a new token or additional network access.
- **G2.** Use one default across the Agent's existing and future checkouts.
  Preserve explicit Git settings and keep the default isolated to that Agent.
- **G3.** Use one implementation across supported execution paths. Keep
  credential delivery, network rules and repository authorization unchanged.
- **G4.** Reuse verified identities within each credential owner.
  Retry failed lookups on the next deployment.

## Non-goals

Commit signing, mandatory attribution, changing existing commits, granting
write access, enabling new combinations of Drivers, adding a settings page
and implementing GitLab are outside this proposal.

## Proposal

### Architecture

The diagram shows the implemented launch flow. The credential owner
checks access before it consults its cache. Only the name and email cross the
runtime boundary for attribution.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryTextColor: "#344054"
    lineColor: "#8B949E"
  flowchart:
    curve: linear
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Worker["<b>Worker</b><br/>Check repository authority"] -->|provide callback| Launch["<b>Compute or Sandbox</b><br/>Prepare new workload"]
  Launch -->|invoke Worker callback| Owner["<b>Credential owner</b><br/>Check signing authority"]
  Owner -->|authorized use| Cache["<b>Owner cache</b><br/>App ID"]
  Cache -->|miss| Repo["<b>Repository Driver</b><br/>Verify App and bot"]
  Repo -->|save name and email| Cache
  Cache -->|return name and email| Launch
  Launch -->|launch inputs| Start["<b>Shared startup</b><br/>Set Git defaults"]
  Start -->|one identity| Git["<b>Agent's Git</b><br/>All checkouts"]

  classDef owner fill:#eef4fa,stroke:#8294a8,color:#26364a
  classDef runtime fill:#edf6ef,stroke:#829d87,color:#264331
  class Worker,Owner,Cache,Repo,Launch owner
  class Start,Git runtime
```

### Authorize each launch

The [Worker](../../apps/controller/src/worker.ts) checks current repository
authority in `prepareAfterPredecessors`. After those checks, use the Agent's
authorized bindings to select a single App. Multiple repositories under
the same installation need only one lookup. Public reads, static
tokens and metadata-only grants cannot select a bot. If no App qualifies,
leave Git unchanged. Current admission requires a single credential owner.
If a future Driver allows conflicting Apps, warn and omit the default.
Binding order must never choose the bot.

The Worker binds the lookup to the credential owner it already authorized.

- For a GitHub App Source, the selected [OCC](../../apps/controller/src/drivers/token-service/occ/driver.ts)
  or [OpenShell](../../apps/controller/src/drivers/token-service/openshell/github-app.ts)
  TokenService rechecks the Source, Client, installation endpoint and issuer
  before cache access. This works with existing Clients and reused Sources.
- For [prepared Git](../../docs/reference/repository-credentials/prepared-native-git.md),
  the [prepared owner](../../apps/controller/src/backends/repository-credentials/prepared-git-owner.ts)
  checks the issuer origin for its configured App. Session creation and
  recovery stay unchanged.

The Worker passes only a callback to Compute. It never asks the repository
policy to select an App a second time.

### Cache verified identities in the credential owner

An [installation selects one delivery mode](../../apps/controller/src/composition/installation-config.ts).
The selected TokenService or prepared Git owner creates its own in-memory
cache bound to one GitHub issuer. The Worker passes no cache to Drivers.
Replacing the owner or restarting the Worker starts with an empty cache.

After authorization, concurrent launches for the same App ID share one
lookup. A successful lookup stores only the public name and email. A cache
hit skips signing and both GitHub requests for attribution. Failures and
timeouts leave the entry available for retry. Token issuance still requires
its own authorization and credentials.

### Verify the App and bot

On a cache miss, the owner signs an App JWT. The
[Repository Driver](../../apps/controller/src/drivers/repo/github/commit-identity.ts)
checks both IDs against the original JSON number tokens. Each must be a
positive decimal integer within JavaScript's safe integer range. Reject
fractions and exponent notation even if parsing would yield an integer.

1. Authenticate [`GET /app`](https://docs.github.com/en/rest/apps/apps#get-the-authenticated-app).
   Require the registered numeric App ID and a valid slug. Ignore the display
   name, installation owner, local Git settings and model output.
2. Append `[bot]` to the slug. Request
   [`GET /users/{username}`](https://docs.github.com/en/rest/users/users#get-a-user)
   with the entire login encoded as one path segment. Use a separate public
   request to the same trusted GitHub API origin. Never forward the App JWT.
   Enforce TLS, a deadline and response size limits. Reject redirects.
3. Require an exact login match, type `Bot` and a positive integer user ID
   parsed without loss. Use the login as the name. Form the
   [GitHub noreply address](https://github.com/actions/create-github-app-token/tree/v2)
   from `<bot-user-id>+<login>@users.noreply.github.com`. The App and
   installation IDs identify different objects.

Limit the optional lookup to five seconds. Never enable
[Secret reveal](../../docs/reference/credential-sources/openshell.md#github-app-custody)
or move a key for attribution. If only identity resolution fails, continue
without the managed default and warn the operator that Git may require an
explicit identity. This includes timeouts, rate limits, an unavailable signer
and invalid bot responses. Omit credentials and provider response bodies from
warnings. Retry on the next authorized deployment. Required App authentication
and repository authorization failures still block launch.

### Launch and restart behavior

Compute or the Sandbox calls the Worker only when preparing a new launch.
The callback stays in the control plane. Only its result reaches startup.
Registration and Worker startup perform no lookup. After an App rename,
restart the Worker and deploy a new Agent version to pick up the new name.

Once a launch saves its inputs, retries and container restarts preserve the
original decision, including the absence of a default. Status checks and
credential renewal leave the running Harness unchanged. To retry a failed
lookup, deploy a new version of the Agent with the same settings.

OpenShell serializes preparation and activation in the Sandbox. Preparation
publishes the complete plan by atomic rename. An overlapping retry can
refresh credential projections but must preserve the saved identity decision.
After activation, a late request cannot put the plan back in preparation.

### Configure Git once at startup

Extend [shared runtime startup](../../apps/controller/src/drivers/compute/runtime-startup.ts)
with one routine that runs where Git executes, before the Agent starts.
Write one private system configuration for the Agent. Keep the existing
credential configuration and add these defaults for the example App.

```gitconfig
[user]
    name = "example-review[bot]"
    email = "12345+example-review[bot]@users.noreply.github.com"
```

Validate both values, reject control characters and quote them using Git
syntax. Keep the fragment outside retained workspaces. Skip it if the launch
has no identity, so a previous bot cannot survive a failed lookup or a
removed grant. Leave user files and existing
credential settings intact. Never set author or committer environment
variables. Preserve explicit overrides and the original author of a
cherry-picked commit.

### Deliver the same defaults where Git runs

| Execution path                                                                            | How it uses the shared routine                                                                                                                                                                                                                                                |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Kubernetes](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts) | Pass the data to the supported Harness entrypoint. For prepared Git, preserve the [material initializer](../../apps/controller/src/drivers/compute/kubernetes/repository-material-init.ts), URL rewrites, hooks, helper and TLS configuration.                                |
| [OpenShell](../../apps/controller/src/drivers/sandbox/openshell/driver.ts)                | Run inside the dedicated Codex Sandbox or OpenClaw worker. The private system file includes the image configuration for Codex or the [worker configuration](../../deploy/runtime/openshell-worker.gitconfig) for OpenClaw. Preserve helpers, CA trust and token placeholders. |
| [Strands Box](../../apps/controller/src/drivers/sandbox/strands-box/resources.ts)         | Run inside the Box before Codex starts. Set `GIT_CONFIG_SYSTEM` for Codex. Keep the [inner launcher’s](../../deploy/runtime/strands-box/inner.mjs) separate global Git configuration, scoped authorization header and proxy.                                                  |
| [Docker](../../apps/controller/src/drivers/compute/docker/index.ts)                       | The shared wrapper receives no eligible grants today. Install no defaults. Keep rejection of unsupported managed repository deployments.                                                                                                                                      |

A Gateway-only initializer misses dedicated workers. Both the Codex command
and the OpenClaw worker entrypoint must call the same routine. Compute and
Sandbox Drivers only deliver the values and expose the fragment. All Git
configuration syntax and precedence decisions belong to shared startup.

## Interface changes

### APIs

No changes. The caller cannot supply identity fields.

### IAM

No changes. Use existing Client, Source, Agent and repository checks.

### Database entities

No changes. The credential owner keeps the cache in memory.

### Driver contracts

The Worker supplies one optional callback after authorization. The callback
captures the selected Source and its owner, or the prepared Git owner.
The Worker handles optional lookup failures. The Repository policy
interface stays unchanged.

```ts
type GitCommitIdentity = {
  readonly name: string;
  readonly email: string;
};

interface ComputeRevisionContext {
  resolveGitCommitIdentity?(signal: AbortSignal): Promise<GitCommitIdentity | undefined>;
}

interface SandboxHarnessContext {
  resolveGitCommitIdentity?(signal: AbortSignal): Promise<GitCommitIdentity | undefined>;
}
```

These are additions to the existing interfaces. [Compute](../../packages/contracts/src/drivers/compute/index.ts)
forwards the same callback to the [Sandbox](../../packages/contracts/src/drivers/sandbox/index.ts)
when it hosts Git. The Agent receives no repository list for attribution.
A future GitLab integration could return the same pair without changing startup.

## Simplifications

Binding the callback to the owner removes separate policy registration and
Client selection for attribution. One Agent-wide default removes URL matching,
conditional includes and per-checkout setup. Changing remotes has no effect on attribution. A local
commit in an unrelated project can carry the bot name and email. Users can
set a different identity in that checkout. Resolving during launch keeps
the signing key with its owner and avoids a separate admission-time lookup.

## Acceptance Criteria

- **AC-1 (G1, G2).** Grant an Agent read access to one repository and
  read/write access to another through the same real test App. Deploy
  through the Console on a Worker with an empty cache. Verify one bot
  lookup for the launch. Make a local commit in each clean clone.
  Compare both identities from
  `git log -1 --format='%an <%ae> | %cn <%ce>'` with the verified bot.
  Confirm the read-only repository still rejects a push.
- **AC-2 (G2).** Check a retained clone, a new unrelated clone and a
  repository created with `git init`. Use `git var GIT_AUTHOR_IDENT` and
  `git var GIT_COMMITTER_IDENT` to verify the same default with or without
  remotes. Set local `user.name` and `user.email` in one checkout. Only its
  identities should change. Verify isolation from another Agent.
- **AC-3 (G1, G2, G4).** Force a timeout on the first bot lookup. Expect
  a warning, no managed default and continued access within the grant.
  Restore lookup. Retry the saved launch and verify that it keeps no default.
  Deploy a new version with unchanged settings and verify a fresh lookup
  and the correct identity. Repeat with a mismatched bot and an unavailable
  signer. A failed required credential or scope check must still block launch.
  Confirm that maintenance and container restarts with unchanged inputs
  perform no lookup.
- **AC-4 (G3).** Repeat the commit check through real Agent tools on Kubernetes
  with OpenShell Codex, OpenShell OpenClaw, Strands Box Codex and prepared
  Codex. Check retained sessions, helpers, TLS, proxy and push restrictions.
  Verify no new Agent egress or signing material. Docker and Agents with
  only public Git access must receive no managed default.
- **AC-5 (G3, G4).** Test TokenService and prepared Git in separate
  installations. In each, launch two authorized Agents concurrently on one
  Worker with the same App. Verify one lookup and no further request for a
  later launch. Withdraw access and verify that the cached identity cannot
  authorize a launch. A new owner must verify the App again, even on the
  same origin. For TokenService, also verify a separate lookup for a second App.
- **AC-6 (G1, G3).** Overlap two OpenShell preparation requests, then
  activate. Preserve the first saved decision whether the bot lookup succeeded
  or failed. A late preparation must leave the active Harness intact.
- **AC-7 (G1).** Reject fractional App and bot IDs that round to integers.
  Retry with valid IDs and verify that the owner caches only the verified pair.

## Delivery and verification

The [credential flow](../../docs/flows/agent-repository-credentials.md)
traces the implementation. Controlled tests exercise Git, the issuer,
Worker and launch programs. Verify fresh launches, restarts and pushes
on each installed runtime before rollout.

## Manual Notes

## Changelog

- 2026-12-22 15:54 — Bind each cache to its credential owner. Specify retry ordering and exact ID validation. (authoring-run/e464c02c2ef70c6f - d074662f03a36423c632dc7a788b79cf40806f47)
- 2026-12-22 15:04 — Share verified bot identities across authorized launches on one Worker. (authoring-run/4d258ec06913bf1b - 1cab952e8a5b6d11bf4173ff1063916e230bf695)
- 2026-12-22 14:54 — Bound the launch callback to the selected credential owner. Removed the second policy lookup. (authoring-run/e464c02c2ef70c6f - 49f00fbabbd9e3d4fc4129d6aa497c3d56e42bd2)
- 2026-12-22 14:40 — Recorded the implementation and its verification limits. (authoring-run/e464c02c2ef70c6f - bb7302065ca34eaaadb32312e184b66715d4c0c0)
- 2026-12-22 14:36 — Specified the Worker callback and launch-time authorization check. (authoring-run/e464c02c2ef70c6f - f5692feb0fe21ba3200a05c6e70836dd7b7de64e)
- 2026-12-22 14:16 — Moved identity resolution to runtime launch and selected one default for all Agent checkouts. Removed the migration and remote matching. (authoring-run/e464c02c2ef70c6f - 807e303c6a021e7f08022bc3b80d17068788cd17)
- 2026-12-22 13:38 — Kept Git defaults only in the Agent revision and removed Client and session caching. (authoring-run/e464c02c2ef70c6f - 807e303c6a021e7f08022bc3b80d17068788cd17)
- 2026-12-22 13:34 — Confirmed both access levels, matching remotes with local overrides and deployment on bot lookup failure. Updated AC-1 through AC-3. (authoring-run/e464c02c2ef70c6f - 807e303c6a021e7f08022bc3b80d17068788cd17)
- 2026-12-22 13:30 — Proposed repository-scoped Git defaults and shared startup. (authoring-run/e464c02c2ef70c6f - 807e303c6a021e7f08022bc3b80d17068788cd17)
