# Sandbox Drivers

[Installation configuration](../../composition/installation-config.ts) loads the
selected [Sandbox Driver](../../../../../packages/contracts/src/drivers/sandbox/index.ts).
Start with its `driver.ts` to follow a Harness from provisioning through cleanup.

| Driver                               | Where to look                                                                                                                                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [OpenShell](openshell/driver.ts)     | [Managed reconciliation](openshell/managed.ts), [Namespace Gateway setup](openshell/namespace-gateway.ts), [network policy](openshell/policy.ts) and [staged launch](openshell/staged-harness.ts). |
| [Strands Box](strands-box/driver.ts) | [Box configuration](strands-box/config.ts), [Kubernetes resources](strands-box/resources.ts), [model checks](strands-box/model.ts) and [launcher release](strands-box/release.ts).                 |

## Code other Drivers use

- [Kubernetes Compute](../compute/kubernetes/index.ts) and OpenShell use the
  same [repository workspace check](openshell/repository-workspace.ts). Compute
  checks the proposed route. OpenShell also checks it against the image and
  workspace saved for the revision. The [route rules](openshell/workspace-node-policy.ts)
  are specific to OpenShell.
- The OpenShell Sandbox and its [Credential Proxy](../credential-proxy/README.md)
  use the same [credential rules](openshell/credential-policy.ts) and
  [repository policy](../credential-proxy/openshell/repository-policy.ts).
  Both call the Gateway through the [OpenShell Backend](../../backends/openshell/README.md).
- The Strands Box Sandbox and its [Credential Proxy](../credential-proxy/strands-box/driver.ts)
  use `stockCredentialProjection` to agree on the environment variable and
  placeholder for each binding.
