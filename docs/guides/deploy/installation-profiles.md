# Render installation profiles

[Render Helm values and Installation YAML](#render-files) from JSON.
The Embedded OpenClaw and plain Kubernetes Codex examples let Agent tools
read model keys. Use test credentials and select
[development mode](../../reference/agents/deployment.md#development-mode)
on each deployment. The rendered Installation cannot opt in for an Agent.
For [production](production-installation.md), use a Sandbox and isolate credentials.

For OpenShell, use [Kubernetes setup](kubernetes-setup.md) or
[EKS setup](eks-openshell-setup.md) and its first-Agent session.

Before installation, meet the [routing prerequisites](workspace-routing.md#requirements).
Rendering neither checks cluster readiness nor provisions clusters, Secrets,
databases, DNS, certificates, hosted plugin credentials, ChatGPT service
accounts, repository registries or Slack consumers.

## Choose a profile

All three profiles select OCC TokenService.

`stock-box` requires `stockBox.credentialDelivery: "managed"`; omission and
`"dedicated-key"` are invalid. It selects the paired Proxy. Top-level
`sandboxNetworkPolicyDefaults` accepts omission, `[]`, or `["github-public-git"]`,
without GitHub enrollment. [Optional GitHub setup](../repository-credentials/strands-box.md)
uses `stockBox.github`. Keep selections unchanged through bind/unbind;
unsupported deployments need manual deletion.
See [stock installation](strands-box-installation.md) for prerequisites, grants,
verification and recovery.

The `openclaw` and `codex` profiles select their bundled PluginDriver.

- `openclaw` runs Embedded Agents. Select plugins manually or via the API.
  Keep channels disabled in the Standard OpenClaw Preset.
- `codex` runs Dedicated Agents. For hosted discovery, enroll an account
  Source in the Agent Namespace. Direct startup takes a static API key or
  Codex PAT Source. Managed OAuth needs a compatible Sandbox, Credential
  Proxy and TokenService. See [Harness authentication](../../reference/agents.md#harness-authentication).

Both profiles enable:

- Native admin UI and private gateway routing.
- Bundled Preset seeding, unless `presets.includeDefaults` is `false`.
- Kubernetes Compute, Kubernetes Configuration, Kubernetes Secrets, native IAM,
  private metrics, digest-pinned images, DNS policy, trusted proxy CIDRs, and
  plugin-status proxy CIDRs.

Both profiles set a `100m` CPU request and four-core (`"4"`) burst limit for
Gateway Pods (embedded or dedicated), Harness Pods, and the tenant namespace
container default. An embedded OpenClaw Gateway's startup model probe runs a
full agent turn (~16 CPU-seconds on about one core). Readiness takes 24–30
seconds at one core or 51–72 seconds at `500m`. Only the request reserves node
capacity. Busy runtimes sharing a node can each consume four cores, and a
`limits.cpu` namespace quota counts the full limit.

Memory requests reserve measured usage between turns. Limits cover measured peaks:

| Pod                             | Request  | Limit | Measured                                                                                                                                                                                                                                                                    |
| ------------------------------- | -------- | ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway (embedded or dedicated) | `2560Mi` | `4Gi` | embedded: 1.4 GiB at ready, 2.1 to 2.2 GiB between turns, peaks of 2.2 to 2.4 GiB on the first turn (no swap); dedicated Codex: 1.75 to 1.8 GiB between turns, peaks of 1.95 to 2 GiB on a short first turn, but native admin chat was OOM-killed at `2Gi` on a coding turn |
| Codex Harness                   | `768Mi`  | `6Gi` | 0.45 to 0.57 GiB between turns, 1 GiB running a test suite, 1.9 GiB running `tsc`; lint, `tsc` and tests together were OOM-killed at `2Gi` and reached a `4Gi` limit                                                                                                        |
| Container default               | `128Mi`  | `2Gi` | containers that set no resources                                                                                                                                                                                                                                            |

Each embedded Agent reserves `2560Mi`. Dedicated Codex reserves `3328Mi` across
the Gateway (`2560Mi` on `runtime.gatewayNodeSelector`) and Harness (`768Mi`
on `runtime.nodeSelector`). Initial workspace files raise the total to `5120Mi`.
Kubernetes reserves the larger of the init and app requests, so the Harness Pod
reserves the setup init container's `2560Mi`.

Size nodes for concurrent turns. For large builds or tests, raise
`resources.agent.limits.memory` in the Installation if Harness shell commands
need more than `6Gi`. Limits reserve no memory. Concurrent builds can exhaust
a node, and kubelet evicts Pods exceeding their requests first.

Denying the 11 bundled plugins an OpenAI-only Agent does not use
(`plugins.deny`) saved only about 50 MiB. Profile input cannot change these values; for others, write the Installation from the production example (see
[Images and resources](../../reference/drivers/kubernetes-compute.md#images-and-resources)).
An existing Installation keeps its values on upgrade; adopted values apply to
each Agent at its next deployment. Before adopting them, check each agents node's
free memory: during a rollout the old and new Harness Pods of an Agent can run
together on one node, because they share its workspace volume.

Seeding both Presets does not change the profile's PluginDriver. An Agent
created from the other profile's Preset still needs a compatible driver,
runtime, harness mode, credentials, and channel support.

To seed additional Presets, add `"presets": { "files": ["/app/deploy/presets/swe-preset.json"] }`
to the input JSON and rerender. This example adds **SWE Agent** alongside the
standard Presets. Both controller processes must be able to read the files at
startup; the renderer validates the list but does not read container files. See
[Preset initialization](../../reference/presets.md#installation-defaults) for path
resolution and startup validation.

Set `presets.includeDefaults` to `false` (default `true`) to seed only the
listed files; saved Presets remain. To keep **Start with default Preset**, name
your starter Preset `default-codex`.

Repository support is optional. When enabled, the renderer wires the broker
container, GitHub Backend, Repo Driver, and Compute peer. The repository registry
needs Namespace IDs that only exist after the first bootstrap, so most installs
render with repositories disabled, bootstrap the platform, create the registry,
then rerender with `repository.enabled: true`.

## Prepare inputs

Create a JSON file outside the repository or under an ignored local output
directory. The renderer rejects any field it does not consume. For the
`openclaw` and `codex` profiles on OpenShift, see
[let OpenShift assign Pod identity](openshift.md#let-openshift-assign-pod-identity).
`controlPlane.releaseName` must satisfy Helm's lowercase
release-name syntax and be at most 53 characters. Image references in
`controlPlane.controllerImage`, `runtime.image`, and enabled `repository.image`
must use literal `sha256` and 64 lowercase hexadecimal characters. All three must also be
references Kubernetes can pull, as the chart and Compute check: only the registry
host and tag may use uppercase, and an IPv6 registry host is allowed. `controlPlane.adminEmail`
must be an administrator email the bootstrap Job accepts after trim and lowercase:
one `@` and a dotted domain.

```json
{
  "controlPlane": {
    "releaseName": "oce",
    "namespace": "openclaw-system",
    "clusterName": "production-west",
    "controllerImage": "registry.example/openclaw-enterprise/controller@sha256:<64-hex>",
    "authBaseUrl": "https://console.example.internal",
    "adminEmail": "admin@example.invalid",
    "bootstrapCredentialsSecretName": "occ-bootstrap-credentials",
    "apiClients": [{ "namespace": "operator-tools", "podLabels": { "app": "operator" } }],
    "databaseCidrs": ["10.45.0.12/32"],
    "clusterCidrs": ["10.43.0.1/32"],
    "dns": { "namespace": "kube-system", "podLabels": { "k8s-app": "kube-dns" } },
    "gatewayClassName": "eg",
    "gatewayApiKeySecretName": "occ-private-gateway-key",
    "agentNativeAdminDomain": "agents.example.internal",
    "gatewayTrustedProxyCidrs": ["10.46.0.0/24"],
    "pluginStatusProxySourceCidrs": ["10.47.0.10/32"],
    "nodeSelector": { "oce-role": "control" }
  },
  "runtime": {
    "image": "registry.example/openclaw-enterprise/runtime@sha256:<64-hex>",
    "gatewayStorageClassName": "occ-gateway-rwo",
    "nodeSelector": { "oce-role": "agents" },
    "gatewayNodeSelector": { "oce-role": "control" },
    "transportSecretPrefix": "openclaw-agent-transport"
  },
  "channels": {
    "managedEgress": true,
    "excludedCidrs": ["10.42.0.0/16", "10.43.0.0/16", "192.0.2.10/32"]
  }
}
```

Optional `controlPlane.clusterPort` sets the Kubernetes API egress port (default 443).

`controlPlane.gatewayClassName`, `controlPlane.gatewayApiKeySecretName` and
`controlPlane.databaseCa.secretName` must be Kubernetes resource names of at
most 253 characters: the existing GatewayClass that Envoy Gateway serves, the
Secret that holds the `occ` key, and the database CA Secret.

The `codex` profile uses the Pod's `RuntimeDefault` seccomp profile by default.
If that blocks the `workspace-write` sandbox, follow the [Codex sandbox checklist](codex-sandbox.md).
With fixed Pod identities, use a reviewed `Localhost` profile for the dedicated
Codex Agent by adding its relative path to the base input. Admission-assigned
Pod identities do not support a `Localhost` profile:

```json
{
  "runtime": {
    "codexSeccompProfile": "openclaw/codex-0.164.0-<profile-sha256>.json"
  }
}
```

Both profiles accept [`runtime.modelProvider`](../../reference/drivers/kubernetes-compute/model-provider.md)
for API-key inference. Preflight validates its endpoint.

To have OCE issue managed ChatGPT service-account runtime credentials, add the
optional managed ServiceAccount binding. Do this only after you qualify the
ChatGPT Backend admin credential path:

```json
{
  "codex": {
    "managedServiceAccounts": {
      "workspaceId": "11111111-1111-4111-8111-111111111111",
      "adminSecretName": "occ-chatgpt-admin",
      "adminSecretKey": "admin-key"
    }
  }
}
```

`adminSecretName` must be a lowercase DNS-subdomain Kubernetes resource name
of at most 253 characters. `adminSecretKey` accepts letters, digits, `-`, `_`
and `.`, up to 253 characters, but it cannot be `.` or start with `..`; omit it
to keep the `admin-key` default.

`workspaceId` must be a UUID the controller accepts at startup: version digit
1–8 and variant 8, 9, a, or b, as in the example. Any other spelling, including
a nil UUID, is a preflight error. Managed issuance is separate from the default
`codex_pat` path. The rendered Backend and ServiceAccount Driver wiring does not
prove that live service-account creation works. Optional `credentialTtlSeconds`
must be an integer from 1 through 2592000, the lifetime the API accepts; omit it
to use 2592000.

`controlPlane.loggingCollector.enabled` turns on the
[log Collector](../observability.md#kubernetes-and-helm), which needs an
`exporter`: a `/32` `cidr` or paired `namespaceLabels` and `podLabels`, and an
optional `port` (default 443).

To show Installation administrators an external **Observability** console link,
set `controlPlane.observabilityUrl`. The renderer writes it as
[`observability.url`](../../reference/configuration.md#installation-startup-configuration)
and rejects URLs the controller would reject at startup, including any `@` before the host and a tab, newline, or a backslash before the query.

### Hosted discovery connectivity

The chart gives API and worker Pods unrestricted egress. Before using **Load plugins**,
verify that the API Pod can resolve `auth.openai.com` and `chatgpt.com` and
connect to them over HTTPS.
Rendering does not resolve provider addresses or create a provider allowlist.

### External sign-in and trusted proxies

Google and [OIDC](oidc-sign-in.md) require an HTTPS Console origin and the
existing `controlPlane.recoveryUserId`. After activation, you can
[remove an OIDC provider](oidc-operations.md#remove-an-oidc-provider)
if another external provider remains configured. To remove the last provider,
[return to password-only sign-in](auth-maintenance.md#deactivate-external-sign-in)
with all writers stopped.

- `controlPlane.google: {}` uses the default Secret. Google disables native access.
- Put [OIDC settings](../../reference/settings/oidc.md#multiple-oidc-providers)
  under `controlPlane.oidc` or `controlPlane.oidc.providers.<key>`. Each named
  entry needs its own `secretName`. Set [enrollment](../../reference/authentication/team-enrollment.md)
  per provider.
- For host-only exchange, use OIDC without Google, same-site HTTPS Console and
  Agent domains, and `controlPlane.agentNativeAdminSessionMode: "host-only-exchange"`.

See the [Keycloak example](oidc-keycloak.md#render-the-production-profile).
Replace retired `controlPlane.github` using the [upgrade instructions](oidc-upgrade.md).
Follow [external sign-in activation](production-installation.md#enable-external-browser-sign-in)
before enabling the provider. Confirm existing users' attachments before selecting
`passwordSignIn: "recovery-only"`.

Behind an HTTP proxy, set `trustedProxy` using the
[supported presets](../../reference/settings/production.md#external-sign-in-and-trusted-proxies).
Without it, preflight warns because the API cannot identify individual clients
through a shared proxy address. A source-preserving load balancer needs no preset.

Each provider's `clientIdKey` and `clientSecretKey` must differ.
They default to `client-id` and `client-secret` respectively.
Each credential Secret is dedicated: `bootstrapCredentialsSecretName`, each sign-in
`secretName` (defaults are `occ-google-login` for Google and `occ-oidc-login`
for unnamed OIDC),
`gatewayApiKeySecretName`, `databaseCa.secretName` (which may equal
`repository.publicCaSecretName`), the ChatGPT admin Secret (with
`codex.managedServiceAccounts`) and each repository Secret must differ from
one another, from the chart's `occ-installation-startup`, `occ-database` and
`occ-auth` Secrets, from the Gateway TLS (`<release>-agent-gateways-tls` for
short release names) and root CA (`occ-gateway-<hash>-root`) Secrets the chart
generates, and, with `controlPlane.loggingCollector.enabled`, from
`occ-otel-collector-config` and `occ-otel-collector-exporter`.

`trustedProxy` accepts `clientAddressHeader`, required for the `generic` preset.
Preflight refuses `x-occ-client-ip`, `cookie`, `forwarded`, `authorization`, `host`,
`origin`, and `x-api-key`; use a header that carries plain client addresses, such as
`x-forwarded-for` or `x-real-ip`.
Each `google.allowedDomains` entry must be a lowercase DNS name of at most 253
characters, such as `example.com`, and its last label must start with a letter.
The chart and the API also refuse `example.123` and any longer name.

For Dedicated Codex without a Sandbox, you can enable the GitHub App broker.
[Prepare the registry and Secrets](../repository-credentials/installation.md#prepare-the-registry-and-protected-inputs),
including the Worker’s custody key. Use your existing Backend ID and resource
names if they differ from this example.

```json
{
  "repository": {
    "enabled": true,
    "authority": "prepared-git",
    "preparedCustodySecretName": "occ-repository-custody",
    "image": "registry.example/openclaw-enterprise/repository-credentials@sha256:<64-hex>",
    "backendId": "repository-backend",
    "registryConfigMapName": "occ-repository-registry-v1",
    "serviceConfigSecretName": "occ-repository-service",
    "appKeySecretName": "occ-repository-app",
    "tlsSecretName": "occ-repository-tls",
    "publicCaSecretName": "occ-repository-ca",
    "serviceName": "git"
  }
}
```

The registry ConfigMap name and all five Secret names must be
Kubernetes DNS-subdomain resource names of at most 253 characters.

A fresh Helm install defaults to `git`. For a direct Helm upgrade with the
broker enabled, set `repository.serviceName` in the profile or
`repositoryCredentials.serviceName` in Helm. This includes first enablement
after bootstrap. Use a DNS-1035 label of at most 63 characters. Start with a
lowercase letter, use lowercase letters, digits or hyphens, and end with a
letter or digit.

For an [existing broker](../repository-credentials/installation.md#select-composition-and-network-access),
keep the Service name, exact hostname, CA and certificate until sessions drain.
The image upgrade helper carries both names forward. For direct Helm upgrades,
keep any custom `repositoryCredentials.clusterDomain` and compare the rendered
broker origin with the running one. If the hostname differs, set
`repositoryCredentials.hostname` in Helm to the running hostname. The profile
cannot set either field. A broker restart can interrupt sessions.

## Render files

Use Node.js matching `engines.node` in the release's `package.json`.
Run `pnpm install` at the repository root before rendering any profile.

```sh
node scripts/render-installation-profile.ts \
  --profile codex \
  --input .build/profile-inputs/codex.json \
  --out-dir .build/profile-renders/codex
```

On success, the output directory contains:

- `values.yaml`: Helm values for `deploy/helm/openclaw-enterprise`, including
  `controlPlane.installationChecksum` computed from the exact rendered
  `installation.yaml` bytes.
- `installation.yaml`: Installation startup YAML for the
  `occ-installation-startup` Secret.
- `preflight.json`: rendered output paths, warnings, prerequisites, and next
  steps.

Use a separate input file. Symbolic or hard links to these outputs are also
refused without changing existing files. An `input.json` can remain in the output directory.

After these checks, the renderer clears the three outputs before reading input;
other files stay. Invalid settings produce only `preflight.json` with `ok: false`
and its path in `outputs`. Unreadable or malformed JSON produces no report.
Both failures exit nonzero and leave no YAML outputs.

## Use rendered files

To prepare a fresh install from a previous profile, keep the original input
JSON and checked YAML pair. Review the JSON for the target release, then render
into a new private directory. Compare any hand edits with the new pair before
installing. Update the JSON and render again for settings that the profile owns.

Set `OCC_INPUT_DIRECTORY` to the output directory, then complete the
[production shell and context setup](production-installation.md#configure-the-installation).
That setup reads the cluster kubeconfig from `$OCC_INPUT_DIRECTORY/kubeconfig`:
copy it there with mode `0600` first, or render straight into the protected
directory as the runbook's [profile branch](production-installation.md#recommended-generate-profile-configuration)
does.
Skip both configuration-generation branches and continue at the
[shared credential and configuration checks](production-installation.md#shared-bootstrap-pvc-and-configuration-checks).
The runbook covers Secret creation, Helm installation, bootstrap key retrieval,
and authenticated API verification.

If `controlPlane.databaseCa` supplies a CA Secret, omit `mountPath` to use
`/etc/openclaw/database-ca`, or choose a path distinct from the other active
database-client mounts. Preflight rejects collisions with platform mounts and,
when enabled, repository credentials or managed ChatGPT account mounts before
writing deployment files. See the [rendering flow](../../flows/installation-profile-rendering.md#4-build-helm-values).

`controlPlane.nodeSelector`, `runtime.nodeSelector` and `runtime.gatewayNodeSelector`
require Kubernetes label keys and label values that are empty or a label name of
at most 63 characters, matching Helm and Pod
admission.
Preflight rejects invalid placement labels before writing deployment files.

If rendering fails or either YAML file is absent, fix the input and rerender;
never copy manual examples into the output directory. Only a successful render
keeps `values.yaml`, `installation.yaml`, and `controlPlane.installationChecksum`
paired.

`runtime.transportSecretPrefix` must form a DNS-safe Kubernetes Secret name after
`-` and 12 hex characters are appended, with at most 253 characters in total.
Preflight refuses a prefix that the controller would reject at startup.

## Required environment checks

The renderer does not check these prerequisites. Verify them before you treat
the install as ready:

- Kubernetes 1.35 or later, enforced NetworkPolicies, and exact API/database
  egress destinations.
- Envoy Gateway, cert-manager, and, unless external sign-in disables native
  admin, wildcard DNS and TLS for native admin and the shared cookie parent domain.
- A default ReadWriteOnce storage class for dedicated Codex workspace claims and
  `runtime.gatewayStorageClassName` for gateway state.
- If you set `runtime.codexSeccompProfile`, install and verify that profile on
  every node selected by `runtime.nodeSelector`.
- For `stock-box` and managed channel egress, supply Pod, Service and node
  ranges (including public node addresses) in `channels.excludedCidrs`.
  The renderer sets [Compute exclusions](../../reference/drivers/kubernetes-compute/configuration.md#network).
  `stock-box` requires `channels.managedEgress: false`.
- For Slack, [managed channel egress](../../reference/drivers/kubernetes-compute/channel-egress.md)
  with EnvoyPatchPolicy support. On `openclaw` and `codex`, `channels.managedEgress`
  defaults to true. Explicit false disables the fleet. The renderer supplies
  the same exclusions to Helm and Compute. Enable Slack separately on
  dedicated Codex Agents. Customer upstream proxies are unsupported.
- For Codex hosted plugin discovery and runtime authentication, a same-Namespace
  `codex_pat` token Secret, a PAT entered during Agent creation, or a Codex OAuth
  Source created by successful ChatGPT sign-in. See
  [hosted discovery connectivity](#hosted-discovery-connectivity).
- For optional OCE-managed ChatGPT service-account runtime credentials, the
  admin Secret, workspace authority, and app connections described in
  [Configure the ChatGPT Backend](../integrations/chatgpt.md). Treat managed
  issuance as unverified until the admin credential flow is separately proven.
- For repositories, create the registry ConfigMap after the first bootstrap
  creates Namespace IDs, then rerender with repository support enabled.
  If you restrict Worker egress, allow HTTPS to GitHub for Git and API requests
  in your network policy. The renderer rejects `repository.upstreamCidrs`.

## Related

- [Production installation](production-installation.md)
- [Amazon EKS](eks-openshell-setup.md)
- [Codex sandbox setup](codex-sandbox.md)
- [ChatGPT Backend](../integrations/chatgpt.md)
- [Repository credential installation](../repository-credentials/installation.md)
