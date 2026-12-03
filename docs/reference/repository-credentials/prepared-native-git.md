# Native Git with a prepared GitHub App credential

Use this profile when a dedicated Codex Agent needs to clone a private repository
and push one review branch. It is an explicit Installation choice. Existing metadata grants do not authorize it. Qualify the exact deployment before using a
real provider credential.

The first supported topology is the dedicated Codex Harness owned by Kubernetes
Compute, with no Sandbox Driver selected. The Agent receives a short-lived OCE
repository session, not a GitHub credential. Native Git verifies HTTPS to the OCE
repository service. This topology does not provide OpenShell network isolation.
An Installation that requires OpenShell must not fall back to it automatically.
For the protected OpenShell qualification boundary, see [OpenShell Git](protected-openshell-git.md).

## What a request authorizes

1. Grant one repository and one exact writable ref, such as
   `refs/heads/review/skipper-123`, using the
   [Git-only registry policy](push-ref-guardrail.md#enforce-the-ref-policy-at-the-gateway-for-a-github-app).
2. An OCE worker prepares a repository-scoped installation token in the background.
   Only that worker needs the App signing key and custody key. A Git request can use
   eligible, committed material or fail; it cannot ask the worker to mint a token.
3. The broker authenticates the Agent's session and checks the actual repository,
   Git operation and proposed refs. It sends only after the worker authorizes that
   use of the prepared credential. An authorization record is not a delivery receipt.

If standing approval is withdrawn before the worker’s final authorization check, the
request is denied. After the worker issues a one-use permit, withdrawal denies fresh
requests but cannot invalidate that permit. The permitted send can start after withdrawal
is acknowledged, within its original send deadline and unless cancelled. A possible
dispatch must not be replayed.

Reads cover the repository, not just the review branch. GitHub's `contents: write`
permission is not branch-scoped: protect important refs at GitHub independently,
without an App bypass. The Git-only profile exposes fetch and push, not GitHub REST or GraphQL.

By default (`limits.exchangesPerSession: 4`), one repository session handles at most four
Git requests at the same time. A fifth concurrent request gets HTTP 503, and Git shows
`The requested URL returned error: 503`. The service-wide `limits.exchanges` bound (default 32)
also answers 503, so a session can get it with fewer requests. Run parallel clones and
fetches in groups no larger than the configured
[service limits](../repository-credentials.md#client-routing-and-limits).

A separately selected protected Credential Proxy can authorize a bounded
`metadata-read` operation. Its [response policy](../../../apps/controller/src/drivers/repo/github/access/metadata-response.ts)
requires HTTP 200 and the exact repository ID and full name. After stream end, the
[transport](../../../apps/controller/src/drivers/repo/access/transport/upstream.ts)
rejects actual trailers (a declaration alone is not one), enforces byte limits before and
after rewriting, then releases the configured `{ id, full_name }` as fixed JSON with
no-store headers. Streamed responses cannot make that guarantee.

## Let the Agent open a draft pull request

If the task includes handing work to a reviewer, explicitly select
`transport: git-and-draft-pr`, keep one exact writable review ref, and set
`pullRequestBase: main` in the registry policy. The worker then requests
`pull_requests: write` as well. GitHub does not limit that permission to drafts;
the broker limits it to creating one draft from the review branch to the selected
base. Later feedback and commits use ordinary Git on the same branch. The Agent may
also force-push or delete that branch, and deleting it closes the draft; protect the
branch on GitHub to stop either.

On this route, each grant allows one draft. The grant is the repository, review ref and
base, and every Agent and version that has it shares the allowance. Closing the draft or
deleting its branch does not give the allowance back. A later create gets
`operation_conflict`, and GitHub does not receive it. Changing the policy's review ref, base
or transport makes a new grant: after a new version deploys, it allows one more draft. The
`draftPullLimit: none` opt-out applies only to [OpenShell Git](protected-openshell-git.md#use-the-admitted-repository).

The Agent uses `oce-github pr-create --draft` with the head, base, title, optional
explicit `--body` text and a fresh operation ID. Compute does not load the
`github-repository-rest` skill for this Agent. The helper refuses `--body-file`;
the JSON request body must fit within 64 KiB. A broker refusal, such as a spent allowance or
another head or base (`unsupported-request`), prints `Draft not created:` with the reason and
states that GitHub did not receive the request. The helper prints `Draft not confirmed` only
when the create may have reached GitHub. If the reply is lost, look
for the draft at GitHub; do not submit another create. The receipt identifies the admitted Agent session,
not the person who assigned the task. Use a trusted team for the initial trial;
do not treat that receipt as per-person task authorization.

## Install and check

The removed `github-app` and `github-app-registry` startup modes and the legacy
Installation `drivers.repo` selection fail closed.
Stop admissions and drain accepted work on its original owner before switching.
Do not transfer an App key, broaden an approval or replay an uncertain operation.

Select `repositoryCredentials.authority: prepared-git` in the chart and
`repository.preparedGitHub` in the Installation. Select the policy ID and session duration
under `repository.id` and `repository.configuration.sessionDurationSeconds`. Select
`repository.nativeSender.controlSocket` and `repository.nativeSender.publicCaPath`
explicitly. Both paths must be absolute and canonical: remove dot segments,
repeated separators, trailing separators and ASCII control characters
(`U+0000`–`U+001F` and `U+007F`). The socket path
must fit in 103 UTF-8 bytes; non-ASCII characters can use more than one byte.
Native sender validation rejects invalid paths before reading the registry or
public CA, naming the field without printing its value. Correct that field in the
Installation; shorten the socket path if it exceeds the byte limit. If startup
reports only a generic failure, check that both path settings contain nonblank
strings: the initial Installation reader rejects blank values before native
sender validation.
Keep the Backend’s `drivers.repo` policy ID equal to `repository.id`.
Omit the Installation’s `drivers.repo`, Sandbox and Credential Proxy selections. Mount the signing and custody
keys in the worker; do not copy them to the Agent or broker. OCE must be able to
bind this repository session to the admitted revision and restrict broker ingress.
Every fresh native OPEN carries `preparedOnly: true`. The receiver requires a
prepared backend, and the durable attempt records protocol 3. Readiness alone
cannot authorize OPEN; an older receiver rejects the new request field. Existing
v1 records support original-ID lookup and close, never fresh creation or native
release. The independent direct development-token tool cannot answer this request.
If OCE cannot verify prepared authority, do not fall back to an ambient token or
grant broader broker access.
The broker Service must record the same hostname selected for the session and route
HTTPS on port 443 to the selected worker on port 8443. A missing or mismatched
Service binding prevents admission, including when the chart and controller versions differ.

Before team use, chat with the Agent, then use that same Agent to clone, fetch an
independently known commit, and push a new commit to the allowed review ref. Read
the exact commit back independently. In a disposable test repository, also show
that the broker refuses another writable ref, rather than relying on a client hook.

To withdraw access, remove the repository binding on the Agent. Finite removal
remains effective while Stop is pending; re-adding the binding cannot restore the
original revision’s grant, even if a later deployment supersedes Stop. A denied Stop
does not prevent Git detachment or authorize shutting down the Agent, including through a due maintenance pass. An earlier unacknowledged policy reduction is observed before Git detachment; it is never reapplied. For an Agent
that remains running, confirm a new authenticated fetch is denied and chat still works.

A chat reply does not tell you whether a replacement Harness Pod can start.
If the replacement receives the same repository session material after it
expires, `prepare-repository-material` fails before Codex starts. Check the
init container’s last exit in the version’s [Logs tab](../../guides/topics/agent-logs.md#open-the-logs-tab).
The error alone does not identify expiry.

To deploy without Git, confirm that the [saved Agent draft](../console/repository-access.md#discover-and-select-repositories)
has no repositories selected. When authorized to interrupt service,
[complete Stop](../agents/deployment.md#stop-and-resume), then open the draft
and select **Deploy new version**. Check that the [new version is active](../../guides/topics/agent-revisions.md#update-and-deploy).
Send a fresh chat message and confirm that a new fetch from the withdrawn
private repository still fails.

Withdrawal cannot erase
an existing clone or recall a push already sent. If the outcome of a push is
unknown, inspect the remote ref before deciding what to do; do not replay it.

The Worker records withdrawal once the broker confirms session disposal, the
original grant proves the native transport, and token custody and draft outcomes
are confirmed. It verifies readiness of the same Gateway and Harness, connectivity
of the bound workspace node, and current model authority for the active revision.
An unconfirmed runtime observation keeps withdrawal pending while the fence holds.
The committed removal blocks new Git requests while settlement is pending.
The Worker queues retirement for missing grant or draft settlement proof,
incompatible stored admission, or confirmed loss of model authority.

## Read broker refusals

Git shows only the HTTP status of a refusal, so read the reason in the log of the worker
Pod's `repository-credentials` container. Each refused request that carried a session
credential writes one `repository-credentials.denied` JSON line. `reasonCode` is the code
the Agent received, and `reason` says where the broker refused the request:

| `reason`              | Cause                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| `session_unavailable` | The session is closed, expired or unknown to this broker                                               |
| `capacity`            | The session has four requests in progress, or the broker is at its total limit (`exchange-capacity`)   |
| `request_refused`     | A wrong `Host` or bad framing, or the route does not admit it (a GitHub API request on Git-only)       |
| `input_refused`       | The request body was refused, for example a push to another ref or a draft with another head or base   |
| `not_dispatched`      | The worker did not authorize the send, for example after withdrawal, or the GitHub connection failed   |
| `operation_conflict`  | The grant's draft allowance was already used                                                           |
| `credential_refused`  | The route does not accept the credential, for example a request for a repository that no binding names |
| `service_error`       | An internal broker failure                                                                             |

The line also carries `status`, and `operation` (such as `git-push`) once the route is known.
A `not_dispatched` line carries `upstreamConnect` when the worker could not open the GitHub
connection: `host`, the `addresses` it resolved to when known (each one a dual-stack host
tried, or the one it reached before TLS failed), `port`, and the socket or TLS `error` code,
such as `ECONNREFUSED` or `connect-timeout`. The worker has unrestricted
control-plane egress. Check DNS, routing, the reported addresses, and TLS trust
when a connection fails.
A draft create that GitHub did not receive, for example because the connection failed, gets a
`409` receipt with `not-submitted` and logs `not_dispatched`. An uncertain push or draft
(`exchange-uncertain`, `outcome_unknown`) is not a refusal and is not logged.

The session ID, Namespace and `repositoryRef` appear only when the credential names an open
session. A `session_unavailable` line has none of them, because the broker no longer knows the
session, for example after a worker Pod
[restart](../../guides/repository-credentials/installation.md#install-and-verify). Match it by
time to that restart or to the session's end. A request refused while the broker reads its
head, for example for a wrong `Host`, is logged only when its credential names an open session.
A line never carries the session credential,
a token, a URL or a ref. Unauthenticated requests are part of Git's normal authentication and
are not logged.

## Deployment and the first token

The worker asks GitHub for a version's first token only after it publishes that
version as active. The deployment stays in progress at
`REPOSITORY_GIT_MATERIAL_PENDING` until the token is committed, usually a few
seconds later. If the request fails, the worker quarantines that version's
preparation and never prepares it again. The request fails when GitHub rejects
the App key or the registry names the wrong App or installation, and also when
GitHub is unreachable, does not answer within 25 seconds, or its answer is lost.
The deployment then fails at once with `REPOSITORY_GIT_TOKEN_QUARANTINED`, and
the worker log names the revision and `repositoryRef`
(`PREPARED_GITHUB_RECOVERY_REQUIRED`). What happens to the version then depends
on the Agent:

| Agent                                                       | Result                                                                                                                                                                                                             |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| New: no earlier version was activated by its own deployment | The controller retires the failed version and stops its runtime. The Agent has no running version until a deployment succeeds.                                                                                     |
| Existing: an earlier version was activated                  | The failed version keeps running without Git, so users can still chat with the Agent and it can report the problem. Its maintenance continues. The earlier version stopped serving when the new one was published. |

A version stopped or superseded before activation does not make the Agent
existing. A token can also stay pending until the deployment's convergence
deadline, for example when the worker cannot read the App key after a Secret
rotation, restarts during a request, or the issuer changes. A new Agent's
deployment then fails with `CONVERGENCE_DEADLINE_EXCEEDED` and its version is
retired. An existing Agent's deployment fails with
`REPOSITORY_GIT_TOKEN_PENDING` and the version keeps running as in the table.
If the token is committed later, that version gets Git. Ask an Installation
administrator to correct the key or registry, then deploy a new version; if both
are correct, deploy a new version. See [replace a rejected App key](../../guides/repository-credentials/team-runbook.md#replace-a-rejected-app-key).

This check runs only for a deployment. A running version whose token renewal
fails reports it only in the worker log.

## Change the issuer

Changing the worker's GitHub API origin or issuer CA (`issuerCaPath`), for example
from a test fixture to `github.com`, starts a new issuer. OCE never sends a token
to an issuer other than the one that prepared it. The active version gets no new
token until a new version deploys. When a version holding a token from the previous
issuer is replaced or withdrawn, the worker retires that token without revoking it
and logs `worker.error` with `PREPARED_GITHUB_RETIRED_UNREVOKED`
(`reason: issuer_authority_changed`, the Namespace, revision, `repositoryRef` and
`providerExpiresAt`), leaving revocation to the issuer that prepared it. If no
worker with the previous setting is still running, the token stays valid at
GitHub until that time, at most an hour.
