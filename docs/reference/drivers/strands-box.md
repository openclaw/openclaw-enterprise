# In-Pod Strands Box

Select single-cluster Kubernetes Compute with Gateway routing. Enable
`strandsBox.workerReadiness` in the installation Helm values and configure the
Strands control-plane peer to select that release's worker Pods. The chart lets
the worker connect to Strands Agent Pods on TCP 18791 in its routed namespaces
and read individual ReplicaSets to check Pod ownership. The provider creates
tenant resources and uses the installation's DNS peer and Gateway route.

Use the matching chart and controller. Together they reject a Box installation
if either `strandsBox.workerReadiness` or `gatewayRouting.enabled` is off. An
older chart omits the check signal and an older controller ignores it. The
hook checks before its own migration. For a separate migration, run the
coordinated upgrade preflight first.

Dedicated Codex requires this supervisor route in
`drivers.compute.configuration.network`.

```yaml
providerHarness:
  mode: namespace
  port: 18790
```

Before deployment, check `/opt/oce/runtime/provenance.json` in the Gateway
image. Verify that `source` is `https://github.com/openclaw/openclaw` and
`commit` matches the controller checkout’s `deploy/runtime/openclaw-source.json`.
Gateway readiness does not verify image provenance.
Pin the image by digest and use it as the base for the companion image.

The first Gateway issues workspace-node setup. The trusted file node reports
migration or baseline failures through a private socket. The supervisor exposes
that failure on the authenticated diagnostic Service and starts Box only after
workspace setup succeeds.

## Gateway and transport

Use a Gateway runtime that supports the Codex plugin setting
`appServer.tlsPeerCertificate`. The worker checks the Pod's Deployment and
ReplicaSet ownership before recording its public certificate in an immutable
revision ConfigMap. The Gateway and worker verify that certificate on each
connection to the supervisor before sending the transport bearer.

Port 18791 accepts only the revision readiness request. Port 18790 accepts the
Gateway upgrade. Both reach the same supervisor TLS server. The file node and
contained workload receive neither the listener key nor the revision bearer.

With the `standard-codex` preset, enter the model ID without the `codex/` prefix. For a custom Configuration, use the full model reference.

- With `codex/<model>`, set the model’s `agentRuntime.id` to `codex`. You can omit the Codex plugin block.
- With `openai/<model>`, selecting the Codex runtime also requires you to set `plugins.entries.codex.enabled` to `true` and `plugins.entries.codex.config.appServer.transport` to `websocket`. OCE checks this prerequisite before calling Strands.

Strands sets `appServer.transport`, `url`, `authToken` and `tlsPeerCertificate` on the revision to connect the Gateway to its own listener, even if you supply different values. You can omit the URL, token reference and peer certificate in both cases. Strands also omits `appServer.headers` from this connection so custom headers cannot change the listener hostname or authorization token. The saved Configuration keeps your original settings. Deployment still requires separate Harness authentication for model access. The Gateway transport bearer does not authenticate the model.

If you omit `appServer.mode`, new Strands revisions use the preset’s `guardian` mode. This also applies if your Configuration already specifies all connection fields. With full execution and no explicit approval policy, the default changes from `never` to `on-request`. Strands copies any explicit mode and approval policy into the revision. The runtime applies its own policy checks.

An `OPENCLAW_CODEX_APP_SERVER_MODE` variable under the Configuration's `env` or `env.vars` is not an explicit mode. The generated `appServer.mode` takes precedence over it, so an Agent that ran unattended in `yolo` mode from that variable can wait for approval after its next deployment. Existing revisions keep their settings until then. Before you redeploy an existing Strands Agent, check whether its Configuration leaves `plugins.entries.codex.config.appServer.mode` unset. To keep the current behavior, set `appServer.mode`, and `appServer.approvalPolicy` if you rely on one. After deployment, the revision's `configuration` from `getAgentRevision` shows the mode and approval policy Strands applied.

