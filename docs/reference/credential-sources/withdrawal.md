# Credential source withdrawal

Withdraw a [credential source](../credential-sources.md) from one Agent without
deleting the Source. Some Drivers require you to stop the Agent to complete
withdrawal.

## Withdraw a source from an Agent

To request withdrawal from the Agent's selected version, send
`POST /namespaces/:namespaceId/agents/:agentId/credential-sources/:credentialSourceId/withdraw`.
The caller needs `agent:operate`. The selected version must use the Source
for Harness authentication, an explicit Source attachment, a Gateway binding,
an upstream channel proxy or a selected Plugin. A Plugin selection needs no
separate Agent attachment. OCC records the withdrawal before the Worker acts
and returns `202` with state `pending`.
Depending on the Driver, a credential already installed in the Sandbox can
still authorize a new operation.
A saved version with the source that is not yet selected gets its own
withdrawal, so it never attaches the Source. A withdrawn required model fails
that deployment with `CREDENTIAL_WITHDRAWN`. A pending optional Plugin withdrawal blocks activation; after confirmed revocation, retry or maintenance can configure the remaining bindings. The frozen Agent revision does not change. An earlier version
that still runs because the selected version's deployment has not finished
replacing it gets its own withdrawal too. A replay returns the
same withdrawal and makes the caller its `requestedBy`. It queues another
attempt only if none is queued or running; a queued attempt runs at once.

For a Source bound to Gateway startup, withdrawal blocks another managed start of that revision, but cannot erase the running Gateway's environment or confirm revocation while its staged Secret may remain. The status stays `pending` with `CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT`. Stop or retire the revision to remove its staged copy. If the Source is also used through Credential Proxy, the Worker withdraws that use separately and still waits for Gateway retirement before confirming the whole withdrawal. Once Stop clears the selected version, the status endpoint returns `404`; the revision's revocation record and audit event remain.

For an [upstream channel proxy](../agents/network-proxy.md), withdrawal blocks
new delivery. If the revision enables a channel, withdrawal stays pending
until Stop or retirement drains the route and clears Envoy's copy. If the
revision enables no channels and uses the Source only for the proxy, the
Worker can confirm withdrawal without stopping the Agent.

