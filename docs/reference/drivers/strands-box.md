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

Under `drivers.compute.configuration.network`, set the supervisor route
and [cluster exclusions](kubernetes-compute/configuration.md#network).
Replace these Pod, Service and node ranges with your own.

```yaml
excludedCidrs: ["10.42.0.0/16", "10.43.0.0/16", "192.0.2.10/32"]
providerHarness:
  mode: namespace
  port: 18790
```

Before deployment, check `/opt/oce/runtime/provenance.json` in the Gateway
image. Verify that `source` is `https://github.com/openclaw/openclaw` and
`commit` matches the controller checkout’s `deploy/runtime/openclaw-source.json`.
Gateway readiness does not verify image provenance.
Pin the image by digest and use it as the base for the companion image.

Box starts after the first Gateway requests workspace setup and the file
node confirms success. The node reports failures over a private socket to
the supervisor's authenticated diagnostic Service.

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

## Network rules

Set [`policy.networkPolicies`](../sandbox-policies.md#network-rules) for all
processes. Omit `protocol`, `access` and `enforcement`. Ports 1–65535 allow
HTTP and HTTPS. Box terminates HTTPS and rejects `tls: skip`, arbitrary TCP
and legacy `policy.network`. Both launchers accept
[Agent additions](../../guides/topics/agent-sandbox-policy.md) within the
Installation ceiling. Redeploy to change defaults or additions.

Stock Box rejects defaults covering `api.openai.com:443` and, with dedicated
keys, Agent additions covering that endpoint. With [managed credentials](#use-a-managed-openai-source),
OCC [narrows exact additions](../sandbox-policies.md#managed-requests).
GitHub and direct API bindings require managed stock Box.

<a id="known-limitation-for-private-https-on-port-443"></a>

### Private addresses on shared ports

Stock Box can use a private `intranet.example.com` and public `api.openai.com`
on port 443. Kubernetes allows each private address and port for the entire Pod.
If another exact name approved for private access on that port resolves to the
address, it can use it immediately. Trust the DNS for each such name.

[Worker refresh](../../flows/strands-box-companion.md#resource-adoption-and-endpoint-refresh)
adds new pairs and removes those no exact name or literal needs. Wildcards and
wildcard-only delegations remain public-only. Hostname, TLS, credential and
protected-address checks still apply.

## Default container receiver

Omit `stockLauncher` to use the default receiver. It requires a matched Box
build with the container-agent feature.

Managed Codex plugins require a ChatGPT workspace credential. The contained
launcher can install a selected plugin at first boot. Model turns require
workspace permission for `external-sandbox`. The Gateway starts threads read-only
and [confirms external policy](sandbox.md#harness-transport) before input.
Box provides filesystem isolation. Codex adds none.
[Provider and managed plugin qualification](../../../specs/plans/0060-codex-external-sandbox.md#verification)
remains pending.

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
        networkPolicies:
          - name: test-model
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

Run these checks **inside the contained Codex workload**.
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
settings.

1. Find the exact Kubernetes namespace name:
   - OCE-managed Namespace: [look up the generated name](../../guides/deploy/production-agents.md#use-a-driver-managed-kubernetes-namespace) (`oce-<15-hex>`).
   - Existing Kubernetes namespace: [prepare it for Compute](kubernetes-compute/networking-and-isolation.md#namespaces-and-isolation) with the external ownership annotation, Restricted labels and tenant RoleBindings, then register via [`existingNamespace`](../namespaces.md#ownership-and-supported-operations).
     Never pass the OCE display name (for example, `team-test`) or `controlPlanePeer.namespace`.

2. Install the rendered [admission policy and deny binding](../../flows/strands-box-companion.md#self-managed-admission) before enabling the RuntimeClass exemption. Verify tenant RBAC and exclude alternate writers first.
3. Keep the Compute settings, supervisor route and cluster exclusions above.
   Supply matching `kubernetes.io/arch` (`arm64` or `amd64`), node seccomp
   profile and control-plane peer. Use your Kubernetes namespace in place
   of `oce-0123456789abcde`.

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
        networkPolicies: []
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
limits because every container process can call it. Dedicated keys exclude
managed Git, standalone search and managed plugins.

When changing launchers, stop old revisions with the original Worker, keep
it for cleanup, rotate or revoke retired keys, and use a fresh Agent and key.
Omit `stockLauncher` for the receiver (its processes can read the key);
enable development mode per deployment and redeploy for a replacement.

### Use a managed OpenAI Source

[Retire managed revisions with the original API and Worker](../../guides/integrations/build-strands-box-companion.md#upgrade-or-roll-back-the-image-pair)
before changing controller versions. Review the [Proxy limits](credential-proxy.md#limits).
Box can forward an opaque placeholder on an allowed request outside its
binding. It supplies no real key on that request.

The managed profile requires the `occ` TokenService and the
[Strands Box Credential Proxy](selection.md#select-a-credential-proxy) with
the Sandbox ID. Use an OCE-managed Namespace and pin the same companion
image in the Installation and admission policy. Managed requests need no
ordinary rule or network ceiling entry.

Managed delivery also supports a
[guarded EKS tenant](kubernetes-compute/configuration.md#guarded-stock-box-tenant)
through `stockTenantAdmission`, without a RuntimeClass exemption. Installed
qualification remains pending for inference, Git, direct APIs and renewal.

OCC rejects `stockLauncher.agentGrants` at startup. Review Agent and Source
permissions before removing the list. Every process in an Agent’s Box can use
the approved requests.

For each dedicated Codex Agent, [register a static OpenAI Source](../credential-sources/managed-static.md#register-a-source),
grant the deployer and Agent `credential_source:operate`, save it in
`harnessAuth` and `credentialSources`, and deploy without restarting OCC.

The managed launcher excludes Plugins.

#### Repository access and direct API Sources

- [Configure GitHub](../backends.md#github-repository-credentials), approve repositories
  and set `repositoryAccess`. Never attach Installation Sources directly.
  [Public Git](../repository-credentials/public-git-reads.md) and [metadata](../repository-credentials/access-levels.md#public-repository-metadata)
  have separate rules. Only selected `.git` paths receive Git credentials.
- [GitHub API rights](../repository-credentials/access-levels.md#console-managed-access)
  apply to every process. For issue and pull request reads and writes, Box
  rejects `%`, `;` and `//`. After `/issues/` or `/pulls/` it also rejects
  `..` and `.+` before another dot, ignoring query strings.
- To remove managed Git, [stop and save an empty list](../credential-sources/withdrawal.md#remove-git-write-access-from-one-strands-box-agent).
  Keep the Client, account and Installation. For installations without managed
  Git, omit the GitHub Backend, `repository` and `repositoryNetworkPolicyCeiling`.
  Direct API access and public Git remain independent.
- [Bind a static, manual OAuth or Google workload identity Source](../credential-sources.md#bind-a-source-to-an-agent)
  in `agent.credentialSources`. Keep paths disjoint across bindings and public
  routes. Call `/usr/bin/curl` by full path with the configured placeholder.
- Regenerate [stock node profiles](../../../deploy/runtime/strands-box/profiles/README.md)
  with `seccomp.py`. Stock requires the private PID namespace and `0x1026`
  remount for `git`, `gh` and `curl`.
- To disable new [Actions download grants](../repository-credentials/access-levels.md#github-actions-download-egress),
  set `policy.deploymentNetworkGrants: false`.

#### Rotation and retirement limits

- **Live rotation.** TokenService renews once. OCC updates each authorized Box independently and retries missed writes. Kubernetes can take a minute to project a change. OCC renews OAuth and Google access tokens ten minutes before expiry or halfway through shorter lifetimes.
- **Which token a request uses.** For each rotating credential lookup, `credsd` rereads `tokens.json` and caps `expires_at` at the earlier of 30 seconds from now and token expiry. Git and GitHub API cache answers separately. Idle workloads and failed lookups delay pickup. One check polling every 10–15 seconds saw 35–87 seconds from renewal to acceptance. Timing varies. Revoking the old token before pickup can interrupt requests.
- **Box cache.** [Box 0.3.3](https://github.com/strands-agents/box/blob/b4e3d3999d0df8d3b916dfc081868c451b7bbfe9/crates/credentials/src/vault.rs#L164-L172) checks on demand in the last fifth of the token lifetime, at most one minute before expiry. If refresh fails, Box can reuse the cached token until expiry.
- **Material limits.** Each JSON file (`material.json` / `tokens.json`) has a 64 KiB cap. Each secret must be 16–4096 printable ASCII bytes (`0x21`–`0x7E`) not starting with `strands_box_`. To replace a static model or API value, stop every dependent Agent and wait for removal of its copies. OCC returns `409` while a deployment can still use it.
- **Withdrawal.** Withdrawing the model blocks new OCC chats. Withdrawing Git or direct API access preserves chat. Either blocks renewal for that revision. A write or mint in progress can finish even if OCC returns `503`.
- **Stop.** Running Pods keep static model/API keys and cached access tokens until expiry or provider revocation, but Stop blocks new OCC chats. Withdrawal completes as `revoked` only once the Pod and copies disappear. Retain the matching controller registration until cleanup completes; deployment, refresh and observation require an unchanged configuration while Stop and cleanup tolerate changes.

### Check a denied shell command

The stock launcher uses Node.js to start the Harness. Box checks separately
whether the shell may start each program. If `node --version` exits with code
126 and reports `[default-deny]` for `/usr/local/bin/node`, the shell lacks
permission to run Node.js. Run your Node.js tests in CI or on your development
machine.
