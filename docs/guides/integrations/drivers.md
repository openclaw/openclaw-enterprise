# Drivers overview

Drivers connect OpenClaw Enterprise to infrastructure. An Installation operator
selects one implementation for each required capability. Individual Agents
cannot choose their own Drivers.

Start with [Kubernetes Compute](../../reference/drivers/kubernetes-compute.md)
and the [Kubernetes Secret Driver](../../reference/drivers/kubernetes-secret.md)
for a new Installation. They support the Agent model-credential paths
documented in [Deploy and verify Agents](../deploy/production-agents.md). Use the
[Drivers quickstart](../../reference/drivers/selection.md#choose-a-bundled-driver)
to find the required settings.

<a id="credential-delivery-during-cutover"></a>

## Configure managed credential delivery

**[Managed delivery is blocked](../../reference/drivers/credential-proxy.md#limits).**
The registrations below do not qualify a deployment.

Use bundled Kubernetes Compute. For OpenShell custody, follow the
[Gateway and Backend setup](../../reference/credential-sources/openshell.md#configure-the-installation).

For OCC custody, select the Kubernetes or [Vault Secret Driver](../vault-private-store.md) and add this selection
under `drivers` in the trusted Installation configuration.

```yaml
token_service:
  id: occ
  configuration: {}
```

For either choice, select the bundled OpenShell Sandbox under `drivers.sandbox`
and bind it to the [OpenShell Backend](../../reference/backends.md#openshell-gateway).
Select the [OpenShell Credential Proxy](../../reference/drivers/selection.md#select-a-credential-proxy)
under `drivers.credential_proxy`.

Use [Deploy your first Agent](../deploy/deploy-first-agent.md) to enroll a model
Source or [set up GitHub App access](../repository-credentials.md#set-github-app-access-for-an-openshell-agent)
for a dedicated Codex Agent.

Startup rejects `drivers.credential_gateway`, `drivers.credential_refresh`,
and the retired protected sender configuration under `drivers.credential_proxy`.
See [production upgrade](../deploy/production-upgrade.md) for release preparation.

## Available implementations

| Implementation                                                           | Use it for                                                                                                   | Current limits                                                                                                                                                                   |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Kubernetes Compute](../../reference/drivers/kubernetes-compute.md)      | Run embedded OpenClaw or dedicated Codex Agents on Kubernetes.                                               | Managed ChatGPT credentials require dedicated Codex.                                                                                                                             |
| [Vault KV v2](../../reference/drivers/vault-private-store.md)            | Store Source and Client credentials for OCC TokenService.                                                    | Requires Kubernetes authentication to an operator-managed Vault.                                                                                                                 |
| [Kubernetes Secret](../../reference/drivers/kubernetes-secret.md)        | Store Source and Client credentials for OCC TokenService.                                                    | The Driver cannot deliver credentials to SSH hosts.                                                                                                                              |
| [SSH Compute](../../reference/drivers/ssh-compute.md)                    | Run embedded OpenClaw on operator-managed Linux/systemd hosts, using model credentials supplied on the host. | No dedicated Codex or OCC-managed model credentials.                                                                                                                             |
| [Docker/Podman Compute](../../reference/drivers/docker-compute.md)       | Run the local Compose control plane for development.                                                         | Current Agent authentication cannot deploy new Agents with this Driver. Use Kubernetes for local Agent deployment.                                                               |
| [OpenShell Sandbox](../../reference/drivers/openshell-sandbox.md)        | Run a dedicated Harness in a Sandbox.                                                                        | Verify the required Gateway and supervisor capabilities and review the [production isolation limits](../../reference/drivers/openshell-sandbox.md#remaining-qualification-work). |
| [OCC TokenService](../../reference/credential-sources/managed-static.md) | Hold managed Sources and their credentials.                                                                  | Check [current Source support](../../reference/credential-sources.md#implementation-status) before selecting this Driver.                                                        |
| [OpenShell TokenService][openshell-custody]                              | Store managed credentials in Workspace Providers and Secrets.                                                | Requires a fixed authenticated HTTPS Gateway and exclusive Workspace ownership. Check the paired Sandbox's production isolation limits.                                          |

[openshell-custody]: ../../reference/credential-sources/openshell.md

The [Compute comparison](../../reference/drivers/compute-matrix.md) distinguishes
individual implementation capabilities from an Agent deployment that can
actually run. See [Sandbox](../topics/sandbox.md) for how containment works,
or the [Driver contracts](../../design/drivers.md) if you are developing an
implementation.
