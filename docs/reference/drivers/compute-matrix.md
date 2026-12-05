# ComputeDriver feature matrix

Compare the bundled Compute Drivers before choosing where to run Agents. The
first table summarizes current Agent deployment paths. The detailed capability
matrix is a reviewed source snapshot: it describes implementation components,
not proof that a complete deployment or model request works. Its baseline and
review date are shown above the generated table.

The [local docs preview](../../local-preview.md) adds search, filters, and
expandable source/test evidence to this page. On GitHub, status links in the
table open pinned implementation sources. Full cell explanations and evidence
are in the [canonical matrix data](../../assets/compute-driver-matrix.json).

## Which Drivers can deploy an Agent?

| Driver                              | Current Agent deployment                                                                                                                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Kubernetes](kubernetes-compute.md) | Embedded OpenClaw needs a [ready static Source]. Direct model delivery requires [development mode](../settings.md#allow-agent-tools-to-read-credentials-in-a-test-installation). See [Dedicated options](kubernetes-compute.md#execution-modes). |
| [SSH](ssh-compute.md)               | Supports embedded OpenClaw with `harnessAuth.method: runtime`; an operator must supply the model credential on the Linux host. No OCC-managed model credentials or dedicated Codex.                                                              |
| [Docker/Podman](docker-compute.md)  | Runs the local control plane, but rejects all current model-authentication bindings. A newly admitted Agent cannot be deployed through this Driver.                                                                                              |

[ready static Source]: kubernetes-compute/gateway-credentials.md#embedded-openclaw

For development, Kubernetes Compute can use the [OpenShell Sandbox Driver](openshell-sandbox.md)
with Codex or native OpenClaw. This Sandbox requires dedicated execution.
Set `servicePrincipalCredentials.mode` to `disabled`.
For model inference, check the [supported Credential Sources](../credential-sources.md#implementation-status).
Production qualification remains open.

The bundled Compute Drivers expose the current gateway authentication contracts:

| Driver                                                                              | Gateway authentication                                                                                                                              |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Kubernetes](kubernetes-compute/networking-and-isolation.md#gateway-authentication) | Trusted proxy only, with optional loopback password access.                                                                                         |
| [Docker/Podman](docker-compute.md#gateway-authentication)                           | Managed password by default; explicit trusted proxy remains supported by the underlying container code. Current Agent admission limits still apply. |
| [SSH](ssh-compute.md#credentials-and-supported-boundaries)                          | Managed password by default; explicit trusted proxy remains supported.                                                                              |

Current Kubernetes storage uses a private Gateway RWO claim and a separate
Harness-only RWO workspace. Replacements stop predecessors before starting the
candidate. See the [current storage contract](kubernetes-compute/storage-and-credentials.md#harness-storage).

The detailed matrix retains its older source baseline. Its shared-workspace/RWX
and trusted-proxy rows are historical observations, not current storage or
credential requirements. Use the current contracts above for those behaviors.
For setup, see [Drivers quickstart](selection.md#choose-a-bundled-driver).
The [Compute Driver contract](compute.md) owns requirements; the
[platform architecture](../../design.md) distinguishes implementation from remaining design work.

## Read the matrix

- **Supported**: the inspected implementation provides the scoped behavior.
- **Partial**: the behavior has a material restriction explained in the cell.
- **Unsupported**: the implementation rejects or does not provide the behavior.
- **Unknown**: the available evidence does not establish the behavior.

A checkmark describes an individual implementation component. For example,
Docker's embedded and dedicated topology code earns checkmarks in the pinned
table, even though current Agent authentication prevents a new deployment.
A required-contract row records an obligation; optional-capability rows record
choices. Production also requires activation stages. Tests linked in the
interactive view were **not executed in this source review**. No cell certifies
a live model response or production readiness. Contributors can use the
[testing guide](../../testing/README.md) for runtime verification.

## Bundled implementations

- [Docker](docker-compute.md) runs the Compose control plane on Docker or Podman
  for development.
- [Kubernetes](kubernetes-compute.md) supports Kubernetes workload orchestration
  and production configuration.
- [SSH](ssh-compute.md) runs embedded OpenClaw on operator-provisioned
  Linux/systemd hosts.

LocalTest is not a bundled selectable implementation in this snapshot. External
ComputeDriver packages remain an extension point, not an additional implementation
with inferred support. Selection and preflight rules belong to
[Driver selection](selection.md).

## Capabilities

<!-- compute-matrix:start -->

<!-- Generated from docs/assets/compute-driver-matrix.json; run node scripts/generate-compute-matrix.ts. -->

Reviewed 2026-09-16 at [23d490b93d59dc810f28430f31576209200ba9ba](https://github.com/openclaw/openclaw-enterprise/tree/23d490b93d59dc810f28430f31576209200ba9ba).

<!-- prettier-ignore -->
| Capability | Requirement | Docker / Podman | Kubernetes | SSH |
| --- | --- | --- | --- | --- |
| Production startup selection | implementation boundary | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/docker-compute.md#L9-L12) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/composition/installation-config.ts#L663-L690) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/composition/installation-config.ts#L654-L662) |
| Prepare Namespace infrastructure | required contract | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L270-L302) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1035-L1125) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L316-L327) |
| Delete owned Namespace resources | required contract | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L305-L321) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1128-L1181) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L329-L342) |
| Prepare an Agent revision | required contract | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L324-L376) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1184-L1245) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L345-L377) |
| Explicit activation and deactivation stages | required in production | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L369-L393) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1540-L1558) | [✓ Partial](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L380-L406) |
| Stop an Agent revision by ID without retiring it | required contract | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L418-L455) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1763-L1796) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L426-L430) |
| Retire predecessor without removing replacement | required contract | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L422-L455) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1798-L1829) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L433-L437) |
| Embedded OpenClaw Harness | implementation boundary | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L369-L376) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1389-L1405) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L351-L355) |
| Dedicated Codex Harness | implementation boundary | [✓ Partial](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L379-L393) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1477-L1512) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L351-L355) |
| Preserve serving runtime until activation | implementation boundary | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L480-L494) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1383-L1408) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/remote-helper.cjs#L562-L665) |
| Zero-downtime gateway replacement | implementation boundary | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L492-L497) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L4184-L4185) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/ssh-compute.md#L162-L169) |
| Adopt an existing tenant namespace | optional capability | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L270-L298) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1041-L1088) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L440-L443) |
| Delegate dedicated Harness to SandboxDriver | optional capability | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/compute.md#L46-L49) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1496-L1510) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L365-L366) |
| Selected-driver lifecycle hooks | optional capability | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L250-L255) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1117-L1120) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L316-L335) |
| Install admitted native plugins | optional capability | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L359-L390) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1479-L1494) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L130-L132) |
| Tenant network isolation | implementation boundary | [✓ Partial](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L270-L298) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L3154-L3178) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/ssh-compute.md#L209-L213) |
| Explicit CPU/memory limits and tenant quotas | implementation boundary | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L611-L634) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1090-L1113) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/remote-helper.cjs#L503-L532) |
| Non-root workload execution | implementation boundary | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L595-L598) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L4199-L4208) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/remote-helper.cjs#L313-L366) |
| Workload filesystem and privilege restrictions | implementation boundary | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L611-L624) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L4031-L4038) | [✓ Partial](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/remote-helper.cjs#L503-L532) |
| Project service-principal workload token | implementation boundary | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L595-L634) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L3988-L4007) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L297-L313) |
| Resolve private WSS gateway endpoint | optional capability | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/compute.md#L94-L97) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L861-L865) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/compute.md#L94-L97) |
| Persist Agent state across runtime replacement | implementation boundary | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L616-L624) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#L33-L60) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/remote-helper.cjs#L562-L625) |
| Share dedicated gateway/Harness workspace | implementation boundary | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L611-L634) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/kubernetes-compute/storage-and-credentials.md#L56-L60) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L351-L355) |
| Provision initial Agent runtime credentials | optional capability | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L368-L384) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L867-L953) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/ssh-compute.md#L195-L207) |
| Deliver model credential only to executing Harness | implementation boundary | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L368-L390) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L4076-L4091) | [✓ Partial](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/ssh-compute.md#L203-L207) |
| Project OCC Secret bindings | optional capability | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L324-L324) | [✓ Partial](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L1389-L1405) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L357-L363) |
| Backend-issued dedicated Codex access token | optional capability | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L368-L390) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L4121-L4138) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L351-L355) |
| Persist dedicated transport authentication across retries | implementation boundary | [✓ Partial](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L379-L390) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L4064-L4074) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L351-L355) |
| Honor native trusted-proxy gateway authentication | optional capability | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L508-L511) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L3240-L3255) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/remote-helper.cjs#L503-L521) |
| Schedule periodic active-runtime maintenance | optional capability | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L231-L238) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L629-L638) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L253-L261) |
| Runtime log collection path | implementation boundary | [✓ Partial](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/docker/index.ts#L626-L628) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/kubernetes/index.ts#L4012-L4016) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/remote-helper.cjs#L503-L532) |
| Enforce immutable runtime image digests | implementation boundary | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/docker-compute.md#L101-L105) | [✓ Supported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/docs/reference/drivers/kubernetes-compute.md#L145-L149) | [— Unsupported](https://github.com/openclaw/openclaw-enterprise/blob/23d490b93d59dc810f28430f31576209200ba9ba/apps/controller/src/drivers/compute/ssh/index.ts#L42-L47) |

<!-- compute-matrix:end -->

## Update this snapshot

Edit `docs/assets/compute-driver-matrix.json` after reviewing the intended source
revision. Keep implementation citations and test citations separate. Regenerate
this table with `node scripts/generate-compute-matrix.ts`; the docs build rejects
a stale fallback. Follow [local preview validation](../../local-preview.md#build-and-check)
and record executed proof separately from support judgments.
