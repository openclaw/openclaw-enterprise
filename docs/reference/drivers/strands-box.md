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

For a dedicated Codex Agent, add the supervisor route below to
`drivers.compute.configuration.network`. Without it, the worker refuses
to prepare the revision.

```yaml
providerHarness:
  mode: namespace
  port: 18790
```

Before deployment, check `/opt/oce/runtime/provenance.json` in the Gateway
image. Verify that `source` is `https://github.com/openclaw/openclaw` and
`commit` matches the controller checkout’s `deploy/runtime/openclaw-source.json`.
Check the image directly. Gateway readiness alone does not verify its provenance.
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

**With the default receiver and API-key authentication, Codex and its tools
can read the key.**
For an isolation test, use an invented key that your controlled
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

4. Store the invented key in a Secret. In the Agent's Harness authentication
   binding, set `method` to `api_key` and `source` to the Secret reference.
5. Deploy the Agent. Verify that the model answers and that you can read and
   write a workspace file.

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
(`SANDBOX_HARNESS_UNSUPPORTED`). In managed Source mode, `agentGrants` allows
**one Agent per installation**, even with a shared Source.

[Build and verify the companion](../../guides/integrations/build-strands-box-companion.md).
Run the Worker to create a managed tenant. Restrict access to operators, block
deployments and keep the RuntimeClass exemption off during setup.

