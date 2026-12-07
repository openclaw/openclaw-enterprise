# Read an Actions job log

For a Console-managed account on OpenShell with OCC TokenService, the App
needs Actions read or write. In Credentials, edit the repository and allow
reading Actions job logs for the Namespace. The API equivalent is
`apiLimits.actions: "read"` on that Namespace assignment. It defaults to off.

Use [Console-managed access](access-levels.md#console-managed-access).
Review and deploy an Agent with just that repository at Read or Write. Every
process in that revision can read available job logs in the repository.
Selecting several repositories omits the job route. Reducing the selection to
one can enable it on the next deployment. A renewal cannot add the route to a
running revision. Clearing the job permission withdraws repository access,
including Git, from revisions using it. Review the selection and deploy again
to restore the remaining access.

Give the Agent the numeric repository ID and a job link. The managed
`github-repository-rest` skill requests
`GET /repositories/{id}/actions/jobs/{job}/logs`, follows one approved HTTPS
redirect and reports bounded diagnostics. It cannot discover the run from a
PR, verify the commit or run attempt, or use `gh run view --log-failed` with
this grant. Keep signed links and raw logs private.

## Signed Actions downloads

When OCC admits a GitHub Actions job log request for a new OpenShell Agent
revision, it also permits GET on port 443 at 141 exact storage hosts.
These are `results-receiver.actions.githubusercontent.com` and
`productionresultssaN.blob.core.windows.net`, where N is 0–19, 30–49 or
100–199. Use HTTPS and verify the certificate on both requests.

Every process in that dedicated revision can reach any path on those hosts.
The proxy does not require a preceding redirect. It denies HEAD and adds no
GitHub credential to the storage request. Anyone with a valid signed URL may
be able to use it until it expires. Keep it out of messages and logs.

Stock OpenShell does not require TLS for all inspected routes
([upstream issue](https://github.com/NVIDIA/OpenShell/pull/6138)).
Removing repository access removes this storage rule. An older revision
without it needs a new deployment. This operation does not change Box egress.

See the [installed job test](../../testing/actions-job-logs.md)
for a controlled check on two disposable Agents.
