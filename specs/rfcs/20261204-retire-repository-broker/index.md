---
status: Proposed
implementation_status: Not implemented
author: stevenlee-oai
---

# Retire the Repository broker

**RFC-20261204-retire-repository-broker** · [Current callers, controls and test coverage](coverage.md)

TokenService already supplies Git credentials to supported Sandbox Agents.
Two workflows still need the standalone Repository broker. **We propose to
retire both.** OpenClaw Enterprise would require a supported Sandbox,
Credential Proxy and TokenService for managed Repository access.

- A Dedicated Codex Agent without a Sandbox would lose managed private Git,
  including pushes to one approved ref and permission to open one draft pull
  request (PR) against a fixed base. The broker’s standing approvals would end.
- Developers would lose the local service that mediates Git and selected
  GitHub API requests with a personal access token or host `gh` token.

For example, a team can let an Agent push only `refs/heads/review/docs` and
open one draft from that branch to `main`. A Source-backed Write grant can
allow pushes to other refs. Its optional PR route can accept a different
head, base or draft flag and more than one request. **Never convert the old
grant to Write.** A team that needs those restrictions cannot move to this
design. GitHub branch protection is outside Credential Design 1.0.

## Why retire it

For Source-backed Git, the paired Proxy limits credential use to the admitted
routes. Neither the Agent nor TokenService calls the broker. Retiring the
broker removes a second HTTPS service with separate sessions, token
preparation, request inspection, recovery and release checks.

[Credential Design 1.0](../20261124-credential-design-1-0/index.md) excludes
the broker. Its [Git decision](../20261124-credential-design-1-0/github-app-template-policy.md)
called for keeping the stronger modes until we could match their controls.
[Native PR publication](../20261126-native-github-pr-publication.md) added a
narrow way to publish with a shared token. The gap in the example remains.
This proposal supersedes the requirement to keep the broker. It amends
[RFC-0008](../0008-repository-credentials/index.md) and the decision to keep
prepared Git in [RFC-0023](../0023-egress-proxy-credential-lifecycle/github-installation-access.md).