For [Strands Box](../drivers/strands-box.md#rotation-and-retirement-limits),
withdrawing an optional GitHub App or direct API Source leaves the model
eligible for OCE HTTP chat. A pending direct API withdrawal blocks new starts
and causes the next refresh check to refuse delivery for every Source on that
revision, even while the Worker is offline. The Worker cannot remove a single
binding from the running Pod. Stop the Agent and confirm retirement to
complete withdrawal.

For a staged TokenService Source with OpenShell, the Worker rechecks the requester's exact `agent:operate`
authority. Compute asks the selected native Credential Proxy to remove the binding from the saved
Sandbox target. Sandbox removes the binding's injection rule and exclusive network access while preserving independent, non-overlapping credential-free grants. An overlapping retained grant prevents confirmed native reduction. Proxy detaches the Provider and checks its native receipt. The Worker
records `revoked` after that receipt reaches `REVOKED`, or after Proxy independently confirms that the Sandbox is absent. An unconfirmed policy, receipt, or absence leaves
the withdrawal `pending` with `DEPENDENCY_UNAVAILABLE` for retry.

An older standalone revision can retain an Installation default on the model
host and port. OpenShell can withdraw an unrelated binding even when the
revision also has a repository binding. OpenShell checks the loaded and
effective policies. No remaining rule may cover the selected route.
Observation and application still reject the model conflict. Correct the
[default](../drivers/openshell-sandbox.md#configuration) and deploy a new
revision to replace the saved rule.

Withdrawal keeps the Source and its credential. Other Agents can continue using
the same Provider. After the last binding detaches, the Provider's lifetime
depends on who stores the credential.

- With OCC custody, Proxy removes its delivery copy, including the Provider and
  profile.
- With [OpenShell custody](openshell.md), the Provider holds the Source
  credential. Removing the Source deletes the Provider and its profile.

OCC automatically retires deployment-created GitHub Sources after the last
reference clears. Manually enrolled Sources remain until you delete them.
OpenShell renews independently while the Provider exists. Issued tokens can
remain valid at GitHub until expiry.

For [Console-managed Git](../repository-credentials/access-levels.md#console-managed-access),
a narrower approval blocks new use when OCC saves it. OCC learns of GitHub
changes only when it checks access, for example during discovery, deployment
or Worker preparation. If a list omits an approved repository, OCC checks it
directly because entries can move between pages. An inconclusive lookup blocks
that request and preserves existing grants. OpenShell renews independently.

On a saved reduction or confirmed loss, OCC records withdrawal for affected
queued and running revisions. The Worker removes their access even if the
editor who discovered the change lacks Agent `operate`. Other authorized
Agents can keep sharing the Source. You need not withdraw each Source manually.
Reapproval requires a new deployment for withdrawn revisions. Access can
continue until removal succeeds. For urgent containment, revoke access at GitHub.

With OCC custody of a shared GitHub App Source, a withdrawn Agent or one whose access has
narrowed can block delivery of renewed tokens to everyone while its Sandbox
remains attached. This also applies to manual rotation. For example, changing
the GitHub App Client can invalidate a saved binding.

Check `git-source.delivery-recipient-warning` for the `agentId`, `revisionId`
and `reason`. OCC queues withdrawal when needed after a repository access
downgrade. For `repository_policy_changed`, check the Installation ceiling
and repository registry. Stop or withdraw revisions whose saved requests no
longer qualify. Once they detach, automatic renewal can resume if the Source
and remaining Agents still qualify.

Direct template-associated `credential_source` bindings on OpenShell
also support live per-binding withdrawal (including alongside an active `repository` binding)
without stopping the Agent. With OCC custody, a static rotation or OAuth renewal rechecks each recipient Agent's live
`servicePrincipalId` `credential_source:operate` grant on the pushed Source, consent state, and withdrawal state before
resolving the token and again just before updating the Provider. A grant lost on another Source does not block it. Withdrawal after that last check
can race with delivery. With [OpenShell custody](openshell.md#direct-bindings), the Gateway renews the
Source's own Provider without that recheck, so access continues until the binding is withdrawn.

For other supported delivery paths, the Worker detaches the Source from the version's Sandbox. The
Worker records `revoked` only after the selected delivery owner confirms revocation. While confirmation
is pending, a running process may still use material already installed in its Sandbox. A request
already sent upstream cannot be undone.

Read the state with
`GET /namespaces/:namespaceId/agents/:agentId/credential-sources/:credentialSourceId/withdrawal`,
which requires `agent:read`. It returns `requestedBy`, the principal whose
`agent:operate` the worker rechecks, `reason` with `lastAttemptAt` for the
worker's latest attempt, and `withdrawalInProgress`, which is `true` while an
attempt is queued or running. A `pending` withdrawal with reason
`CREDENTIAL_WITHDRAWAL_PENDING` is waiting for the gateway; a Sandbox without a
running process never confirms revocation. `AUTHORIZATION_DENIED` or
`ACTOR_REVOKED` means the requester lost `agent:operate`; another operator can
send the withdraw request again to retry it on their own authority.
`CREDENTIAL_WITHDRAWAL_MISCONFIGURED` or `CREDENTIAL_WITHDRAWAL_OWNERSHIP_CONFLICT`
means Compute cannot reach the version's Sandbox as configured, or found an
object it does not own; the attempt fails without retries, even with
maintenance. Correct the cause, then send the request again.
`CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT` means Compute cannot remove
the source from that version's running policy. It also fails without retries.
A Credential Proxy that reduces policy in place does so only for the selected
version, so another version's withdrawal, such as one for a later version that
failed or is still deploying, ends with this reason. The withdrawal stays
`pending`, and the read can report it with that version's `revisionId` and
`withdrawalInProgress: false`. The next
deployment that succeeds retires every earlier version, including that one, and
the read then stops reporting it. If that version's own deployment selects it
instead, the deployment queues one more attempt as it completes, so its policy
is reduced without a new request. If that deployment selects it but fails
before completing, send the request again.

The worker retries an unconfirmed withdrawal a few times with backoff
(`OCC_WORKER_MAX_ATTEMPTS`; by default about 12 seconds). If those attempts run
out because the gateway is unreachable or has not confirmed revocation (or the
last attempt outlived its worker's claim, after a worker restart or a hung
gateway call), and Compute has no maintenance (the Kubernetes Compute Driver
has none), the worker queues another series 30 seconds later, then after 1, 2
and 4 minutes, then every 5 minutes, 15 series in all (about an hour).
Meanwhile the read shows `pending`, the latest `reason`, and
`withdrawalInProgress: true`, and the source can still resolve in the Sandbox.
The Sandbox may stop resolving it a few seconds before the gateway confirms.
If a series ends in between, the read stays `pending` until the next series
runs, although the source is no longer usable. The first series the gateway confirms
records `revoked`, with no replay needed. A withdraw request sent while a
series waits queues nothing more; the series runs at once, on the caller's
authority.

When the last series fails, or every withdrawal left on the version is denied
to its requester, the withdrawal stays `pending` with
`withdrawalInProgress: false`. Nothing retries it on its own unless the
version has maintenance (see below). Send the withdraw request again to queue
another attempt, with its own series.

A withdrawn Source never reattaches to that Agent revision. For managed
TokenService delivery, complete [Stop](../agents/deployment.md#stop-and-resume)
and deploy a new revision to replace a lost Sandbox or restore a withdrawn
binding. The new revision can attach a Source that is still selected and
authorized. A running revision can receive a replacement for a binding that
remains authorized. [Update](../credential-sources.md#update-a-source) a static
Source or [request renewal](../credential-sources.md#request-renewal) for OAuth
and Git. [Retry delivery](../credential-sources.md#retry-credential-delivery)
to push the current credential again. Retry excludes withdrawn bindings.

Other delivery paths that can recreate a Sandbox for the same revision omit
withdrawn Sources. If an in-flight Sandbox create finishes after withdrawal,
the next eligible deployment or maintenance pass detaches the Source again.
A withdrawn model Source fails provisioning with `CREDENTIAL_WITHDRAWN`.
Maintenance stops preparing that revision and can still recover pending tool
withdrawals. While a withdrawal is pending, maintenance queues another
attempt if none is outstanding. Maintenance does not recheck grants on revoked
Sources.

Withdrawals of different sources on one version share one worker attempt, but
each is authorized by its own `requestedBy`. A requester who lost
`agent:operate` leaves only their withdrawal `pending` with
`AUTHORIZATION_DENIED`; the others are still revoked.

Withdrawal keeps the Source in custody. The selected revision or draft can
still hold a reference that blocks deletion. Remove those references before
requesting [Source deletion](../credential-sources.md#delete-a-source).

Stock OpenShell addresses detach by Sandbox name. A replacement with the same name can race that operation; see [current OpenShell limits](../credential-sources.md#implementation-status). Withdrawal also cannot interrupt a send that already passed its final authorization check.

## Remove Git write access from one Strands Box Agent

With a managed OpenAI Source, Stop and withdrawal preserve the saved Git
selection. Redeployment can restore writes. Pause automation and other edits
or deployments until you verify the replacement. Leave shared Sources in
place. Box enforces read access even with a write-capable token.

**Before Stop**, check your [permissions](../cheatsheets/permissions.md).
To resume without Git, you need `installation:administer` to remove a
Console-managed account. An Agent editor can set `repositories` to `[]`
and keep both account IDs, but Box rejects deployment of that draft. Leave
the Agent stopped until an administrator clears the account or an editor
selects at least one eligible repository for read access.

1. Run `occ --namespace NS agent get AGENT -o json`. Note the active revision,
   model Source and repository selection. Resolve any `configurationReadError`.
2. Run `occ --namespace NS agent stop AGENT --if-active-revision OLD_REV`.
   [Stop](../agents/deployment.md#stop-and-resume) interrupts chat. Wait for
   the revision to clear and the Worker to retire the Pod and credential copies.
3. Read the Agent again. Copy `configurationId` and the full `repositoryAccess`
   into `patch.json`. For a Console-managed account (`githubInstallationId`),
   copy `repositoryAssignmentVersion` to the top-level
   `expectedRepositoryAssignmentVersion`. Account removal requires this version.

   - **Keep read access.** Remove unwanted entries from `repositories`.
     Keep at least one eligible entry.
     Set each remaining `access` to `read`. Preserve other fields, including
     `githubAppClientId`, `githubInstallationId`, `repository` and `review`
     when present.
   - **Remove Git access.** Omit both account IDs. Use the current
     Configuration ID and assignment version below. For a configured
     registry, omit `expectedRepositoryAssignmentVersion`.
     Namespace grants remain. Shared tokens can stay valid.

     ```json
     {
       "configurationId": "<cfg_id>",
       "expectedRepositoryAssignmentVersion": "<saved_assignment_version>",
       "repositoryAccess": { "defaultProfile": "github-repository", "repositories": [] }
     }
     ```

4. Run `occ --namespace NS agent update AGENT --file patch.json`. On conflict,
   stay stopped. Review the assignment. In the
   [Console](../console/repository-access.md), reselect changed repositories
   you want to keep and save with read access. Before retrying the CLI, rebuild the
   patch from step 3 with the current selection and version, if present.
   After saving, read the Agent again. Deploy only if the account,
   repositories and model Source match your intent.
5. Check the [Harness destination](../../guides/topics/agent-revisions.md#choose-a-harness-destination).
   Run `occ --namespace NS agent deploy AGENT` to use the Installation defaults.
   To keep the previous overrides, add `--retain-harness-overrides OLD_REV`.
   Use the returned revision ID as `NEW_REV`.
6. Run `occ --namespace NS agent deployment-status AGENT NEW_REV -o json`.
   Wait for `status` to be `succeeded` and `currentAgent.activeRevisionId` to
   match `NEW_REV`. Verify that the Agent can chat.

Use an authorized test repository the Agent could write to before. If you
kept read access, choose a repository you downgraded and verify that the
replacement can fetch it. If you removed Git entirely, verify that fetch fails.

In that repository, choose a disposable branch where a successful push and
any automation it triggers are safe. Record the branch tip using an account
outside the Agent. From the replacement Agent, try to push a new commit
directly on top of that tip. Check the tip again with the outside account
and verify that it stayed unchanged.

With read access, GitHub can answer the initial push discovery request
before Box blocks the write. Without Git access, Box can prevent Git from
starting. Ask your installation administrator whether a Box policy decision
matches the attempt. If the push failed and the branch stayed unchanged,
but you cannot tell where the push stopped, record Box enforcement as
unverified.

## Chat after model Source withdrawal

The Agent can still show `active` and **Selected for service**. For Strands Box,
OCC returns `503 DEPENDENCY_UNAVAILABLE` for new `POST /agents/:agentId/chat`
requests while withdrawal of the running Agent revision's Harness model Source
is pending. For OpenShell, withdrawal does not by itself block HTTP chat
admission. OCC can still [forward the request](../agent-http-chat.md#availability-and-failures)
while withdrawal is pending or after revocation. The model call can then fail.

The Console's **Open chat** and **Open Agent UI** use a separate Gateway
connection. After native revocation, Codex can keep retrying the model
connection without naming the withdrawal.

A `503` can have other causes, and forwarding does not confirm model access.
Check the withdrawal before taking the Agent offline.

1. In the selected version's **Configuration snapshot**, find the Source ID
   under **Harness authentication**. This requires `agent_revision:read` on
   that version. If you cannot open it, ask someone with that access for the ID.
2. With `agent:read`, run
   `occ --namespace NAMESPACE_ID agent credential-withdrawal get AGENT_ID SOURCE_ID`.
   Check the returned revision ID and state.
3. If the selected version's withdrawal is `pending` or `revoked` and you need
   to restore chat, check the saved draft **before Stop**. Confirm it uses an
   authorized model Source and someone can [deploy it](../agents/deployment.md).
   Stop requires `agent:operate`. Deployment separately requires `agent:deploy`,
   read access to the Configuration and the applicable Source permissions.
4. Once the recovery plan is ready, complete
   [Stop](../agents/deployment.md#stop-and-resume) and select **Deploy new version**.

## Related

- [Credential sources](../credential-sources.md)
- [Agent identity and deployment](../agents/deployment.md)
- [Credential source lifecycle flow](../../flows/credential-source-lifecycle.md)