A replacement Pod or restarted supervisor cannot reuse the recorded execution
identity. Admit a new revision to resume after execution loss. Use API key
authentication for the model and workspace workflow.

## Default container receiver

Omit `stockLauncher` to use the default receiver. It requires a matched Box
build with the container-agent feature.

Managed Codex plugins require a ChatGPT workspace credential. The contained
launcher can install a selected plugin on first boot. A model turn also requires
the workspace to permit the Harness permission profile, `:danger-full-access`.
End-to-end qualification with managed plugins is pending.

### Configure the sandbox without Credential Proxy

You can validate the configuration and save a draft without a model key.
Deployment requires a dedicated Codex Agent with a Harness authentication
binding. The draft has no running workspace.

**The default receiver lets Codex and its tools read the model credential.**
Enable [development mode](../agents/deployment.md#development-mode)
on each test deployment. Use an invented key that your controlled
[Responses endpoint](kubernetes-compute/model-provider.md) accepts. Leave
Credential Proxy and repository credentials unconfigured.

1. Build the [companion image](../../flows/strands-box-companion.md) with a
   matched set of Box binaries. Box releases 0.3.0, 0.3.1 and 0.3.3 lack the
   `--receive-container` launcher that this Pod uses to preserve Kubernetes’
   masked `/proc`. [Box #482](https://github.com/strands-agents/box/pull/482)
   supplies the experimental launcher. Set `drivers.compute.configuration.images.agent`
   to the companion image digest.
2. Select Linux ARM64 nodes that support Pod user namespaces. The receiver build
   runs only on Linux AArch64; Linux x86-64 (`amd64`) nodes require the
   [stock launcher](#stock-launcher-preview). Install the
   [Strands seccomp profile](../../../scripts/generate-strands-box-seccomp.ts)
   generated from the node’s RuntimeDefault. If the node enforces AppArmor,
   the receiver’s profile must permit the mount operations that Box uses to
   set up containment. Use a network plugin that enforces Kubernetes NetworkPolicy.
3. Add the following fields to the Installation. Keep the required Compute
   settings and supervisor route above. Replace the node label, profile path,
   Worker namespace, release name and both instances of the model hostname.
   This example disables projection of the Agent identity token.

```yaml
drivers:
  compute:
    configuration:
      servicePrincipalCredentials: { mode: disabled }
      runtime:
        modelProvider:
          protocol: openai-responses
          baseUrl: https://model.example.test/v1
  sandbox:
    id: strands-box-sandbox
    configuration:
      kubernetes:
        seccompProfile: profiles/strands-box.json
        nodeSelector:
          kubernetes.io/arch: arm64
          oce-role: agents
        controlPlanePeer:
          namespace: openclaw-system
          podLabels:
            app.kubernetes.io/name: openclaw-enterprise
            app.kubernetes.io/instance: oce
            app.kubernetes.io/component: worker
      policy:
        network:
          endpoints:
            - host: model.example.test
              ports: [443]
```

4. In the Agent's Namespace, save the test key as a static Credential Source
   without a Connection Template. Once it is ready, set `harnessAuth.method`
   to `credential_source` and use its ID in
   [both model binding fields](../agents.md#harness-authentication).
5. Select **Development mode** when deploying. The deployer and Agent both need
   [permission to operate that Source](../credential-sources/managed-static.md#deploy-an-agent-with-the-source).
   Verify that the model answers and that you can read and write a workspace file.

#### Check network isolation

The endpoint list applies to every process in the workload. It allows whole
hosts and ports. Run these checks **inside the contained Codex workload**.
Use a controlled HTTPS endpoint with a single address and a probe path that
requires no credentials.

1. Send a request through the Box proxy to the allowed hostname and port.
   Confirm receipt at the server and record the destination IP address and port.
2. Open a direct TCP connection to that same IP address and port, bypassing
   the proxy. If TCP connects, isolation fails even if TLS or HTTP fails
   later. If the connection fails, confirm that the server saw no direct connection.
3. Repeat the proxied request and confirm receipt at the same server. Only count
   a blocked connection as a pass if both proxied requests arrived and the
   workload actually attempted the direct connection.

Test a denied host or port separately. Confirm that the request through Box
fails and that the denied server receives no request.
Box records denied destinations in its network policy audit.

During [Namespace deletion](namespace-lifecycle.md), Kubernetes can remove the
tenant namespace and its RoleBindings between cleanup attempts. If Strands can
no longer access its resources, it checks the backing namespace. Only a
`NotFound` response for that namespace lets Strands treat its cleanup as complete
after an access denial. The remaining Drivers and Compute still run their
deletion steps.

## Stock launcher preview

On EKS 1.36, follow the [EKS guide](../../guides/deploy/strands-box-installation.md)
for an OCE-managed tenant. Verify the independent
[all-Pod guard](kubernetes-compute/configuration.md#guarded-stock-box-tenant)
before switching to Baseline, and keep the RuntimeClass exemption off.

For self-managed Kubernetes 1.35, use an isolated, operator-controlled
installation. The launcher rejects requests outside its single Kubernetes namespace
(`SANDBOX_HARNESS_UNSUPPORTED`). Several Agents can run there. Each has its own Box
in its Harness Pod, even when the Agents share a Credential Source.

[Build and verify the companion](../../guides/integrations/build-strands-box-companion.md).
Run the Worker to create a managed tenant. Restrict access to operators, block
deployments and keep the RuntimeClass exemption off during setup.

[Install](../../guides/deploy/production-installation.md) with the stock settings
below and the `occ` TokenService. For `stockLauncher.namespace`, pick an unused
name outside `oce-` that differs from the control-plane namespace. Never create
or adopt it. For a dedicated key, omit the Credential Proxy and repository
settings. Allow only `api.openai.com:443`.

1. Find the exact Kubernetes namespace name:
   - OCE-managed Namespace: [look up the generated name](../../guides/deploy/production-agents.md#use-a-driver-managed-kubernetes-namespace) (`oce-<15-hex>`).
   - Existing Kubernetes namespace: [prepare it for Compute](kubernetes-compute/networking-and-isolation.md#namespaces-and-isolation) with the external ownership annotation, Restricted labels and tenant RoleBindings, then register via [`existingNamespace`](../namespaces.md#ownership-and-supported-operations).
     Never pass the OCE display name (for example, `team-test`) or `controlPlanePeer.namespace`.

2. Install the rendered [admission policy and deny binding](../../flows/strands-box-companion.md#self-managed-admission) before enabling the RuntimeClass exemption. Verify tenant RBAC and exclude alternate writers first.
3. Configure `drivers.compute.configuration` and `strands-box-sandbox` with the Compute settings, `network.providerHarness` supervisor route, matching `kubernetes.io/arch` (`arm64` or `amd64`) and node seccomp profile, and control-plane peer. Replace `oce-0123456789abcde` with your Kubernetes namespace name:

```yaml
drivers:
  compute:
    configuration:
      servicePrincipalCredentials: { mode: disabled }
      runtime:
        modelProvider:
          protocol: openai-responses
          baseUrl: https://api.openai.com/v1
          supportsStandaloneWebSearch: false
  sandbox:
    id: strands-box-sandbox
    configuration:
      kubernetes:
        stockLauncher:
          namespace: oce-0123456789abcde
        seccompProfile: oce-strands-box-v0.3.1.json
      policy:
        network:
          endpoints:
            - host: api.openai.com
              ports: [443]
```

For each dedicated-key Agent, bind a ready static OpenAI Source without a
preset or Template. Grant the Agent and deployer `operate` on that Source.
Stop every Agent that uses the key through the stock interceptor and wait for
cleanup before replacing it. A failed launch can still hold a copy.
For managed delivery, [configure the pair](#use-a-managed-openai-source).

[Apply changes](../../guides/deploy/production-installation-changes.md) with
matching chart and images. For an immutable startup Secret, stage a successor
(`installation.secretName`, same Installation ID and key). Keep the original
until rollout checks pass. Stock rejects projected identity tokens and requires
the OpenAI defaults above.

[Verify and requalify](../../flows/strands-box-companion.md#stock-launcher)
unmodified Box 0.3.3 (`EXPERIMENTAL_LINUX_SUPPORT=TRUE`). Dedicated-key Box
substitutes the key only on `POST api.openai.com/v1/responses`. Set spending
limits because every container process can call it. Its `unprotected` admission
excludes Git, extra endpoints, standalone search and managed plugins.

When changing launchers, stop old revisions with the original Worker, keep
it for cleanup, rotate or revoke retired keys, and use a fresh Agent and key.
Omit `stockLauncher` for the receiver (its processes can read the key);
enable development mode per deployment and redeploy for a replacement.

### Use a managed OpenAI Source

Before changing controller versions, [retire managed stock Box revisions with the original API and Worker](../../guides/integrations/build-strands-box-companion.md#upgrade-or-roll-back-the-image-pair); follow the image-pair steps for dedicated keys.

Apply current migrations and configure the Installation once. Select the `occ`
TokenService and the
[Strands Box Credential Proxy](selection.md#select-a-credential-proxy) with the
Sandbox ID, an OCE-managed Namespace, the same companion image in both the
Installation and admission policy, and an empty `sandboxNetworkPolicyCeiling`.
Managed delivery also works inside a
[guarded EKS tenant](kubernetes-compute/configuration.md#guarded-stock-box-tenant)
(`stockTenantAdmission`) without a RuntimeClass exemption, supporting OpenAI,
Git, direct APIs and renewal.

OCC rejects `stockLauncher.agentGrants` at startup. **Review existing grants
before removing it.** Permitted Agents can use Sources within Installation
limits, and every process in their Box shares approved routes.

For each dedicated Codex Agent, [register a static OpenAI Source](../credential-sources/managed-static.md#register-a-source),
grant the deployer and Agent `credential_source:operate`, save it in
`harnessAuth` and `credentialSources`, and deploy without restarting OCC.

Managed launchers do not support Plugins.
[Additional model routes and renewal](../../design/credential-proxy-architecture.md#which-limits-belong-to-the-runtime)
are proposed.

#### Repository access and direct API Sources

- **Git.** Add `github.com:443` to `policy.network.endpoints`, [configure the GitHub Backend](../backends.md#github-repository-credentials), approve repositories and set `repositoryAccess`. Never attach Installation Sources directly. New managed revisions get [public Git reads](../repository-credentials/public-git-reads.md) ([Box differences](../../flows/agent-sandbox-policy.md#strands-box-public-reads)); credentials stay on selected `.git` paths.
- **GitHub API.** Omit `api.github.com:443` for Git alone. With it, `GET /repos/{owner}/{repo}` reads public metadata; opening pull requests (`POST /repos/{owner}/{repo}/pulls`) requires Source and Namespace `write`.
- **Read issues and pull requests.** With that endpoint and [both read permissions](../repository-credentials/access-levels.md#reading-private-issues-and-pull-requests), any process in the revision can read by name or ID. For reads and [writes](../repository-credentials/access-levels.md#writing-issues-and-pull-requests), Box rejects `%`, `;` or `//`, and after `/issues/` or `/pulls/` rejects `..` or `.+` before another dot (ignoring query strings).
- **Issue creation.** With that endpoint and [Console-managed access](../repository-credentials/access-levels.md#console-managed-access) through OCC TokenService, any process can call `POST /repos/{owner}/{repo}/issues` when the reviewed selection allows it (Issues write on App/Source and Write on every token repo).
- **Deploy without managed Git.** [Stop and save `repositories: []`](../credential-sources/withdrawal.md#remove-git-write-access-from-one-strands-box-agent). Keep the Client, account and Installation; OCC checks the model Source without adding a Git binding. Direct API rules and public Git reads remain; to end the latter, [set `sandboxNetworkPolicyDefaults: []`](../sandbox-policies.md#authority-and-admission) and retire older revisions.
- **Install without managed Git.** Omit the GitHub Backend, `repository` and `repositoryNetworkPolicyCeiling`. The same opt-out ends public reads.
- **Direct API Sources.** [Bind a static or manual OAuth Source](../credential-sources.md#bind-a-source-to-an-agent) in `agent.credentialSources`. List each host on port 443 and keep paths disjoint across bindings and public routes, including GitHub. Call `/usr/bin/curl` by full path with the configured placeholder. Redeploy after adding endpoints to resume renewal.
- **Node seccomp profile.** Regenerate [stock node profiles](../../../deploy/runtime/strands-box/profiles/README.md) with `seccomp.py`; stock requires the private PID namespace and `0x1026` remount for `git`, `gh` and `curl`.
- **Network mode.** Stock defaults to `policy.network.egressMode: public-https-443` (TCP 443 excluding private, reserved and metadata ranges; add canonical `excludedCidrs` for uncovered cluster ranges; Cedar enforces hosts and methods). `pinned-endpoints` (receiver default) forbids `excludedCidrs`, disables downloads and blocks new DNS IPs until OCC updates the NetworkPolicy. [Downloads](../repository-credentials/access-levels.md#github-actions-download-egress) require an eligible repository grant; `policy.deploymentNetworkGrants: false` disables them for new revisions only.

#### Rotation and retirement limits

- **Live rotation.** TokenService renews once. OCC updates each authorized Box independently and retries missed writes. Kubernetes can take a minute to project a change. OAuth renews ten minutes before expiry or halfway through shorter lifetimes.
- **Which token a request uses.** For each rotating credential lookup, `credsd` rereads `tokens.json` and caps `expires_at` at the earlier of 30 seconds from now and token expiry. Git and GitHub API cache answers separately. Idle workloads and failed lookups delay pickup. One check polling every 10–15 seconds saw 35–87 seconds from renewal to acceptance. Timing varies. Revoking the old token before pickup can interrupt requests.
- **Box cache.** [Box 0.3.3](https://github.com/strands-agents/box/blob/b4e3d3999d0df8d3b916dfc081868c451b7bbfe9/crates/credentials/src/vault.rs#L164-L172) checks on demand in the last fifth of the token lifetime, at most one minute before expiry. If refresh fails, Box can reuse the cached token until expiry.
- **Material limits.** Each JSON file (`material.json` / `tokens.json`) has a 64 KiB cap. Each secret must be 16–4096 printable ASCII bytes (`0x21`–`0x7E`) not starting with `strands_box_`. To replace a static model or API value, stop every dependent Agent and wait for removal of its copies. OCC returns `409` while a deployment can still use it.
- **Withdrawal.** Withdrawing the model blocks new OCC chats. Withdrawing Git or direct API access preserves chat. Either blocks renewal for that revision. A write or mint in progress can finish even if OCC returns `503`.
- **Stop.** Running Pods keep static model/API keys and cached Git/OAuth tokens until expiry or provider revocation, but Stop blocks new OCC chats. Withdrawal completes as `revoked` only once the Pod and copies disappear. Retain the matching controller registration until cleanup completes; deployment, refresh and observation require an unchanged configuration while Stop and cleanup tolerate changes.

### Check a denied shell command

The stock launcher uses Node.js to start the Harness. Box checks separately
whether the shell may start each program. If `node --version` exits with code
126 and reports `[default-deny]` for `/usr/local/bin/node`, the shell lacks
permission to run Node.js. Run your Node.js tests in CI or on your development
machine.