[PR #7413](https://github.com/openclaw/openclaw-enterprise/pull/7413) retired
the legacy Egress Proxy and its protected Git transport. The standalone
broker still uses prepared tokens. Its retirement can proceed independently
of Namespace Secret retirement.

## What an operator would do

1. **Choose explicitly.** An administrator can configure supported
   [Source-backed access](coverage.md#what-credential-design-10-covers)
   and issue new, explicit Repository grants. Agents can also run without managed
   Git. The chart, local tools and controller must reject retired settings by
   name without printing secrets. Deployment must refuse an old grant that
   it cannot enforce. Never copy credentials or switch senders on failure.
2. **Finish old work under the original release.** Stop new broker admissions,
   remove standing approvals and retire affected revisions. Keep the original
   Worker, broker, keys and issuer available to close sessions, settle sends
   and dispose of tokens. Closing a session does not prove disposal. Stop local
   development instances separately. Their token owners control revocation.
3. **Refuse an unsafe upgrade.** Check before stopping unrelated Agents or
   removing the old owner. Block on live broker authority, usable permits,
   pending broker work or missing evidence. Identify the owner and next action.
   Prevent new admissions and recheck the durable conditions in the migration.

A lost reply can leave a [final draft receipt](https://github.com/openclaw/openclaw-enterprise/blob/b223c02eae30709b67b9e838b1a964e5920a6139/apps/controller/src/drivers/repo/github/access/prepared-repository-git.ts#L1365-L1391)
marked `outcome_unknown`. The running broker cannot count that as a confirmed
withdrawal. For retirement, we propose to keep this receipt as history once
the revision has stopped, no send remains possible and the original owner
has proved session disposal and settled token custody. Keep the allowance
spent. Never replay the send or claim that the PR failed. An unfinished
receipt or missing disposal evidence still blocks the upgrade.

## Interface changes

### APIs

Remove `repositoryStandingApproval` from Agent updates. Remove these routes
under `/namespaces/{namespaceId}/agents/{agentId}` from the [API](https://github.com/openclaw/openclaw-enterprise/blob/b223c02eae30709b67b9e838b1a964e5920a6139/packages/contracts/src/api/routes.ts#L1921-L1988).

- `GET repository-approval-scopes`
- `GET repository-approvals`
- `POST repository-approvals/{approvalId}/remove`

Remove the broker’s HTTPS service, session commands, private control,
receipt and token-use sockets, and their clients. Update generated contracts
and callers. Keep Source-backed revision grants, `repository-options`,
`repositoryAccess` and the separate
[GitHub App Client approval and discovery contracts](../20261203-github-app-discovery.md).

### IAM

Remove the operation entries for those routes. Keep Agent `administer` and
the independent Repository and Source permission checks. Grant no new access.
Remove Kubernetes permissions and mounts used only by the broker.

### Database entities

Use a forward migration. Retire broker session attempts and receipts,
standing approvals and execution records, prepared token families, attempts,
uses and draft allowances from active use. Keep the nonsecret records needed
to explain approvals, disposal and possible writes, including spent allowances.
Retain audit and immutable revision history without allowing another deployment
from retired authority. Remove dependent grants, functions and the
[standing execution trigger on `occ.agents`](https://github.com/openclaw/openclaw-enterprise/blob/b223c02eae30709b67b9e838b1a964e5920a6139/migrations/0061_repository_credential_authority.sql#L160)
before removing their targets.

**Keep withdrawal durable.** A [GitHub grant change](https://github.com/openclaw/openclaw-enterprise/blob/b223c02eae30709b67b9e838b1a964e5920a6139/packages/occ/src/github-withdrawal.ts#L65-L98)
can remove access from an active revision. It can also affect a Source-backed
deployment while its work is queued or claimed. Today [`withdrawFinite`](https://github.com/openclaw/openclaw-enterprise/blob/b223c02eae30709b67b9e838b1a964e5920a6139/packages/occ/src/state/postgres-repository-sessions.ts#L132-L188)
queues removal for each affected revision and marks any broker sessions for
closure. Keep the queue write in the same transaction as the grant change.
The Worker must finish pending removals. Preserve removal, retirement and
expiry records. TokenService checks them before renewal, even after the work
finishes.

### Driver contracts

- Remove [`NativeRepositorySender`](https://github.com/openclaw/openclaw-enterprise/blob/b223c02eae30709b67b9e838b1a964e5920a6139/packages/contracts/src/drivers/repo/index.ts#L145-L180),
  broker session types and the Repo Driver's `standingApprovalScope` and
  `allowsStandingApproval`. Keep `listOptions`, `resolve`, the GitHub Backend’s
  `drivers.repo` selection, policy, identity checks and Source token issuance.
- Remove [Compute](https://github.com/openclaw/openclaw-enterprise/blob/b223c02eae30709b67b9e838b1a964e5920a6139/packages/contracts/src/drivers/compute/index.ts)
  inputs and observations for broker files, release checks and standing
  execution evidence. Keep placement checks, Source activation, Stop and
  withdrawal. Keep `repositoryWorkerRestartDisposition` and the deployment
  inventory’s `repositoryWorkerRestart`. The [updater](https://github.com/openclaw/openclaw-enterprise/blob/b223c02eae30709b67b9e838b1a964e5920a6139/scripts/upgrade-production-images#L2054-L2079)
  can refuse a controller-only update when it cannot verify that a running
  Source-backed Agent can safely lose its Worker.
- Reject `repository.nativeSender`, `repository.preparedGitHub` and the
  broker’s `repositoryCredentials` Helm settings. Remove its sidecar, images,
  socket mounts, network rules, local launch options and client tools. Keep the
  [independent readers and runtime tools](coverage.md#independent-readers-and-tools).

## Simplifications

Disabling the Helm sidecar alone would leave the local service, saved sessions
and recovery obligations. Keeping only the prepared mode would preserve the
team's example but retain most of the second service. If that control is a
requirement, keep the broker pending a separate design. This proposal adds
no replacement proxy or compatibility mode.

## Acceptance Criteria

These are requirements for subsequent implementation PRs. The [existing
evidence](coverage.md#what-the-tests-establish) predates retirement.

- **AC-1.** Install on a fresh cluster. Start an ordinary Dedicated Codex
  Agent without a Sandbox, broker or Git grant. Verify chat. Old chart, local and
  Installation selections must fail explicitly. An authorized Agent editor
  cannot deploy a saved restricted grant as broader access. Check that this
  attempt issues no credential and sends no Git request.
- **AC-2.** Run the updater on populated PostgreSQL. Check refusal before
  unrelated Agents stop. Exercise live sessions, outstanding permits,
  unfinished receipts and unsettled custody separately. With the retirement
  conditions met, verify the upgrade succeeds and preserves a final unknown
  receipt without replay or a reusable approval. Stop and replace an Agent.
  With Channel egress off, verify the controller-only upgrade still refuses
  an unknown restart assessment for a running Source-backed Agent.
- **AC-3.** With Agent deployment, Source use and GitHub App permissions,
  exercise OpenShell on both supported Harnesses and managed Box on Codex.
  Verify clone, permitted push, denied write and denial on an unselected
  repository. Exercise scoped PR creation with the API route enabled. Omit
  Read on another repository covered by the token and verify denial. Check
  remote results independently.
- **AC-4.** On OpenShell, carry pending Source-backed withdrawal work through
  upgrade. Cover an active revision and a deployment still in progress. Verify
  the Worker finishes removal, renewal cannot restore access and an authorized
  peer still works. On Box, stop the Agent, narrow Write to Read and redeploy.
  Verify fetch succeeds and push fails.
- **AC-5.** Exercise the exact public GET and a denied request in each
  supported Sandbox. Separately verify the public reader’s opt-in and path
  limits without a Repository grant. Identify controlled peers, installed
  enforcement and live GitHub results separately.

Review the losses above before implementation. A separate plan will link
the approved changes and their verification. Update the current references,
operator guides and release checks with the implementation.
