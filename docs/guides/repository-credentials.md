# Give an Agent repository access

For Dedicated Codex with an OpenShell Sandbox, use [native GitHub App access](repository-credentials/openshell-git-push.md).
TokenService owns the Source. Sandbox installs each Agent's approved Repository
network rules, and Credential Proxy prepares the token Provider. Choose an
[access level](../reference/repository-credentials/access-levels.md) for the task.

The prepared repository sender is a separate no-Sandbox path outside Credential
Design 1.0. Its exact-ref and draft-PR features do not belong to Source-backed Git
and do not require the legacy egress proxy.

## Strands Box on EKS

Before [managed bootstrap](deploy/installation-profiles.md#choose-a-profile),
set `stockBox.github` to `"git"` for `github.com:443` or `"git-and-api"`
to include `api.github.com:443` for issues and pull requests.
Both enable [public Git reads](../reference/repository-credentials/public-git-reads.md)
by default. To restrict Git to selected repositories, set top-level
`sandboxNetworkPolicyDefaults: []` and review other rules. The API option still
permits public metadata reads for selected repositories. For private access, [register the App](#register-the-app),
[assign repositories](#assign-repositories) and [grant Agent access](../reference/drivers/strands-box.md#repository-access-and-direct-api-sources).

<a id="select-a-github-source-for-an-openshell-agent"></a>

## Set GitHub App access for an OpenShell Agent

New OpenShell Agent revisions can clone and fetch public GitHub repositories
over HTTPS by default. For example, run `git clone https://github.com/octocat/Hello-World.git`.
Public reads require no App. For managed access, register an App and grant
access below. The Kubernetes and EKS guides select the GitHub Backend.
Locally, use the [Kubernetes-only quickstart](deploy/local-setup.md).
The launcher enables this Backend only with an authenticated OpenShell Gateway.
The Compose profile supports public reads and leaves managed access unconfigured.
For other setups, follow the
[native Git walkthrough](repository-credentials/openshell-git-push.md).

**Before upgrading**, follow the [upgrade checklist](deploy/upgrade-checklist.md#classify-the-release).
To omit the public read rule, set `sandboxNetworkPolicyDefaults: []` at the
Installation root before deploying new revisions. Existing revisions keep
their saved rules. Explicit rules still apply. On older local installations,
remove the `source-control` passthrough to combine public and managed Git.

### Register the App

Install the App on the GitHub account that owns the repositories. Select only
the repositories you need. For Console-managed access with OCC TokenService,
use these [repository permissions](../reference/repository-credentials/access-levels.md#console-managed-access).

- To push, file issues and open pull requests, grant **Contents**, **Issues**
  and **Pull requests** read and write access. Keep **Metadata** read-only.
- For read-only access, grant **Contents** and **Metadata** read access. To
  read private issues and pull requests, also grant read access to both
  **Issues** and **Pull requests**.

An Installation administrator opens **Credentials → Credential clients → Register client**.
Select **GitHub App**. The available scopes depend on TokenService. OpenShell custody
requires a ready Namespace.

With OpenShell custody, [review operator access](../reference/credential-sources/openshell.md#github-app-custody)
before using Console discovery. Helm gives the API and Worker the same operator
certificate. Enabling Secret reveal lets operators read accessible secrets
across the Gateway. OCC reads the key into memory. Registration leaves this
setting unchanged. File-based Git works with reveal disabled.

1. Enter the numeric **GitHub App ID** and choose the private key file. Select **Verify App**.
   If the form shows a fixed App and token URL, this Installation uses configured
   Git. Follow the configured registration instructions in the native Git walkthrough.
2. Check the account names, permissions and exact token URLs. Select the installations
   to approve. You can cancel here without storing the key. The file selection expires
   after five minutes.
3. Select **Register client**. If the reply is lost, check **Credential clients** before
   retrying. A pending registration can still complete.

### Assign repositories

From the saved Client, select **Manage repositories**. Choose a GitHub account
if more than one is approved. To change approvals, select **All installations**
and then **Review installations**. For a new OpenShell token URL, register another
Client with the key file. **Rotate** replaces the key and keeps the approved URLs.

1. Open a repository, such as `acme/site`. A Namespace Client shows its own
   Namespace. For a shared Client, add each Namespace that needs access.
2. Choose **Read** or **Write** for each Namespace. **Write** adds push.
   Where permitted, Agents can file or edit issues and open, review, approve
   or merge pull requests. Check the
   [Write limits](../reference/repository-credentials/access-levels.md#writing-issues-and-pull-requests).
   [Installation limits](../reference/repository-credentials/access-levels.md#optional-installation-limit-across-clients)
   can restrict the available choices. Select **Save repository access**.
3. As an Installation administrator, open **Repositories** on a new or existing
   Agent draft. Choose the account and Client. To let an editor pick repositories
   later, check **Assign this account to the Agent** and save the draft. This
   assignment alone grants no access through that account.
4. Select repositories by name or ask the authorized editor to select them.
   Check each [selection](../reference/console/repository-access.md) before saving.
   New selections start at **Read/write Git** when available.
   Use the same account and access for all selections. For **Read/write Git**,
   the repositories must also have matching [pull request permissions](../reference/repository-credentials/access-levels.md#pull-request-creation).
5. Save the draft. If the Agent is running, select **Stop** and wait until it has
   no active revision. Select **Deploy new version**. If access changed, review
   the current choices. Remove obsolete selections and explicitly select any
   replacements. Verify Git access from the deployed Agent.

If saving repository access reports that the GitHub account assignment changed
(`409 RESOURCE_CONFLICT`), select **Reload draft**. Review the current assignment
and choose repositories again before saving. The refused save leaves the current
assignment and selection intact.

To remove a grant, choose **No grant** for the Namespace and save. If GitHub
is unavailable, open **Review saved access** first. Existing access can continue
until the Worker completes withdrawal. Revoke access at GitHub for urgent containment.

## Use the prepared repository sender

<a id="prepare-the-platform-installation"></a>

### Prepare the repository sender installation

For the prepared repository sender, select `repository.nativeSender` with
`repository.preparedGitHub`. Controller startup rejects the legacy Installation
`drivers.repo` selection. Drain accepted
work on its original owner before cutover; do not replay an unknown result. See
[prepared native setup](../reference/repository-credentials/prepared-native-git.md#install-and-check).

Keep the gateway private to approved clients, with enforced NetworkPolicies and
HTTPS on port 443. A `.svc` hostname or ClusterIP alone does not establish isolation;
check forwarding, Ingress, load balancers and effective policy enforcement.

Use Kubernetes Compute-owned **Dedicated Codex**, compatible Harness authentication
and no Sandbox Driver. Enable the optional credential sidecar
through the [repository installation procedure](repository-credentials/installation.md).
It requires one immutable registry ConfigMap shared by API, worker and service,
a separate public CA Secret, worker-only App-key and custody Secrets, and sender
configuration and TLS Secrets. The [registry reference](../reference/repository-credentials.md#canonical-platform-registry)
defines repository and Namespace policy. Set `sessionDurationSeconds: 86400` for
a 24-hour finite Git grant. Stay within the registry maximum.

The chart's `repositoryCredentials.enabled` defaults to `false`. Follow the
installation guide for Backend/Driver selection, images, registry, Secrets,
upstream ranges, certificates and tenant RBAC. Use one worker/service owner with
`Recreate`; replicas cannot share in-memory sessions. Routing does not establish
network isolation.

From the checkout root, [resolve the OpenClaw build arguments](../../deploy/runtime/README.md#resolve-openclaw-build-arguments)
and build the full Agent runtime in the same Bash shell. Select its immutable
image reference in Compute configuration:

```bash
docker build -f deploy/runtime/Dockerfile \
  "${openclaw_build_args[@]}" \
  -t openclaw-enterprise-runtime:repository-credentials .
```

Publish or import the image, select its digest and configure model authentication.
Use Git for repository access and `oce-github pr-create --draft` for a permitted
draft. The prepared broker does not authenticate stock `gh`.

<a id="keep-git-access-on-the-same-running-agent"></a>

### Manage a standing repository approval

The [example below](#create-and-deploy-an-agent) uses a finite grant.
An Agent administrator can instead approve one binding until removal.
Each Git session still expires. Approval leaves finite deadlines, token
lifetimes, repository permissions and model access unchanged.

A standing approval can cover the first session. Before opening another,
the worker must verify that the same execution is running and account for
the previous session and credential. The bundled Kubernetes Compute Driver
cannot provide that verification. Plan a new authorized deployment if the
Agent needs Git after the first session ends.

#### Grant approval

Have the Installation administrator upgrade the API, worker, receipt owner
and credential service together. Enable `allowStandingApprovals` in the
registry and `allowStandingApproval` for this repository in the Namespace.

Save one `git-write` binding with one exact writable ref on the Agent.
Reviewing and granting approval requires Agent `administer`. The
[Agent update](../reference/agents.md#editable-configuration) also requires
Agent `update`, Configuration `read` and the applicable model credential
permissions.

1. Read `GET …/agents/{agentId}/repository-approval-scopes`. Review the resolved
   repository, permissions and operations. Keep the `scopeFingerprint`.
2. Update the Agent with its current `configurationId`. In
   `repositoryStandingApproval`, set `repositoryRef`, a new `approvalId`,
   `approved: true`, `duration: "until-removed"` and the reviewed fingerprint
   as `expectedScopeFingerprint`. Review any scope change before approving it.
   Have an operator with [deployment permissions](deploy/production-agents.md#prepare-transport-credentials-and-deploy)
   deploy a new version to use the approval.

#### Withdraw a standing approval

Check which grant the running version uses before you remove an approval.
Plan for the worker to retire a version that depends on it. An earlier
finite grant stays in place.

1. With `administer` on the Agent, read `GET …/agents/{agentId}/repository-approvals`.
2. Pass the approval's `generation` as `expectedGeneration` to
   `POST …/agents/{agentId}/repository-approvals/{approvalId}/remove`.

Removal blocks new authorizations under that approval even during cleanup.
A request with an issued one-use permit can still start before its original
send deadline, even after removal is acknowledged. Do not replay a request
whose outcome is unknown. See [prepared Git authorization](../reference/repository-credentials/prepared-native-git.md#what-a-request-authorizes).

Check the Agent and cleanup separately. Remove the saved binding too if
future deployments must have no Git access. Follow the
[finite withdrawal procedure](../reference/repository-credentials/prepared-native-git.md#install-and-check)
for a running version with a finite grant.

For `409 RESOURCE_CONFLICT`, follow the reported step. Check both policy
switches, the binding and the current scope. Remove the approval before
changing the binding. Review the new scope and use a fresh `approvalId`
and fingerprint. Restoring the previous policy cannot reinstate a removed
approval or change the settings saved in a deployed version.

For a legacy `github-repository` binding, review its explicit permission map.
It can allow more writable refs even when GitHub permissions match.

The worker records known provider expiry as `expired` after the clock
allowance. Check revocation separately. Resolve uncertain issuance,
installation or retirement before continuing.

### Create and deploy an Agent

In **Agents** > **Create Agent**, add up to 16 repositories. They inherit
the Agent default; expand a selected repository’s card to customize its access.
Use **Dedicated** for Slack on the same Agent; follow the
[same-Agent Console sequence](../reference/console/repository-access.md#use-repositories-and-slack-on-the-same-agent)
for channels, credentials and deployment. Repository profiles and model
authentication are separate. If repository discovery fails, **Create Agent**
stays blocked until discovery succeeds. The exception is an Installation without
repository access or `503 REPOSITORY_OPTIONS_UNAVAILABLE`, with no repositories selected: you can save
an ordinary draft, but cannot start guided provisioning. Other errors still
block creation. Creation and deployment recheck Namespace repository policy: deploy refuses
saved selections it no longer approves with `409 RESOURCE_CONFLICT`. See [repository discovery](../reference/console/repository-access.md#discover-and-select-repositories).

This example gives the Harness a readable repository broker session token, so the
deployment needs [development mode](../reference/agents/deployment.md#development-mode).
Prepare the [Namespace](deploy/production-agents.md#prepare-each-namespace),
[Dedicated Codex Configuration and model Source](deploy/production-agents.md#configure-the-agent-runtime).
Keep the same environment, including `OCC_URL`, protected `OCC_SERVICE_KEY_FILE`,
`NAMESPACE_ID`, `CONFIGURATION_ID`, `MODEL_SOURCE_ID` and Kubernetes context.
Configure the gateway password for the TUI. Check that the Harness permits
the workspace edits and Git commands. Arrange any required approvals.
Return here before creating the Agent.

The [sample registry](../reference/repository-credentials.md#canonical-platform-registry)
names `example/project` as `application`. It selects `transport: git-only`
and permits pushes only to `refs/heads/review/example-123`. Substitute your
registry reference, approved repository and unused approved branch throughout.
Use the platform Namespace ID. Keep `git-write` in the Agent request.

Install the GitHub App on that repository with **Contents** read and write
and **Metadata** read. Reads cover the repository. Keep branch protections
in place. Only for an approved draft task, also grant **Pull requests** write
access, select `transport: git-and-draft-pr` and set `pullRequestBase` to the
approved target. Apply [registry changes](repository-credentials/installation.md)
before deployment.

Run each step only after the previous one succeeds. If you lose a create or
deploy reply, inspect `occ agent list` or `occ agent revisions "$AGENT_ID"`.
Do not repeat an uncertain write.

```bash
export OCC_NAMESPACE="$NAMESPACE_ID"
export CONFIGURATION_ID MODEL_SOURCE_ID NAMESPACE_ID
python3 - <<'PYTHON'
import json, os
body = {
    "name": "repository-agent",
    "configurationId": os.environ["CONFIGURATION_ID"],
    "executionMode": "dedicated",
    "harnessAuth": {"method": "credential_source", "sourceId": os.environ["MODEL_SOURCE_ID"]},
    "credentialSources": [{"sourceId": os.environ["MODEL_SOURCE_ID"]}],
    "repositoryAccess": {"defaultProfile": "git-write", "repositories": [{"repositoryRef": "application"}]},
}
with open("agent.json", "w") as output:
    json.dump(body, output)
PYTHON
```

```bash
unset AGENT_ID REVISION_ID
AGENT_RESPONSE="$(occ agent create --file agent.json --output json)" &&
AGENT_ID="$(printf '%s' "$AGENT_RESPONSE" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')" &&
export AGENT_ID
```

Repository access grants no model permissions. Check the
[model Source grant](deploy/production-agents.md#grant-the-agent-access-to-its-model-source)
and [transport credentials](deploy/production-agents.md#prepare-transport-credentials-and-deploy).
Return here before deploying.

```bash
REVISION_RESPONSE="$(occ agent deploy "$AGENT_ID" --development --output json)" &&
REVISION_ID="$(printf '%s' "$REVISION_RESPONSE" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')" &&
export REVISION_ID
```

You need `read` on this Agent revision to check its
[deployment status](../reference/agents.md#deployment-status).

```bash
occ agent deployment-status "$AGENT_ID" "$REVISION_ID" --output json
```

Read `status` even if the command succeeds.

- For `queued` or `running`, repeat only the status check. When available,
  `progress.lastAttempt` explains the last attempt and `progress.nextAttemptAt`
  gives the earliest next attempt. If you stop waiting, the outcome is still
  unknown.
- On `failed`, stop and follow `error.message`. This deployment is terminal
  even if the Agent is running. Check cleanup separately. Do not substitute
  a personal access token.
- On `succeeded`, review warnings and repository access. Confirm that
  `currentAgent.activeRevisionId` matches `REVISION_ID`. If the Agent details
  are missing, have someone with read access verify the active version.

Check the saved settings you can read with
`occ agent revision "$AGENT_ID" "$REVISION_ID" --output json`.

### Ask the Agent to work in the repository

Follow the [production TUI procedure](deploy/production-tui.md) until the
model returns the exact nonce. Press Ctrl+D to exit that client. In the same
operator shell, use the Ready `GATEWAY_POD` and `GATEWAY_NAMESPACE` for this
`REVISION_ID`. Substitute your approved names.

```bash
REPOSITORY_TASK_SESSION="repository-task-$(date +%Y%m%d%H%M%S)"
kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" \
  -n "$GATEWAY_NAMESPACE" exec -it "$GATEWAY_POD" -c gateway -- \
  env -u OPENAI_API_KEY OPENCLAW_STATE_DIR=/tmp/occ-tui-client \
  node /app/openclaw.mjs tui --session "$REPOSITORY_TASK_SESSION" --message \
  'Clone https://github.com/example/project.git into a fresh directory.
Create branch review/example-123. Set the repository-local Git author to
Repository Agent with email agent@example.invalid. Add a new
repository-access-check.md and commit it. Push once with
git push origin HEAD:refs/heads/review/example-123.
Report the commit ID and push result. Stop on error.
Do not repeat a write or open a pull request.'
```

Dedicated Codex uses the model credential. The TUI client runs without
`OPENAI_API_KEY`. Git uses `user.name` and `user.email` for attribution.
The GitHub App authorizes the push.

Git resolves normal remotes and push URLs. The scoped credential helper
selects an admitted binding from the effective HTTPS host and repository path.
The draft helper uses `OCE_REPOSITORY_REF` to select the registry binding.
That setting cannot change the Git remote. The broker enforces
the [approved push ref](../reference/repository-credentials/push-ref-guardrail.md)
even if the client hook never runs.
See
[native routing limits](../reference/repository-credentials.md#client-routing-and-limits)
for configuration overrides and credential retention.

Verify the commit ID on the remote branch independently. For Git-only, skip
the draft step. If the task and deployed grant both allow a draft, check the
[shared draft limit](../reference/repository-credentials/prepared-native-git.md#let-the-agent-open-a-draft-pull-request).
Ask the Agent to run the following command with the exact head and approved
base, shown here as `main`.

```sh
OCE_REPOSITORY_REF=application oce-github pr-create --draft \
  --head review/example-123 --base main \
  --title "Repository access check" --body "Verify the Agent repository workflow."
```

Verify the draft, head commit and base at GitHub. This profile excludes
general REST and GraphQL operations. If a push or draft result is uncertain,
inspect GitHub without repeating the write.

When finished, [end the TUI session](deploy/production-tui.md#finish-the-session).
Stop the Agent through its normal lifecycle. Inspect pending cleanup separately. A session can survive a worker restart.
If the service loses a session already delivered to the Agent, the worker
cannot reconstruct it. Check the revision for failure and runtime retirement.
Inspect outstanding cleanup before a new authorized deployment. A new deployment does not settle old cleanup or
replay Git operations. A finite grant keeps its original deadline. After
expiry, deploy a new authorized version to resume Git.

## Use the standalone service

<a id="build-and-validate"></a>
<a id="open-and-use-a-session"></a>
<a id="recover-an-admission"></a>
<a id="container-images"></a>
<a id="inspect-and-close"></a>

Use the [standalone service guide](repository-credentials/standalone-service.md)
to validate the prepared sender configuration or drain an existing signing
gateway. The sender needs the Worker to authorize requests with a GitHub App
installation token.
