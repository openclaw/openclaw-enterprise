# Set up and operate Credential Proxy

OCC admits each Credential Source binding. TokenService owns the credential,
Credential Proxy prepares and updates its delivery, and Sandbox enforces the
network policy when the Agent sends a request. See the
[credential Source reference](../reference/credential-sources.md) for the current
contract.

## Choose the path before changing an installation

Review the [Credential Proxy limits](../reference/drivers/credential-proxy.md#limits)
before granting access. OpenShell can inject a credential on a matching
plaintext request. Stock Box can forward an opaque placeholder without the
credential on a different allowed route.

- For [managed stock Box](../reference/drivers/strands-box.md#use-a-managed-openai-source),
  select OCC TokenService and the matching Box Sandbox and Credential Proxy.
- For staged OpenShell model delivery, select OCC or OpenShell TokenService, the
  OpenShell Sandbox, and its [Credential Proxy](../reference/drivers/selection.md#select-a-credential-proxy).
- For [OpenShell custody](../reference/credential-sources/openshell.md),
  give OCC exclusive control of each Workspace. Leave its member list empty and
  restrict Platform Admin and operator access separately.
- For native Git, follow [GitHub App setup](repository-credentials.md#set-github-app-access-for-an-openshell-agent).
  TokenService renews the GitHub installation token, and Credential Proxy
  injects it only on requests admitted for the Agent.
- For [public metadata](../reference/repository-credentials/access-levels.md#public-repository-metadata),
  select **Read** or **Read/write** on the repository. Every Sandbox process
  can send the metadata GET. Leave the network ceiling unchanged.
- For the separate Kubernetes prepared Git path without a Sandbox or
  Credential Proxy, use the [prepared native Git reference](../reference/repository-credentials/prepared-native-git.md).

<a id="register-authorize-and-deploy-a-static-source"></a>
<a id="register%2C-authorize%2C-and-deploy-a-static-source"></a>

## Register, authorize, and deploy an OpenAI static inference source

1. [Select a TokenService](../reference/drivers/selection.md#supported-selections)
   with the OpenShell Sandbox and its native Proxy.
2. [Register a static Source](../reference/credential-sources/managed-static.md#register-a-source)
   in the Agent's Namespace with the `openai` provider preset.
3. Select the Source in Harness authentication, grant the Agent permission to
   use it, and confirm that the preset or Connection Template approves the model request.
   [Agent deployment](../reference/credential-sources/managed-static.md#deploy-an-agent-with-the-source)

For a dedicated Codex example, see [first Agent setup](deploy/deploy-first-agent.md).

<a id="enroll-prepared-github-access"></a>

## Enroll GitHub App access

[Register a GitHub App Client and select repositories for the Agent](repository-credentials.md#set-github-app-access-for-an-openshell-agent).
Keep the model Source and Git Source permissions separate.

<a id="enable-google-workspace-requests-from-a-dedicated-worker"></a>

## Connect a Plugin account

Use the [Plugin setup guide](topics/openclaw-plugins.md) to connect an OAuth account or select a static MCP Source. For [Google Workspace](../testing/plugins.md#verify-google-workspace-delivery), use OCC TokenService to share a sign-in across MCP servers. [Slack OAuth checks](https://github.com/openclaw/openclaw-enterprise/pull/4673) cover search and denial of an unselected tool. Static Slack MCP remains unverified.

## Verify use, loss, and withdrawal

Wait for successful deployment and verify a fresh
[model response](operate/model-verification.md) through the running Agent. An
unauthenticated request checks the Agent's entry point. To check Proxy enforcement,
use an approved request and a request outside the saved policy. Verify the allowed
request at the upstream and confirm the denied request never reached it.

To verify public metadata, run this command in the Agent's Sandbox. Replace
`example/project` with an admitted public repository.

```sh
/usr/bin/curl -q --fail --silent --show-error https://api.github.com/repos/example/project
```

The command should return GitHub's repository response. Repeat it with a public
repository outside the Agent's grants to check that the derived rule denies the
request. Check the Sandbox policy logs to distinguish denial from a GitHub error.

For an active managed model Source, [request withdrawal](../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent)
and verify that the affected Agent can no longer use it. Wait for confirmed
detachment or retirement of the affected runtime. To restore model access,
grant and deploy a replacement Source. An upstream request already authorized
may finish.

### Withdraw repository access

For Source-backed Git on OpenShell, select **Open draft → Repositories**.
Remove the repositories the Agent no longer needs and save. Removing one of
the running version's repositories, reducing its write access to read or
switching its GitHub App Client can withdraw the entire Git binding. Access
can continue until the Worker removes it. For urgent containment, ask the
GitHub administrator to revoke access.

If the Worker retires the runtime, confirm shutdown. If the same version keeps
running, ask the OpenShell operator to [verify removal](../flows/openshell-sandbox-provisioning.md#6-withdraw-git-without-retiring-the-execution).
Check that the Sandbox loaded the policy without the binding's rules and
detached the Git Provider. If that Sandbox could read a private repository
through the binding, repeat the same HTTPS Git read. Verify that the
read fails without another credential. Check the Sandbox policy logs. A
public route can reach GitHub without the managed credential, so GitHub
may refuse the read.
[Public Git reads](../reference/repository-credentials/public-git-reads.md)
can still succeed. Verify a fresh model reply from the same version.

Restoring managed Git access, even for reads, requires a new version. The
old version cannot regain its withdrawn binding.

1. [Review the draft](../reference/console/repository-access.md#discover-and-select-repositories).
   Check the Client, repositories and approved access levels. Save any changes.
   An empty selection gives the new version no Source-backed Git access.
2. With a configured registry, clearing the last repository can hide the Client
   picker. If so, ask an authorized Installation administrator to run
   `occ --namespace NS agent update AGENT --file patch.json` with the Namespace
   and Agent IDs. In the JSON file, keep the current `configurationId`. In
   `repositoryAccess`, set `defaultProfile` to `github-repository`, supply
   `githubAppClientId` and list each approved `repositoryRef` and its `access`
   (`read` or `write`) in `repositories`.
3. Reopen the draft and verify the saved choices before interrupting service.
   If a version is still selected for service, use [**Stop Agent**](../reference/agents/deployment.md#stop-and-resume).
   Wait for shutdown to finish and confirm that no version remains selected.
4. Select **Deploy new version**. When deployment succeeds, verify the approved
   Git access from the new version.

Prepared Git uses a separate standing or finite session procedure.
[Prepared native Git access](../reference/repository-credentials/prepared-native-git.md#what-a-request-authorizes)

<a id="prepare-enforcement-trust-and-custody"></a>
<a id="configure-a-legacy-protected-sender"></a>

## Existing legacy protected exchanges

Startup rejects the retired protected sender configuration. For managed
OpenShell credentials, configure TokenService and select the bundled OpenShell
Credential Proxy and Sandbox.

Settle work accepted by an earlier release with the original owner. See the
[historical sender setup](https://github.com/openclaw/openclaw-enterprise/blob/105ffee9962176cf42fc7cfe013b8b94831435db/docs/guides/credential-proxy.md#prepare-enforcement-trust-and-custody)
and [release-specific prerequisites](../reference/drivers/selection.md#select-a-protected-sender).

## Diagnose before retrying

- For a failed Source, check its status and reason. If the new value was
  committed and delivery failed, [retry delivery](deploy/credential-lifecycle.md#replace-an-occ-tokenservice-managed-model-key).
- If the Proxy cannot reach OpenShell, check the management endpoint, TLS
  trust, Driver selections, and the affected Agent revision.
- For pending withdrawal, inspect the reported reason and
  [withdrawal recovery](../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent).
  Retain custody and operation evidence until the selected owner verifies the
  outcome.