[Install](../../guides/deploy/production-installation.md) with the stock settings
below. For `stockLauncher.namespace`, pick an unused name outside `oce-`
that differs from the control-plane namespace; never create or adopt it.
Start in dedicated-key mode (omit `agentGrants`, the GitHub Backend,
`repository` and its ceiling; allow only `api.openai.com:443`).
For managed Sources, select the `occ` TokenService now and follow the
[managed Source setup](#use-a-managed-openai-source).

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

Keep `agentGrants` omitted for a dedicated key; add the [saved pair](#use-a-managed-openai-source) for a managed Source.

[Apply changes](../../guides/deploy/production-installation-changes.md) with matching chart and images. On an immutable startup Secret, stage a successor Secret (`installation.secretName`, same Installation ID and key) and keep the original until rollout checks pass.

Keep workload identity disabled (`servicePrincipalCredentials: { mode: disabled }`; stock rejects projected tokens) and use the OpenAI defaults above rather than a receiver `baseUrl`.

Dedicated-key mode serves a dedicated Codex Agent with a static OpenAI API key on unmodified Box 0.3.3 (`EXPERIMENTAL_LINUX_SUPPORT=TRUE`). Verify release artifacts and requalify profiles per [stock launcher requirements](../../flows/strands-box-companion.md#stock-launcher). Box substitutes its placeholder only on `POST api.openai.com/v1/responses`; set OpenAI spending limits since every container process can call it. It uses `unprotected` admission (no Git, extra endpoints, standalone search or managed plugins). When migrating launchers, stop old revisions first with a fresh Agent/key while retaining the original Worker for cleanup. Stop halts execution; rotate or revoke static keys after retirement. Omit `stockLauncher` to keep the receiver.

### Use a managed OpenAI Source

Before changing controller versions, [retire managed stock Box revisions with the original API and Worker](../../guides/integrations/build-strands-box-companion.md#upgrade-or-roll-back-the-image-pair). For dedicated keys, follow the image-pair steps.

Select the [Strands Box Credential Proxy](selection.md#select-a-credential-proxy)
with the same ID as the Sandbox. Use an OCE-managed Namespace, `occ` TokenService,
migration 0103 (after approval), and the pinned companion image in both the
Installation and admission policy. [Register a static OpenAI Source](../credential-sources/managed-static.md#register-a-source), save a stopped dedicated Codex Agent with `harnessAuth: { method: "credential_source", sourceId }` and `credentialSources[0].sourceId`, grant deployer and Agent `credential_source:operate` on each attached Source, and configure `kubernetes.stockLauncher.agentGrants`:

```yaml
agentGrants:
  - agentId: <saved Agent ID>
    sourceId: <OpenAI Source ID>
    profile: openai-responses
    allowRepositoryAccess: true # optional: GitHub App repository access
    allowActionsDownloads: true # optional under egressMode: public-https-443; set false to opt out
```

Under `v8` `standalone` admission, this Source grant covers every process
in the named Agent. Leave `sandboxNetworkPolicyCeiling` empty. Managed plugins
remain unavailable. [Additional model routes and renewal](../../design/credential-proxy-architecture.md#which-limits-belong-to-the-runtime)
are proposed.

#### Repository access and direct API Sources

- **Git.** Set `allowRepositoryAccess: true`, add `github.com:443` to `policy.network.endpoints`, [configure the GitHub Backend](../backends.md#github-repository-credentials) and approve repositories, then configure the stopped Agent's `repositoryAccess` (never attach installation Sources directly). See [Remove Git write access](../credential-sources/withdrawal.md#remove-git-write-access-from-one-strands-box-agent).
- **GitHub API.** Omit `api.github.com:443` for Git alone. With it, Agents can read metadata without credentials (`GET /repos/{owner}/{repo}`) and open pull requests (`POST /repos/{owner}/{repo}/pulls`) when the Source and Namespace authorize `write`.
- **Read issues and pull requests.** With that endpoint and [both read permissions](../repository-credentials/access-levels.md#reading-private-issues-and-pull-requests), any process in the Agent revision can read by repository name or ID. Box rejects paths containing `%`, `;`, or `//`. After `/issues/` or `/pulls/`, it also rejects `..` or `.+` followed by another dot. These checks ignore the query string.
- **Issue creation.** With that endpoint, [Console-managed access](../repository-credentials/access-levels.md#console-managed-access) through OCC TokenService can also let any process in the Agent revision file issues (`POST /repos/{owner}/{repo}/issues`). The reviewed selection must permit issue creation. The App and Source must allow Issues write, and every repository on the token must have Write access.
- **No repository access.** Omit `allowRepositoryAccess` and leave `repositoryNetworkPolicyCeiling` empty.
- **Direct API Sources.** Attach `static` or configured `manual` OAuth Sources in `agent.credentialSources` with safe placeholder names, list each DNS host on port `443` in `policy.network.endpoints` (no IPv4 literals or wildcards), and make sure no path covers another binding's path or a public route on the same host, including `github.com`/`api.github.com` (prefer Repository Access for repository workflows); sibling paths such as `/v1/reports/**` and `/v1/reports-archive/**` do not overlap. Box admits `/usr/bin/curl` only with direct API or repository bindings and serves each over `credsd://api_<N>` (`secret-sources = true`), never the launcher environment. Static keys omit `expires_at` and `-refresh` (verified via `materialProof`); OAuth hot-reloads via `-refresh`. Adding endpoints stops refresh on running revisions until redeploy.
- **Node seccomp profile.** Regenerate [stock node profiles](../../../deploy/runtime/strands-box/profiles/README.md) with `seccomp.py`; stock requires the private PID namespace and `0x1026` remount for `git`, `gh` and `curl`.
- **Public HTTPS egress mode and Actions downloads:** `policy.network.egressMode`
  defaults to `pinned-endpoints`, which resolves each configured endpoint to
  `/32` or `/128` Kubernetes `NetworkPolicy` peers, forbids `excludedCidrs`, and
  omits [GitHub Actions download egress](../repository-credentials/access-levels.md#github-actions-download-egress).
  Set `policy.network.egressMode: public-https-443` (with all configured
  endpoints on port `443`) to replace DNS-to-IP pinning with Kubernetes
  `NetworkPolicy` TCP `443` egress to `0.0.0.0/0` and `::/0` excluding RFC1918,
  loopback, link-local, documentation, and reserved ranges plus a required
  non-empty `policy.network.excludedCidrs` list naming the cluster's Pod,
  Service, and Node CIDRs (for example, non-RFC1918 cluster ranges such as
  `11.64.0.0/16`). Omitted or empty `excludedCidrs` is rejected under
  `public-https-443`. Box Cedar policy remains the exact hostname and HTTP
  method allowlist. Under `public-https-443` with `allowRepositoryAccess: true`,
  eligible `actions: read` or `actions: write` Sources automatically admit the
  141-host Actions download bundle as one grouped Cedar `GET`-only rule with
  zero `[egress.*]` credential blocks; set `allowActionsDownloads: false` on
  the grant to opt out for new revisions (already-saved revisions retain their
  frozen download grants while their Source and Namespace `actions` permissions
  remain approved).
- **Node seccomp profile.** Follow the [stock node profile instructions](../../../deploy/runtime/strands-box/profiles/README.md)
  to regenerate the profile from the node's RuntimeDefault with `seccomp.py`.
  The stock launcher needs the private PID namespace as well as the `0x1026`
  remount for admitted tools such as `git`, `gh` and `curl`. The receiver's
  profile generator omits the PID namespace rule.

#### Rotation and retirement limits

- **Live rotation.** OCE saves the replacement GitHub App or OAuth token and updates the refresh Secret. Kubernetes projects it without restarting the Pod. Kubelet sync can add about a minute. OAuth renews ten minutes before expiry, or halfway through shorter lifetimes.
- **Which token a request uses.** For each rotating credential lookup, `credsd` rereads `tokens.json` and caps `expires_at` at the earlier of 30 seconds from now and token expiry. Git and GitHub API cache answers separately. Idle workloads and failed lookups delay pickup. One check polling every 10–15 seconds saw 35–87 seconds from renewal to acceptance. Timing varies. Revoking the old token before pickup can interrupt requests.
- **Refresh on Box 0.3.3.** Box schedules [refresh](https://github.com/strands-agents/box/blob/b4e3d3999d0df8d3b916dfc081868c451b7bbfe9/crates/credentials/src/vault.rs#L164-L172) for the last fifth of the remaining lifetime, capped at one minute before expiry. For a 30-second answer, refresh is due about 24 seconds after Box reads it. The first request at or after that point asks `credsd` again and picks up any projected replacement. If refresh fails, Box can reuse its cached token until the answer's `expires_at`. Later requests need a valid replacement.
- **Material limits.** Each JSON file (`material.json` / `tokens.json`) has a 64 KiB cap. Each secret must be 16–4096 printable ASCII bytes (`0x21`–`0x7E`) not starting with `strands_box_`. Static model/API Source updates return `409` while referenced by any active or retained revision (retire before rotating).
- **Withdrawal.** Model Source withdrawal blocks new OCC HTTP chats; withdrawing only a GitHub or direct Source keeps chat working. After any Source withdrawal, refresh checks reject all Sources on that revision offline too (also verifying running state, grants, repository access and `credential_source:operate`). Already-authorized writes or provider mints (returning `503`) cannot be undone.
- **Stop.** Running Pods keep static model/API keys and cached Git/OAuth tokens until expiry or provider revocation, but Stop blocks new OCC chats. Withdrawal completes as `revoked` only once the Pod and copies disappear. Retain the matching controller registration until cleanup completes; deployment, refresh and observation require an unchanged configuration while Stop and cleanup tolerate changes.

### Check a denied shell command

The stock launcher uses Node.js to start the Harness. Box checks separately
whether the shell may start each program. If `node --version` exits with code
126 and reports `[default-deny]` for `/usr/local/bin/node`, the shell lacks
permission to run Node.js. Run your Node.js tests in CI or on your development
machine.
