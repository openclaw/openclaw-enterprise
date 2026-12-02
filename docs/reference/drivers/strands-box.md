# In-Pod Strands Box

Select single-cluster Kubernetes Compute with Gateway routing. Enable
`strandsBox.workerReadiness` in the installation Helm values and configure the
Strands control-plane peer to select that release's worker Pods. The chart lets
the worker connect to Strands Agent Pods on TCP 18791 in its routed namespaces
and read individual ReplicaSets to check Pod ownership. The provider creates
tenant resources and uses the installation's DNS peer and Gateway route.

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

Use a separate, operator-controlled installation for this preview. The stock
launcher binds one Kubernetes namespace and refuses revisions in any other
namespace (`SANDBOX_HARNESS_UNSUPPORTED`).

1. Establish the exact Kubernetes namespace name before configuring the stock
   launcher:
   - For an OCE-managed Namespace, [look up the generated Kubernetes namespace
     name](../../guides/deploy/production-agents.md#use-a-driver-managed-kubernetes-namespace)
     (`oce-<15-hex>`).
   - To use an existing Kubernetes namespace, [prepare it for Kubernetes
     Compute](kubernetes-compute/networking-and-isolation.md#namespaces-and-isolation)
     with the external ownership annotation, all three Restricted labels, and
     the tenant RoleBindings. Then register it with
     [`existingNamespace`](../namespaces.md#ownership-and-supported-operations).

   Do not enter the OCE Namespace display name (for example, `team-test`) or
   `controlPlanePeer.namespace`.

2. Render and install the
   [admission policy and deny binding](../../flows/strands-box-companion.md#stock-launcher)
   for that exact Kubernetes namespace name before adding the RuntimeClass
   exemption.
3. Configure `drivers.compute.configuration` and the `strands-box-sandbox`
   Driver in the Installation. Keep the required Compute settings, the
   `network.providerHarness` supervisor route above, the node selector
   (`kubernetes.io/arch` set to `arm64` or `amd64` matching the companion image
   and node-qualified seccomp profile), and the control-plane peer. Replace
   `oce-0123456789abcde` with your exact Kubernetes namespace name:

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

Disable workload identity projection as shown above. The stock launcher refuses
a projected service account token. Omit `runtime.modelProvider` to use the
OpenAI defaults, or use the values shown above. The custom `baseUrl` in the
default receiver example is incompatible with the stock launcher.

Select a dedicated Codex Agent with a static, dedicated OpenAI API key and the
Responses endpoint. The preview targets unmodified Box 0.3.3 on Linux ARM64 or
Linux x86-64; OCE's launchers set `EXPERIMENTAL_LINUX_SUPPORT=TRUE` for Box
0.3.3 Linux support. Before enabling it, verify the release distribution and
requalify the profiles in the
[deployment and isolation requirements](../../flows/strands-box-companion.md#stock-launcher).

The trusted launcher reads the key from the revision Secret and passes it to
Box. The Agent and its children share a container with those two trusted
processes. They must be unable to read the key from either process. Box gives
the Agent a placeholder and substitutes the key only for HTTPS
`POST api.openai.com/v1/responses` with that placeholder. Every process in the
Agent can use this route. The caller chooses the model, body and hosted tools.
Set spending limits on the dedicated provider project.

The dedicated-key revision uses a distinct Sandbox identity and ordinary
`unprotected` admission. In dedicated-key mode, Git, GitHub App issuance,
additional endpoints, standalone search and managed plugins remain unavailable.
Before switching launchers, stop the old Agent and confirm retirement with the
original Worker. Keep that Worker available for cleanup, which can revisit
earlier revisions, including previews that used the ordinary Driver ID. Use a
fresh Agent and key for the stock preview. Revoke any previously exposed key.

Stop ends that Agent’s execution. Prevent redeployment with the same key if
you intend to end its access. To rotate the key, replace it after retirement
and deploy a new revision. For immediate cutoff, revoke the key at OpenAI.
Revocation affects everyone who uses that key. Omit `stockLauncher` to keep the receiver.

### Use a managed OpenAI Source

If you already use a managed Source, keep the original API, Worker, grant and
companion in place. Stop the Agent and verify that its Pod and credential copies
are gone before upgrading. The new launcher requires a proof key in the
material Secret, and the new Worker requires a proof from the launcher.

For a new installation or after retirement, use an OCE-managed Namespace
and the `occ` TokenService. Apply migration 0103 after approval if needed.
Upgrade all API and Worker instances together. Rebuild the matching companion
and pin its image digest in the installation and admission policy before
enabling the grant.
Save a dedicated Codex Agent with one static OpenAI Source. Keep it stopped.
The deployer and Agent each need `credential_source:operate` on each attached Source.

Add one grant under `kubernetes.stockLauncher`, using the saved IDs.

```yaml
agentGrants:
  - agentId: <saved Agent ID>
    sourceId: <OpenAI Source ID>
    profile: openai-responses
    allowRepositoryAccess: true # optional: GitHub App Git + PR publication
```

Configure the API and Worker identically, then deploy. Only the named Agent
can use this Source and Responses endpoint under v8 `standalone` admission
and staged delivery. Leave `sandboxNetworkPolicyCeiling` empty; managed plugins
remain unavailable. Executable-specific rules cannot authorize a whole Agent.

#### Repository access and direct API Sources

- **Repository access (`allowRepositoryAccess: true`):** Attach a ready GitHub
  App Source and canonical repository grants within `repositoryNetworkPolicyCeiling`.
  Add `github.com:443` to `policy.network.endpoints`. Pull request creation
  (`POST /repos/{owner}/{repo}/pulls`) and repository metadata reads
  (`GET /repos/{owner}/{repo}`) are derived automatically when the Agent has
  repository `Write` access, verified GitHub App Source pull-request
  permissions, Namespace repository policy coverage across the Source, and
  `api.github.com:443` in `policy.network.endpoints`. Without
  `allowRepositoryAccess: true`, leave `repositoryNetworkPolicyCeiling` empty.
- **Direct API Sources:** No extra grant flag is needed. Attach direct
  `static_bearer` or verified `manual` OAuth Sources in
  `agent.credentialSources` with safe placeholder names, list each exact DNS
  host on port `443` in `policy.network.endpoints` (IPv4 literals and wildcards
  are rejected), and keep prefixes disjoint across bindings and public routes.
  Direct Templates may target `github.com` or `api.github.com` on routes
  disjoint from Repository Access; prefer Repository Access for GitHub
  repository workflows (immutable repo-ID tracking, Namespace `apiLimits`,
  short-lived GitHub App tokens). Box admits `/usr/bin/curl` only with direct
  API or repository bindings, enables `secret-sources = true`, routes static
  and rotating API Sources over `credsd://api_<N>` (zero direct keys in
  launcher env), verifies static values in `materialProof`, omits `expires_at`
  for static entries (`BoundSecret::Fixed`, no `-refresh` Secret), and
  hot-reloads rotating OAuth via `-refresh`. A new endpoint changes the
  Driver configuration: running revisions keep their startup credentials but
  get no further refresh, so redeploy the Agent right after the change.
- **Node seccomp profile.** Follow the [stock node profile instructions](../../../deploy/runtime/strands-box/profiles/README.md)
  to regenerate the profile from the node's RuntimeDefault with `seccomp.py`.
  The stock launcher needs the private PID namespace as well as the `0x1026`
  remount for admitted tools such as `git`, `gh` and `curl`. The receiver's
  profile generator omits the PID namespace rule.

#### Rotation and retirement limits

- **Live rotation.** Box reads refreshed GitHub App and OAuth tokens from the
  Pod's credential service without restarting the Pod. On a conflicting Secret
  write, the Driver reads the latest Secret and resolves the token again. OAuth
  tokens renew ten minutes before expiry, or halfway through a shorter lifetime.
  Box sees a renewed token only after the kubelet syncs the `-refresh` volume,
  often a minute or more later, so a token that lives only a few minutes can
  expire in the Pod before its successor arrives. Each
  material or refresh file can hold up to 64 KiB of UTF-8 JSON. Each delivered
  secret value (model keys, direct API keys, and refreshed tokens) must be
  16–4096 printable non-whitespace ASCII characters (`0x21`–`0x7E`, no spaces,
  control characters, or non-ASCII bytes) and must not start with
  `strands_box_`. An oversized renewal leaves the previous file in place.
  Updating a static model or API Source returns `409` while an active or
  retained revision references it. To rotate a static key, retire the revision,
  update the Source and deploy a new revision under the same registration.
- **Withdrawal.** OCC refuses new HTTP chats when you withdraw the model Source.
  Withdrawing only a GitHub App or direct API Source leaves the model eligible
  for chat. After any Source withdrawal, the next refresh check refuses delivery
  to that revision, including refreshes for its other Sources, even while the
  Worker is offline. Git refresh also checks the Agent's running state, configured
  grant, repository access and `credential_source:operate` on each bound Source.
  Withdrawal cannot undo a provider exchange or prevent a write that already
  passed its last check. TokenService can mint and store a new Git token before
  delivery fails, so rotation can return `503` after issuance.
- **Stop.** A running Pod retains its startup copies of static model and API
  keys. It can use cached tokens until they expire or the provider revokes
  access. A cached Git token can authorize a new push. Stop blocks new OCE
  HTTP chats. Confirm the Pod and its credential copies are gone. OCE records
  a completed withdrawal as `revoked`. For an earlier cutoff, revoke the
  credential at the provider. This affects everyone who shares it. See
  [Source withdrawal](../credential-sources/withdrawal.md) for recovery.
  Keep the original API, Worker and grant until cleanup finishes.
  Removing the pair disables its checks for retained copies. Deployment,
  refresh and observation require the unchanged registration; Stop and cleanup
  also work after a configuration change of the same Driver id.
