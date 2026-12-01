# Credential source withdrawal

Use this reference to revoke a [credential source](../credential-sources.md)
from an Agent's running version without a redeploy.

## Withdraw a source from an Agent

Withdrawal revokes a source from an Agent's selected version while the version
keeps running. Send
`POST /namespaces/:namespaceId/agents/:agentId/credential-sources/:credentialSourceId/withdraw`.
The caller needs `agent:operate`, and the selected version must have been
saved with that Source as Harness authentication, an explicit Source, a Gateway binding, or a selected Plugin credential. A Plugin selection requires no separate Agent attachment. A supported request returns `202` with the withdrawal in state `pending`. OCC records that denial before the Worker starts, so the Agent cannot use the Source for another admitted or routed operation.
A saved version with the source that is not yet selected gets its own
withdrawal, so it never attaches the Source. A withdrawn required model fails
that deployment with `CREDENTIAL_WITHDRAWN`. A pending optional Plugin withdrawal blocks activation; after confirmed revocation, retry or maintenance can configure the remaining bindings. The frozen Agent revision does not change. An earlier version
that still runs because the selected version's deployment has not finished
replacing it gets its own withdrawal too. A replay returns the
same withdrawal and makes the caller its `requestedBy`. It queues another
attempt only if none is queued or running; a queued attempt runs at once.

For a Source bound to Gateway startup, withdrawal blocks another managed start of that revision, but cannot erase the running Gateway's environment or confirm revocation while its staged Secret may remain. The status stays `pending` with `CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT`. Stop or retire the revision to remove its staged copy. If the Source is also used through Credential Proxy, the Worker withdraws that use separately and still waits for Gateway retirement before confirming the whole withdrawal. Once Stop clears the selected version, the status endpoint returns `404`; the revision's revocation record and audit event remain.

For a staged TokenService Source, the Worker rechecks the requester's exact `agent:operate`
authority. Compute asks the selected native Credential Proxy to remove the binding from the saved
Sandbox target. Sandbox removes the binding's injection rule and exclusive network access while preserving independent, non-overlapping credential-free grants. An overlapping retained grant prevents confirmed native reduction. Proxy detaches the Provider and checks its native receipt. The Worker
records `revoked` after that receipt reaches `REVOKED`, or after Proxy independently confirms that the Sandbox is absent. An unconfirmed policy, receipt, or absence leaves
the withdrawal `pending` with `DEPENDENCY_UNAVAILABLE` for retry. Proxy retains an OpenShell Provider
still attached to another Agent and retires its owned Provider and profile after the last binding is
removed. TokenService keeps the Source and its credential; other Agents using that Source retain their
access once detachment settles. While a withdrawn or narrowed Agent's Sandbox is still attached to a shared
exact-set GitHub App Source (for example after a repository access downgrade or GitHub App Client
change), renewal and manual rotation for that shared Source pause fail-closed—logging
`git-source.delivery-recipient-warning` with the blocked `agentId`, `revisionId`, and `reason`, and
idempotently queueing durable finite withdrawal if none was recorded yet—until the Worker finishes
detaching the withdrawn Sandbox. Authorized peers resume renewal automatically
once detachment completes; independent per-peer refresh while another peer's withdrawal is pending
is tracked as a follow-up. With OpenShell custody, the authoritative Provider and profile remain
until Source deletion. Direct template-associated `credential_source` bindings on OpenShell
also support live per-binding withdrawal (including alongside an active `repository` binding)
without stopping the Agent, and OAuth renewal rechecks each recipient Agent's live
`servicePrincipalId` `credential_source:operate` grant, consent state, and withdrawal state before
resolving the token and again just before updating the Provider. Withdrawal after that last check
can race with delivery.

For Strands Box, withdrawing a direct API Source records `pending` and blocks
new starts and fresh token delivery to the revision, even while the Worker is
offline. Other Sources on the same Pod can miss their next refresh. A non-model
withdrawal leaves the Agent eligible for chat. The Pod can keep using material
it already has. Stop the Agent and confirm retirement to finish withdrawal.
Updating a static Source returns `409` while an active or retained Box revision
references it.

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
`pending`, so that version cannot use the source, and the read can report it with
that version's `revisionId` and `withdrawalInProgress: false`. The next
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

## Chat after model Source withdrawal

The Agent can still show `active` and **Selected for service**. If HTTP chat
was available, OCC refuses new `POST /agents/:agentId/chat` requests with
`503 DEPENDENCY_UNAVAILABLE` as soon as it records that version's model Source
withdrawal.
The Console's **Open chat** and **Open Agent UI** use a separate Gateway
connection. After native revocation, Codex can keep retrying the model
connection without naming the withdrawal.

Other failures also return `503`. Check the withdrawal before taking the Agent offline.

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
