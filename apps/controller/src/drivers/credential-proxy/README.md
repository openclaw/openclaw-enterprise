# Credential Proxy Drivers

[Installation configuration](../../composition/installation-config.ts) pairs
each bundled [Credential Proxy](../../../../../packages/contracts/src/drivers/credential-proxy/index.ts)
with its [Sandbox Driver](../sandbox/README.md). The Sandbox prepares the
execution. The Proxy delivers credentials to it and checks delivery.

Start with [policy ownership](../../../../../docs/design/credential-proxy-architecture.md)
and the [admission flow](../../../../../docs/flows/credential-source-lifecycle.md#2-bind-and-admit-an-agent-revision)
to see which decisions OCC has already made.

## OpenShell

The [OpenShell Proxy](openshell/driver.ts) attaches Providers to the Sandbox.
The selected [TokenService](../token-service/README.md) determines who owns
the Provider and when the Proxy can remove it.

| TokenService | What happens on delivery and withdrawal                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OCC          | The Proxy creates a [delivery copy](openshell/pushed-provider.ts) in the Gateway. It checks ownership before updating or retiring that copy.                                             |
| OpenShell    | The Proxy attaches the [Source's existing Provider](../token-service/openshell/provider.ts). Detaching it leaves the Provider available to other Agents. TokenService owns its lifetime. |

For repository access, start with [repository-policy.ts](openshell/repository-policy.ts).
[Admission](../../composition/openshell-credential-admission.ts) derives the
allowed requests from the grants. The Proxy and [Sandbox](../sandbox/openshell/driver.ts)
use the same rules to narrow those requests and build the deployment policy.
The [OpenShell Backend](../../backends/openshell/README.md) supplies the Gateway client.

## Strands Box

The [Strands Box Proxy](strands-box/driver.ts) writes and verifies Kubernetes
Secrets for the execution. The [Sandbox](../sandbox/strands-box/driver.ts)
checks the bindings against the Proxy's `stockCredentialProjection` before
[release](../sandbox/strands-box/release.ts).

Check deployments with only a model Source as well as those with other
bindings. In both cases, [revision validation](../sandbox/strands-box/model.ts)
uses admitted requests. The [renderer](../sandbox/strands-box/resources.ts)
passes the Source descriptions to the
[launcher](../../../../../deploy/runtime/strands-box/stock-stage.mjs).
A renewable model can be the only binding. Startup cannot assume a static key.
